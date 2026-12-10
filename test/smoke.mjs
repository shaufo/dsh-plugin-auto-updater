/**
 * Smoke test for the update round, against a fake market.
 *
 *   node test/smoke.mjs
 *
 * The fake speaks the same three endpoints the real dsh-market v1 API serves,
 * so request shapes, polling, cooldown and queue behaviour are exercised
 * without installing anything.
 */
import { createServer } from 'node:http'
import { restartDecision, runRound } from '../lib/core.js'

const targets = {
  'aa-plugin': { to: '1.0.1', result: 'ok', restartRequired: true },
  'bb-plugin': { to: '2.0.1', result: 'fail', code: 'RELEASE_TOO_FRESH', message: 'the newest release is still inside its release-age hold' },
  '@scope/dd': { to: '4.0.1', result: 'ok', restartRequired: false },
}

function makeMarket() {
  const installed = { 'aa-plugin': '1.0.0', 'bb-plugin': '2.0.0', '@scope/dd': '4.0.0' }
  const operations = new Map()
  const market = { posts: [], polls: 0, busy: false, installed }
  const packages = () => Object.entries(targets)
    .filter(([packageName, target]) => installed[packageName] !== target.to)
    .map(([packageName]) => ({ name: packageName, source: 'npm', installedVersion: installed[packageName], latestVersion: targets[packageName].to }))
  const send = (response, status, payload) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(payload))
  }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname === '/dsh-market/api/v1/updates/summary') {
      return send(response, 200, { schema: 'v1', checked: 5, updatable: packages().length, packages: packages() })
    }
    if (request.method === 'POST' && url.pathname === '/dsh-market/api/v1/updates') {
      let raw = ''
      request.on('data', (chunk) => { raw += chunk })
      request.on('end', () => {
        const body = JSON.parse(raw === '' ? '{}' : raw)
        market.posts.push(body)
        if (market.busy) {
          return send(response, 409, {
            schema: 'v1',
            error: 'another public update operation is already running',
            failure: { code: 'OPERATION_BUSY', message: 'another public update operation is already running', retryable: true },
          })
        }
        const target = targets[body.packageName]
        if (target === undefined) {
          return send(response, 404, {
            schema: 'v1',
            error: 'plugin is not installed',
            failure: { code: 'PLUGIN_NOT_INSTALLED', message: 'plugin is not installed', retryable: false },
          })
        }
        const operationId = `op-${operations.size + 1}`
        operations.set(operationId, { operationId, packageName: body.packageName, state: 'running', polls: 0 })
        send(response, 202, {
          schema: 'v1',
          operation: {
            operationId,
            packageName: body.packageName,
            state: 'running',
            installedVersion: installed[body.packageName],
            failure: null,
            outcome: { restartRequired: false, refreshRequired: false, rollback: { available: false } },
          },
        })
      })
      return undefined
    }
    if (request.method === 'GET' && url.pathname === '/dsh-market/api/v1/operations') {
      const operation = operations.get(url.searchParams.get('operationId') ?? '')
      if (operation === undefined) return send(response, 404, { schema: 'v1', error: 'operation not found in this host process' })
      market.polls += 1
      operation.polls += 1
      const target = targets[operation.packageName]
      if (operation.polls < 2) {
        return send(response, 200, { schema: 'v1', operation: { operationId: operation.operationId, packageName: operation.packageName, state: 'running' } })
      }
      if (target.result === 'ok') {
        installed[operation.packageName] = target.to
        return send(response, 200, {
          schema: 'v1',
          operation: {
            operationId: operation.operationId,
            packageName: operation.packageName,
            state: 'succeeded',
            installedVersion: target.to,
            failure: null,
            outcome: { restartRequired: target.restartRequired, refreshRequired: false, rollback: { available: true, state: 'available' } },
          },
        })
      }
      return send(response, 200, {
        schema: 'v1',
        operation: {
          operationId: operation.operationId,
          packageName: operation.packageName,
          state: 'failed',
          installedVersion: installed[operation.packageName],
          failure: { code: target.code, message: target.message, retryable: true },
          outcome: { restartRequired: false, refreshRequired: false, rollback: { available: false } },
        },
      })
    }
    return send(response, 404, { error: 'not found' })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        market,
        base: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(done)),
      })
    })
  })
}

let passed = 0
const failures = []
function check(label, condition, detail) {
  if (condition === true) {
    passed += 1
    return
  }
  failures.push(label)
  console.error(`FAIL ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
}
function equal(label, actual, expected) {
  check(label, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
}

const cfg = {
  autoApply: true,
  force: true,
  maxPerRound: 2,
  retryAfterMinutes: 60,
  operationTimeoutMinutes: 5,
  exclude: ['cc-*'],
  marketBase: '',
}

// Round 1: two applies (one success, one failure), one deferred by maxPerRound,
// one excluded by the wildcard.
{
  const host = await makeMarket()
  const events = []
  const run = (state) => runRound({ base: host.base, cfg, state, log: (event) => events.push(event), sleep: async () => {}, now: Date.now })
  const first = await run({})
  equal('round 1 checked', first.checked, 5)
  equal('round 1 candidates', first.updatable, 3)
  equal('round 1 outcomes', first.results.map((entry) => [entry.name, entry.outcome]), [
    ['aa-plugin', 'updated'],
    ['bb-plugin', 'failed'],
    ['@scope/dd', 'deferred'],
  ])
  equal('round 1 installed version', first.results[0].to, '1.0.1')
  equal('round 1 restart flag', first.results[0].restartRequired, true)
  equal('round 1 failure code', first.results[1].code, 'RELEASE_TOO_FRESH')
  check('round 1 cools down the failed package', typeof first.cooldown['bb-plugin'] === 'string', first.cooldown)
  check('round 1 leaves the success alone', first.cooldown['aa-plugin'] === undefined, first.cooldown)
  check('round 1 posts force:true', host.market.posts.every((body) => body.force === true), host.market.posts)
  equal('round 1 posted packages', host.market.posts.map((body) => body.packageName), ['aa-plugin', 'bb-plugin'])
  check('round 1 logged a summary', events.some((event) => event.event === 'round.summary'))
  check('round 1 logged a completion', events.some((event) => event.event === 'round.done'))

  // Round 2: the cooled package is skipped without a request; the deferred one runs.
  const postedBefore = host.market.posts.length
  const second = await run(first)
  equal('round 2 outcomes', second.results.map((entry) => [entry.name, entry.outcome]), [
    ['bb-plugin', 'cooldown'],
    ['@scope/dd', 'updated'],
  ])
  equal('round 2 posted only the deferred package', host.market.posts.length, postedBefore + 1)
  equal('round 2 posted package', host.market.posts.at(-1).packageName, '@scope/dd')
  await host.close()
}

// Round 3: the market is busy — the queue stops instead of hammering it.
{
  const host = await makeMarket()
  host.market.busy = true
  const state = await runRound({ base: host.base, cfg, state: {}, sleep: async () => {}, now: Date.now })
  equal('busy round outcomes', state.results.map((entry) => entry.outcome), ['busy', 'deferred', 'deferred'])
  check('busy is not cooled down', Object.keys(state.cooldown).length === 0, state.cooldown)

  // Report-only mode never posts.
  const postedBefore = host.market.posts.length
  const dry = await runRound({ base: host.base, cfg: { ...cfg, autoApply: false }, state: {}, sleep: async () => {}, now: Date.now })
  equal('report-only offers all candidates', dry.results.map((entry) => entry.outcome), ['offered', 'offered', 'offered'])
  equal('report-only posts nothing', host.market.posts.length, postedBefore)
  host.market.busy = false
  await host.close()
}

// Round 4: no port and no override is an error, not a crash.
{
  const offline = await runRound({ base: '', cfg, state: {}, sleep: async () => {}, now: Date.now })
  check('missing base is reported', typeof offline.error === 'string' && offline.error.includes('no market base url'), offline.error)
  const unreachable = await runRound({ base: 'http://127.0.0.1:1', cfg, state: {}, sleep: async () => {}, now: Date.now })
  check('unreachable market is reported', typeof unreachable.error === 'string' && unreachable.error.startsWith('summary failed'), unreachable.error)
}

// Round 5: the internal market routes. A package with a mature target installs
// exactly that version; a held package is reported and never cooled down; a
// stale pin comes back as a hold, not a failure.
function makeInternalMarket() {
  const market = { posts: [], eligible: '1.0.1', listedEligible: '1.0.1' }
  const updates = () => ({
    'aa-plugin': { latest: '1.0.3', eligibleVersion: market.listedEligible ?? market.eligible, updateAvailable: true },
    'bb-plugin': { latest: '2.0.5', eligibleVersion: null, updateAvailable: true, heldUpdate: { latest: '2.0.5', until: '2026-12-20T00:00:00.000Z' } },
  })
  const send = (response, status, payload) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(payload))
  }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname === '/dsh-market/api/v1/updates/summary') {
      return send(response, 200, {
        checked: 4,
        updatable: 2,
        packages: [
          { name: 'aa-plugin', source: 'npm', installedVersion: '1.0.0', latestVersion: '1.0.3' },
          { name: 'bb-plugin', source: 'npm', installedVersion: '2.0.0', latestVersion: '2.0.5' },
        ],
      })
    }
    if (request.method === 'GET' && url.pathname === '/dsh-market/updates') {
      return send(response, 200, { updates: updates() })
    }
    if (request.method === 'POST' && url.pathname === '/dsh-market/update') {
      let raw = ''
      request.on('data', (chunk) => { raw += chunk })
      request.on('end', () => {
        const body = JSON.parse(raw === '' ? '{}' : raw)
        market.posts.push(body)
        if (body.eligibleVersion !== market.eligible) {
          return send(response, 409, { staleTarget: true, error: '当前最新版仍在等待期' })
        }
        send(response, 200, { ok: true, version: market.eligible, activation: { 'aa-plugin': { state: 'restart' } }, hot: false, needsRefresh: true, compatibility: { rollbackId: 'rb-1' } })
      })
      return undefined
    }
    return send(response, 404, { error: 'not found' })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ market, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => server.close(done)) })
    })
  })
}
{
  const host = await makeInternalMarket()
  const run = (state) => runRound({ base: host.base, cfg, state, sleep: async () => {}, now: Date.now })
  const first = await run({})
  equal('internal round outcomes', first.results.map((entry) => [entry.name, entry.outcome]), [
    ['aa-plugin', 'updated'],
    ['bb-plugin', 'held'],
  ])
  equal('internal round installed the mature target', first.results[0].to, '1.0.1')
  equal('internal round restart flag', first.results[0].restartRequired, true)
  equal('internal round hold carries the maturity time', first.results[1].until, '2026-12-20T00:00:00.000Z')
  equal('internal round posted the pin only', host.market.posts, [{ name: 'aa-plugin', eligibleVersion: '1.0.1' }])
  check('held package is not cooled down', Object.keys(first.cooldown).length === 0, first.cooldown)
  check('internal round counted the hold', first.held === 1, first.held)

  // The market re-resolved its target between the list and the click.
  host.market.listedEligible = '1.0.1'
  host.market.eligible = '0.9.9'
  const stale = await run(first)
  equal('stale pin is a hold', stale.results.map((entry) => [entry.name, entry.outcome]), [['aa-plugin', 'held'], ['bb-plugin', 'held']])
  equal('stale pin code', stale.results[0].code, 'TARGET_HELD')
  check('stale pin is not cooled down', Object.keys(stale.cooldown).length === 0, stale.cooldown)
  await host.close()
}

// While an Agent is mid-turn nothing is installed: the round reports what is
// due and the next cycle picks it up, without spending a cooldown.
{
  const host = await makeMarket()
  const events = []
  const report = await runRound({ base: host.base, cfg, state: {}, log: (event) => events.push(event), sleep: async () => {}, now: Date.now, busy: 'agents-running' })
  equal('paused round outcomes', report.results.map((entry) => entry.outcome), ['paused', 'paused', 'paused'])
  equal('paused round reason', report.paused, 'agents-running')
  equal('paused round installs nothing', host.market.posts.length, 0)
  check('paused round writes no cooldown', Object.keys(report.cooldown).length === 0, report.cooldown)
  check('paused round is logged', events.some((event) => event.event === 'round.paused' && event.reason === 'agents-running'))
  check('paused round cannot request a restart', report.restartRequired === undefined, report.restartRequired)
  await host.close()
}

// The restart gate: only when asked for, only while every Agent is idle.
{
  const base = { enabled: true, requireIdleAgents: true, inventory: [{ id: 'a', status: 'idle' }, { id: 'b', status: 'waiting' }], lastRequestedAt: null, now: Date.parse('2026-12-10T10:00:00Z') }
  equal('restart off by config', restartDecision({ ...base, enabled: false }).reason, 'disabled')
  equal('restart allowed when idle', restartDecision(base).allowed, true)
  equal('restart blocked by a running Agent', restartDecision({ ...base, inventory: [{ id: 'a', status: 'running' }] }), { allowed: false, reason: 'agents-running', agents: 1 })
  equal('restart needs an inventory', restartDecision({ ...base, inventory: null }).reason, 'inventory-unavailable')
  equal('idle check can be waived', restartDecision({ ...base, inventory: null, requireIdleAgents: false }).allowed, true)
  const recently = new Date(base.now - 60_000).toISOString()
  equal('restart has a ten-minute floor', restartDecision({ ...base, lastRequestedAt: recently }).reason, 'recently-restarted')
  const longAgo = new Date(base.now - 11 * 60_000).toISOString()
  equal('restart allowed after the floor', restartDecision({ ...base, lastRequestedAt: longAgo }).allowed, true)
}

if (failures.length === 0) {
  console.log(`ok — ${passed} checks passed`)
} else {
  console.error(`${failures.length} check(s) failed, ${passed} passed`)
  process.exitCode = 1
}
