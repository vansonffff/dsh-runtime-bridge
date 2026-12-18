import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { JSDOM } from 'jsdom'

/**
 * 最小 React 函数组件渲染器：给额度徽章 / 面板分栏 / 设置页卡片做行为回归。
 * 只支持这些组件实际用到的 hooks（useState / useEffect / useRef / useCallback /
 * useSyncExternalStore / Fragment / createElement），不引入 react-dom 依赖。
 */
function createHarness() {
  const Fragment = Symbol.for('rb.fragment')
  let current = null
  const equalDeps = (left, right) => Array.isArray(left) && Array.isArray(right)
    && left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
  const react = {
    Fragment,
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false),
      }
    },
    useState(initial) {
      const slot = take('state')
      if (!('value' in slot)) slot.value = typeof initial === 'function' ? initial() : initial
      return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
    },
    useRef(initial) {
      const slot = take('ref')
      if (!('current' in slot)) slot.current = initial
      return slot
    },
    useCallback(fn, deps) {
      const slot = take('callback')
      if (!slot.init || !equalDeps(slot.deps, deps)) {
        slot.init = true
        slot.value = fn
        slot.deps = deps
      }
      return slot.value
    },
    useEffect(fn, deps) {
      const slot = take('effect')
      if (!slot.init || !equalDeps(slot.deps, deps)) {
        slot.init = true
        slot.deps = deps
        current.pending.push(slot)
        slot.fn = fn
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const slot = take('store')
      if (!slot.subscribed) {
        slot.subscribed = true
        slot.unsubscribe = subscribe(() => {})
      }
      return getSnapshot()
    },
  }
  function take(kind) {
    const index = current.index++
    const slot = current.slots[index]
    if (slot === undefined) {
      const created = { kind }
      current.slots[index] = created
      return created
    }
    assert.equal(slot.kind, kind, 'hook 顺序必须稳定')
    return slot
  }
  function createInstance() {
    const instance = {
      slots: [],
      lastProps: undefined,
      render(component, props) {
        const context = { index: 0, slots: instance.slots, pending: [] }
        current = context
        let tree
        try { tree = component(props) } finally { current = null }
        for (const slot of context.pending) {
          if (typeof slot.cleanup === 'function') slot.cleanup()
          const cleanup = slot.fn()
          slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
        }
        instance.lastProps = props
        return tree
      },
      rerender(component) { return instance.render(component, instance.lastProps) },
      dispose() {
        let context
        try {
          context = { index: 0, slots: instance.slots, pending: [] }
          current = context
          for (const slot of instance.slots) {
            if (typeof slot?.cleanup === 'function') { slot.cleanup(); slot.cleanup = undefined }
          }
        } finally { current = null }
      },
    }
    return instance
  }
  return { react, createInstance }
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}
function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (!Array.isArray(node) && predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}

const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>')
globalThis.window = dom.window
globalThis.document = dom.window.document
test.after(() => { dom.window.close() })

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
let moduleRecord
window.__ModuleLoader__ = { load(record) { moduleRecord = record } }
new Function('window', source)(window)
assert.equal(moduleRecord.id, 'dsh-runtime-bridge')

function store(initial) {
  let snapshot = initial
  const listeners = new Set()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    publish(next) { snapshot = next; for (const listener of listeners) listener() },
  }
}

function quotaSnapshot(runtimeId, remaining = 78, status = 'ok') {
  return {
    runtimeId, status, stale: false, windows: status === 'ok' ? [{
      id: 'primary', label: '5 小时窗口', remainingPercent: remaining, usedPercent: 100 - remaining,
      resetsAtMs: Date.now() + 3_600_000, windowDurationMins: 300,
    }] : [],
    ...(status === 'unsupported' ? { note: 'WorkBuddy CLI 暂未开放账号剩余额度查询接口' } : {}),
  }
}

function createBoot() {
  const { react, createInstance } = createHarness()
  const plugin = moduleRecord.factory(name => {
    assert.equal(name, 'react')
    return react
  })
  assert.deepEqual([...plugin.inject], ['slots', 'locale', 'configForms'])

  const registrations = new Map()
  const injectedSlots = []
  const slots = {
    inject(name, install) {
      injectedSlots.push(name)
      const dispose = install()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    register(options, component) {
      registrations.set(options.name, { options, component })
      return () => { registrations.delete(options.name) }
    },
  }
  const injections = new Map()
  const effects = []
  const ctx = {
    slots,
    locale: { bind: () => key => key, register: () => () => {} },
    configForms: { get: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ status: 'unavailable' }), mutate: async () => false }) },
    effect(start) {
      const result = start()
      if (typeof result === 'function') effects.push(result)
      return result
    },
    inject(names, callback) { injections.set(names.join(','), { names: [...names], callback }) },
  }
  plugin.apply(ctx)

  const mounted = []
  const unmounted = []
  const remoteCalls = []
  let responder = async () => ({ ok: true, value: [] })
  const runtimeBridgeService = {
    async quota(runtimeId, forceRefresh) {
      remoteCalls.push({ runtimeId, forceRefresh })
      return responder(runtimeId, forceRefresh)
    },
  }
  const remote = {
    async $mount(descriptor) {
      mounted.push(descriptor)
      return () => { unmounted.push(descriptor) }
    },
    runtimeBridge: runtimeBridgeService,
  }
  const directories = new Map()
  const modelDirectories = {
    directoryFor(sessionId) {
      if (!directories.has(sessionId)) directories.set(sessionId, { store: store({ status: 'pending' }) })
      return { store: directories.get(sessionId).store }
    },
  }
  return {
    plugin, react, createInstance, registrations, slots, injectedSlots, injections, effects, mounted, unmounted,
    remote, modelDirectories, remoteCalls, directories,
    setResponder(next) { responder = next },
    runScoped(names, overrides = {}) {
      const record = injections.get(names)
      assert.ok(record, 'missing injection ' + names)
      const scoped = {
        effect(start) {
          const result = start()
          if (typeof result === 'function') effects.push(result)
          else if (result && typeof result.then === 'function') {
            void result.then(dispose => {
              if (typeof dispose === 'function') effects.push(dispose)
            })
          }
          return result
        },
        slots,
        remote,
        modelDirectories,
        ...overrides,
      }
      record.callback(scoped)
    },
    async dispose() {
      for (const dispose of effects.splice(0).reverse()) {
        try { dispose() } catch {}
      }
      await Promise.resolve()
    },
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

test('Typert Remote 通过 inject 声明挂载；额度样式带归属并在卸载时移除', async () => {
  const boot = createBoot()
  const names = [...boot.injections.keys()]
  assert.ok(names.includes('remote'), 'remote.$mount 需要单独的 remote 注入')
  const panelDeps = 'slots,remote,remote.runtimeBridge'
  const badgeDeps = 'slots,modelDirectories,remote,remote.runtimeBridge'
  assert.ok(names.includes(panelDeps), '调用 remote.runtimeBridge 必须显式声明')
  assert.ok(names.includes(badgeDeps))
  for (const record of boot.injections.values()) {
    if (record.names.includes('remote.runtimeBridge')) assert.ok(record.names.includes('remote'))
  }

  // 只声明 remote 的注入先挂载 descriptor；runtimeBridge 命名空间尚未声明前，分栏不会注册。
  boot.runScoped('remote')
  await tick()
  assert.equal(boot.mounted.length, 1)
  const descriptor = boot.mounted[0]
  assert.equal(descriptor.package, 'dsh-runtime-bridge')
  assert.deepEqual(descriptor.descriptors.map(item => item.namespace).filter((value, index, items) => items.indexOf(value) === index), ['runtimeBridge'])
  assert.deepEqual(descriptor.descriptors.map(item => item.method), ['quota', 'sessionState'])
  assert.ok(descriptor.descriptors.every(item => item.service === 'runtimeBridge'))
  assert.equal(boot.registrations.has('conversation.session.panel.section'), false)

  boot.runScoped(panelDeps)
  boot.runScoped(badgeDeps)
  assert.equal(boot.registrations.has('conversation.session.panel.section'), false, '不再在右上角会话面板单独注册 CLI 额度分栏')
  assert.ok(boot.registrations.has('settings.models.footer'))
  assert.ok(boot.registrations.has('conversation.input.right'))
  assert.equal(boot.injectedSlots.includes('conversation.session.panel.section'), false)
  assert.equal(boot.injectedSlots.includes('conversation.session.panel.section.actions'), false)

  const style = document.head.querySelector('style[data-plugin-css="dsh-runtime-bridge.quota"]')
  assert.ok(style, '额度样式已注入')
  assert.equal(style.getAttribute('data-plugin'), 'dsh-runtime-bridge')
  assert.match(style.textContent, /dsh-rb-quota-badge/)
  assert.match(style.textContent, /dsh-rb-quota-popover/)
  assert.match(style.textContent, /\.dsh-rb-quota-popover\s*\{[^}]*background:var\(--dsw-alias-bg-layer-1,#ffffff\)/)
  assert.doesNotMatch(style.textContent, /--dsw-menu-surface-fill/, '浮层不得使用半透明 --dsw-menu-surface-fill')
  assert.match(style.textContent, /\.dsh-rb-quota-popover\s*\{[^}]*width:304px[^}]*z-index:1000|\.dsh-rb-quota-popover\s*\{[^}]*z-index:1000[^}]*width:304px/)
  assert.match(style.textContent, /\.dsh-rb-quota-window-label\s*\{[^}]*text-overflow:ellipsis/)

  await boot.dispose()
  assert.equal(document.head.querySelector('style[data-plugin-css="dsh-runtime-bridge.quota"]'), null, '卸载时移除归属样式')
  assert.equal(boot.unmounted.length, 1, '$mount 返回的 disposer 被调用')
})

test('不再单独占领会话面板分栏；设置 → 模型卡片同步展示 5h 与周额度', async () => {
  const boot = createBoot()
  boot.runScoped('remote')
  await tick()
  boot.runScoped('slots,remote,remote.runtimeBridge')
  assert.equal(boot.registrations.has('conversation.session.panel.section'), false)

  const registration = boot.registrations.get('settings.models.footer')
  boot.setResponder(async () => ({ ok: true, value: [
    {
      runtimeId: 'agy', status: 'ok', stale: false,
      windows: [
        { id: 'g-5h', label: 'Gemini Models · 5 小时窗口', remainingPercent: 100, usedPercent: 0, resetsAtMs: Date.now() + 3_600_000, windowDurationMins: 300 },
        { id: 'g-week', label: 'Gemini Models · 每周额度', remainingPercent: 45, usedPercent: 55, resetsAtMs: Date.now() + 86_400_000, windowDurationMins: 10080 },
      ],
    },
    quotaSnapshot('codex', 90),
    quotaSnapshot('workbuddy', 0, 'unsupported'),
  ] }))
  const instance = boot.createInstance()
  const element = registration.component({})
  let tree = instance.render(element.type, element.props)
  await tick()
  tree = instance.rerender(element.type)
  const agyValue = findAll(tree, node => node.props && node.props['data-runtime-quota-card-row'] === 'agy')
  assert.match(textOf(agyValue), /5h 100% \/ 周 45%/)
  instance.dispose()
})

test('输入框圆环徽章：按当前模型 provider 显隐；非 CLI 模型零请求，切换后自动停轮询', async () => {
  const boot = createBoot()
  boot.runScoped('remote')
  await tick()
  boot.runScoped('slots,modelDirectories,remote,remote.runtimeBridge')
  const registration = boot.registrations.get('conversation.input.right')
  assert.equal(registration.options.order, 105)
  assert.equal(registration.options.id, 'dsh-runtime-bridge.quota')
  const directory = boot.modelDirectories.directoryFor('s1').store
  directory.publish({ status: 'ready', current: { provider: 'deepseek', model: 'deepseek-chat' } })
  boot.setResponder(async (runtimeId) => ({ ok: true, value: quotaSnapshot(runtimeId, 64) }))

  const instance = boot.createInstance()
  const injected = registration.options.inject('s1')
  assert.equal(injected.sessionId, 's1')
  assert.equal(injected.directory, directory)
  const element = registration.component({ ...injected })
  const component = element.type
  const render = () => instance.render(component, element.props)
  let tree = render()
  assert.equal(tree, null, '原生模型下不渲染徽章')
  assert.equal(boot.remoteCalls.length, 0, '非 CLI 模型零请求')

  directory.publish({ status: 'ready', current: { provider: 'codex-runtime', model: 'gpt-6.2' } })
  tree = render()
  await tick()
  tree = instance.rerender(component)
  assert.ok(textOf(tree).includes('5h 64%'), '显示 5 小时窗口剩余条数')
  const rings = findAll(tree, node => node.type === 'svg')
  assert.ok(rings.length >= 1)
  const circles = findAll(rings[0], node => node.type === 'circle')
  assert.equal(circles.length, 2)
  assert.equal(circles[1].props.r, 5.5)
  assert.equal(circles[1].props.strokeWidth, 2)
  assert.equal(boot.remoteCalls.at(-1).runtimeId, 'codex')

  const badgeButton = findAll(tree, node => node.type === 'button' && String(node.props.className).includes('dsh-rb-quota-badge'))[0]
  badgeButton.props.onClick()
  await tick()
  tree = instance.rerender(component)
  assert.equal(findAll(tree, node => node.props?.className === 'dsh-rb-quota-popover').length, 1)
  assert.match(textOf(tree), /立即刷新/)

  // 按 Escape 关闭固定展开的浮层。
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }))
  tree = instance.rerender(component)
  assert.equal(findAll(tree, node => node.props?.className === 'dsh-rb-quota-popover').length, 0, '按 Escape 关闭固定浮层')

  // 重新点击固定展开，触发外部 pointerdown 也应关闭浮层。
  const badgeButtonAgain = findAll(tree, node => node.type === 'button' && String(node.props.className).includes('dsh-rb-quota-badge'))[0]
  badgeButtonAgain.props.onClick()
  tree = instance.rerender(component)
  assert.equal(findAll(tree, node => node.props?.className === 'dsh-rb-quota-popover').length, 1)
  document.dispatchEvent(new window.Event('pointerdown'))
  tree = instance.rerender(component)
  assert.equal(findAll(tree, node => node.props?.className === 'dsh-rb-quota-popover').length, 0, '点击外部关闭固定浮层')

  // 切回原生模型 → 不再显示，也不再发起任何额度请求。
  directory.publish({ status: 'ready', current: { provider: 'kimi-coding', model: 'kimi-k2' } })
  const callsBefore = boot.remoteCalls.length
  tree = render()
  assert.equal(tree, null)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(boot.remoteCalls.length, callsBefore, '切走模型后停止轮询')
  instance.dispose()
})

test('设置 → 模型底部合并卡：标题、三路固定行、空值 —、无 Card in Card 与刷新', async () => {
  const boot = createBoot()
  boot.runScoped('remote')
  await tick()
  boot.runScoped('slots,remote,remote.runtimeBridge')
  const registration = boot.registrations.get('settings.models.footer')
  assert.equal(registration.options.order, 45)
  assert.equal(registration.options.id, 'dsh-runtime-bridge.quota')
  assert.equal(registration.options.label, undefined)
  boot.setResponder(async (runtimeId) => ({ ok: true, value: [
    quotaSnapshot('agy', 78), quotaSnapshot('codex', 0, 'disabled'), quotaSnapshot('workbuddy', 0, 'unsupported'),
  ] }))
  const instance = boot.createInstance()
  const element = registration.component({})
  assert.equal(element.type.name, 'RuntimeQuotaSettingsCard')
  let tree = instance.render(element.type, element.props)
  await tick()
  tree = instance.rerender(element.type)
  const text = textOf(tree)
  assert.match(text, /CLI Runtime 剩余额度/)
  assert.match(text, /AGY CLI/)
  assert.match(text, /Codex CLI/)
  assert.match(text, /WorkBuddy CLI/)
  assert.match(text, /未启用/)
  assert.match(text, /暂不支持查询/)
  const rows = findAll(tree, node => node.props && node.props['data-runtime-quota-card-row'])
  assert.equal(rows.length, 3)
  assert.equal(findAll(tree, node => typeof node.type === 'function').length, 0, '设置卡片不嵌套其他 Card 组件')
  const register = findAll(tree, node => node.type === 'button')[0]
  register.props.onClick()
  await tick()
  instance.rerender(element.type)
  assert.ok(boot.remoteCalls.some(call => call.forceRefresh === true))
  instance.dispose()
})
