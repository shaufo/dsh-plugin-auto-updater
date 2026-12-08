/**
 * dsh-plugin-auto-updater — market client + one update round.
 *
 * Talks to the dsh-market public v1 API over loopback:
 *   GET  /dsh-market/api/v1/updates/summary?force=1   -> { checked, updatable, packages[] }
 *   POST /dsh-market/api/v1/updates                   -> 202 { operation }
 *   GET  /dsh-market/api/v1/operations?operationId=x  -> { operation }
 *
 * The market is the only component that knows which release it may install
 * (bundle compatibility, release age, catalog/monorepo generations) and it is
 * the only one that installs atomically, verifies the compose and keeps a
 * rollback. So this plugin never runs pnpm itself — it queues operations and
 * watches them.
 *
 * Nothing here touches cordis or DSH services, so a whole round runs against a
 * fake server (see test/smoke.mjs).
 */

export const API_PREFIX = '/dsh-market/api/v1'

const SUMMARY_TIMEOUT_MS = 180_000
const MUTATION_TIMEOUT_MS = 60_000
const POLL_TIMEOUT_MS = 30_000
const POLL_INTERVAL_MS = 1_500
const COOLDOWN_SWEEP_MS = 90 * 24 * 60 * 60 * 1000
const TERMINAL_STATES = new Set(['succeeded', 'failed', 'cancelled', 'rolled-back'])

/** `@scope/*`, a trailing `*`, or an exact package name. */
export function excludeHit(name, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false
  const value = String(name).toLowerCase()
  for (const raw of patterns) {
    const pattern = String(raw ?? '').trim().toLowerCase()
    if (pattern === '') continue
    if (pattern === value) return true
    if (pattern.endsWith('*') && value.startsWith(pattern.slice(0, -1))) return true
  }
  return false
}

function errorText(error) {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? `: ${error.cause.message}` : ''
    return `${error.message}${cause}`
  }
  return String(error)
}

function describeHttp(response) {
  const failure = response.body?.failure
  const code = typeof failure?.code === 'string' ? failure.code : `HTTP_${response.status}`
  const message = typeof failure?.message === 'string'
    ? failure.message
    : typeof response.body?.error === 'string'
      ? response.body.error
      : (response.text ?? '').slice(0, 300) || `HTTP ${response.status}`
  return { code, message, retryable: failure?.retryable !== false }
}

async function readJson(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
      headers: { accept: 'application/json', ...(init?.headers ?? {}) },
    })
    const text = await response.text()
    let body = null
    if (text.length > 0) {
      try {
        body = JSON.parse(text)
      } catch {
        body = null
      }
    }
    return { status: response.status, ok: response.ok === true, body, text }
  } finally {
    clearTimeout(timer)
  }
}

function sweepCooldown(cooldown, at) {
  const kept = {}
  for (const [packageName, until] of Object.entries(cooldown)) {
    const when = Date.parse(until)
    if (!Number.isFinite(when)) continue
    if (when < at - COOLDOWN_SWEEP_MS) continue
    kept[packageName] = new Date(when).toISOString()
  }
  return kept
}

async function awaitOperation({ base, operation, cfg, fetchImpl, sleep, now, log }) {
  const deadline = now() + Math.max(1, cfg.operationTimeoutMinutes) * 60_000
  let view = operation
  for (;;) {
    if (TERMINAL_STATES.has(view.state)) {
      if (view.state === 'succeeded') {
        return {
          outcome: 'updated',
          state: view.state,
          installedVersion: view.installedVersion ?? null,
          restartRequired: view.outcome?.restartRequired === true,
          refreshRequired: view.outcome?.refreshRequired === true,
          rollbackAvailable: view.outcome?.rollback?.available === true,
        }
      }
      const code = typeof view.failure?.code === 'string' ? view.failure.code : view.state.toUpperCase()
      const message = typeof view.failure?.message === 'string'
        ? view.failure.message
        : (typeof view.progress?.detail === 'string' ? view.progress.detail : `operation ${view.state}`)
      return { outcome: view.state === 'cancelled' ? 'cancelled' : 'failed', state: view.state, code, message }
    }
    if (now() > deadline) {
      return {
        outcome: 'failed',
        state: view.state,
        code: 'OPERATION_TIMEOUT',
        message: `operation still ${view.state} after ${cfg.operationTimeoutMinutes} min`,
      }
    }
    await sleep(POLL_INTERVAL_MS)
    let poll
    try {
      poll = await readJson(fetchImpl, `${base}${API_PREFIX}/operations?operationId=${encodeURIComponent(view.operationId)}`, {}, POLL_TIMEOUT_MS)
    } catch (error) {
      return { outcome: 'failed', state: view.state, code: 'POLL_FAILED', message: errorText(error) }
    }
    if (!poll.ok || poll.body?.operation === undefined) {
      const detail = describeHttp(poll)
      return { outcome: 'failed', state: view.state, code: detail.code, message: detail.message }
    }
    const next = poll.body.operation
    if (next.state !== view.state) log({ event: 'operation.state', name: view.packageName, state: next.state })
    view = next
  }
}

/**
 * Start one update and follow it to a terminal state.
 * @returns a result fragment: { name, outcome, from, to?, code?, message? }
 */
async function applyOne({ base, cfg, pkg, fetchImpl, sleep, now, log }) {
  const name = pkg.name
  const from = pkg.installedVersion ?? null
  log({ event: 'update.start', name, from, to: pkg.latestVersion ?? null })
  let post
  try {
    post = await readJson(fetchImpl, `${base}${API_PREFIX}/updates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ packageName: name, force: cfg.force !== false }),
    }, MUTATION_TIMEOUT_MS)
  } catch (error) {
    return { name, outcome: 'failed', from, code: 'REQUEST_FAILED', message: errorText(error) }
  }
  const operation = post.body?.operation
  if ((post.status === 202 || post.status === 200) && typeof operation?.operationId === 'string') {
    const settled = await awaitOperation({ base, operation, cfg, fetchImpl, sleep, now, log })
    return { name, from, to: settled.installedVersion, latestVersion: pkg.latestVersion ?? null, ...settled }
  }
  const detail = describeHttp(post)
  return {
    name,
    outcome: detail.code === 'OPERATION_BUSY' ? 'busy' : 'failed',
    from,
    latestVersion: pkg.latestVersion ?? null,
    code: detail.code,
    message: detail.message,
    retryable: detail.retryable,
  }
}

/**
 * One full round: read the summary, apply what is due, return what happened.
 *
 * @param {object} options
 * @param {string} options.base        market origin, e.g. `http://127.0.0.1:56495`
 * @param {object} options.cfg         normalized plugin config
 * @param {object} [options.state]     previous round state (carries `cooldown`)
 * @param {Function} [options.log]     receives ndjson-ready event objects
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.sleep]
 * @param {Function} [options.now]
 */
export async function runRound({
  base,
  cfg,
  state = {},
  log = () => {},
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  headless = false,
}) {
  const startedAt = new Date(now()).toISOString()
  const cooldown = sweepCooldown(state.cooldown ?? {}, now())
  const report = { startedAt, base, checked: 0, updatable: 0, results: [], cooldown, error: null }
  if (typeof base !== 'string' || base === '') {
    report.error = 'no market base url (webServer port unavailable and marketBase unset)'
    return report
  }

  let summary
  try {
    const response = await readJson(fetchImpl, `${base}${API_PREFIX}/updates/summary?force=1`, {}, SUMMARY_TIMEOUT_MS)
    if (!response.ok || !Array.isArray(response.body?.packages)) {
      const detail = describeHttp(response)
      report.error = `summary failed: ${detail.code} ${detail.message}`
      return report
    }
    summary = response.body
  } catch (error) {
    report.error = `summary failed: ${errorText(error)}`
    return report
  }

  report.checked = Number.isFinite(summary.checked) ? summary.checked : 0
  const candidates = summary.packages.filter((pkg) => typeof pkg?.name === 'string' && !excludeHit(pkg.name, cfg.exclude))
  report.updatable = candidates.length
  log({ event: 'round.summary', checked: report.checked, updatable: report.updatable, packages: candidates.map((p) => `${p.name}@${p.installedVersion}->${p.latestVersion}`) })

  if (!cfg.autoApply) {
    for (const pkg of candidates) report.results.push({ name: pkg.name, outcome: 'offered', from: pkg.installedVersion, latestVersion: pkg.latestVersion })
    return report
  }

  let started = 0
  for (const pkg of candidates) {
    const until = cooldown[pkg.name]
    if (typeof until === 'string' && Date.parse(until) > now()) {
      report.results.push({ name: pkg.name, outcome: 'cooldown', from: pkg.installedVersion, latestVersion: pkg.latestVersion, until })
      continue
    }
    if (started >= cfg.maxPerRound) {
      report.results.push({ name: pkg.name, outcome: 'deferred', from: pkg.installedVersion, latestVersion: pkg.latestVersion })
      continue
    }
    started += 1
    const result = await applyOne({ base, cfg, pkg, fetchImpl, sleep, now, log })
    report.results.push(result)
    if (result.outcome === 'updated') {
      delete cooldown[pkg.name]
      if (!headless && result.restartRequired) report.restartRequired = true
    } else if (result.outcome === 'busy') {
      // The market serializes every install; the rest of the queue waits.
      for (const rest of candidates.slice(candidates.indexOf(pkg) + 1)) {
        report.results.push({ name: rest.name, outcome: 'deferred', from: rest.installedVersion, latestVersion: rest.latestVersion })
      }
      break
    } else if (result.retryable !== false) {
      cooldown[pkg.name] = new Date(now() + Math.max(1, cfg.retryAfterMinutes) * 60_000).toISOString()
    }
  }

  const applied = report.results.filter((r) => r.outcome === 'updated')
  const failed = report.results.filter((r) => r.outcome === 'failed')
  log({
    event: 'round.done',
    checked: report.checked,
    updatable: report.updatable,
    updated: applied.map((r) => `${r.name} ${r.from} -> ${r.to}`),
    failed: failed.map((r) => `${r.name}: ${r.code} ${r.message}`),
  })
  if (applied.length > 0) report.applied = applied.length
  if (failed.length > 0) report.failed = failed.length
  return report
}
