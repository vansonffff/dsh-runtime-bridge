import { execFile, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { promisify } from 'node:util'
import { buildEnvironment, CLI_EFFORT_LEVELS, describeEffort, RUNTIME_PROVIDERS, uniqueAddDirs } from './base.js'

export const DEFAULT_PROXY_URL = ''
export const DEFAULT_MODE = 'auto'
export const VALID_MODES = ['auto', 'accept-edits', 'default']
export const DEFAULT_WORKBUDDY_MODELS = Object.freeze([
  'auto', 'glm-5v-turbo', 'glm-5.1', 'glm-5.0-turbo', 'glm-5.0', 'glm-4.7',
  'kimi-k2.5', 'minimax-m2.7', 'deepseek-v3-2-volc',
])

const CLI_PATH = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy'
const PROVIDER = RUNTIME_PROVIDERS.workbuddy
const DISPLAY_NAME = 'WorkBuddy CLI'
const LOGIN_HINT = '（请在终端运行 codebuddy 并执行 /login 完成登录，或检查插件设置中的 WorkBuddy CLI 路径）'
const DEFAULT_TURN_TIMEOUT_MS = 15 * 60 * 1000
const exec = promisify(execFile)
const reasoning = { efforts: CLI_EFFORT_LEVELS.map(describeEffort), defaultEffort: 'medium' }

async function isExecutable(file) {
  try {
    if (!(await stat(file)).isFile()) return false
    await access(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function isBundledExecutable(file) {
  return file.split(sep).includes('WorkBuddy.app')
}

export async function executable(customCommand) {
  const command = typeof customCommand === 'string' && customCommand.trim()
  if (command) {
    const file = resolve(command)
    if (await isExecutable(file)) return file
    throw new Error('配置的 WorkBuddy CLI 路径不可执行：' + file)
  }
  const directories = new Set([
    join(homedir(), '.npm-global/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(homedir(), '.local/bin'),
    ...(process.env.PATH || '').split(delimiter).filter(Boolean),
  ])
  for (const dir of directories) {
    for (const binary of ['codebuddy', 'workbuddy']) {
      const file = resolve(dir, binary)
      if (isBundledExecutable(file)) continue
      if (await isExecutable(file)) return file
    }
  }
  if (await isExecutable(CLI_PATH)) return CLI_PATH
  throw new Error('找不到 WorkBuddy CLI，请安装 WorkBuddy 或在插件设置中指定可执行路径。')
}

function environment(proxyUrl = DEFAULT_PROXY_URL, execPath) {
  const env = buildEnvironment({ proxyUrl })
  env.PATH = [...new Set([
    join(homedir(), '.npm-global/bin'),
    '/opt/homebrew/bin',
    dirname(execPath),
    ...(env.PATH || '').split(delimiter).filter(Boolean),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ])].join(delimiter)
  delete env.ALL_PROXY
  delete env.all_proxy
  if (!env.HTTP_PROXY) {
    delete env.NO_PROXY
    delete env.no_proxy
  }
  if (isBundledExecutable(execPath)) env.CODEBUDDY_FORCE_LITE_WB_BUNDLE = '1'
  return env
}

function positiveTimeout(value, fallback) {
  return Number.isFinite(value) && value > 0 && value <= 2 ** 31 - 1 ? value : fallback
}

export async function listModels(options = {}) {
  let models = DEFAULT_WORKBUDDY_MODELS
  try {
    const file = await executable(options.command)
    const { stdout } = await exec(file, ['--help'], {
      cwd: tmpdir(),
      env: environment(options.proxyUrl, file),
      timeout: positiveTimeout(options.timeoutMs, 5000),
      killSignal: 'SIGKILL',
      maxBuffer: 256 * 1024,
    })
    const supported = stdout.match(/^[ \t]*(?:-\w,\s*)?--model\s+<[^>]+>[^\n]*?\b(?:currently supported(?: models)?|supported models)\s*:\s*\(([^)]+)\)/im)
    const ids = supported?.[1].split(',').map(id => id.trim()).filter(id => /^[\w][\w.:/@+-]*$/.test(id))
    if (ids?.length) models = [...new Set(ids)]
  } catch {
    // CLI 缺失、超时或无模型说明时，模型选择器仍可使用。
  }
  return models.map(id => ({ provider: PROVIDER, id, name: id, inputModalities: ['text'], reasoning }))
}

const WORKBUDDY_QUOTA_BASE = 'WorkBuddy CLI 暂未开放账号剩余额度查询接口'

/** 把最近一轮的会话消耗 / 限流摘要压成一句附注（只用于 unsupported 说明）。 */
export function formatWorkbuddyUsageNote(lastUsage) {
  if (!lastUsage || typeof lastUsage !== 'object') return ''
  const parts = []
  const usage = lastUsage.usage
  if (usage && typeof usage === 'object') {
    const input = Number(usage.input_tokens ?? usage.inputTokens)
    const output = Number(usage.output_tokens ?? usage.outputTokens)
    if (Number.isFinite(input) || Number.isFinite(output)) {
      parts.push(`最近会话消耗 ${Number.isFinite(input) ? input : 0} 输入 / ${Number.isFinite(output) ? output : 0} 输出 tokens`)
    }
  }
  if (Number.isFinite(lastUsage.totalCostUsd)) parts.push(`费用 $${lastUsage.totalCostUsd}`)
  const q = lastUsage.quotaExceed
  if (q && typeof q === 'object') {
    const bits = []
    for (const key of ['subject', 'consumed', 'limit', 'cycleStart', 'cycleEnd']) {
      if (q[key] !== undefined) bits.push(`${key}=${q[key]}`)
    }
    if (bits.length) parts.push('最近限流：' + bits.join(' '))
  }
  return parts.join('；')
}

/** WorkBuddy 没有独立账号余额接口：校验可执行性后诚实返回 unsupported。 */
export async function readQuota(options = {}, signal, lastUsage) {
  signal?.throwIfAborted()
  await executable(options.command)
  signal?.throwIfAborted()
  const extra = formatWorkbuddyUsageNote(lastUsage)
  return {
    runtimeId: 'workbuddy',
    status: 'unsupported',
    windows: [],
    note: extra ? `${WORKBUDDY_QUOTA_BASE}。${extra}` : WORKBUDDY_QUOTA_BASE,
  }
}

function terminateGroup(pid) {
  if (!pid) return
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    return
  }
  setTimeout(() => {
    try { process.kill(-pid, 'SIGKILL') } catch {}
  }, 1000).unref()
}

function asBlocks(content) {
  if (Array.isArray(content)) return content
  return typeof content === 'string' ? [{ type: 'text', text: content }] : []
}

// 完整消息可能按 thinking、text 和 tool_use 分帧返回，也可能集中在同一帧。
function turnEvents() {
  const streams = new Map()
  const seenFrames = new Set()
  const seenTools = new Set()
  const toolNames = new Map()
  let hasText = false

  function* tool(block) {
    const isResult = block.type === 'tool_result'
    const status = isResult ? (block.is_error ? 'failed' : 'completed') : 'in_progress'
    const id = (isResult ? block.tool_use_id : block.id) ?? block.tool_use_id
    const label = block.name || block.tool_name
    if (id && label) toolNames.set(id, label)
    const name = label || toolNames.get(id) || id || '工具调用'
    const key = id && JSON.stringify([id, status])
    if (key && seenTools.has(key)) return
    if (key) seenTools.add(key)
    yield { type: 'reasoning', text: `\n[工具] ${name} (${status})\n` }
  }

  return function* translate(frame) {
    if (frame.uuid) {
      if (seenFrames.has(frame.uuid)) return
      seenFrames.add(frame.uuid)
    }
    const event = frame.type === 'stream_event' ? frame.event : frame
    if (!event) return
    const source = frame.parent_tool_use_id ?? null
    const type = event.type

    if (type === 'message_start') {
      streams.set(source, { id: event.message?.id, blocks: new Map() })
      return
    }
    if (type === 'content_block_start' || type === 'content_block_delta') {
      const block = event.content_block ?? event.delta
      if (block?.type === 'tool_use') {
        yield* tool(block)
        return
      }
      const kind = ['thinking', 'thinking_delta'].includes(block?.type) ? 'reasoning' : 'text'
      const text = kind === 'reasoning' ? block?.thinking : block?.text
      if (typeof text !== 'string' || !text) return
      if (!streams.has(source)) streams.set(source, { blocks: new Map() })
      const { blocks } = streams.get(source)
      const key = JSON.stringify([event.index ?? 0, kind])
      blocks.set(key, { kind, text: (blocks.get(key)?.text ?? '') + text })
      if (kind === 'text') hasText = true
      yield { type: kind, text }
    } else if (type === 'assistant') {
      const stream = streams.get(source)
      const blocks = stream && (!stream.id || !event.message?.id || stream.id === event.message.id)
        ? stream.blocks : undefined
      for (const [index, block] of asBlocks(event.message?.content ?? event.content).entries()) {
        if (block?.type === 'tool_use') {
          yield* tool(block)
          continue
        }
        const kind = block?.type === 'thinking' ? 'reasoning' : 'text'
        let text = kind === 'reasoning' ? block.thinking : block?.text
        if (typeof text !== 'string' || !text) continue
        if (kind === 'text') hasText = true
        const expected = JSON.stringify([index, kind])
        const matches = chunk => chunk?.kind === kind && text.startsWith(chunk.text)
        const key = matches(blocks?.get(expected)) ? expected
          : blocks && [...blocks].find(([, chunk]) => matches(chunk))?.[0]
        if (key !== undefined) {
          text = text.slice(blocks.get(key).text.length)
          blocks.delete(key)
        }
        if (text) yield { type: kind, text }
      }
    } else if (type === 'user' || type === 'tool_result') {
      const blocks = type === 'tool_result' ? [event] : asBlocks(event.message?.content ?? event.content)
      for (const block of blocks) {
        if (block?.type === 'tool_result') yield* tool(block)
      }
    } else if (type === 'result' && !hasText && typeof event.result === 'string' && event.result) {
      yield { type: 'text', text: event.result }
    }
  }
}

function handleControl(frame, turn, session, approve, signal) {
  const id = frame.request_id ?? frame.requestId ?? frame.request?.request_id
  if (!id) return
  if (frame.type === 'control_cancel_request') {
    turn.pendingApprovals.get(id)?.abort()
    turn.pendingApprovals.delete(id)
    return
  }
  if (turn.pendingApprovals.has(id)) return
  const request = frame.request ?? frame
  const name = request.tool_name ?? request.toolName ?? request.tool?.name
  const send = response => session.send({ type: 'control_response', response: { request_id: id, ...response } })
  if (!name || (frame.type === 'control_request' && request.subtype !== 'can_use_tool')) {
    send({ subtype: 'error', error: '不支持的 WorkBuddy 控制请求' })
    return
  }

  const controller = new AbortController()
  turn.pendingApprovals.set(id, controller)
  const approvalSignal = AbortSignal.any([signal, controller.signal])
  const input = request.input ?? request.tool?.input
  const tool = {
    title: name,
    toolCallId: request.tool_use_id ?? request.toolUseId ?? request.tool?.id,
    rawInput: input,
    locations: request.blocked_path ? [{ path: request.blocked_path }] : [],
  }
  void (async () => {
    let allowed = false
    try {
      allowed = !approvalSignal.aborted && await approve?.(tool, approvalSignal) === true
    } catch {}
    if (turn.pendingApprovals.get(id) !== controller || approvalSignal.aborted) return
    turn.pendingApprovals.delete(id)
    // WorkBuddy 读取 allowed，Claude 兼容实现读取 behavior。
    const response = allowed
      ? { allowed: true, behavior: 'allow', updatedInput: input ?? {} }
      : { allowed: false, behavior: 'deny', reason: '操作未获批准', message: '操作未获批准' }
    send({ subtype: 'success', response })
  })().catch(error => turn.output.destroy(error))
}

export class WorkBuddyWorker {
  stderrTail = ''
  model = 'auto'
  lastUsage
  onUsage

  get processAlive() { return Boolean(this.session) }

  constructor(file, cwd, options = {}) {
    this.file = file
    this.cwd = cwd
    this.options = options
  }

  async open(cwd, binding, systemAppend, signal, persist) {
    signal?.throwIfAborted()
    this.cwd = cwd
    this.id = binding?.id
    this.systemAppend = systemAppend
    this.persist = persist
    // CLI 收到首条消息才返回 init。此时编排器已经调用过 select。
    return { mode: binding ? 'resume' : 'new', sessionId: this.id }
  }

  async select(model, signal, reasoningEffort) {
    signal?.throwIfAborted()
    const selected = model || 'auto'
    const effort = reasoningEffort || undefined
    if (selected === this.model && effort === this.reasoningEffort) return
    if (this.turn) throw new Error('当前 WorkBuddy 会话正在执行，无法切换模型或思考强度')
    this.stopProcess()
    this.model = selected
    this.reasoningEffort = effort
  }

  startProcess() {
    const mode = VALID_MODES.includes(this.options.mode) ? this.options.mode : DEFAULT_MODE
    const args = [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages',
      '--model', this.model, '--permission-mode', mode === 'accept-edits' ? 'acceptEdits' : mode,
    ]
    if (this.reasoningEffort) args.push('--effort', this.reasoningEffort)
    // CLI 的本地工具沙箱设置独立于 --sandbox（容器或远程工作区）。
    if (typeof this.options.sandbox === 'boolean') {
      args.push('--settings', JSON.stringify({ sandbox: { enabled: this.options.sandbox } }))
    }
    if (this.systemAppend) args.push('--append-system-prompt', this.systemAppend)
    for (const dir of uniqueAddDirs(this.options.addDirs)) args.push('--add-dir', dir)
    if (this.options.mcpHubUrl) {
      args.push('--mcp-config', JSON.stringify({ mcpServers: { magpie: { type: 'http', url: this.options.mcpHubUrl } } }))
    }
    if (this.id) args.push('--resume', this.id)

    this.stderrTail = ''
    const child = spawn(this.file, args, {
      cwd: this.cwd, env: environment(this.options.proxyUrl, this.file), detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let stopped = false
    const stop = () => {
      if (stopped) return
      stopped = true
      terminateGroup(child.pid)
    }
    const session = {
      send: value => {
        if (!stopped && !child.stdin.destroyed) child.stdin.write(JSON.stringify(value) + '\n')
      },
      stop: () => {
        stop()
        lines.close()
        child.stdin.destroy()
        child.stdout.destroy()
        child.stderr.destroy()
      },
    }
    this.session = session
    child.stderr.setEncoding('utf8').on('data', chunk => {
      if (this.session === session) this.stderrTail = (this.stderrTail + chunk).slice(-4096)
    })
    lines.on('line', line => {
      if (this.session !== session || !this.turn || !/^\s*\{/.test(line)) return
      let frame
      try {
        frame = JSON.parse(line)
      } catch {
        this.turn.output.destroy(new Error('WorkBuddy 返回了无效的 NDJSON'))
        return
      }
      this.turn.output.write(frame)
    })
    let processError
    child.on('error', error => { processError = error })
    child.stdin.on('error', error => { processError ??= error })
    lines.on('error', error => {
      processError ??= error
      if (this.session === session) this.turn?.output.destroy(error)
    })
    child.once('exit', stop)
    child.once('close', (code, signal) => {
      if (this.session !== session) return
      this.session = undefined
      this.dead = true
      // close 在标准流读完后触发，失败时可读取最后一段 stderr。
      const detail = processError?.message || signal || code
      this.turn?.output.end({ type: 'process_exit', detail })
    })
    return session
  }

  stopProcess() {
    const session = this.session
    this.session = undefined
    session?.stop()
  }

  stderrSummary(limit = 400) {
    return limit > 0 ? this.stderrTail.trim().slice(-limit) : ''
  }

  cancel() {
    this.close(new Error('WorkBuddy 任务已取消'))
  }

  close(error = new Error('WorkBuddy 会话已关闭')) {
    this.dead = true
    this.turn?.controller.abort(error)
    this.turn?.output.destroy(error)
    this.stopProcess()
  }

  async *runTurn({ content, signal, approve }) {
    signal?.throwIfAborted()
    if (this.dead) throw new Error('WorkBuddy 会话已关闭')
    if (this.turn) throw new Error('当前 WorkBuddy 会话正在执行')

    const controller = new AbortController()
    const activeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const turn = this.turn = { output: new PassThrough({ objectMode: true }), pendingApprovals: new Map(), controller }
    // 消费方在 yield 处提前退出时，destroy 的错误仍有监听者。
    turn.output.on('error', () => {})
    const abort = () => this.cancel()
    signal?.addEventListener('abort', abort, { once: true })
    const timeoutMs = positiveTimeout(this.options.turnTimeoutMs, DEFAULT_TURN_TIMEOUT_MS)
    const timer = setTimeout(() => this.close(new Error(`WorkBuddy 任务超时（${timeoutMs}ms）`)), timeoutMs)
    timer.unref()
    const translate = turnEvents()
    let completed = false

    try {
      const session = this.session ?? this.startProcess()
      session.send({ type: 'user', message: { role: 'user', content } })
      for await (const frame of turn.output) {
        activeSignal.throwIfAborted()
        if (frame.type === 'result') this.captureUsage(frame)
        if (frame.type === 'process_exit') {
          throw new Error('WorkBuddy 进程在任务完成前退出：' + frame.detail)
        }
        if (frame.type === 'error') {
          throw new Error('WorkBuddy 协议错误：' + (frame.error?.message ?? frame.error ?? frame.message ?? '未知错误'))
        }
        if (frame.type === 'result' && (frame.is_error || (frame.subtype && frame.subtype !== 'success'))) {
          const details = Array.isArray(frame.errors) && frame.errors.length ? frame.errors.join('\n') : frame.result
          throw new Error('WorkBuddy 任务失败：' + (details || frame.subtype || '未知错误'))
        }
        const isInit = frame.type === 'system' && (!frame.subtype || frame.subtype === 'init')
        if ((isInit || frame.type === 'result') && typeof frame.session_id === 'string' && frame.session_id) {
          if (this.id && this.id !== frame.session_id) throw new Error('WorkBuddy 返回了不同的原生会话 ID')
          if (!this.id) {
            await this.persist?.(frame.session_id)
            this.id = frame.session_id
            activeSignal.throwIfAborted()
          }
        }
        if (frame.type === 'control_request' || frame.type === 'permission_request' || frame.type === 'control_cancel_request') {
          handleControl(frame, turn, session, approve, activeSignal)
          continue
        }
        for (const event of translate(frame)) {
          activeSignal.throwIfAborted()
          yield event
        }
        if (frame.type === 'result') {
          activeSignal.throwIfAborted()
          if (!this.id) throw new Error('WorkBuddy 未返回原生会话 ID')
          completed = true
          return
        }
      }
      throw new Error('WorkBuddy 未返回本轮结果')
    } catch (error) {
      const tail = this.stderrSummary()
      const message = tail ? `${error.message}\n[WorkBuddy stderr]\n${tail}` : error.message
      if (/\bauthentication\s+required\b/i.test(message)) {
        throw new Error(message.trimEnd() + LOGIN_HINT, { cause: error })
      }
      if (tail) throw new Error(message, { cause: error })
      throw error
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      controller.abort()
      this.turn = undefined
      turn.output.destroy()
      if (!completed) this.close()
    }
  }

  captureUsage(frame) {
    const usage = frame.usage ?? frame.result?.usage
    if (!usage && frame.total_cost_usd === undefined && frame.quotaExceed === undefined) return
    const last = {
      ...(usage && typeof usage === 'object' ? { usage } : {}),
      ...(typeof frame.total_cost_usd === 'number' ? { totalCostUsd: frame.total_cost_usd } : {}),
      ...(frame.quotaExceed && typeof frame.quotaExceed === 'object' ? { quotaExceed: frame.quotaExceed } : {}),
      at: new Date().toISOString(),
    }
    this.lastUsage = last
    try { this.onUsage?.(last) } catch {}
  }
}

export class WorkBuddyAdapter {
  id = 'workbuddy'
  runtimeId = this.id
  provider = PROVIDER
  displayName = DISPLAY_NAME
  lastUsage

  normalizeOptions(options = {}) {
    return {
      command: options.command ?? '',
      proxyUrl: typeof options.proxyUrl === 'string' ? options.proxyUrl.trim() : DEFAULT_PROXY_URL,
      mode: VALID_MODES.includes(options.mode) ? options.mode : DEFAULT_MODE,
      sandbox: options.sandbox,
      addDirs: uniqueAddDirs(options.addDirs),
      mcpHubUrl: options.mcpHubUrl?.trim() ?? '',
      turnTimeoutMs: positiveTimeout(options.turnTimeoutMs, DEFAULT_TURN_TIMEOUT_MS),
    }
  }

  listModels(options) {
    return listModels(options)
  }

  resolveUnlistedModel() {
    return { reasoning }
  }

  async spawn(cwd, options, signal) {
    signal?.throwIfAborted()
    const normalized = this.normalizeOptions(options)
    const file = await executable(normalized.command)
    signal?.throwIfAborted()
    const worker = new WorkBuddyWorker(file, cwd, normalized)
    worker.onUsage = usage => { this.lastUsage = usage }
    if (this.lastUsage !== undefined) worker.lastUsage = this.lastUsage
    return worker
  }

  readQuota(options, signal) {
    return readQuota(options, signal, this.lastUsage)
  }

  runTurn(worker, request) {
    return worker.runTurn(request)
  }
}
