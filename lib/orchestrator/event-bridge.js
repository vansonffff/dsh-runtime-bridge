import { RUNTIME_DISPLAY_NAMES } from '../adapters/base.js'

const SECRET_KEY_PATTERN = /(token|secret|password|passwd|api[-_]?key|authorization|credential|cookie)/i
const NOISY_INPUT_KEYS = new Set(['WaitMsBeforeAsync', 'NotificationTimeoutSeconds', 'IsDaemon'])

const FILE_LINK_RE = /\]\((<?)file:\/\/\/([A-Za-z]:\/|)/g
const WAKEUP_SOURCE_KIND = 'plugin:dsh-workplace-pro'
export const DELIVERABLE_USER_SOURCES = new Set(['user', WAKEUP_SOURCE_KIND])

// `](<file:///C:/` 的所有真前缀：跨 chunk 时这些尾部必须先留在缓冲里等待后续内容。
const FILE_LINK_PENDING_PREFIXES = (() => {
  const set = new Set()
  for (const head of ['](<file:///', '](file:///']) {
    for (let size = 1; size <= head.length; size++) set.add(head.slice(0, size))
  }
  for (const drive of 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    for (const head of ['](<file:///', '](file:///']) {
      set.add(head + drive)
      set.add(head + drive + ':')
    }
  }
  return set
})()
const FILE_LINK_MAX_PENDING = 13

function normalizeFileLinks(text) {
  return text.replace(FILE_LINK_RE, (_, angle, drive) => `](${angle}${drive || '/'}`)
}

function pendingLength(text) {
  const max = Math.min(text.length, FILE_LINK_MAX_PENDING)
  for (let size = max; size > 0; size--) {
    if (FILE_LINK_PENDING_PREFIXES.has(text.slice(-size))) return size
  }
  return 0
}

/**
 * AGY 强制输出 `[name](file:///abs/path#L10-L20)` 与 `[name](<file:///abs/path>)`，
 * 而 DSH 原生 `parseFileLink` 拒绝任何带协议前缀的路径，因此这里做纯输出格式归一化：
 * 去掉 `file://`，保留 `%20`、行号锚点与尖括号形式，且不改写其它协议与普通正文。
 * 流式安全：命中前缀的尾部留到下一次 push，避免链接被 chunk 边界切断。
 */
export function createFileLinkNormalizer() {
  let pending = ''
  return {
    push(chunk) {
      // 先按原始文本切分待定尾部，再归一化可安全输出的部分，
      // 否则 `](<file:///` 这类尚不知是否带盘符的片段会被提前改写成 `](</`。
      const text = pending + (typeof chunk === 'string' ? chunk : '')
      const keep = pendingLength(text)
      pending = keep ? text.slice(-keep) : ''
      return normalizeFileLinks(keep ? text.slice(0, -keep) : text)
    },
    flush() {
      const rest = normalizeFileLinks(pending)
      pending = ''
      return rest
    },
  }
}

function isDeliverableUserMessage(item) {
  return item?.role === 'user' && (!item.source || DELIVERABLE_USER_SOURCES.has(item.source.kind))
}

function messageText(item) {
  if (typeof item?.content === 'string') return item.content
  if (!Array.isArray(item?.content)) return ''
  return item.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
}

function redactValue(value, stripNoise = false) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(item => redactValue(item, false))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (stripNoise && NOISY_INPUT_KEYS.has(k)) continue
      out[k] = SECRET_KEY_PATTERN.test(k) ? '[REDACTED]' : redactValue(v, false)
    }
    return out
  }
  return value
}

/**
 * 取本轮要投递给 CLI 的用户消息。
 * `dsh-workplace-pro` 的 `inject` + `steer` 会连续写入两条同源插件消息，
 * 这里把紧邻的一组同源消息按时间顺序合并，让回执背景与行动指令作为同一份 prompt 送达；
 * 其余 `source.kind`（如 `dsh-mnemon`）继续严格屏蔽。
 */
export function selectLatestUserMessage(messages) {
  const list = Array.isArray(messages) ? messages : []
  const lastIndex = list.findLastIndex(item => isDeliverableUserMessage(item))
  if (lastIndex === -1) return undefined
  const last = list[lastIndex]
  if (last.source?.kind !== WAKEUP_SOURCE_KIND) return last

  let start = lastIndex
  while (start > 0) {
    const previous = list[start - 1]
    if (previous?.role !== 'user' || previous.source?.kind !== WAKEUP_SOURCE_KIND) break
    start -= 1
  }
  if (start === lastIndex) return last

  const group = list.slice(start, lastIndex + 1)
  const text = group.map(messageText).map(part => part.trim()).filter(Boolean).join('\n\n')
  const content = group.some(item => Array.isArray(item.content)) ? [{ type: 'text', text }] : text
  return { ...last, content }
}

export function formatApprovalDetail(tool) {
  const title = String(tool?.title || tool?.kind || 'AGY 操作').trim()
  const locations = (tool?.locations ?? []).map(location => location?.path).filter(Boolean).slice(0, 6)
  const parts = [title]
  const raw = tool?.rawInput
  if (raw !== undefined && raw !== null) {
    try {
      if (typeof raw === 'object' && !Array.isArray(raw) && (raw.CommandLine !== undefined || raw.command !== undefined)) {
        const cleaned = redactValue(raw, true)
        const cmd = String(cleaned.CommandLine ?? cleaned.command ?? '').trim()
        const summary = typeof cleaned.toolSummary === 'string' ? cleaned.toolSummary.trim() : ''
        if (summary && summary !== title) parts.push(summary)
        if (cmd && cmd !== title) parts.push(cmd)
        const rest = { ...cleaned }
        delete rest.CommandLine
        delete rest.command
        delete rest.toolSummary
        const restJson = JSON.stringify(rest)
        if (restJson && restJson !== '{}') parts.push(restJson)
      } else {
        const serialized = typeof raw === 'string' ? raw : JSON.stringify(redactValue(raw, true))
        if (serialized && serialized !== '{}' && serialized !== title) parts.push(serialized)
      }
    } catch {}
  }
  for (const loc of locations) {
    if (!parts.includes(loc)) parts.push(loc)
  }
  const joined = parts.filter(Boolean).join(' | ')
  return joined.length > 360 ? joined.slice(0, 360) + '…' : joined
}

export function formatSessionHeader(event) {
  const name = RUNTIME_DISPLAY_NAMES[event.runtimeId ?? 'agy']
  const shortId = String(event.sessionId || '').slice(0, 8) || 'unknown'
  const turn = event.turnCount || 1
  const mode = event.mode === 'new' ? '新建会话 session/new'
    : event.mode === 'resume' ? '恢复老会话 session/resume' : '延续会话'
  const handoff = event.handoffTurns > 0 ? ` · 承接前序 ${event.handoffTurns} 轮` : ''
  return `[${name} · ${mode} · #${shortId} · 第 ${turn} 轮${handoff}]\n`
}

export async function* blocks(source) {
  let index = -1
  let openType = null
  let buffer = ''
  let normalizer = null

  function* closeOpen() {
    if (!openType) return
    if (normalizer) {
      const rest = normalizer.flush()
      normalizer = null
      if (rest) {
        buffer += rest
        yield { type: 'text-delta', index, text: rest }
      }
    }
    yield { type: 'block-end', index, block: { type: openType, text: buffer } }
    openType = null
    buffer = ''
  }

  function* ensureOpen(blockType) {
    if (openType === blockType) return
    yield* closeOpen()
    index += 1
    openType = blockType
    buffer = ''
    normalizer = blockType === 'text' ? createFileLinkNormalizer() : null
    yield { type: 'block-start', index, blockType }
  }

  for await (const event of source) {
    if (typeof event === 'string') {
      yield* ensureOpen('text')
      const text = normalizer.push(event)
      buffer += text
      if (text) yield { type: 'text-delta', index, text }
      continue
    }
    if (!event) continue
    if (event.type === 'session') {
      const header = formatSessionHeader(event)
      yield* ensureOpen('reasoning')
      buffer += header
      yield { type: 'reasoning-delta', index, text: header }
    } else if (event.type === 'reasoning' && event.text) {
      yield* ensureOpen('reasoning')
      buffer += event.text
      yield { type: 'reasoning-delta', index, text: event.text }
    } else if (event.type === 'text' && event.text) {
      yield* ensureOpen('text')
      const text = normalizer.push(event.text)
      buffer += text
      if (text) yield { type: 'text-delta', index, text }
    }
  }

  if (index === -1) {
    yield* ensureOpen('text')
  }
  yield* closeOpen()
  yield { type: 'finish', reason: { kind: 'stop' } }
}

export function deriveSessionTitle(message, runtimeId = 'agy') {
  const text = typeof message?.content === 'string'
    ? message.content
    : message?.content?.find(item => item.type === 'text')?.text
  let title = RUNTIME_DISPLAY_NAMES[runtimeId].replace(/ CLI$/, '') + ' 对话'
  try {
    const rows = JSON.parse(text.slice(text.indexOf('\n') + 1))
    const first = rows[0]
    const subject = typeof first === 'string' ? first : first?.text
    if (typeof subject === 'string' && subject.trim()) title = subject.trim().split('\n')[0].slice(0, 48)
  } catch {}
  return title
}
