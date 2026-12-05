import { access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

export const RUNTIME_IDS = Object.freeze(['agy', 'codex', 'workbuddy'])
export const RUNTIME_PROVIDERS = Object.freeze({
  agy: 'agy-runtime',
  codex: 'codex-runtime',
  workbuddy: 'workbuddy-runtime',
})
export const RUNTIME_DISPLAY_NAMES = Object.freeze({
  agy: 'AGY CLI',
  codex: 'Codex CLI',
  workbuddy: 'WorkBuddy CLI',
})

export const CLI_EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export function describeEffort(id) {
  return { id, name: id === 'xhigh' ? 'XHigh' : id[0].toUpperCase() + id.slice(1) }
}

/**
 * 适配器提供 spawn(cwd, options, signal) 和 runTurn(worker, { content, signal, approve })，
 * 可用 normalizeOptions(options) 固定进程选项。runTurn 产生统一事件，异常表示本轮未完成。
 * Worker 提供 open(cwd, binding, systemAppend, signal, persist)，写入新建原生会话 ID，
 * 并提供 id、select(model, signal, reasoningEffort)、close()、可选 dead、cancel() 和 stderrSummary()。
 */

export const DEFAULT_NO_PROXY = 'localhost,127.0.0.1,::1'
const PROXY_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'ALL_PROXY', 'all_proxy']
const NO_PROXY_KEYS = ['NO_PROXY', 'no_proxy']
const BASE_ENV_KEYS = ['HOME', 'PATH', 'LANG', 'TMPDIR', 'USER', ...PROXY_KEYS, ...NO_PROXY_KEYS]

export async function resolveExecutable({
  command,
  binary,
  displayName,
  searchDirs = [],
  missingMessage = `找不到 ${displayName}，请安装 ${binary} 或指定可执行路径。`,
}) {
  const trimmed = typeof command === 'string' ? command.trim() : ''
  if (trimmed) {
    try {
      await access(trimmed, constants.X_OK)
      return trimmed
    } catch {
      throw new Error(`配置的 ${displayName} 路径不可执行：${trimmed}`)
    }
  }
  const directories = [...searchDirs, ...(process.env.PATH || '').split(delimiter)]
  for (const dir of directories.filter(isAbsolute)) {
    const file = join(dir, binary)
    try { await access(file, constants.X_OK); return file } catch {}
  }
  throw new Error(missingMessage)
}

export function buildEnvironment(options = {}) {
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

export function uniqueAddDirs(addDirs) {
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
