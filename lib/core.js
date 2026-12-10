/**
 * dsh-plugin-auto-updater — market client + one update round.
 *
 * Two market surfaces, in this order:
 *
 *   1. The market's own update list — the same one its UI reads:
 *        GET  /dsh-market/updates?force=1
 *        -> { updates: { [name]: { latest, eligibleVersion, heldUpdate } } }
 *      `eligibleVersion` is the newest release that already passed the
 *      release-age wait. The public v1 API never exposes it, which is why a
 *      held package used to fail forever with `OPERATION_BUSY`.
 *
 *   2. A mature-target install against that exact version:
 *        POST /dsh-market/update  { name, eligibleVersion }
 *      Synchronous: the response is the finished install, including
 *      `activation[name].state` (`restart` when the new code needs a reload).
 *
 *   The public v1 API stays as a fallback for hosts that do not serve the
 *   internal routes (a plain `dsh web` deployment):
 *        GET  /dsh-market/api/v1/updates/summary?force=1
 *        POST /dsh-market/api/v1/updates
 *        GET  /dsh-market/api/v1/operations?operationId=…
 *
 * The market is the only component that knows which release it may install
 * (bundle compatibility, release age, catalog/monorepo generations) and it is
 * the only one that installs atomically, verifies the compose and keeps a
 * rollback. So this plugin never runs pnpm itself — it reports targets and
 * queues updates.
 *
 * Nothing here touches cordis or DSH services, so a whole round runs against a
 * fake server (see test/smoke.mjs).
 */

export const API_PREFIX = '/dsh-market/api/v1'
export const UPDATES_PATH = '/dsh-market/updates'
export const UPDATE_PATH = '/dsh-market/update'

const SUMMARY_TIMEOUT_MS = 180_000
const TARGETS_TIMEOUT_MS = 30_000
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

/**
 * What the market itself considers installable right now.
 *
 * @returns `{ [name]: { latest, eligibleVersion, heldUntil } }`, or null when
 *          this host does not serve the internal update list.
 */
export async function fetchTargets({ base, fetchImpl = fetch }) {
  let response
  try {
    response = await readJson(fetchImpl, `${base}${UPDATES_PATH}?force=1`, {}, TARGETS_TIMEOUT_MS)
  } catch {
    return null
  }
  if (!response.ok || response.body === null || typeof response.body !== 'object') return null
  const updates = response.body.updates
  if (updates === null || typeof updates !== 'object') return null
  const targets = {}
  for (const [name, entry] of Object.entries(updates)) {
    if (entry === null || typeof entry !== 'object' || entry.updateAvailable !== true) continue
    const held = entry.heldUpdate !== null && typeof entry.heldUpdate === 'object' ? entry.heldUpdate : null
    targets[name] = {
      latest: typeof entry.latest === 'string' ? entry.latest : null,
      eligibleVersion: typeof entry.eligibleVersion === 'string' ? entry.eligibleVersion : null,
      heldUntil: held !== null && typeof held.until === 'string' ? held.until : null,
    }
  }
  return targets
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

/** Public v1 fallback: queue an operation and follow it to a terminal state. */
async function applyViaPublicApi({ base, cfg, pkg, fetchImpl, sleep, now, log }) {
  const name = pkg.name
  const from = pkg.installedVersion ?? null
  log({ event: 'update.start', name, from, to: pkg.latestVersion ?? null, via: 'public-v1' })
  let post
  try {
    post = await readJson(fetchImpl, `${base}${API_PREFIX}/updates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ packageName: name, force: cfg.force === true }),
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
 * Install the market's own mature target and read the finished result.
 *
 * The market validates `eligibleVersion` against a freshly resolved target, so
 * a stale value comes back as `409 { staleTarget: true }` — a hold, not a
 * failure, and never something to park behind a long cooldown.
 */
async function applyMatureTarget({ base, cfg, pkg, target, fetchImpl, now, log }) {
  const name = pkg.name
  const from = pkg.installedVersion ?? null
  const latestVersion = pkg.latestVersion ?? target.latest ?? null
  if (target.eligibleVersion === null) {
    return {
      name,
      outcome: 'held',
      from,
      latestVersion,
      until: target.heldUntil,
      message: '最新版仍在发布龄等待期，市场还没给出可安装的成熟版本',
    }
  }
  log({ event: 'update.start', name, from, to: target.eligibleVersion, via: 'mature-target' })
  let post
  try {
    post = await readJson(fetchImpl, `${base}${UPDATE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, eligibleVersion: target.eligibleVersion }),
    }, Math.max(60_000, Math.max(1, cfg.operationTimeoutMinutes) * 60_000))
  } catch (error) {
    return { name, outcome: 'failed', from, code: 'REQUEST_FAILED', message: errorText(error) }
  }
  const body = post.body ?? {}
  if (post.ok && body.ok === true) {
    if (body.skipped === 'current') return { name, outcome: 'current', from, to: from, latestVersion }
    const activation = body.activation?.[name]?.state
    const installedVersion = typeof body.version === 'string' ? body.version : target.eligibleVersion
    return {
      name,
      outcome: 'updated',
      from,
      to: installedVersion,
      latestVersion,
      restartRequired: activation === 'restart' || body.hot === false,
      refreshRequired: body.needsRefresh === true,
      rollbackAvailable: typeof body.compatibility?.rollbackId === 'string',
    }
  }
  if (post.status === 409 && body.staleTarget === true) {
    return {
      name,
      outcome: 'held',
      from,
      latestVersion,
      until: target.heldUntil,
      code: 'TARGET_HELD',
      message: typeof body.error === 'string' ? body.error : '市场重新计算了可安装目标，本次没有安装',
    }
  }
  const detail = describeHttp(post)
  return { name, outcome: 'failed', from, latestVersion, code: detail.code, message: detail.message, retryable: detail.retryable }
}

/**
 * Decide whether the restart helper may run right now.
 *
 * `inventory` is `ctx.get('agents')?.list()` — or null when the host exposes no
 * inventory, in which case an idle check cannot be proven and the restart is
 * refused while `requireIdleAgents` is on. A helper-fired restart also gets a
 * ten-minute floor, so two rounds cannot bounce the app back to back.
 */
export function restartDecision({ enabled, requireIdleAgents, inventory, lastRequestedAt, now }) {
  if (enabled !== true) return { allowed: false, reason: 'disabled' }
  const last = Date.parse(lastRequestedAt ?? '')
  if (Number.isFinite(last) && now - last < 10 * 60_000) return { allowed: false, reason: 'recently-restarted' }
  if (requireIdleAgents !== false) {
    if (!Array.isArray(inventory)) return { allowed: false, reason: 'inventory-unavailable' }
    const running = inventory.filter((agent) => agent !== null && typeof agent === 'object' && agent.status === 'running')
    if (running.length > 0) return { allowed: false, reason: 'agents-running', agents: running.length }
  }
  return { allowed: true }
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
 * @param {boolean} [options.headless]  caller has no restart/UI half
 * @param {string|null} [options.busy]  why this round must not install anything
 *                                      (`agents-running`), so the summary is
 *                                      still reported but nothing is applied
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
  busy = null,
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

  // The mature target lives only on the market's own update list; without it
  // the public API still updates packages whose newest release is not held.
  const targets = await fetchTargets({ base, fetchImpl }).catch(() => null)
  report.targetsKnown = targets !== null

  report.checked = Number.isFinite(summary.checked) ? summary.checked : 0
  const candidates = summary.packages.filter((pkg) => typeof pkg?.name === 'string' && !excludeHit(pkg.name, cfg.exclude))
  report.updatable = candidates.length
  log({ event: 'round.summary', checked: report.checked, updatable: report.updatable, packages: candidates.map((p) => `${p.name}@${p.installedVersion}->${p.latestVersion}`) })

  // Someone is mid-turn: report what is due, install nothing, and let the
  // next cycle pick it up. Never spends a failure cooldown for this.
  if (busy !== null && busy !== undefined && busy !== '') {
    report.paused = busy
    report.results = candidates.map((pkg) => ({
      name: pkg.name,
      outcome: 'paused',
      reason: busy,
      from: pkg.installedVersion,
      latestVersion: pkg.latestVersion,
    }))
    log({ event: 'round.paused', reason: busy, updatable: candidates.length, packages: candidates.map((p) => p.name) })
    return report
  }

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
    const target = targets?.[pkg.name]
    // A package the market holds with no mature target at all: report it and
    // leave it alone until the hold ends, without spending a cooldown.
    if (target !== undefined && target.eligibleVersion === null) {
      report.results.push({
        name: pkg.name,
        outcome: 'held',
        from: pkg.installedVersion,
        latestVersion: pkg.latestVersion ?? target.latest,
        until: target.heldUntil,
      })
      continue
    }
    if (started >= cfg.maxPerRound) {
      report.results.push({ name: pkg.name, outcome: 'deferred', from: pkg.installedVersion, latestVersion: pkg.latestVersion })
      continue
    }
    started += 1
    const result = target === undefined
      ? await applyViaPublicApi({ base, cfg, pkg, fetchImpl, sleep, now, log })
      : await applyMatureTarget({ base, cfg, pkg, target, fetchImpl, now, log })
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
    } else if (result.outcome === 'held') {
      // The market is holding this release: retry when it matures, never on a
      // failure cooldown that would hide the package for hours.
      continue
    } else if (result.retryable !== false) {
      cooldown[pkg.name] = new Date(now() + Math.max(1, cfg.retryAfterMinutes) * 60_000).toISOString()
    }
  }

  const applied = report.results.filter((r) => r.outcome === 'updated')
  const failed = report.results.filter((r) => r.outcome === 'failed')
  const held = report.results.filter((r) => r.outcome === 'held')
  log({
    event: 'round.done',
    checked: report.checked,
    updatable: report.updatable,
    updated: applied.map((r) => `${r.name} ${r.from} -> ${r.to}`),
    held: held.map((r) => `${r.name}${r.until ? ` until ${r.until}` : ''}`),
    failed: failed.map((r) => `${r.name}: ${r.code} ${r.message}`),
  })
  if (applied.length > 0) report.applied = applied.length
  if (failed.length > 0) report.failed = failed.length
  if (held.length > 0) report.held = held.length
  return report
}
