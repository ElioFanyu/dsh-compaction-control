/**
 * Compaction control — Client half: the settings section.
 *
 * DeepSeek Harness renders a bundle's row on the Plugins page with only an
 * enable switch; a row page exists only when the bundle owns a
 * `plugins.row.config` entry, and this one is not dispatched by the shipped
 * Plugins page. Settings is the reliable home, so the whole panel lives in a
 * section of its own there, beside 通用设置 / 模型 / 内置插件.
 *
 * Every value is owned by the Host half, which is the only side that can reach
 * the mounted compaction engine. This page reads and writes through
 * `/dsh-compaction-control/*`, so what it shows is always what the engine is
 * actually enforcing.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-compaction-control',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace owned by this plugin. */
    const NS = 'dsh-compaction-control'
    /** HTTP prefix of the Host half. */
    const ROUTE_PREFIX = '/dsh-compaction-control'
    /** Stable id of this settings section, also its nav key. */
    const SECTION_ID = 'dsh-compaction-control'

    const zh = {
      'nav': '压缩管控',
      'heading': '上下文压缩',
      'intro': 'DeepSeek Harness 内置的自动压缩按已路由模型窗口的百分比触发。这里的滑块直接改写运行中的压缩引擎，拖动即生效。',
      'title.threshold': '触发阈值',
      'desc.threshold': '上下文用到已路由模型窗口的这个百分比时，开始自动压缩。',
      'title.retain': '保留尾部',
      'desc.retain': '压缩时按这个比例把最近的对话原样留下，更早的部分才收进摘要。数值越大，压得越少。',
      'group.behaviour': '压缩方式',
      'title.auto': '自动压缩',
      'desc.auto': '关闭后不再按压力自动触发，手动压缩仍然可用。',
      'title.tool': '模型主动调度',
      'desc.tool': '注册 compact_now 工具，模型可以在回合中自己请求压缩。',
      'title.idle': '空闲交接',
      'desc.idle': '压缩只在 agent 空闲时执行，不打断正在进行的任务。',
      'title.deterministic': '确定性压缩',
      'desc.deterministic': '用代码抽取代替模型总结：零 token，同一区间结果可复现。',
      'action.refresh': '刷新',
      'action.save': '保存',
      'action.saveIdle': '保存',
      'action.revert': '撤销',
      'state.pending': '有未保存的修改。点「保存」后才会写入并生效。',
      'state.engines': '已接管 {count} 个压缩引擎',
      'budget.window': '窗口 {window}',
      'budget.trigger': '触发于 {trigger}',
      'budget.keep': '原样保留 {keep}',
      'budget.fold': '收进摘要 {fold}',
      'state.none': '未找到压缩引擎（压缩后端可能未启用）',
      'state.ratio': '引擎阈值 {ratio}%',
      'state.deterministic': '确定性摘要已生效',
      'state.modelled': '摘要使用模型',
      'state.saving': '保存中…',
      'state.saved': '已保存',
      'history.title': '压缩记录',
      'history.item': '{before} → {after} tokens，{nodes} 个节点',
      'error.load': '读取失败:{error}',
      'error.save': '保存失败:{error}',
      'loading': '读取中…',
    }
    const en = {
      'nav': 'Compaction',
      'heading': 'Context compaction',
      'intro': 'Built-in automatic compaction triggers on a percentage of the routed model window. These sliders rewrite the running engine, so a move applies immediately.',
      'title.threshold': 'Trigger threshold',
      'desc.threshold': 'Start automatic compression once the routed context window is this full.',
      'title.retain': 'Tail kept',
      'desc.retain': 'Share of the message budget left verbatim; only the older part is summarized. Larger keeps more and compresses less.',
      'group.behaviour': 'How it compresses',
      'title.auto': 'Automatic compression',
      'desc.auto': 'Turn off to stop pressure-driven compression; manual compression still works.',
      'title.tool': 'Model scheduling',
      'desc.tool': 'Register the compact_now tool so the model can request compression itself.',
      'title.idle': 'Idle handoff',
      'desc.idle': 'Run compression only while the agent is idle, never interrupting a turn.',
      'title.deterministic': 'Deterministic compression',
      'desc.deterministic': 'Summarize with code instead of a model call: zero tokens, reproducible output.',
      'action.refresh': 'Refresh',
      'action.save': 'Save',
      'action.saveIdle': 'Save',
      'action.revert': 'Revert',
      'state.pending': 'Unsaved changes. Nothing is written or applied until you press Save.',
      'state.engines': 'Controlling {count} compaction engine(s)',
      'budget.window': 'Window {window}',
      'budget.trigger': 'Triggers at {trigger}',
      'budget.keep': 'Kept verbatim {keep}',
      'budget.fold': 'Summarized {fold}',
      'state.none': 'No compaction engine found (the backend may be disabled)',
      'state.ratio': 'Engine threshold {ratio}%',
      'state.deterministic': 'Deterministic summarizer active',
      'state.modelled': 'Summaries use a model',
      'state.saving': 'Saving…',
      'state.saved': 'Saved',
      'history.title': 'Compaction history',
      'history.item': '{before} → {after} tokens, {nodes} node(s)',
      'error.load': 'Read failed: {error}',
      'error.save': 'Save failed: {error}',
      'loading': 'Loading…',
    }

    /** Substitute `{name}` placeholders. */
    function format(template, values) {
      return String(template).replace(/\{(\w+)\}/g, (whole, key) => (
        values !== undefined && Object.prototype.hasOwnProperty.call(values, key)
          ? String(values[key])
          : whole
      ))
    }

    /** Render a token count compactly. */
    function tokens(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`
      if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`
      return String(Math.round(value))
    }

    /** One request to the Host half. */
    async function call(action, body) {
      const response = await fetch(`${ROUTE_PREFIX}/${action}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined
          ? { accept: 'application/json' }
          : { accept: 'application/json', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      let payload
      try {
        payload = await response.json()
      } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (payload?.ok !== true) throw new Error(String(payload?.error ?? `HTTP ${response.status}`))
      return payload
    }

    /** Translate through the host locale service, falling back to local dictionaries. */
    function useTranslator(localeService) {
      const usable = localeService
        && typeof localeService.bind === 'function'
        && typeof localeService.getSnapshot === 'function'
        && typeof localeService.subscribe === 'function'
      const snapshot = React.useSyncExternalStore(
        (listener) => (usable ? localeService.subscribe(listener) : () => {}),
        () => (usable ? localeService.getSnapshot() : null),
        () => (usable ? localeService.getSnapshot() : null),
      )
      const language = snapshot?.active
      return React.useMemo(() => {
        const dict = String(language ?? '').toLowerCase().startsWith('zh') ? zh : en
        if (usable) {
          const bound = localeService.bind(NS)
          return (key, values) => format(bound(key) || dict[key] || key, values)
        }
        return (key, values) => format(dict[key] || key, values)
      }, [usable, localeService, language])
    }

    /** Styles, expressed entirely in host theme tokens so light and dark both follow. */
    const CSS = `
.cc-page { display: flex; flex-direction: column; gap: 18px; padding: 4px 2px 24px; font-size: 13px;
  color: var(--dsw-alias-label-primary); max-width: 720px; }
.cc-title { font-size: 15px; font-weight: 600; margin: 0; }
.cc-intro, .cc-desc { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; margin: 0; }
.cc-errorslot { color: var(--dsw-alias-state-error-primary); font-size: 12px; }
.cc-card { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1); padding: 14px 16px; display: flex; flex-direction: column; gap: 14px; }
.cc-meta { display: flex; flex-wrap: wrap; gap: 4px 16px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.cc-budget { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 2px; padding-top: 10px;
  border-top: 1px dashed var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary); font-size: 12px; font-variant-numeric: tabular-nums; }
.cc-budget-strong { color: var(--dsw-alias-label-primary); font-weight: 600; }
.cc-saving { color: var(--dsw-alias-label-secondary); }
.cc-saved { color: var(--dsw-alias-state-success-primary); }
.cc-field { display: flex; flex-direction: column; gap: 6px; }
.cc-fieldrow { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.cc-label { font-weight: 600; }
.cc-value { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.cc-range { width: 100%; accent-color: var(--dsw-alias-brand-primary); cursor: pointer; }
.cc-group-title { font-weight: 600; font-size: 12px; color: var(--dsw-alias-label-secondary);
  text-transform: uppercase; letter-spacing: .04em; }
.cc-toggle { display: flex; align-items: flex-start; gap: 10px; padding: 9px 0;
  border-top: 1px solid var(--dsw-alias-border-l1); }
.cc-toggle:first-of-type { border-top: none; padding-top: 0; }
.cc-toggle input { margin-top: 3px; accent-color: var(--dsw-alias-brand-primary); cursor: pointer; }
.cc-toggle-body { display: flex; flex-direction: column; gap: 2px; }
.cc-actions { display: flex; gap: 8px; align-items: center; }
.cc-spacer { flex: 1; }
.cc-pending { color: var(--dsw-alias-state-warn-primary); font-size: 12px; margin: 0; }
.cc-btn { padding: 6px 14px; border-radius: 6px; cursor: pointer; font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary); }
.cc-btn:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); }
.cc-btn:disabled { opacity: .5; cursor: default; }
.cc-btn-primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-bg-base); font-weight: 600; }
.cc-btn-primary:hover:not(:disabled) { filter: brightness(1.08); border-color: var(--dsw-alias-brand-primary); }
.cc-history { display: flex; flex-direction: column; gap: 5px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
`

    /** The full settings page. */
    function CompactionControlSection(props) {
      const t = useTranslator(props.localeService)
      const [state, setState] = React.useState(undefined)
      const [error, setError] = React.useState(undefined)
      const [busy, setBusy] = React.useState(false)
      /** Edits not yet written. Empty means the form matches the Host. */
      const [pending, setPending] = React.useState({})
      /** `saved` flashes after a successful write so the change is visibly recorded. */
      const [saved, setSaved] = React.useState(false)

      const load = React.useCallback(async () => {
        try {
          const next = await call('state')
          setState(next)
          setError(undefined)
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : String(problem))
        }
      }, [])

      React.useEffect(() => { void load() }, [load])

      const dirty = Object.keys(pending).length > 0

      /** The value the field shows: the pending edit if any, else the Host's. */
      const value = (field) => (
        Object.prototype.hasOwnProperty.call(pending, field)
          ? pending[field]
          : state?.settings?.[field]
      )

      /** Record one field edit without sending it anywhere. */
      const edit = (field, next) => {
        setPending((current) => ({ ...current, [field]: next }))
      }

      /** Send every pending edit to the Host in one request. */
      const commit = async () => {
        if (!dirty) return
        setBusy(true)
        const patch = { ...pending }
        try {
          const next = await call('set', patch)
          setState(next)
          setPending({})
          setError(undefined)
          setSaved(true)
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : String(problem))
          void load()
        } finally {
          setBusy(false)
        }
      }

      // The "saved" flash clears itself; it is a receipt, not a state.
      React.useEffect(() => {
        if (!saved) return undefined
        const timer = setTimeout(() => { setSaved(false) }, 1600)
        return () => { clearTimeout(timer) }
      }, [saved])

      const header = h('div', null,
        h('h3', { className: 'cc-title' }, t('heading')),
        h('p', { className: 'cc-intro' }, t('intro')))

      if (state === undefined) {
        return h('div', { className: 'cc-page' }, header,
          h('p', { className: 'cc-errorslot' }, error === undefined ? t('loading') : t('error.load', { error })))
      }

      const bounds = state.bounds
      const engines = state.engines
      const history = Array.isArray(state.history) ? state.history : []
      const budget = state.budget

      /**
       * One labelled slider bound to the pending edit set.
       *
       * Nothing reaches the Host here: the track only moves `pending`, and the
       * Save button is the single commit point. That keeps a long drag from
       * writing the profile on every step, and lets a whole panel of changes
       * land together.
       */
      const slider = (titleKey, descKey, field, range) => h('div', { className: 'cc-field' },
        h('div', { className: 'cc-fieldrow' },
          h('label', { className: 'cc-label', htmlFor: `cc-${field}` }, t(titleKey)),
          h('span', { className: 'cc-value' }, `${value(field)}%`)),
        h('input', {
          id: `cc-${field}`,
          className: 'cc-range',
          type: 'range',
          min: range[0],
          max: range[1],
          step: 1,
          value: value(field),
          disabled: busy,
          onChange: (event) => { edit(field, Number(event.target.value)) },
        }),
        h('p', { className: 'cc-desc' }, t(descKey)))

      /** One switch bound to the pending edit set. */
      const toggle = (titleKey, descKey, field) => h('label', { className: 'cc-toggle', htmlFor: `cc-${field}` },
        h('input', {
          id: `cc-${field}`,
          type: 'checkbox',
          checked: value(field) === true,
          disabled: busy,
          onChange: (event) => { edit(field, event.target.checked) },
        }),
        h('span', { className: 'cc-toggle-body' },
          h('span', { className: 'cc-label' }, t(titleKey)),
          h('span', { className: 'cc-desc' }, t(descKey))))

      return h('div', { className: 'cc-page' },
        header,

        h('div', { className: 'cc-card' },
          h('div', { className: 'cc-meta' },
            h('span', null, engines > 0
              ? format(t('state.engines'), { count: engines })
              : t('state.none')),
            // The engine's own ratio, distinct from the pending edit above.
            engines > 0 && typeof state.engineRatio === 'number'
              ? h('span', null, format(t('state.ratio'), { ratio: Math.round(state.engineRatio * 100) }))
              : null,
            h('span', null, state.deterministicActive ? t('state.deterministic') : t('state.modelled')),
            busy ? h('span', { className: 'cc-saving' }, t('state.saving'))
              : saved ? h('span', { className: 'cc-saved' }, t('state.saved'))
                : null),

          slider('title.threshold', 'desc.threshold', 'thresholdPercent', bounds.threshold),
          slider('title.retain', 'desc.retain', 'retainPercent', bounds.retain),

          // Percentages hide the real consequence; show the token arithmetic the
          // engine will actually apply for the routed model.
          budget === undefined ? null : h('div', { className: 'cc-budget' },
            h('span', null, format(t('budget.window'), { window: tokens(budget.contextWindow) })),
            h('span', null, format(t('budget.trigger'), { trigger: tokens(budget.thresholdTokens) })),
            h('span', null, format(t('budget.keep'), { keep: tokens(budget.retainTokens) })),
            h('span', { className: 'cc-budget-strong' },
              format(t('budget.fold'), { fold: tokens(budget.summarizedTokens) })))),

        h('div', { className: 'cc-card' },
          h('div', { className: 'cc-group-title' }, t('group.behaviour')),
          toggle('title.auto', 'desc.auto', 'autoCompact'),
          toggle('title.tool', 'desc.tool', 'modelTool'),
          toggle('title.idle', 'desc.idle', 'idleOnly'),
          toggle('title.deterministic', 'desc.deterministic', 'deterministicSummary')),

        h('div', { className: 'cc-actions' },
          h('button', {
            type: 'button',
            className: dirty ? 'cc-btn cc-btn-primary' : 'cc-btn',
            disabled: busy || !dirty,
            onClick: () => { void commit() },
          }, dirty ? t('action.save') : t('action.saveIdle')),
          h('button', {
            type: 'button', className: 'cc-btn',
            disabled: busy || !dirty,
            onClick: () => { setPending({}) },
          }, t('action.revert')),
          h('span', { className: 'cc-spacer' }),
          h('button', {
            type: 'button', className: 'cc-btn', disabled: busy,
            onClick: () => { void load() },
          }, t('action.refresh'))),

        dirty ? h('p', { className: 'cc-pending' }, t('state.pending')) : null,
        error === undefined ? null : h('p', { className: 'cc-errorslot' }, t('error.save', { error })),

        history.length === 0 ? null : h('div', { className: 'cc-card cc-history' },
          h('div', { className: 'cc-group-title' }, t('history.title')),
          ...history.slice(0, 10).map((row, index) => h('span', { key: `${row.id}-${index}` },
            format(t('history.item'), {
              before: tokens(row.before),
              after: tokens(row.after),
              nodes: typeof row.shadowedNodes === 'number' ? row.shadowedNodes : '—',
            })))))
    }

    /** A small nav glyph for this section. */
    function SectionIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      return h('svg', {
        viewBox: '0 0 64 64', width: size, height: size, 'aria-hidden': true,
        style: { display: 'block' },
      },
      h('rect', { x: 6, y: 12, width: 52, height: 9, rx: 4.5, fill: 'currentColor', opacity: 0.3 }),
      h('rect', { x: 6, y: 27, width: 34, height: 9, rx: 4.5, fill: 'currentColor', opacity: 0.6 }),
      h('rect', { x: 6, y: 42, width: 20, height: 9, rx: 4.5, fill: 'currentColor' }))
    }

    /** Register the settings section, its nav icon, its dictionaries, and its styles. */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-compaction-control: dictionaries')
      ctx.effect(() => {
        const style = document.createElement('style')
        style.dataset.plugin = 'dsh-compaction-control'
        style.textContent = CSS
        document.head.appendChild(style)
        return () => { style.remove() }
      }, 'dsh-compaction-control: styles')

      const localeService = ctx.get('locale')
      const t = () => {
        const bound = localeService !== undefined && typeof localeService.bind === 'function'
          ? localeService.bind(NS)
          : undefined
        return (key) => {
          const dict = String(localeService?.getSnapshot?.()?.active ?? '').toLowerCase().startsWith('zh') ? zh : en
          return (bound === undefined ? undefined : bound(key)) || dict[key] || key
        }
      }

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: SECTION_ID,
        order: 62,
        // The nav label re-resolves on every render, so it follows a locale switch.
        label: () => t()('nav'),
        locale: NS,
      }, (props) => h(CompactionControlSection, { ...props, localeService })))

      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: SECTION_ID,
        order: 62,
      }, SectionIcon))
    }

    return {
      inject: ['slots', 'locale'],
      apply,
    }
  },
})
