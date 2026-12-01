window.__ModuleLoader__.load({
  id: 'dsh-runtime-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    function RuntimeButton({ directory, locked }) {
      const state = React.useSyncExternalStore(fn => directory.store.subscribe(fn), () => directory.store.getSnapshot())
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const active = state.current?.provider === 'agy-runtime' && state.routable === true
      async function activate() {
        setBusy(true)
        setError('')
        try {
          const snapshot = await directory.load()
          const first = snapshot.groups.find(group => group.id === 'agy-runtime')?.models[0]
          if (!first) throw new Error('未发现 AGY 模型，请检查 agy models 及登录状态。')
          const result = await directory.select({ provider: 'agy-runtime', model: first.id })
          if (!result.ok) throw new Error(result.error.message)
        } catch (err) {
          setError(err.message)
        } finally {
          setBusy(false)
        }
      }
      return h(React.Fragment, null,
        h('button', { type: 'button', disabled: locked || active || busy || state.status === 'selecting',
          'aria-pressed': active, onClick: activate,
          title: active ? '可在模型列表切换 AGY 模型或切回原模型' : '当前会话使用 Antigravity CLI 执行任务' },
        active ? 'AGY Runtime 已应用' : '应用 AGY Runtime'),
        error && h('span', { role: 'alert' }, error))
    }
    return {
      name: 'dsh-runtime-bridge', inject: ['slots', 'sessions', 'modelDirectories'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left', id: 'agy-runtime', order: 25,
          inject: sessionId => ({
            directory: ctx.sessions.subagentAddress(sessionId) === undefined
              ? ctx.modelDirectories.directoryFor(sessionId) : null,
          }),
        }, props => props.directory && h(RuntimeButton, { key: props.sessionId, directory: props.directory, locked: props.locked })))
      },
    }
  },
})
