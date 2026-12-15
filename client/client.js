/*!
 * dsh-plugin-auto-updater — client half.
 *
 * Loaded by the web shell through `window.__ModuleLoader__.load`, the same
 * handshake the installed bundles use. `react` stays external and comes from
 * the shell's module table, so this file needs no build step.
 *
 * Registers the interval form in two places that always exist on this host:
 *   - `settings.section` (Settings → 自动更新)
 *   - `plugins.bundle.config` keyed by this package (its page in 插件)
 * Both talk to the host half's JSON API, so the standalone page at
 * /auto-updater/settings and these forms never disagree.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-auto-updater',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement

    var API = '/auto-updater/api/settings'
    var PAGE = '/auto-updater/settings'

    var CARD = {
      border: '1px solid var(--dsw-alias-border-secondary, #e3e6ea)',
      borderRadius: '10px',
      padding: '14px 16px',
      display: 'flex',
      flexDirection: 'column',
      gap: '10px',
    }
    var LABEL = { fontWeight: 600, fontSize: '13px' }
    var HINT = { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #6b7280)' }
    var SELECT = {
      font: 'inherit',
      fontSize: '13px',
      padding: '6px 8px',
      borderRadius: '6px',
      border: '1px solid var(--dsw-alias-border-primary, #c9ced6)',
      background: 'var(--dsw-alias-bg-primary, transparent)',
      color: 'inherit',
      minWidth: '180px',
    }
    var BUTTON = {
      font: 'inherit',
      fontSize: '13px',
      padding: '6px 14px',
      borderRadius: '6px',
      border: 0,
      background: 'var(--dsw-alias-brand-primary, #2563eb)',
      color: '#fff',
      cursor: 'pointer',
    }

    function describe(round) {
      if (round === null || round === undefined) return '本次会话还没有跑过'
      if (round.error) return '失败：' + round.error
      return (round.checked || 0) + ' 个检查，' + (round.updatable || 0) + ' 个可更新（' + (round.reason || '?') + '，' + (round.startedAt || round.finishedAt || '') + '）'
    }

    function SettingsForm(props) {
      var state = React.useState({ loading: true, data: null, error: null, saved: null })
      var view = state[0]
      var set = state[1]
      var valueState = React.useState('')
      var value = valueState[0]
      var setValue = valueState[1]

      React.useEffect(function () {
        var alive = true
        fetch(API)
          .then(function (response) { return response.json() })
          .then(function (data) {
            if (!alive) return
            set({ loading: false, data: data, error: data && data.ok === false ? (data.error || '读取失败') : null, saved: null })
            setValue(String(data.intervalMinutes || ''))
          })
          .catch(function (error) {
            if (alive) set({ loading: false, data: null, error: String(error && error.message || error), saved: null })
          })
        return function () { alive = false }
      }, [])

      var save = React.useCallback(function () {
        set({ loading: false, data: view.data, error: null, saved: '保存中…' })
        fetch(API, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ intervalMinutes: Number(value) }),
        })
          .then(function (response) { return response.json() })
          .then(function (data) {
            if (data && data.ok === false) throw new Error(data.error || '保存失败')
            set({ loading: false, data: data, error: null, saved: '已保存：每 ' + data.intervalLabel + ' 检查一次' })
          })
          .catch(function (error) {
            set({ loading: false, data: view.data, error: String(error && error.message || error), saved: null })
          })
      }, [value, view.data])

      if (view.error !== null && view.data === null) {
        return h('div', { style: CARD }, h('div', { style: LABEL }, '插件自动更新'), h('div', { style: HINT }, '读取设置失败：' + view.error))
      }
      if (view.data === null) {
        return h('div', { style: CARD }, h('div', { style: HINT }, '读取中…'))
      }

      var data = view.data
      var children = [
        h('div', { key: 'title', style: LABEL }, '检查间隔'),
        h('div', { key: 'hint', style: HINT }, '每隔多久通过插件管理器检查一次已装插件的新版本。保存后立即生效，不用重启。'),
        h('div', { key: 'row', style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' } },
          h('select', {
            value: value,
            style: SELECT,
            onChange: function (event) { setValue(event.target.value) },
          }, data.options.map(function (option) {
            return h('option', { key: option.minutes, value: String(option.minutes) }, option.label)
          })),
          h('button', { type: 'button', style: BUTTON, onClick: save }, '保存'),
          view.saved !== null ? h('span', { style: HINT }, view.saved) : null,
          view.error !== null ? h('span', { style: HINT, color: 'var(--dsw-alias-state-error-primary, #b91c1c)' }, view.error) : null,
        ),
        h('div', { key: 'meta', style: HINT },
          '当前：每 ' + data.intervalLabel + ' · ' + (data.autoApply ? '自动安装' : '只报告') +
          ' · 只取发布超过 ' + data.releaseAgeMinutes + ' 分钟的稳定版 · 每轮最多 ' + data.maxPerRound + ' 个'),
        h('div', { key: 'last', style: HINT }, '上次轮次：' + describe(data.lastRound)),
        h('div', { key: 'log', style: HINT }, '日志：' + data.logPath),
      ]
      if (data.enabled === false) {
        children.splice(1, 0, h('div', { key: 'off', style: HINT, color: 'var(--dsw-alias-state-warn-primary, #b45309)' }, '插件已在 profile 配置中停用；这里保存的间隔会在重新启用后生效。'))
      }
      if (props && props.view === 'page') {
        children.push(h('div', { key: 'page', style: HINT }, h('a', { href: PAGE, target: '_blank', rel: 'noreferrer', style: { color: 'var(--dsw-alias-brand-primary, #2563eb)' } }, '在独立页面打开')))
      }
      return h('div', { style: CARD }, children)
    }

    function Summary() {
      var state = React.useState(null)
      var view = state[0]
      var set = state[1]
      React.useEffect(function () {
        var alive = true
        fetch(API).then(function (response) { return response.json() }).then(function (data) {
          if (alive) set(data)
        }).catch(function () {})
        return function () { alive = false }
      }, [])
      if (view === null) return h('span', { style: HINT }, '自动更新')
      return h('span', { style: HINT }, '每 ' + view.intervalLabel + ' 检查一次 · 上次 ' + ((view.lastRound && view.lastRound.checked) || 0) + ' 个检查')
    }

    var inject = ['slots']

    function apply(ctx) {
      ctx.slots.inject('settings.section', function () {
        ctx.slots.register(
          { name: 'settings.section', id: 'auto-updater', order: 435, label: '自动更新' },
          function (props) { return h(SettingsForm, props || {}) },
        )
      })
      ctx.slots.inject('plugins.bundle.config', function () {
        ctx.slots.register(
          { name: 'plugins.bundle.config', key: 'dsh-plugin-auto-updater', order: 60, label: '自动更新' },
          function (props) {
            if (props && props.view === 'summary') return h(Summary)
            return h(SettingsForm, props || {})
          },
        )
      })
    }

    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
