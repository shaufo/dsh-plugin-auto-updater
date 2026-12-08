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
import { runRound } from '../lib/core.js'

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

if (failures.length === 0) {
  console.log(`ok — ${passed} checks passed`)
} else {
  console.error(`${failures.length} check(s) failed, ${passed} passed`)
  process.exitCode = 1
}
