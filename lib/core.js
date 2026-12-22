/**
 * dsh-plugin-auto-updater — one update round, driven by the host's own
 * plugin-manager service instead of any HTTP surface.
 *
 * The service is the same in-process component the plugin market and the
 * plugin manager page use: it reads the profile inventory, lists registry
 * versions (`pnpm view`), and installs through pnpm with its own checks and
 * rollback. This module only decides which packages are due and which of
 * their versions is old enough to take.
 */

const RELEASE_AGE = /release[- ]?age|minimumReleaseAge|minimum_release_age|NO_MATURE_MATCHING_VERSION/iu
// Host-state races that a later round can clear without a wait: a caller that
// landed inside an HMR transaction (updateBundle refuses to nest), or a
// profile write lock held by another operation for longer than its wait.
const TRANSIENT = /HMR transactions cannot be nested|timed out waiting for the writer lock|another plugin operation|operation (?:already )?in progress/iu

function errorText(error) {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : JSON.stringify(error)
}

const isReleaseAge = (code, message) => RELEASE_AGE.test(`${code ?? ''} ${message ?? ''}`)
const isTransient = (code, message) => TRANSIENT.test(`${code ?? ''} ${message ?? ''}`)

/**
 * Exact names, `@scope/*`, or a trailing `*` (case-insensitive). Only this
 * plugin itself is kept out by default: replacing the code that is currently
 * running the round would reload it mid-round. The market is updated via the
 * host pluginManager like any other bundle.
 */
export function excludeHit(name, patterns) {
  const lowered = String(name ?? '').toLowerCase()
  for (const raw of patterns ?? []) {
    if (typeof raw !== 'string') continue
    const pattern = raw.trim().toLowerCase()
    if (pattern === '') continue
    if (pattern === lowered) return true
    if (pattern.endsWith('*') && lowered.startsWith(pattern.slice(0, -1))) return true
  }
  return false
}

/** Always excluded: this plugin's own name, so a round never replaces itself. */
export const DEFAULT_EXCLUDE = ['dsh-plugin-auto-updater']

/** User exclusions plus the names this plugin must never replace itself. */
export function mergeExclude(value) {
  const entries = Array.isArray(value) ? value.filter((entry) => typeof entry === 'string' && entry.trim() !== '') : []
  const seen = new Set(entries.map((entry) => entry.toLowerCase()))
  for (const name of DEFAULT_EXCLUDE) {
    if (!seen.has(name)) entries.push(name)
  }
  return entries
}

/**
 * The restart gate: only when enabled, never right after a previous restart,
 * and only while every Agent is idle.
 */
export function restartDecision({ enabled, requireIdleAgents, inventory, lastRequestedAt, now }) {
  if (enabled !== true) return { allowed: false, reason: 'disabled' }
  if (typeof lastRequestedAt === 'string') {
    const last = Date.parse(lastRequestedAt)
    if (Number.isFinite(last) && now - last < 10 * 60_000) return { allowed: false, reason: 'recently-restarted' }
  }
  if (requireIdleAgents !== false) {
    if (!Array.isArray(inventory)) return { allowed: false, reason: 'inventory-unavailable' }
    const running = inventory.filter((agent) => agent !== null && typeof agent === 'object' && agent.status === 'running').length
    if (running > 0) return { allowed: false, reason: 'agents-running', agents: running }
  }
  return { allowed: true }
}

/** Keep only cooldowns that are still in effect; expired ones are dropped so
 * the report and state do not keep naming packages that are free to update. */
function sweepCooldown(cooldown, now) {
  const kept = {}
  for (const [name, until] of Object.entries(cooldown ?? {})) {
    const parsed = Date.parse(until)
    if (Number.isFinite(parsed) && parsed > now) kept[name] = until
  }
  return kept
}

/** A version offered on npm's `latest` channel. Listings from older hosts
 * without `tags` are accepted as-is; a listing with tags must carry `latest`
 * so next/rc-only builds are never auto-installed. */
function isLatestChannel(entry) {
  if (!Array.isArray(entry.tags)) return true
  return entry.tags.includes('latest')
}

/**
 * Pick the newest installable version from a `listVersions` listing: stable,
 * a declared bundle for this DSH, not deprecated, not incompatible, offered on
 * the `latest` channel, and past the release-age window (when one is
 * configured). Returns the newest `latest`-channel version, the hold time of
 * any otherwise-qualified version still inside the window, and how many newer
 * versions were skipped because they only live on another dist-tag.
 */
export function selectTarget(versions, now, releaseAgeMinutes) {
  let target = null
  let holdUntil = null
  let latestVersion = null
  let skippedChannel = 0
  for (const entry of versions ?? []) {
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.version !== 'string') continue
    if (entry.prerelease === true) continue
    if (entry.bundle !== true) continue
    if (entry.deprecated !== undefined) continue
    if (entry.incompatible !== undefined) continue
    if (!isLatestChannel(entry)) {
      skippedChannel += 1
      continue
    }
    if (latestVersion === null) latestVersion = entry.version
    if (releaseAgeMinutes > 0) {
      const published = typeof entry.publishedAt === 'string' ? Date.parse(entry.publishedAt) : Number.NaN
      if (!Number.isFinite(published)) continue
      const matureAt = published + releaseAgeMinutes * 60_000
      if (matureAt > now) {
        if (holdUntil === null || matureAt < holdUntil) holdUntil = matureAt
        continue
      }
    }
    if (target === null) target = entry
  }
  return {
    target,
    holdUntil: holdUntil === null ? null : new Date(holdUntil).toISOString(),
    latestVersion,
    skippedChannel,
  }
}

function failed(name, from, code, message, retryable, extra = {}) {
  return { name, outcome: 'failed', from, code, message, retryable: retryable !== false, ...extra }
}

async function applyOne({ manager, cfg, name, installedVersion, log, now }) {
  let listed
  try {
    listed = await manager.listVersions(name)
  } catch (error) {
    return failed(name, installedVersion, 'LIST_FAILED', errorText(error), true)
  }
  if (listed === null || typeof listed !== 'object') {
    return failed(name, installedVersion, 'LIST_FAILED', 'no version listing was returned', true)
  }
  if (listed.status !== 'listed') {
    const problem = typeof listed.problem === 'string' && listed.problem !== '' ? listed.problem : 'unknown'
    const retryable = problem === 'network' || problem === 'unknown'
    return failed(name, installedVersion, `LIST_${problem.replaceAll('-', '_').toUpperCase()}`, listed.reason ?? `version listing refused (${problem})`, retryable)
  }
  if (!Array.isArray(listed.versions) || listed.versions.length === 0) {
    return { name, outcome: 'current', from: installedVersion, latestVersion: installedVersion }
  }
  const nowMs = now()
  const { target, holdUntil, latestVersion: newest, skippedChannel } = selectTarget(listed.versions, nowMs, cfg.releaseAgeMinutes)
  const latestVersion = newest ?? installedVersion
  if (target === null) {
    if (holdUntil !== null) {
      return {
        name,
        outcome: 'held',
        from: installedVersion,
        latestVersion,
        until: holdUntil,
        message: `newer versions are still inside the ${cfg.releaseAgeMinutes}-minute release-age hold`,
      }
    }
    if (newest !== null) {
      return {
        name,
        outcome: 'held',
        from: installedVersion,
        latestVersion,
        message: 'newer versions do not carry a publication time; cannot check the release-age hold',
      }
    }
    // Newer versions exist only on non-latest dist-tags (next, rc, ...):
    // the installed release is the newest one offered on this channel.
    return {
      name,
      outcome: 'current',
      from: installedVersion,
      latestVersion: installedVersion,
      ...(skippedChannel > 0 ? { skippedChannel } : {}),
    }
  }
  log({ event: 'update.start', name, from: installedVersion, to: target.version, latestVersion, via: 'plugin-manager' })
  let settlement
  try {
    settlement = await manager.updateBundle(name, target.version, {})
  } catch (error) {
    const message = errorText(error)
    return failed(name, installedVersion, 'UPDATE_ERROR', message, true, {
      to: target.version,
      latestVersion,
      ...(isTransient('UPDATE_ERROR', message) ? { transient: true } : {}),
    })
  }
  const result = settlement !== null && typeof settlement === 'object' && settlement.result !== null && typeof settlement.result === 'object'
    ? settlement.result
    : {}
  const application = typeof result.application === 'string' ? result.application : 'failed'
  const to = typeof result.version === 'string' && result.version !== '' ? result.version : target.version
  if (application === 'applied' || application === 'restart-required') {
    const restartRequired = application === 'restart-required'
    return {
      name,
      outcome: 'updated',
      from: installedVersion,
      to,
      latestVersion,
      restartRequired,
      ...(restartRequired ? { restartReason: typeof result.restartReason === 'string' ? result.restartReason : 'restart-required' } : {}),
    }
  }
  if (application === 'cancelled') {
    return { name, outcome: 'cancelled', from: installedVersion, to: target.version, latestVersion, message: 'the update was cancelled' }
  }
  const code = typeof result.error?.code === 'string' ? result.error.code : 'UPDATE_FAILED'
  const message = typeof result.error?.diagnostic === 'string'
    ? result.error.diagnostic
    : typeof result.error?.message === 'string'
      ? result.error.message
      : `update failed at ${typeof result.stage === 'string' ? result.stage : 'install'}`
  if (isReleaseAge(code, message)) {
    return { name, outcome: 'held', from: installedVersion, to: target.version, latestVersion, code, message }
  }
  return failed(name, installedVersion, code, message, true, {
    to: target.version,
    latestVersion,
    ...(isTransient(code, message) ? { transient: true } : {}),
  })
}

/**
 * Run one round against the plugin manager. Never throws to the caller: a
 * failure to list or install is recorded on the report so the timer keeps going.
 */
export async function runRound({ manager, cfg, state, log = () => {}, now = Date.now, headless = false, busy = null }) {
  const startedAt = new Date(now()).toISOString()
  const cooldown = sweepCooldown(state.cooldown ?? {}, now())
  const report = { startedAt, checked: 0, updatable: 0, results: [], cooldown, error: null }

  if (manager === null || manager === undefined || typeof manager.listBundles !== 'function') {
    report.error = 'pluginManager service unavailable'
    return report
  }

  let bundles
  try {
    bundles = await manager.listBundles()
  } catch (error) {
    report.error = `could not list plugins: ${errorText(error)}`
    return report
  }
  const installed = Array.isArray(bundles)
    ? bundles.filter((bundle) => bundle !== null && typeof bundle === 'object'
      && bundle.availability === 'profile'
      && bundle.installed === true
      && typeof bundle.version === 'string')
    : []
  report.checked = installed.length
  const candidates = installed.filter((bundle) => bundle.update === 'registry' && !excludeHit(bundle.name, cfg.exclude))
  // `update === 'registry'` is the bundle's source kind, never an availability
  // signal: it stays set for every remote-sourced bundle even when the installed
  // version is already the newest one. Availability comes from the listings
  // below, so the candidate pool is reported under its own name.
  report.candidates = candidates.length
  // Rotate the attempt order. With a per-round cap, always walking the same
  // list from the top permanently starves the tail: those packages never get
  // past `maxPerRound` and quietly stay behind their latest version forever.
  const attempted = { ...(state.attempted ?? {}) }
  report.attempted = attempted
  const lastAttempt = (name) => {
    const at = Date.parse(attempted[name] ?? '')
    return Number.isFinite(at) ? at : -Infinity
  }
  const ordered = candidates.slice().sort((a, b) => lastAttempt(a.name) - lastAttempt(b.name))
  log({
    event: 'round.summary',
    checked: report.checked,
    candidates: report.candidates,
    packages: candidates.map((bundle) => `${bundle.name}@${bundle.version}`),
  })

  if (busy !== null && busy !== undefined) {
    report.paused = busy
    report.results = candidates.map((bundle) => ({ name: bundle.name, outcome: 'paused', from: bundle.version, reason: busy }))
    log({ event: 'round.paused', reason: busy, packages: report.results.map((entry) => entry.name) })
    log({ event: 'round.done', checked: report.checked, candidates: report.candidates, updatable: 0, results: report.results })
    return report
  }

  if (!cfg.autoApply) {
    report.results = candidates.map((bundle) => ({ name: bundle.name, outcome: 'offered', from: bundle.version }))
    log({ event: 'round.done', checked: report.checked, candidates: report.candidates, updatable: 0, results: report.results })
    return report
  }

  let started = 0
  for (const bundle of ordered) {
    const name = bundle.name
    const installedVersion = bundle.version
    const until = cooldown[name]
    if (typeof until === 'string' && Date.parse(until) > now()) {
      attempted[name] = new Date(now()).toISOString()
      report.results.push({ name, outcome: 'cooldown', from: installedVersion, until })
      continue
    }
    if (started >= cfg.maxPerRound) {
      report.results.push({ name, outcome: 'deferred', from: installedVersion })
      continue
    }
    started += 1
    attempted[name] = new Date(now()).toISOString()
    const entry = await applyOne({ manager, cfg, name, installedVersion, log, now })
    report.results.push(entry)
    if (entry.outcome === 'updated') {
      delete cooldown[name]
      report.applied = (report.applied ?? 0) + 1
      if (headless !== true && entry.restartRequired === true) report.restartRequired = true
    } else if (entry.outcome === 'failed') {
      report.failed = (report.failed ?? 0) + 1
      // A transient host race is retried next round instead of being parked
      // behind the multi-hour failure cooldown.
      if (entry.retryable !== false && entry.transient !== true) cooldown[name] = new Date(now() + cfg.retryAfterMinutes * 60_000).toISOString()
    } else if (entry.outcome === 'held') {
      report.held = (report.held ?? 0) + 1
    }
  }
  // Confirmed availability: a listing named a version other than the one in
  // place, and that version is still newer after this round's installations.
  report.updatable = report.results.filter((entry) => typeof entry.latestVersion === 'string'
    && entry.latestVersion !== entry.from
    && !(entry.outcome === 'updated' && entry.to === entry.latestVersion)).length
  log({ event: 'round.done', checked: report.checked, candidates: report.candidates, updatable: report.updatable, results: report.results })
  return report
}
