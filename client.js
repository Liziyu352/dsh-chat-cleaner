/**
 * dsh-chat-cleaner —— 浏览器端：设置页里的「会话清理」控制面板。
 *
 * 契约：bundle id 必须逐字节等于包名（宿主按解析出的包名注册，
 * 否则抛 loaded without registering）。纯手写 React h()，无构建步骤。
 * 数据源全是本插件的 /api/dsh-chat-cleaner/*（auth required，同源带 cookie）。
 *
 * @module dsh-chat-cleaner/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-chat-cleaner',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    const API = '/api/dsh-chat-cleaner'
    const NS = 'dsh-chat-cleaner'

    // slot 框架按 locale 命名空间取展示文案；不注册词典条目可能整条不渲染（session-manager 同款做法）。
    const dict = {
      zh: { title: '会话清理', section: '会话清理', intro: '让决策模型按需读取会话与工作区，先备份后操作，删除/合并二次确认。' },
      en: { title: 'Chat Cleaner', section: 'Chat Cleaner', intro: 'LLM-driven session cleanup: cache before mutation, double-confirm delete/merge.' },
    }

    async function api(path, options) {
      const res = await fetch(API + path, { headers: { 'content-type': 'application/json' }, ...options })
      const text = await res.text()
      let data
      try { data = text ? JSON.parse(text) : null } catch { data = { ok: false, error: text.slice(0, 200) } }
      if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`)
      return data
    }

    const styles = `
      .cc-card { border: 1px solid #e5e7eb; border-radius: 10px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
      .cc-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      .cc-select, .cc-input, .cc-textarea { font: inherit; padding: 6px 8px; border: 1px solid #d1d5db; border-radius: 6px; }
      .cc-textarea { width: 100%; min-height: 64px; resize: vertical; }
      .cc-btn { font: inherit; padding: 6px 14px; border-radius: 6px; border: 1px solid #d1d5db; background: #f9fafb; cursor: pointer; }
      .cc-btn-primary { background: #2563eb; color: #fff; border-color: #2563eb; }
      .cc-btn-danger { background: #dc2626; color: #fff; border-color: #dc2626; }
      .cc-btn:disabled { opacity: 0.5; cursor: not-allowed; }
      .cc-steps { max-height: 320px; overflow: auto; border: 1px solid #e5e7eb; border-radius: 8px; padding: 8px; display: flex; flex-direction: column; gap: 6px; font-size: 12px; }
      .cc-step { border-left: 3px solid #93c5fd; padding-left: 8px; white-space: pre-wrap; word-break: break-word; }
      .cc-step-tool { border-left-color: #fbbf24; }
      .cc-final { background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 8px; white-space: pre-wrap; word-break: break-word; font-size: 13px; }
      .cc-error { color: #dc2626; font-size: 12px; white-space: pre-wrap; }
      .cc-muted { color: #6b7280; font-size: 12px; }
      .cc-table { width: 100%; border-collapse: collapse; font-size: 12px; }
      .cc-table td, .cc-table th { border-bottom: 1px solid #e5e7eb; padding: 4px 6px; text-align: left; }
      .cc-chip { background: #eff6ff; color: #1d4ed8; border-radius: 999px; padding: 1px 8px; font-size: 11px; margin-right: 4px; }
    `

    function StepView(props) {
      const { step } = props
      if (step.kind === 'assistant') {
        return h('div', { className: 'cc-step' },
          h('div', { className: 'cc-muted' }, `#${step.step} 模型（finish=${step.finish}）`),
          step.toolCalls && step.toolCalls.length > 0
            ? h('div', {}, step.toolCalls.map((c, i) => h('span', { className: 'cc-chip', key: i, title: c.args }, `${c.name}(${c.args.slice(0, 40)})`)))
            : null,
          step.text ? h('div', {}, step.text.slice(0, 1200)) : null,
        )
      }
      return h('div', { className: 'cc-step cc-step-tool' },
        h('div', { className: 'cc-muted' }, `#${step.step} 工具结果`),
        (step.results ?? []).map((r, i) => h('div', { key: i },
          `${r.ok ? '✔' : '✘'} ${r.name}: ${r.summary ?? ''}`.slice(0, 400),
        ))
      )
    }

    function App() {
      const [config, setConfig] = useState(null)
      const [provider, setProvider] = useState('')
      const [model, setModel] = useState('')
      const [mode, setMode] = useState('execute')
      const [instruction, setInstruction] = useState('')
      const [run, setRun] = useState(null)
      const [stats, setStats] = useState(null)
      const [backups, setBackups] = useState([])
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      const timerRef = useRef(null)

      const refresh = useCallback(async () => {
        try {
          const [cfg, st, bk] = await Promise.all([api('/config'), api('/stats'), api('/backups')])
          setConfig(cfg)
          setStats(st)
          setBackups(bk.items ?? [])
          setRun(cfg.run)
          setError(null)
        } catch (e) { setError('加载失败：' + e.message) }
      }, [])

      useEffect(() => {
        refresh().then(() => {
          // 首次拉到默认值后填充表单（只在空的时候填，不覆盖用户输入）。
        })
      }, [refresh])

      useEffect(() => {
        if (config && provider === '') setProvider(config.defaults.provider || config.providers[0]?.provider || '')
        if (config && instruction === '') setInstruction(config.defaults.instruction || '')
      }, [config, provider, instruction])

      useEffect(() => {
        const running = run && run.status === 'running'
        clearInterval(timerRef.current)
        if (running) timerRef.current = setInterval(refresh, 2000)
        return () => clearInterval(timerRef.current)
      }, [run, refresh])

      const start = async () => {
        setBusy(true)
        try {
          await api('/run', { method: 'POST', body: JSON.stringify({ provider, model, instruction, mode }) })
          await refresh()
        } catch (e) { setError(e.message) } finally { setBusy(false) }
      }
      const stop = async () => { setBusy(true); try { await api('/run/stop', { method: 'POST', body: '{}' }); await refresh() } catch (e) { setError(e.message) } finally { setBusy(false) } }
      const restore = async (id) => {
        if (!window.confirm(`从备份恢复 ${id}？（恢复前会再备份当前状态）`)) return
        setBusy(true)
        try { await api('/backups', { method: 'POST', body: JSON.stringify({ backupId: id }) }); await refresh() }
        catch (e) { setError(e.message) } finally { setBusy(false) }
      }

      const running = run && run.status === 'running'
      const providers = config?.providers ?? []
      const models = (providers.find(p => p.provider === provider)?.models ?? [])

      return h('div', { className: 'cc-card' },
        h('style', {}, styles),
        h('div', { className: 'cc-row' },
          h('strong', {}, '会话清理'),
          stats ? h('span', { className: 'cc-muted' }, `共 ${stats.sessions} 个会话 / ${(stats.totalBytes / 1048576).toFixed(1)} MB，一次性候选 ${stats.oneOffs.length} 个`) : null,
        ),
        h('div', { className: 'cc-row' },
          h('select', { className: 'cc-select', value: provider, onChange: e => { setProvider(e.target.value); setModel('') } },
            providers.map(p => h('option', { key: p.provider, value: p.provider }, p.provider)),
          ),
          h('select', { className: 'cc-select', value: model, onChange: e => setModel(e.target.value) },
            h('option', { value: '' }, '(默认模型)'),
            models.map(m => h('option', { key: m, value: m }, m)),
          ),
          h('label', {}, h('input', { type: 'radio', checked: mode === 'execute', onChange: () => setMode('execute') }), '执行'),
          h('label', {}, h('input', { type: 'radio', checked: mode === 'preview', onChange: () => setMode('preview') }), '预演'),
        ),
        h('textarea', { className: 'cc-textarea', value: instruction, onChange: e => setInstruction(e.target.value) }),
        h('div', { className: 'cc-row' },
          h('button', { className: 'cc-btn cc-btn-primary', disabled: busy || running, onClick: start }, running ? '运行中…' : '开始清理'),
          h('button', { className: 'cc-btn', disabled: busy || !running, onClick: stop }, '停止'),
          h('span', { className: 'cc-muted' }, '预演模式下所有变更只返回计划；执行模式下删除/合并仍需模型两步确认。'),
        ),
        error ? h('div', { className: 'cc-error' }, error) : null,
        run ? h('div', { className: 'cc-steps' },
          run.steps.length === 0 ? h('div', { className: 'cc-muted' }, '等待模型响应…') : null,
          run.steps.map((s, i) => h(StepView, { key: i, step: s })),
        ) : null,
        run && run.finalText ? h('div', { className: 'cc-final' }, run.finalText) : null,
        run && run.error ? h('div', { className: 'cc-error' }, `运行失败：[${run.error.code}] ${run.error.message}`) : null,
        h('details', {},
          h('summary', { className: 'cc-muted' }, `备份与恢复（${backups.length}）`),
          h('table', { className: 'cc-table' },
            h('thead', {}, h('tr', {}, h('th', {}, '时间'), h('th', {}, '操作'), h('th', {}, '对象数'), h('th', {}, ''))),
            h('tbody', {}, backups.map(b => h('tr', { key: b.id },
              h('td', {}, new Date(b.time).toLocaleString()),
              h('td', {}, b.op ?? '?'),
              h('td', {}, String(b.sessions ?? 0)),
              h('td', {}, h('button', { className: 'cc-btn', disabled: busy, onClick: () => restore(b.id) }, '恢复')),
            )))
          ),
        ),
      )
    }

    /** 客户端模块上下文的 apply：把面板挂进设置页的插件条目 slot。 */
    function apply(ctx) {
      // inject 列表保证了 slots/locale 在场；但加载器对未注入服务的属性访问是「抛错」
      // 而不是返回 undefined（页面同步横幅的来源），所以必须 try/catch 降级。
      let slots = null
      try { slots = ctx?.slots ?? null } catch { slots = null }
      if (!slots) return
      try { ctx.effect(() => ctx.locale.register(NS, dict), 'chat-cleaner: dictionaries') } catch { /* locale 服务异常不阻塞面板 */ }
      slots.inject('settings.plugin.item', () => slots.register({
        name: 'settings.plugin.item',
        id: 'chat-cleaner-settings',
        key: 'dsh-chat-cleaner',
        locale: NS,
        order: 60,
        inject: () => [],
      }, App))
    }

    const module = { exports: {} }
    module.exports.name = 'dsh-chat-cleaner'
    // 客户端服务声明：没有 slots 就挂不上设置页条目（首版写 [] 导致面板失踪，2026-12-22 修复）。
    module.exports.apply = apply
    return module.exports
  },
})

