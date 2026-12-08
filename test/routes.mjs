/**
 * Route test without a DSH host: copy the host half into a temp dir, stub the
 * two host-only modules, drive the real HTTP handler through a real server.
 *
 * Covers what the settings UI depends on end to end:
 *   GET  /auto-updater/api/settings   shape, 11 offered intervals, label
 *   POST /auto-updater/api/settings   saves the interval, persists settings.json
 *   POST invalid                      rejected with 400
 *   GET  /auto-updater/settings       the standalone page renders
 *   unknown path                      404
 *   reload with the same DSH_HOME     the saved interval wins over the default
 */
import { mkdtemp, cp, rm, mkdir, writeFile, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = await mkdtemp(join(tmpdir(), 'apt-routes-'))
const home = join(root, 'home')
process.env.DSH_HOME = home

await cp(fileURLToPath(new URL('../lib', import.meta.url)), join(root, 'lib'), { recursive: true })

const stub = (name, body) => mkdir(join(root, 'node_modules', '@deepseek-ai', name), { recursive: true })
  .then(() => writeFile(join(root, 'node_modules', '@deepseek-ai', name, 'package.json'), JSON.stringify({ name, type: 'module', main: 'index.js' })))
  .then(() => writeFile(join(root, 'node_modules', '@deepseek-ai', name, 'index.js'), body, 'utf8'))

// Chainable schemastery subset: every `.default()` returns the schema itself.
await stub('schemastery', `const chain = { default() { return chain }, description() { return chain }, volatile() { return chain } }\nexport default { object() { return chain }, boolean() { return chain }, number() { return chain }, string() { return chain }, array() { return chain } }\n`)
await stub('dsh-tools', 'export const defineTool = (definition) => definition\n')

let routeHandler = null
const disposers = []
const ctx = {
  get: (key) => (key === 'webServer' ? { port: 1 } : undefined),
  effect: (fn, _label) => {
    const cleanup = fn()
    if (typeof cleanup === 'function') disposers.push(cleanup)
    return () => {}
  },
  tools: { register: () => () => {} },
  webServer: { register: ({ handler }) => { routeHandler = handler; return () => { routeHandler = null } } },
}

const entry = await import(pathToFileURL(join(root, 'lib', 'index.js')).href)
entry.apply(ctx, { intervalMinutes: 180, startDelaySeconds: 3600, onStart: true, marketBase: 'http://127.0.0.1:1' })
// prefs load is a microtask chain; give it a turn before reloading later.
await new Promise((resolve) => setTimeout(resolve, 30))

const server = createServer((req, res) => (routeHandler === null ? res.writeHead(503).end() : routeHandler(req, res)))
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/auto-updater`

let passed = 0
const check = (name, condition) => {
  if (!condition) throw new Error(`FAILED: ${name}`)
  passed += 1
  console.log(`  ok ${name}`)
}
const getJson = async (path) => {
  const response = await fetch(`${base}${path}`)
  return { status: response.status, body: await response.json() }
}
const save = async (body) => {
  const response = await fetch(`${base}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: response.status, body: await response.json() }
}

console.log('routes:')
let result = await getJson('/api/settings')
check('GET settings is 200', result.status === 200)
check('default interval follows the profile (180)', result.body.intervalMinutes === 180 && result.body.intervalLabel === '3 小时')
check('offers 1–8h, 1d, 3d, 7d (11 choices)', Array.isArray(result.body.options) && result.body.options.length === 11)
check('labels cover hours and days', result.body.options[0].label === '1 小时' && result.body.options[9].label === '3 天' && result.body.options[10].label === '7 天')

result = await save({ intervalMinutes: 1440 })
check('POST saves 1 day', result.status === 200 && result.body.ok === true && result.body.intervalLabel === '1 天')
const saved = JSON.parse(await readFile(join(home, 'auto-updater', 'settings.json'), 'utf8'))
check('settings.json holds the interval', saved.intervalMinutes === 1440)

result = await getJson('/api/settings')
check('GET reflects the saved interval', result.body.intervalMinutes === 1440)

result = await save({ intervalMinutes: 7 })
check('invalid interval is rejected with 400', result.status === 400 && result.body.invalid === true)
result = await getJson('/api/settings')
check('invalid save did not change anything', result.body.intervalMinutes === 1440)

const page = await fetch(`${base}/settings`)
const html = await page.text()
check('page is html', page.status === 200 && String(page.headers.get('content-type')).startsWith('text/html'))
check('page lists the options', html.includes('检查间隔') && html.includes('7 天') && html.includes('/auto-updater/api/settings'))

const missing = await fetch(`${base}/nope`)
check('unknown path is 404', missing.status === 404)

// A fresh mount with the same DSH_HOME must prefer the saved preference.
routeHandler = null
for (const dispose of disposers) dispose()
entry.apply({ ...ctx, effect: (fn) => { const cleanup = fn(); disposers.push(cleanup); return () => {} } }, { intervalMinutes: 180, startDelaySeconds: 3600, onStart: true, marketBase: 'http://127.0.0.1:1' })
await new Promise((resolve) => setTimeout(resolve, 30))
result = await getJson('/api/settings')
check('saved interval wins after reload', result.body.intervalMinutes === 1440 && result.body.intervalLabel === '1 天')

for (const dispose of disposers) dispose()
await new Promise((resolve) => server.close(resolve))
await rm(root, { recursive: true, force: true })
console.log(`ok — ${passed} checks passed`)
