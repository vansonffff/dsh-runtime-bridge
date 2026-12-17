import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { z as schema } from 'zod'
import { LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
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
import { QuotaService } from './orchestrator/quota-service.js'
import { SessionRegistry } from './orchestrator/session-registry.js'

export { parseSharedSkills } from './orchestrator/context-injector.js'
export { blocks, formatApprovalDetail, selectLatestUserMessage } from './orchestrator/event-bridge.js'

export const name = 'dsh-runtime-bridge'
export const inject = ['llm', 'agents', 'workingDirectory', 'typert']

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
const SUBAGENT_CAPABILITIES = Object.freeze({
  agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false,
})

export function foldRuntime(state, event) {
  if (event.type !== 'assistant/message') return state
  const content = event.data?.message?.content
  const first = Array.isArray(content) && content.find(block => block?.type === 'reasoning' || block?.type === 'text')
  if (typeof first?.text !== 'string') return null
  return RUNTIME_IDS.find(id => first.text.startsWith('[' + RUNTIME_DISPLAY_NAMES[id] + ' ·')) ?? null
}

/**
 * 将 DSH 用户消息中的 ImageBlock 解析为适配器可发送的 localImage / image(data URL)。
 * 优先复用宿主 `ctx.attachments.imageHostPath()` 提供的真实本地文件，缺失时回退 `readImage()` 转 data URL。
 */
export async function resolveImageContent(ctx, rawContent, signal) {
  const parts = typeof rawContent === 'string' ? [{ type: 'text', text: rawContent }] : rawContent
  if (!Array.isArray(parts)) return parts
  const hasImage = parts.some(item => item?.type === 'image' && !item.url)
  if (!hasImage) return parts
  const attachments = ctx.get?.('attachments')
  const resolved = []
  for (const item of parts) {
    if (item?.type !== 'image' || typeof item.url === 'string') {
      resolved.push(item)
      continue
    }
    if (item.offloaded) {
      resolved.push({ type: 'text', text: '[图片已按上下文上限省略]' })
      continue
    }
    const ref = item.attachment
    if (!ref) {
      throw new Error('图片附件缺少引用信息，请重新上传后重试')
    }
    let hostPath
    try {
      hostPath = attachments?.imageHostPath?.(ref)
    } catch {
      hostPath = undefined
    }
    if (typeof hostPath === 'string' && hostPath) {
      const info = await stat(hostPath).catch(() => undefined)
      if (info?.isFile()) {
        resolved.push({ type: 'localImage', path: hostPath })
        continue
      }
    }
    if (typeof attachments?.readImage === 'function') {
      const stored = await attachments.readImage(ref, signal)
      const bytes = stored?.data
      const mediaType = stored?.attachment?.mediaType || ref.mediaType || 'image/png'
      if (bytes) {
        const base64 = Buffer.from(bytes).toString('base64')
        resolved.push({ type: 'image', url: `data:${mediaType};base64,${base64}` })
        continue
      }
    }
    throw new Error('无法读取图片附件，请重新上传后重试')
  }
  return resolved
}

function runtimeConfig({ proxyUrl = DEFAULT_PROXY_URL, legacy = false } = {}) {
  const field = (schema, fallback) => (legacy ? schema : schema.default(fallback)).volatile()
  return z.object({
    enabled: z.boolean().default(true).volatile(),
    command: field(z.string(), ''),
    proxyUrl: field(z.string(), proxyUrl),
    mode: legacy ? z.union(VALID_MODES).volatile() : field(z.string(), DEFAULT_MODE),
    sandbox: field(z.boolean(), true),
    subagentModel: z.string().default('').volatile(),
    subagentEffort: z.string().default('').volatile(),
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
    subagentModel: readRef(group?.subagentModel, '').trim(),
    subagentEffort: readRef(group?.subagentEffort, '').trim(),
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
    subagentModel: readRef(group?.subagentModel, '').trim(),
    subagentEffort: readRef(group?.subagentEffort, '').trim(),
    ...resolveContextOptions(config),
  }
}

function success(text) {
  return { kind: 'success', text }
}

function errorResult(text) {
  return { kind: 'error', text }
}

function freezeMessage(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freezeMessage(item)
    Object.freeze(value)
  }
  return value
}

function userMessage(content, source) {
  return freezeMessage(structuredClone({ id: randomUUID(), role: 'user', content, source }))
}

function summarizeHubUrl(value) {
  if (!value) return '已关闭'
  const url = URL.parse(value)
  return url?.host ? url.origin + url.pathname : '地址格式无效'
}

function countdownText(nowMs, resetMs) {
  if (!resetMs) return ''
  const diff = resetMs - nowMs
  if (diff <= 0) return '即将重置'
  const sec = Math.floor(diff / 1000)
  const d = Math.floor(sec / 86400)
  const hh = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  if (d > 0) return `${d} 天 ${hh} 小时`
  if (hh > 0) return `${hh} 小时 ${m} 分`
  if (m > 0) return `${m} 分钟`
  return `${sec} 秒`
}

const QUOTA_STATUS_LABELS = {
  ok: '正常', unsupported: '暂不支持', unavailable: '暂不可用', disabled: '未启用', error: '查询失败',
}

/** 单路额度快照转纯文本明细（供 `/runtime-quota` 使用）。 */
export function quotaSnapshotText(snapshot, now = Date.now()) {
  const name = RUNTIME_DISPLAY_NAMES[snapshot?.runtimeId] ?? String(snapshot?.runtimeId ?? 'Runtime')
  const lines = [`## ${name} 额度`]
  lines.push(`- 状态：${QUOTA_STATUS_LABELS[snapshot?.status] ?? snapshot?.status ?? '未知'}${snapshot?.stale ? '（缓存）' : ''}`)
  if (snapshot?.planLabel) lines.push(`- 套餐：${snapshot.planLabel}`)
  if (snapshot?.status === 'ok') {
    for (const window of snapshot.windows ?? []) {
      const pct = window.remainingPercent === null || window.remainingPercent === undefined
        ? '—' : `${window.remainingPercent}%`
      const reset = window.resetsAtMs ? `，${countdownText(now, window.resetsAtMs)}后重置` : ''
      lines.push(`- ${window.label}：剩余 ${pct}${reset}`)
    }
    if (snapshot.credits?.unlimited) lines.push('- 积分：无限')
    else if (snapshot.credits?.hasCredits) lines.push(`- 积分余额：${snapshot.credits.balance ?? '—'}`)
    else if (snapshot.credits) lines.push('- 积分：无')
  }
  if (snapshot?.note) lines.push(`- 说明：${snapshot.note}`)
  return lines.join('\n')
}

/** 把 quota 查询结果（单路或三路数组）格式化成命令回执文本。 */
export function formatQuotaText(value, now = Date.now()) {
  const snapshots = Array.isArray(value) ? value : [value]
  return snapshots.flatMap(snapshot => quotaSnapshotText(snapshot, now)).join('\n\n')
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
  const quotaService = new QuotaService({
    adapters: runtimeAdapters,
    optionsFor: runtimeId => currentOptions(runtimeId),
    liveWorker: runtimeId => dispatcher.liveWorker(runtimeId),
  })
  dispatcher.setWorkerObserver(worker => quotaService.observeWorker(worker))

  async function sessionStateOf(sessionId, signal) {
    signal?.throwIfAborted?.()
    const agent = typeof ctx.agents?.get === 'function' ? ctx.agents.get(sessionId) : undefined
    if (!agent) throw new Error('找不到该 DSH 会话')
    const workspace = await ctx.workingDirectory.ensure(agent, signal)
    const rows = await dispatcher.inspectAll({ sessionId, workspace })
    const runtimes = {}
    for (const runtimeId of RUNTIME_IDS) {
      const row = rows[runtimeId]
      runtimes[runtimeId] = {
        enabled: currentOptions(runtimeId).enabled !== false,
        bound: row?.bound === true,
        ...(row?.bound ? { sessionIdShort: String(row.sessionId).slice(0, 8), turnCount: row.turnCount ?? 0 } : {}),
        workerAlive: row?.workerAlive === true,
      }
    }
    return { sessionId, runtimes }
  }

  class RuntimeBridgeRemoteService extends TypertRemoteService {
    constructor() {
      super(ctx, 'runtimeBridge')
    }

    remoteQuota(runtimeId, forceRefresh, signal) {
      return quotaService.query(runtimeId ?? 'all', forceRefresh === true, signal)
    }

    remoteSessionState(sessionId, signal) {
      return sessionStateOf(sessionId, signal)
    }
  }
  new RuntimeBridgeRemoteService()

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

  function publishModelUpdate(provider) {
    try {
      ctx.emit('llm/models-updated', provider)
    } catch (error) {
      // Cordis 4.2 在通知所有监听器后抛出聚合错误。当前目录已更新，继续发布其余 Runtime。
      ctx.logger.warn(`llm/models-updated failed for ${provider}`, error)
    }
  }

  const supersededWarmups = new Set()
  // Loader 会将热更新写入原有 volatile 引用，再向所属插件发送字段路径。
  const legacyFields = new Set(['proxyUrl', 'command', 'mode', 'sandbox', 'includeDefaultCustomizations'])
  const contextFields = new Set(['injectProjectGuidance', 'sharedSkillsMode', 'sharedSkills', 'mcpHubUrl'])
  ctx.on('loader/volatile-update', paths => {
    if (paths.some(([field]) => field === 'idleTimeoutMinutes')) {
      dispatcher.setIdleTimeoutMs(idleTimeoutMinutes() * 60 * 1000)
    }
    const affected = RUNTIME_IDS.filter(runtimeId => paths.some(([field]) =>
      field === runtimeId || contextFields.has(field) || (runtimeId === 'agy' && legacyFields.has(field))))
    for (const runtimeId of affected) {
      supersededWarmups.add(runtimeId)
      catalogs.get(runtimeId).invalidate()
    }
    for (const runtimeId of affected) publishModelUpdate(RUNTIME_PROVIDERS[runtimeId])
  })

  async function scopeFor(agent, signal = new AbortController().signal, cwd) {
    if (!agent?.session?.id) throw new Error('找不到当前 DSH 会话')
    const workspace = cwd || await ctx.workingDirectory.ensure(agent, signal)
    return { sessionId: agent.session.id, workspace }
  }

  async function turnOptions(agent, runtimeId, opts, signal, toolName, cwd) {
    const scope = await scopeFor(agent, signal, cwd)
    const { sharedSkillsMode, sharedSkills, injectProjectGuidance, mcpHubUrl, subagentModel, ...runtimeOptions } = opts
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
        const resolvedMessage = runtimeAdapters.get(runtimeId)?.supportsImages
          ? { ...message, content: await resolveImageContent(ctx, message.content, signal) }
          : message
        yield* blocks(dispatcher.runTurn({
          ...turn, model, modelInfo, reasoningEffort, message: resolvedMessage, historyMessages: messages, enableRuntimeHandoff: handoffEnabled(),
        }))
      }
    }

    ctx.llm.registerAdapter([provider], new Adapter())
    ctx.effect(() => {
      let active = true
      const opts = currentOptions(runtimeId)
      if (opts.enabled) void modelCatalog.list(modelOptions(opts))
        .then(() => {
          if (active && !supersededWarmups.has(runtimeId)) publishModelUpdate(provider)
        })
        .catch(() => {})
      return () => { active = false }
    })
  }

  ctx.on('agent/disposed', ({ agent }) => dispatcher.release(agent.session.id))
  ctx.effect(() => () => dispatcher.close())

  async function subtaskModel(runtime, opts, model, signal) {
    const catalog = catalogs.get(runtime)
    const options = modelOptions(opts)
    // 目录同时用于校验思考强度；命中缓存时不会重复探测 CLI。
    const models = await catalog.list(options, signal).catch(() => [])
    signal.throwIfAborted()
    enabledOptions(runtime)
    const selected = model ?? models[0]?.id
    const listed = models.find(item => item.id === selected)
    const modelInfo = runtime === 'agy' ? listed ?? await findModel(runtime, selected, opts, signal) : undefined
    // 只有模型宣告了该强度才下发；配置与目录不一致时回落到模型默认强度，不阻断子代理。
    const effort = opts.subagentEffort || ''
    const supported = effort !== '' && (listed?.reasoning?.efforts ?? []).some(item => item.id === effort)
    return { model: selected, modelInfo, ...(supported ? { reasoningEffort: effort } : {}) }
  }

  async function executeSubtask(input, { agent, signal = new AbortController().signal } = {}) {
    const { runtime, prompt, taskKey, fresh, model } = subtaskSchema.parse(input)
    signal.throwIfAborted()
    const opts = enabledOptions(runtime)
    const turn = await turnOptions(agent, runtime, opts, signal, 'runtime_dispatch')
    const selected = await subtaskModel(runtime, opts, model, signal)
    return dispatcher.dispatchSubtask({ ...turn, ...selected, taskKey, fresh, prompt })
  }

  ctx.inject(['subagents'], subCtx => {
    subCtx.effect(function* () {
      for (const runtimeId of RUNTIME_IDS) {
        if (subCtx.subagents.getProvider?.(runtimeId) !== undefined) continue
        const toolName = 'subagent_' + runtimeId
        yield subCtx.subagents.registerProvider({
          name: runtimeId,
          capabilities: SUBAGENT_CAPABILITIES,
          inheritsParentContext: false,
          async start(request) {
            const id = 'subagent-' + runtimeId + '-' + randomUUID()
            const controller = new AbortController()
            const signal = AbortSignal.any([request.signal, controller.signal])
            const result = (async () => {
              let identity
              try {
                signal.throwIfAborted()
                const opts = enabledOptions(runtimeId)
                const prompt = request.prompt
                  .filter(block => block.type === 'text' && typeof block.text === 'string')
                  .map(block => block.text).join('\n')
                if (!prompt.trim()) throw new Error('请提供文本任务内容')
                const turn = await turnOptions(request.parent, runtimeId, opts, signal, toolName, request.cwd)
                const selected = await subtaskModel(runtimeId, opts, opts.subagentModel || undefined, signal)
                identity = { runtimeId, sessionId: turn.sessionId, workspace: turn.workspace, taskKey: id }
                const response = await dispatcher.dispatchSubtask({ ...turn, ...selected, taskKey: id, fresh: true, prompt })
                signal.throwIfAborted()
                return { output: [{ type: 'text', text: response.text }], stopReason: 'completed' }
              } catch (error) {
                return signal.aborted
                  ? { output: [], diagnostic: '子代理任务已取消', stopReason: 'aborted' }
                  : { output: [], diagnostic: error instanceof Error ? error.message : String(error), stopReason: 'error' }
              } finally {
                if (identity) await dispatcher.releaseSubtask(identity).catch(() => {
                  // worker 已移出池，磁盘清理失败时保留原有任务结果。
                })
              }
            })()
            return { id, result, async dispose() { controller.abort() } }
          },
        })
        // Provider 注册只提供执行后端，工具仍通过 DSH 的原生激活机制派发。
        if (typeof subCtx.subagents.startActivation !== 'function') continue
        subCtx.inject(['tools'], toolCtx => {
          toolCtx.effect(() => {
            if (toolCtx.tools.get?.(toolName) !== undefined) return
            return toolCtx.tools.register({
              name: toolName,
              description: `启动 ${RUNTIME_DISPLAY_NAMES[runtimeId]} 子代理。子代理不继承对话历史，请提供独立的任务描述和必要背景。完成后 DSH 会将结果送回当前会话。`,
              parameters: {
                description: { type: 'string', required: true, description: '用于界面显示的任务简述' },
                prompt: { type: 'string', required: true, description: '完整的文本任务' },
              },
              output: {
                schema: {
                  type: 'object', additionalProperties: false,
                  properties: { kind: { type: 'string', required: true, const: 'activation' }, name: { type: 'string', required: true } },
                },
                render: (_args, value) => [{ type: 'text', text: '已启动子代理 ' + value.name }],
                presentationMeta: (_args, value) => ({ kind: value.kind, name: value.name }),
              },
              isConcurrencySafe: () => true,
              async execute(args, { agent, signal }) {
                const started = await toolCtx.subagents.startActivation({
                  provider: runtimeId, label: args.description, parent: agent, signal, delivery: 'parent',
                  prompt: [{ type: 'text', text: args.prompt }],
                })
                return { kind: 'activation', name: started.name }
              },
            })
          })
        })
      }
    }, 'dsh-runtime-bridge subagents')
  })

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
    const delegate = (invocation, command, target) => {
      const { agent, attachments = [], signal } = invocation
      // 右下角选中新模型后，当前选择可能比最近一次请求的 header 更新。
      const provider = agent?.model?.current?.()?.provider ??
        agent?.session?.header?.config?.provider ?? agent?.config?.provider ?? agent?.options?.provider
      const current = RUNTIME_IDS.find(id => RUNTIME_PROVIDERS[id] === provider)
      if (current) {
        return errorResult(`当前会话正在使用外部 CLI Runtime（${RUNTIME_DISPLAY_NAMES[current]}），无法作为主编排层调用 DSH 原生子代理。请先在右下角切回 DSH 原生模型后再使用 /${command} 委派子代理，或直接切换目标模型触发跨 Runtime 交接。`)
      }
      const input = String(invocation.rawInput ?? '').trimStart()
      const match = target ? undefined : /^(agy|codex|workbuddy)(?:\s+([\s\S]*))?$/u.exec(input)
      const runtimeId = target ?? match?.[1]
      const task = target ? input : match?.[2] ?? ''
      if (!runtimeId || (!task.trim() && !attachments.length)) {
        return errorResult(target ? `用法：/${command} <任务描述>` : RUNTIME_USAGE)
      }
      try {
        signal?.throwIfAborted()
        enabledOptions(runtimeId)
        const displayName = RUNTIME_DISPLAY_NAMES[runtimeId]
        if (!commandsCtx.get('subagents')?.getProvider?.(runtimeId)) {
          return errorResult(`${displayName} 子代理尚未就绪，请在插件设置中确认 Runtime 已启用。`)
        }
        const toolName = 'subagent_' + runtimeId
        const instruction = `用户通过 /${command} 要求将紧随其后的消息委派给 ${displayName}。立即调用原生 \`${toolName}\` 工具，将用户任务原封不动作为 prompt 传递。若任务依赖前文或附件，在原文后补充必要背景和可访问的文件路径。等待子代理完成后，以清晰自然的 Markdown 对话完整呈现结果。`
        const content = [...attachments, ...(task ? [{ type: 'text', text: task }] : [])]
        const routing = userMessage([{ type: 'text', text: instruction }], { kind: name, form: 'instructions' })
        const message = userMessage(content, { kind: 'user' })
        agent.inject(routing)
        agent.steer(message)
        return { ...success(`已委派给 ${displayName}（${toolName}）`), recordInput: false }
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error))
      }
    }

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
      { name: 'runtime', description: '委派任务给 DSH 原生子代理',
        input: { hint: '<agy|codex|workbuddy> <任务>', attachments: true },
        handler: invocation => delegate(invocation, 'runtime') },
      ...RUNTIME_IDS.map(runtimeId => ({
        name: runtimeId,
        description: `委派任务给 ${RUNTIME_DISPLAY_NAMES[runtimeId]} 子代理`,
        input: { hint: '<任务描述>', attachments: true },
        handler: invocation => delegate(invocation, runtimeId, runtimeId),
      })),
      { name: 'agy-status', description: '查看当前对话绑定的 AGY CLI 原生会话状态', handler: invocation => status(invocation, 'agy') },
      { name: 'agy-new', description: '解除当前对话的 AGY 原生会话绑定', handler: invocation => reset(invocation, 'agy', true) },
      {
        name: 'runtime-quota',
        description: '查看 AGY / Codex / WorkBuddy 的剩余额度',
        input: { hint: '[agy|codex|workbuddy|all]' },
        handler: async invocation => {
          const target = String(invocation.rawInput ?? '').trim().toLowerCase() || 'all'
          if (target !== 'all' && !RUNTIME_IDS.includes(target)) {
            return errorResult('用法：/runtime-quota [agy|codex|workbuddy|all]')
          }
          try {
            invocation.signal?.throwIfAborted()
            const value = await quotaService.query(target, false, invocation.signal)
            return success(formatQuotaText(value))
          } catch (error) {
            return errorResult(error instanceof Error ? error.message : String(error))
          }
        },
      },
    ]
    commandsCtx.effect(function* () {
      for (const definition of commands) {
        const { name: commandName } = definition
        if (commandsCtx.commands.find?.(undefined, commandName) !== undefined) continue
        try {
          yield commandsCtx.commands.register({ recordInput: false, ...definition })
        } catch (error) {
          if (error?.code !== 'DUPLICATE_COMMAND' &&
              !error?.message?.startsWith(`command "${commandName}" is already registered`)) throw error
        }
      }
    }, 'dsh-runtime-bridge commands')
  })
}
