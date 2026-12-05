import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import * as bridge from 'dsh-runtime-bridge'

const fixture = runtime => fileURLToPath(new URL('./fixture-' + runtime, import.meta.url))
const text = chunks => chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')

test('由真实 Cordis 和 LlmRuntime 加载三路桥接，委派、隔离、热更新及卸载', { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-bridge-wiring-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(root, { recursive: true, force: true })
  })

  await ctx.plugin(LlmRuntime)
  const workspace = join(root, 'project')
  await mkdir(workspace)
  const projectGuidance = join(workspace, 'AGENTS.md')
  const globalGuidance = join(root, 'AGENTS.md')
  await Promise.all([writeFile(projectGuidance, '项目规则正文'), writeFile(globalGuidance, '全局规则正文')])
  const agent = { session: { id: 'parent-session' } }
  ctx.provide('agents', new Map([[agent.session.id, agent]]))
  ctx.provide('workingDirectory', { ensure: async () => workspace })
  const skillRoot = join(root, 'shared/skills')
  ctx.provide('skills', { snapshot({ cwd, scope }) {
    assert.equal(cwd, workspace)
    assert.equal(scope, agent)
    return {
      complete: true,
      skills: ['global-skill', 'preset-skill'].map(name => ({
        name, path: join(skillRoot, name, 'SKILL.md'), description: name + ' 描述',
        invocation: { modelInvocable: true },
      })),
    }
  } })

  function registry(service) {
    const definitions = new Map()
    ctx.provide(service, { register(definition) {
      const name = definition.name ?? definition.key
      assert.equal(definitions.has(name), false, '注册名必须唯一')
      definitions.set(name, definition)
      return () => definitions.delete(name)
    } })
    return definitions
  }
  const commands = registry('commands')
  const tools = registry('tools')
  const projections = registry('sessionProjections')
  const approvals = []
  let pauseApproval
  ctx.provide('approval', {
    async request(approval) {
      approvals.push(approval)
      if (pauseApproval) return pauseApproval(approval.signal)
      return 'allowed-once'
    },
  })
  const updates = []
  ctx.on('llm/models-updated', provider => { updates.push(provider) })
  const fiber = await ctx.plugin(bridge, {
    command: fixture('agy'),
    codex: { command: fixture('codex') },
    workbuddy: { command: fixture('workbuddy') },
    sharedSkills: 'preset-skill',
  })
  const config = fiber.effectiveConfig

  assert.deepEqual(Object.fromEntries(ctx.llm.listProviders().map(({ id, name }) => [id, name])), {
    'agy-runtime': 'AGY CLI Runtime',
    'codex-runtime': 'Codex CLI Runtime',
    'workbuddy-runtime': 'WorkBuddy CLI Runtime',
  })
  const models = async provider => (await ctx.llm.listModels(provider + '-runtime')).map(model => model.id)
  assert.deepEqual(await Promise.all(['agy', 'codex', 'workbuddy'].map(models)), [
    ['fixture', 'fixture-chat'], ['fixture-sol', 'fixture-astra'], ['fixture-one', 'custom-local:vendor/two'],
  ])
  assert.ok(['agy', 'codex', 'workbuddy'].every(id => updates.includes(id + '-runtime')), '三路模型均后台预热')
  assert.deepEqual([...commands.keys()], ['runtime-status', 'runtime-new', 'runtime', 'agy-status', 'agy-new'])

  for (const [runtime, model, reasoningEffort, defaultEffort, efforts] of [
    ['agy', 'fixture', 'low', 'high', ['low', 'medium', 'high', 'xhigh']],
    ['agy', 'fixture-high', 'high', 'high', ['high']],
    ['codex', 'fixture-sol', 'ultra', 'medium', ['low', 'medium', 'high', 'xhigh', 'ultra']],
    ['codex', 'fixture-astra', 'xhigh', 'medium', ['low', 'medium', 'high', 'xhigh']],
    ['workbuddy', 'fixture-one', 'max', 'medium', ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']],
  ]) {
    const provider = runtime + '-runtime'
    const info = await ctx.llm.resolveModelInfo(provider, model)
    assert.equal(info.id, model)
    assert.deepEqual(info.context, { contextWindow: 500000 })
    assert.deepEqual(info.reasoning.efforts.map(effort => effort.id), efforts)
    assert.equal(info.reasoning.defaultEffort, defaultEffort)
    const config = { provider, model, reasoningEffort }
    assert.deepEqual(await ctx.llm.resolveCallConfig(config), config)
    assert.equal((await ctx.llm.resolveCallConfig({ provider, model })).reasoningEffort, defaultEffort)
  }
  assert.equal((await ctx.llm.resolveModelInfo('agy-runtime', 'fixture-chat')).reasoning, undefined)
  for (const [provider, model, reasoningEffort] of [
    ['agy-runtime', 'fixture-chat', 'low'],
    ['agy-runtime', 'fixture-high', 'low'],
    ['codex-runtime', 'fixture-astra', 'ultra'],
    ['workbuddy-runtime', 'fixture-one', 'ultra'],
  ]) {
    await assert.rejects(ctx.llm.resolveCallConfig({ provider, model, reasoningEffort }), { code: 'UNSUPPORTED_REASONING_EFFORT' })
  }

  const projection = projections.get('dshRuntimeBridge')
  assert.equal(projection.stateVersion, 1)
  assert.equal(projection.init(), null)
  assert.equal(projection.wire.viewSchema.parse(projection.wire.view('codex')), 'codex')
  assert.equal(projection.stateSchema.safeParse('unknown').success, false)
  assert.notEqual(projection.wire.summary, false)

  const stream = (runtime, model, prompt, history = [], reasoningEffort) => Array.fromAsync(ctx.llm.stream({
    provider: runtime + '-runtime', model, reasoningEffort, sessionId: agent.session.id,
    messages: [...history, { id: 'main-' + prompt, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] }],
  }))
  let state = projection.init()
  for (const [runtime, model, prompt, effort, expected] of [
    ['agy', 'fixture', 'main', 'low', /low\/selected/],
    ['codex', 'fixture-astra', 'normal', 'xhigh', /fixture-astra\/xhigh/],
    ['workbuddy', 'fixture-one', 'inspect', 'max', /"effort":"max"/],
  ]) {
    const chunks = await stream(runtime, model, prompt, [], effort)
    assert.match(text(chunks), expected)
    state = projection.apply(state, {
      type: 'assistant/message',
      data: { message: { content: chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block) } },
    })
    assert.equal(state, runtime)
  }

  const tool = tools.get('runtime_dispatch')
  assert.deepEqual(tool.parameters.required, ['runtime', 'prompt'])
  assert.deepEqual(tool.parameters.properties.runtime.enum, ['agy', 'codex', 'workbuddy'])
  assert.deepEqual(Object.keys(tool.parameters), ['type', 'properties', 'required', 'additionalProperties'])
  assert.equal(tool.output.schema.type, 'object')
  const dispatch = (runtime, prompt, options = {}, signal) => tool.execute({ runtime, prompt, ...options }, { agent, signal })
  const [codex, workbuddy] = await Promise.all([dispatch('codex', 'normal'), dispatch('workbuddy', 'stream')])
  assert.deepEqual(codex, {
    ok: true, runtimeId: 'codex', sessionId: 'fixture-thread', mode: 'new', turnCount: 1,
    text: 'fixture-sol/', summary: '推理摘要',
  })
  assert.equal(JSON.parse(tool.output.render({}, codex)[0].text).turnCount, 1)
  assert.equal(workbuddy.sessionId, 'fixture-native')
  assert.equal(workbuddy.text, '回复。允许')
  assert.match(workbuddy.summary, /思考/)
  assert.equal(approvals.at(-1).toolName, 'runtime_dispatch')
  const agy = await dispatch('agy', 'normal')
  assert.equal(agy.runtimeId, 'agy')
  assert.equal(agy.mode, 'new')
  assert.equal(agy.turnCount, 1)
  assert.match(agy.text, /^high\/selected/)
  assert.deepEqual(await Promise.all([
    dispatch('codex', 'normal'),
    dispatch('codex', 'normal', { taskKey: 'independent', model: 'fixture-astra:high' }),
  ]).then(rows => rows.map(row => [row.mode, row.turnCount, row.text])), [
    ['reuse', 2, 'fixture-sol/'], ['new', 1, 'fixture-astra/high'],
  ])
  assert.equal((await dispatch('codex', 'normal', { fresh: true })).mode, 'new')
  assert.equal((await dispatch('codex', 'normal', { taskKey: 'independent' })).turnCount, 2)

  const cancel = new AbortController()
  const started = Promise.withResolvers()
  const pending = dispatch('workbuddy', 'permission', { taskKey: 'cancel' }, cancel.signal)
  pauseApproval = signal => {
    started.resolve(signal)
    return new Promise(resolve => signal.addEventListener('abort', () => resolve('rejected'), { once: true }))
  }
  const rejected = assert.rejects(pending, /Abort|取消/)
  const approvalSignal = await started.promise
  pauseApproval = undefined
  assert.equal((await dispatch('workbuddy', 'result only')).turnCount, 2)
  cancel.abort()
  await rejected
  assert.equal(approvalSignal.aborted, true)

  const call = (name, rawInput = '') => commands.get(name).handler({ rawInput, agent, signal: AbortSignal.timeout(5000) })
  const status = (await call('runtime-status')).text
  assert.equal((status.match(/已执行 1 轮 · 子进程运行中/g) ?? []).length, 3)
  assert.match(status, /DSH 技能共享模式：auto/)
  assert.match(status, /统一 MCP Hub（Magpie）：http:\/\/127\.0\.0\.1:3425\/mcp\/magpie\/hub/)
  assert.match(status, /跨 Runtime 交接：开启\n闲置子进程回收：15 分钟/)
  const initial = JSON.parse((await dispatch('workbuddy', 'inspect')).text)
  assert.deepEqual(initial.dirs, [skillRoot])
  for (const value of [projectGuidance, globalGuidance, 'preset-skill 描述', 'global-skill 描述']) {
    assert.ok(initial.prompt.includes(value))
  }
  assert.doesNotMatch(initial.prompt, /规则正文/)
  assert.deepEqual(initial.mcpConfig, {
    mcpServers: { magpie: { type: 'http', url: 'http://127.0.0.1:3425/mcp/magpie/hub' } },
  })
  assert.match((await call('agy-status')).text, /已执行轮次：1/)
  assert.match((await call('runtime', 'codex normal')).text, /fixture-sol/)
  assert.equal((await call('runtime', 'unknown normal')).kind, 'error')
  assert.equal((await call('runtime-new', 'invalid')).kind, 'error')
  await call('runtime-new', 'codex')
  assert.match((await call('runtime-status')).text, /Codex CLI：尚未绑定/)
  assert.match((await call('runtime-status')).text, /WorkBuddy CLI：原生会话/)
  assert.equal((await dispatch('codex', 'normal')).mode, 'reuse')
  await call('agy-new')
  assert.match((await call('agy-status')).text, /尚未绑定/)
  await call('runtime-new')
  assert.equal(((await call('runtime-status')).text.match(/尚未绑定/g) ?? []).length, 3)

  // 模拟 Loader 提交 volatile 后通知插件所属 fiber 的实际事件协议。
  const write = Symbol.for('cosmokit.volatile.write')
  const history = []
  const addTurn = (prompt, response) => {
    history.push(
      { id: 'main-' + prompt, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] },
      {
        id: 'reply-' + prompt, role: 'assistant', content: [{ type: 'text', text: response }],
        source: prompt.startsWith('codex-')
          ? { kind: 'model', provider: 'codex-runtime', model: 'fixture-astra' }
          : { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      },
    )
  }
  const codexTurn = async (prompt, header, handoff) => {
    const chunks = await stream('codex', 'fixture-astra', prompt, history)
    const session = chunks.find(chunk => chunk.type === 'reasoning-delta')
    assert.ok(session, JSON.stringify(chunks))
    const reasoning = session.text
    assert.match(reasoning, header)
    const wire = (await readFile(join(workspace, 'fixture-codex-wire.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    const input = wire.at(-1).params.input
    assert.equal(input.at(-1).text, prompt)
    if (handoff) {
      assert.match(reasoning, /承接前序 1 轮/)
      assert.equal(input.length, 2)
      assert.match(input[0].text, handoff)
    } else {
      assert.doesNotMatch(reasoning, /承接前序/)
      assert.equal(input.length, 1)
    }
    addTurn(prompt, text(chunks))
    return wire.at(-1).pid
  }
  addTurn('native-first', '原生首答')
  const originalPid = await codexTurn('codex-first', /新建会话/, /用户：native-first\n助手：原生首答/)
  assert.equal(await codexTurn('codex-next', /延续会话/), originalPid)
  addTurn('native-again', '原生续答')
  assert.equal(await codexTurn('codex-back', /延续会话/, /\n用户：native-again\n助手：原生续答\n\n$/), originalPid)

  config.enableRuntimeHandoff[write](false)
  config.idleTimeoutMinutes[write](0)
  fiber.ctx.emit('loader/volatile-update', [['enableRuntimeHandoff'], ['idleTimeoutMinutes']])
  assert.match((await call('runtime-status')).text, /跨 Runtime 交接：关闭\n闲置子进程回收：关闭/)
  addTurn('native-disabled', '关闭期间的原生回复')
  assert.equal(await codexTurn('codex-disabled', /延续会话/), originalPid)

  config.enableRuntimeHandoff[write](true)
  config.idleTimeoutMinutes[write](0.001)
  fiber.ctx.emit('loader/volatile-update', [['enableRuntimeHandoff'], ['idleTimeoutMinutes']])
  await delay(120)
  const reaped = (await call('runtime-status')).text
  assert.match(reaped, /Codex CLI：原生会话 fixture-thread · 已执行 4 轮 · 子进程未驻留/)
  assert.match(reaped, /闲置子进程回收：0\.001 分钟/)
  addTurn('native-after-idle', '回收后的原生回复')
  assert.notEqual(await codexTurn('codex-resumed', /恢复老会话/, /\n用户：native-after-idle\n助手：回收后的原生回复\n\n$/), originalPid)

  const alternate = join(root, 'agy-new-models')
  await writeFile(alternate, '#!/bin/sh\nprintf "new-model\\tNew Model\\n"\n', { mode: 0o700 })
  const before = updates.length
  config.command[write](alternate)
  config.codex.enabled[write](false)
  config.workbuddy.sandbox[write](false)
  config.sharedSkillsMode[write]('off')
  config.mcpHubUrl[write]('')
  fiber.ctx.emit('loader/volatile-update', [
    ['command'], ['codex', 'enabled'], ['workbuddy', 'sandbox'], ['sharedSkillsMode'], ['mcpHubUrl'],
  ])
  assert.deepEqual(updates.slice(before), ['agy-runtime', 'codex-runtime', 'workbuddy-runtime'])
  assert.deepEqual(await models('agy'), ['new-model'])
  assert.deepEqual(await models('codex'), [])
  assert.deepEqual(await models('workbuddy'), ['fixture-one', 'custom-local:vendor/two'])
  const inspected = await dispatch('workbuddy', 'inspect')
  assert.equal(inspected.mode, 'resume')
  const updated = JSON.parse(inspected.text)
  assert.deepEqual(updated.settings, { sandbox: { enabled: false } })
  assert.deepEqual(updated.dirs, [])
  assert.doesNotMatch(updated.prompt, /global-skill|preset-skill/)
  assert.equal(updated.mcpConfig, null)
  assert.match((await call('runtime-status')).text, /DSH 技能共享模式：off\n统一 MCP Hub（Magpie）：已关闭/)
  await assert.rejects(dispatch('codex', 'normal'), /Runtime 未启用：codex/)
  assert.match((await call('runtime', 'codex normal')).text, /Runtime 未启用：codex/)
  const blocked = await stream('codex', 'fixture-sol', 'disabled')
  assert.equal(text(blocked), '')
  assert.match(JSON.stringify(blocked), /Runtime 未启用：codex/)

  await fiber.dispose()
  assert.deepEqual(ctx.llm.listProviders(), [])
  assert.equal(tools.size + projections.size + commands.size, 0)
})
