import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Config, resolveAgyOptions } from '../lib/index.js'
import { buildHandoffContext, buildSystemAppend, catalog, discoverContextPaths, parseSharedSkills } from '../lib/orchestrator/context-injector.js'
import { OrchestratorDispatcher } from '../lib/orchestrator/dispatcher.js'
import {
  blocks, deriveSessionTitle, formatApprovalDetail, formatSessionHeader, selectLatestUserMessage,
} from '../lib/orchestrator/event-bridge.js'
import { ModelCatalog } from '../lib/orchestrator/model-catalog.js'
import { SessionRegistry } from '../lib/orchestrator/session-registry.js'

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'runtime-orchestrator-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = join(root, 'bindings')
  const registry = new SessionRegistry(store)
  return { registry, store, scope: { sessionId: 'dsh-session', workspace: root } }
}

test('注册表按 Runtime、会话、真实工作目录及任务键隔离，并持久化 Runtime 投影状态', async t => {
  const { registry, store, scope } = await setup(t)
  const agy = { ...scope, runtimeId: 'agy' }
  const codex = { ...scope, runtimeId: 'codex' }
  const task = { ...agy, taskKey: 'independent' }
  const location = await registry.locate(agy)
  for (const [identity, id] of [[agy, 'agy-id'], [codex, 'codex-id'], [task, 'task-id']]) {
    await registry.write(await registry.locate(identity), { id, turnCount: 3 })
  }

  const link = join(scope.workspace, 'alias')
  await symlink(scope.workspace, link, 'dir')
  assert.equal((await registry.locate({ ...agy, workspace: link })).key, location.key)
  assert.equal((await registry.inspect({ ...agy, workspace: store })).bound, false)
  assert.equal((await registry.inspect({ ...agy, sessionId: 'other' })).bound, false)
  const statuses = await registry.inspectAll(scope)
  assert.equal(statuses.agy.sessionId, 'agy-id')
  assert.equal(statuses.codex.sessionId, 'codex-id')
  assert.equal(statuses.workbuddy.bound, false)

  await registry.recordRuntimeState({ ...scope, runtimeId: 'codex' })
  const reopened = new SessionRegistry(store)
  assert.equal((await reopened.inspectRuntimeState(scope)).runtimeId, 'codex')
  await reopened.recordRuntimeState({ ...scope, runtimeId: null })
  assert.equal((await registry.inspectRuntimeState(scope)).runtimeId, null)

  const reset = await reopened.resetAll(scope)
  assert.deepEqual(reset.agy, { cleared: true, previousId: 'agy-id' })
  assert.deepEqual(reset.codex, { cleared: true, previousId: 'codex-id' })
  assert.equal(reset.workbuddy.cleared, false)
  assert.equal((await reopened.inspect(task)).sessionId, 'task-id')
})

test('dev.4 绑定仅用于 AGY 主会话，恢复后保留轮次与防重状态，重置清除两代文件', async t => {
  const { registry, store, scope } = await setup(t)
  const cwd = await realpath(scope.workspace)
  const legacyKey = createHash('sha256').update(JSON.stringify([scope.sessionId, cwd])).digest('hex')
  await mkdir(store)
  await writeFile(join(store, legacyKey + '.json'), JSON.stringify({
    id: 'legacy-native', cwd, turnCount: 7, message: 'old-message',
  }))
  const agy = { ...scope, runtimeId: 'agy' }
  assert.equal((await registry.inspect(agy)).lastStatus, 'settled')
  assert.equal((await registry.inspect({ ...agy, taskKey: 'child' })).bound, false)
  assert.equal((await registry.inspect({ ...agy, runtimeId: 'codex' })).bound, false)

  const dispatcher = new OrchestratorDispatcher(registry, [fakeAdapter('agy')])
  t.after(() => dispatcher.close())
  const run = id => Array.fromAsync(dispatcher.runTurn({ ...agy, message: { id, content: id } }))
  await assert.rejects(run('old-message'), /阻止重复投递/)
  await assert.rejects(run('old-message'), /阻止重复投递/)
  const [header] = await run('new-message')
  assert.equal(header.mode, 'resume')
  assert.equal(header.sessionId, 'legacy-native')
  assert.equal(header.turnCount, 8)
  assert.equal((await dispatcher.inspect(agy)).turnCount, 8)
  assert.deepEqual(await dispatcher.reset(agy), { cleared: true, previousId: 'legacy-native' })
  assert.equal((await registry.inspect(agy)).bound, false)
})

test('真实 Schema 解析保留扁平值，并允许分组字段逐项覆盖', () => {
  const defaults = Config({})
  assert.equal(resolveAgyOptions(defaults).proxyUrl, 'http://127.0.0.1:7897')
  assert.equal(defaults.codex.proxyUrl.get(), 'http://127.0.0.1:7897')
  assert.equal(defaults.workbuddy.proxyUrl.get(), '')
  assert.equal(defaults.codex.enabled.get(), true)
  assert.equal(defaults.workbuddy.enabled.get(), true)
  assert.equal(defaults.sharedSkillsMode.get(), 'auto')
  assert.equal(defaults.mcpHubUrl.get(), 'http://127.0.0.1:3425/mcp/magpie/hub')
  assert.equal(defaults.enableRuntimeHandoff.get(), true)
  assert.equal(defaults.idleTimeoutMinutes.get(), 15)
  const disabled = Config({ enableRuntimeHandoff: false, idleTimeoutMinutes: 0 })
  assert.equal(disabled.enableRuntimeHandoff.get(), false)
  assert.equal(disabled.idleTimeoutMinutes.get(), 0)
  assert.equal(Config({ idleTimeoutMinutes: 240 }).idleTimeoutMinutes.get(), 240)
  assert.throws(() => Config({ idleTimeoutMinutes: -1 }))
  assert.throws(() => Config({ idleTimeoutMinutes: 241 }))

  const legacy = { proxyUrl: '', command: '/legacy/agy', mode: 'default', sandbox: false, includeDefaultCustomizations: false }
  const config = Config({ ...legacy })
  const actual = resolveAgyOptions(config)
  for (const key of Object.keys(legacy)) assert.equal(actual[key], legacy[key])

  const mixed = Config({ ...legacy, proxyUrl: 'http://legacy', agy: { enabled: false, proxyUrl: '', mode: 'auto' } })
  assert.deepEqual(resolveAgyOptions(mixed), { ...actual, enabled: false, mode: 'auto' })
})

test('上下文注入只开放所选的文件型技能目录，支持禁用项目引导', async () => {
  const snapshot = {
    complete: true,
    skills: [
      { name: 'local', path: '/workspace/.skills/local/SKILL.md', invocation: { modelInvocable: true } },
      { name: 'external', path: '/shared/skill/SKILL.md', invocation: { modelInvocable: true } },
      { name: 'hidden', path: '/shared/hidden/SKILL.md', invocation: { modelInvocable: false } },
    ],
  }
  const agent = {}
  const signal = new AbortController().signal
  const ctx = { get: key => key === 'skills' ? {
    snapshot(args) {
      assert.deepEqual(args, { cwd: '/workspace', scope: agent, signal })
      return snapshot
    },
  } : undefined }
  const { instructions, addDirs } = await catalog(ctx, agent, '/workspace', parseSharedSkills('local，external'), signal)
  assert.deepEqual(addDirs, ['/shared/skill'])
  assert.match(instructions, /- local ->[^\n]+\n- external ->/)
  assert.match(buildSystemAppend({ instructions }), /AGENTS\.md/)
  assert.equal(buildSystemAppend({ injectProjectGuidance: false, instructions }), instructions)
  await assert.rejects(catalog(ctx, agent, '/workspace', ['hidden'], signal), /未启用/)
})

test('自动技能目录使用当前 Preset 快照、压缩描述并合并外部根目录', async () => {
  const cwd = '/workspace'
  const agent = {}
  const signal = new AbortController().signal
  const skill = (name, path, extra) => ({ name, path, invocation: { modelInvocable: true }, ...extra })
  const skills = [
    skill('global', '/shared/skills/global/SKILL.md', {
      description: '查询全局资料\n并核验', whenToUse: '项目调研', content: '不应复制的正文',
    }),
    skill('policy', '/shared/skills/policy/SKILL.md', { description: '长'.repeat(150) }),
    skill('preset', '/preset/skills/preset/SKILL.md', { whenToUse: '预设任务' }),
    skill('local', '/workspace/.skills/local/SKILL.md'),
    skill('global', '/duplicate/SKILL.md'),
    skill('hidden', '/shared/skills/hidden/SKILL.md', { invocation: { modelInvocable: false } }),
    skill('virtual', undefined),
    skill('relative', 'relative/SKILL.md'),
  ]
  const ctx = { get(key) {
    assert.equal(key, 'agentPresets')
    return { serviceFor(scope, service) {
      assert.equal(scope, agent)
      assert.equal(service, 'skills')
      return { snapshot(args) {
        assert.deepEqual(args, { cwd, scope: agent, signal })
        return { skills, complete: true }
      } }
    } }
  } }
  const { instructions, addDirs } = await catalog(ctx, agent, cwd, { sharedSkills: 'preset,misspelled' }, signal)
  assert.deepEqual(addDirs, ['/preset/skills/preset', '/shared/skills'])
  assert.match(instructions.split('\n')[0], /任务相关.*绝对路径.*相对/)
  assert.match(instructions, /- preset: 预设任务 -> \/preset\/skills\/preset\/SKILL\.md/)
  assert.match(instructions, /- global: 查询全局资料 并核验；项目调研 ->/)
  assert.match(instructions, new RegExp('长{139}… ->'))
  assert.match(instructions, /- local ->/)
  assert.doesNotMatch(instructions, /duplicate|hidden|virtual|relative|misspelled|不应复制/)
  const manual = await catalog(ctx, agent, cwd, { sharedSkillsMode: 'manual', sharedSkills: 'preset,preset' }, signal)
  assert.equal(manual.instructions.split('\n').length, 2)
  assert.deepEqual(manual.addDirs, ['/preset/skills/preset'])
})

test('自动模式在服务缺失或快照不完整时降级，关闭模式跳过发现', async () => {
  const missing = { get: () => undefined }
  const incomplete = { get: key => key === 'skills' ? { snapshot: () => ({ complete: false }) } : undefined }
  const empty = { instructions: '', addDirs: [] }
  for (const ctx of [missing, incomplete]) {
    assert.deepEqual(await catalog(ctx, {}, '/workspace', { sharedSkills: 'preset' }), empty)
    await assert.rejects(catalog(ctx, {}, '/workspace', ['preset']), /缺少技能注册服务|技能目录尚不完整/)
  }
  const unused = { get: () => assert.fail('不应访问技能服务') }
  assert.deepEqual(await catalog(unused, {}, '/workspace', { sharedSkillsMode: 'off', sharedSkills: 'preset' }), empty)
  assert.deepEqual(await catalog(unused, {}, '/workspace', { sharedSkillsMode: 'manual' }), empty)
})

test('项目引导仅探测 AGENTS.md 路径并给出按需查询指引', async t => {
  const { scope: { workspace } } = await setup(t)
  const dshHome = await mkdtemp(join(tmpdir(), 'runtime-dsh-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const project = join(workspace, 'AGENTS.md')
  const global = join(dshHome, 'AGENTS.md')
  assert.deepEqual(await discoverContextPaths({ cwd: workspace, dshHome }), { project: undefined, global: undefined })
  await Promise.all([writeFile(project, '项目文件正文'), writeFile(global, '全局文件正文')])
  const contextPaths = await discoverContextPaths({ cwd: workspace, dshHome })
  assert.deepEqual(contextPaths, { project, global })
  const guidance = buildSystemAppend({ contextPaths, mcpHubUrl: 'http://localhost' })
  assert.ok(guidance.includes('项目级 AGENTS.md：' + project))
  assert.ok(guidance.includes('DSH 全局 AGENTS.md：' + global))
  assert.match(guidance, /单纯寒暄、测试.*不必强行读取文件或执行命令/)
  assert.match(guidance, /mnemon --readonly recall.*kdocs-cli/)
  assert.match(guidance, /Magpie MCP/)
  assert.doesNotMatch(guidance, /文件正文/)
  assert.equal(buildSystemAppend({ injectProjectGuidance: false, contextPaths }), '')
})

test('事件桥保留消息、审批、标题及 DSH 双块流契约', async () => {
  const user = { role: 'user', source: { kind: 'user' }, content: 'prefix\n[{"text":"题目"}]' }
  assert.equal(selectLatestUserMessage([user, { role: 'user', source: { kind: 'memory' } }]), user)
  assert.equal(deriveSessionTitle(user), '题目')
  assert.equal(deriveSessionTitle({}, 'codex'), 'Codex 对话')
  assert.match(formatSessionHeader({ runtimeId: 'workbuddy', mode: 'resume' }), /^\[WorkBuddy CLI/)
  assert.match(formatSessionHeader({ mode: 'reuse', handoffTurns: 2 }), / · 承接前序 2 轮\]/)
  assert.doesNotMatch(formatSessionHeader({ mode: 'reuse', handoffTurns: 0 }), /承接前序/)
  const detail = formatApprovalDetail({
    title: 'ls',
    rawInput: { command: 'ls', WaitMsBeforeAsync: 10, meta: { token: 'masked-input' } },
  })
  assert.equal(detail, 'ls | {"meta":{"token":"[REDACTED]"}}')
  const chunks = await Array.fromAsync(blocks([
    { type: 'session', runtimeId: 'codex', sessionId: 'native', mode: 'new', turnCount: 2 },
    { type: 'reasoning', text: 'thinking' },
    { type: 'text', text: 'answer' },
  ]))
  assert.deepEqual(chunks.map(chunk => chunk.type), [
    'block-start', 'reasoning-delta', 'reasoning-delta', 'block-end',
    'block-start', 'text-delta', 'block-end', 'finish',
  ])
  assert.match(chunks[3].block.text, /^\[Codex CLI .* 第 2 轮\]\nthinking$/)
  assert.deepEqual(chunks[6].block, { type: 'text', text: 'answer' })
})

test('模型目录过期刷新失败时回退旧缓存，失效后的旧请求无法污染新缓存', async () => {
  const stale = [{ id: 'old', name: 'Old Model' }]
  let requests = 0
  const expiring = new ModelCatalog(() => {
    if (++requests === 1) return stale
    throw new Error('offline')
  }, 0)
  assert.deepEqual(await expiring.list(), stale)
  assert.deepEqual(await expiring.list(), stale)
  assert.equal(requests, 2)

  const first = Promise.withResolvers()
  let calls = 0
  const fresh = [{ id: 'new', name: 'New Model' }]
  const catalog = new ModelCatalog(() => ++calls === 1 ? first.promise : fresh)
  const pending = catalog.list()
  await Promise.resolve()
  catalog.invalidate()
  assert.deepEqual(await catalog.list(), fresh)
  first.resolve(stale)
  assert.deepEqual(await pending, stale)
  assert.deepEqual(await catalog.list(), fresh)
  assert.equal(catalog.findName('old'), undefined)
})

function fakeAdapter(runtimeId, onWait) {
  let serial = 0
  return {
    runtimeId,
    cancels: 0,
    closes: 0,
    async spawn() {
      const adapter = this
      const newId = runtimeId + '-' + (++serial)
      return {
        async open(_cwd, binding, _system, _signal, persist) {
          this.id = binding?.id ?? newId
          if (!binding) await persist(this.id)
          return { mode: binding ? 'resume' : 'new' }
        },
        async select() {},
        cancel() { adapter.cancels += 1 },
        close() { this.dead = true; adapter.closes++ },
      }
    },
    async *runTurn(worker, { content, signal }) {
      if (content[0].text === 'wait') {
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          onWait.resolve()
        })
      }
      yield { type: 'text', text: worker.id }
    },
  }
}

test('Dispatcher 同通道拒绝并发，跨 Runtime 与 taskKey 可并行，取消后恢复绑定', { timeout: 3000 }, async t => {
  const { registry, scope } = await setup(t)
  const ready = Promise.withResolvers()
  const agy = fakeAdapter('agy', ready)
  const dispatcher = new OrchestratorDispatcher(registry, [agy, fakeAdapter('codex')])
  t.after(() => dispatcher.close())
  const controller = new AbortController()
  const run = (id, options) => Array.fromAsync(dispatcher.runTurn({
    ...scope, runtimeId: 'agy', message: { id, content: id }, ...options,
  }))

  const pending = run('wait', { signal: controller.signal })
  const cancelled = assert.rejects(pending, { name: 'AbortError' })
  await ready.promise
  await assert.rejects(run('duplicate'), /正在执行/)
  const [[child], [codex]] = await Promise.all([
    run('child', { taskKey: 'independent' }),
    run('other-runtime', { runtimeId: 'codex' }),
  ])
  assert.equal(child.sessionId, 'agy-2')
  assert.equal(codex.sessionId, 'codex-1')
  controller.abort()
  await cancelled
  assert.equal(agy.cancels, 1)
  const state = await dispatcher.inspectAll(scope)
  assert.equal(state.agy.workerAlive, false)
  assert.equal(state.agy.lastStatus, 'cancelled')
  assert.equal(state.codex.workerAlive, true)
  const [resumed] = await run('after-cancel')
  assert.equal(resumed.mode, 'resume')
  assert.equal(resumed.sessionId, 'agy-1')
  assert.equal((await dispatcher.resetAll(scope)).agy.cleared, true)
  assert.equal((await dispatcher.inspect({ ...scope, runtimeId: 'agy', taskKey: 'independent' })).workerAlive, true)
})

test('重置可取消暂停中的流，旧轮次退出后不会恢复绑定或关闭新进程', async t => {
  const { registry, scope } = await setup(t)
  const dispatcher = new OrchestratorDispatcher(registry, [fakeAdapter('agy')])
  t.after(() => dispatcher.close())
  const identity = { ...scope, runtimeId: 'agy' }
  const run = id => dispatcher.runTurn({ ...identity, message: { id, content: id } })
  const old = run('old')
  assert.equal((await old.next()).value.sessionId, 'agy-1')
  assert.deepEqual(await dispatcher.reset(identity), { cleared: true, previousId: 'agy-1' })
  const [fresh] = await Array.fromAsync(run('fresh'))
  assert.equal(fresh.sessionId, 'agy-2')
  await assert.rejects(old.next(), { name: 'AbortError' })
  const status = await dispatcher.inspect(identity)
  assert.equal(status.sessionId, 'agy-2')
  assert.equal(status.workerAlive, true)
})

const user = (id, content = id) => ({ id, role: 'user', content })
const reply = (id, text, ...extra) => ({ id, role: 'assistant', content: [...extra, { type: 'text', text }] })

test('交接背景只提取当前消息之前的真实对话，切回时只带新增轮次', () => {
  const messages = [
    user('a', 'A 的问题'),
    reply('a-reply', 'A 的回复'),
    { ...user('memory', '私有记忆'), source: { kind: 'dsh-mnemon' } },
    { ...user('b', [{ type: 'text', text: 'B 的问题' }, { type: 'file', text: '附件原始块' }]), source: { kind: 'user' } },
    reply('b-reply', 'B 的回复', { type: 'reasoning', text: '内部思考' }, { type: 'tool-call', text: '原始工具调用' }),
    user('current', '当前问题'),
    reply('future', '后续回复'),
  ]
  const context = (currentMessageId, lastKnownMessageId) => buildHandoffContext({ messages, currentMessageId, lastKnownMessageId })
  const first = context('b')
  assert.equal(first.turns, 1)
  assert.match(first.text, /^\[跨 Runtime 会话交接背景.*\]\n用户：A 的问题\n助手：A 的回复$/)
  assert.deepEqual(context('a'), { text: '', turns: 0 })
  assert.deepEqual(context('b', 'a'), { text: '', turns: 0 })
  assert.deepEqual(context('current', 'b'), { text: '', turns: 0 })
  assert.deepEqual(context('missing'), { text: '', turns: 0 })
  const back = context('current', 'a')
  assert.equal(back.turns, 1)
  assert.match(back.text, /用户：B 的问题\n助手：B 的回复$/)
  assert.doesNotMatch(back.text, /A 的|私有记忆|附件原始块|内部思考|原始工具调用|当前问题|后续回复/)
  assert.deepEqual(context('current', '已压缩'), context('current'))
})

test('交接背景预算包含标题，优先保留最近轮次并限制每条消息长度', () => {
  const messages = [
    reply('standalone', '单独回复'), user('unanswered', '单独问题'),
    ...Array.from({ length: 7 }, (_, i) => [
      user('u' + i, i + '问'.repeat(600)), reply('r' + i, i + '答'.repeat(900)),
    ]).flat(),
    user('current'),
  ]
  const context = caps => buildHandoffContext({ messages, currentMessageId: 'current', ...caps })
  const maxTurns = context({ maxTotalChars: 10000 })
  assert.equal(maxTurns.turns, 6)
  assert.doesNotMatch(maxTurns.text, /单独|用户：0/)
  const limited = context()
  assert.equal(limited.turns, 3)
  assert.ok(limited.text.length <= 4000)
  assert.doesNotMatch(limited.text, /用户：3/)
  assert.match(limited.text, /用户：6问{499}\n助手：6答{799}$/)
  assert.ok(context({ maxTotalChars: 160 }).text.length <= 160)
  assert.deepEqual(context({ maxTotalChars: 20 }), { text: '', turns: 0 })
  assert.equal(buildHandoffContext({ messages, currentMessageId: 'u0' }).turns, 2)
})

test('闲置回收关闭 worker 并保留磁盘绑定，下轮恢复原生会话', { timeout: 3000 }, async t => {
  const { registry, scope } = await setup(t)
  const adapter = fakeAdapter('codex')
  const dispatcher = new OrchestratorDispatcher(registry, [adapter], { idleTimeoutMs: 30 })
  t.after(() => dispatcher.close())
  const identity = { ...scope, runtimeId: 'codex' }
  const run = id => Array.fromAsync(dispatcher.runTurn({ ...identity, message: user(id) }))
  const [first] = await run('first')
  const location = await registry.locate(identity)
  const binding = await registry.read(location)
  await delay(80)
  assert.equal(adapter.closes, 1)
  assert.equal((await dispatcher.inspect(identity)).workerAlive, false)
  assert.deepEqual(await registry.read(location), binding)
  const [resumed] = await run('next')
  assert.equal(resumed.mode, 'resume')
  assert.equal(resumed.sessionId, first.sessionId)
  assert.equal(resumed.turnCount, 2)
})

test('活跃 worker 不回收，热更新可关闭回收并为已闲置 worker 重新计时', { timeout: 3000 }, async t => {
  const { registry, scope } = await setup(t)
  const adapter = fakeAdapter('agy')
  const dispatcher = new OrchestratorDispatcher(registry, [adapter], { idleTimeoutMs: 30 })
  t.after(() => dispatcher.close())
  const identity = { ...scope, runtimeId: 'agy' }
  const run = id => dispatcher.runTurn({ ...identity, message: user(id) })
  await Array.fromAsync(run('first'))
  const active = run('second')
  const header = (await active.next()).value
  assert.equal(header.mode, 'reuse')
  await delay(80)
  assert.equal(adapter.closes, 0)
  dispatcher.setIdleTimeoutMs(0)
  await Array.fromAsync(active)
  await delay(80)
  assert.equal(adapter.closes, 0)
  dispatcher.setIdleTimeoutMs(30)
  dispatcher.setIdleTimeoutMs(0)
  await delay(80)
  assert.equal(adapter.closes, 0)
  dispatcher.setIdleTimeoutMs(30)
  await delay(80)
  assert.equal(adapter.closes, 1)
})

test('禁用回收不创建定时器，release、reset、close 同步清理已有定时器', async t => {
  const { registry, scope } = await setup(t)
  const adapter = fakeAdapter('agy')
  const dispatcher = new OrchestratorDispatcher(registry, [adapter], { idleTimeoutMs: 0 })
  t.after(() => dispatcher.close())
  const schedule = t.mock.method(globalThis, 'setTimeout')
  const clear = t.mock.method(globalThis, 'clearTimeout')
  const identity = { ...scope, runtimeId: 'agy' }
  const run = id => Array.fromAsync(dispatcher.runTurn({ ...identity, message: user(id) }))
  await run('zero')
  assert.equal(schedule.mock.callCount(), 0)
  dispatcher.setIdleTimeoutMs(60000)
  for (const stop of [() => dispatcher.release(scope.sessionId), () => dispatcher.reset(identity), () => dispatcher.close()]) {
    const timer = schedule.mock.calls.at(-1).result
    assert.equal(timer.hasRef(), false)
    await stop()
    assert.ok(clear.mock.calls.some(call => call.arguments[0] === timer))
    if (adapter.closes < 3) await run('turn-' + adapter.closes)
  }
  assert.equal(adapter.closes, 3)
})
