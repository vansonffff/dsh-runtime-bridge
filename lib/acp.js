import { spawn, execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, isAbsolute, delimiter } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { promisify } from 'node:util'
import { ClientApp, ndJsonStream } from '@agentclientprotocol/sdk/unstable'

const exec = promisify(execFile)
export async function executable() {
  const directories = [join(homedir(), '.local/bin'), ...(process.env.PATH || '').split(delimiter)]
  for (const dir of directories.filter(isAbsolute)) {
    const file = join(dir, 'agy')
    try { await access(file, constants.X_OK); return file } catch {}
  }
  throw new Error('找不到 AGY CLI，请安装 agy 并登录。')
}

function environment() {
  const keys = ['HOME', 'PATH', 'LANG', 'TMPDIR', 'USER', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']
  return Object.fromEntries(keys.filter(key => process.env[key]).map(key => [key, process.env[key]]))
}

export async function listModels() {
  const { stdout } = await exec(await executable(), ['models'], {
    cwd: tmpdir(), env: environment(), timeout: 10000, maxBuffer: 256 * 1024,
  })
  return stdout.split(/\r?\n/).flatMap(line => {
    const [id, name] = line.split('\t')
    return id && name ? [{ provider: 'agy-runtime', id, name, inputModalities: ['text'] }] : []
  })
}

export class Worker {
  constructor(file, cwd) {
    const child = this.child = spawn(file, ['acp', '--process-per-session', '--sandbox', '--include-default-customizations=false'], {
      cwd, env: environment(), detached: true, stdio: ['pipe', 'pipe', 'ignore'],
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
    if (append && !caps?._meta?.antigravity?.systemPrompt?.append) throw new Error('当前 AGY 无法挂载授权技能')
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
      if (permission.currentValue !== 'default') await this.configure('mode', 'default', signal)
    } else if (mode?.currentModeId && mode.currentModeId !== 'default') {
      if (!mode.availableModes.some(item => item.id === 'default')) throw new Error('AGY 无法切换到逐次审批模式')
      await this.request('session/set_mode', {sessionId:this.id, modeId:'default'}, signal)
    }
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
