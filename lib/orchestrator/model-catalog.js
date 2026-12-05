import { addAbortListener } from 'node:events'

export class ModelCatalog {
  cache = new Map()
  inflight = new Map()

  constructor(fetcher, ttlMs = 5 * 60 * 1000) {
    this.fetcher = fetcher
    this.ttlMs = ttlMs
  }

  cacheKey(options = {}) {
    return JSON.stringify(Object.fromEntries(Object.keys(options).sort().map(key => [key, options[key]])))
  }

  async list(options = {}, signal) {
    signal?.throwIfAborted()
    const key = this.cacheKey(options)
    const cached = this.cache.get(key)
    if (cached?.models.length && Date.now() - cached.fetchedAt < this.ttlMs) return cached.models

    let pending = this.inflight.get(key)
    if (!pending) {
      pending = Promise.resolve()
        .then(() => this.fetcher(options))
        .then(models => {
          if (this.inflight.get(key) === pending) {
            this.cache.delete(key)
            this.cache.set(key, { models, fetchedAt: Date.now() })
          }
          return models
        })
        .catch(error => {
          if (cached?.models.length && this.inflight.get(key) === pending) return cached.models
          throw error
        })
        .finally(() => {
          if (this.inflight.get(key) === pending) this.inflight.delete(key)
        })
      this.inflight.set(key, pending)
    }
    if (!signal) return pending
    // 取消单次委派的等待，保留供模型选择器与其他调用共享的发现请求。
    let listener
    try {
      const cancelled = new Promise((_, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason))
      })
      return await Promise.race([pending, cancelled])
    } finally {
      listener?.[Symbol.dispose]()
    }
  }

  find(modelId, options) {
    if (options !== undefined) {
      return this.cache.get(this.cacheKey(options))?.models.find(item => item.id === modelId)
    }
    for (const { models } of Array.from(this.cache.values()).reverse()) {
      const item = models.find(model => model.id === modelId)
      if (item) return item
    }
  }

  findName(modelId) {
    return this.find(modelId)?.name
  }

  peek(options) {
    if (options !== undefined) {
      return this.cache.get(this.cacheKey(options))?.models ?? []
    }
    const entries = Array.from(this.cache.values())
    return entries.length ? entries[entries.length - 1].models : []
  }

  invalidate() {
    this.cache.clear()
    this.inflight.clear()
  }
}

