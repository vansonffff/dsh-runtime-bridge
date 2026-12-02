import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Worker, executable } from './acp.js'

const digest = value => createHash('sha256').update(value).digest('hex')

const projectGuidance = '开始本次任务前，请先查看当前工作目录的 AGENTS.md。如存在，按其中指引读取与本次任务相关的项目记忆或工作记录；也请读取用户在本次任务中点名的资料。如果没有 AGENTS.md，直接按用户任务继续。遵守当前文件访问权限。'

export class Runtime {
  workers = new Map()
  active = new Set()
  lifetime = new AbortController()
  constructor(root, spawn = async cwd => new Worker(await executable(), cwd)) {
    this.root = root
    this.spawn = spawn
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

  async *run({ sessionId, workspace, model, message, instructions = '', approve, signal }) {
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
    const output = new PassThrough({objectMode:true})
    let settled = false
    try {
      const cwd = await realpath(workspace)
      const key = digest(JSON.stringify([sessionId, cwd]))
      const path = join(this.root, key + '.json')
      await mkdir(this.root, {recursive:true, mode:0o700})
      let binding
      try { binding = JSON.parse(await readFile(path, 'utf8')) }
      catch (err) { if (err.code !== 'ENOENT') throw err }
      const persist = async values => {
        const next = { ...binding, ...values }
        const temp = path + '.' + randomUUID()
        await writeFile(temp, JSON.stringify(next), {flag:'wx', mode:0o600})
        await rename(temp, path)
        binding = next
      }
      if (binding && (!binding.id || typeof binding.id !== 'string')) throw new Error('AGY 会话记录不完整')
      if (binding?.message === message.id) throw new Error('这条任务已投递或结果未知，已阻止重复执行')
      const fingerprint = digest(instructions)
      worker = this.workers.get(sessionId)
      if (worker && (worker.key !== key || worker.fingerprint !== fingerprint || worker.dead)) {
        worker.close()
        this.workers.delete(sessionId)
        worker = undefined
      }
      if (!worker) {
        worker = await this.spawn(cwd)
        worker.key = key
        worker.fingerprint = fingerprint
        this.workers.set(sessionId, worker)
        signal.throwIfAborted()
        await worker.open(cwd, binding, instructions, signal, id => persist({id}))
      }
      await worker.select(model, signal)
      signal.throwIfAborted()
      await persist({message:message.id})
      signal.throwIfAborted()
      worker.turn = {
        approve: (tool, peerSignal) => approve(tool, AbortSignal.any([signal, peerSignal, worker.connection.signal])),
        update(update) {
          if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
            output.write(update.content.text)
          }
        },
      }
      abort = () => { worker.cancel(); output.destroy(new Error('AGY 任务已取消')) }
      signal.addEventListener('abort', abort, {once:true})
      const prompt = [{ type: 'text', text: projectGuidance }, ...content]
      const result = worker.request('session/prompt', {sessionId:worker.id, prompt}, signal, 0)
      let reason
      void result.then(value => { reason = value.stopReason; output.end() }, err => output.destroy(err))
      for await (const text of output) yield text
      if (reason !== 'end_turn') throw new Error('AGY 任务结束状态：' + reason)
      settled = true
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
