import { randomUUID } from 'node:crypto'
import { RUNTIME_IDS, RUNTIME_DISPLAY_NAMES } from '../adapters/base.js'
import { buildHandoffContext, buildSystemAppend } from './context-injector.js'

function poolKey({ runtimeId, sessionId, taskKey }) {
  return JSON.stringify([runtimeId, sessionId, taskKey ?? null])
}

export class OrchestratorDispatcher {
  #workers = new Map()
  #active = new Map()
  #lifetime = new AbortController()
  #idleTimeoutMs
  #observer

  constructor(registry, adapters, { idleTimeoutMs = 15 * 60 * 1000 } = {}) {
    this.registry = registry
    this.adapters = new Map(adapters.map(adapter => [adapter.runtimeId, adapter]))
    this.#idleTimeoutMs = idleTimeoutMs
  }

  setIdleTimeoutMs(ms) {
    if (ms === this.#idleTimeoutMs) return
    this.#idleTimeoutMs = ms
    for (const [key, entry] of this.#workers) this.#scheduleIdle(key, entry)
  }

  /** 观察池内新建的 Worker（额度服务据此挂接 Codex 的 rateLimits 通知）。 */
  setWorkerObserver(observer) {
    this.#observer = typeof observer === 'function' ? observer : undefined
    if (this.#observer) for (const entry of this.#workers.values()) this.#observer(entry.worker)
  }

  /** 池内某个 Runtime 的存活 Worker；没有时返回 undefined。 */
  liveWorker(runtimeId) {
    for (const entry of this.#workers.values()) {
      if (entry.runtimeId === runtimeId && entry.worker && !entry.worker.dead) return entry.worker
    }
    return undefined
  }

  #clearIdle(entry) {
    if (!entry?.idleTimer) return
    clearTimeout(entry.idleTimer)
    entry.idleTimer = undefined
  }

  #scheduleIdle(key, entry) {
    this.#clearIdle(entry)
    if (!(this.#idleTimeoutMs > 0) || this.#active.has(key)) return
    const timer = setTimeout(() => {
      if (entry.idleTimer !== timer || this.#workers.get(key) !== entry || this.#active.has(key)) return
      this.#dropWorker(key)
    }, this.#idleTimeoutMs)
    entry.idleTimer = timer
    timer.unref?.()
  }

  #dropWorker(key) {
    const entry = this.#workers.get(key)
    this.#clearIdle(entry)
    this.#workers.delete(key)
    entry?.worker.close()
  }

  #assertIdle(key, runtimeId) {
    if (this.#active.has(key)) {
      const name = RUNTIME_DISPLAY_NAMES[runtimeId].replace(/ CLI$/, '')
      throw new Error(`当前 ${name} 会话正在执行`)
    }
  }

  release(sessionId) {
    for (const active of this.#active.values()) {
      if (active.sessionId === sessionId) active.controller?.abort()
    }
    for (const [key, entry] of this.#workers) {
      if (entry.sessionId === sessionId) this.#dropWorker(key)
    }
  }

  close() {
    this.#lifetime.abort()
    for (const key of this.#workers.keys()) this.#dropWorker(key)
  }

  async inspect(identity) {
    const location = await this.registry.locate(identity)
    const binding = await this.registry.read(location)
    const entry = this.#workers.get(poolKey(identity))
    const workerAlive = Boolean(entry && !entry.worker.dead && entry.worker.processAlive !== false && entry.bindingKey === location.key)
    return { ...this.registry.describe(location, binding), workerAlive }
  }

  async inspectAll(scope) {
    const rows = await Promise.all(RUNTIME_IDS.map(async runtimeId =>
      [runtimeId, await this.inspect({ ...scope, runtimeId })]))
    return Object.fromEntries(rows)
  }

  async #reset(identities, resetBindings) {
    const keys = identities.map(poolKey)
    const turns = keys.map((key, index) => {
      const active = this.#active.get(key)
      if (active && !active.controller) this.#assertIdle(key, identities[index].runtimeId)
      return active
    })
    const lock = {}
    for (const key of keys) this.#active.set(key, lock)
    try {
      for (const turn of turns) turn?.controller.abort()
      for (const key of keys) this.#dropWorker(key)
      // 等待已开始的原子写入，随后删除绑定。被取消的旧轮次不能再写回。
      await Promise.allSettled(turns.map(turn => turn?.pendingWrite))
      return await resetBindings()
    } finally {
      for (const key of keys) this.#active.delete(key)
    }
  }

  reset(identity) {
    return this.#reset([identity], () => this.registry.reset(identity))
  }

  releaseSubtask(identity) {
    if (!identity.taskKey) throw new Error('缺少一次性任务标识')
    return this.reset(identity)
  }

  resetAll(scope) {
    const identities = RUNTIME_IDS.map(runtimeId => ({ ...scope, runtimeId }))
    return this.#reset(identities, () => this.registry.resetAll(scope))
  }

  async dispatchSubtask({ runtimeId, taskKey = 'subtask:' + runtimeId, prompt, ...options }) {
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('请提供任务内容')
    if (typeof taskKey !== 'string' || !taskKey.trim()) throw new Error('taskKey 不能为空')
    const text = []
    let summary = ''
    const turn = this.runTurn({
      ...options, runtimeId, taskKey, message: { id: randomUUID(), content: prompt },
    })
    let step = await turn.next()
    while (!step.done) {
      const event = step.value
      if (event.type === 'text') text.push(event.text)
      if (event.type === 'reasoning' && summary.length <= 600) {
        summary += event.text.slice(0, 601 - summary.length)
      }
      step = await turn.next()
    }
    const { sessionId, turnCount, mode } = step.value
    return {
      ok: true, runtimeId, sessionId, turnCount, mode,
      text: text.join(''), summary: summary.length > 600 ? summary.slice(0, 599).trim() + '…' : summary.trim(),
    }
  }

  async *runTurn({
    runtimeId,
    sessionId,
    workspace,
    taskKey,
    fresh = false,
    model,
    modelInfo,
    reasoningEffort,
    message,
    historyMessages,
    enableRuntimeHandoff,
    instructions,
    addDirs = [],
    injectProjectGuidance,
    contextPaths,
    runtimeOptions = {},
    mcpHubUrl = runtimeOptions.mcpHubUrl,
    approve,
    signal: callerSignal,
  }) {
    const controller = new AbortController()
    const signal = AbortSignal.any([this.#lifetime.signal, controller.signal, ...(callerSignal ? [callerSignal] : [])])
    signal.throwIfAborted()
    const adapter = this.adapters.get(runtimeId)
    if (!adapter || runtimeOptions.enabled === false) throw new Error('Runtime 未启用：' + runtimeId)
    if (!sessionId || !message?.id) throw new Error('缺少 DSH 会话或用户消息标识')
    const identity = { runtimeId, sessionId, workspace, taskKey }
    const key = poolKey(identity)
    this.#assertIdle(key, runtimeId)
    const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content
    const validItem = item => {
      if (item?.type === 'text' && typeof item.text === 'string') return true
      if (!adapter.supportsImages) return false
      if (item?.type === 'localImage' && typeof item.path === 'string' && item.path.length > 0) return true
      if (item?.type === 'image' && typeof item.url === 'string' && item.url.length > 0) return true
      return false
    }
    if (!Array.isArray(content) || !content.length || content.some(item => !validItem(item))) {
      const name = RUNTIME_DISPLAY_NAMES[runtimeId].replace(/ CLI$/, '')
      throw new Error(adapter.supportsImages ? `当前 ${name} 入口仅接受文本与图片消息` : `当前 ${name} 入口仅接受文本消息`)
    }

    const turn = { sessionId, controller }
    this.#active.set(key, turn)
    this.#clearIdle(this.#workers.get(key))
    let entry
    let persist
    let settled = false
    let failed = false
    const cancel = () => entry?.worker.cancel?.()
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const location = await this.registry.locate(identity)
      signal.throwIfAborted()
      if (fresh) {
        this.#dropWorker(key)
        await this.registry.reset(identity)
        signal.throwIfAborted()
      }
      let binding = await this.registry.read(location)
      signal.throwIfAborted()
      if (binding?.lastMessageId === message.id && binding.lastStatus === 'settled') {
        throw new Error('这条任务已执行完成，已阻止重复投递')
      }

      const handoff = !taskKey && enableRuntimeHandoff !== false
        ? buildHandoffContext({ messages: historyMessages, currentMessageId: message.id, lastKnownMessageId: binding?.lastMessageId })
        : undefined
      const prompt = handoff?.turns ? [{ type: 'text', text: handoff.text + '\n\n' }, ...content] : content

      persist = async values => {
        if (this.#active.get(key) !== turn) signal.throwIfAborted()
        const next = { ...binding, ...values }
        turn.pendingWrite = this.registry.write(location, next)
        await turn.pendingWrite
        binding = next
      }
      const systemAppend = buildSystemAppend({ injectProjectGuidance, instructions, contextPaths, mcpHubUrl })
      const options = { ...runtimeOptions, addDirs, mcpHubUrl }
      const spawnOptions = adapter.normalizeOptions?.(options) ?? options
      const fingerprint = JSON.stringify({ systemAppend, spawnOptions })

      entry = this.#workers.get(key)
      if (entry && (entry.bindingKey !== location.key || entry.fingerprint !== fingerprint || entry.worker.dead)) {
        this.#dropWorker(key)
        entry = undefined
      }

      let sessionMode = 'reuse'
      let runningState
      if (!entry) {
        const worker = await adapter.spawn(location.cwd, spawnOptions, signal)
        if (signal.aborted) {
          worker.close()
          signal.throwIfAborted()
        }
        entry = { worker, runtimeId, sessionId, bindingKey: location.key, fingerprint }
        this.#workers.set(key, entry)
        this.#observer?.(worker)
        const fallbackMode = binding ? 'resume' : 'new'
        const opened = await worker.open(location.cwd, binding, systemAppend, signal, id =>
          persist({ id, cwd: location.cwd, createdAt: new Date().toISOString(), turnCount: 0, ...runningState }),
        )
        sessionMode = opened?.mode ?? fallbackMode
      }

      const { worker } = entry
      signal.throwIfAborted()
      const nextTurn = (binding?.turnCount ?? 0) + 1
      yield {
        type: 'session', runtimeId, mode: sessionMode, sessionId: worker.id, turnCount: nextTurn, cwd: location.cwd,
        ...(handoff?.turns && { handoffTurns: handoff.turns }),
      }

      signal.throwIfAborted()
      if (model !== undefined) {
        const selected = adapter.modelForTurn?.(model, reasoningEffort, modelInfo) ?? model
        await worker.select(selected, signal, reasoningEffort)
      }
      signal.throwIfAborted()
      runningState = { lastMessageId: message.id, lastStatus: 'running', lastUsedAt: new Date().toISOString() }
      // 部分 CLI 在首轮输入后才返回原生 ID。随 ID 一并写入，避免留下无法恢复的绑定。
      if (worker.id) await persist(runningState)
      signal.throwIfAborted()

      for await (const event of adapter.runTurn(worker, { content: prompt, approve, signal })) {
        signal.throwIfAborted()
        yield event
      }
      signal.throwIfAborted()
      await persist({ turnCount: nextTurn, lastStatus: 'settled', lastUsedAt: new Date().toISOString() })
      settled = true
      return { sessionId: worker.id, turnCount: nextTurn, mode: sessionMode }
    } catch (error) {
      failed = true
      const tail = entry?.worker.stderrSummary?.()
      const name = RUNTIME_DISPLAY_NAMES[runtimeId].replace(/ CLI$/, '')
      if (tail && error instanceof Error && !error.message.includes(tail)) {
        throw new Error(`${error.message}\n[${name} stderr]\n${tail}`, { cause: error })
      }
      throw error
    } finally {
      try {
        if (!settled) {
          const cancelled = signal.aborted || !failed
          controller.abort()
          if (entry && this.#workers.get(key) === entry) this.#dropWorker(key)
          if (persist && entry?.worker.id && this.#active.get(key) === turn) {
            await persist({ lastStatus: cancelled ? 'cancelled' : 'failed', lastUsedAt: new Date().toISOString() })
          }
        }
      } catch {
        // 避免清理或状态写入失败覆盖原始异常。
      } finally {
        signal.removeEventListener('abort', cancel)
        if (this.#active.get(key) === turn) {
          this.#active.delete(key)
          // 未进入 worker 的请求（如重复投递）也要恢复原有 worker 的闲置回收。
          const retained = this.#workers.get(key)
          if (retained) this.#scheduleIdle(key, retained)
        }
      }
    }
  }
}
