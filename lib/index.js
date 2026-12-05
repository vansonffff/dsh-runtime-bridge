import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { z as schema } from 'zod'
import { LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { AgyAdapter, DEFAULT_MODE, DEFAULT_PROXY_URL, VALID_MODES } from './adapters/agy.js'
import { RUNTIME_DISPLAY_NAMES, RUNTIME_IDS, RUNTIME_PROVIDERS } from './adapters/base.js'
import { CodexAdapter } from './adapters/codex.js'
import { WorkBuddyAdapter } from './adapters/workbuddy.js'
import {
  catalog, DEFAULT_MCP_HUB_URL, discoverContextPaths, parseSharedSkills, SHARED_SKILLS_MODES,
} from './orchestrator/context-injector.js'
import { OrchestratorDispatcher } from './orchestrator/dispatcher.js'
import { blocks, deriveSessionTitle, formatApprovalDetail, selectLatestUserMessage } from './orchestrator/event-bridge.js'
import { ModelCatalog } from './orchestrator/model-catalog.js'
import { SessionRegistry } from './orchestrator/session-registry.js'

export { parseSharedSkills } from './orchestrator/context-injector.js'
export { blocks, formatApprovalDetail, selectLatestUserMessage } from './orchestrator/event-bridge.js'

export const name = 'dsh-runtime-bridge'
export const inject = ['llm', 'agents', 'workingDirectory']

export const RUNTIME_PROJECTION_KEY = 'dshRuntimeBridge'

const runtimeSchema = schema.enum(RUNTIME_IDS)
const projectionSchema = runtimeSchema.nullable()
const subtaskSchema = schema.strictObject({
  runtime: runtimeSchema,
  prompt: schema.string().refine(value => value.trim().length > 0, '请提供任务内容'),
  model: schema.string().trim().min(1).optional(),
  taskKey: schema.string().trim().min(1).optional(),
  fresh: schema.boolean().optional(),
})
const RUNTIME_USAGE = '用法：/runtime <agy|codex|workbuddy> <任务>'
const RESET_USAGE = '用法：/runtime-new [agy|codex|workbuddy|all]'

export function foldRuntime(state, event) {
  if (event.type !== 'assistant/message') return state
  const content = event.data?.message?.content
  const first = Array.isArray(content) && content.find(block => block?.type === 'reasoning' || block?.type === 'text')
  if (typeof first?.text !== 'string') return null
  return RUNTIME_IDS.find(id => first.text.startsWith('[' + RUNTIME_DISPLAY_NAMES[id] + ' ·')) ?? null
}

function runtimeConfig({ proxyUrl = DEFAULT_PROXY_URL, legacy = false } = {}) {
  const field = (schema, fallback) => (legacy ? schema : schema.default(fallback)).volatile()
  return z.object({
    enabled: z.boolean().default(true).volatile(),
    command: field(z.string(), ''),
    proxyUrl: field(z.string(), proxyUrl),
    mode: legacy ? z.union(VALID_MODES).volatile() : field(z.string(), DEFAULT_MODE),
    sandbox: field(z.boolean(), true),
    ...(legacy && { includeDefaultCustomizations: field(z.boolean(), true) }),
  })
}

export const Config = z.object({
  // AGY 的分组字段只在显式设置后覆盖旧值，兼容阶段 1 的扁平配置页。
  agy: runtimeConfig({ legacy: true }),
  codex: runtimeConfig(),
  workbuddy: runtimeConfig({ proxyUrl: '' }),
  proxyUrl: z.string().default(DEFAULT_PROXY_URL).volatile(),
  command: z.string().default('').volatile(),
  mode: z.union(VALID_MODES).default(DEFAULT_MODE).volatile(),
  includeDefaultCustomizations: z.boolean().default(true).volatile(),
  sandbox: z.boolean().default(true).volatile(),
  injectProjectGuidance: z.boolean().default(true).volatile(),
  enableRuntimeHandoff: z.boolean().default(true).volatile(),
  idleTimeoutMinutes: z.number().min(0).max(240).default(15).volatile(),
  sharedSkillsMode: z.union(SHARED_SKILLS_MODES).default('auto').volatile(),
  sharedSkills: z.string().default('').volatile(),
  mcpHubUrl: z.string().default(DEFAULT_MCP_HUB_URL).volatile(),
})

function readRef(value, fallback) {
  const resolved = value !== undefined && typeof value?.get === 'function' ? value.get() : value
  return resolved === undefined ? fallback : resolved
}

function resolveContextOptions(config) {
  return {
    injectProjectGuidance: readRef(config.injectProjectGuidance, true) !== false,
    sharedSkillsMode: readRef(config.sharedSkillsMode, 'auto'),
    sharedSkills: parseSharedSkills(readRef(config.sharedSkills, '')),
    mcpHubUrl: readRef(config.mcpHubUrl, DEFAULT_MCP_HUB_URL).trim(),
  }
}

export function resolveAgyOptions(config = {}) {
  const group = readRef(config.agy)
  const agy = (key, fallback) => readRef(group?.[key]) ?? readRef(config[key], fallback)
  return {
    enabled: readRef(group?.enabled, true) !== false,
    proxyUrl: String(agy('proxyUrl', DEFAULT_PROXY_URL) ?? '').trim(),
    command: String(agy('command', '') ?? '').trim(),
    mode: String(agy('mode', DEFAULT_MODE) ?? DEFAULT_MODE),
    includeDefaultCustomizations: agy('includeDefaultCustomizations', true) !== false,
    sandbox: agy('sandbox', true) !== false,
    ...resolveContextOptions(config),
  }
}

function resolveRuntimeOptions(config, runtimeId) {
  if (runtimeId === 'agy') return resolveAgyOptions(config)
  const group = readRef(config[runtimeId])
  return {
    enabled: readRef(group?.enabled, true) !== false,
    command: readRef(group?.command, '').trim(),
    proxyUrl: readRef(group?.proxyUrl, runtimeId === 'workbuddy' ? '' : DEFAULT_PROXY_URL).trim(),
    mode: readRef(group?.mode, DEFAULT_MODE),
    sandbox: readRef(group?.sandbox, true) !== false,
    ...resolveContextOptions(config),
  }
}

function success(text) {
  return { kind: 'success', text }
}

function summarizeHubUrl(value) {
  if (!value) return '已关闭'
  const url = URL.parse(value)
  return url?.host ? url.origin + url.pathname : '地址格式无效'
}

export function apply(ctx, config = {}) {
  const root = process.env.DSH_HOME || join(homedir(), '.dsh')
  const adapters = [new AgyAdapter(), new CodexAdapter(), new WorkBuddyAdapter()]
  const handoffEnabled = () => readRef(config.enableRuntimeHandoff, true) !== false
  const idleTimeoutMinutes = () => readRef(config.idleTimeoutMinutes, 15)
  const dispatcher = new OrchestratorDispatcher(new SessionRegistry(join(root, name, 'sessions')), adapters, {
    idleTimeoutMs: idleTimeoutMinutes() * 60 * 1000,
  })
  const runtimeAdapters = new Map(adapters.map(adapter => [adapter.runtimeId, adapter]))
  const modelContext = item => {
    const raw = item?.context?.contextWindow ?? item?.contextWindow
    return { contextWindow: Number.isInteger(raw) && raw > 0 ? raw : 500000 }
  }
  const currentOptions = runtimeId => resolveRuntimeOptions(config, runtimeId)
  const catalogs = new Map(adapters.map(adapter => [
    adapter.runtimeId, new ModelCatalog(async options => {
      const items = await adapter.listModels(options)
      for (const item of items) item.context = modelContext(item)
      return items
    }),
  ]))
  const modelOptions = ({ command, proxyUrl }) => ({ command, proxyUrl })
  async function findModel(runtimeId, model, opts, signal) {
    if (model === undefined) return
    const catalog = catalogs.get(runtimeId)
    const options = modelOptions(opts)
    const cached = catalog.find(model, options)
    if (cached) return cached
    const items = opts.enabled ? await catalog.list(options, signal).catch(() => []) : []
    signal?.throwIfAborted()
    return items.find(item => item.id === model) ??
      runtimeAdapters.get(runtimeId).resolveUnlistedModel(model, items)
  }

  const enabledOptions = runtimeId => {
    const opts = currentOptions(runtimeId)
    if (!opts.enabled) throw new Error('Runtime 未启用：' + runtimeId)
    return opts
  }

  ctx.inject(['settings'], settingsCtx => {
    if (typeof settingsCtx.settings.configure === 'function') {
      settingsCtx.effect(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber))
    }
  })

  ctx.inject(['sessionProjections'], projCtx => {
    projCtx.effect(() => projCtx.sessionProjections.register({
      key: RUNTIME_PROJECTION_KEY,
      stateVersion: 1,
      stateSchema: projectionSchema,
      init: () => null,
      apply: foldRuntime,
      wire: { viewSchema: projectionSchema, view: state => state },
    }))
  })

  // Loader 会将热更新写入原有 volatile 引用，再向所属插件发送字段路径。
  const legacyFields = new Set(['proxyUrl', 'command', 'mode', 'sandbox', 'includeDefaultCustomizations'])
  const contextFields = new Set(['injectProjectGuidance', 'sharedSkillsMode', 'sharedSkills', 'mcpHubUrl'])
  ctx.on('loader/volatile-update', paths => {
    if (paths.some(([field]) => field === 'idleTimeoutMinutes')) {
      dispatcher.setIdleTimeoutMs(idleTimeoutMinutes() * 60 * 1000)
    }
    for (const runtimeId of RUNTIME_IDS) {
      if (paths.some(([field]) => field === runtimeId || contextFields.has(field)
          || (runtimeId === 'agy' && legacyFields.has(field)))) {
        catalogs.get(runtimeId).invalidate()
        ctx.emit('llm/models-updated', RUNTIME_PROVIDERS[runtimeId])
      }
    }
  })

  async function scopeFor(agent, signal = new AbortController().signal) {
    if (!agent?.session?.id) throw new Error('找不到当前 DSH 会话')
    const workspace = await ctx.workingDirectory.ensure(agent, signal)
    return { sessionId: agent.session.id, workspace }
  }

  async function turnOptions(agent, runtimeId, opts, signal, toolName) {
    const scope = await scopeFor(agent, signal)
    const { sharedSkillsMode, sharedSkills, injectProjectGuidance, mcpHubUrl, ...runtimeOptions } = opts
    const [{ instructions, addDirs }, contextPaths] = await Promise.all([
      catalog(ctx, agent, scope.workspace, { sharedSkillsMode, sharedSkills }, signal),
      injectProjectGuidance ? discoverContextPaths({ cwd: scope.workspace, dshHome: root }) : undefined,
    ])
    const approve = async (tool, peerSignal) => {
      const service = ctx.get('approval')
      if (!service) return false
      const result = await service.request({
        agent,
        signal: AbortSignal.any([signal, peerSignal, AbortSignal.timeout(300000)]),
        toolName,
        reason: formatApprovalDetail(tool),
      })
      return result === 'allowed-once'
    }
    return { ...scope, runtimeId, instructions, addDirs, injectProjectGuidance, contextPaths, mcpHubUrl, runtimeOptions, approve, signal }
  }

  for (const runtimeId of RUNTIME_IDS) {
    const provider = RUNTIME_PROVIDERS[runtimeId]
    const displayName = RUNTIME_DISPLAY_NAMES[runtimeId]
    const modelCatalog = catalogs.get(runtimeId)
    class Adapter extends LlmAdapter {
      providerInfo(id) { return { id, name: displayName + ' Runtime' } }
      providerRetryPolicy() { return resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, name) }
      async listModels() {
        const opts = currentOptions(runtimeId)
        if (!opts.enabled) return []
        return modelCatalog.list(modelOptions(opts))
      }
      async resolveModel(provider, model, signal) {
        const item = await findModel(runtimeId, model, currentOptions(runtimeId), signal)
        return {
          name: model,
          inputModalities: ['text'],
          ...item,
          provider,
          id: model,
          context: modelContext(item),
        }
      }
      async *stream(options) {
        const { sessionId, model, purpose, messages, reasoningEffort } = options
        const message = selectLatestUserMessage(messages)
        if (purpose === 'session-title') {
          const titleMessage = message ?? messages?.findLast(item => item?.role === 'user')
          yield* blocks([deriveSessionTitle(titleMessage, runtimeId)])
          return
        }
        if (purpose) throw new Error(displayName + ' 不处理辅助模型请求：' + purpose)
        if (!message) throw new Error('找不到当前用户输入消息')
        const opts = enabledOptions(runtimeId)
        const signal = options.signal ?? new AbortController().signal
        const agent = ctx.agents.get(sessionId)
        const turn = await turnOptions(agent, runtimeId, opts, signal, runtimeId + '_runtime')
        const modelInfo = runtimeId === 'agy' ? await findModel(runtimeId, model, opts, signal) : undefined
        yield* blocks(dispatcher.runTurn({
          ...turn, model, modelInfo, reasoningEffort, message, historyMessages: messages, enableRuntimeHandoff: handoffEnabled(),
        }))
      }
    }

    ctx.llm.registerAdapter([provider], new Adapter())
    ctx.effect(() => {
      let active = true
      const opts = currentOptions(runtimeId)
      if (opts.enabled) void modelCatalog.list(modelOptions(opts))
        .then(() => {
          if (active && currentOptions(runtimeId).enabled) ctx.emit('llm/models-updated', provider)
        })
        .catch(() => {})
      return () => { active = false }
    })
  }

  ctx.on('agent/disposed', ({ agent }) => dispatcher.release(agent.session.id))
  ctx.effect(() => () => dispatcher.close())

  async function executeSubtask(input, { agent, signal = new AbortController().signal } = {}) {
    const { runtime, prompt, taskKey, fresh, model } = subtaskSchema.parse(input)
    signal.throwIfAborted()
    const opts = enabledOptions(runtime)
    const turn = await turnOptions(agent, runtime, opts, signal, 'runtime_dispatch')
    const models = model ? [] : await catalogs.get(runtime).list(modelOptions(opts), signal).catch(() => [])
    signal.throwIfAborted()
    enabledOptions(runtime)
    const selected = model ?? models[0]?.id
    const modelInfo = runtime === 'agy' ? models[0] ?? await findModel(runtime, selected, opts, signal) : undefined
    return dispatcher.dispatchSubtask({ ...turn, taskKey, fresh, model: selected, modelInfo, prompt })
  }

  ctx.inject(['tools'], toolsCtx => {
    toolsCtx.effect(() => toolsCtx.tools.register({
      name: 'runtime_dispatch',
      description: '将文本子任务委派给 AGY、Codex 或 WorkBuddy CLI。taskKey 区分同一 DSH 会话内的独立子任务，fresh 重建该绑定。',
      parameters: {
        type: 'object',
        properties: {
          runtime: { type: 'string', enum: [...RUNTIME_IDS] },
          prompt: { type: 'string' },
          model: { type: 'string' },
          taskKey: { type: 'string' },
          fresh: { type: 'boolean' },
        },
        required: ['runtime', 'prompt'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: executeSubtask,
    }))
  })

  ctx.inject(['commands'], commandsCtx => {
    const status = async (invocation, runtimeId) => {
      const scope = await scopeFor(invocation.agent, invocation.signal)
      if (runtimeId === 'agy') {
        const row = await dispatcher.inspect({ ...scope, runtimeId })
        if (!row.bound) return success(`当前 DSH 会话尚未绑定 AGY 原生会话（工作区：${row.cwd}）。`)
        return success([
          `AGY 原生会话：#${row.sessionId.slice(0, 8)} (${row.sessionId})`,
          `已执行轮次：${row.turnCount}`,
          `子进程状态：${row.workerAlive ? '运行中（下次发消息将热复用）' : '未驻留（下次发消息将通过 session/resume 恢复）'}`,
          `最近状态：${row.lastStatus || '未知'}`,
          `工作区：${row.cwd}`,
        ].join('\n'))
      }
      const all = await dispatcher.inspectAll(scope)
      const { sharedSkillsMode, mcpHubUrl } = resolveContextOptions(config)
      const idleMinutes = idleTimeoutMinutes()
      return success(Object.entries(all).map(([id, row]) => {
        const label = RUNTIME_DISPLAY_NAMES[id] + (currentOptions(id).enabled ? '' : '（已停用）')
        const binding = row.bound ? '原生会话 ' + row.sessionId : '尚未绑定'
        return `${label}：${binding} · 已执行 ${row.turnCount ?? 0} 轮 · 子进程${row.workerAlive ? '运行中' : '未驻留'}`
      }).concat(
        '工作区：' + scope.workspace,
        'DSH 技能共享模式：' + sharedSkillsMode,
        '统一 MCP Hub（Magpie）：' + summarizeHubUrl(mcpHubUrl),
        '跨 Runtime 交接：' + (handoffEnabled() ? '开启' : '关闭'),
        '闲置子进程回收：' + (idleMinutes > 0 ? `${idleMinutes} 分钟` : '关闭'),
      ).join('\n'))
    }
    const reset = async (invocation, target, legacy = false) => {
      if (target !== 'all' && !RUNTIME_IDS.includes(target)) return { kind: 'error', text: RESET_USAGE }
      const scope = await scopeFor(invocation.agent, invocation.signal)
      const results = target === 'all'
        ? await dispatcher.resetAll(scope)
        : { [target]: await dispatcher.reset({ ...scope, runtimeId: target }) }
      if (legacy) return success(results.agy.cleared
        ? `已解除旧 AGY 会话绑定（#${results.agy.previousId.slice(0, 8)}）。下一条发往 AGY CLI Runtime 的消息将新建会话（session/new）。`
        : '当前对话本就没有已绑定的 AGY 会话，下一条消息将新建会话（session/new）。')
      return success(Object.entries(results).map(([id, result]) => {
        const label = RUNTIME_DISPLAY_NAMES[id]
        return `${label}：${result.cleared ? '已解除原生会话绑定' : '当前没有绑定'}，下次主对话将新建会话。`
      }).join('\n'))
    }

    const commands = [
      { name: 'runtime-status', description: '查看当前对话的三路 CLI 原生会话状态', handler: invocation => status(invocation) },
      { name: 'runtime-new', description: '重置当前对话的 CLI 主会话绑定', input: { hint: '[agy|codex|workbuddy|all]' },
        handler: invocation => reset(invocation, String(invocation.rawInput ?? '').trim() || 'all') },
      { name: 'runtime', description: '通过 runtime_dispatch 执行文本任务', input: { hint: '<agy|codex|workbuddy> <任务>' }, recordInput: true,
        async handler(invocation) {
          const task = String(invocation.rawInput ?? '').trim().match(/^(agy|codex|workbuddy)\s+([\s\S]+)$/u)
          if (!task) return { kind: 'error', text: RUNTIME_USAGE }
          // 宿主将命令结果持久化为当前会话的 command/done。
          try {
            const result = await executeSubtask({ runtime: task[1], prompt: task[2] }, invocation)
            return success(result.text || result.summary || '任务已完成。')
          } catch (error) {
            invocation.signal?.throwIfAborted()
            return { kind: 'error', text: error.message }
          }
        },
      },
      { name: 'agy-status', description: '查看当前对话绑定的 AGY CLI 原生会话状态', handler: invocation => status(invocation, 'agy') },
      { name: 'agy-new', description: '解除当前对话的 AGY 原生会话绑定', handler: invocation => reset(invocation, 'agy', true) },
    ]
    commandsCtx.effect(function* () {
      for (const definition of commands) yield commandsCtx.commands.register({ recordInput: false, ...definition })
    }, 'dsh-runtime-bridge commands')
  })
}
