/** DSH 插件配置页和会话栏 Runtime 标记。 */
window.__ModuleLoader__.load({
  id: 'dsh-runtime-bridge',
  factory(require) {
    const { createElement: h, useState, useEffect, useSyncExternalStore, useRef, useCallback } = require('react')
    const BUNDLE = 'dsh-runtime-bridge'
    const NS = 'dshRuntimeBridge'
    const DEFAULT_PROXY = 'http://127.0.0.1:7897'
    const DEFAULT_MCP_HUB_URL = 'http://127.0.0.1:3425/mcp/magpie/hub'
    const MODES = ['auto', 'accept-edits', 'default']
    const SHARED_SKILLS_MODES = ['auto', 'manual', 'off']
    const gradient = (id, colors) => h('defs', { key: 'defs' },
      h('linearGradient', { id, x1: '0%', y1: '0%', x2: '100%', y2: '100%' },
        colors.map((stopColor, index) => h('stop', { key: stopColor, offset: index / (colors.length - 1), stopColor })),
      ),
    )
    const RUNTIMES = {
      agy: {
        name: 'AGY CLI', proxyUrl: DEFAULT_PROXY,
        icon: () => [
          gradient('dsh-rb-agy-grad', ['#4285F4', '#EA4335', '#FBBC05', '#34A853']),
          h('path', { key: 'wing', d: 'M12 3L4.5 20c1.6 1.3 3.9-.9 7.5-3.6 3.6 2.7 5.9 4.9 7.5 3.6L12 3Z', fill: 'url(#dsh-rb-agy-grad)' }),
        ],
      },
      codex: {
        name: 'Codex CLI', proxyUrl: DEFAULT_PROXY,
        icon: () => h('path', {
          fill: 'currentColor',
          d: 'M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5Z',
        }),
      },
      workbuddy: {
        name: 'WorkBuddy CLI', proxyUrl: '',
        icon: () => [
          h('defs', { key: 'defs' },
            h('linearGradient', { id: 'dsh-rb-workbuddy-grad', x1: '0%', y1: '0%', x2: '100%', y2: '100%' },
              h('stop', { key: '0', offset: 0, stopColor: '#00D09C' }),
              h('stop', { key: '1', offset: 1, stopColor: '#07C160' }),
            ),
            h('clipPath', { id: 'dsh-rb-workbuddy-clip' },
              h('rect', { x: 1, y: 1, width: 22, height: 22, rx: 6 }),
            ),
          ),
          h('rect', { key: 'background', x: 1, y: 1, width: 22, height: 22, rx: 6, fill: 'url(#dsh-rb-workbuddy-grad)' }),
          h('g', { key: 'buddy', clipPath: 'url(#dsh-rb-workbuddy-clip)' },
            h('g', { transform: 'rotate(-28 14 15)' },
              h('path', {
                key: 'helmet',
                d: 'M3.5 11.5L6.2 4.6c.4-.9 1.6-1 2.2-.3l2.6 3.1c2-.6 4.1-.6 6.1 0l2.6-3.1c.6-.7 1.8-.6 2.2.3l2.6 6.9V24h-21Z',
                fill: '#F2FFF9',
              }),
              h('rect', { key: 'visor', x: 7.2, y: 11.2, width: 13.6, height: 9.4, rx: 4.4, fill: 'url(#dsh-rb-workbuddy-grad)' }),
              h('rect', { key: 'eye-l', x: 10.2, y: 13.6, width: 2.5, height: 4.6, rx: 1.25, fill: '#FFFFFF' }),
              h('rect', { key: 'eye-r', x: 15.3, y: 13.6, width: 2.5, height: 4.6, rx: 1.25, fill: '#FFFFFF' }),
            ),
          ),
        ],
      },
    }

    function mountModelGroupCollapse(document) {
      const Observer = document?.defaultView?.MutationObserver
      if (!Observer || !document.head) return () => {}

      const names = new Set(Object.values(RUNTIMES).map(runtime => runtime.name + ' Runtime'))
      const sectionSelector = 'section[data-menu-group]'
      const headingSelector = '[data-menu-group-heading]'
      const marker = 'data-dsh-runtime-group'
      const collapsed = 'data-dsh-runtime-group-collapsed'
      const groups = new Map()
      const expanded = new Map()
      const style = document.createElement('style')
      style.setAttribute('data-dsh-runtime-group-style', '')
      style.setAttribute('data-plugin', BUNDLE)
      style.setAttribute('data-plugin-css', 'dsh-runtime-bridge/model-group')
      style.textContent = `
        [data-menu-group][${collapsed}="true"] > :not([data-menu-group-start]):not([data-menu-group-heading]) {
          display: none !important;
        }
        [data-menu-group][${marker}] > [data-menu-group-heading] {
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: space-between;
          user-select: none;
        }
        [data-menu-group][${marker}] > [data-menu-group-heading]::after { content: '⌄'; }
        [data-menu-group][${collapsed}="true"] > [data-menu-group-heading]::after { content: '›'; }
      `
      document.head.append(style)

      function searchBox(list) {
        // DSH 将搜索框放在模型列表旁，通过 aria-controls 指向列表。
        const surface = list.closest('[role="dialog"], [role="group"][aria-label]') ?? list.parentElement
        const root = surface === document.body ? list : surface ?? list
        const inputs = [...root.querySelectorAll('input[role="searchbox"], input[type="search"], input[type="text"], input:not([type])')]
        return inputs.find(input => list.id && input.getAttribute('aria-controls') === list.id) ??
          inputs.find(input => !input.hasAttribute('aria-controls'))
      }

      function render() {
        const searching = new Map()
        for (const [section, { list }] of groups) {
          if (!searching.has(list)) {
            searching.set(list, Boolean(searchBox(list)?.value))
            if (searching.get(list)) expanded.delete(list)
          }
          if (searching.get(list) || expanded.get(list) === section) section.removeAttribute(collapsed)
          else section.setAttribute(collapsed, 'true')
        }
      }

      function unmark(section) {
        section.removeAttribute(marker)
        section.removeAttribute(collapsed)
      }

      function sync() {
        const next = new Map()
        for (const section of document.querySelectorAll(sectionSelector)) {
          const heading = section.querySelector(':scope > ' + headingSelector)
          if (names.has(heading?.textContent)) next.set(section, { heading, list: section.parentElement })
        }
        for (const section of groups.keys()) if (!next.has(section)) unmark(section)
        for (const [list, section] of expanded) {
          if (next.get(section)?.list !== list) expanded.delete(list)
        }
        groups.clear()
        for (const [section, info] of next) {
          section.setAttribute(marker, '')
          groups.set(section, info)
        }
        render()
      }

      function onGroupAction(event) {
        const section = event.target.closest?.(sectionSelector)
        const group = groups.get(section)
        if (!group || searchBox(group.list)?.value) return
        const onHeading = group.heading.contains(event.target)
        const isExpanded = expanded.get(group.list) === section
        if (event.type === 'click') {
          if (!onHeading) return
          if (isExpanded) expanded.delete(group.list)
          else expanded.set(group.list, section)
        } else {
          if (!onHeading && !(event.target === section && isExpanded)) return
          expanded.set(group.list, section)
        }
        render()
      }

      function onInput(event) {
        if (event.target.matches?.('input') && groups.size) render()
      }

      const selector = sectionSelector + ', input'
      const observer = new Observer(records => {
        if (records.some(({ target, addedNodes, removedNodes }) =>
          groups.has(target) ||
          (target.nodeType === 1 ? target : target.parentElement)?.closest(selector) ||
          [...addedNodes, ...removedNodes].some(node => node.matches?.(selector) || node.querySelector?.(selector)),
        )) sync()
      })
      observer.observe(document.body ?? document.documentElement, {
        subtree: true, childList: true, characterData: true,
        // 只观察宿主属性，避免因写入自身标记触发再次扫描。
        attributes: true, attributeFilter: ['value', 'data-menu-group', 'data-menu-group-heading'],
      })
      for (const type of ['mouseenter', 'pointerenter', 'click']) document.addEventListener(type, onGroupAction, true)
      document.addEventListener('input', onInput, true)
      sync()
      return () => {
        observer.disconnect()
        for (const type of ['mouseenter', 'pointerenter', 'click']) document.removeEventListener(type, onGroupAction, true)
        document.removeEventListener('input', onInput, true)
        for (const section of groups.keys()) unmark(section)
        groups.clear()
        expanded.clear()
        style.remove()
      }
    }
    const COMMON_FIELDS = [
      'injectProjectGuidance', 'enableRuntimeHandoff', 'idleTimeoutMinutes', 'sharedSkillsMode', 'sharedSkills', 'mcpHubUrl',
    ]
    const RUNTIME_FIELDS = ['enabled', 'proxyUrl', 'command', 'mode', 'sandbox', 'subagentModel', 'subagentEffort']
    const RUNTIME_PROVIDER_IDS = { agy: 'agy-runtime', codex: 'codex-runtime', workbuddy: 'workbuddy-runtime' }
    const LEGACY_FIELDS = ['proxyUrl', 'command', 'mode', 'sandbox', 'includeDefaultCustomizations']
    const fieldsFor = id => id === 'agy' ? [...RUNTIME_FIELDS, 'includeDefaultCustomizations'] : RUNTIME_FIELDS

    // 模型目录由设置控制器提供。Cordis 要求声明 remote.models 后才能调用 models/catalog。
    function createModelCatalogStore() {
      let state = { agy: [], codex: [], workbuddy: [], loading: false, status: 'idle', attempted: false }
      let remoteCtx = null
      let requestId = 0
      const listeners = new Set()
      const emit = () => { for (const listener of listeners) listener() }
      // 保留模型宣告的思考强度，设置页据此渲染「子代理默认思考强度」下拉。
      const normalizeReasoning = reasoning => {
        const efforts = (Array.isArray(reasoning?.efforts) ? reasoning.efforts : [])
          .filter(effort => typeof effort?.id === 'string' && effort.id)
          .map(effort => ({ id: effort.id, name: typeof effort.name === 'string' && effort.name ? effort.name : effort.id }))
        if (!efforts.length) return undefined
        const defaultEffort = typeof reasoning?.defaultEffort === 'string' ? reasoning.defaultEffort : undefined
        return { efforts, ...(defaultEffort ? { defaultEffort } : {}) }
      }
      const normalizeItems = list => (Array.isArray(list) ? list : [])
        .filter(model => typeof model?.id === 'string' && model.id)
        .map(model => {
          const reasoning = normalizeReasoning(model.reasoning)
          return {
            id: model.id,
            name: typeof model.name === 'string' && model.name ? model.name : model.id,
            ...(reasoning ? { reasoning } : {}),
          }
        })
      const parseGroups = groups => {
        const next = { agy: [], codex: [], workbuddy: [], loading: false, status: 'ready', attempted: true }
        for (const group of Array.isArray(groups) ? groups : []) {
          const entry = Object.entries(RUNTIME_PROVIDER_IDS).find(([, provider]) => provider === group?.id)
          if (!entry) continue
          next[entry[0]] = normalizeItems(group.models)
        }
        return next
      }
      const refresh = async (manual = false) => {
        if (!remoteCtx) return
        const refreshId = ++requestId
        state = { ...state, loading: true, status: manual ? 'loading' : state.status }
        emit()
        try {
          const response = await remoteCtx.remote.models.catalog()
          if (refreshId !== requestId) return
          if (response?.ok) state = parseGroups(response.value?.groups)
          else state = { ...state, loading: false, status: manual ? 'unavailable' : 'idle', attempted: true }
        } catch {
          if (refreshId !== requestId) return
          state = { ...state, loading: false, status: manual ? 'unavailable' : 'idle', attempted: true }
        }
        emit()
      }
      return {
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getSnapshot: () => state,
        attach(nextRemoteCtx) {
          remoteCtx = nextRemoteCtx
          void refresh()
          return () => {
            if (remoteCtx !== nextRemoteCtx) return
            requestId++
            remoteCtx = null
          }
        },
        refresh,
      }
    }

    const dictionaries = {
      zh: {
        summary: '配置 AGY、Codex、WorkBuddy 和共享项目上下文。',
        common: '通用上下文', enabled: '启用 Runtime', proxyUrl: '网络代理（留空直连）',
        command: 'CLI 可执行文件路径（留空自动查找）', mode: '执行与审批模式', sandbox: '启用本地沙箱',
        subagentModel: '子代理默认模型',
        subagentModelAuto: '自动选择（默认）',
        subagentEffort: '子代理默认思考强度',
        subagentEffortAuto: '自动（模型默认：{effort}）',
        subagentEffortAutoPlain: '自动（模型默认）',
        refreshModels: '刷新模型列表',
        refreshingModels: '刷新中…',
        modelsRefreshed: '模型列表已刷新。',
        modelsUnavailable: '暂未获取到模型列表，请稍候点击刷新。',
        includeDefaultCustomizations: '继承本机 AGY 技能、规则与 MCP',
        injectProjectGuidance: '新建或恢复会话时引导查阅 AGENTS.md 与相关记忆',
        enableRuntimeHandoff: '跨 Runtime 切换自动交接上下文',
        idleTimeoutMinutes: '闲置子进程自动回收（分钟，0 为关闭）',
        sharedSkillsMode: 'DSH 技能共享模式',
        'sharedSkillsMode.auto': '自动发现全局、工作区与预设技能',
        'sharedSkillsMode.manual': '仅手动白名单',
        'sharedSkillsMode.off': '关闭',
        sharedSkills: '共享 DSH 技能名单（逗号分隔）',
        mcpHubUrl: '统一 MCP Hub 地址（Magpie，留空关闭）',
        save: '保存配置', saving: '保存中…', reset: '恢复默认',
        saved: '配置已保存，后续调用立即生效。', failed: '配置未能保存，请刷新后重试。',
        readOnly: '当前配置为只读。', unavailable: '配置服务尚未就绪。',
        usage: '在原生模型选择器中选用任一 CLI Runtime。侧栏图标跟随最近一次助手回复，切回 DSH 原生模型并收到回复后隐藏。',
        commands: '使用 DSH 原生模型时，可用 /agy、/codex、/workbuddy <任务> 或 /runtime <agy|codex|workbuddy> <任务> 委派原生子代理。/runtime-status 查看主会话状态，/runtime-new [agy|codex|workbuddy|all] 重置主会话。',
      },
      en: {
        summary: 'Configure AGY, Codex, WorkBuddy and shared project context.',
        common: 'Shared context', enabled: 'Enable runtime', proxyUrl: 'Proxy URL (blank for direct connection)',
        command: 'CLI executable path (blank for automatic discovery)', mode: 'Execution and approval mode', sandbox: 'Enable local sandbox',
        subagentModel: 'Default subagent model',
        subagentModelAuto: 'Automatic (default)',
        subagentEffort: 'Default subagent reasoning effort',
        subagentEffortAuto: 'Automatic (model default: {effort})',
        subagentEffortAutoPlain: 'Automatic (model default)',
        refreshModels: 'Refresh models',
        refreshingModels: 'Refreshing…',
        modelsRefreshed: 'Model list refreshed.',
        modelsUnavailable: 'Model list is not ready yet. Try refreshing again.',
        includeDefaultCustomizations: 'Inherit local AGY skills, rules and MCP',
        injectProjectGuidance: 'Guide new or resumed sessions to AGENTS.md and relevant memories',
        enableRuntimeHandoff: 'Carry over context when switching runtimes',
        idleTimeoutMinutes: 'Idle process timeout (minutes, 0 to disable)',
        sharedSkillsMode: 'DSH skill sharing mode',
        'sharedSkillsMode.auto': 'Discover global, workspace and preset skills',
        'sharedSkillsMode.manual': 'Manual allowlist only',
        'sharedSkillsMode.off': 'Off',
        sharedSkills: 'Shared DSH skill names (comma-separated)',
        mcpHubUrl: 'Shared MCP Hub URL (Magpie, blank to disable)',
        save: 'Save', saving: 'Saving…', reset: 'Reset defaults',
        saved: 'Saved. Changes apply to subsequent calls.', failed: 'Could not save settings. Refresh and try again.',
        readOnly: 'These settings are read-only.', unavailable: 'The configuration service is not ready.',
        usage: 'Choose a CLI Runtime model in the native model selector. The session icon follows the latest assistant reply and clears after a native DSH reply.',
        commands: 'With a native DSH model, use /agy, /codex, /workbuddy <task>, or /runtime <agy|codex|workbuddy> <task> to delegate to a native subagent. /runtime-status shows main session bindings and /runtime-new [agy|codex|workbuddy|all] resets them.',
      },
    }

    function readConfig(value = {}) {
      const draft = {
        injectProjectGuidance: value.injectProjectGuidance !== false,
        enableRuntimeHandoff: value.enableRuntimeHandoff !== false,
        idleTimeoutMinutes: value.idleTimeoutMinutes ?? 15,
        sharedSkillsMode: SHARED_SKILLS_MODES.includes(value.sharedSkillsMode) ? value.sharedSkillsMode : 'auto',
        sharedSkills: Array.isArray(value.sharedSkills) ? value.sharedSkills.join(', ') : (value.sharedSkills ?? ''),
        mcpHubUrl: value.mcpHubUrl ?? DEFAULT_MCP_HUB_URL,
      }
      for (const [id, runtime] of Object.entries(RUNTIMES)) {
        const group = value[id]
        const get = field => group?.[field] ?? (id === 'agy' && LEGACY_FIELDS.includes(field) ? value[field] : undefined)
        draft[id] = {
          enabled: get('enabled') !== false,
          proxyUrl: get('proxyUrl') ?? runtime.proxyUrl,
          command: get('command') ?? '',
          mode: MODES.includes(get('mode')) ? get('mode') : 'auto',
          sandbox: get('sandbox') !== false,
          subagentModel: get('subagentModel') ?? '',
          subagentEffort: get('subagentEffort') ?? '',
          ...(id === 'agy' && { includeDefaultCustomizations: get('includeDefaultCustomizations') !== false }),
        }
      }
      return draft
    }

    function configOps(draft, reset) {
      const edits = []
      const add = (path, value) => edits.push(reset
        ? { op: 'unset', path }
        : { op: 'set', path, value: typeof value === 'string' ? value.trim() : value })
      for (const key of COMMON_FIELDS) add([key], key === 'idleTimeoutMinutes' ? Number(draft[key]) : draft[key])
      for (const id of Object.keys(RUNTIMES)) {
        for (const key of fieldsFor(id)) add([id, key], draft[id][key])
      }
      for (const key of LEGACY_FIELDS) add([key], draft.agy[key])
      return edits
    }

    const cardStyle = {
      display: 'grid', gap: 10, padding: 12, borderRadius: 10,
      border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)',
    }
    const inputStyle = {
      font: 'inherit', color: 'inherit', width: '100%', boxSizing: 'border-box', padding: '5px 8px',
      borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-base)',
    }
    const hintStyle = { fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' }
    const buttonStyle = {
      ...inputStyle, width: 'auto', padding: '5px 12px',
    }

    function createConfigPage(ctx, t, catalogStore) {
      const form = ctx.configForms.get(BUNDLE)
      const subscribe = listener => form.subscribe(listener)
      const getSnapshot = () => form.getSnapshot()
      const subscribeCatalog = listener => catalogStore.subscribe(listener)
      const getCatalogSnapshot = () => catalogStore.getSnapshot()

      return function RuntimeConfig({ view }) {
        const snap = useSyncExternalStore(subscribe, getSnapshot)
        const catalogSnap = useSyncExternalStore(subscribeCatalog, getCatalogSnapshot)
        const [draft, setDraft] = useState(() => readConfig(snap.value))
        const [saving, setSaving] = useState(false)
        const [notice, setNotice] = useState(null)
        useEffect(() => {
          if (snap.status === 'ready') setDraft(readConfig(snap.value))
        }, [snap.status, snap.revision])

        if (view === 'summary') return t('summary')
        const catalogueEmpty = catalogSnap.attempted && !catalogSnap.loading &&
          !['agy', 'codex', 'workbuddy'].some(id => (catalogSnap[id] ?? []).length > 0)
        const disabled = snap.status !== 'ready' || !snap.writable || saving
        const timeout = Number(draft.idleTimeoutMinutes)
        const invalidTimeout = draft.idleTimeoutMinutes === '' || !Number.isFinite(timeout) || timeout < 0 || timeout > 240
        const write = async reset => {
          if (disabled || (!reset && invalidTimeout)) return
          setSaving(true)
          setNotice(null)
          try {
            const ok = await form.mutate(configOps(draft, reset), snap.revision)
            setNotice(ok ? 'saved' : 'failed')
            if (ok) void catalogStore.refresh()
          } catch {
            setNotice('failed')
          } finally {
            setSaving(false)
          }
        }
        const field = (key, group) => {
          const value = group ? draft[group][key] : draft[key]
          const checkbox = typeof value === 'boolean'
          const number = key === 'idleTimeoutMinutes'
          const modelSelect = key === 'subagentModel' && Boolean(group)
          const effortSelect = key === 'subagentEffort' && Boolean(group)
          const choices = key === 'mode' ? MODES : key === 'sharedSkillsMode' ? SHARED_SKILLS_MODES : undefined
          const onChange = e => {
            const next = checkbox ? e.target.checked : e.target.value
            setDraft(previous => {
              if (!group) return { ...previous, [key]: next }
              const groupNext = { ...previous[group], [key]: next }
              // 换模型时清掉新模型不支持的强度，避免保存一个永远被忽略的值。
              if (key === 'subagentModel') {
                const models = catalogSnap[group] ?? []
                const picked = models.find(model => model.id === (next || models[0]?.id))
                const supported = (picked?.reasoning?.efforts ?? []).some(effort => effort.id === previous[group].subagentEffort)
                if (!supported) groupNext.subagentEffort = ''
              }
              return { ...previous, [group]: groupNext }
            })
          }
          const renderModelSelect = () => {
            const models = catalogSnap[group] ?? []
            const hasCurrent = !value || models.some(item => item.id === value)
            return h('select', { value, disabled, onChange, style: inputStyle },
              h('option', { key: '__auto__', value: '' }, t('subagentModelAuto')),
              !hasCurrent && h('option', { key: value, value }, value),
              models.map(item => h('option', { key: item.id, value: item.id },
                item.name && item.name !== item.id ? `${item.name} (${item.id})` : item.id)),
            )
          }
          // 强度选项来自目录：未选模型时与宿主一致，取目录首项。
          const renderEffortSelect = () => {
            const models = catalogSnap[group] ?? []
            const item = models.find(model => model.id === (draft[group].subagentModel || models[0]?.id))
            const efforts = item?.reasoning?.efforts ?? []
            const defaultName = efforts.find(effort => effort.id === item?.reasoning?.defaultEffort)?.name
            const hasCurrent = !value || efforts.some(effort => effort.id === value)
            return h('select', { value, disabled: disabled || !efforts.length, onChange, style: inputStyle },
              h('option', { key: '__auto__', value: '' },
                defaultName ? t('subagentEffortAuto', { effort: defaultName }) : t('subagentEffortAutoPlain')),
              !hasCurrent && h('option', { key: value, value }, value),
              efforts.map(effort => h('option', { key: effort.id, value: effort.id }, effort.name || effort.id)),
            )
          }
          return h('label', { key, style: { display: checkbox ? 'flex' : 'grid', alignItems: 'center', gap: 5 } },
            checkbox && h('input', { type: 'checkbox', checked: value, disabled, onChange }),
            h('span', null, t(key)),
            !checkbox && (modelSelect
              ? renderModelSelect()
              : effortSelect
              ? renderEffortSelect()
              : choices
              ? h('select', { value, disabled, onChange, style: inputStyle },
                  choices.map(choice => h('option', { key: choice, value: choice },
                    key === 'sharedSkillsMode' ? t('sharedSkillsMode.' + choice) : choice)))
              : h('input', {
                  type: number ? 'number' : 'text', value, disabled, onChange, style: inputStyle,
                  ...(number && { min: 0, max: 240, step: 'any', required: true, 'aria-invalid': invalidTimeout }),
                })),
          )
        }
        const section = (id, title, fields) => h('section', { key: id ?? 'common', style: cardStyle },
          h('h3', { style: { margin: 0, fontSize: 13, fontWeight: 600 } }, title),
          fields.map(key => field(key, id)),
        )
        return h('div', { style: { display: 'grid', gap: 10, fontSize: 13, color: 'var(--dsw-alias-label-primary)' } },
          snap.status === 'unavailable' && h('div', { style: hintStyle }, t('unavailable')),
          snap.status === 'ready' && !snap.writable && h('div', { style: hintStyle }, t('readOnly')),
          section(null, t('common'), COMMON_FIELDS),
          Object.entries(RUNTIMES).map(([id, runtime]) => section(id, runtime.name, fieldsFor(id))),
          notice && h('div', { role: 'status', style: hintStyle }, t(notice)),
          h('div', { style: { display: 'flex', gap: 8 } },
            h('button', { type: 'button', style: buttonStyle, disabled: disabled || invalidTimeout, onClick: () => write(false) }, t(saving ? 'saving' : 'save')),
            h('button', { type: 'button', style: buttonStyle, disabled, onClick: () => write(true) }, t('reset')),
            h('button', { type: 'button', style: buttonStyle, disabled: catalogSnap.loading, onClick: () => { void catalogStore.refresh(true) } },
              t(catalogSnap.loading ? 'refreshingModels' : 'refreshModels')),
          ),
          catalogueEmpty && h('div', { role: 'status', style: hintStyle }, t('modelsUnavailable')),
          h('div', { style: hintStyle }, h('div', null, t('usage')), h('div', null, t('commands'))),
        )
      }
    }

    function createRuntimeMark(list) {
      const subscribe = listener => list.subscribe(listener)
      const getSnapshot = () => list.getSnapshot()
      return function SessionRuntimeMark({ sessionId }) {
        const snap = useSyncExternalStore(subscribe, getSnapshot)
        const runtime = snap.projectionsBySession?.[sessionId]?.values?.dshRuntimeBridge
        if (!Object.hasOwn(RUNTIMES, runtime)) return null
        const { name, icon } = RUNTIMES[runtime]
        const label = name + ' Runtime'
        return h('svg', {
          width: 14, height: 14, viewBox: '0 0 24 24', role: 'img', title: label, 'aria-label': label,
          'data-dsh-runtime-mark': runtime, style: { display: 'block', flex: '0 0 14px' },
        }, h('title', null, label), icon())
      }
    }

    // ── 剩余额度：Typert Remote 描述符 + 输入框圆环徽章 + 会话面板分栏 + 设置→模型卡片 ──
    const RB_PACKAGE = 'dsh-runtime-bridge'
    const RB_NAMESPACE = 'runtimeBridge'
    const RUNTIME_ID_BY_PROVIDER = {
      'agy-runtime': 'agy', 'codex-runtime': 'codex', 'workbuddy-runtime': 'workbuddy',
    }
    function rbClientDescriptors() {
      const definitions = [
        { method: 'quota', implementation: 'remoteQuota', parameters: [{ name: 'runtimeId' }, { name: 'forceRefresh' }] },
        { method: 'sessionState', implementation: 'remoteSessionState', parameters: [{ name: 'sessionId' }] },
      ]
      const codec = () => ({ mode: 'strict', parse: value => value })
      return definitions.map(definition => ({
        id: `${RB_PACKAGE}#${RB_NAMESPACE}/${definition.method}`,
        service: RB_NAMESPACE,
        namespace: RB_NAMESPACE,
        method: definition.method,
        implementation: definition.implementation,
        invocation: { kind: 'direct' },
        parameters: definition.parameters.map(parameter => ({
          name: parameter.name,
          wire: parameter.name,
          source: 'json',
          acceptsUndefined: false,
          codec: {
            mode: 'strict',
            typeSymbol: `${RB_PACKAGE}#${RB_NAMESPACE}/${definition.method}:${parameter.name}`,
            create: codec,
          },
        })),
        cancellation: { parameter: 'signal' },
        result: {
          mode: 'strict',
          typeSymbol: `${RB_PACKAGE}#${RB_NAMESPACE}/${definition.method}:result`,
          create: codec,
        },
      }))
    }
    const TYPERT_REMOTE = { package: RB_PACKAGE, descriptors: rbClientDescriptors() }

    function unwrapResult(response) {
      if (response && typeof response === 'object' && Object.prototype.hasOwnProperty.call(response, 'ok')) {
        if (response.ok === false) {
          const error = response.error
          const message = typeof error === 'string' ? error : (error && typeof error.message === 'string' ? error.message : '额度查询失败')
          throw new Error(message)
        }
        return response.value
      }
      return response
    }
    function quotaErrorText(error) {
      return error && error.message ? error.message : String(error)
    }
    function quotaColor(pct, status) {
      if (status === 'unsupported' || status === 'disabled' || status === 'unavailable' || status === 'error') return '#8e8e93'
      if (pct === null || pct === undefined) return '#8e8e93'
      if (pct > 50) return '#30d158'
      if (pct >= 20) return '#ffd60a'
      return '#ff453a'
    }
    function quotaPercentText(value) {
      return value === null || value === undefined ? '—' : Math.round(value) + '%'
    }
    function quotaCountdown(nowMs, resetMs) {
      if (!resetMs) return ''
      const diff = resetMs - nowMs
      if (diff <= 0) return '即将重置'
      const sec = Math.floor(diff / 1000)
      const days = Math.floor(sec / 86400)
      const hours = Math.floor((sec % 86400) / 3600)
      const minutes = Math.floor((sec % 3600) / 60)
      if (days > 0) return `${days} 天 ${hours} 小时`
      if (hours > 0) return `${hours} 小时 ${minutes} 分`
      if (minutes > 0) return `${minutes} 分钟`
      return `${sec} 秒`
    }
    function primaryQuotaWindow(snapshot) {
      const windows = Array.isArray(snapshot && snapshot.windows) ? snapshot.windows : []
      const short = windows.filter(item => item && item.windowDurationMins === 300)
      if (short.length) {
        return short.reduce((min, item) =>
          (item.remainingPercent === null ? 101 : item.remainingPercent) < (min.remainingPercent === null ? 101 : min.remainingPercent) ? item : min)
      }
      return windows[0]
    }
    function quotaRingSvg(pct, color) {
      const radius = 5.5
      const circumference = 2 * Math.PI * radius
      const value = pct === null || pct === undefined ? 0 : Math.max(0, Math.min(100, pct))
      return h('svg', { viewBox: '0 0 14 14', width: 14, height: 14, 'aria-hidden': true, style: { flexShrink: 0, display: 'block' } },
        h('circle', { cx: 7, cy: 7, r: radius, fill: 'none', stroke: 'rgba(128,128,128,0.35)', strokeWidth: 2 }),
        h('circle', {
          cx: 7, cy: 7, r: radius, fill: 'none', stroke: color, strokeWidth: 2, strokeLinecap: 'round',
          strokeDasharray: (circumference * value / 100) + ' ' + circumference, transform: 'rotate(-90 7 7)',
        }))
    }
    function runtimeBrandSvg(runtimeId, size = 16) {
      const icon = RUNTIMES[runtimeId] && RUNTIMES[runtimeId].icon
      if (!icon) return null
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true, style: { display: 'block', flex: 'none' } }, icon())
    }
    function useNow(active) {
      const [now, setNow] = useState(() => Date.now())
      useEffect(() => {
        if (!active) return undefined
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [active])
      return now
    }
    function useRuntimeQuota(remote, runtimeId, enabled) {
      const [snapshot, setSnapshot] = useState(null)
      const [phase, setPhase] = useState('idle')
      const [message, setMessage] = useState('')
      const sequence = useRef(0)
      const load = useCallback(async (force = false) => {
        if (!enabled || !runtimeId) return
        if (!remote) { setPhase('error'); setMessage('额度服务尚未就绪'); return }
        const ticket = ++sequence.current
        setPhase(previous => previous === 'ok' || previous === 'refreshing' ? 'refreshing' : 'loading')
        try {
          const value = unwrapResult(await remote.quota(runtimeId, force === true))
          if (ticket !== sequence.current) return
          setSnapshot(Array.isArray(value) ? value[0] : value)
          setPhase('ok')
          setMessage('')
        } catch (error) {
          if (ticket !== sequence.current) return
          setPhase('error')
          setMessage(quotaErrorText(error))
        }
      }, [remote, runtimeId, enabled])
      useEffect(() => {
        if (!enabled) {
          sequence.current += 1
          setSnapshot(null)
          setPhase('idle')
          setMessage('')
          return undefined
        }
        void load(false)
        const timer = setInterval(() => { void load(false) }, 60000)
        return () => clearInterval(timer)
      }, [enabled, load])
      return { snapshot, phase, message, load }
    }
    function useAllQuota(remote) {
      const [snapshots, setSnapshots] = useState([])
      const [phase, setPhase] = useState('idle')
      const [message, setMessage] = useState('')
      const sequence = useRef(0)
      const load = useCallback(async (force = false) => {
        if (!remote) { setPhase('error'); setMessage('额度服务尚未就绪'); return }
        const ticket = ++sequence.current
        setPhase(previous => previous === 'ok' || previous === 'refreshing' ? 'refreshing' : 'loading')
        try {
          const value = unwrapResult(await remote.quota('all', force === true))
          if (ticket !== sequence.current) return
          setSnapshots(Array.isArray(value) ? value : (value ? [value] : []))
          setPhase('ok')
          setMessage('')
        } catch (error) {
          if (ticket !== sequence.current) return
          setPhase('error')
          setMessage(quotaErrorText(error))
        }
      }, [remote])
      useEffect(() => {
        void load(false)
        const timer = setInterval(() => { void load(false) }, 60000)
        return () => clearInterval(timer)
      }, [load])
      return { snapshots, phase, message, load }
    }
    function quotaDetailBlock(snapshot, now, options) {
      if (!snapshot) return null
      const windows = Array.isArray(snapshot.windows) ? snapshot.windows : []
      const rows = windows.map(window => {
        const pct = window.remainingPercent
        const reset = window.resetsAtMs ? `${quotaCountdown(now, window.resetsAtMs)}后重置` : ''
        return h('div', { key: window.id, className: 'dsh-rb-quota-window' },
          h('div', { className: 'dsh-rb-quota-window-head' },
            h('span', null, window.label || window.id),
            h('span', { className: 'dsh-rb-quota-window-value', style: { color: quotaColor(pct, snapshot.status) } }, quotaPercentText(pct))),
          h('div', { className: 'dsh-rb-quota-bar' },
            h('div', {
              className: 'dsh-rb-quota-bar-fill',
              style: { width: (pct === null || pct === undefined ? 0 : pct) + '%', background: quotaColor(pct, snapshot.status) },
            })),
          reset ? h('div', { className: 'dsh-rb-quota-note' }, reset) : null)
      })
      const lines = []
      if (!rows.length) lines.push(h('div', { key: 'empty', className: 'dsh-rb-quota-note' }, '暂无窗口数据'))
      if (snapshot.planLabel) lines.push(h('div', { key: 'plan', className: 'dsh-rb-quota-note' }, '套餐：' + snapshot.planLabel))
      if (snapshot.credits) {
        const credits = snapshot.credits
        const text = credits.unlimited ? '积分：无限'
          : credits.hasCredits ? '积分余额：' + (credits.balance == null ? '—' : credits.balance) : '积分：无'
        lines.push(h('div', { key: 'credits', className: 'dsh-rb-quota-note' }, text))
      }
      if (snapshot.note) lines.push(h('div', { key: 'note', className: 'dsh-rb-quota-note' }, snapshot.note))
      if (snapshot.stale) lines.push(h('div', { key: 'stale', className: 'dsh-rb-quota-note' }, '上行刷新失败，显示最近一次读数'))
      if (options && options.refresh) {
        lines.push(h('button', {
          key: 'refresh', type: 'button', className: 'dsh-rb-quota-refresh',
          disabled: options.busy === true, onClick: () => options.refresh(true),
        }, options.busy ? '刷新中…' : '立即刷新'))
      }
      return h(require('react').Fragment, null, rows, lines)
    }

    function RuntimeQuotaBadge(props) {
      const directory = props.directory
      const dirState = useSyncExternalStore(
        listener => directory.subscribe(listener),
        () => directory.getSnapshot(),
        () => directory.getSnapshot())
      const current = dirState && dirState.status === 'ready' ? dirState.current : null
      const provider = current && typeof current.provider === 'string' ? current.provider : ''
      const runtimeId = RUNTIME_ID_BY_PROVIDER[provider]
      const enabled = Boolean(runtimeId)
      const quota = useRuntimeQuota(props.remote, runtimeId, enabled)
      const [open, setOpen] = useState(false)
      const [pinned, setPinned] = useState(false)
      const [hover, setHover] = useState(false)
      const now = useNow(enabled && open)
      if (!enabled) return null
      const snapshot = quota.snapshot
      const status = snapshot ? snapshot.status : quota.phase === 'error' ? 'error' : 'unavailable'
      const main = primaryQuotaWindow(snapshot)
      const pct = status === 'ok' && main ? main.remainingPercent : null
      const color = quotaColor(pct, status)
      const label = status === 'ok' ? '5h ' + (pct === null || pct === undefined ? '—' : pct + '%')
        : status === 'unsupported' ? '额度暂不支持' : quota.phase === 'loading' ? '查询中…' : '5h —'
      const busy = quota.phase === 'refreshing'
      return h('div', {
        className: 'dsh-rb-quota-badge-wrap',
        'data-dsh-runtime-quota-badge': runtimeId,
        onMouseEnter: () => { setHover(true); setOpen(true) },
        onMouseLeave: () => { setHover(false); if (!pinned) setOpen(false) },
      },
        h('button', {
          type: 'button',
          className: 'dsh-rb-quota-badge',
          'data-pinned': pinned ? 'true' : undefined,
          title: RUNTIMES[runtimeId].name + ' 额度（悬停查看详情，点击固定展开）',
          'aria-label': RUNTIMES[runtimeId].name + ' 剩余额度',
          onClick: () => {
            if (pinned) { setPinned(false); setOpen(false) } else { setPinned(true); setOpen(true) }
          },
        }, h('span', { className: 'dsh-rb-quota-badge-ring' }, quotaRingSvg(pct, color)), h('span', null, label)),
        open && h('div', { className: 'dsh-rb-quota-popover', role: 'dialog', 'aria-label': RUNTIMES[runtimeId].name + ' 额度详情' },
          h('div', { className: 'dsh-rb-quota-popover-head' },
            h('span', { className: 'dsh-rb-quota-popover-title' }, RUNTIMES[runtimeId].name + ' 剩余额度'),
            h('span', { className: 'dsh-rb-quota-note' }, quota.phase === 'error' ? '查询失败' : snapshot && snapshot.stale ? '缓存' : '每 60 秒刷新')),
          quota.phase === 'error' ? h('div', { role: 'alert', className: 'dsh-rb-quota-error' }, '查询失败：' + quota.message) : null,
          quotaDetailBlock(snapshot, now, { refresh: quota.load, busy }),
          snapshot && snapshot.status === 'ok' ? null : null))
    }

    function RuntimeQuotaPanelSection(props) {
      const quota = useAllQuota(props.remote)
      const [expandedId, setExpandedId] = useState('')
      const now = useNow(true)
      const snapshots = (quota.snapshots || []).filter(snapshot => snapshot && snapshot.runtimeId && snapshot.status !== 'disabled')
      if (!snapshots.length) return null
      return h('div', { className: 'dsh-rb-quota-section', 'data-dsh-runtime-quota-section': '' },
        snapshots.map(snapshot => {
          const runtimeId = snapshot.runtimeId
          const name = (RUNTIMES[runtimeId] && RUNTIMES[runtimeId].name) || runtimeId
          const main = primaryQuotaWindow(snapshot)
          const pct = snapshot.status === 'ok' && main ? main.remainingPercent : null
          const color = quotaColor(pct, snapshot.status)
          const detail = snapshot.status === 'unsupported' ? 'CLI 暂未开放查询'
            : snapshot.status === 'error' ? '查询失败，点击重试'
              : snapshot.status === 'unavailable' ? '暂不可用'
                : snapshot.stale ? '显示最近一次读数'
                  : main && main.resetsAtMs ? quotaCountdown(now, main.resetsAtMs) + '后重置' : ''
          const trailing = snapshot.status === 'ok' && main
            ? (main.windowDurationMins === 300 ? '5h ' : '') + quotaPercentText(main.remainingPercent) : '—'
          const expanded = expandedId === runtimeId
          return h('div', { key: runtimeId, className: 'dsh-rb-quota-section-item' },
            h('div', { 'data-session-panel-row': '', className: 'dsh-rb-quota-row' },
              h('button', {
                type: 'button', 'data-row-part': 'body', className: 'dsh-rb-quota-row-body',
                'aria-expanded': expanded, 'aria-label': name + ' 剩余额度',
                onClick: () => { setExpandedId(expanded ? '' : runtimeId); void quota.load(true) },
              },
                h('span', { 'data-row-part': 'icon' }, runtimeBrandSvg(runtimeId, 16)),
                h('span', { 'data-row-part': 'lines' },
                  h('span', { 'data-row-part': 'content' }, name),
                  h('span', { 'data-row-part': 'detail' }, detail || ' '))),
              h('span', {
                'data-row-part': 'trailing', className: 'dsh-rb-quota-trailing',
                style: { color }, 'data-runtime-quota': runtimeId,
              }, trailing)),
            expanded ? h('div', { className: 'dsh-rb-quota-detail', 'data-runtime-quota-detail': runtimeId },
              snapshot.status === 'ok'
                ? quotaDetailBlock(snapshot, now, { refresh: quota.load, busy: quota.phase === 'refreshing' })
                : h('div', { className: 'dsh-rb-quota-note', role: quota.status === 'error' ? 'alert' : undefined },
                    snapshot.note || (snapshot.status === 'unsupported' ? 'WorkBuddy CLI 暂未开放账号剩余额度查询接口' : '暂无额度数据')),
              quota.phase === 'error' ? h('div', { role: 'alert', className: 'dsh-rb-quota-error' }, '刷新失败：' + quota.message) : null)
              : null)
        }))
    }

    function RuntimeQuotaSettingsCard(props) {
      const quota = useAllQuota(props.remote)
      const now = useNow(true)
      const lookups = { agy: null, codex: null, workbuddy: null }
      for (const snapshot of quota.snapshots || []) if (snapshot && snapshot.runtimeId in lookups) lookups[snapshot.runtimeId] = snapshot
      const busy = quota.phase === 'refreshing'
      return h('section', { className: 'dsh-rb-quota-card', 'data-dsh-runtime-quota-card': '' },
        h('div', { className: 'dsh-rb-quota-card-head' },
          h('h3', { className: 'dsh-rb-quota-card-title' }, 'CLI Runtime 剩余额度'),
          h('button', {
            type: 'button', className: 'dsh-rb-quota-card-refresh', disabled: busy,
            onClick: () => { void quota.load(true) },
          }, busy ? '刷新中…' : '刷新')),
        quota.phase === 'error' ? h('div', { role: 'alert', className: 'dsh-rb-quota-error' }, '额度查询失败：' + quota.message) : null,
        h('div', { className: 'dsh-rb-quota-card-rows' },
          ['agy', 'codex', 'workbuddy'].map(runtimeId => {
            const snapshot = lookups[runtimeId]
            const name = RUNTIMES[runtimeId].name
            let value = '—'
            let detail = '—'
            if (snapshot) {
              if (snapshot.status === 'ok') {
                const main = primaryQuotaWindow(snapshot)
                value = quotaPercentText(main ? main.remainingPercent : null)
                detail = main && main.resetsAtMs ? quotaCountdown(now, main.resetsAtMs) + '后重置' : '—'
              } else if (snapshot.status === 'unsupported') detail = '暂不支持查询'
              else if (snapshot.status === 'disabled') detail = '未启用'
              else if (snapshot.status === 'error') detail = '查询失败'
              else detail = '暂不可用'
            } else detail = quota.phase === 'loading' ? '查询中…' : '—'
            return h('div', { key: runtimeId, className: 'dsh-rb-quota-card-row', 'data-runtime-quota-card-row': runtimeId },
              h('span', { className: 'dsh-rb-quota-card-name' }, name),
              h('span', { className: 'dsh-rb-quota-card-meta' }, detail),
              h('span', { className: 'dsh-rb-quota-card-value' }, value))
          })))
    }

    const QUOTA_CSS = `
.dsh-rb-quota-badge-wrap {position:relative;display:inline-flex;align-items:center;}
.dsh-rb-quota-badge {display:inline-flex;align-items:center;gap:5px;height:24px;padding:4px 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:inherit;font:inherit;font-size:12px;line-height:1;font-variant-numeric:tabular-nums;cursor:pointer;}
.dsh-rb-quota-badge:hover,.dsh-rb-quota-badge[data-pinned="true"] {background:var(--dsw-alias-interactive-bg-hover);}
.dsh-rb-quota-badge-ring {display:inline-flex;flex:none;}
.dsh-rb-quota-popover {position:absolute;right:0;bottom:calc(100% + 8px);z-index:50;display:flex;flex-direction:column;gap:10px;width:264px;box-sizing:border-box;padding:12px 14px;border-radius:var(--dsw-radius-lg,16px);background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-1));border:0.5px solid var(--dsw-alias-border-l3);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-primary);font-size:12px;line-height:17px;}
.dsh-rb-quota-popover-head {display:flex;align-items:center;justify-content:space-between;gap:8px;}
.dsh-rb-quota-popover-title {font-size:13px;line-height:20px;font-weight:500;}
.dsh-rb-quota-window {display:flex;flex-direction:column;gap:4px;}
.dsh-rb-quota-window-head {display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;line-height:18px;}
.dsh-rb-quota-window-value {font-variant-numeric:tabular-nums;font-weight:500;}
.dsh-rb-quota-bar {height:6px;border-radius:999px;background:rgba(128,128,128,0.28);overflow:hidden;}
.dsh-rb-quota-bar-fill {height:100%;border-radius:999px;transition:width 0.3s ease;}
.dsh-rb-quota-note {font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary);}
.dsh-rb-quota-error {font-size:12px;line-height:17px;color:var(--dsw-alias-state-error-primary,#ff453a);}
.dsh-rb-quota-refresh {height:28px;box-sizing:border-box;padding:0 10px;border-radius:8px;border:0.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;}
.dsh-rb-quota-refresh:disabled {opacity:0.5;cursor:default;}
.dsh-rb-quota-section {display:flex;flex-direction:column;min-width:0;}
.dsh-rb-quota-section-item {min-width:0;}
.dsh-rb-quota-row-body {min-width:0;border:0;background:transparent;padding:0;color:inherit;font:inherit;text-align:start;cursor:pointer;}
.dsh-rb-quota-trailing {font-variant-numeric:tabular-nums;font-size:12px;line-height:18px;font-weight:500;}
.dsh-rb-quota-detail {display:flex;flex-direction:column;gap:6px;padding:4px 8px 8px 30px;}
.dsh-rb-quota-card {display:flex;flex-direction:column;gap:12px;padding:12px 14px;border:0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-xl,12px);background:var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);}
.dsh-rb-quota-card-head {display:flex;align-items:center;justify-content:space-between;gap:12px;}
.dsh-rb-quota-card-title {margin:0;font-size:14px;line-height:22px;font-weight:500;}
.dsh-rb-quota-card-refresh {height:28px;box-sizing:border-box;padding:0 10px;border-radius:8px;border:0.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;}
.dsh-rb-quota-card-refresh:disabled {opacity:0.5;cursor:default;}
.dsh-rb-quota-card-rows {display:flex;flex-direction:column;}
.dsh-rb-quota-card-row {display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 0;border-top:1px solid var(--dsw-alias-border-l2);font-size:13px;line-height:20px;}
.dsh-rb-quota-card-row:first-child {border-top:0;}
.dsh-rb-quota-card-name {flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.dsh-rb-quota-card-meta {font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);}
.dsh-rb-quota-card-value {min-width:44px;text-align:right;font-variant-numeric:tabular-nums;font-size:12px;line-height:18px;}
`
    function mountQuotaStyles(document) {
      if (!document || !document.head) return () => {}
      const previous = document.querySelector('style[data-plugin-css="dsh-runtime-bridge.quota"]')
      if (previous) previous.remove()
      const style = document.createElement('style')
      style.setAttribute('data-plugin', BUNDLE)
      style.setAttribute('data-plugin-css', 'dsh-runtime-bridge.quota')
      style.textContent = QUOTA_CSS
      document.head.appendChild(style)
      return () => { style.remove() }
    }

    return {
      name: BUNDLE,
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        const catalogStore = createModelCatalogStore()
        ctx.effect(() => mountModelGroupCollapse(window.document))
        ctx.effect(() => mountQuotaStyles(window.document))
        ctx.inject(['remote'], remoteCtx => {
          remoteCtx.effect(async () => {
            const dispose = await remoteCtx.remote.$mount(TYPERT_REMOTE)
            return () => { try { if (typeof dispose === 'function') dispose() } catch {} }
          }, 'dsh-runtime-bridge: runtimeBridge remote')
        })
        ctx.effect(() => ctx.locale.register(NS, dictionaries))
        ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register({ name: 'plugins.bundle.config', key: BUNDLE, locale: NS }, createConfigPage(ctx, t, catalogStore)),
        ))
        ctx.inject(['remote', 'remote.models'], remoteCtx => {
          remoteCtx.effect(() => catalogStore.attach(remoteCtx))
          remoteCtx.effect(() => {
            let pending = false
            let active = true
            const onModels = () => {
              if (pending) return
              pending = true
              void Promise.resolve().then(() => {
                pending = false
                if (active) return catalogStore.refresh()
              })
            }
            const off = ['llm/adapters-updated', 'llm/models-updated', 'settings/document-updated']
              .map(event => remoteCtx.remote.$on(event, onModels))
            return () => {
              active = false
              for (const dispose of off) dispose()
            }
          })
        })
        ctx.inject(['slots', 'remote', 'remote.runtimeBridge'], quotaCtx => {
          quotaCtx.effect(() => quotaCtx.slots.inject('conversation.session.panel.section', () =>
            quotaCtx.slots.register({
              name: 'conversation.session.panel.section',
              id: 'dsh-runtime-bridge.quota',
              order: 30,
              label: () => 'CLI 额度',
            }, props => h(RuntimeQuotaPanelSection, Object.assign({}, props, { remote: quotaCtx.remote.runtimeBridge }))),
          ), 'dsh-runtime-bridge: quota panel section')
          quotaCtx.effect(() => quotaCtx.slots.inject('settings.models.footer', () =>
            quotaCtx.slots.register({
              name: 'settings.models.footer',
              id: 'dsh-runtime-bridge.quota',
              order: 45,
            }, () => h(RuntimeQuotaSettingsCard, { remote: quotaCtx.remote.runtimeBridge })),
          ), 'dsh-runtime-bridge: quota settings card')
        })
        ctx.inject(['slots', 'modelDirectories', 'remote', 'remote.runtimeBridge'], quotaCtx => {
          quotaCtx.effect(() => quotaCtx.slots.inject('conversation.input.right', () =>
            quotaCtx.slots.register({
              name: 'conversation.input.right',
              id: 'dsh-runtime-bridge.quota',
              order: 105,
              label: () => 'CLI Runtime 额度',
              inject: sessionId => ({ sessionId, directory: quotaCtx.modelDirectories.directoryFor(sessionId).store }),
            }, props => h(RuntimeQuotaBadge, Object.assign({}, props, { remote: quotaCtx.remote.runtimeBridge }))),
          ), 'dsh-runtime-bridge: quota input badge')
        })
        ctx.inject(['sessions'], sessionsCtx => {
          const slot = 'sidebar.session.row.leading'
          sessionsCtx.effect(() => sessionsCtx.slots.inject(slot, () =>
            sessionsCtx.slots.register({ name: slot, id: 'dsh-runtime-bridge-mark', order: 5 },
              createRuntimeMark(sessionsCtx.sessions.list)),
          ))
        })
      },
    }
  },
})
