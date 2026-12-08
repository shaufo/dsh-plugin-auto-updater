/**
 * dsh-plugin-auto-updater — keeps this profile's plugins up to date without
 * touching the market UI.
 *
 * On a timer (and once shortly after boot) it asks the installed dsh-market
 * which of its plugins have an eligible release, then queues one market update
 * operation per plugin and follows each to a terminal state. The market does
 * the actual install — bundle selection, atomic swap, compose verification,
 * rollback — so this plugin holds no pnpm logic and no version policy of its
 * own.
 *
 * State and log live in `$DSH_HOME/auto-updater` (default `~/.dsh/auto-updater`).
 */
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { runRound } from './core.js'
import { createSettingsRoutes } from './routes.js'
import { effectiveInterval, intervalChoices, intervalLabel, isAllowedInterval, readPrefs, writePrefs } from './prefs.js'

export const name = 'auto-updater'

/**
 * `webServer` supplies the loopback port the market listens on, `tools` accepts
 * the status tool. Both are composed before this entry mounts.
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
   * Ask the market to install even when the newest npm release is still inside
   * its release-age hold. The market still enforces bundle compatibility and
   * still refuses when the eligible candidate cannot be resolved.
   */
  force: z.boolean().default(true),
  /** A failed package is retried no sooner than this. */
  retryAfterMinutes: z.number().default(360),
  operationTimeoutMinutes: z.number().default(20),
  /** Empty means "derive from this process's own webServer port". */
  marketBase: z.string().default(''),
  /** Exact names, `@scope/*`, or a trailing `*` are skipped. */
  exclude: z.array(z.string()).default([]),
})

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
    force: bool(src.force, true),
    intervalMinutes: num(src.intervalMinutes, 180, 5, 10080),
    startDelaySeconds: num(src.startDelaySeconds, 45, 5, 3600),
    maxPerRound: Math.round(num(src.maxPerRound, 10, 1, 50)),
    retryAfterMinutes: num(src.retryAfterMinutes, 360, 10, 43200),
    operationTimeoutMinutes: num(src.operationTimeoutMinutes, 20, 2, 120),
    marketBase: typeof src.marketBase === 'string' ? src.marketBase.trim().replace(/\/+$/u, '') : '',
    exclude: Array.isArray(src.exclude) ? src.exclude.filter((entry) => typeof entry === 'string' && entry.trim() !== '') : [],
  }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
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

  /** The market listens on this process's own webServer port. */
  const baseUrl = () => {
    if (cfg.marketBase !== '') return cfg.marketBase
    const port = ctx.get('webServer')?.port
    return typeof port === 'number' && port > 0 ? `http://127.0.0.1:${port}` : ''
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

  /** The saved preference when it is offered, otherwise the profile default. */
  const intervalMinutes = () => effectiveInterval(prefs, cfg.intervalMinutes)

  const snapshot = async () => {
    const state = await readState(statePath)
    const minutes = intervalMinutes()
    return {
      ok: true,
      enabled: cfg.enabled,
      autoApply: cfg.autoApply,
      force: cfg.force,
      maxPerRound: cfg.maxPerRound,
      intervalMinutes: minutes,
      intervalLabel: intervalLabel(minutes),
      options: intervalChoices(),
      marketBase: baseUrl(),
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

  const runOnce = (reason) => {
    if (inFlight !== null) return inFlight
    const id = ++sequence
    inFlight = (async () => {
      const state = await readState(statePath)
      const report = await runRound({
        base: baseUrl(),
        cfg,
        state,
        log: append,
        now: Date.now,
      })
      lastReport = { id, reason, finishedAt: new Date().toISOString(), ...report }
      const updated = report.results.filter((entry) => entry.outcome === 'updated')
      const failed = report.results.filter((entry) => entry.outcome === 'failed')
      if (report.error !== null) {
        console.error(`auto-updater: round ${id} (${reason}) could not check: ${report.error}`)
      } else if (updated.length === 0 && failed.length === 0) {
        console.log(`auto-updater: round ${id} (${reason}) — ${report.checked} plugins checked, nothing to update`)
      } else {
        console.log(`auto-updater: round ${id} (${reason}) — ${updated.length} updated, ${failed.length} failed of ${report.updatable} available`)
        for (const entry of updated) console.log(`  ✓ ${entry.name} ${entry.from} → ${entry.to}${entry.restartRequired ? ' (restart to load)' : ''}`)
        for (const entry of failed) console.log(`  ✗ ${entry.name}: ${entry.code} ${entry.message}`)
        if (updated.some((entry) => entry.restartRequired)) console.log('auto-updater: some updates need a DSH restart before their new code runs')
      }
      await writeState({
        lastRunAt: report.startedAt,
        lastReason: reason,
        cooldown: report.cooldown,
        lastReport: { id, reason, finishedAt: lastReport.finishedAt, ...report, cooldown: undefined },
      })
      return lastReport
    })().finally(() => {
      inFlight = null
    })
    return inFlight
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
        lines.push(`  market: ${baseUrl() || '(no port)'}`)
        lines.push(`  schedule: ${cfg.onStart ? `first round ~${cfg.startDelaySeconds}s after boot, then ` : ''}every ${intervalLabel(intervalMinutes())}`)
        lines.push(`  settings: ${baseUrl() || ''}/auto-updater/settings`)
        lines.push(`  mode: ${cfg.autoApply ? 'auto-apply' : 'report only'}${cfg.force ? ', force past release-age hold' : ''}; max ${cfg.maxPerRound}/round`)
        if (cfg.exclude.length > 0) lines.push(`  exclude: ${cfg.exclude.join(', ')}`)
        const report = lastReport ?? state.lastReport ?? null
        if (report === null) {
          lines.push('  last round: none yet this session')
        } else if (report.error) {
          lines.push(`  last round (${report.reason ?? '?'}, ${report.startedAt ?? report.finishedAt ?? '?'}): failed — ${report.error}`)
        } else {
          lines.push(`  last round (${report.reason ?? '?'}, ${report.startedAt ?? report.finishedAt ?? '?'}): ${report.checked} checked, ${report.updatable} available`)
          for (const entry of report.results ?? []) {
            const suffix = entry.outcome === 'updated'
              ? `${entry.from} → ${entry.to}${entry.restartRequired ? ' (restart required)' : ''}`
              : entry.outcome === 'failed'
                ? `${entry.code ?? 'FAILED'} ${entry.message ?? ''}`
                : entry.outcome === 'cooldown'
                  ? `retry after ${entry.until}`
                  : entry.outcome
            lines.push(`    ${entry.name}: ${suffix}`)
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
        timer = setTimeout(() => tick(reason), delayMs)
      }
      const tick = (reason) => {
        if (stopped) return
        timer = null
        runOnce(reason)
          .catch((error) => console.error('auto-updater: round crashed', errorText(error)))
          .finally(() => schedule(currentMs, 'interval'))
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
    console.log(`auto-updater v0.2.0 loaded: ${cfg.autoApply ? 'auto-apply' : 'report only'}, every ${intervalLabel(intervalMinutes())}, settings at /auto-updater/settings, log ${logPath}`)
  })
}
