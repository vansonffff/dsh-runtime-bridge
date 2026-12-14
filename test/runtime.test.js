import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { ModelCatalog, Worker, environment, listModels } from '../lib/acp.js'
import { blocks, formatApprovalDetail, parseSharedSkills, selectLatestUserMessage } from '../lib/index.js'
import { Runtime } from '../lib/runtime.js'

test('selectLatestUserMessage 跳过上下文注入消息锁定真实用户提问', () => {
  const realUser = { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '这是一个测试，回复你好。' }] }
  const injected = { id: 'ctx-1', role: 'user', source: { kind: 'dsh-mnemon', form: 'snapshot' }, content: [{ type: 'text', text: 'MNEMON RUNTIME MEMORY SNAPSHOT' }] }
  const messages = [
    { id: 's-1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] },
    realUser,
    injected,
  ]
  assert.equal(selectLatestUserMessage(messages), realUser)
  assert.equal(selectLatestUserMessage([injected]), undefined)
  const legacyUser = { id: 'u-2', role: 'user', content: 'legacy' }
  assert.equal(selectLatestUserMessage([legacyUser]), legacyUser)
})

test('代理环境变量构建与清空直连行为', () => {
  const prev = process.env.HTTPS_PROXY
  const prevNoProxy = process.env.NO_PROXY
  const prevNoProxyLower = process.env.no_proxy
  delete process.env.NO_PROXY
  delete process.env.no_proxy
  process.env.HTTPS_PROXY = 'http://127.0.0.1:9999'
  try {
    const withExplicit = environment({ proxyUrl: 'http://127.0.0.1:7897' })
    assert.equal(withExplicit.HTTPS_PROXY, 'http://127.0.0.1:7897')
    assert.equal(withExplicit.https_proxy, 'http://127.0.0.1:7897')
    assert.equal(withExplicit.HTTP_PROXY, 'http://127.0.0.1:7897')
    assert.equal(withExplicit.NO_PROXY, 'localhost,127.0.0.1,::1')

    const direct = environment({ proxyUrl: '' })
    assert.equal(direct.HTTPS_PROXY, undefined)
    assert.equal(direct.HTTP_PROXY, undefined)
    assert.equal(direct.https_proxy, undefined)

    const inherited = environment({})
    assert.equal(inherited.HTTPS_PROXY, 'http://127.0.0.1:9999')
  } finally {
    if (prev === undefined) delete process.env.HTTPS_PROXY
    else process.env.HTTPS_PROXY = prev
    if (prevNoProxy === undefined) delete process.env.NO_PROXY
    else process.env.NO_PROXY = prevNoProxy
    if (prevNoProxyLower === undefined) delete process.env.no_proxy
    else process.env.no_proxy = prevNoProxyLower
  }
})

test('ModelCatalog 缓存、并发去重、配置切换失效与失败回退', async () => {
  let calls = 0
  let failNext = false
  const catalog = new ModelCatalog(async opts => {
    calls += 1
    if (failNext) throw new Error('network error')
    return [{
      provider: 'agy-runtime', id: 'm-' + opts.proxyUrl, name: 'Model ' + opts.proxyUrl,
      context: { contextWindow: 400000 },
      reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
    }]
  }, 60_000)

  const [a, b] = await Promise.all([
    catalog.list({ proxyUrl: 'p1' }),
    catalog.list({ proxyUrl: 'p1' }),
  ])
  assert.equal(calls, 1)
  assert.deepEqual(a, b)
  assert.equal(catalog.findName('m-p1'), 'Model p1')
  assert.deepEqual(catalog.find('m-p1'), a[0])
  assert.equal(catalog.find('m-p1', { proxyUrl: 'p2' }), undefined)

  const c = await catalog.list({ proxyUrl: 'p2' })
  assert.equal(calls, 2)
  assert.equal(c[0].id, 'm-p2')

  catalog.invalidate()
  assert.equal(catalog.find('m-p1'), undefined)
  failNext = true
  await assert.rejects(catalog.list({ proxyUrl: 'p1' }), /network error/)
})

test('会话生命周期标识（new / reuse / resume / reset）、首轮防重读与重试保护', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-runtime-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const other = join(root, 'workspace')
  await mkdir(other)

  const calls = []
  let ids = 0
  let failOnce = false
  const spawn = async cwd => ({
    async open(_, binding, systemAppend, signal, persist) {
      assert.match(systemAppend, /AGENTS\.md/)
      this.id = binding?.id ?? 'native-' + (++ids)
      if (!binding) await persist(this.id)
      const mode = binding ? 'resume' : 'new'
      calls.push([mode, this.id, cwd])
      return { mode, sessionId: this.id }
    },
    async select(model) { this.model = model },
    async request(method, { prompt }) {
      assert.equal(method, 'session/prompt')
      if (failOnce) {
        failOnce = false
        throw new Error('transient failure')
      }
      calls.push(['send', this.id, this.model, prompt.map(p => p.text)])
      this.turn.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'checking...' } })
      this.turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } })
      return { stopReason: 'end_turn' }
    },
    close() {},
  })

  const create = () => new Runtime(join(root, 'store'), spawn)
  let runtime = create()
  const turn = (id, workspace = root, model = 'model-a') =>
    Array.fromAsync(runtime.run({
      sessionId: 'test',
      workspace,
      model,
      message: { role: 'user', id, content: id },
      signal: new AbortController().signal,
    }))

  const r1 = await turn('one')
  assert.equal(r1[0].type, 'session')
  assert.equal(r1[0].mode, 'new')
  assert.equal(r1[0].turnCount, 1)

  // 已完成消息拒绝重复投递
  await assert.rejects(turn('one'), /阻止重复投递/)

  // 同一进程连续追问走 reuse，不重复拼接引导提示
  const r2 = await turn('two', root, 'model-b')
  assert.equal(r2[0].mode, 'reuse')
  assert.equal(r2[0].turnCount, 2)

  // 中途失败后同 message.id 允许重试，且重启 worker 后走 session/resume
  failOnce = true
  await assert.rejects(turn('retry-msg'), /transient failure/)
  const rRetry = await turn('retry-msg')
  assert.equal(rRetry[0].mode, 'resume')
  assert.equal(rRetry.find(e => e.type === 'text')?.text, 'OK')

  // 模拟重启宿主后再次发消息：走 session/resume 且附带 nudge
  runtime.close()
  runtime = create()
  const r3 = await turn('three')
  assert.equal(r3[0].mode, 'resume')
  assert.equal(r3[0].turnCount, 4)

  const statusBeforeReset = await runtime.inspect('test', root)
  assert.equal(statusBeforeReset.bound, true)
  assert.equal(statusBeforeReset.sessionId, 'native-1')
  assert.equal(statusBeforeReset.turnCount, 4)

  // /agy-new 重置后下一次走 session/new
  const resetRes = await runtime.reset('test', root)
  assert.equal(resetRes.cleared, true)
  const r4 = await turn('four')
  assert.equal(r4[0].mode, 'new')
  assert.equal(r4[0].turnCount, 1)

  // 不同工作区完全隔离
  const r5 = await turn('five', other)
  assert.equal(r5[0].mode, 'new')

  assert.deepEqual(
    calls.filter(row => row[0] !== 'send').map(row => row.slice(0, 2)),
    [['new', 'native-1'], ['resume', 'native-1'], ['resume', 'native-1'], ['new', 'native-2'], ['new', 'native-3']],
  )
  const sends = calls.filter(row => row[0] === 'send')
  assert.deepEqual(sends[0][3], ['one'])
  assert.deepEqual(sends[1][3], ['two'])
  assert.deepEqual(sends[2][3], ['retry-msg'])
  assert.deepEqual(sends[3][3], ['three'])
  runtime.close()
})

test('真实 stdio 管道、双块流组装、工具进度、脱敏审批与取消恢复', async t => {
  const binary = fileURLToPath(new URL('./fixture-agy', import.meta.url))
  const root = await mkdtemp(join(tmpdir(), 'agy-stdio-test-'))
  const runtime = new Runtime(join(root, 'store'), (cwd, opts) => new Worker(binary, cwd, opts))
  t.after(async () => { runtime.close(); await rm(root, { recursive: true, force: true }) })

  // 验证 listModels 走代理环境变量参数
  const models = await listModels({ command: binary, proxyUrl: 'http://127.0.0.1:7897' })
  assert.equal(models.length, 2)

  let lastTool
  let approved = false
  const runChunks = (id, model, signal = AbortSignal.timeout(5000), runtimeOptions = {}) =>
    Array.fromAsync(blocks(runtime.run({
      sessionId: 'fixture',
      workspace: root,
      model: 'fixture-' + model,
      message: { id, content: id },
      runtimeOptions,
      signal,
      approve: async tool => {
        lastTool = tool
        return approved
      },
    })))

  const firstChunks = await runChunks('first', 'low')
  const firstReasoning = firstChunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
  const firstText = firstChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.match(firstReasoning, /\[AGY CLI · 新建会话 session\/new · #fixture-/)
  assert.match(firstReasoning, /thinking\.\.\./)
  assert.match(firstReasoning, /\[工具\] read_file AGENTS\.md/)
  assert.equal(firstText, 'low/cancelled/mode=auto/custom=true')

  // 验证审批详情去重、过滤噪声字段与敏感字段脱敏
  const detail = formatApprovalDetail(lastTool)
  assert.match(detail, /ls -la/)
  assert.equal(detail.indexOf('ls -la'), detail.lastIndexOf('ls -la'), '不应重复展示相同命令行')
  assert.match(detail, /List workspace directory contents/)
  assert.match(detail, /\/tmp\/sample\.txt/)
  assert.equal(detail.includes('WaitMsBeforeAsync'), false)
  assert.equal(detail.includes('should-redact'), false)

  approved = true
  const secondChunks = await runChunks('second', 'high')
  const secondReasoning = secondChunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
  const secondText = secondChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.match(secondReasoning, /\[AGY CLI · 延续会话 · #fixture-/)
  assert.equal(secondText, 'high/selected/mode=auto/custom=true')

  // 切换执行模式为 default 时应重启 worker 并协商到 mode=default
  const modeSwitchChunks = await runChunks('mode-default', 'high', AbortSignal.timeout(5000), { mode: 'default' })
  assert.equal(modeSwitchChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'high/selected/mode=default/custom=true')
  const modeBackChunks = await runChunks('mode-auto', 'high', AbortSignal.timeout(5000), { mode: 'auto' })
  assert.equal(modeBackChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'high/selected/mode=auto/custom=true')

  // 取消后可重新运行（走 session/resume）
  const controller = new AbortController()
  const waiting = runChunks('wait', 'low', controller.signal)
  await new Promise(resolve => setTimeout(resolve, 80))
  await assert.rejects(runChunks('concurrent', 'high'), /正在执行/)
  controller.abort()
  await assert.rejects(waiting)

  const afterCancelChunks = await runChunks('after-cancel', 'high')
  const afterReasoning = afterCancelChunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
  assert.match(afterReasoning, /\[AGY CLI · 恢复老会话 session\/resume/)
})

test('sharedSkills 列表解析兼容字符串与数组', () => {
  assert.deepEqual(parseSharedSkills('a, b，c\nd'), ['a', 'b', 'c', 'd'])
  assert.deepEqual(parseSharedSkills([' a ', '', 'b']), ['a', 'b'])
})
