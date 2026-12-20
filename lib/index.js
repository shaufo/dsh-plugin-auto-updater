/**
 * dsh-plugin-auto-updater — keeps this profile's plugins up to date.
 *
 * On a timer (and once shortly after boot) it reads the profile inventory from
 * the host's in-process `pluginManager` service, lists registry versions for
 * the third-party bundles installed here, and installs the newest mature,
 * compatible one. The service does the actual pnpm work (listing, exact
 * install, checks, rollback), so this plugin only decides when and which
 * version is due.
 *
 * State and log live in `$DSH_HOME/auto-updater` (default `~/.dsh/auto-updater`).
 */
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { restartDecision, runRound } from './core.js'
import { createSettingsRoutes } from './routes.js'
import { effectiveInterval, intervalChoices, intervalLabel, isAllowedInterval, readPrefs, writePrefs } from './prefs.js'

export const name = 'auto-updater'

/**
 * `webServer` supplies the settings routes and port, `tools` accepts the
 * status tool. The plugin manager is looked up per round (`ctx.get`).
 */
export const inject = ['tools', 'webServer']

export const Config = z.object({
  /** Master switch; off means no timer and no tool, nothing else changes. */
  enabled: z.boolean().default(true),
  /** false only reports what is available (dry run), never queues an update. */
  autoApply: z.boolean().default(true),
  /** Run one round shortly after boot, not only on the interval. */
  onStart: z.boolean().default(true),
  intervalMinutes: z.number().default(180),
  startDelaySeconds: z.number().default(45),
  /** Upper bound per round; the rest waits for the next round. */
  maxPerRound: z.number().default(10),
  /**
   * Minimum age (minutes) a published version must have before it is taken.
   * Matches pnpm's own default window; 0 disables the age gate. Mirrors the
   * market's release-age hold, which no longer applies once updates go
   * through the plugin manager directly.
   */
  releaseAgeMinutes: z.number().default(1440),
  /** A failed package is retried no sooner than this. */
  retryAfterMinutes: z.number().default(360),
  /**
   * Exact names, `@scope/*`, or a trailing `*` are skipped. The market itself
   * is excluded by default: replacing the component that runs the update
   * cannot be followed by that component restarting the host.
   */
  exclude: z.array(z.string()).default(['dshmarket', 'dsh-plugin-auto-updater']),
  /**
   * Pause installing while any Agent is mid-turn: an update swaps plugin code
   * under a running task. The round still reports what is due and the next
   * cycle installs it.
   */
  pauseWhileAgentsRun: z.boolean().default(true),
  /**
   * Restart DSH after an update that needs one, but only when no Agent is
   * mid-turn. Off by default: a restart ends every open window session.
   */
  restartWhenIdle: z.boolean().default(false),
  /** How long to let the UI settle before the restart helper acts. */
  restartDelaySeconds: z.number().default(20),
  /** Refuse to restart while any Agent is `running`; leave it on. */
  restartRequireIdleAgents: z.boolean().default(true),
  /**
   * Shell command that restarts DSH, for hosts where the default helper does
   * not apply. Empty means the built-in Windows helper (close the window, then
   * relaunch the same executable).
   */
  restartCommand: z.string().default(''),
})

const DEFAULT_EXCLUDE = ['dshmarket', 'dsh-plugin-auto-updater']

// One round at a time across every live instance in this process. A hot
// reload can overlap the old instance's in-flight round with the new
// instance's startup round; sharing the lock prevents two pnpm/updateBundle
// sequences from racing on the same profile.
const ROUND_LOCK = Symbol.for('dsh-plugin-auto-updater.round')
const roundLock = globalThis[ROUND_LOCK] ?? (globalThis[ROUND_LOCK] = { current: null })

/** User exclusions plus the two names this plugin must never replace itself. */
function mergeExclude(value) {
  const entries = Array.isArray(value) ? value.filter((entry) => typeof entry === 'string' && entry.trim() !== '') : []
  const seen = new Set(entries.map((entry) => entry.toLowerCase()))
  for (const name of DEFAULT_EXCLUDE) {
    if (!seen.has(name)) entries.push(name)
  }
  return entries
}

function normalize(config) {
  const src = config !== null && typeof config === 'object' ? config : {}
  const num = (value, fallback, min, max) => {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return fallback
    return Math.min(max, Math.max(min, parsed))
  }
  const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback)
  return {
    enabled: bool(src.enabled, true),
    autoApply: bool(src.autoApply, true),
    onStart: bool(src.onStart, true),
    releaseAgeMinutes: num(src.releaseAgeMinutes, 1440, 0, 10080),
    intervalMinutes: num(src.intervalMinutes, 180, 5, 10080),
    startDelaySeconds: num(src.startDelaySeconds, 45, 5, 3600),
    maxPerRound: Math.round(num(src.maxPerRound, 10, 1, 50)),
    retryAfterMinutes: num(src.retryAfterMinutes, 360, 10, 43200),
    exclude: mergeExclude(src.exclude),
    pauseWhileAgentsRun: bool(src.pauseWhileAgentsRun, true),
    restartWhenIdle: bool(src.restartWhenIdle, false),
    restartDelaySeconds: num(src.restartDelaySeconds, 20, 5, 600),
    restartRequireIdleAgents: bool(src.restartRequireIdleAgents, true),
    restartCommand: typeof src.restartCommand === 'string' ? src.restartCommand.trim() : '',
  }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function describeEntry(entry, report) {
  return entry.outcome === 'updated'
    ? `${entry.from} → ${entry.to}${entry.restartRequired ? ' (restart required)' : ''}`
    : entry.outcome === 'failed'
      ? `${entry.code ?? 'FAILED'} ${entry.message ?? ''}`
      : entry.outcome === 'cooldown'
        ? `retry after ${entry.until}`
        : entry.outcome === 'held'
          ? `held${entry.until ? ` until ${entry.until}` : ''}${entry.message ? ` — ${entry.message}` : ''}`
          : entry.outcome === 'paused'
            ? `paused (${entry.reason ?? report.paused ?? 'busy'})`
            : entry.outcome
}

async function readState(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function apply(ctx, config) {
  const cfg = normalize(config)
  const home = (process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh')
  const dir = join(home, 'auto-updater')
  const statePath = join(dir, 'state.json')
  const logPath = join(dir, 'log.ndjson')
  const prefsPath = join(dir, 'settings.json')

  let lastReport = null
  let inFlight = null
  let sequence = 0
  /** Saved by the settings UI; wins over the profile default once set. */
  let prefs = {}
  /** Set by the timer effect so a saved interval reschedules immediately. */
  let reschedule = null

  // Appends are chained so entries keep their causal order even though the
  // round does not wait for disk behind every state change.
  let appendQueue = Promise.resolve()
  const append = (event) => {
    appendQueue = appendQueue.then(async () => {
      try {
        await mkdir(dir, { recursive: true })
        await appendFile(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, 'utf8')
      } catch {
        // A missing log directory must never break an update round.
      }
    })
    return appendQueue
  }

  /** This process's own webServer port, for the settings page link. */
  const baseUrl = () => {
    const port = ctx.get('webServer')?.port
    return typeof port === 'number' && port > 0 ? `http://127.0.0.1:${port}` : ''
  }

  /**
   * Run work outside any active HMR transaction. Reloading this plugin (its
   * own update, or any profile recomposition) calls `apply` inside the HMR
   * transaction; every timer created there inherits that transaction's
   * AsyncLocalStorage and a later plugin-manager update then fails with
   * "HMR transactions cannot be nested". Exiting through the HMR service is
   * the same escape its own `watchConfig` uses.
   */
  const outsideHmr = (fn) => {
    const hmr = ctx.get('hmr')
    const exit = hmr?.executing?.exit
    if (typeof exit !== 'function') return fn()
    return exit.call(hmr.executing, fn)
  }

  const writeState = async (patch) => {
    const previous = await readState(statePath)
    const next = { ...previous, ...patch, updatedAt: new Date().toISOString() }
    try {
      await mkdir(dir, { recursive: true })
      await writeFile(statePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    } catch {
      // Reporting state is best effort.
    }
  }

  /**
   * The host's Agent inventory. `null` means this host exposes none, which is
   * the same "cannot prove idle" answer the market gives its own drain gate.
   */
  const agentInventory = () => {
    const service = ctx.get('agents')
    if (service === null || service === undefined || typeof service.list !== 'function') return null
    try {
      const listed = service.list()
      return Array.isArray(listed) ? listed : null
    } catch {
      return null
    }
  }

  const runningAgentCount = () => {
    const listed = agentInventory()
    if (listed === null) return null
    return listed.filter((agent) => agent !== null && typeof agent === 'object' && agent.status === 'running').length
  }

  /** Close the window first, force only if it will not go; then relaunch. */
  const windowsRestartScript = `param([int]$MainPid, [int]$DelaySeconds)
$ErrorActionPreference = 'SilentlyContinue'
Start-Sleep -Seconds $DelaySeconds
$windowPid = $MainPid
for ($i = 0; $i -lt 6; $i++) {
  $proc = Get-Process -Id $windowPid
  if ($null -eq $proc) { break }
  if ($proc.MainWindowHandle -ne 0) { break }
  $record = Get-CimInstance Win32_Process -Filter "ProcessId=$windowPid"
  if ($null -eq $record -or $record.ParentProcessId -eq 0) { break }
  $windowPid = [int]$record.ParentProcessId
}
$target = Get-Process -Id $windowPid
if ($null -eq $target) { exit 0 }
$path = $target.Path
if ([string]::IsNullOrWhiteSpace($path)) { exit 2 }
if ($target.CloseMainWindow()) { $target.WaitForExit(30000) | Out-Null }
Start-Sleep -Seconds 2
if (-not $target.HasExited) {
  Stop-Process -Id $windowPid -Force
  Start-Sleep -Seconds 3
}
Start-Process -FilePath $path -WorkingDirectory (Split-Path -Parent $path)
`

  let restartInFlight = false

  const spawnWindowsHelper = async (delaySeconds) => {
    if (process.platform !== 'win32') {
      throw new Error('the built-in restart helper is Windows-only; set restartCommand for this host')
    }
    await mkdir(dir, { recursive: true })
    const scriptPath = join(dir, 'restart.ps1')
    await writeFile(scriptPath, windowsRestartScript, 'utf8')
    return spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-WindowStyle', 'Hidden',
        '-File', scriptPath,
        '-MainPid', String(process.ppid),
        '-DelaySeconds', String(delaySeconds),
      ],
      { detached: true, stdio: 'ignore', windowsHide: true },
    )
  }

  /**
   * Restart DSH after a round that moved code, but only while every Agent is
   * idle. The helper is detached, so it survives the process it replaces.
   */
  const requestRestart = async (reason) => {
    if (restartInFlight) return { requested: false, reason: 'already-requested' }
    const state = await readState(statePath)
    const decision = restartDecision({
      enabled: cfg.restartWhenIdle,
      requireIdleAgents: cfg.restartRequireIdleAgents,
      inventory: agentInventory(),
      lastRequestedAt: state.restartRequestedAt,
      now: Date.now(),
    })
    if (decision.allowed !== true) {
      if (decision.reason === 'agents-running') {
        await append({ event: 'restart.skipped', reason, agents: decision.agents })
      }
      return { requested: false, reason: decision.reason, ...(decision.agents === undefined ? {} : { agents: decision.agents }) }
    }
    restartInFlight = true
    try {
      const child = cfg.restartCommand === ''
        ? await spawnWindowsHelper(cfg.restartDelaySeconds)
        : spawn(cfg.restartCommand, { shell: true, detached: true, stdio: 'ignore', windowsHide: true })
      child.unref()
      await writeState({ restartRequestedAt: new Date().toISOString(), restartReason: reason })
      await append({ event: 'restart.requested', reason, delaySeconds: cfg.restartDelaySeconds, helper: cfg.restartCommand === '' ? 'windows' : 'custom' })
      console.log(`auto-updater: DSH restart requested in ${cfg.restartDelaySeconds}s (${reason})`)
      return { requested: true, delaySeconds: cfg.restartDelaySeconds }
    } catch (error) {
      restartInFlight = false
      await append({ event: 'restart.failed', reason, message: errorText(error) })
      return { requested: false, reason: 'spawn-failed', message: errorText(error) }
    }
  }

  /** The saved preference when it is offered, otherwise the profile default. */
  const intervalMinutes = () => effectiveInterval(prefs, cfg.intervalMinutes)

  const snapshot = async () => {
    const state = await readState(statePath)
    const minutes = intervalMinutes()
    return {
      ok: true,
      enabled: cfg.enabled,
      autoApply: cfg.autoApply,
      releaseAgeMinutes: cfg.releaseAgeMinutes,
      maxPerRound: cfg.maxPerRound,
      intervalMinutes: minutes,
      intervalLabel: intervalLabel(minutes),
      options: intervalChoices(),
      lastRound: lastReport ?? state.lastReport ?? null,
      logPath,
      statePath,
      settingsPath: prefsPath,
    }
  }

  /**
   * Validate, persist, and apply a new interval. Persisting first means a bad
   * write leaves the running timer untouched instead of half-applied.
   */
  const saveInterval = async (minutes) => {
    if (!isAllowedInterval(minutes)) {
      const error = new Error(`interval must be one of ${intervalChoices().map((option) => option.minutes).join(', ')} minutes`)
      error.code = 'INVALID_INTERVAL'
      throw error
    }
    prefs = await writePrefs(prefsPath, { intervalMinutes: minutes })
    if (typeof reschedule === 'function') reschedule(minutes * 60_000)
    await append({ event: 'settings', intervalMinutes: minutes })
    return snapshot()
  }

  // Routes come before the enabled check so the page can still explain a
  // disabled updater instead of returning 404.
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: '/auto-updater',
      handler: createSettingsRoutes({ snapshot, saveInterval }),
    }),
    'auto-updater: settings routes',
  )

  // Load the saved preference once. Until it arrives the profile default
  // governs; the timer waits for this promise before its first schedule.
  const prefsLoaded = readPrefs(prefsPath)
    .then((saved) => {
      prefs = saved
    })
    .catch(() => {})

  const runOnce = (reason, { ignorePause = false } = {}) => {
    if (inFlight !== null) return inFlight
    if (roundLock.current !== null) return roundLock.current
    const id = ++sequence
    inFlight = outsideHmr(() => (async () => {
      const state = await readState(statePath)
      const running = cfg.pauseWhileAgentsRun && !ignorePause ? runningAgentCount() : 0
      const busy = typeof running === 'number' && running > 0 ? 'agents-running' : null
      const report = await runRound({
        manager: ctx.get('pluginManager'),
        cfg,
        state,
        log: append,
        now: Date.now,
        busy,
      })
      lastReport = { id, reason, finishedAt: new Date().toISOString(), ...report }
      const updated = report.results.filter((entry) => entry.outcome === 'updated')
      const failed = report.results.filter((entry) => entry.outcome === 'failed')
      const held = report.results.filter((entry) => entry.outcome === 'held')
      const paused = report.results.filter((entry) => entry.outcome === 'paused')
      if (report.error !== null) {
        console.error(`auto-updater: round ${id} (${reason}) could not check: ${report.error}`)
      } else if (paused.length > 0) {
        console.log(`auto-updater: round ${id} (${reason}) — ${paused.length} update(s) due, paused while ${report.paused === 'agents-running' ? 'an Agent is running' : report.paused}`)
      } else if (updated.length === 0 && failed.length === 0 && held.length === 0) {
        console.log(`auto-updater: round ${id} (${reason}) — ${report.checked} plugins checked, nothing to update`)
      } else {
        console.log(`auto-updater: round ${id} (${reason}) — ${updated.length} updated, ${held.length} held, ${failed.length} failed, ${report.updatable ?? 0} still pending of ${report.candidates ?? 0} candidates`)
        for (const entry of updated) console.log(`  ✓ ${entry.name} ${entry.from} → ${entry.to}${entry.restartRequired ? ' (restart to load)' : ''}`)
        for (const entry of held) console.log(`  ⏳ ${entry.name} held${entry.until ? ` until ${entry.until}` : ''}${entry.message ? ` — ${entry.message}` : ''}`)
        for (const entry of failed) console.log(`  ✗ ${entry.name}: ${entry.code} ${entry.message}`)
      }
      if (report.restartRequired === true) {
        lastReport.restart = await requestRestart(`round ${id}: ${updated.map((entry) => entry.name).join(', ')}`)
      }
      await writeState({
        lastRunAt: report.startedAt,
        lastReason: reason,
        cooldown: report.cooldown,
        attempted: report.attempted,
        lastReport: { id, reason, finishedAt: lastReport.finishedAt, ...report, cooldown: undefined, attempted: undefined },
      })
      return lastReport
    })())
    const running = inFlight
    roundLock.current = running
    const clear = () => {
      if (roundLock.current === running) roundLock.current = null
      if (inFlight === running) inFlight = null
    }
    running.then(clear, clear)
    return running
  }

  // Registered before the enabled check so the status tool also explains a
  // disabled plugin instead of disappearing with it.
  ctx.effect(
    () => ctx.tools.register(defineTool({
      name: 'plugin_auto_update_status',
      description: 'Report the automatic plugin updater: configuration, the last round (checked / updated / failed packages and why), cooldown for failing packages, and the log path.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: typeof value?.text === 'string' ? value.text : JSON.stringify(value) }],
      },
      execute: async () => {
        const state = await readState(statePath)
        const lines = []
        lines.push(`auto-updater: ${cfg.enabled ? 'enabled' : 'disabled'}${cfg.enabled ? '' : ' (no rounds run)'}`)
        lines.push('  updater: host pluginManager (in-process)')
        lines.push(`  schedule: ${cfg.onStart ? `first round ~${cfg.startDelaySeconds}s after boot, then ` : ''}every ${intervalLabel(intervalMinutes())}`)
        lines.push(`  settings: ${baseUrl() || ''}/auto-updater/settings`)
        lines.push(`  mode: ${cfg.autoApply ? `auto-apply at the newest stable version${cfg.releaseAgeMinutes > 0 ? ` older than ${cfg.releaseAgeMinutes} min` : ''}` : 'report only'}; max ${cfg.maxPerRound}/round`)
        if (cfg.exclude.length > 0) lines.push(`  exclude: ${cfg.exclude.join(', ')}`)
        lines.push(`  pause: ${cfg.pauseWhileAgentsRun ? 'while any Agent is running' : 'off'}`)
        lines.push(`  restart: ${cfg.restartWhenIdle ? `when idle, ~${cfg.restartDelaySeconds}s after a restart-required round${cfg.restartRequireIdleAgents ? ' (all Agents must be idle)' : ''}` : 'off'}`)
        const report = lastReport ?? state.lastReport ?? null
        if (report === null) {
          lines.push('  last round: none yet this session')
        } else if (report.error) {
          lines.push(`  last round (${report.reason ?? '?'}, ${report.startedAt ?? report.finishedAt ?? '?'}): failed — ${report.error}`)
        } else {
          lines.push(`  last round (${report.reason ?? '?'}, ${report.startedAt ?? report.finishedAt ?? '?'}): ${report.checked} checked, ${report.candidates ?? 0} candidates, ${report.updatable ?? 0} pending`)
          for (const entry of report.results ?? []) {
            lines.push(`    ${entry.name}: ${describeEntry(entry, report)}`)
          }
        }
        const cooldown = Object.entries(state.cooldown ?? {})
        if (cooldown.length > 0) {
          lines.push(`  cooldown: ${cooldown.map(([pkg, until]) => `${pkg} until ${until}`).join('; ')}`)
        }
        lines.push(`  log: ${logPath}`)
        lines.push(`  state: ${statePath}`)
        return { text: lines.join('\n'), enabled: cfg.enabled, lastReport: report }
      },
    })),
    'auto-updater: status tool',
  )

  // A manual trigger for "check right now", using the same round as the timer.
  ctx.effect(
    () => ctx.tools.register(defineTool({
      name: 'plugin_auto_update_run',
      description: 'Run one automatic plugin update round right now (the same work the timer does, ignoring the agents-running pause) and report what was checked, updated, held, paused or failed.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: typeof value?.text === 'string' ? value.text : JSON.stringify(value) }],
      },
      execute: async () => {
        const report = await runOnce('manual', { ignorePause: true })
        const lines = []
        if (report.error) {
          lines.push(`round failed: ${report.error}`)
        } else {
          lines.push(`round (manual): ${report.checked} checked, ${report.candidates ?? 0} candidates, ${report.updatable ?? 0} pending`)
          for (const entry of report.results ?? []) lines.push(`  ${entry.name}: ${describeEntry(entry, report)}`)
        }
        return { text: lines.join('\n'), report }
      },
    })),
    'auto-updater: run tool',
  )

  if (!cfg.enabled) {
    console.log('auto-updater: disabled by config')
    return
  }

  ctx.effect(
    () => {
      let timer = null
      let stopped = false
      let currentMs = intervalMinutes() * 60_000
      const clearPending = () => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
      }
      const schedule = (delayMs, reason) => {
        if (stopped) return
        clearPending()
        // Created outside an HMR transaction so the round can start its own.
        timer = outsideHmr(() => setTimeout(() => tick(reason), delayMs))
      }
      const tick = (reason) => {
        if (stopped) return
        timer = null
        runOnce(reason)
          .then((report) => {
            // While paused for a running Agent, check back soon instead of
            // waiting a full interval after the Agent has finished.
            const paused = report?.paused ? true : false
            schedule(paused ? Math.min(currentMs, 10 * 60_000) : currentMs, paused ? 'retry' : 'interval')
          }, (error) => {
            console.error('auto-updater: round crashed', errorText(error))
            schedule(currentMs, 'interval')
          })
      }
      // A saved interval restarts the wait from now, so the next round uses it.
      reschedule = (nextMs) => {
        if (stopped) return
        currentMs = nextMs
        schedule(nextMs, 'interval')
      }
      void prefsLoaded.then(() => {
        if (stopped) return
        currentMs = intervalMinutes() * 60_000
        schedule(cfg.onStart ? cfg.startDelaySeconds * 1000 : currentMs, cfg.onStart ? 'startup' : 'interval')
      })
      return () => {
        stopped = true
        reschedule = null
        clearPending()
      }
    },
    'auto-updater: schedule',
  )

  void prefsLoaded.then(() => {
    console.log(`auto-updater v0.3.3 loaded: ${cfg.autoApply ? 'auto-apply' : 'report only'}, every ${intervalLabel(intervalMinutes())}, settings at /auto-updater/settings, log ${logPath}`)
  })
}
