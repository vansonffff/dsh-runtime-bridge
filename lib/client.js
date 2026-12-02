/**
 * Browser half of `dsh-runtime-bridge`.
 *
 * Contributes `plugins.bundle.config` (key: `dsh-runtime-bridge`) inside the DSH
 * Plugins page backed by `ctx.configForms.get('dsh-runtime-bridge')`.
 * Does NOT inject any button into the conversation composer; AGY models appear
 * directly inside DSH's native model selector under "AGY CLI Runtime".
 */

window.__ModuleLoader__.load({
  id: 'dsh-runtime-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useSyncExternalStore } = React

    const NS = 'agyRuntimeBridge'
    const ENTRY_ID = 'dsh-runtime-bridge'
    const BUNDLE_KEY = 'dsh-runtime-bridge'
    const DEFAULT_PROXY_URL = 'http://127.0.0.1:7897'
    const DEFAULT_MODE = 'auto'
    const VALID_MODES = ['auto', 'accept-edits', 'default']

    const DICTIONARIES = {
      zh: {
        configTitle: 'AGY CLI Runtime 配置',
        configSummary: '配置网络代理、agy CLI 路径、本机工具链继承与上下文引导策略。',
        proxyUrlLabel: '网络代理地址（HTTP/HTTPS Proxy）',
        proxyUrlHint: 'macOS 桌面端启动时不继承终端代理，建议填写本地代理（如 http://127.0.0.1:7897）以发现 AGY 模型与连接后端；留空则直连。',
        commandLabel: 'agy 可执行文件路径（可选）',
        commandHint: '留空时自动依次查找 ~/.local/bin/agy 与 PATH；也可填写绝对路径固定二进制位置。',
        modeLabel: '执行与审批模式',
        modeHint: 'auto 会自动放行只读、工作区编辑与安全命令，仅高风险/不可逆操作弹窗；default 每次均询问。',
        modeAuto: 'auto — 自动审批只读与安全操作（推荐）',
        modeAcceptEdits: 'accept-edits — 自动允许工作区编辑，其余询问',
        modeDefault: 'default — 严格逐次询问审批',
        includeDefaultLabel: '启用本机 AGY CLI 默认技能、规则与 MCP（推荐）',
        includeDefaultHint: '开启后直接使用本机 Antigravity 的全局 Skills、Rules、Plugins 与同源 Magpie MCP；关闭时仅提供纯净对话能力。',
        sandboxLabel: '启用终端沙箱模式（--sandbox）',
        sandboxHint: '开启后限制 agy 执行终端命令时受沙箱边界约束，并与 DSH 逐次审批联动。',
        guidanceLabel: '新建或恢复会话首轮引导查阅 AGENTS.md 与记忆',
        guidanceHint: '仅在 session/new 与 session/resume 的首轮提示先查阅当前工作区 AGENTS.md 及任务相关记忆，同进程连续追问不重复注入。',
        sharedSkillsLabel: '额外共享的 DSH 文件型技能（可选）',
        sharedSkillsHint: '填写真正需要从 DSH 侧补充给 AGY 读取的技能名称（逗号分隔），会自动通过 --add-dir 开放其目录读取权限。',
        save: '保存配置',
        saving: '保存中…',
        reset: '恢复默认',
        savedOk: '配置已保存，模型列表与后续任务立即生效。',
        saveFailed: '保存失败，请检查配置值或稍后重试。',
        readOnly: '当前部署的配置为只读，无法在此修改。',
        unavailable: '插件宿主尚未加载配置命名空间（dsh-runtime-bridge），请先启用插件并重启 DSH。',
        usageTitle: '使用说明',
        usage1: '1. 直接点击输入框的模型选择框，在「AGY CLI Runtime」分组中任选 AGY 模型即可开始，选回其他供应商即恢复。',
        usage2: '2. 展开每轮回复顶部的折叠思考区，可清晰看到本次属于新建会话（session/new）、恢复老会话（session/resume）还是延续会话，以及思考与工具进度。',
        usage3: '3. 在对话框输入 /agy-status 可查看当前绑定详情；输入 /agy-new 可强制下次发消息重新开启原生会话。',
      },
      en: {
        configTitle: 'AGY CLI Runtime Configuration',
        configSummary: 'Configure HTTP proxy, agy CLI path, native toolchain inheritance, and context guidance.',
        proxyUrlLabel: 'HTTP/HTTPS Proxy URL',
        proxyUrlHint: 'Desktop GUI apps do not inherit shell proxy variables. Set a local proxy (e.g. http://127.0.0.1:7897) for `agy models` and backend calls; leave empty for direct connection.',
        commandLabel: 'agy executable path (optional)',
        commandHint: 'Leave empty to auto-discover ~/.local/bin/agy or PATH.',
        modeLabel: 'Execution & approval mode',
        modeHint: 'auto approves reads, workspace edits, and safe sandbox commands while asking before irreversible actions.',
        modeAuto: 'auto — Auto-approve safe actions (Recommended)',
        modeAcceptEdits: 'accept-edits — Auto-approve workspace edits only',
        modeDefault: 'default — Ask before every tool/file action',
        includeDefaultLabel: 'Enable AGY CLI default skills, rules, and MCP (Recommended)',
        includeDefaultHint: 'Inherits local Antigravity Skills, Rules, Plugins, and shared Magpie MCP.',
        sandboxLabel: 'Enable sandbox (--sandbox)',
        sandboxHint: 'Restricts agy terminal execution to the sandbox alongside per-call DSH approvals.',
        guidanceLabel: 'Guide AGENTS.md and memory lookup on new/resumed session start',
        guidanceHint: 'Only nudges on the first turn of session/new or session/resume; hot-reused follow-up turns are not padded.',
        sharedSkillsLabel: 'Extra shared DSH file-based skills (optional)',
        sharedSkillsHint: 'Comma-separated DSH skill names to expose to AGY via --add-dir.',
        save: 'Save',
        saving: 'Saving…',
        reset: 'Reset defaults',
        savedOk: 'Saved. Model list and subsequent turns update immediately.',
        saveFailed: 'Failed to save configuration.',
        readOnly: 'Configuration is read-only in this deployment.',
        unavailable: 'Host config namespace (dsh-runtime-bridge) is not mounted yet. Enable the plugin and restart DSH.',
        usageTitle: 'How to use',
        usage1: '1. Select any model under "AGY CLI Runtime" in DSH native model selector; switch back to any other provider to exit.',
        usage2: '2. Expand the reasoning block at the top of each reply to inspect session/new vs session/resume state and live tool progress.',
        usage3: '3. Run /agy-status to inspect binding state or /agy-new to start a fresh native AGY session.',
      },
    }

    function createConfigPage(ctx, t) {
      const form = ctx.configForms.get(ENTRY_ID)

      return function AgyRuntimeConfig(props) {
        const snap = useSyncExternalStore(
          listener => form.subscribe(listener),
          () => form.getSnapshot(),
        )

        if (props.view === 'summary') {
          return t('configSummary')
        }

        const current = snap.value || {}
        const [proxyUrl, setProxyUrl] = useState(current.proxyUrl ?? DEFAULT_PROXY_URL)
        const [command, setCommand] = useState(current.command ?? '')
        const [mode, setMode] = useState(VALID_MODES.includes(current.mode) ? current.mode : DEFAULT_MODE)
        const [includeDefault, setIncludeDefault] = useState(current.includeDefaultCustomizations !== false)
        const [sandbox, setSandbox] = useState(current.sandbox !== false)
        const [guidance, setGuidance] = useState(current.injectProjectGuidance !== false)
        const [sharedSkills, setSharedSkills] = useState(
          Array.isArray(current.sharedSkills) ? current.sharedSkills.join(', ') : (current.sharedSkills ?? ''),
        )
        const [saving, setSaving] = useState(false)
        const [notice, setNotice] = useState(null)

        useEffect(() => {
          if (snap.status !== 'ready' || !snap.value) return
          setProxyUrl(snap.value.proxyUrl ?? DEFAULT_PROXY_URL)
          setCommand(snap.value.command ?? '')
          setMode(VALID_MODES.includes(snap.value.mode) ? snap.value.mode : DEFAULT_MODE)
          setIncludeDefault(snap.value.includeDefaultCustomizations !== false)
          setSandbox(snap.value.sandbox !== false)
          setGuidance(snap.value.injectProjectGuidance !== false)
          setSharedSkills(
            Array.isArray(snap.value.sharedSkills)
              ? snap.value.sharedSkills.join(', ')
              : (snap.value.sharedSkills ?? ''),
          )
        }, [snap.status, snap.revision])

        const disabled = snap.status !== 'ready' || !snap.writable || saving

        const onSave = async () => {
          if (disabled) return
          setSaving(true)
          setNotice(null)
          try {
            const results = await Promise.all([
              form.set('proxyUrl', proxyUrl.trim()),
              form.set('command', command.trim()),
              form.set('mode', VALID_MODES.includes(mode) ? mode : DEFAULT_MODE),
              form.set('includeDefaultCustomizations', Boolean(includeDefault)),
              form.set('sandbox', Boolean(sandbox)),
              form.set('injectProjectGuidance', Boolean(guidance)),
              form.set('sharedSkills', sharedSkills.trim()),
            ])
            setNotice(results.every(Boolean) ? { kind: 'ok', text: t('savedOk') } : { kind: 'err', text: t('saveFailed') })
          } catch {
            setNotice({ kind: 'err', text: t('saveFailed') })
          } finally {
            setSaving(false)
          }
        }

        const onReset = async () => {
          if (disabled) return
          setSaving(true)
          setNotice(null)
          try {
            await Promise.all([
              form.unset('proxyUrl'),
              form.unset('command'),
              form.unset('mode'),
              form.unset('includeDefaultCustomizations'),
              form.unset('sandbox'),
              form.unset('injectProjectGuidance'),
              form.unset('sharedSkills'),
            ])
            setNotice({ kind: 'ok', text: t('savedOk') })
          } catch {
            setNotice({ kind: 'err', text: t('saveFailed') })
          } finally {
            setSaving(false)
          }
        }

        const cardStyle = {
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
          padding: 16,
          borderRadius: 12,
          border: '1px solid var(--dsw-alias-border-l2)',
          background: 'var(--dsw-alias-bg-layer-1)',
          color: 'var(--dsw-alias-label-primary)',
          fontSize: 13,
        }
        const fieldStyle = { display: 'flex', flexDirection: 'column', gap: 6 }
        const labelStyle = { fontWeight: 500, fontSize: 13 }
        const hintStyle = { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.5 }
        const inputStyle = {
          font: 'inherit',
          fontSize: 13,
          padding: '7px 10px',
          borderRadius: 8,
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-bg-base)',
          color: 'var(--dsw-alias-label-primary)',
          width: '100%',
          boxSizing: 'border-box',
        }
        const btnStyle = primary => ({
          font: 'inherit',
          fontSize: 13,
          fontWeight: 500,
          padding: '6px 14px',
          borderRadius: 8,
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.55 : 1,
          border: primary ? '1px solid transparent' : '1px solid var(--dsw-alias-border-l1)',
          background: primary ? 'var(--dsw-alias-brand-primary)' : 'transparent',
          color: primary ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-primary)',
        })

        const renderCheckbox = (id, checked, onChange, label, hint) =>
          h(
            'div',
            { style: fieldStyle },
            h(
              'label',
              {
                htmlFor: id,
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  cursor: disabled ? 'default' : 'pointer',
                  fontWeight: 500,
                },
              },
              h('input', {
                id,
                type: 'checkbox',
                checked,
                disabled,
                onChange: e => onChange(e.target.checked),
              }),
              h('span', null, label),
            ),
            h('div', { style: hintStyle }, hint),
          )

        return h(
          'div',
          { style: cardStyle },
          h('div', { style: { fontWeight: 600, fontSize: 14 } }, t('configTitle')),
          snap.status === 'unavailable'
            ? h('div', { style: { ...hintStyle, color: 'var(--dsw-alias-state-error-primary)' } }, t('unavailable'))
            : null,
          snap.status === 'ready' && !snap.writable
            ? h('div', { style: hintStyle }, t('readOnly'))
            : null,
          h(
            'div',
            { style: fieldStyle },
            h('label', { style: labelStyle, htmlFor: 'agy-rt-proxy' }, t('proxyUrlLabel')),
            h('input', {
              id: 'agy-rt-proxy',
              type: 'text',
              style: inputStyle,
              value: proxyUrl,
              placeholder: DEFAULT_PROXY_URL,
              disabled,
              onChange: e => setProxyUrl(e.target.value),
            }),
            h('div', { style: hintStyle }, t('proxyUrlHint')),
          ),
          h(
            'div',
            { style: fieldStyle },
            h('label', { style: labelStyle, htmlFor: 'agy-rt-command' }, t('commandLabel')),
            h('input', {
              id: 'agy-rt-command',
              type: 'text',
              style: inputStyle,
              value: command,
              placeholder: '~/.local/bin/agy',
              disabled,
              onChange: e => setCommand(e.target.value),
            }),
            h('div', { style: hintStyle }, t('commandHint')),
          ),
          h(
            'div',
            { style: fieldStyle },
            h('label', { style: labelStyle, htmlFor: 'agy-rt-mode' }, t('modeLabel')),
            h(
              'select',
              {
                id: 'agy-rt-mode',
                style: inputStyle,
                value: mode,
                disabled,
                onChange: e => setMode(e.target.value),
              },
              h('option', { value: 'auto' }, t('modeAuto')),
              h('option', { value: 'accept-edits' }, t('modeAcceptEdits')),
              h('option', { value: 'default' }, t('modeDefault')),
            ),
            h('div', { style: hintStyle }, t('modeHint')),
          ),
          renderCheckbox('agy-rt-default-custom', includeDefault, setIncludeDefault, t('includeDefaultLabel'), t('includeDefaultHint')),
          renderCheckbox('agy-rt-sandbox', sandbox, setSandbox, t('sandboxLabel'), t('sandboxHint')),
          renderCheckbox('agy-rt-guidance', guidance, setGuidance, t('guidanceLabel'), t('guidanceHint')),
          h(
            'div',
            { style: fieldStyle },
            h('label', { style: labelStyle, htmlFor: 'agy-rt-skills' }, t('sharedSkillsLabel')),
            h('input', {
              id: 'agy-rt-skills',
              type: 'text',
              style: inputStyle,
              value: sharedSkills,
              placeholder: 'skill-a, skill-b',
              disabled,
              onChange: e => setSharedSkills(e.target.value),
            }),
            h('div', { style: hintStyle }, t('sharedSkillsHint')),
          ),
          notice
            ? h(
                'div',
                {
                  role: 'status',
                  style: {
                    fontSize: 12,
                    color: notice.kind === 'ok'
                      ? 'var(--dsw-alias-state-success-primary)'
                      : 'var(--dsw-alias-state-error-primary)',
                  },
                },
                notice.text,
              )
            : null,
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 10 } },
            h('button', { type: 'button', style: btnStyle(true), disabled, onClick: onSave }, saving ? t('saving') : t('save')),
            h('button', { type: 'button', style: btnStyle(false), disabled, onClick: onReset }, t('reset')),
          ),
          h(
            'div',
            {
              style: {
                marginTop: 4,
                paddingTop: 12,
                borderTop: '0.5px solid var(--dsw-alias-border-l2)',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                fontSize: 12,
                color: 'var(--dsw-alias-label-secondary)',
                lineHeight: 1.6,
              },
            },
            h('div', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t('usageTitle')),
            h('div', null, t('usage1')),
            h('div', null, t('usage2')),
            h('div', null, t('usage3')),
          ),
        )
      }
    }

    return {
      name: 'dsh-runtime-bridge',
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES))

        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register(
            {
              name: 'plugins.bundle.config',
              key: BUNDLE_KEY,
              locale: NS,
            },
            createConfigPage(ctx, t),
          ),
        )
      },
    }
  },
})
