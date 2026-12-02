import { spawn, execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, isAbsolute, delimiter } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { promisify } from 'node:util'
import { ClientApp, ndJsonStream } from '@agentclientprotocol/sdk/unstable'

const exec = promisify(execFile)

export const DEFAULT_PROXY_URL = 'http://127.0.0.1:7897'
export const DEFAULT_NO_PROXY = 'localhost,127.0.0.1,::1'
export const DEFAULT_MODE = 'auto'
export const VALID_MODES = ['auto', 'accept-edits', 'default']

const PROXY_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'ALL_PROXY', 'all_proxy']
const NO_PROXY_KEYS = ['NO_PROXY', 'no_proxy']
const BASE_ENV_KEYS = ['HOME', 'PATH', 'LANG', 'TMPDIR', 'USER', ...PROXY_KEYS, ...NO_PROXY_KEYS]

export async function executable(customCommand) {
  const trimmed = typeof customCommand === 'string' ? customCommand.trim() : ''
  if (trimmed) {
    try {
      await access(trimmed, constants.X_OK)
      return trimmed
    } catch {
      throw new Error(`配置的 AGY CLI 路径不可执行：${trimmed}`)
    }
  }
  const directories = [join(homedir(), '.local/bin'), ...(process.env.PATH || '').split(delimiter)]
  for (const dir of directories.filter(isAbsolute)) {
    const file = join(dir, 'agy')
    try { await access(file, constants.X_OK); return file } catch {}
  }
  throw new Error('找不到 AGY CLI，请安装 agy 并登录，或在插件设置中指定可执行路径。')
}

export function environment(options = {}) {
  const env = Object.fromEntries(BASE_ENV_KEYS.filter(key => process.env[key]).map(key => [key, process.env[key]]))
  if (options.proxyUrl === undefined) return env

  const proxy = typeof options.proxyUrl === 'string' ? options.proxyUrl.trim() : ''
  if (!proxy) {
    for (const key of PROXY_KEYS) delete env[key]
    return env
  }

  env.HTTP_PROXY = proxy
  env.HTTPS_PROXY = proxy
  env.http_proxy = proxy
  env.https_proxy = proxy
  const noProxy = env.NO_PROXY || env.no_proxy || DEFAULT_NO_PROXY
  env.NO_PROXY = noProxy
  env.no_proxy = noProxy
  return env
}

export async function listModels(options = {}) {
  const command = options.command
  const proxyUrl = options.proxyUrl
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 20000
  const file = await executable(command)
  try {
    const { stdout } = await exec(file, ['models'], {
      cwd: tmpdir(), env: environment({ proxyUrl }), timeout: timeoutMs, maxBuffer: 256 * 1024,
    })
    return stdout.split(/\r?\n/).flatMap(line => {
      const [id, name] = line.split('\t')
      return id && name ? [{ provider: 'agy-runtime', id, name, inputModalities: ['text'] }] : []
    })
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

export class ModelCatalog {
  cache = new Map()
  inflight = new Map()
  names = new Map()

  constructor(fetcher = listModels, ttlMs = 5 * 60 * 1000) {
    this.fetcher = fetcher
    this.ttlMs = ttlMs
  }

  cacheKey(options = {}) {
    return JSON.stringify([options.command ?? '', options.proxyUrl ?? ''])
  }

  async list(options = {}) {
    const key = this.cacheKey(options)
    const now = Date.now()
    const cached = this.cache.get(key)
    if (cached && cached.models.length > 0 && now - cached.fetchedAt < this.ttlMs) {
      return cached.models
    }

    let pending = this.inflight.get(key)
    if (!pending) {
      pending = Promise.resolve()
        .then(() => this.fetcher(options))
        .then(models => {
          this.cache.set(key, { models, fetchedAt: Date.now() })
          for (const item of models) this.names.set(item.id, item.name)
          return models
        })
        .catch(err => {
          if (cached && cached.models.length > 0) return cached.models
          throw err
        })
        .finally(() => {
          this.inflight.delete(key)
        })
      this.inflight.set(key, pending)
    }
    return pending
  }

  findName(modelId) {
    return this.names.get(modelId)
  }

  invalidate() {
    this.cache.clear()
    this.inflight.clear()
  }
}

function uniqueAddDirs(addDirs) {
  const seen = new Set()
  const out = []
  for (const dir of addDirs ?? []) {
    if (typeof dir === 'string' && isAbsolute(dir) && !seen.has(dir)) {
      seen.add(dir)
      out.push(dir)
    }
  }
  return out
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
      cwd, env: environment({ proxyUrl: options.proxyUrl }), detached: true, stdio: ['pipe', 'pipe', 'pipe'],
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
