import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import * as plugin from 'dsh-runtime-bridge'
import { AgyAdapter, Worker } from '../lib/adapters/agy.js'

test('AGY 合并混合命名的变体，按原始 ID 精确选择并兼容历史别名', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-catalog-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const command = join(root, 'agy')
  await writeFile(command, `#!/bin/sh
printf '%s\\n' 'gemini-4-neon-xhigh	Gemini 4 Neon (XHigh)' 'neon-native-l	Gemini 4 Neon (Low)' 'gemini-4-neon-high	Gemini 4 Neon (High)' 'gemini-4-neon-medium	Gemini 4 Neon (Medium)' 'independent	Independent'
`, { mode: 0o700 })
  const adapter = new AgyAdapter()
  const models = await adapter.listModels({ command })
  const [neon, independent] = models
  assert.deepEqual(models.map(item => item.id), ['gemini-4-neon', 'independent'])
  assert.equal(neon.name, 'Gemini 4 Neon')
  assert.deepEqual(neon.reasoning, {
    efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' }, { id: 'xhigh', name: 'XHigh' }],
    defaultEffort: 'high',
  })
  assert.equal(independent.reasoning, undefined)
  const calls = []
  const worker = {
    id: 'native', options: [],
    request: async (method, params) => { calls.push([method, params.modelId]) },
  }
  const signal = new AbortController().signal
  const select = (info, effort) => Worker.prototype.select.call(worker, adapter.modelForTurn(info.id, effort, info), signal)
  await select(neon, 'high')
  await select(neon, 'low')
  const legacy = adapter.resolveUnlistedModel('neon-native-l', models)
  assert.equal(legacy.reasoning.defaultEffort, 'low')
  await select(legacy, 'low')
  assert.deepEqual(calls, [['session/set_model', 'gemini-4-neon-high'], ['session/set_model', 'neon-native-l']])
})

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
  ctx.provide('typert', {})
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
  assert.deepEqual((await ctx.llm.listModels(provider)).map(model => model.id), ['fixture', 'fixture-chat'])
  assert.match((await commands.get('agy-status')({ agent })).text, /尚未绑定/)

  const run = (id, model, reasoningEffort) => Array.fromAsync(ctx.llm.stream({
    provider,
    sessionId: agent.session.id,
    model, reasoningEffort,
    messages: [{ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: id }] }],
  }))
  const first = await run('first', 'fixture', 'low')
  assert.match(first.find(chunk => chunk.type === 'reasoning-delta').text, /新建会话 session\/new/)
  assert.equal(first.find(chunk => chunk.type === 'text-delta').text, 'low/selected/mode=default/custom=false')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].toolName, 'agy_runtime')
  assert.match(approvals[0].reason, /\[REDACTED\]/)
  assert.match((await commands.get('agy-status')({ agent })).text, /已执行轮次：1/)
  assert.match((await commands.get('agy-new')({ agent })).text, /已解除旧 AGY 会话绑定/)
  const second = await run('second', 'fixture-high')
  assert.match(second.find(chunk => chunk.type === 'reasoning-delta').text, /新建会话 session\/new/)
  assert.equal(second.find(chunk => chunk.type === 'text-delta').text, 'high/selected/mode=default/custom=false')

  await fiber.dispose()
  assert.deepEqual(ctx.llm.listProviders(), [])
  assert.equal(commands.size, 0)
})
