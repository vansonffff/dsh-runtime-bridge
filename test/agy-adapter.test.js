import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import * as plugin from 'dsh-runtime-bridge'

test('Cordis 插件入口保留 AGY 模型、审批、会话命令与卸载行为', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-bridge-host-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(root, { recursive: true, force: true })
  })

  const ctx = new Context()
  const runtime = await ctx.plugin(LlmRuntime)
  t.after(() => runtime.dispose())
  const agent = { session: { id: 'dsh-entry-test' } }
  const commands = new Map()
  const approvals = []
  ctx.provide('agents', new Map([[agent.session.id, agent]]))
  ctx.provide('workingDirectory', { ensure: async () => root })
  ctx.provide('commands', {
    register(command) {
      commands.set(command.name, command.handler)
      return () => commands.delete(command.name)
    },
  })
  ctx.provide('approval', {
    async request(approval) {
      approvals.push(approval)
      return 'allowed-once'
    },
  })

  const fiber = await ctx.plugin(plugin, {
    command: fileURLToPath(new URL('./fixture-agy', import.meta.url)),
    proxyUrl: 'http://127.0.0.1:9999',
    mode: 'default',
    includeDefaultCustomizations: false,
    agy: { proxyUrl: '' },
    codex: { enabled: false },
    workbuddy: { enabled: false },
  })
  t.after(() => fiber.dispose())
  const provider = 'agy-runtime'
  assert.equal(ctx.llm.listProviders().find(({ id }) => id === provider)?.name, 'AGY CLI Runtime')
  assert.deepEqual((await ctx.llm.listModels(provider)).map(model => model.id), ['fixture-high', 'fixture-low'])
  assert.match((await commands.get('agy-status')({ agent })).text, /尚未绑定/)

  const run = id => Array.fromAsync(ctx.llm.stream({
    provider,
    sessionId: agent.session.id,
    model: 'fixture-high',
    messages: [{ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: id }] }],
  }))
  const first = await run('first')
  assert.match(first.find(chunk => chunk.type === 'reasoning-delta').text, /新建会话 session\/new/)
  assert.equal(first.find(chunk => chunk.type === 'text-delta').text, 'high/selected/mode=default/custom=false')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].toolName, 'agy_runtime')
  assert.match(approvals[0].reason, /\[REDACTED\]/)
  assert.match((await commands.get('agy-status')({ agent })).text, /已执行轮次：1/)
  assert.match((await commands.get('agy-new')({ agent })).text, /已解除旧 AGY 会话绑定/)
  const second = await run('second')
  assert.match(second.find(chunk => chunk.type === 'reasoning-delta').text, /新建会话 session\/new/)

  await fiber.dispose()
  assert.deepEqual(ctx.llm.listProviders(), [])
  assert.equal(commands.size, 0)
})
