import { RUNTIME_DISPLAY_NAMES } from '../adapters/base.js'

const SECRET_KEY_PATTERN = /(token|secret|password|passwd|api[-_]?key|authorization|credential|cookie)/i
const NOISY_INPUT_KEYS = new Set(['WaitMsBeforeAsync', 'NotificationTimeoutSeconds', 'IsDaemon'])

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

export function selectLatestUserMessage(messages) {
  const list = Array.isArray(messages) ? messages : []
  return (
    list.findLast(item => item?.role === 'user' && item.source?.kind === 'user') ??
    list.findLast(item => item?.role === 'user' && !item.source)
  )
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

  function* closeOpen() {
    if (!openType) return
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
    yield { type: 'block-start', index, blockType }
  }

  for await (const event of source) {
    if (typeof event === 'string') {
      yield* ensureOpen('text')
      buffer += event
      yield { type: 'text-delta', index, text: event }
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
      buffer += event.text
      yield { type: 'text-delta', index, text: event.text }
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
