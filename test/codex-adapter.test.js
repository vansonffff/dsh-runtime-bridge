import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CodexAdapter, CodexWorker, DEFAULT_MODE, DEFAULT_PROXY_URL, VALID_MODES, executable, listModels,
} from '../lib/adapters/codex.js'
import { resolveImageContent } from '../lib/index.js'
import { OrchestratorDispatcher } from '../lib/orchestrator/dispatcher.js'
import { SessionRegistry } from '../lib/orchestrator/session-registry.js'

const command = fileURLToPath(new URL('./fixture-codex', import.meta.url))

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'codex-adapter-'))
  const workspace = await realpath(root)
  const adapter = new CodexAdapter()
  const workers = []
  const spawn = adapter.spawn.bind(adapter)
  adapter.spawn = async (...args) => {
    const worker = await spawn(...args)
    workers.push(worker)
    return worker
  }
  const registry = new SessionRegistry(join(workspace, 'registry'))
  const dispatcher = new OrchestratorDispatcher(registry, [adapter])
  t.after(async () => {
    dispatcher.close()
    await Promise.all(workers.map(worker => {
      const closed = worker.child.exitCode !== null || worker.child.signalCode !== null
        ? Promise.resolve()
        : once(worker.child, 'close')
      worker.close()
      return closed
    }))
    await rm(root, { recursive: true, force: true })
  })
  const identity = { runtimeId: 'codex', sessionId: 'dsh-session', workspace }
  const runtimeOptions = { command }
  const wire = async () => (await readFile(join(workspace, 'fixture-codex-wire.jsonl'), 'utf8'))
    .trim().split('\n').map(line => JSON.parse(line))
  const run = (id, content, overrides) => Array.fromAsync(dispatcher.runTurn({
    ...identity, message: { id, content }, runtimeOptions, instructions: '项目指令',
    injectProjectGuidance: false, ...overrides,
  }))
  return { adapter, dispatcher, identity, run, wire, workers }
}

test('模型发现完成双向握手、分页，并保留原生 slug 和 effort', { timeout: 5000 }, async () => {
  assert.equal(await executable(command), command)
  await assert.rejects(executable(command + '-missing'), /配置的 Codex CLI 路径不可执行/)
  const models = await listModels({ command })
  assert.deepEqual(models.map(({ id, name, displayName, provider }) => [id, name, displayName, provider]), [
    ['fixture-sol', 'Fixture Sol', 'Fixture Sol', 'codex-runtime'],
    ['fixture-astra', 'Fixture Astra', 'Fixture Astra', 'codex-runtime'],
  ])
  assert.equal(models[0].defaultReasoningEffort, 'medium')
  assert.deepEqual(models[0].reasoning, {
    efforts: [
      { id: 'low', name: 'Low', description: 'Fast' },
      { id: 'medium', name: 'Medium', description: 'Balanced' },
      { id: 'high', name: 'High', description: 'Deep' },
      { id: 'xhigh', name: 'XHigh', description: 'Deeper' },
      { id: 'ultra', name: 'Ultra', description: 'Deepest' },
    ],
    defaultEffort: 'medium',
  })
  await assert.rejects(listModels({ command, timeoutMs: 1 }), /获取 Codex 模型超时/)
})

test('调度器持久化线程 ID、热复用且切换模型，重启 worker 后恢复', { timeout: 5000 }, async t => {
  const { adapter, dispatcher, run, identity, wire, workers } = await setup(t)
  assert.equal(adapter.id, 'codex')
  assert.equal(adapter.provider, 'codex-runtime')
  assert.equal(adapter.displayName, 'Codex CLI')
  assert.equal(DEFAULT_MODE, 'auto')
  assert.deepEqual(VALID_MODES, ['auto', 'accept-edits', 'default'])

  const first = await run('a', 'normal', { model: 'fixture-sol:high' })
  assert.ok(workers[0] instanceof CodexWorker)
  assert.deepEqual(first.map(event => event.type), ['session', 'reasoning', 'text'])
  assert.equal(first[0].mode, 'new')
  assert.equal(first[0].sessionId, 'fixture-thread')
  assert.equal(first.at(-1).text, 'fixture-sol/high')
  assert.equal((await dispatcher.inspect(identity)).lastStatus, 'settled')

  const second = await run('b', 'normal', { model: 'fixture-astra', reasoningEffort: 'xhigh' })
  assert.equal(second[0].mode, 'reuse')
  assert.equal(second.at(-1).text, 'fixture-astra/xhigh')
  assert.equal(workers.length, 1)

  dispatcher.release(identity.sessionId)
  const third = await run('c', 'normal', { model: 'fixture-astra' })
  assert.equal(third[0].mode, 'resume')
  assert.equal(third[0].turnCount, 3)
  assert.equal(workers.length, 2)
  const rows = await wire()
  assert.deepEqual(rows.map(row => row.method), ['thread/start', 'turn/start', 'turn/start', 'thread/resume', 'turn/start'])
  assert.equal(rows[0].pid, rows[2].pid)
  assert.equal(rows[2].params.effort, 'xhigh')
  assert.deepEqual(rows[0].proxies, Array(6).fill(DEFAULT_PROXY_URL))
  assert.equal(rows[0].params.developerInstructions, '项目指令')
  assert.equal(rows[0].params.approvalPolicy, 'never')
  assert.equal(rows[0].params.sandbox, 'workspace-write')
  assert.equal(rows[3].params.threadId, 'fixture-thread')
  assert.equal(rows[3].params.developerInstructions, '项目指令')
  assert.deepEqual(rows[4].params, {
    threadId: 'fixture-thread', input: [{ type: 'text', text: 'normal' }], model: 'fixture-astra',
  })
})

test('执行模式按 schema 映射，空代理清除所有代理变量', { timeout: 5000 }, async t => {
  const { run, wire } = await setup(t)
  for (const [mode, sandbox] of [['accept-edits', true], ['auto', false], ['default', false]]) {
    await run(mode, 'normal', { runtimeOptions: { command, mode, sandbox, proxyUrl: '' } })
  }
  const rows = (await wire()).filter(row => row.method.startsWith('thread/'))
  assert.deepEqual(rows.map(row => [row.params.sandbox, row.params.approvalPolicy]), [
    ['workspace-write', 'never'], ['danger-full-access', 'never'], ['read-only', 'untrusted'],
  ])
  for (const row of rows) assert.deepEqual(row.proxies, Array(6).fill(null))
})

test('app-server 通过配置覆盖接收技能根目录与 Magpie，地址变化后恢复线程', async t => {
  const { run, wire } = await setup(t)
  // 只有真实目录能进 Codex 的可写根：非目录（app.asar 内部路径此类）会让 Seatbelt 启动失败。
  const root = await mkdtemp(join(tmpdir(), 'codex-adddirs-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const skillDir = join(root, 'skills')
  const filePath = join(root, 'not-a-dir.txt')
  await mkdir(skillDir)
  await writeFile(filePath, 'x')
  const addDirs = [skillDir, filePath, 'relative', skillDir]
  const url = 'http://127.0.0.1:3425/mcp/magpie/hub'
  const options = { addDirs, mcpHubUrl: url }
  assert.equal((await run('a', 'normal', options))[0].mode, 'new')
  assert.equal((await run('b', 'normal', options))[0].mode, 'reuse')
  assert.equal((await run('c', 'normal', { ...options, mcpHubUrl: ' ' }))[0].mode, 'resume')
  assert.equal((await run('d', 'normal', { mcpHubUrl: '' }))[0].mode, 'resume')
  const threads = (await wire()).filter(row => row.method.startsWith('thread/'))
  const dirs = ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([skillDir])}`]
  assert.deepEqual(threads.map(row => row.args), [
    [...dirs, '-c', `mcp_servers.magpie.url=${JSON.stringify(url)}`, 'app-server', '--stdio'],
    [...dirs, 'app-server', '--stdio'],
    ['app-server', '--stdio'],
  ])
  assert.equal(threads[1].params.threadId, threads[2].params.threadId)
})

test('流式映射两类推理、工具与正文，桥接接受、拒绝和本轮权限', { timeout: 5000 }, async t => {
  const { run } = await setup(t)
  const approvals = []
  const events = await run('approvals', 'approval', {
    model: 'fixture-sol:high',
    approve(tool, signal) {
      assert.equal(signal.aborted, false)
      approvals.push(tool)
      return tool.rawInput.command === 'ls -la' || tool.title === 'Codex 授予本轮权限' || tool.kind === 'mcpServer/elicitation/request'
    },
  })
  assert.deepEqual(approvals.map(tool => tool.title), ['Codex 执行命令', 'Codex 修改文件', 'Codex 授予本轮权限', 'Codex 调用 MCP 工具 · magpie'])
  assert.equal(approvals[0].rawInput.command, 'ls -la')
  assert.equal(approvals[1].locations.length, 1)
  assert.deepEqual(events.slice(1), [
    { type: 'reasoning', text: '推理摘要' },
    { type: 'reasoning', text: '推理正文' },
    { type: 'reasoning', text: '\n[工具] ls -la (inProgress)\n' },
    { type: 'reasoning', text: '\n[工具] ls -la (completed)\n' },
    { type: 'text', text: 'fixture-sol/high/accept/decline/allow-turn/mcp-accept' },
  ])
})

test('取消待审批的轮次会中断原生任务、结束子进程并保留线程绑定', { timeout: 5000 }, async t => {
  const { run, dispatcher, identity, wire, workers } = await setup(t)
  const controller = new AbortController()
  let approvalSignal
  await assert.rejects(run('cancel', 'cancel', {
    signal: controller.signal,
    approve(tool, signal) {
      approvalSignal = signal
      controller.abort()
      return true
    },
  }), /取消|Abort/i)
  assert.equal(approvalSignal.aborted, true)
  if (workers[0].child.exitCode === null && workers[0].child.signalCode === null) await once(workers[0].child, 'close')
  const rows = await wire()
  assert.deepEqual(rows.at(-1), { method: 'turn/interrupt', params: { threadId: 'fixture-thread', turnId: 'turn-1' } })
  assert.equal((await dispatcher.inspect(identity)).lastStatus, 'cancelled')
  assert.equal((await run('after-cancel', 'normal'))[0].mode, 'resume')
})

test('在 turn/start 响应前取消时仍发送正确的 turn/interrupt', { timeout: 5000 }, async t => {
  const { run, wire, workers } = await setup(t)
  const controller = new AbortController()
  const result = assert.rejects(run('early', 'early-cancel', { signal: controller.signal }), /取消|Abort/i)
  const timer = AbortSignal.timeout(2000)
  while (!(await wire().catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })).some(row => row.method === 'turn/start')) await delay(5, undefined, { signal: timer })
  controller.abort()
  await result
  if (workers[0].child.exitCode === null && workers[0].child.signalCode === null) await once(workers[0].child, 'close')
  assert.equal((await wire()).at(-1).method, 'turn/interrupt')
})

test('失败通知和异常退出的 stderr 通过调度器透出', { timeout: 5000 }, async t => {
  const { run, dispatcher, identity } = await setup(t)
  await assert.rejects(run('fail', 'fail'), /模型拒绝执行[\s\S]*\[Codex stderr\][\s\S]*execution failed/)
  assert.equal((await dispatcher.inspect(identity)).lastStatus, 'failed')
  await assert.rejects(run('crash', 'crash'), /app-server 已退出（9）[\s\S]*\[Codex stderr\][\s\S]*process exited unexpectedly/)
})

test('Codex 模型宣告图片输入模态，并支持将 DSH ImageBlock 转为 localImage / data URL 转发', { timeout: 5000 }, async t => {
  const models = await listModels({ command, proxyUrl: '' })
  assert.ok(models.length > 0)
  for (const item of models) {
    assert.deepEqual(item.inputModalities, ['text', 'image'])
  }

  const { identity, run, wire } = await setup(t)
  const localImg = join(identity.workspace, 'sample.png')
  await writeFile(localImg, Buffer.from([137, 80, 78, 71]))

  // 1) 优先使用宿主 imageHostPath 生成 localImage；2) 无本地路径时回退 readImage 生成 data URL；3) offloaded 降级为文本
  const ctx = {
    get(service) {
      if (service !== 'attachments') return undefined
      return {
        imageHostPath(ref) {
          return ref.attachmentId === 'sha256:local' ? localImg : undefined
        },
        async readImage(ref) {
          return { data: Uint8Array.from([1, 2, 3]), attachment: { ...ref, mediaType: 'image/webp' } }
        },
      }
    },
  }
  const resolved = await resolveImageContent(ctx, [
    { type: 'text', text: '请看这两张图' },
    { type: 'image', attachment: { attachmentId: 'sha256:local', mediaType: 'image/png', bytes: 4, width: 1, height: 1 } },
    { type: 'image', attachment: { attachmentId: 'sha256:mem', mediaType: 'image/webp', bytes: 3, width: 1, height: 1 } },
    { type: 'image', offloaded: true, attachment: { attachmentId: 'sha256:off', mediaType: 'image/png', bytes: 4, width: 1, height: 1 } },
  ])
  assert.deepEqual(resolved, [
    { type: 'text', text: '请看这两张图' },
    { type: 'localImage', path: localImg },
    { type: 'image', url: 'data:image/webp;base64,AQID' },
    { type: 'text', text: '[图片已按上下文上限省略]' },
  ])

  await run('img-turn', resolved)
  const turnStart = (await wire()).find(row => row.method === 'turn/start')
  assert.deepEqual(turnStart.params.input, [
    { type: 'text', text: '请看这两张图' },
    { type: 'localImage', path: localImg },
    { type: 'image', url: 'data:image/webp;base64,AQID' },
    { type: 'text', text: '[图片已按上下文上限省略]' },
  ])
})
