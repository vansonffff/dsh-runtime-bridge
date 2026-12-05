import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import pkg from 'dsh-runtime-bridge/package.json' with { type: 'json' }
import { foldRuntime, RUNTIME_PROJECTION_KEY } from 'dsh-runtime-bridge'

const assistant = (...content) => ({ type: 'assistant/message', data: { message: { content } } })
const reasoning = text => ({ type: 'reasoning', text })
const text = text => ({ type: 'text', text })

test('原生投影可从 dev.4 历史事件重放并跟随最新助手回复', () => {
  assert.equal(RUNTIME_PROJECTION_KEY, 'dshRuntimeBridge')
  let state = null
  for (const [event, expected] of [
    [assistant(reasoning('[AGY CLI · 恢复老会话 session/resume · #123 · 第 2 轮]'), text('AGY 回复')), 'agy'],
    [{ type: 'command/done', data: { message: { content: [text('[Codex CLI · 命令结果')] } } }, 'agy'],
    [assistant({ type: 'tool-call' }, text('[Codex CLI · 新建会话]')), 'codex'],
    [assistant(reasoning('[WorkBuddy CLI · 新建会话]')), 'workbuddy'],
    [assistant(reasoning('原生思考'), text('[WorkBuddy CLI · 引用]')), null],
    [assistant(text('[AGY CLI · 延续会话]')), 'agy'],
    [assistant(), null],
  ]) {
    state = foldRuntime(state, event)
    assert.equal(state, expected)
  }
})

function store(initial) {
  let snapshot = initial
  const listeners = new Set()
  return {
    listeners,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    publish(next) {
      snapshot = next
      for (const listener of listeners) listener()
    },
  }
}

// 模拟 React 的逐次渲染、Hook 顺序和订阅清理。
function hooks() {
  let current
  const take = (kind, init) => {
    const index = current.index++
    const slot = current.slots[index] ?? (current.slots[index] = { kind, ...init() })
    assert.equal(slot.kind, kind)
    return slot
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children: children.flat(Infinity) }),
    useState(initial) {
      const slot = take('state', () => ({ value: typeof initial === 'function' ? initial() : initial }))
      return [slot.value, update => {
        slot.value = typeof update === 'function' ? update(slot.value) : update
      }]
    },
    useEffect(effect, deps) {
      const slot = take('effect', () => ({}))
      if (deps.every((dep, index) => Object.is(dep, slot.deps?.[index]))) return
      slot.deps = deps
      current.effects.push(effect)
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const owner = current
      const slot = take('store', () => ({ off: subscribe(() => { owner.updates++ }), subscribe }))
      assert.equal(slot.subscribe, subscribe)
      return getSnapshot()
    },
  }
  const mount = component => {
    const owner = { slots: [], updates: 0 }
    return {
      get updates() { return owner.updates },
      render(props) {
        const previous = owner.slots.length
        current = owner
        owner.index = 0
        owner.effects = []
        const tree = component(props)
        if (previous) assert.equal(owner.index, previous)
        current = undefined
        for (const effect of owner.effects) effect()
        return tree
      },
      dispose() { for (const slot of owner.slots) slot.off?.() },
    }
  }
  return { react, mount }
}

function elements(node, type) {
  return node && typeof node === 'object'
    ? [...(node.type === type ? [node] : []), ...node.children.flatMap(child => elements(child, type))]
    : []
}

test('ModuleLoader 设置页独立挂载，会话服务就绪后订阅标记，卸载后清理', async () => {
  assert.equal(pkg.version, '0.1.0-dev.9')
  assert.equal(Object.hasOwn(pkg.dsh.client, 'immediately'), false)
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-session'))
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  const { react, mount } = hooks()
  let module
  runInNewContext(source, { window: { __ModuleLoader__: { load: value => { module = value } } } })
  assert.equal(module.id, pkg.name)
  const plugin = module.factory(() => react)
  assert.deepEqual([...plugin.inject], ['slots', 'locale', 'configForms'])

  const slots = new Map()
  const effects = []
  const nested = []
  const writes = []
  let dictionaries
  const list = store({})
  const form = store({ status: 'ready', writable: true, revision: 1, value: { proxyUrl: '', mode: 'default', sandbox: false } })
  Object.assign(form, { async mutate(ops, revision) { writes.push({ ops: JSON.parse(JSON.stringify(ops)), revision }); return true } })
  const slotService = {
    inject: (_name, callback) => callback(),
    register(options, component) {
      slots.set(options.name, { options, component })
      return () => slots.delete(options.name)
    },
  }
  const context = {
    slots: slotService,
    configForms: { get: id => { assert.equal(id, pkg.name); return form } },
    locale: { bind: () => key => key, register: (_ns, value) => { dictionaries = value; return () => {} } },
    effect: start => effects.push(start()),
    inject(names, callback) {
      const key = [...names].join(',')
      assert.ok(key === 'remote' || key === 'sessions', '意外的子注入：' + key)
      nested.push([key, callback])
    },
  }
  plugin.apply(context)
  const nestedMap = new Map(nested)
  assert.ok(nestedMap.has('remote') && nestedMap.has('sessions'))
  nestedMap.get('remote')({
    ...context,
    remote: {
      session: {
        modelCatalog: async () => ({
          ok: true,
          value: {
            groups: [
              { id: 'agy-runtime', models: [{ id: 'fixture-low', name: 'Fixture Low' }] },
              { id: 'codex-runtime', models: [{ id: 'fixture-astra', name: 'Fixture Astra' }] },
              { id: 'workbuddy-runtime', models: [{ id: 'custom-local:test/model', name: 'custom-local:test/model' }] },
            ],
          },
        }),
      },
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(slots.size, 1)
  const config = mount(slots.get('plugins.bundle.config').component)
  assert.equal(config.render({ view: 'summary' }), 'summary')
  let page = config.render({})
  assert.deepEqual(Array.from(elements(page, 'h3'), heading => heading.children[0]), ['common', 'AGY CLI', 'Codex CLI', 'WorkBuddy CLI'])
  const [common, agy, codex, workbuddy] = elements(page, 'section')
  const [skillsMode] = elements(common, 'select')
  const hubInput = elements(common, 'input').filter(input => input.props.type === 'text').at(-1)
  const commonControl = (section, key, type = 'input') => elements(section, 'label').find(label => label.props.key === key)
    .children.find(child => child?.type === type)
  const commonInput = (section, key) => commonControl(section, key, 'input')
  const handoff = commonInput(common, 'enableRuntimeHandoff')
  const idle = commonInput(common, 'idleTimeoutMinutes')
  assert.equal(handoff.props.type, 'checkbox')
  assert.equal(handoff.props.checked, true)
  assert.equal(idle.props.type, 'number')
  assert.equal(idle.props.value, 15)
  assert.equal(idle.props.min, 0)
  assert.equal(idle.props.max, 240)
  assert.equal(dictionaries.zh.enableRuntimeHandoff, '跨 Runtime 切换自动交接上下文')
  assert.match(dictionaries.en.idleTimeoutMinutes, /minutes, 0 to disable/)
  idle.props.onChange({ target: { value: '' } })
  assert.equal(elements(config.render({}), 'button')[0].props.disabled, true)
  handoff.props.onChange({ target: { checked: false } })
  idle.props.onChange({ target: { value: '0' } })
  assert.equal(skillsMode.props.value, 'auto')
  assert.deepEqual(Array.from(elements(skillsMode, 'option'), option => option.props.value), ['auto', 'manual', 'off'])
  assert.equal(hubInput.props.value, 'http://127.0.0.1:3425/mcp/magpie/hub')
  assert.equal(elements(agy, 'select')[0].props.value, 'default')
  assert.equal(elements(agy, 'input').find(input => input.props.type === 'text').props.value, '')
  assert.equal(elements(codex, 'input').find(input => input.props.type === 'text').props.value, 'http://127.0.0.1:7897')
  assert.equal(elements(workbuddy, 'input').find(input => input.props.type === 'text').props.value, '')
  assert.equal(dictionaries.zh.subagentModel, '子代理默认模型')
  assert.equal(dictionaries.en.subagentModel, 'Default subagent model')
  for (const dictionary of Object.values(dictionaries)) {
    for (const command of ['/agy', '/codex', '/workbuddy', '/runtime']) assert.ok(dictionary.commands.includes(command))
  }
  const subagentModels = { agy: 'fixture-low', codex: 'fixture-astra', workbuddy: 'custom-local:test/model' }
  for (const section of [agy, codex, workbuddy]) {
    const select = commonControl(section, 'subagentModel', 'select')
    assert.equal(select.props.value, '')
    const optionValues = Array.from(elements(select, 'option'), option => option.props.value)
    assert.deepEqual(optionValues, ['', subagentModels[section.props.key]])
    select.props.onChange({ target: { value: subagentModels[section.props.key] } })
  }
  elements(codex, 'input')[0].props.onChange({ target: { checked: false } })
  skillsMode.props.onChange({ target: { value: 'manual' } })
  hubInput.props.onChange({ target: { value: '' } })
  page = config.render({})
  await elements(page, 'button')[0].props.onClick()
  assert.equal(writes[0].revision, 1)
  const changed = Object.fromEntries(writes[0].ops.map(op => [op.path.join('.'), op.value]))
  assert.equal(changed['codex.enabled'], false)
  assert.equal(changed['agy.sandbox'], false)
  assert.equal(changed.sandbox, false)
  assert.equal(changed['agy.proxyUrl'], changed.proxyUrl)
  assert.equal(changed.sharedSkillsMode, 'manual')
  assert.equal(changed.mcpHubUrl, '')
  assert.equal(changed.enableRuntimeHandoff, false)
  assert.equal(changed.idleTimeoutMinutes, 0)
  for (const [id, model] of Object.entries(subagentModels)) assert.equal(changed[id + '.subagentModel'], model)
  form.publish({
    status: 'ready', writable: true, revision: 2,
    value: {
      sharedSkillsMode: 'manual', mcpHubUrl: '', enableRuntimeHandoff: false, idleTimeoutMinutes: 0,
      ...Object.fromEntries(Object.entries(subagentModels).map(([id, subagentModel]) => [id, { subagentModel }])),
    },
  })
  config.render({})
  page = config.render({})
  assert.equal(elements(page, 'select')[0].props.value, 'manual')
  const updated = elements(page, 'section')[0]
  assert.equal(commonInput(updated, 'mcpHubUrl').props.value, '')
  assert.equal(commonInput(updated, 'enableRuntimeHandoff').props.checked, false)
  assert.equal(commonInput(updated, 'idleTimeoutMinutes').props.value, 0)
  for (const section of elements(page, 'section').slice(1)) {
    assert.equal(commonControl(section, 'subagentModel', 'select').props.value, subagentModels[section.props.key])
  }
  await elements(config.render({}), 'button')[1].props.onClick()
  assert.ok(writes[1].ops.every(op => op.op === 'unset'))
  for (const key of ['sharedSkillsMode', 'mcpHubUrl', 'enableRuntimeHandoff', 'idleTimeoutMinutes']) {
    assert.ok(writes[1].ops.some(op => op.path.join('.') === key))
  }
  for (const id of Object.keys(subagentModels)) assert.ok(writes[1].ops.some(op => op.path.join('.') === id + '.subagentModel'))
  form.publish({ status: 'ready', writable: true, revision: 3, value: {} })
  config.render({})
  const restored = elements(config.render({}), 'section')[0]
  assert.equal(commonInput(restored, 'enableRuntimeHandoff').props.checked, true)
  assert.equal(commonInput(restored, 'idleTimeoutMinutes').props.value, 15)
  for (const section of elements(config.render({}), 'section').slice(1)) {
    assert.equal(commonControl(section, 'subagentModel', 'select').props.value, '')
  }
  assert.equal(config.render({ view: 'summary' }), 'summary')

  nestedMap.get('sessions')({ ...context, sessions: { list } })
  const slot = slots.get('sidebar.session.row.leading')
  assert.equal(slot.options.id, 'dsh-runtime-bridge-mark')
  assert.equal(slot.options.order, 5)
  const row = mount(slot.component)
  assert.equal(row.render({ sessionId: 'a' }), null)
  const icons = new Map()
  for (const [runtime, title] of [['agy', 'AGY'], ['codex', 'Codex'], ['workbuddy', 'WorkBuddy']]) {
    list.publish({ projectionsBySession: { a: { values: { dshRuntimeBridge: runtime } } } })
    const svg = row.render({ sessionId: 'a' })
    assert.equal(svg.type, 'svg')
    assert.equal(svg.props.width, 14)
    assert.equal(svg.props.height, 14)
    assert.equal(svg.props.viewBox, '0 0 24 24')
    assert.equal(svg.props.title, title + ' CLI Runtime')
    assert.equal(svg.props['aria-label'], svg.props.title)
    assert.equal(svg.props['data-dsh-runtime-mark'], runtime)
    assert.equal(svg.props.onClick, undefined)
    icons.set(runtime, svg)
  }

  const expectGradient = (svg, id, colors) => {
    const [definition] = elements(svg, 'defs')
    const [gradient] = elements(definition, 'linearGradient')
    assert.equal(gradient.props.id, id)
    assert.deepEqual(elements(gradient, 'stop').map(stop => stop.props.stopColor), colors)
    return `url(#${id})`
  }
  const agyIcon = icons.get('agy')
  const [wing] = elements(agyIcon, 'path')
  assert.equal(wing.props.d, 'M12 3L4.5 20c1.6 1.3 3.9-.9 7.5-3.6 3.6 2.7 5.9 4.9 7.5 3.6L12 3Z')
  assert.equal(wing.props.fill, expectGradient(agyIcon, 'dsh-rb-agy-grad', ['#4285F4', '#EA4335', '#FBBC05', '#34A853']))

  const [rosette] = elements(icons.get('codex'), 'path')
  assert.equal(rosette.props.fill, 'currentColor')
  assert.match(rosette.props.d, /^M22\.282 9\.821a5\.985 /)
  assert.match(rosette.props.d, /l-2\.597 1\.5-2\.607-1\.5Z$/)

  const workbuddyIcon = icons.get('workbuddy')
  const wbFill = expectGradient(workbuddyIcon, 'dsh-rb-workbuddy-grad', ['#00D09C', '#07C160'])
  const wbRects = elements(workbuddyIcon, 'rect')
  const background = wbRects.find(rect => rect.props.key === 'background')
  assert.deepEqual({ ...background.props }, {
    key: 'background', x: 1, y: 1, width: 22, height: 22, rx: 6, fill: wbFill,
  })
  const [helmet] = elements(workbuddyIcon, 'path')
  assert.equal(helmet.props.key, 'helmet')
  assert.equal(helmet.props.fill, '#F2FFF9')
  const eyes = wbRects.filter(rect => rect.props.key === 'eye-l' || rect.props.key === 'eye-r')
  assert.equal(eyes.length, 2)
  assert.ok(eyes.every(eye => eye.props.fill === '#FFFFFF'))
  list.publish({ projectionsBySession: { a: { values: { dshRuntimeBridge: null } } } })
  assert.equal(row.render({ sessionId: 'a' }), null)
  assert.equal(row.updates, 4)
  row.dispose()
  config.dispose()
  effects.reverse().forEach(dispose => dispose())
  assert.equal(list.listeners.size, 0)
  assert.equal(form.listeners.size, 0)
  assert.equal(slots.size, 0)
})
