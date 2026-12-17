import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { buildEnvironment, describeEffort, resolveExecutable, RUNTIME_PROVIDERS, uniqueAddDirs } from './base.js'

export const DEFAULT_PROXY_URL = 'http://127.0.0.1:7897'
export const DEFAULT_MODE = 'auto'
export const VALID_MODES = ['auto', 'accept-edits', 'default']

const RPC_TIMEOUT = 30000
const INTERRUPT_TIMEOUT = 1000
const PROVIDER = RUNTIME_PROVIDERS.codex
const fallbackReasoning = { efforts: ['low', 'medium', 'high', 'xhigh'].map(describeEffort), defaultEffort: 'medium' }

function modalitiesFor(model) {
  if (!Array.isArray(model?.inputModalities)) return ['text', 'image']
  const allowed = [...new Set(model.inputModalities.filter(item => item === 'text' || item === 'image'))]
  return allowed.length ? allowed : ['text']
}

function reasoningFor(model) {
  const efforts = new Map()
  for (const item of Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : []) {
    const id = item?.reasoningEffort
    if (typeof id !== 'string' || !id) continue
    efforts.set(id, {
      ...describeEffort(id),
      ...(typeof item.description === 'string' && { description: item.description }),
    })
  }
  if (!efforts.size) return
  const requested = model.defaultReasoningEffort
  return {
    efforts: [...efforts.values()],
    defaultEffort: efforts.has(requested) ? requested : efforts.keys().next().value,
  }
}

export function executable(command) {
  return resolveExecutable({
    command,
    binary: 'codex',
    displayName: 'Codex CLI',
    searchDirs: ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin')],
  })
}

function normalizeOptions(options = {}) {
  return {
    command: options.command ?? '',
    proxyUrl: options.proxyUrl ?? DEFAULT_PROXY_URL,
    mode: VALID_MODES.includes(options.mode) ? options.mode : DEFAULT_MODE,
    sandbox: options.sandbox !== false,
    addDirs: uniqueAddDirs(options.addDirs),
    mcpHubUrl: options.mcpHubUrl?.trim() ?? '',
  }
}

export async function listModels(options = {}) {
  const normalized = normalizeOptions(options)
  const file = await executable(normalized.command)
  const timeout = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 && options.timeoutMs <= 0xffffffff
    ? options.timeoutMs
    : 20000
  const deadline = AbortSignal.timeout(timeout)
  const worker = new CodexWorker(file, tmpdir(), normalized)
  try {
    await worker.initialize(deadline)
    const models = new Map()
    const cursors = new Set()
    let cursor
    do {
      const page = await worker.request('model/list', cursor ? { cursor } : {}, deadline)
      if (!Array.isArray(page?.data)) throw new Error('model/list 未返回模型数组')
      for (const model of page.data) {
        if (typeof model.model !== 'string' || !model.model || model.hidden) continue
        const reasoning = reasoningFor(model)
        models.set(model.model, {
          id: model.model,
          name: model.displayName || model.model,
          displayName: model.displayName || model.model,
          provider: PROVIDER,
          inputModalities: modalitiesFor(model),
          defaultReasoningEffort: model.defaultReasoningEffort,
          supportedReasoningEfforts: model.supportedReasoningEfforts,
          ...(reasoning && { reasoning }),
        })
      }
      cursor = page.nextCursor
      if (cursor) {
        if (cursors.has(cursor)) throw new Error('model/list 返回了重复的分页游标')
        cursors.add(cursor)
      }
    } while (cursor)
    return [...models.values()]
  } catch (err) {
    const reason = deadline.aborted ? `获取 Codex 模型超时（${timeout}ms）` : `获取 Codex 模型失败：${err.message}`
    throw new Error([reason, worker.stderrSummary(), '请检查 Codex CLI 登录状态和代理设置。'].filter(Boolean).join('\n'), { cause: err })
  } finally {
    worker.close()
  }
}

/** 解析 `account/rateLimits/read` 的 RateLimitSnapshot（优先 codex 桶，屏蔽账号标识）。 */
export function parseCodexRateLimits(payload) {
  const buckets = payload?.rateLimitsByLimitId
  const chosen = (buckets && typeof buckets === 'object' && buckets.codex) || payload?.rateLimits
  if (!chosen || typeof chosen !== 'object') throw new Error('Codex 未返回额度快照')
  const windows = []
  for (const key of ['primary', 'secondary']) {
    const row = chosen[key]
    if (!row || typeof row !== 'object') continue
    const used = Number(row.usedPercent)
    if (!Number.isFinite(used)) continue
    const usedPercent = Math.max(0, Math.min(100, Math.round(used)))
    const duration = Number.isFinite(Number(row.windowDurationMins)) ? Number(row.windowDurationMins) : undefined
    const label = duration === 300 ? '5 小时窗口' : duration === 10080 ? '每周额度'
      : duration ? `${Math.round(duration / 60)} 小时窗口` : key
    const resets = typeof row.resetsAt === 'number'
      ? (row.resetsAt > 1e12 ? row.resetsAt : row.resetsAt * 1000)
      : typeof row.resetsAt === 'string' ? Date.parse(row.resetsAt) : NaN
    windows.push({
      id: key,
      label,
      remainingPercent: 100 - usedPercent,
      usedPercent,
      resetsAtMs: Number.isFinite(resets) ? resets : null,
      ...(duration === undefined ? {} : { windowDurationMins: duration }),
    })
  }
  if (!windows.length) throw new Error('Codex 未返回可用额度窗口')
  const creditsRaw = chosen.credits
  const credits = creditsRaw && typeof creditsRaw === 'object' ? {
    hasCredits: creditsRaw.hasCredits === true,
    unlimited: creditsRaw.unlimited === true,
    ...(creditsRaw.balance === undefined
      ? {}
      : { balance: creditsRaw.balance === null ? null : String(creditsRaw.balance) }),
  } : undefined
  const plan = typeof chosen.planType === 'string' && chosen.planType
    ? chosen.planType[0].toUpperCase() + chosen.planType.slice(1) : undefined
  return {
    runtimeId: 'codex',
    status: 'ok',
    ...(plan ? { planLabel: plan } : {}),
    windows,
    ...(credits ? { credits } : {}),
  }
}

/** 读取 Codex 官方额度：优先复用池内存活的 CodexWorker，否则短生命周期 app-server。 */
export async function readQuota(options = {}, signal, context = {}) {
  const normalized = normalizeOptions(options)
  const deadline = signal ?? AbortSignal.timeout(15000)
  const live = context.liveWorker
  if (live && !live.dead) {
    const response = await live.request('account/rateLimits/read', { excludeResetCreditDetails: true }, deadline)
    return parseCodexRateLimits(response)
  }
  const file = await executable(normalized.command)
  deadline.throwIfAborted()
  const worker = new CodexWorker(file, tmpdir(), normalized)
  try {
    await worker.initialize(deadline)
    const response = await worker.request('account/rateLimits/read', { excludeResetCreditDetails: true }, deadline)
    return parseCodexRateLimits(response)
  } finally {
    worker.close()
  }
}

/** `account/rateLimits/updated` 通知入口：记录最新快照并通知挂接的回调。 */
export function applyRateLimitsNotification(worker, params) {
  if (!worker || typeof worker !== 'object') return
  const value = params?.rateLimits ?? params
  worker.lastRateLimits = value
  try { worker.onRateLimits?.(value) } catch {}
}

const APPROVAL_TITLES = {
  'item/commandExecution/requestApproval': '执行命令',
  'item/fileChange/requestApproval': '修改文件',
  'item/permissions/requestApproval': '授予本轮权限',
  'mcpServer/elicitation/request': '调用 MCP 工具',
}

function approvalTool(method, params) {
  if (method === 'mcpServer/elicitation/request') {
    const { serverName, message, mode, url } = params
    return {
      toolCallId: params.elicitationId || serverName || 'mcp',
      kind: method,
      title: `Codex ${APPROVAL_TITLES[method]}${serverName ? ` · ${serverName}` : ''}`,
      locations: [],
      rawInput: { serverName, message, mode, url },
    }
  }
  const { command, cwd, grantRoot, itemId, reason, permissions, kind, networkApprovalContext } = params
  return {
    toolCallId: itemId,
    kind: method,
    title: 'Codex ' + APPROVAL_TITLES[method],
    locations: [grantRoot, cwd].filter(Boolean).map(path => ({ path })),
    rawInput: { command, reason, kind, permissions, networkApprovalContext },
  }
}

function toolProgress(method, item) {
  let title
  switch (item.type) {
    case 'commandExecution': title = item.command || '执行命令'; break
    case 'fileChange': title = '修改文件'; break
    case 'mcpToolCall': title = `${item.server}/${item.tool}`; break
    case 'dynamicToolCall':
    case 'collabAgentToolCall': title = item.tool; break
    case 'subAgentActivity': title = item.kind; break
    case 'webSearch': title = '网页检索'; break
    case 'imageView': title = '读取图片'; break
    case 'imageGeneration': title = '生成图片'; break
    case 'contextCompaction': title = '压缩上下文'; break
  }
  if (!title) return
  const status = item.status || (method === 'item/started' ? 'inProgress' : 'completed')
  return { type: 'reasoning', text: `\n[工具] ${title} (${status})\n` }
}

export class CodexWorker {
  #pending = new Map()
  #nextId = 0
  #stderr = ''
  #transport = new AbortController()
  #turn
  #interrupt
  #closed = false
  #hello
  #selection = {}
  lastRateLimits
  onRateLimits

  constructor(file, cwd, options = {}) {
    this.options = normalizeOptions(options)
    const env = buildEnvironment({ proxyUrl: this.options.proxyUrl })
    if (env.HTTPS_PROXY) env.ALL_PROXY = env.all_proxy = env.HTTPS_PROXY
    const { addDirs, mcpHubUrl } = this.options
    const args = []
    // Seatbelt 会逐条检查可写根；出现不存在或非目录的路径（例如 app.asar 归档内部
    // 的技能目录）时整条命令在启动前失败（Not a directory）。只交给 Codex 真实目录。
    const roots = addDirs.filter(dir => {
      try { return statSync(dir).isDirectory() } catch { return false }
    })
    // app-server 用配置覆盖接收 workspace-write 根目录。
    if (roots.length) args.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`)
    if (mcpHubUrl) args.push('-c', `mcp_servers.magpie.url=${JSON.stringify(mcpHubUrl)}`)
    args.push('app-server', '--stdio')
    const child = this.child = spawn(file, args, {
      cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stderr.setEncoding('utf8').on('data', chunk => {
      this.#stderr = (this.#stderr + chunk).slice(-4096)
    })
    createInterface({ input: child.stdout }).on('line', line => {
      if (!line.trim() || this.#transport.signal.aborted) return
      try {
        this.#receive(JSON.parse(line))
      } catch (error) {
        this.#fail(new Error('Codex app-server 返回了无效协议消息', { cause: error }))
        this.close()
      }
    })

    let processError
    child.on('error', error => { processError = error })
    child.stdin.on('error', () => {
      // 子进程退出时等待 close，确保 stderr 已读完。
    })
    child.stdout.on('error', error => { processError = error })
    child.once('close', (code, signal) => {
      const detail = processError?.message || signal || code
      this.#fail(new Error(`Codex app-server 已退出（${detail}）`))
    })
  }

  get dead() {
    return this.#closed || this.#transport.signal.aborted
  }

  stderrSummary(limit = 400) {
    return this.#stderr.trim().slice(-limit)
  }

  #fail(error) {
    this.#transport.abort(error)
    this.#turn?.output.destroy(error)
  }

  #send(message) {
    this.#transport.signal.throwIfAborted()
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }

  async request(method, params, signal, timeout = RPC_TIMEOUT) {
    const deadline = AbortSignal.timeout(timeout)
    const lifetime = AbortSignal.any([this.#transport.signal, deadline, ...(signal ? [signal] : [])])
    lifetime.throwIfAborted()
    const id = ++this.#nextId
    let abort
    try {
      return await new Promise((resolve, reject) => {
        abort = () => reject(deadline.aborted ? new Error(`Codex ${method} 请求超时（${timeout}ms）`) : lifetime.reason)
        lifetime.addEventListener('abort', abort, { once: true })
        this.#pending.set(id, { method, resolve, reject })
        this.#send({ id, method, params })
      })
    } finally {
      lifetime.removeEventListener('abort', abort)
      this.#pending.delete(id)
    }
  }

  initialize(signal) {
    this.#hello ??= (async () => {
      await this.request('initialize', {
        clientInfo: { name: 'dsh-runtime-bridge', version: '0.1.0' },
        capabilities: {},
      }, signal)
      this.#send({ method: 'initialized' })
    })()
    return this.#hello
  }

  async open(cwd, binding, systemAppend, signal, persist) {
    await this.initialize(signal)
    const strict = this.options.mode === 'default'
    const params = {
      cwd,
      sandbox: strict ? 'read-only' : this.options.sandbox ? 'workspace-write' : 'danger-full-access',
      // 非 default 模式不向用户请求审批：Codex 的审批请求不再送到宿主，
      // 沙箱仍按上面的档位生效，需要越界的命令将无法获批。
      approvalPolicy: strict ? 'untrusted' : 'never',
      approvalsReviewer: 'user',
      ...(systemAppend && { developerInstructions: systemAppend }),
    }
    const opened = binding
      ? await this.request('thread/resume', { ...params, threadId: binding.id, excludeTurns: true }, signal)
      : await this.request('thread/start', { ...params, ephemeral: false }, signal)
    const id = opened?.thread?.id
    if (typeof id !== 'string' || !id) throw new Error('Codex 未返回线程 ID')
    if (binding && id !== binding.id) throw new Error('Codex 返回的线程 ID 与绑定不一致')
    this.id = id
    if (!binding) await persist(id)
    return { mode: binding ? 'resume' : 'new', sessionId: id }
  }

  async select(model, signal, reasoningEffort) {
    signal?.throwIfAborted()
    const [slug, effort] = typeof model === 'string' ? model.split(':', 2) : [model?.model, model?.effort]
    this.#selection = { model: slug || undefined, effort: reasoningEffort ?? (effort || undefined) }
  }

  #receive(message) {
    if (!message || typeof message !== 'object') return
    const { id, method, params } = message
    if (method === 'account/rateLimits/updated') {
      applyRateLimitsNotification(this, params)
      return
    }
    if (!method) {
      const pending = this.#pending.get(id)
      if (message.error) pending?.reject(new Error(`Codex ${pending.method}：${message.error.message}`))
      else pending?.resolve(message.result)
      return
    }
    const turn = this.#turn
    if (id != null && !Object.hasOwn(APPROVAL_TITLES, method)) {
      this.#send({ id, error: { code: -32601, message: 'DSH 不支持此 Codex 服务端请求' } })
      return
    }
    if (!turn || params?.threadId !== this.id) {
      if (id != null) this.#replyApproval(message, false, true)
      return
    }
    // 启动响应到达前，先保留同线程事件，等取得轮次 ID 后再路由。
    if (!turn.id) turn.early.push(message)
    else this.#deliver(turn, message)
  }

  #deliver(turn, message) {
    const { id, method, params } = message
    if (method === 'serverRequest/resolved') {
      turn.approvals.get(params.requestId)?.abort()
      return
    }
    const messageTurnId = params.turnId ?? params.turn?.id
    if (turn.finished || (messageTurnId != null && messageTurnId !== turn.id) || (messageTurnId == null && method !== 'mcpServer/elicitation/request')) {
      if (id != null) this.#replyApproval(message, false, true)
      return
    }
    if (id != null) {
      void this.#approve(turn, message).catch(error => turn.output.destroy(error))
      return
    }
    if (turn.signal.aborted) return

    switch (method) {
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        turn.output.write({ type: 'reasoning', text: params.delta })
        break
      case 'item/agentMessage/delta':
        turn.textItems.add(params.itemId)
        turn.output.write({ type: 'text', text: params.delta })
        break
      case 'item/started':
      case 'item/completed': {
        const item = params.item
        if (method === 'item/completed' && item.type === 'agentMessage' && item.text && !turn.textItems.has(item.id)) {
          turn.output.write({ type: 'text', text: item.text })
        }
        const event = toolProgress(method, item)
        if (event) turn.output.write(event)
        break
      }
      case 'item/mcpToolCall/progress':
        turn.output.write({ type: 'reasoning', text: `\n[工具] ${params.message}\n` })
        break
      case 'error':
        if (!params.willRetry) turn.error = params.error?.message
        break
      case 'turn/completed': {
        turn.finished = true
        for (const approval of turn.approvals.values()) approval.abort()
        const { status, error } = params.turn
        if (status === 'completed') turn.output.end()
        else turn.output.destroy(new Error(`Codex 轮次${status === 'interrupted' ? '已中断' : '失败'}：${error?.message || turn.error || status}`))
        break
      }
    }
  }

  async #approve(turn, message) {
    const request = new AbortController()
    const { id, method, params } = message
    turn.approvals.set(id, request)
    const signal = AbortSignal.any([turn.signal, request.signal, this.#transport.signal])
    let allowed = false
    try {
      if (!signal.aborted) allowed = (await turn.approve?.(approvalTool(method, params), signal)) === true
    } catch {
      // 宿主拒绝或退出审批时，按拒绝处理。
    } finally {
      turn.approvals.delete(id)
    }
    if (request.signal.aborted || this.#transport.signal.aborted || turn.finished) return
    this.#replyApproval(message, allowed && !signal.aborted, signal.aborted)
  }

  #replyApproval({ id, method, params }, allowed, cancelled) {
    const result = method === 'item/permissions/requestApproval'
      ? { permissions: allowed ? params.permissions : {}, scope: 'turn' }
      : method === 'mcpServer/elicitation/request'
        ? { action: allowed ? 'accept' : cancelled ? 'cancel' : 'decline', content: allowed ? {} : null, _meta: null }
        : { decision: allowed ? 'accept' : cancelled ? 'cancel' : 'decline' }
    this.#send({ id, result })
  }

  async *runTurn({ content, signal, approve }) {
    signal?.throwIfAborted()
    if (!this.id || this.dead) throw new Error('Codex 线程尚未打开或已关闭')
    if (this.#turn) throw new Error('当前 Codex 线程正在执行')
    const output = new PassThrough({ objectMode: true })
    output.on('error', () => {})
    const controller = new AbortController()
    const lifetime = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])])
    const turn = this.#turn = {
      output, controller, signal: lifetime, approve, approvals: new Map(), early: [], textItems: new Set(),
    }
    const abort = () => {
      this.cancel()
      output.destroy(new Error('Codex 任务已取消'))
    }
    signal?.addEventListener('abort', abort, { once: true })

    let settled = false
    try {
      // 取消时仍需接收 turn/start 的响应，取得 turn/interrupt 所需的轮次 ID。
      turn.started = this.request('turn/start', {
        threadId: this.id,
        input: content.map(item => {
          if (item.type === 'localImage') return { type: 'localImage', path: item.path }
          if (item.type === 'image') return { type: 'image', url: item.url }
          return { type: 'text', text: item.text }
        }),
        ...this.#selection,
      }).then(result => {
        turn.id = result?.turn?.id
        if (!turn.id) throw new Error('Codex 未返回轮次 ID')
        for (const message of turn.early) this.#deliver(turn, message)
        turn.early.length = 0
      })
      void turn.started.catch(error => output.destroy(error))
      for await (const event of output) yield event
      settled = true
    } finally {
      signal?.removeEventListener('abort', abort)
      if (!settled) this.close()
      controller.abort()
      this.#turn = undefined
      output.destroy()
    }
  }

  cancel() {
    const turn = this.#turn
    if (!turn || turn.finished || this.#interrupt) return
    const deadline = AbortSignal.timeout(INTERRUPT_TIMEOUT)
    // 先建立中断任务，避免审批的取消回调重入。
    this.#interrupt = Promise.race([
      (async () => {
        await turn.started
        if (!deadline.aborted && !turn.finished && turn.id) {
          await this.request('turn/interrupt', { threadId: this.id, turnId: turn.id }, deadline, INTERRUPT_TIMEOUT)
        }
      })(),
      new Promise(resolve => deadline.addEventListener('abort', resolve, { once: true })),
    ]).catch(() => {})
    turn.controller.abort()
    turn.output.destroy(new Error('Codex 任务已取消'))
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    this.cancel()
    const terminate = () => {
      this.#fail(new Error('Codex app-server 已关闭'))
      this.child.stdin.end()
      const pid = this.child.pid
      if (!pid) return
      try { process.kill(-pid, 'SIGTERM') } catch { return }
      const timer = setTimeout(() => {
        try { process.kill(-pid, 'SIGKILL') } catch {}
      }, 1000)
      timer.unref()
      this.child.once('close', () => {
        try { process.kill(-pid, 0) } catch { clearTimeout(timer) }
      })
    }
    if (this.#interrupt) void this.#interrupt.then(terminate)
    else terminate()
  }
}

export class CodexAdapter {
  id = 'codex'
  runtimeId = 'codex'
  provider = PROVIDER
  displayName = 'Codex CLI'
  supportsImages = true

  normalizeOptions(options) {
    return normalizeOptions(options)
  }

  listModels(options) {
    return listModels(options)
  }

  readQuota(options, signal, context) {
    return readQuota(options, signal, context)
  }

  resolveUnlistedModel(id, models) {
    const [slug, effort] = id.split(':', 2)
    if (effort) {
      const name = models.find(item => item.id === slug)?.name ?? slug
      return { name, inputModalities: ['text', 'image'], reasoning: { efforts: [describeEffort(effort)], defaultEffort: effort } }
    }
    return { inputModalities: ['text', 'image'], reasoning: fallbackReasoning }
  }

  async spawn(cwd, options = {}, signal) {
    const file = await executable(options.command)
    signal?.throwIfAborted()
    return new CodexWorker(file, cwd, options)
  }

  runTurn(worker, options) {
    return worker.runTurn(options)
  }
}
