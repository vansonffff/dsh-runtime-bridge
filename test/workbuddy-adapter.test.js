import assert from 'node:assert/strict'
import fs, { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_MODE, DEFAULT_PROXY_URL, DEFAULT_WORKBUDDY_MODELS, VALID_MODES,
  executable, listModels, WorkBuddyAdapter, WorkBuddyWorker,
} from '../lib/adapters/workbuddy.js'
import { OrchestratorDispatcher } from '../lib/orchestrator/dispatcher.js'
import { SessionRegistry } from '../lib/orchestrator/session-registry.js'

const fixture = fileURLToPath(new URL('./fixture-workbuddy', import.meta.url))
const appCLI = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy'
const adapter = new WorkBuddyAdapter()
const signal = () => new AbortController().signal
const text = events => events.filter(event => event.type === 'text').map(event => event.text).join('')
const run = (worker, prompt, options) => Array.fromAsync(adapter.runTurn(worker, {
  content: [{ type: 'text', text: prompt }],
  signal: signal(),
  ...options,
}))

function setEnv(t, key, value) {
  const previous = process.env[key]
  process.env[key] = value
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
}

async function temporary(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'runtime-bridge-workbuddy-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  return cwd
}

async function setup(t, options, { binding, append, persist = () => {} } = {}) {
  const cwd = await temporary(t)
  const worker = await adapter.spawn(cwd, { command: fixture, turnTimeoutMs: 2000, ...options })
  t.after(() => worker.close())
  const opened = await worker.open(cwd, binding, append, signal(), persist)
  return { worker, opened }
}

test('适配器标识、默认配置及 CLI 查找顺序', async t => {
  assert.equal(adapter.runtimeId, 'workbuddy')
  assert.equal(adapter.id, 'workbuddy')
  assert.equal(adapter.provider, 'workbuddy-runtime')
  assert.equal(adapter.displayName, 'WorkBuddy CLI')
  assert.equal(DEFAULT_PROXY_URL, '')
  assert.equal(DEFAULT_MODE, 'auto')
  assert.deepEqual(VALID_MODES, ['auto', 'accept-edits', 'default'])
  assert.equal(adapter.normalizeOptions({ mode: 'bypassPermissions' }).mode, 'auto')

  const dir = await temporary(t)
  const paths = [
    join(homedir(), '.npm-global/bin/workbuddy'),
    '/opt/homebrew/bin/codebuddy',
    '/usr/local/bin/codebuddy',
    join(homedir(), '.local/bin/codebuddy'),
    join(dir, 'bin/workbuddy'),
    join(dir, 'other-bin/codebuddy'),
    appCLI,
  ]
  const custom = join(dir, 'custom')
  const available = new Set([custom, ...paths])
  const stat = t.mock.method(fs, 'stat', async path => ({ isFile: () => path !== dir }))
  const access = t.mock.method(fs, 'access', async path => {
    if (!available.has(path)) throw new Error('无可执行文件')
  })
  syncBuiltinESMExports()
  t.after(() => {
    stat.mock.restore()
    access.mock.restore()
    syncBuiltinESMExports()
  })
  t.mock.method(process, 'cwd', () => dir)
  setEnv(t, 'PATH', [dirname(appCLI), join(dir, 'bin'), join(dir, 'other-bin')].join(delimiter))
  assert.equal(await executable('  ./custom  '), custom)
  await assert.rejects(executable(dir), /配置的 WorkBuddy CLI 路径不可执行/)
  await assert.rejects(executable(join(dir, 'missing')), /配置的 WorkBuddy CLI 路径不可执行/)
  for (const path of paths) {
    assert.equal(await executable(), path)
    available.delete(path)
  }
  await assert.rejects(executable(), /找不到 WorkBuddy CLI/)
})

test('模型列表发现、去重和缺失时兜底', async () => {
  const reasoning = {
    efforts: ['Minimal', 'Low', 'Medium', 'High', 'XHigh', 'Max'].map(name => ({ id: name.toLowerCase(), name })),
    defaultEffort: 'medium',
  }
  assert.deepEqual(await adapter.listModels({ command: fixture }), [
    { provider: 'workbuddy-runtime', id: 'fixture-one', name: 'fixture-one', inputModalities: ['text'], reasoning },
    { provider: 'workbuddy-runtime', id: 'custom-local:vendor/two', name: 'custom-local:vendor/two', inputModalities: ['text'], reasoning },
  ])
  const fallback = await listModels({ command: fixture + '.absent' })
  assert.deepEqual(fallback.map(model => model.id), DEFAULT_WORKBUDDY_MODELS)
  assert.ok(fallback.every(model => model.provider === 'workbuddy-runtime'))
  assert.deepEqual(fallback.find(model => model.id === 'auto').reasoning, reasoning)
  assert.deepEqual(await listModels({ command: process.execPath }), fallback)
})

test('独立 CLI 保持直连，桌面应用 CLI 启用精简包，可显式设置代理', async t => {
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
    setEnv(t, key, 'http://localhost:1111')
  }
  setEnv(t, 'CODEBUDDY_FORCE_LITE_WB_BUNDLE', '0')

  const { worker } = await setup(t)
  const first = JSON.parse(text(await run(worker, 'inspect')))
  assert.deepEqual(first.proxy, {})
  assert.equal(first.lite, undefined)
  assert.equal(first.permission, 'auto')
  for (const dir of [join(homedir(), '.npm-global/bin'), '/opt/homebrew/bin', dirname(fixture)]) {
    assert.ok(first.path.split(delimiter).includes(dir), dir)
  }

  const proxyUrl = 'http://localhost:2222'
  const root = await temporary(t)
  const command = join(root, 'WorkBuddy.app/Contents/Resources/cli/bin/codebuddy')
  await mkdir(dirname(command), { recursive: true })
  await symlink(fixture, command)
  await symlink(process.execPath, join(dirname(command), 'node'))
  setEnv(t, 'PATH', '/usr/bin:/bin')
  assert.deepEqual((await listModels({ command })).map(model => model.id), ['fixture-one', 'custom-local:vendor/two'])
  const explicit = await setup(t, { command, proxyUrl, mode: 'accept-edits', addDirs: ['/tmp/one', 'relative', '/tmp/two', '/tmp/one'] }, { append: '项目指引' })
  const next = JSON.parse(text(await run(explicit.worker, 'inspect')))
  assert.deepEqual(next.proxy, { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl })
  assert.equal(next.lite, '1')
  const searchPath = next.path.split(delimiter)
  for (const dir of [join(homedir(), '.npm-global/bin'), '/opt/homebrew/bin', dirname(command), '/usr/bin']) {
    assert.ok(searchPath.includes(dir), dir)
  }
  assert.equal(next.permission, 'acceptEdits')
  assert.deepEqual(next.dirs, ['/tmp/one', '/tmp/two'])
  assert.equal(next.prompt, '项目指引')
})

test('WorkBuddy 合并 Magpie MCP 配置，留空时不传 CLI 参数', async t => {
  const url = 'http://127.0.0.1:3425/mcp/magpie/hub'
  const enabled = await setup(t, { mcpHubUrl: url })
  const disabled = await setup(t, { mcpHubUrl: ' ' })
  assert.deepEqual(JSON.parse(text(await run(enabled.worker, 'inspect'))).mcpConfig, {
    mcpServers: { magpie: { type: 'http', url } },
  })
  assert.equal(JSON.parse(text(await run(disabled.worker, 'inspect'))).mcpConfig, null)
})

test('编排器新建并持久化会话、复用进程、重启恢复及切换模型', async t => {
  const workspace = await temporary(t)
  const registry = new SessionRegistry(join(workspace, 'sessions'))
  const identity = { runtimeId: 'workbuddy', sessionId: 'dsh-test', workspace }
  let dispatcher = new OrchestratorDispatcher(registry, [adapter])
  t.after(() => dispatcher.close())
  const dispatch = (id, model = 'fixture-one', reasoningEffort = 'medium') => Array.fromAsync(dispatcher.runTurn({
    ...identity, model, reasoningEffort, message: { id, content: 'inspect' }, runtimeOptions: { command: fixture, turnTimeoutMs: 2000 },
  }))

  const first = await dispatch('one')
  assert.equal(first[0].mode, 'new')
  const firstTurn = JSON.parse(text(first))
  assert.equal(firstTurn.turn, 1)
  assert.equal(firstTurn.resume, null)
  assert.equal(firstTurn.model, 'fixture-one')
  assert.equal(firstTurn.effort, 'medium')
  const location = await registry.locate(identity)
  const binding = await registry.read(location)
  assert.equal(binding.id, 'fixture-native')
  assert.equal(binding.lastStatus, 'settled')
  assert.equal(binding.turnCount, 1)

  const second = await dispatch('two')
  assert.equal(second[0].mode, 'reuse')
  assert.equal(second[0].sessionId, binding.id)
  const secondTurn = JSON.parse(text(second))
  assert.equal(secondTurn.pid, firstTurn.pid)
  assert.equal(secondTurn.turn, 2)

  dispatcher.close()
  dispatcher = new OrchestratorDispatcher(registry, [adapter])
  const third = await dispatch('three')
  assert.equal(third[0].mode, 'resume')
  assert.equal(third[0].sessionId, binding.id)
  const resumed = JSON.parse(text(third))
  assert.notEqual(resumed.pid, firstTurn.pid)
  assert.equal(resumed.resume, binding.id)

  const fourth = JSON.parse(text(await dispatch('four', 'fixture-two')))
  assert.notEqual(fourth.pid, resumed.pid)
  assert.equal(fourth.model, 'fixture-two')
  assert.equal(fourth.resume, binding.id)
  const fifth = JSON.parse(text(await dispatch('five', 'fixture-two', 'xhigh')))
  assert.notEqual(fifth.pid, fourth.pid)
  assert.equal(fifth.model, fourth.model)
  assert.equal(fifth.effort, 'xhigh')
  assert.equal(fifth.resume, binding.id)
  assert.equal((await registry.read(location)).turnCount, 5)
})

test('思考、工具和正文按顺序输出，完整帧仅补齐未发送的正文', async t => {
  const persisted = []
  const { worker, opened } = await setup(t, {}, { persist: id => persisted.push(id) })
  assert.ok(worker instanceof WorkBuddyWorker)
  assert.deepEqual(opened, { mode: 'new', sessionId: undefined })
  assert.deepEqual(persisted, [])
  const approvals = []
  const chunks = await run(worker, 'stream', { approve: (tool, approvalSignal) => {
    assert.equal(approvalSignal.aborted, false)
    approvals.push(tool)
    return true
  } })
  assert.deepEqual(persisted, ['fixture-native'])
  assert.equal(worker.id, 'fixture-native')
  assert.deepEqual(approvals, [{
    title: 'Read', toolCallId: 'call-1', rawInput: { path: '/tmp/example' }, locations: [{ path: '/tmp/example' }],
  }])
  assert.deepEqual(chunks, [
    { type: 'reasoning', text: '思考' },
    { type: 'reasoning', text: '\n[工具] Read (in_progress)\n' },
    { type: 'reasoning', text: '\n[工具] Read (completed)\n' },
    { type: 'text', text: '回' },
    { type: 'text', text: '复' },
    { type: 'text', text: '。' },
    { type: 'text', text: '允许' },
  ])
  assert.equal(text(await run(worker, 'permission', { approve: () => false })), '回复。拒绝')
  assert.equal(text(await run(worker, 'permission')), '回复。拒绝')
  assert.equal(text(await run(worker, 'result only')), '仅最终正文')
  assert.deepEqual(persisted, ['fixture-native'])
})

test('AbortSignal 取消活动轮次，并阻止向已关闭的进程发送新消息', async t => {
  const { worker } = await setup(t)
  const { pid } = JSON.parse(text(await run(worker, 'inspect')))
  const controller = new AbortController()
  const turn = adapter.runTurn(worker, { content: 'wait', signal: controller.signal })
  assert.deepEqual((await turn.next()).value, { type: 'reasoning', text: '等待取消' })
  controller.abort()
  await assert.rejects(turn.next(), /取消|abort/i)
  assert.equal(worker.dead, true)
  await assert.rejects(run(worker, 'inspect'), /已关闭/)
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      assert.equal(error.code, 'ESRCH')
      return
    }
    await delay(20)
  }
  assert.fail('已取消的 WorkBuddy 进程仍在运行')
})

test('CLI 撤回权限请求时中止审批回调', async t => {
  const { worker } = await setup(t, { turnTimeoutMs: 3000 })
  const controller = new AbortController()
  const runUntilCancelled = run(worker, 'cancel permission', {
    signal: controller.signal,
    approve: (_tool, approvalSignal) => new Promise(resolve => {
      approvalSignal.addEventListener('abort', () => {
        resolve(true)
        controller.abort()
      }, { once: true })
    }),
  })
  await assert.rejects(runUntilCancelled, /取消|abort/i)
})

test('超时、协议错误、结果错误和异常退出透出诊断', async t => {
  const silent = await setup(t, { turnTimeoutMs: 200 })
  await assert.rejects(run(silent.worker, 'silent'), /任务超时/)
  assert.equal(silent.worker.dead, true)

  const unsupported = await setup(t)
  await assert.rejects(run(unsupported.worker, 'protocol error'), /协议错误.*本地初始化失败/)

  const failed = await setup(t)
  await assert.rejects(run(failed.worker, 'fail'), /任务失败.*任务出错/)

  const exited = await setup(t)
  await assert.rejects(run(exited.worker, 'exit'), /完成前退出：2[\s\S]*fixture stderr detail/)
  assert.equal(exited.worker.stderrSummary(), 'fixture stderr detail')
})

test('CLI 返回登录错误或在 stderr 提示未登录时，在诊断末尾附上中文指引', async t => {
  const hint = '（请在终端运行 codebuddy 并执行 /login 完成登录，或检查插件设置中的 WorkBuddy CLI 路径）'
  for (const input of ['auth error', 'auth exit']) {
    const { worker } = await setup(t)
    await assert.rejects(run(worker, input), error => {
      assert.match(error.message, /Authentication required/)
      assert.ok(error.message.endsWith(hint))
      return true
    })
  }
})
