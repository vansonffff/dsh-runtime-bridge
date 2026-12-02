import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { DEFAULT_MODE, DEFAULT_PROXY_URL, ModelCatalog } from './acp.js'
import { Runtime } from './runtime.js'

export const name = 'dsh-runtime-bridge'
export const inject = ['llm', 'agents', 'workingDirectory']

export const Config = z.object({
  proxyUrl: z.string().default(DEFAULT_PROXY_URL).volatile(),
  command: z.string().default('').volatile(),
  mode: z.union(['auto', 'accept-edits', 'default']).default(DEFAULT_MODE).volatile(),
  includeDefaultCustomizations: z.boolean().default(true).volatile(),
  sandbox: z.boolean().default(true).volatile(),
  injectProjectGuidance: z.boolean().default(true).volatile(),
  sharedSkills: z.string().default('').volatile(),
})

function readRef(value, fallback) {
  const resolved = value !== undefined && typeof value?.get === 'function' ? value.get() : value
  return resolved === undefined ? fallback : resolved
}

export function parseSharedSkills(raw) {
  if (Array.isArray(raw)) {
    return raw.map(item => String(item ?? '').trim()).filter(Boolean)
  }
  return String(raw ?? '')
    .split(/[\s,，;；]+/u)
    .map(item => item.trim())
    .filter(Boolean)
}

function isOutsideWorkspace(cwd, dir) {
  const rel = relative(cwd, dir)
  return rel === '..' || rel.startsWith('..' + '/') || isAbsolute(rel)
}

async function catalog(ctx, agent, cwd, names, signal) {
  if (!names?.length) return { instructions: '', addDirs: [] }
  const registry = ctx.get('agentPresets')?.serviceFor(agent, 'skills') ?? ctx.get('skills')
  if (!registry) throw new Error('当前会话缺少技能注册服务')
  const snapshot = await registry.snapshot({ cwd, scope: agent, signal })
  if (!snapshot.complete) throw new Error('DSH 技能目录尚不完整')
  const addDirs = []
  const items = names.map(skillName => {
    const skill = snapshot.skills.find(row => row.name === skillName && row.invocation?.modelInvocable)
    if (!skill?.path || !isAbsolute(skill.path)) throw new Error('技能未启用或缺少可读取路径：' + skillName)
    const dir = dirname(skill.path)
    if (isOutsideWorkspace(cwd, dir) && !addDirs.includes(dir)) addDirs.push(dir)
    return { name: skillName, file: skill.path }
  })
  return {
    instructions: 'Read a listed SKILL.md only when relevant to the task. Resolve its resources relative to that file.\n' + JSON.stringify(items),
    addDirs,
  }
}

const SECRET_KEY_PATTERN = /(token|secret|password|passwd|api[-_]?key|authorization|credential|cookie)/i
const NOISY_INPUT_KEYS = new Set(['WaitMsBeforeAsync', 'NotificationTimeoutSeconds', 'IsDaemon'])

function redactValue(value, stripNoise = false) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(item => redactValue(item, false))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (stripNoise && NOISY_INPUT_KEYS.has(k)) continue
      out[k] = SECRET_KEY_PATTERN.test(k) ? '[REDACTED]' : redactValue(v, false)
    }
    return out
  }
  return value
}

export function selectLatestUserMessage(messages) {
  const list = Array.isArray(messages) ? messages : []
  return (
    list.findLast(item => item?.role === 'user' && item.source?.kind === 'user') ??
    list.findLast(item => item?.role === 'user' && !item.source)
  )
}

export function formatApprovalDetail(tool) {
  const title = String(tool?.title || tool?.kind || 'AGY 操作').trim()
  const locations = (tool?.locations ?? []).map(location => location?.path).filter(Boolean).slice(0, 6)
  const parts = [title]
  const raw = tool?.rawInput
  if (raw !== undefined && raw !== null) {
    try {
      if (typeof raw === 'object' && !Array.isArray(raw) && (raw.CommandLine !== undefined || raw.command !== undefined)) {
        const cleaned = redactValue(raw, true)
        const cmd = String(cleaned.CommandLine ?? cleaned.command ?? '').trim()
        const summary = typeof cleaned.toolSummary === 'string' ? cleaned.toolSummary.trim() : ''
        if (summary && summary !== title) parts.push(summary)
        if (cmd && cmd !== title) parts.push(cmd)
        const rest = { ...cleaned }
        delete rest.CommandLine
        delete rest.command
        delete rest.toolSummary
        const restJson = JSON.stringify(rest)
        if (restJson && restJson !== '{}') parts.push(restJson)
      } else {
        const serialized = typeof raw === 'string' ? raw : JSON.stringify(redactValue(raw, true))
        if (serialized && serialized !== '{}' && serialized !== title) parts.push(serialized)
      }
    } catch {}
  }
  for (const loc of locations) {
    if (!parts.includes(loc)) parts.push(loc)
  }
  const joined = parts.filter(Boolean).join(' | ')
  return joined.length > 360 ? joined.slice(0, 360) + '…' : joined
}

function formatSessionHeader(event) {
  const shortId = String(event.sessionId || '').slice(0, 8) || 'unknown'
  const turn = event.turnCount || 1
  if (event.mode === 'new') return `[AGY CLI · 新建会话 session/new · #${shortId} · 第 ${turn} 轮]\n`
  if (event.mode === 'resume') return `[AGY CLI · 恢复老会话 session/resume · #${shortId} · 第 ${turn} 轮]\n`
  return `[AGY CLI · 延续会话 · #${shortId} · 第 ${turn} 轮]\n`
}

export async function* blocks(source) {
  let index = -1
  let openType = null
  let buffer = ''

  function* closeOpen() {
    if (!openType) return
    yield { type: 'block-end', index, block: { type: openType, text: buffer } }
    openType = null
    buffer = ''
  }

  function* ensureOpen(blockType) {
    if (openType === blockType) return
    yield* closeOpen()
    index += 1
    openType = blockType
    buffer = ''
    yield { type: 'block-start', index, blockType }
  }

  for await (const event of source) {
    if (typeof event === 'string') {
      yield* ensureOpen('text')
      buffer += event
      yield { type: 'text-delta', index, text: event }
      continue
    }
    if (!event) continue
    if (event.type === 'session') {
      const header = formatSessionHeader(event)
      yield* ensureOpen('reasoning')
      buffer += header
      yield { type: 'reasoning-delta', index, text: header }
    } else if (event.type === 'reasoning' && event.text) {
      yield* ensureOpen('reasoning')
      buffer += event.text
      yield { type: 'reasoning-delta', index, text: event.text }
    } else if (event.type === 'text' && event.text) {
      yield* ensureOpen('text')
      buffer += event.text
      yield { type: 'text-delta', index, text: event.text }
    }
  }

  if (index === -1) {
    yield* ensureOpen('text')
  }
  yield* closeOpen()
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function deriveSessionTitle(message) {
  const text = typeof message?.content === 'string'
    ? message.content
    : message?.content?.find(item => item.type === 'text')?.text
  let title = 'AGY 对话'
  try {
    const rows = JSON.parse(text.slice(text.indexOf('\n') + 1))
    const first = rows[0]
    const subject = typeof first === 'string' ? first : first?.text
    if (typeof subject === 'string' && subject.trim()) title = subject.trim().split('\n')[0].slice(0, 48)
  } catch {}
  return title
}

export function apply(ctx, config = {}) {
  const root = process.env.DSH_HOME || join(homedir(), '.dsh')
  const runtime = new Runtime(join(root, 'dsh-runtime-bridge', 'sessions'))
  const modelCatalog = new ModelCatalog()

  const currentOptions = () => ({
    proxyUrl: String(readRef(config?.proxyUrl, DEFAULT_PROXY_URL) ?? '').trim(),
    command: String(readRef(config?.command, '') ?? '').trim(),
    mode: String(readRef(config?.mode, DEFAULT_MODE) ?? DEFAULT_MODE),
    includeDefaultCustomizations: readRef(config?.includeDefaultCustomizations, true) !== false,
    sandbox: readRef(config?.sandbox, true) !== false,
    injectProjectGuidance: readRef(config?.injectProjectGuidance, true) !== false,
    sharedSkills: parseSharedSkills(readRef(config?.sharedSkills, '')),
  })

  // Hide generic auto-generated settings form; lib/client.js mounts a dedicated bundle config page.
  ctx.inject(['settings'], settingsCtx => {
    try {
      if (typeof settingsCtx.settings?.configure === 'function') {
        settingsCtx.effect(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber))
      }
    } catch {}
  })

  // Invalidate model catalog cache and notify DSH model selector when proxy or command changes.
  for (const key of ['proxyUrl', 'command']) {
    const ref = config?.[key]
    if (ref && typeof ref.watch === 'function') {
      ctx.effect(() => ref.watch(() => {
        modelCatalog.invalidate()
        ctx.emit('llm/models-updated', 'agy-runtime')
      }))
    }
  }

  class Adapter extends LlmAdapter {
    providerInfo(provider) { return { id: provider, name: 'AGY CLI Runtime' } }
    providerRetryPolicy() { return resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, name) }
    async listModels() {
      const opts = currentOptions()
      return modelCatalog.list({ command: opts.command, proxyUrl: opts.proxyUrl })
    }
    async resolveModel(provider, model) {
      return {
        provider,
        id: model,
        name: modelCatalog.findName(model) || model,
        inputModalities: ['text'],
      }
    }
    async *stream(options) {
      const { sessionId, model, purpose } = options
      if (purpose === 'session-title') {
        const titleMessage = selectLatestUserMessage(options.messages) ?? options.messages.findLast(item => item?.role === 'user')
        yield* blocks([deriveSessionTitle(titleMessage)])
        return
      }
      if (purpose) throw new Error('AGY 不处理辅助模型请求：' + purpose)
      const message = selectLatestUserMessage(options.messages)
      if (!message) throw new Error('找不到当前用户输入消息')
      const signal = options.signal ?? new AbortController().signal
      const agent = ctx.agents.get(sessionId)
      if (!agent) throw new Error('找不到当前 DSH 会话')
      const workspace = await ctx.workingDirectory.ensure(agent, signal)
      const opts = currentOptions()
      const { instructions, addDirs } = await catalog(ctx, agent, workspace, opts.sharedSkills, signal)
      const approve = async (tool, peerSignal) => {
        const service = ctx.get('approval')
        if (!service) return false
        const combined = AbortSignal.any([peerSignal, AbortSignal.timeout(300000)])
        const result = await service.request({
          agent,
          signal: combined,
          toolName: 'agy_runtime',
          reason: formatApprovalDetail(tool),
        })
        return result === 'allowed-once'
      }
      yield* blocks(runtime.run({
        sessionId,
        workspace,
        model,
        message,
        instructions,
        addDirs,
        injectProjectGuidance: opts.injectProjectGuidance,
        runtimeOptions: {
          command: opts.command,
          proxyUrl: opts.proxyUrl,
          mode: opts.mode,
          sandbox: opts.sandbox,
          includeDefaultCustomizations: opts.includeDefaultCustomizations,
        },
        approve,
        signal,
      }))
    }
  }

  ctx.llm.registerAdapter(['agy-runtime'], new Adapter())
  ctx.on('agent/disposed', ({ agent }) => runtime.release(agent.session.id))
  ctx.effect(() => () => runtime.close())

  // Background silent warm-up so AGY models are ready when the model picker opens.
  const opts = currentOptions()
  void modelCatalog.list({ command: opts.command, proxyUrl: opts.proxyUrl })
    .then(() => ctx.emit('llm/models-updated', 'agy-runtime'))
    .catch(() => {})

  ctx.inject(['commands'], commandsCtx => {
    commandsCtx.effect(function* () {
      yield commandsCtx.commands.register({
        name: 'agy-status',
        description: '查看当前对话绑定的 AGY CLI 原生会话状态',
        handler: async invocation => {
          const agent = invocation.agent
          const signal = invocation.signal ?? new AbortController().signal
          const workspace = await ctx.workingDirectory.ensure(agent, signal)
          const status = await runtime.inspect(agent.session.id, workspace)
          if (!status.bound) {
            return {
              kind: 'success',
              text: `当前 DSH 会话尚未绑定 AGY 原生会话（工作区：${status.cwd}）。在模型列表选择「AGY CLI Runtime」下的模型发消息后将自动触发 session/new。`,
              recordInput: false,
            }
          }
          return {
            kind: 'success',
            text: [
              `AGY 原生会话：#${status.sessionId.slice(0, 8)} (${status.sessionId})`,
              `已执行轮次：${status.turnCount}`,
              `子进程状态：${status.workerAlive ? '运行中（下次发消息将热复用）' : '未驻留（下次发消息将通过 session/resume 恢复）'}`,
              `最近状态：${status.lastStatus || '未知'}`,
              `工作区：${status.cwd}`,
            ].join('\n'),
            recordInput: false,
          }
        },
      })

      yield commandsCtx.commands.register({
        name: 'agy-new',
        description: '解除当前对话的 AGY 原生会话绑定，下一条消息强制新开 session/new',
        handler: async invocation => {
          const agent = invocation.agent
          const signal = invocation.signal ?? new AbortController().signal
          const workspace = await ctx.workingDirectory.ensure(agent, signal)
          const result = await runtime.reset(agent.session.id, workspace)
          return {
            kind: 'success',
            text: result.cleared
              ? `已解除旧 AGY 会话绑定（#${result.previousId.slice(0, 8)}）。下一条发往 AGY CLI Runtime 的消息将新建会话（session/new）。`
              : '当前对话本就没有已绑定的 AGY 会话，下一条消息将新建会话（session/new）。',
            recordInput: false,
          }
        },
      })
    }, 'dsh-runtime-bridge commands')
  })
}
