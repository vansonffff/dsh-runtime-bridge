import { spawn, execFile } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable, Writable } from 'node:stream'
import { promisify } from 'node:util'
import { ClientApp, ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import { buildEnvironment, CLI_EFFORT_LEVELS, describeEffort, resolveExecutable, RUNTIME_PROVIDERS, uniqueAddDirs } from './base.js'

export { buildEnvironment as environment, DEFAULT_NO_PROXY } from './base.js'

const exec = promisify(execFile)
const idSuffix = new RegExp(`-(${CLI_EFFORT_LEVELS.join('|')})$`, 'i')
const nameSuffix = new RegExp(`\\s+\\((${CLI_EFFORT_LEVELS.join('|')})\\)$`, 'i')
const variantIds = new WeakMap()

function modelInfo(id, name) {
  return { provider: RUNTIME_PROVIDERS.agy, id, name, inputModalities: ['text'] }
}

function groupModels(rows) {
  const familiesByName = new Map()
  for (const { id, name, idMatch, nameMatch } of rows) {
    if (idMatch || !nameMatch) familiesByName.set(name, idMatch ? id.slice(0, idMatch.index) : id)
  }
  const models = new Map()
  for (const { id, name, idMatch, nameMatch } of rows) {
    const effort = (idMatch ?? nameMatch)?.[1].toLowerCase()
    let family = id
    if (idMatch) family = id.slice(0, idMatch.index)
    else if (nameMatch) {
      family = familiesByName.get(name) ?? name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
    }
    const base = family || id
    if (!models.has(base)) models.set(base, modelInfo(base, name || base))
    const item = models.get(base)
    if (!effort) {
      item.name = name
      continue
    }
    if (!variantIds.has(item)) variantIds.set(item, new Map())
    variantIds.get(item).set(effort, id)
  }
  for (const item of models.values()) {
    const variants = variantIds.get(item)
    if (!variants) continue
    const levels = CLI_EFFORT_LEVELS.filter(id => variants.has(id))
    item.reasoning = {
      efforts: levels.map(describeEffort),
      defaultEffort: levels.includes('high') ? 'high' : levels.includes('medium') ? 'medium' : levels[0],
    }
  }
  return [...models.values()]
}

function legacyModel(id, effort, name = id) {
  return {
    ...modelInfo(id, name),
    reasoning: { efforts: [describeEffort(effort)], defaultEffort: effort },
  }
}

export const DEFAULT_PROXY_URL = 'http://127.0.0.1:7897'
export const DEFAULT_MODE = 'auto'
export const VALID_MODES = ['auto', 'accept-edits', 'default']

export function executable(command) {
  return resolveExecutable({
    command,
    binary: 'agy',
    displayName: 'AGY CLI',
    searchDirs: [join(homedir(), '.local/bin')],
    missingMessage: '找不到 AGY CLI，请安装 agy 并登录，或在插件设置中指定可执行路径。',
  })
}

export async function listModels(options = {}) {
  const command = options.command
  const proxyUrl = options.proxyUrl
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 20000
  const file = await executable(command)
  try {
    const { stdout } = await exec(file, ['models'], {
      cwd: tmpdir(), env: buildEnvironment({ proxyUrl }), timeout: timeoutMs, maxBuffer: 256 * 1024,
    })
    const rows = stdout.split(/\r?\n/).flatMap(line => {
      const [id, name] = line.split('\t', 2).map(value => value.trim())
      if (!id || !name) return []
      const nameMatch = name.match(nameSuffix)
      return [{ id, name: nameMatch ? name.slice(0, nameMatch.index) : name, nameMatch, idMatch: id.match(idSuffix) }]
    })
    return groupModels(rows)
  } catch (err) {
    const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : ''
    const tail = stderr ? stderr.slice(-400) : ''
    const reason = err?.killed || err?.code === 'ETIMEDOUT'
      ? `获取 AGY 模型超时（${timeoutMs}ms）`
      : `获取 AGY 模型失败：${err?.message || '未知错误'}`
    const hint = '请检查插件设置中的网络代理地址（proxyUrl）及 agy 登录状态。'
    throw new Error([reason, tail, hint].filter(Boolean).join('\n'))
  }
}

/** 解析 `agy usage --json` 返回的额度分组（只取白名单字段）。 */
export function parseAgyUsage(payload) {
  const groups = payload?.command?.data?.groups
  if (!Array.isArray(groups)) throw new Error('AGY usage 未返回额度分组')
  const windows = []
  for (const group of groups) {
    const groupName = typeof group?.name === 'string' && group.name ? group.name : '模型组'
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const fraction = Number(bucket?.remaining_fraction)
      if (!Number.isFinite(fraction)) continue
      const remainingPercent = Math.max(0, Math.min(100, Math.round(fraction * 100)))
      const windowName = typeof bucket?.window === 'string' ? bucket.window : ''
      const duration = windowName === 'weekly' ? 10080 : windowName === '5h' ? 300 : undefined
      const label = windowName === 'weekly' ? `${groupName} · 每周额度`
        : windowName === '5h' ? `${groupName} · 5 小时窗口`
        : `${groupName} · ${typeof bucket?.name === 'string' && bucket.name ? bucket.name : '额度'}`
      const resetTime = typeof bucket?.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN
      windows.push({
        id: typeof bucket?.id === 'string' && bucket.id ? bucket.id : `${groupName}-${windows.length}`,
        label,
        remainingPercent,
        usedPercent: 100 - remainingPercent,
        resetsAtMs: Number.isFinite(resetTime) ? resetTime : null,
        ...(duration ? { windowDurationMins: duration } : {}),
      })
    }
  }
  if (!windows.length) throw new Error('AGY usage 未返回可用额度窗口')
  return { runtimeId: 'agy', status: 'ok', windows }
}

/** 读取 AGY 官方 `agy usage --json` 的剩余额度。 */
export async function readQuota(options = {}, signal) {
  const file = await executable(options.command)
  signal?.throwIfAborted()
  try {
    const { stdout } = await exec(file, ['usage', '--json'], {
      cwd: tmpdir(), env: buildEnvironment({ proxyUrl: options.proxyUrl }), signal, maxBuffer: 512 * 1024,
    })
    const text = String(stdout ?? '').trim()
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      const start = text.indexOf('{')
      if (start < 0) throw new Error('AGY usage 输出不是有效 JSON')
      payload = JSON.parse(text.slice(start))
    }
    if (payload?.status && payload.status !== 'SUCCESS') {
      throw new Error('AGY usage 状态：' + String(payload.status))
    }
    return parseAgyUsage(payload)
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error('读取 AGY 额度失败：' + (error instanceof Error ? error.message : String(error)))
  }
}

export class Worker {
  stderrTail = ''

  constructor(file, cwd, options = {}) {
    this.requestedMode = VALID_MODES.includes(options.mode) ? options.mode : DEFAULT_MODE
    const args = ['acp', '--process-per-session']
    if (options.sandbox !== false) args.push('--sandbox')
    if (options.includeDefaultCustomizations === false) args.push('--include-default-customizations=false')
    for (const dir of uniqueAddDirs(options.addDirs)) args.push('--add-dir', dir)

    const child = this.child = spawn(file, args, {
      cwd, env: buildEnvironment({ proxyUrl: options.proxyUrl }), detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', chunk => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4096)
    })

    const app = new ClientApp()
    app.onNotification('session/update', ({ params }) => {
      if (params.sessionId === this.id) this.turn?.update(params.update)
    })
    app.onRequest('session/request_permission', async ({ params, signal }) => {
      const turn = this.turn
      const allow = params.options.find(option => option.kind === 'allow_once')
      if (allow && turn && this.id === params.sessionId && !signal.aborted) {
        try {
          if (await turn.approve(params.toolCall, signal) && this.turn === turn && !signal.aborted) {
            return { outcome: { outcome: 'selected', optionId: allow.optionId } }
          }
        } catch {}
      }
      return { outcome: { outcome: 'cancelled' } }
    })
    this.connection = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)))
    const ended = () => { this.dead = true; this.connection.close() }
    child.once('error', ended)
    child.once('exit', ended)
    child.stdin.on('error', ended)
  }

  stderrSummary(limit = 400) {
    const trimmed = this.stderrTail.trim()
    return trimmed.length > limit ? trimmed.slice(-limit) : trimmed
  }

  request(method, params, signal, timeout = 30000) {
    const deadline = timeout ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : signal
    deadline.throwIfAborted()
    return this.connection.agent.request(method, params, { cancellationSignal: deadline, stopWaitingOnCancel: true })
  }

  async open(cwd, binding, append, signal, persist) {
    const hello = await this.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, signal)
    if (hello.protocolVersion !== 1) throw new Error('AGY ACP 版本不兼容')
    const caps = hello.agentCapabilities
    if (binding && !caps?.sessionCapabilities?.resume) throw new Error('当前 AGY 无法恢复旧会话')
    if (append && !caps?._meta?.antigravity?.systemPrompt?.append) throw new Error('当前 AGY 无法挂载项目指引或授权技能')
    const params = { cwd, mcpServers: [], ...(append && { _meta: { antigravity: { systemPrompt: { append } } } }) }
    const opened = binding
      ? await this.request('session/resume', { ...params, sessionId: binding.id }, signal)
      : await this.request('session/new', params, signal)
    this.id = binding?.id ?? opened.sessionId
    if (!this.id) throw new Error('AGY 未返回原生会话 ID')
    if (!binding) await persist(this.id)
    this.options = opened.configOptions ?? []
    this.model = opened.models?.currentModelId
    const mode = opened.modes
    const permission = this.options.find(option => option.id === 'mode')
    if (permission) {
      const offered = (permission.options ?? []).flatMap(item => item.options ?? [item]).map(item => item.value)
      const target = offered.includes(this.requestedMode) ? this.requestedMode : 'default'
      if (permission.currentValue !== target) await this.configure('mode', target, signal)
    } else if (mode?.currentModeId) {
      const target = mode.availableModes?.some(item => item.id === this.requestedMode) ? this.requestedMode : 'default'
      if (mode.currentModeId !== target) {
        if (!mode.availableModes?.some(item => item.id === target)) throw new Error('AGY 无法切换到目标执行模式：' + target)
        await this.request('session/set_mode', { sessionId: this.id, modeId: target }, signal)
      }
    }
    return { mode: binding ? 'resume' : 'new', sessionId: this.id }
  }

  async select(model, signal) {
    if (this.model === model) return
    const setting = this.options.find(item => item.id === 'model')
    const values = (setting?.options ?? []).flatMap(item => item.options ?? [item])
    const family = values.filter(item => model === item.value || model.startsWith(item.value + '-'))
      .sort((a,b) => b.value.length - a.value.length)[0]?.value
    if (family) {
      await this.configure('model', family, signal)
      if (family !== model) await this.configure('thought_level', model.slice(family.length + 1), signal)
    } else {
      await this.request('session/set_model', { sessionId: this.id, modelId: model }, signal)
    }
    this.model = model
  }

  async configure(configId, value, signal) {
    const response = await this.request('session/set_config_option', { sessionId: this.id, configId, value }, signal)
    this.options = response.configOptions ?? this.options
    if (this.options.find(option => option.id === configId)?.currentValue !== value) {
      throw new Error('AGY 未确认模型配置 ' + configId)
    }
  }

  cancel() {
    if (this.id && !this.dead) this.connection.agent.notify('session/cancel', { sessionId: this.id }).catch(() => {})
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.connection.close()
    this.child.stdin.end()
    const pid = this.child.pid
    if (pid && !this.dead) {
      try { process.kill(-pid, 'SIGTERM') } catch {}
      const timer = setTimeout(() => { try { process.kill(-pid, 'SIGKILL') } catch {} }, 1000)
      timer.unref()
      this.child.once('close', () => clearTimeout(timer))
    }
  }
}

function formatToolProgress(update, seenStates) {
  const callId = update.toolCallId || ''
  const title = update.title || update.kind || '工具调用'
  const status = update.status || ''
  const stateKey = `${callId}:${title}:${status}`
  if (seenStates.has(stateKey)) return ''
  if (update.sessionUpdate === 'tool_call_update' && status !== 'completed' && status !== 'failed') {
    return ''
  }
  seenStates.add(stateKey)
  return `\n[工具] ${title}${status ? ` (${status})` : ''}\n`
}

export class AgyAdapter {
  runtimeId = 'agy'

  constructor(spawnWorker = async (cwd, options) => new Worker(await executable(options.command), cwd, options)) {
    this.spawn = spawnWorker
  }

  listModels(options) {
    return listModels(options)
  }

  readQuota(options, signal) {
    return readQuota(options, signal)
  }

  resolveUnlistedModel(id, models) {
    for (const item of models) {
      for (const [effort, nativeId] of variantIds.get(item) ?? []) {
        if (nativeId === id) return legacyModel(id, effort, `${item.name} (${describeEffort(effort).name})`)
      }
    }
    const effort = id.match(idSuffix)?.[1].toLowerCase()
    if (effort) return legacyModel(id, effort)
  }

  modelForTurn(model, reasoningEffort, info) {
    const variants = variantIds.get(info)
    if (variants) {
      const effort = reasoningEffort ?? info.reasoning.defaultEffort
      const variant = variants.get(effort)
      if (!variant) throw new Error(`AGY 模型 ${model} 不支持思考强度 ${effort}`)
      return variant
    }
    if (!info && reasoningEffort && !idSuffix.test(model)) return model + '-' + reasoningEffort
    return model
  }

  normalizeOptions(options) {
    return {
      command: options.command ?? '',
      proxyUrl: options.proxyUrl,
      mode: options.mode || DEFAULT_MODE,
      sandbox: options.sandbox !== false,
      includeDefaultCustomizations: options.includeDefaultCustomizations !== false,
      addDirs: uniqueAddDirs(options.addDirs),
    }
  }

  async *runTurn(worker, { content, approve, signal }) {
    const output = new PassThrough({ objectMode: true })
    const seenTools = new Set()
    worker.turn = {
      approve: (tool, peerSignal) => approve?.(tool, AbortSignal.any([signal, peerSignal, worker.connection.signal])),
      update(update) {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          output.write({ type: 'text', text: update.content.text })
        } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text') {
          output.write({ type: 'reasoning', text: update.content.text })
        } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          const line = formatToolProgress(update, seenTools)
          if (line) output.write({ type: 'reasoning', text: line })
        }
      },
    }
    const abort = () => output.destroy(new Error('AGY 任务已取消'))
    signal.addEventListener('abort', abort, { once: true })

    try {
      const result = worker.request('session/prompt', { sessionId: worker.id, prompt: [...content] }, signal, 0)
      let reason
      void Promise.resolve(result).then(value => { reason = value.stopReason; output.end() }, err => output.destroy(err))
      for await (const chunk of output) yield chunk
      if (reason !== 'end_turn') throw new Error('AGY 任务结束状态：' + reason)
    } finally {
      signal.removeEventListener('abort', abort)
      worker.turn = undefined
      output.destroy()
    }
  }
}
