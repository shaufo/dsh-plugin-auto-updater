/**
 * The settings page served at `/auto-updater/settings`.
 *
 * A dependency-free page on purpose: the plugin already owns an HTTP prefix, so
 * the page needs no build step, no client bundle, and no React — it works even
 * when the In-Process UI half is not loaded (for example in a CLI-only host).
 * The in-app form (Settings → 自动更新 and the bundle page) talks to the same
 * JSON API, so both surfaces always agree.
 */
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/gu, (ch) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}[ch]))

export function renderSettingsPage(snapshot) {
  const selected = Number(snapshot.intervalMinutes)
  const options = snapshot.options
    .map((option) => `<option value="${option.minutes}"${option.minutes === selected ? ' selected' : ''}>${escapeHtml(option.label)}</option>`)
    .join('\n')
  const lastRound = snapshot.lastRound === null
    ? '本次会话还没有跑过'
    : snapshot.lastRound.error
      ? `失败：${escapeHtml(snapshot.lastRound.error)}`
      : `${snapshot.lastRound.checked} 个检查，候选 ${snapshot.lastRound.candidates ?? 0} 个，待装 ${snapshot.lastRound.updatable ?? 0} 个（${escapeHtml(snapshot.lastRound.reason)}，${escapeHtml(snapshot.lastRound.startedAt ?? '')}）`

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>插件自动更新 · 设置</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 32px 20px; font: 15px/1.6 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; background: #f6f7f9; color: #1f2328; }
  @media (prefers-color-scheme: dark) { body { background: #17181c; color: #e8eaed; } .card { background: #202227 !important; border-color: #2e3138 !important; } .muted { color: #9aa0a6 !important; } }
  .wrap { max-width: 640px; margin: 0 auto; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .muted { color: #5c6370; font-size: 13px; }
  .card { background: #fff; border: 1px solid #e3e6ea; border-radius: 12px; padding: 20px; margin-top: 18px; }
  label { display: block; font-weight: 600; margin-bottom: 8px; }
  select { width: 100%; font: inherit; padding: 10px 12px; border-radius: 8px; border: 1px solid #c9ced6; background: inherit; color: inherit; }
  .row { display: flex; align-items: center; gap: 12px; margin-top: 14px; }
  button { font: inherit; padding: 9px 18px; border-radius: 8px; border: 0; background: #2563eb; color: #fff; cursor: pointer; }
  button[disabled] { opacity: .55; cursor: default; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; margin: 0; font-size: 13px; }
  dt { color: #5c6370; }
  dd { margin: 0; word-break: break-all; }
  #msg { font-size: 13px; min-height: 20px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>插件自动更新</h1>
  <div class="muted">每隔多久通过 DSH 的插件管理器检查一次已装插件的新版本。装好后要重启 DSH 才算跑上新代码。</div>

  <div class="card">
    <label for="interval">检查间隔</label>
    <select id="interval">
${options}
    </select>
    <div class="row">
      <button id="save">保存</button>
      <span id="msg" class="muted"></span>
    </div>
  </div>

  <div class="card">
    <dl>
      <dt>当前间隔</dt><dd id="cur">${escapeHtml(snapshot.intervalLabel)}</dd>
      <dt>上次轮次</dt><dd id="last">${lastRound}</dd>
      <dt>模式</dt><dd>${snapshot.autoApply ? '自动安装' : '只报告'}，只取已发布超过 ${escapeHtml(snapshot.releaseAgeMinutes)} 分钟的稳定版；每轮最多 ${escapeHtml(snapshot.maxPerRound)} 个</dd>
      <dt>更新来源</dt><dd>宿主内置的 pluginManager 服务（进程内）</dd>
      <dt>日志</dt><dd>${escapeHtml(snapshot.logPath)}</dd>
    </dl>
  </div>
</div>
<script>
  const select = document.getElementById('interval')
  const save = document.getElementById('save')
  const msg = document.getElementById('msg')
  const cur = document.getElementById('cur')
  save.addEventListener('click', async () => {
    save.disabled = true
    msg.textContent = '保存中…'
    try {
      const response = await fetch('/auto-updater/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ intervalMinutes: Number(select.value) }),
      })
      const data = await response.json()
      if (!response.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + response.status))
      cur.textContent = data.intervalLabel
      msg.textContent = '已保存：每 ' + data.intervalLabel + ' 检查一次'
    } catch (error) {
      msg.textContent = '保存失败：' + error.message
    } finally {
      save.disabled = false
    }
  })
  fetch('/auto-updater/api/settings').then((r) => r.json()).then((data) => {
    if (data && data.intervalMinutes) { select.value = String(data.intervalMinutes); cur.textContent = data.intervalLabel }
    const last = document.getElementById('last')
    if (data && data.lastRound) {
      last.textContent = data.lastRound.error || ((data.lastRound.checked || 0) + ' 个检查，候选 ' + (data.lastRound.candidates || 0) + ' 个，待装 ' + (data.lastRound.updatable || 0) + ' 个')
    }
  }).catch(() => {})
</script>
</body>
</html>
`
}
