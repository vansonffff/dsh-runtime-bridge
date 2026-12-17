import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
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
  const root = await realpath(await mkdtemp(join(tmpdir(), 'runtime-bridge-wiring-')))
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
  const inbox = []
  const pendingTurn = new Promise(() => {})
  const agent = {
    session: { id: 'parent-session' },
    inject(message) { inbox.push(['inject', message]) },
    steer(message) { inbox.push(['steer', message]); return pendingTurn },
  }
  ctx.provide('agents', new Map([[agent.session.id, agent]]))
  const childWorkspace = join(root, 'child-project')
  await mkdir(childWorkspace)
  const childGuidance = join(childWorkspace, 'AGENTS.md')
  await writeFile(childGuidance, '子任务项目规则正文')
  let workspaceRequests = 0
  ctx.provide('workingDirectory', { ensure: async () => { workspaceRequests++; return workspace } })
  ctx.provide('typert', {})
  const skillRoot = join(root, 'shared/skills')
  // 技能根需是真实目录：Codex 只把真实目录纳入 Sandbox 可写根（非目录会让 Seatbelt 启动失败）。
  await mkdir(skillRoot, { recursive: true })
  ctx.provide('skills', { snapshot({ cwd, scope }) {
    assert.ok([workspace, childWorkspace].includes(cwd))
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
  const providers = new Map()
  const activations = []
  ctx.provide('subagents', {
    getProvider: name => providers.get(name),
    registerProvider(provider) {
      assert.equal(providers.has(provider.name), false)
      providers.set(provider.name, provider)
      return () => providers.delete(provider.name)
    },
    async startActivation(spec) {
      const handle = await providers.get(spec.provider).start(spec)
      activations.push({ spec, handle })
      return { name: 'agent-1', ...handle }
    },
  })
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
    agy: { subagentModel: ' fixture-low ' },
    codex: { command: fixture('codex'), subagentModel: 'fixture-astra' },
    workbuddy: { command: fixture('workbuddy'), subagentModel: 'custom-local:vendor/two' },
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
  assert.deepEqual([...commands.keys()], ['runtime-status', 'runtime-new', 'runtime', 'agy', 'codex', 'workbuddy', 'agy-status', 'agy-new', 'runtime-quota'])
  assert.deepEqual([...providers.keys()], ['agy', 'codex', 'workbuddy'])
  for (const provider of providers.values()) {
    assert.equal(provider.inheritsParentContext, false)
    assert.deepEqual(provider.capabilities, { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false })
    assert.ok(tools.has('subagent_' + provider.name))
  }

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

  const call = (name, rawInput = '', attachments = []) =>
    commands.get(name).handler({ rawInput, agent, attachments, signal: AbortSignal.timeout(5000) })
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
  const attachment = { type: 'file', attachment: { id: 'attachment-id', name: '材料.txt' } }
  agent.session.header = { config: { provider: 'deepseek' } }
  agent.config = { provider: 'codex-runtime' }
  for (const [command, runtime, prefix] of [
    ['agy', 'agy', ''], ['codex', 'codex', ''], ['workbuddy', 'workbuddy', ''], ['runtime', 'codex', 'codex '],
  ]) {
    const rawTask = '原始任务\n第二行 '
    // steer 返回永不完成的 Promise，命令仍同步给出结果。
    assert.deepEqual(call(command, ' ' + prefix + rawTask, [attachment]), {
      kind: 'success', text: `已委派给 ${runtime === 'agy' ? 'AGY' : runtime === 'codex' ? 'Codex' : 'WorkBuddy'} CLI（subagent_${runtime}）`, recordInput: false,
    })
    assert.equal(commands.get(command).input.attachments, true)
    assert.equal(commands.get(command).recordInput, false)
    const [[injected, routing], [steered, message]] = inbox.splice(0)
    assert.equal(injected, 'inject')
    assert.match(routing.content[0].text, new RegExp('subagent_' + runtime))
    assert.equal(routing.source.form, 'instructions')
    assert.equal(steered, 'steer')
    assert.deepEqual(message.source, { kind: 'user' })
    assert.deepEqual(message.content, [attachment, { type: 'text', text: rawTask }])
    assert.notEqual(message.id, routing.id)
    assert.ok(Object.isFrozen(message.content[0].attachment))
  }
  assert.equal(call('runtime', 'agy', [attachment]).kind, 'success')
  assert.deepEqual(inbox.pop()[1].content, [attachment])
  inbox.length = 0
  for (const header of [{ config: { provider: 'workbuddy-runtime' } }, undefined]) {
    agent.session.header = header
    agent.config.provider = 'workbuddy-runtime'
    for (const command of ['runtime', 'agy', 'codex', 'workbuddy']) {
      const rejected = call(command, 'codex normal')
      assert.equal(rejected.kind, 'error')
      assert.match(rejected.text, /外部 CLI Runtime（WorkBuddy CLI）.*切回 DSH 原生模型/)
      assert.ok(rejected.text.includes('/' + command))
    }
  }
  assert.deepEqual(inbox, [])
  agent.model = { current: () => ({ provider: 'workbuddy-runtime' }) }
  agent.session.header = { config: { provider: 'deepseek' } }
  assert.match(call('codex', '原始任务').text, /外部 CLI Runtime（WorkBuddy CLI）/)
  assert.deepEqual(inbox, [])
  agent.model.current = () => ({ provider: 'deepseek' })
  agent.session.header.config.provider = 'workbuddy-runtime'
  assert.equal(call('codex', '原始任务').kind, 'success')
  inbox.length = 0
  agent.config.provider = 'deepseek'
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
  const bindings = join(root, bridge.name, 'sessions')
  const beforeSubagents = (await readdir(bindings)).sort()
  const subagent = (runtime, prompt, cwd = childWorkspace, signal = AbortSignal.timeout(5000)) =>
    providers.get(runtime).start({
      cwd, parent: agent, signal,
      prompt: Array.isArray(prompt) ? prompt : [{ type: 'text', text: prompt }],
    })
  const workspaceBefore = workspaceRequests
  const approvalsBefore = approvals.length
  const [agyChild, codexChild, workbuddyChild, workbuddyPermission] = await Promise.all([
    subagent('agy', [{ type: 'text', text: '子代理' }, attachment, { type: 'text', text: 'AGY 核查' }]),
    subagent('codex', 'approval'),
    subagent('workbuddy', 'inspect'),
    subagent('workbuddy', 'permission'),
  ])
  assert.notEqual(workbuddyChild.id, workbuddyPermission.id)
  assert.match(agyChild.id, /^subagent-agy-/)
  const childText = async handle => {
    const result = await handle.result
    assert.equal(result.stopReason, 'completed', result.diagnostic)
    assert.equal(result.output[0].type, 'text')
    return result.output[0].text
  }
  assert.match(await childText(agyChild), /^low\/selected/)
  assert.equal(await childText(codexChild), 'fixture-astra//accept/accept/allow-turn/mcp-accept')
  assert.match(await childText(workbuddyPermission), /允许/)
  const childDetails = JSON.parse(await childText(workbuddyChild))
  assert.equal(childDetails.model, 'custom-local:vendor/two')
  assert.equal(childDetails.resume, null)
  assert.deepEqual(childDetails.dirs, [skillRoot])
  assert.equal(childDetails.mcpConfig.mcpServers.magpie.url, config.mcpHubUrl.get())
  const agyDetails = JSON.parse(await readFile(join(childWorkspace, 'fixture-agy-subagent.json'), 'utf8'))
  const codexWire = (await readFile(join(childWorkspace, 'fixture-codex-wire.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  const codexStart = codexWire.find(event => event.method === 'thread/start')
  assert.equal(agyDetails.launch.cwd, childWorkspace)
  assert.equal(codexStart.params.cwd, childWorkspace)
  assert.ok(codexStart.args.some(arg => arg.includes('sandbox_workspace_write.writable_roots') && arg.includes(skillRoot)))
  assert.ok(codexStart.args.some(arg => arg.includes('mcp_servers.magpie.url') && arg.includes(config.mcpHubUrl.get())))
  assert.equal(agyDetails.proxy, 'http://127.0.0.1:7897')
  assert.equal(codexStart.proxies[0], 'http://127.0.0.1:7897')
  assert.deepEqual(childDetails.proxy, {})
  for (const instructions of [
    agyDetails.launch._meta.antigravity.systemPrompt.append, codexStart.params.developerInstructions, childDetails.prompt,
  ]) {
    for (const value of [childGuidance, globalGuidance, 'global-skill 描述', 'preset-skill 描述']) {
      assert.ok(instructions.includes(value), value)
    }
    assert.ok(!instructions.includes(projectGuidance))
  }
  assert.match(agyDetails.launch._meta.antigravity.systemPrompt.append, /Magpie MCP/)
  assert.ok(!agyDetails.args.includes('--include-default-customizations=false'))
  assert.equal(workspaceRequests, workspaceBefore)
  const nativeApprovals = approvals.slice(approvalsBefore)
  assert.deepEqual(new Set(nativeApprovals.map(approval => approval.toolName)),
    new Set(['subagent_agy', 'subagent_codex', 'subagent_workbuddy']))
  assert.ok(nativeApprovals.every(approval => approval.agent === agent))
  for (const pid of [agyDetails.pid, codexStart.pid, childDetails.pid]) {
    for (let attempt = 0; attempt < 50; attempt++) {
      try { process.kill(pid, 0) } catch (error) {
        if (error.code !== 'ESRCH') throw error
        break
      }
      await delay(10)
    }
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  }
  // 子代理默认思考强度：模型宣告了该强度才下发，不支持的强度回落到模型默认。
  config.agy.subagentModel[write]('fixture')
  config.agy.subagentEffort[write]('low')
  config.codex.subagentEffort[write]('high')
  assert.match(await childText(await subagent('agy', '核查')), /^low\/selected/)
  assert.equal(await childText(await subagent('codex', 'normal')), 'fixture-astra/high')
  config.codex.subagentEffort[write]('max')
  assert.equal(await childText(await subagent('codex', 'normal')), 'fixture-astra/')
  for (const id of providers.keys()) {
    config[id].subagentModel[write]('')
    config[id].subagentEffort[write]('')
  }
  assert.match(await childText(await subagent('agy', '核查')), /^high\/selected/)
  assert.equal(await childText(await subagent('codex', 'normal')), 'fixture-sol/')
  const fallback = JSON.parse(await childText(await subagent('workbuddy', 'inspect', '')))
  assert.equal(fallback.model, 'fixture-one')
  assert.equal(workspaceRequests, workspaceBefore + 1)
  assert.ok(fallback.prompt.includes(projectGuidance))
  assert.deepEqual(await tools.get('subagent_workbuddy').execute(
    { description: '核查附件', prompt: 'inspect' }, { agent, signal: AbortSignal.timeout(5000) },
  ), { kind: 'activation', name: 'agent-1' })
  assert.equal(activations[0].spec.delivery, 'parent')
  assert.deepEqual(activations[0].spec.prompt, [{ type: 'text', text: 'inspect' }])
  await childText(activations[0].handle)

  const waitingApproval = Promise.withResolvers()
  pauseApproval = signal => {
    waitingApproval.resolve(signal)
    return delay(5000, undefined, { signal })
  }
  const waiting = await subagent('codex', 'cancel')
  const childApprovalSignal = await waitingApproval.promise
  pauseApproval = undefined
  await waiting.dispose()
  assert.deepEqual(await waiting.result, { stopReason: 'aborted', output: [], diagnostic: '子代理任务已取消' })
  assert.equal(childApprovalSignal.aborted, true)
  const parentAbort = new AbortController()
  parentAbort.abort()
  assert.equal((await (await subagent('agy', '核查', childWorkspace, parentAbort.signal)).result).stopReason, 'aborted')
  const failed = await (await subagent('codex', 'fail')).result
  assert.equal(failed.stopReason, 'error')
  assert.match(failed.diagnostic, /模型拒绝执行/)
  assert.deepEqual(await (await subagent('agy', [attachment])).result,
    { output: [], stopReason: 'error', diagnostic: '请提供文本任务内容' })
  assert.deepEqual((await readdir(bindings)).sort(), beforeSubagents)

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
  assert.deepEqual(await (await subagent('codex', 'normal')).result, {
    output: [], stopReason: 'error', diagnostic: 'Runtime 未启用：codex',
  })
  const blocked = await stream('codex', 'fixture-sol', 'disabled')
  assert.equal(text(blocked), '')
  assert.match(JSON.stringify(blocked), /Runtime 未启用：codex/)

  await fiber.dispose()
  assert.deepEqual(ctx.llm.listProviders(), [])
  assert.equal(tools.size + projections.size + commands.size + providers.size, 0)
})

test('Cordis 4.2 聚合刷新监听错误，三路各通知一次且热更新继续', { timeout: 5000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'runtime-bridge-model-updates-')))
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
  ctx.provide('agents', new Map())
  ctx.provide('workingDirectory', {})
  ctx.provide('typert', {})
  const updates = []
  const error = new Error('fixture: model observer failed')
  ctx.on('llm/models-updated', () => { throw error })
  ctx.on('llm/models-updated', provider => { updates.push(provider) })
  const fiber = await ctx.plugin(bridge, Object.fromEntries(
    ['agy', 'codex', 'workbuddy'].map(runtime => [runtime, { command: fixture(runtime) }]),
  ))
  const providers = ['agy-runtime', 'codex-runtime', 'workbuddy-runtime']
  await Promise.all(providers.map(provider => ctx.llm.listModels(provider)))
  assert.deepEqual(updates.splice(0).sort(), providers)

  const config = fiber.effectiveConfig
  const write = Symbol.for('cosmokit.volatile.write')
  config.agy.enabled[write](false)
  config.codex.enabled[write](false)
  config.workbuddy.enabled[write](false)
  assert.doesNotThrow(() => fiber.ctx.emit('loader/volatile-update', [
    ['agy', 'enabled'], ['codex', 'enabled'], ['workbuddy', 'enabled'], ['sharedSkillsMode'],
  ]))
  assert.deepEqual(updates, providers)
  assert.deepEqual(await Promise.all(providers.map(provider => ctx.llm.listModels(provider))), [[], [], []])
  assert.equal(updates.length, 3)

  const aggregateLogs = ctx.logger.buffer.flatMap(record => record.args.filter(arg => arg instanceof AggregateError))
  assert.equal(aggregateLogs.length, 6)
  assert.ok(aggregateLogs.every(logged => logged.errors.length === 1 && logged.errors[0] === error))
})

test('保存配置后重新创建宿主，保持所选 CLI 模型和关闭的共享项', { timeout: 5000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'runtime-bridge-saved-config-')))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(root, { recursive: true, force: true })
  })
  const configPath = join(root, 'fixture-config.json')
  const config = Object.fromEntries(['agy', 'codex', 'workbuddy'].map(runtime => [runtime, { command: fixture(runtime) }]))
  const generation = async (rawConfig, action) => {
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      ctx.provide('agents', new Map())
      ctx.provide('workingDirectory', {})
  ctx.provide('typert', {})
      const fiber = await ctx.plugin(bridge, rawConfig)
      return await action(ctx.llm, fiber.effectiveConfig)
    } finally {
      await ctx.fiber.dispose()
    }
  }
  await generation(config, async llm => {
    assert.equal((await llm.resolveModelInfo('codex-runtime', 'fixture-astra')).name, 'Fixture Astra')
    await writeFile(configPath, JSON.stringify({
      ...config,
      codex: { ...config.codex, subagentModel: 'fixture-astra', subagentEffort: 'high' },
      sharedSkillsMode: 'off', mcpHubUrl: '',
    }))
  })
  await generation(JSON.parse(await readFile(configPath, 'utf8')), async (llm, config) => {
    assert.equal(config.codex.subagentModel.get(), 'fixture-astra')
    assert.equal(config.codex.subagentEffort.get(), 'high')
    assert.equal(config.sharedSkillsMode.get(), 'off')
    assert.equal(config.mcpHubUrl.get(), '')
    const groups = await Promise.all(['agy', 'codex', 'workbuddy'].map(runtime => llm.listModels(runtime + '-runtime')))
    assert.deepEqual(groups.map(group => group.map(model => model.id)), [
      ['fixture', 'fixture-chat'], ['fixture-sol', 'fixture-astra'], ['fixture-one', 'custom-local:vendor/two'],
    ])
  })
})

test('已有 AGY Provider 与命令时保留原注册，其他子代理及命令继续加载', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  ctx.provide('agents', new Map())
  ctx.provide('workingDirectory', {})
  ctx.provide('typert', {})
  const legacyProvider = { name: 'agy' }
  const providers = new Map([['agy', legacyProvider]])
  ctx.provide('subagents', {
    getProvider: name => providers.get(name),
    registerProvider(provider) {
      if (providers.has(provider.name)) throw new Error('DUPLICATE_PROVIDER')
      providers.set(provider.name, provider)
      return () => providers.delete(provider.name)
    },
  })
  const legacyCommand = { name: 'agy' }
  const commands = new Map([['agy', legacyCommand]])
  ctx.provide('commands', {
    register(command) {
      if (commands.has(command.name)) throw new Error(`command "${command.name}" is already registered`)
      commands.set(command.name, command)
      return () => commands.delete(command.name)
    },
  })
  const fiber = await ctx.plugin(bridge, {
    agy: { command: fixture('agy') },
    codex: { command: fixture('codex') },
    workbuddy: { command: fixture('workbuddy') },
  })
  assert.deepEqual([...providers.keys()], ['agy', 'codex', 'workbuddy'])
  assert.equal(providers.get('agy'), legacyProvider)
  assert.equal(commands.get('agy'), legacyCommand)
  for (const id of ['codex', 'workbuddy', 'runtime', 'runtime-status', 'runtime-new', 'agy-status', 'agy-new']) {
    assert.equal(typeof commands.get(id).handler, 'function')
  }
  providers.delete('codex')
  const result = commands.get('codex').handler({ rawInput: '测试', agent: { config: { provider: 'deepseek' } } })
  assert.match(result.text, /子代理尚未就绪/)
  await fiber.dispose()
  assert.deepEqual([...providers.values()], [legacyProvider])
  assert.deepEqual([...commands.values()], [legacyCommand])
})
