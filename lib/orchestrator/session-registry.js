import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { RUNTIME_IDS, RUNTIME_DISPLAY_NAMES } from '../adapters/base.js'

function digest(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

export class SessionRegistry {
  constructor(root) {
    this.root = root
  }

  async locate({ runtimeId, sessionId, workspace, taskKey }) {
    if (!RUNTIME_IDS.includes(runtimeId)) throw new Error('未知 Runtime：' + runtimeId)
    const cwd = await realpath(workspace)
    const key = digest([runtimeId, sessionId, cwd, taskKey ?? null])
    const path = join(this.root, key + '.json')
    // dev.4 的绑定只属于 AGY 主会话，独立任务不继承它。
    const legacyPath = runtimeId === 'agy' && taskKey == null
      ? join(this.root, digest([sessionId, cwd]) + '.json')
      : undefined
    return { runtimeId, cwd, key, path, legacyPath }
  }

  async read(location) {
    const { runtimeId, path, legacyPath } = location
    const raw = await readJson(path) ?? (legacyPath ? await readJson(legacyPath) : undefined)
    if (!raw) return undefined
    if (typeof raw.id !== 'string' || !raw.id) {
      const name = RUNTIME_DISPLAY_NAMES[runtimeId].replace(/ CLI$/, '')
      throw new Error(name + ' 会话记录不完整')
    }
    const lastMessageId = raw.lastMessageId ?? raw.message
    const lastStatus = raw.lastStatus ?? (raw.message ? 'settled' : undefined)
    return {
      ...raw,
      turnCount: Number.isInteger(raw.turnCount) && raw.turnCount >= 0 ? raw.turnCount : 0,
      ...(lastMessageId ? { lastMessageId } : {}),
      ...(lastStatus ? { lastStatus } : {}),
    }
  }

  async #write(path, value) {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const temporary = path + '.' + randomUUID()
    try {
      await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
      await rename(temporary, path)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  async write(location, binding) {
    await this.#write(location.path, binding)
  }

  async inspect(identity) {
    const location = await this.locate(identity)
    return this.describe(location, await this.read(location))
  }

  describe({ cwd }, binding) {
    if (!binding) return { bound: false, cwd }
    return {
      bound: true,
      sessionId: binding.id,
      turnCount: binding.turnCount,
      cwd: binding.cwd ?? cwd,
      createdAt: binding.createdAt,
      lastUsedAt: binding.lastUsedAt,
      lastStatus: binding.lastStatus,
    }
  }

  async inspectAll(scope) {
    const rows = await Promise.all(RUNTIME_IDS.map(async runtimeId =>
      [runtimeId, await this.inspect({ ...scope, runtimeId })]))
    return Object.fromEntries(rows)
  }

  async reset(identity) {
    const location = await this.locate(identity)
    const binding = await this.read(location)
    // 先删旧绑定，避免删除新绑定后旧文件再次被读到。
    if (location.legacyPath) await rm(location.legacyPath, { force: true })
    await rm(location.path, { force: true })
    return { cleared: Boolean(binding), previousId: binding?.id }
  }

  async resetAll(scope) {
    const rows = await Promise.all(RUNTIME_IDS.map(async runtimeId =>
      [runtimeId, await this.reset({ ...scope, runtimeId })]))
    return Object.fromEntries(rows)
  }

  async #runtimeStatePath({ sessionId, workspace }) {
    const cwd = await realpath(workspace)
    return join(this.root, 'runtime-state-' + digest([sessionId, cwd]) + '.json')
  }

  async recordRuntimeState({ sessionId, workspace, runtimeId }) {
    if (runtimeId !== null && !RUNTIME_IDS.includes(runtimeId)) throw new Error('未知 Runtime：' + runtimeId)
    const path = await this.#runtimeStatePath({ sessionId, workspace })
    const state = { runtimeId, updatedAt: new Date().toISOString() }
    await this.#write(path, state)
    return state
  }

  async inspectRuntimeState(scope) {
    return readJson(await this.#runtimeStatePath(scope))
  }
}
