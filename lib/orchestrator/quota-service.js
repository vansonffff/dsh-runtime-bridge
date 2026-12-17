import { RUNTIME_IDS, RUNTIME_DISPLAY_NAMES } from '../adapters/base.js'

/** 额度快照的内存有效期（60 秒）。 */
export const QUOTA_TTL_MS = 60_000
/** 上行失败时允许沿用的旧缓存年龄上限（5 分钟）。 */
export const QUOTA_STALE_MS = 5 * 60_000
/** 单次额度查询的硬超时（15 秒）。 */
export const QUOTA_TIMEOUT_MS = 15_000

const STATUSES = new Set(['ok', 'unsupported', 'unavailable', 'disabled', 'error'])
const WORKBUDDY_BASE_NOTE = 'WorkBuddy CLI 暂未开放账号剩余额度查询接口'

/** 把错误文本压成一行并抹掉可能的邮箱 / Bearer / Cookie 片段。 */
export function sanitizeReason(value, limit = 300) {
  const text = value instanceof Error ? value.message : String(value ?? '')
  return text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[已隐去邮箱]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[已隐去]')
    .replace(/((?:authorization|cookie|set-cookie|token|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, '$1[已隐去]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit)
}

function clampPercent(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return null
  return Math.max(0, Math.min(100, Math.round(number)))
}

function cleanWindow(window) {
  if (!window || typeof window !== 'object') return undefined
  const id = typeof window.id === 'string' && window.id ? window.id : undefined
  if (!id) return undefined
  const remainingPercent = clampPercent(window.remainingPercent)
  const usedPercent = window.usedPercent === null || window.usedPercent === undefined ? null : clampPercent(window.usedPercent)
  const resetsAtMs = Number.isFinite(window.resetsAtMs) ? Number(window.resetsAtMs) : null
  const windowDurationMins = Number.isFinite(window.windowDurationMins) ? Number(window.windowDurationMins) : null
  return {
    id,
    label: typeof window.label === 'string' && window.label ? sanitizeReason(window.label, 120) : id,
    remainingPercent,
    usedPercent,
    resetsAtMs,
    ...(windowDurationMins === null ? {} : { windowDurationMins }),
  }
}

function cleanCredits(credits) {
  if (!credits || typeof credits !== 'object') return undefined
  return {
    hasCredits: credits.hasCredits === true,
    unlimited: credits.unlimited === true,
    ...(credits.balance === undefined
      ? {}
      : { balance: credits.balance === null ? null : String(credits.balance).slice(0, 48) }),
  }
}

/** 统一成 `RuntimeQuotaSnapshot`，只保留白名单字段（屏蔽账号、Cookie、原始头等敏感信息）。 */
export function normalizeQuotaSnapshot(runtimeId, raw, now = Date.now()) {
  const status = STATUSES.has(raw?.status) ? raw.status : 'error'
  const windows = Array.isArray(raw?.windows) ? raw.windows.map(cleanWindow).filter(Boolean) : []
  const credits = cleanCredits(raw?.credits)
  const snapshot = {
    runtimeId,
    status,
    fetchedAt: typeof raw?.fetchedAt === 'string' ? raw.fetchedAt : new Date(now).toISOString(),
    stale: raw?.stale === true,
    windows,
    ...(typeof raw?.planLabel === 'string' && raw.planLabel ? { planLabel: sanitizeReason(raw.planLabel, 40) } : {}),
    ...(credits === undefined ? {} : { credits }),
    ...(typeof raw?.note === 'string' && raw.note ? { note: sanitizeReason(raw.note, 400) } : {}),
  }
  return snapshot
}

function disabledSnapshot(runtimeId, now) {
  return {
    runtimeId, status: 'disabled', fetchedAt: new Date(now).toISOString(), stale: false, windows: [],
    note: 'Runtime 未启用',
  }
}

function errorSnapshot(runtimeId, reason, now) {
  return {
    runtimeId, status: 'error', fetchedAt: new Date(now).toISOString(), stale: false, windows: [],
    note: sanitizeReason(reason),
  }
}

export function runtimeQuotaLabel(runtimeId) {
  return RUNTIME_DISPLAY_NAMES[runtimeId] ?? runtimeId
}

/**
 * 三路 CLI 剩余额度的统一服务：60 秒 TTL 内存缓存 + 并发去重 + 5 分钟陈旧缓存兜底。
 */
export class QuotaService {
  #cache = new Map()
  #inflight = new Map()

  constructor({ adapters, optionsFor, liveWorker, now = () => Date.now(), timeoutMs = QUOTA_TIMEOUT_MS } = {}) {
    this.adapters = adapters instanceof Map ? adapters : new Map(Object.entries(adapters ?? {}))
    this.optionsFor = optionsFor ?? (() => ({}))
    this.liveWorker = liveWorker
    this.now = now
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : QUOTA_TIMEOUT_MS
  }

  clear() {
    this.#cache.clear()
    this.#inflight.clear()
  }

  invalidate(runtimeId) {
    this.#cache.delete(runtimeId)
  }

  /**
   * 接住 CodexWorker 的 `account/rateLimits/updated` 通知：使旧缓存失效，下一次查询重新读取。
   * @param worker - 刚创建 / 仍在池中的 CodexWorker（其他 Worker 也不受影响）。
   */
  observeWorker(worker) {
    if (!worker || typeof worker !== 'object') return
    worker.onRateLimits = () => { this.invalidate('codex') }
    if (worker.lastRateLimits !== undefined) this.invalidate('codex')
  }

  /** 查询单个 Runtime 或 `'all'`（按固定顺序返回全部三路）。 */
  async query(runtimeId = 'all', forceRefresh = false, signal) {
    if (runtimeId === undefined || runtimeId === null || runtimeId === '' || runtimeId === 'all') {
      return Promise.all(RUNTIME_IDS.map(id => this.#one(id, forceRefresh === true, signal)))
    }
    if (!RUNTIME_IDS.includes(runtimeId)) throw new Error('未知的 Runtime：' + String(runtimeId))
    return this.#one(runtimeId, forceRefresh === true, signal)
  }

  #one(runtimeId, forceRefresh, signal) {
    const cached = this.#cache.get(runtimeId)
    if (!forceRefresh && cached && this.now() - cached.at < QUOTA_TTL_MS) return Promise.resolve(cached.snapshot)
    const pending = this.#inflight.get(runtimeId)
    if (pending) return pending
    const promise = this.#fetch(runtimeId, signal).finally(() => {
      if (this.#inflight.get(runtimeId) === promise) this.#inflight.delete(runtimeId)
    })
    this.#inflight.set(runtimeId, promise)
    return promise
  }

  async #fetch(runtimeId, signal) {
    const now = this.now()
    let options = {}
    try {
      options = this.optionsFor(runtimeId) ?? {}
    } catch {
      options = {}
    }
    if (options.enabled === false) return this.#store(runtimeId, disabledSnapshot(runtimeId, now), now)
    const adapter = this.adapters.get(runtimeId)
    if (!adapter || typeof adapter.readQuota !== 'function') {
      return this.#store(runtimeId, errorSnapshot(runtimeId, '该 Runtime 未提供额度查询接口', now), now)
    }
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const liveWorker = runtimeId === 'codex' ? this.liveWorker?.('codex') : undefined
      const raw = await adapter.readQuota(options, combined, { liveWorker })
      if (combined.aborted && timeout.aborted) throw new Error(`额度查询超时（${this.timeoutMs}ms）`)
      const snapshot = normalizeQuotaSnapshot(runtimeId, raw, this.now())
      if (snapshot.status === 'ok') snapshot.note = snapshot.note ?? undefined
      return this.#store(runtimeId, snapshot, this.now())
    } catch (error) {
      const previous = this.#cache.get(runtimeId)
      const at = this.now()
      const timedOut = timeout.aborted
      const reason = timedOut
        ? `额度查询超时（${this.timeoutMs}ms）`
        : sanitizeReason(error instanceof Error ? error.message : String(error))
      if (previous && at - previous.at <= QUOTA_STALE_MS && previous.snapshot.status !== 'error') {
        return {
          ...previous.snapshot,
          stale: true,
          note: [previous.snapshot.note, `刷新失败，显示最近一次读数：${reason}`].filter(Boolean).join('；'),
        }
      }
      return this.#store(runtimeId, errorSnapshot(runtimeId, `额度查询失败：${reason}`, at), at)
    }
  }

  #store(runtimeId, snapshot, at) {
    const value = normalizeQuotaSnapshot(runtimeId, snapshot, at)
    this.#cache.set(runtimeId, { snapshot: value, at })
    return value
  }
}

export { WORKBUDDY_BASE_NOTE }
