/**
 * User-adjustable preferences that live beside the log and state, so the
 * settings UI can change them without editing the profile's cordis patch and
 * without a plugin restart.
 *
 * Only the interval is exposed: it is the one knob whose useful range (hours
 * to days) is far from the code default and does not interact with the
 * market's own version policy.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** The intervals the settings UI offers, in minutes. */
export const INTERVAL_OPTIONS = Object.freeze([60, 120, 180, 240, 300, 360, 420, 480, 1440, 4320, 10080])

const HOUR_OPTIONS = new Set([60, 120, 180, 240, 300, 360, 420, 480])
const DAY_OPTIONS = new Map([[1440, 1], [4320, 3], [10080, 7]])

/** Human label for an interval, e.g. `3 小时` or `1 天`. */
export function intervalLabel(minutes) {
  if (HOUR_OPTIONS.has(minutes)) return `${minutes / 60} 小时`
  const days = DAY_OPTIONS.get(minutes)
  if (days !== undefined) return `${days} 天`
  if (minutes % 1440 === 0) return `${minutes / 1440} 天`
  if (minutes % 60 === 0) return `${minutes / 60} 小时`
  return `${minutes} 分钟`
}

export function isAllowedInterval(minutes) {
  return INTERVAL_OPTIONS.includes(minutes)
}

/** The offered options as `{ minutes, label }` pairs, for both UIs. */
export function intervalChoices() {
  return INTERVAL_OPTIONS.map((minutes) => ({ minutes, label: intervalLabel(minutes) }))
}

/**
 * Read the saved preferences. Anything unreadable, unparsable, or of the wrong
 * shape is treated as "nothing saved" so a hand-edited file cannot stop the
 * updater from starting.
 */
export async function readPrefs(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return {}
    const minutes = Number(parsed.intervalMinutes)
    return isAllowedInterval(minutes) ? { intervalMinutes: minutes } : {}
  } catch {
    return {}
  }
}

/** Persist `{ intervalMinutes }` atomically enough for a one-key file. */
export async function writePrefs(file, prefs) {
  const next = {}
  const minutes = Number(prefs?.intervalMinutes)
  if (isAllowedInterval(minutes)) next.intervalMinutes = minutes
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

/**
 * The interval that actually governs scheduling: the saved preference when it
 * is one of the offered values, otherwise the profile default.
 */
export function effectiveInterval(prefs, fallbackMinutes) {
  const minutes = Number(prefs?.intervalMinutes)
  return isAllowedInterval(minutes) ? minutes : fallbackMinutes
}
