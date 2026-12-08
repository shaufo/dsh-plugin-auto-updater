/**
 * The three HTTP endpoints the settings surfaces share:
 *
 *   GET  /auto-updater/api/settings   the current interval, the offered options,
 *                                     and what the last round did
 *   POST /auto-updater/api/settings   `{ intervalMinutes }` — validated, saved,
 *                                     and applied to the running timer
 *   GET  /auto-updater/settings       a dependency-free form for the same data
 *
 * The host half registers this under a prefix, so the paths above are relative
 * to wherever the web server mounts them.
 */
import { renderSettingsPage } from './page.js'

const sendJson = (res, status, payload) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

const readBody = async (req) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

const errorText = (error) => (error instanceof Error ? error.message : String(error))

export function createSettingsRoutes({ snapshot, saveInterval }) {
  return async (req, res) => {
    const path = String(req.url ?? '').split('?')[0].replace(/\/+$/u, '')
    try {
      if (req.method === 'GET' && path.endsWith('/api/settings')) {
        sendJson(res, 200, await snapshot())
        return
      }
      if (req.method === 'POST' && path.endsWith('/api/settings')) {
        const body = await readBody(req)
        const minutes = Number(body.intervalMinutes)
        try {
          const data = await saveInterval(minutes)
          sendJson(res, 200, { ok: true, ...data })
        } catch (error) {
          const invalid = error?.code === 'INVALID_INTERVAL'
          sendJson(res, invalid ? 400 : 500, { ok: false, error: errorText(error), invalid })
        }
        return
      }
      if (req.method === 'GET' && (path.endsWith('/settings') || path.endsWith('/auto-updater'))) {
        const html = renderSettingsPage(await snapshot())
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html)
        return
      }
      sendJson(res, 404, { ok: false, error: 'unknown auto-updater endpoint' })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: errorText(error) })
    }
  }
}
