/**
 * Smoke test for the update round, against a fake in-process plugin manager.
 *
 *   node test/smoke.mjs
 *
 * The fake mirrors the host plugin-manager service shape: listBundles(),
 * listVersions(name) and updateBundle(name, version, options). Nothing is
 * installed and no host is needed.
 */
import { excludeHit, mergeExclude, restartDecision, runRound, selectTarget } from '../lib/core.js'

const NOW = Date.parse('2026-12-15T12:00:00.000Z')
const hoursAgo = (n) => new Date(NOW - n * 60 * 60_000).toISOString()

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

function version(overrides) {
  return { tags: ['latest'], prerelease: false, bundle: true, ...overrides }
}

function bundle(name, versionValue, extra = {}) {
  return { name, availability: 'profile', installed: true, version: versionValue, update: 'registry', enabled: true, source: name, ...extra }
}

function makeManager({ bundles, versions, failure = null, installedVersionAfter = null, delayMs = 0 } = {}) {
  const manager = {
    calls: [],
    bundles: bundles.map((entry) => ({ ...entry })),
    async listBundles() {
      manager.calls.push({ op: 'listBundles' })
      return manager.bundles.map((entry) => ({ ...entry }))
    },
    async listVersions(name, options) {
      manager.calls.push({ op: 'listVersions', name, options })
      const answer = typeof versions === 'function' ? versions(name) : versions?.[name]
      if (answer instanceof Error) throw answer
      return answer
    },
    async updateBundle(name, versionValue, options) {
      manager.calls.push({ op: 'updateBundle', name, version: versionValue, options })
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
      if (failure !== null) {
        const result = typeof failure === 'function' ? failure(name, versionValue) : failure
        return { from: '?', to: versionValue, step: 'install', result }
      }
      if (installedVersionAfter !== null) {
        const row = manager.bundles.find((entry) => entry.name === name)
        if (row !== undefined) row.version = installedVersionAfter
      }
      return { from: versionValue, to: versionValue, step: 'install', result: { changed: true, application: 'restart-required', stage: 'install', target: name, version: versionValue, restartReason: 'no-hmr' } }
    },
  }
  return manager
}

const cfg = {
  autoApply: true,
  maxPerRound: 10,
  retryAfterMinutes: 60,
  releaseAgeMinutes: 1440,
  exclude: ['dsh-market', 'dsh-plugin-auto-updater'],
  pauseWhileAgentsRun: true,
}

// --- excludeHit ---
equal('exclude exact', excludeHit('dshmarket', ['dshmarket']), true)
equal('exclude case-insensitive', excludeHit('DSHMarket', ['dshmarket']), true)
equal('exclude scope glob', excludeHit('@copyLeе/dsh-computer-use', ['@copylee/*']), false)
equal('exclude scope star', excludeHit('@copylee/dsh-computer-use', ['@copylee/*']), true)
equal('exclude trailing star', excludeHit('dsh-free-search', ['dsh-free-*']), true)
equal('exclude non-match', excludeHit('other-plugin', ['dsh-free-*']), false)
// --- default exclude: the market is updatable, only the updater itself is skipped ---
equal('default exclude omits the plugin market', mergeExclude(undefined).includes('dshmarket'), false)
equal('default exclude keeps the updater itself', mergeExclude(undefined).includes('dsh-plugin-auto-updater'), true)
equal('default exclude keeps user entries', mergeExclude(['dsh-free-search']).includes('dsh-free-search'), true)

// --- selectTarget ---
{
  const versions = [
    version({ version: '1.2.0', publishedAt: hoursAgo(1) }),
    version({ version: '1.1.0', publishedAt: hoursAgo(30) }),
    version({ version: '1.0.0', publishedAt: hoursAgo(100) }),
  ]
  const picked = selectTarget(versions, NOW, 1440)
  equal('selectTarget skips the release still inside the age window', picked.target?.version, '1.1.0')
  equal('selectTarget reports when the held version matures', picked.holdUntil, new Date(Date.parse(hoursAgo(1)) + 1440 * 60_000).toISOString())
  const off = selectTarget(versions, NOW, 0)
  equal('release age 0 takes the newest', off.target?.version, '1.2.0')
  equal('release age 0 has no hold', off.holdUntil, null)
  const allHeld = selectTarget([version({ version: '2.0.0', publishedAt: hoursAgo(2) })], NOW, 1440)
  equal('all inside window is a hold', allHeld.target, null)
  check('hold carries an until', typeof allHeld.holdUntil === 'string', allHeld.holdUntil)
}
{
  const skipped = [
    version({ version: '3.0.0', prerelease: true, publishedAt: hoursAgo(500) }),
    version({ version: '2.1.0', bundle: false, publishedAt: hoursAgo(500) }),
    version({ version: '2.0.0', deprecated: 'use 1.x', publishedAt: hoursAgo(500) }),
    version({ version: '1.9.0', incompatible: { reason: 'host too old' }, publishedAt: hoursAgo(500) }),
    version({ version: '1.8.0', publishedAt: undefined }),
    version({ version: '1.7.0', publishedAt: hoursAgo(500) }),
  ]
  equal('prerelease/non-bundle/deprecated/incompatible/no-date skipped', selectTarget(skipped, NOW, 1440).target?.version, '1.7.0')
}
// --- Latest-channel selection: next/untagged builds are never auto-installed ---
{
  const versions = [
    version({ version: '4.17.25', tags: ['next'], publishedAt: hoursAgo(500) }),
    version({ version: '4.17.24', tags: [], publishedAt: hoursAgo(500) }),
    version({ version: '4.17.1', publishedAt: hoursAgo(500) }),
  ]
  const picked = selectTarget(versions, NOW, 1440)
  equal('selectTarget ignores next/untagged versions', picked.target?.version, '4.17.1')
  equal('selectTarget reports the newest latest-channel version', picked.latestVersion, '4.17.1')
  equal('selectTarget counts skipped other-channel versions', picked.skippedChannel, 2)
  const legacy = { version: '1.0.2', prerelease: false, bundle: true, publishedAt: hoursAgo(500) }
  equal('entries without tags (older host) stay eligible', selectTarget([legacy], NOW, 1440).target?.version, '1.0.2')
  const onlyNext = selectTarget([versions[0], versions[1]], NOW, 1440)
  equal('only other-channel versions leave no target', onlyNext.target, null)
  equal('only other-channel versions leave no latestVersion', onlyNext.latestVersion, null)
}

// --- manager unavailable / listing failure ---
{
  const missing = await runRound({ manager: null, cfg, state: {}, now: () => NOW })
  equal('no manager is reported', missing.error, 'pluginManager service unavailable')
  const bad = makeManager({ bundles: [], versions: {}, failure: null })
  bad.listBundles = async () => { throw new Error('boom') }
  const broken = await runRound({ manager: bad, cfg, state: {}, now: () => NOW })
  check('listing failure is reported', broken.error.startsWith('could not list plugins: boom'), broken.error)
}

// --- Round 1: candidates, success, restart flag, failure, cooldown, excluded ---
{
  const bundles = [
    bundle('aa-plugin', '1.0.0'),
    bundle('bb-plugin', '2.0.0'),
    bundle('dsh-market', '1.0.0'),
    bundle('dsh-plugin-auto-updater', '0.3.0'),
    bundle('cc-plugin', '1.0.0', { update: 'git' }),
    bundle('dd-plugin', '1.0.0', { installed: false }),
    bundle('ee-official', '1.0.0', { official: true, update: undefined }),
    { name: 'ff-no-version', availability: 'profile', installed: true },
  ]
  const versions = {
    'aa-plugin': { status: 'listed', installed: '1.0.0', versions: [version({ version: '1.0.1', publishedAt: hoursAgo(30) })] },
    'bb-plugin': { status: 'listed', installed: '2.0.0', versions: [version({ version: '2.0.1', publishedAt: hoursAgo(30) })] },
  }
  const manager = makeManager({
    bundles,
    versions,
    failure: (name) => name === 'bb-plugin'
      ? { changed: false, application: 'failed', stage: 'install', target: name, error: { code: 'operation-error', diagnostic: 'pnpm failed' } }
      : undefined,
  })
  // restore success path for aa-plugin: make failure return undefined only for bb
  const originalUpdate = manager.updateBundle
  manager.updateBundle = async (name, versionValue, options) => {
    manager.calls.push({ op: 'updateBundle', name, version: versionValue, options })
    if (name === 'bb-plugin') return { from: '2.0.0', to: versionValue, step: 'install', result: { changed: false, application: 'failed', stage: 'install', target: name, error: { code: 'operation-error', diagnostic: 'pnpm failed' } } }
    return { from: '1.0.0', to: versionValue, step: 'install', result: { changed: true, application: 'restart-required', stage: 'install', target: name, version: versionValue, restartReason: 'no-hmr' } }
  }
  const events = []
  const report = await runRound({ manager, cfg, state: {}, log: (event) => events.push(event), now: () => NOW })
  equal('round checked counts profile installed semver bundles', report.checked, 6)
  equal('round candidates counts remote-sourced installs after excludes', report.candidates, 2)
  equal('round updatable counts versions still pending after the round', report.updatable, 1)
  equal('round outcomes', report.results.map((entry) => [entry.name, entry.outcome]), [['aa-plugin', 'updated'], ['bb-plugin', 'failed']])
  equal('updated version', report.results[0].to, '1.0.1')
  equal('updated reports restartRequired', report.results[0].restartRequired, true)
  equal('updated sets report.restartRequired (not headless)', report.restartRequired, true)
  equal('failed code', report.results[1].code, 'operation-error')
  equal('failed diagnostic', report.results[1].message, 'pnpm failed')
  check('failed package is cooled down', typeof report.cooldown['bb-plugin'] === 'string', report.cooldown)
  check('successful package is not cooled down', report.cooldown['aa-plugin'] === undefined, report.cooldown)
  equal('update used () options', manager.calls.filter((call) => call.op === 'updateBundle').map((call) => [call.name, call.version, call.options]), [['aa-plugin', '1.0.1', {}], ['bb-plugin', '2.0.1', {}]])
  check('logged round.summary', events.some((event) => event.event === 'round.summary'))
  check('logged update.start', events.some((event) => event.event === 'update.start' && event.name === 'aa-plugin'))
  check('logged round.done', events.some((event) => event.event === 'round.done'))
}

// --- Round rotation: the per-round cap must not starve the tail of the list ---
{
  const bundles = [bundle('aa-plugin', '1.0.0'), bundle('bb-plugin', '1.0.0'), bundle('cc-plugin', '1.0.0')]
  const versions = {
    'aa-plugin': { status: 'listed', installed: '1.0.0', versions: [version({ version: '1.0.1', publishedAt: hoursAgo(30) })] },
    'bb-plugin': { status: 'listed', installed: '1.0.0', versions: [version({ version: '1.0.1', publishedAt: hoursAgo(30) })] },
    'cc-plugin': { status: 'listed', installed: '1.0.0', versions: [version({ version: '1.0.1', publishedAt: hoursAgo(30) })] },
  }
  const manager = makeManager({ bundles, versions })
  const capped = { ...cfg, maxPerRound: 1 }
  const tried = []
  let state = {}
  for (let round = 0; round < 3; round += 1) {
    const report = await runRound({ manager, cfg: capped, state, now: () => NOW })
    tried.push(report.results.find((entry) => entry.outcome !== 'deferred')?.name)
    state = { attempted: report.attempted }
  }
  equal('cap one still reaches every package across rounds', new Set(tried).size, 3)
}

// --- Round 2: held by release age; no cooldown; next maturity reported ---
{
  const bundles = [bundle('fresh-plugin', '1.0.0')]
  const versions = {
    'fresh-plugin': {
      status: 'listed',
      installed: '1.0.0',
      versions: [
        version({ version: '1.1.0', publishedAt: hoursAgo(1) }),
        version({ version: '1.0.5', publishedAt: hoursAgo(2) }),
      ],
    },
  }
  const manager = makeManager({ bundles, versions })
  const report = await runRound({ manager, cfg, state: {}, now: () => NOW })
  equal('held outcome', report.results.map((entry) => [entry.name, entry.outcome]), [['fresh-plugin', 'held']])
  equal('held latest version', report.results[0].latestVersion, '1.1.0')
  equal('held until first maturity', report.results[0].until, new Date(Date.parse(hoursAgo(2)) + 1440 * 60_000).toISOString())
  equal('held counted', report.held, 1)
  check('held is not cooled down', report.cooldown['fresh-plugin'] === undefined, report.cooldown)
  equal('held never calls updateBundle', manager.calls.filter((call) => call.op === 'updateBundle').length, 0)
}

// --- Round 2b: a package with only next-channel versions is current, not held ---
{
  const bundles = [bundle('thinking-plugin', '4.17.1')]
  const versions = {
    'thinking-plugin': {
      status: 'listed',
      installed: '4.17.1',
      versions: [
        version({ version: '4.17.25', tags: ['next'], publishedAt: hoursAgo(1) }),
        version({ version: '4.17.24', tags: [], publishedAt: hoursAgo(2) }),
      ],
    },
  }
  const manager = makeManager({ bundles, versions })
  const report = await runRound({ manager, cfg, state: {}, now: () => NOW })
  equal('next-only versions are current', report.results.map((entry) => [entry.name, entry.outcome]), [['thinking-plugin', 'current']])
  equal('next-only reports no pending update', report.updatable, 0)
  equal('next-only never calls updateBundle', manager.calls.filter((call) => call.op === 'updateBundle').length, 0)
}

// --- Round 3: packager-level release-age error is a hold, not a failure ---
{
  const bundles = [bundle('age-plugin', '1.0.0')]
  const versions = { 'age-plugin': { status: 'listed', installed: '1.0.0', versions: [version({ version: '1.1.0', publishedAt: hoursAgo(30) })] } }
  const manager = makeManager({
    bundles,
    versions,
    failure: { changed: false, application: 'failed', stage: 'install', target: 'age-plugin', error: { code: 'operation-error', diagnostic: 'ERR_PNPM_NO_MATURE_MATCHING_VERSION 1.1.0 was published less than the minimumReleaseAge' } },
  })
  const report = await runRound({ manager, cfg, state: {}, now: () => NOW })
  equal('release-age failure becomes held', report.results[0].outcome, 'held')
  check('release-age hold writes no cooldown', report.cooldown['age-plugin'] === undefined, report.cooldown)
}

// --- Round 4: max per round, cooldown skip, applied outcome, cancelled, empty ---
{
  const bundles = [bundle('p1', '1.0.0'), bundle('p2', '1.0.0'), bundle('p3', '1.0.0'), bundle('p4', '1.0.0')]
  const versions = {
    p1: { status: 'listed', installed: '1.0.0', versions: [version({ version: '1.0.1', publishedAt: hoursAgo(30) })] },
    p2: { status: 'listed', installed: '1.0.0', versions: [version({ version: '1.0.1', publishedAt: hoursAgo(30) })] },
    p3: { status: 'listed', installed: '1.0.0', versions: [] },
  }
  const manager = makeManager({ bundles, versions })
  manager.calls = []
  const report = await runRound({
    manager,
    cfg: { ...cfg, maxPerRound: 2 },
    state: { cooldown: { p4: new Date(NOW + 60_000).toISOString() } },
    now: () => NOW,
  })
  equal('round outcomes with limit and cooldown', report.results.map((entry) => [entry.name, entry.outcome]), [
    ['p1', 'updated'],
    ['p2', 'updated'],
    ['p3', 'deferred'],
    ['p4', 'cooldown'],
  ])
  equal('deferred never listed', manager.calls.filter((call) => call.op === 'listVersions').map((call) => call.name), ['p1', 'p2'])
  const currentRun = await runRound({
    manager,
    cfg,
    state: {},
    now: () => NOW,
  })
  const p3 = currentRun.results.find((entry) => entry.name === 'p3')
  equal('empty version list is current', p3?.outcome, 'current')

  const expired = await runRound({
    manager,
    cfg,
    state: { cooldown: { p1: new Date(NOW - 60_000).toISOString(), p2: new Date(NOW + 60_000).toISOString() } },
    now: () => NOW,
  })
  check('expired cooldown is dropped from the report', expired.cooldown.p1 === undefined, expired.cooldown)
  check('active cooldown is kept in the report', typeof expired.cooldown.p2 === 'string', expired.cooldown)
}

// --- Round 5: report-only, busy pause, refusal mapping ---
{
  const bundles = [bundle('p1', '1.0.0'), bundle('p2', '1.0.0')]
  const manager = makeManager({ bundles, versions: {} })
  const dry = await runRound({ manager, cfg: { ...cfg, autoApply: false }, state: {}, now: () => NOW })
  equal('report-only offers candidates', dry.results.map((entry) => [entry.name, entry.outcome]), [['p1', 'offered'], ['p2', 'offered']])
  equal('report-only never calls listVersions', manager.calls.filter((call) => call.op === 'listVersions').length, 0)

  const paused = await runRound({ manager, cfg, state: {}, now: () => NOW, busy: 'agents-running' })
  equal('busy pauses candidates', paused.results.map((entry) => entry.outcome), ['paused', 'paused'])
  equal('busy reason recorded', paused.paused, 'agents-running')
  equal('busy never calls listVersions', manager.calls.filter((call) => call.op === 'listVersions').length, 0)
}
{
  const bundles = [bundle('p1', '1.0.0'), bundle('p2', '1.0.0'), bundle('p3', '1.0.0')]
  const versions = {
    p1: { status: 'refused', problem: 'not-updatable', reason: 'not in a registry' },
    p2: { status: 'refused', problem: 'network', reason: 'ETIMEDOUT' },
    p3: { status: 'listed', installed: '1.0.0', versions: [version({ version: '1.0.1', publishedAt: hoursAgo(30) })] },
  }
  const manager = makeManager({ bundles, versions })
  const report = await runRound({ manager, cfg, state: {}, now: () => NOW })
  equal('refusal outcomes', report.results.map((entry) => [entry.name, entry.outcome]), [['p1', 'failed'], ['p2', 'failed'], ['p3', 'updated']])
  equal('not-updatable is not retryable', report.results[0].retryable, false)
  equal('network refusal is retryable', report.results[1].retryable, true)
  check('network refusal is cooled down', typeof report.cooldown.p2 === 'string', report.cooldown)
  check('not-updatable is not cooled down', report.cooldown.p1 === undefined, report.cooldown)
}

// --- Round 6: headless suppresses restart flag; restartReason carried; cancelled outcome ---
{
  const bundles = [bundle('p1', '1.0.0'), bundle('p2', '1.0.0')]
  const versions = {
    p1: { status: 'listed', installed: '1.0.0', versions: [version({ version: '1.0.1', publishedAt: hoursAgo(30) })] },
    p2: { status: 'listed', installed: '1.0.0', versions: [version({ version: '1.0.1', publishedAt: hoursAgo(30) })] },
  }
  const manager = makeManager({
    bundles,
    versions,
    failure: (name) => name === 'p2'
      ? { changed: false, application: 'cancelled', stage: 'install', target: name }
      : undefined,
  })
  manager.updateBundle = async (name, versionValue) => {
    manager.calls.push({ op: 'updateBundle', name, version: versionValue })
    if (name === 'p2') return { from: '1.0.0', to: versionValue, step: 'install', result: { changed: false, application: 'cancelled', stage: 'install', target: name } }
    return { from: '1.0.0', to: versionValue, step: 'install', result: { changed: true, application: 'restart-required', stage: 'install', target: name, version: versionValue, restartReason: 'no-hmr' } }
  }
  const report = await runRound({ manager, cfg, state: {}, now: () => NOW, headless: true })
  equal('headless keeps per-entry restartRequired', report.results[0].restartRequired, true)
  equal('headless carries restartReason', report.results[0].restartReason, 'no-hmr')
  equal('headless does not set report.restartRequired', report.restartRequired, undefined)
  equal('cancelled outcome', report.results[1].outcome, 'cancelled')
  check('cancelled does not cool down', report.cooldown.p2 === undefined, report.cooldown)
  equal('applied counts', report.applied, 1)
}
{
  const bundles = [bundle('p1', '1.0.0')]
  const versions = { p1: { status: 'listed', installed: '1.0.0', versions: [version({ version: '1.0.1', publishedAt: hoursAgo(30) })] } }
  const manager = makeManager({
    bundles,
    versions,
    failure: { changed: true, application: 'applied', stage: 'install', target: 'p1', version: '1.0.1' },
  })
  const report = await runRound({ manager, cfg, state: {}, now: () => NOW })
  equal('applied outcome is updated without restart', [report.results[0].outcome, report.results[0].restartRequired], ['updated', false])
  equal('applied does not set report.restartRequired', report.restartRequired, undefined)
}
{
  const bundles = [bundle('p1', '1.0.0')]
  const versions = { p1: { status: 'listed', installed: '1.0.0', versions: [version({ version: '1.0.1', publishedAt: hoursAgo(30) })] } }
  const manager = makeManager({ bundles, versions })
  manager.updateBundle = async () => { throw new Error('pipe closed') }
  const report = await runRound({ manager, cfg, state: {}, now: () => NOW })
  equal('throwing updateBundle is a failed entry', report.results[0].outcome, 'failed')
  equal('throwing updateBundle code', report.results[0].code, 'UPDATE_ERROR')
  check('throwing updateBundle is cooled down', typeof report.cooldown.p1 === 'string', report.cooldown)
}
{
  // Host races leave the package retryable next round instead of parked for hours.
  const bundles = [bundle('p1', '1.0.0')]
  const versions = { p1: { status: 'listed', installed: '1.0.0', versions: [version({ version: '1.0.1', publishedAt: hoursAgo(30) })] } }
  const manager = makeManager({ bundles, versions })
  manager.updateBundle = async () => {
    throw new Error('HMR transactions cannot be nested')
  }
  const report = await runRound({ manager, cfg, state: {}, now: () => NOW })
  equal('HMR nested error is failed', report.results[0].outcome, 'failed')
  equal('HMR nested error is marked transient', report.results[0].transient, true)
  check('HMR nested error writes no cooldown', report.cooldown.p1 === undefined, report.cooldown)

  const lockManager = makeManager({ bundles, versions })
  lockManager.updateBundle = async () => ({
    from: '1.0.0',
    to: '1.0.1',
    step: 'install',
    result: {
      changed: false,
      application: 'failed',
      stage: 'install',
      target: 'p1',
      error: { code: 'operation-error', diagnostic: 'atomic-write: timed out waiting for the writer lock at C:\\x\\package.json.lock' },
    },
  })
  const locked = await runRound({ manager: lockManager, cfg, state: {}, now: () => NOW })
  equal('writer lock timeout is marked transient', locked.results[0].transient, true)
  check('writer lock timeout writes no cooldown', locked.cooldown.p1 === undefined, locked.cooldown)
}

// --- The restart gate: only when asked for, only while every Agent is idle. ---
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
