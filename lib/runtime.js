import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Worker, executable } from './acp.js'

const digest = value => createHash('sha256').update(value).digest('hex')

export const PROJECT_GUIDANCE_SYSTEM =
  '当任务涉及当前工作区项目、本地文件或历史背景时，优先查阅当前工作目录的 AGENTS.md，并按其指引读取与本次任务相关的项目记忆或工作记录；若是单纯寒暄、测试或无需文件的普通问答，直接回复即可，不必强行读取文件或执行命令。遵守当前文件访问权限。'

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

function normalizeBinding(raw) {
  if (!raw) return undefined
  if (!raw.id || typeof raw.id !== 'string') throw new Error('AGY 会话记录不完整')
  const lastMessageId = raw.lastMessageId ?? raw.message
  const lastStatus = raw.lastStatus ?? (raw.message ? 'settled' : undefined)
  return {
    ...raw,
    turnCount: Number.isInteger(raw.turnCount) && raw.turnCount >= 0 ? raw.turnCount : 0,
    ...(lastMessageId ? { lastMessageId } : {}),
    ...(lastStatus ? { lastStatus } : {}),
  }
}

export class Runtime {
  workers = new Map()
  active = new Set()
  lifetime = new AbortController()

  constructor(root, spawn = async (cwd, options) => new Worker(await executable(options?.command), cwd, options)) {
    this.root = root
    this.spawn = spawn
  }

  async bindingPath(sessionId, workspace) {
    const cwd = await realpath(workspace)
    const key = digest(JSON.stringify([sessionId, cwd]))
    return { cwd, key, path: join(this.root, key + '.json') }
  }

  async readBinding(path) {
    try {
      return normalizeBinding(JSON.parse(await readFile(path, 'utf8')))
    } catch (err) {
      if (err.code === 'ENOENT') return undefined
      throw err
    }
  }

  release(sessionId) {
    this.workers.get(sessionId)?.close()
    this.workers.delete(sessionId)
  }

  close() {
    this.lifetime.abort()
    for (const worker of this.workers.values()) worker.close()
    this.workers.clear()
  }

  async inspect(sessionId, workspace) {
    const { cwd, key, path } = await this.bindingPath(sessionId, workspace)
    const binding = await this.readBinding(path)
    const worker = this.workers.get(sessionId)
    const workerAlive = Boolean(worker && !worker.dead && worker.key === key)
    if (!binding) return { bound: false, cwd, workerAlive }
    return {
      bound: true,
      sessionId: binding.id,
      turnCount: binding.turnCount,
      cwd: binding.cwd ?? cwd,
      createdAt: binding.createdAt,
      lastUsedAt: binding.lastUsedAt,
      lastStatus: binding.lastStatus,
      workerAlive,
    }
  }

  async reset(sessionId, workspace) {
    this.release(sessionId)
    const { path } = await this.bindingPath(sessionId, workspace)
    const binding = await this.readBinding(path)
    await rm(path, { force: true })
    return { cleared: Boolean(binding), previousId: binding?.id }
  }

  async *run({
    sessionId,
    workspace,
    model,
    message,
    instructions = '',
    addDirs = [],
    injectProjectGuidance = true,
    runtimeOptions = {},
    approve,
    signal,
  }) {
    signal = AbortSignal.any([this.lifetime.signal, signal])
    signal.throwIfAborted()
    if (!sessionId || !message?.id) throw new Error('缺少 DSH 会话或用户消息标识')
    if (this.active.has(sessionId)) throw new Error('当前 AGY 会话正在执行')
    const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content
    if (!content?.length || content.some(item => item.type !== 'text' || typeof item.text !== 'string')) {
      throw new Error('当前 AGY 入口仅接受文本消息')
    }
    this.active.add(sessionId)
    let worker
    let abort
    const output = new PassThrough({ objectMode: true })
    let settled = false
    let persist
    try {
      const { cwd, key, path } = await this.bindingPath(sessionId, workspace)
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      let binding = await this.readBinding(path)

      persist = async values => {
        const next = { ...binding, ...values }
        const temp = path + '.' + randomUUID()
        await writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 })
        await rename(temp, path)
        binding = next
      }

      if (binding?.lastMessageId === message.id && binding?.lastStatus === 'settled') {
        throw new Error('这条任务已执行完成，已阻止重复投递')
      }

      const systemAppend = [injectProjectGuidance ? PROJECT_GUIDANCE_SYSTEM : '', instructions]
        .filter(Boolean)
        .join('\n\n')
      const spawnOpts = {
        command: runtimeOptions.command ?? '',
        proxyUrl: runtimeOptions.proxyUrl,
        mode: runtimeOptions.mode || 'auto',
        sandbox: runtimeOptions.sandbox !== false,
        includeDefaultCustomizations: runtimeOptions.includeDefaultCustomizations !== false,
        addDirs,
      }
      const fingerprint = digest(JSON.stringify({ systemAppend, spawnOpts }))

      worker = this.workers.get(sessionId)
      if (worker && (worker.key !== key || worker.fingerprint !== fingerprint || worker.dead)) {
        worker.close()
        this.workers.delete(sessionId)
        worker = undefined
      }

      let sessionMode = 'reuse'
      if (!worker) {
        worker = await this.spawn(cwd, spawnOpts)
        worker.key = key
        worker.fingerprint = fingerprint
        this.workers.set(sessionId, worker)
        signal.throwIfAborted()
        const opened = await worker.open(cwd, binding, systemAppend, signal, id =>
          persist({ id, cwd, createdAt: new Date().toISOString(), turnCount: 0 }),
        )
        sessionMode = opened?.mode ?? (binding ? 'resume' : 'new')
      }

      const nextTurn = (binding?.turnCount ?? 0) + 1
      yield { type: 'session', mode: sessionMode, sessionId: worker.id, turnCount: nextTurn, cwd }

      await worker.select(model, signal)
      signal.throwIfAborted()
      await persist({
        lastMessageId: message.id,
        lastStatus: 'running',
        lastUsedAt: new Date().toISOString(),
      })
      signal.throwIfAborted()

      const seenTools = new Set()
      worker.turn = {
        approve: (tool, peerSignal) => approve(tool, AbortSignal.any([signal, peerSignal, worker.connection.signal])),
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
      abort = () => { worker.cancel(); output.destroy(new Error('AGY 任务已取消')) }
      signal.addEventListener('abort', abort, { once: true })

      const prompt = [...content]

      const result = worker.request('session/prompt', { sessionId: worker.id, prompt }, signal, 0)
      let reason
      void result.then(value => { reason = value.stopReason; output.end() }, err => output.destroy(err))
      for await (const chunk of output) yield chunk
      if (reason !== 'end_turn') throw new Error('AGY 任务结束状态：' + reason)
      await persist({
        turnCount: nextTurn,
        lastStatus: 'settled',
        lastUsedAt: new Date().toISOString(),
      })
      settled = true
    } catch (err) {
      if (persist) {
        try {
          await persist({
            lastStatus: signal.aborted ? 'cancelled' : 'failed',
            lastUsedAt: new Date().toISOString(),
          })
        } catch {}
      }
      const tail = typeof worker?.stderrSummary === 'function' ? worker.stderrSummary() : ''
      if (tail && err instanceof Error && !err.message.includes(tail)) {
        throw new Error(`${err.message}\n[AGY stderr]\n${tail}`)
      }
      throw err
    } finally {
      if (abort) signal.removeEventListener('abort', abort)
      if (worker) {
        worker.turn = undefined
        if (!settled) {
          worker.close()
          this.workers.delete(sessionId)
        }
      }
      this.active.delete(sessionId)
      output.destroy()
    }
  }
}
