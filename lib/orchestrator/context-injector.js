import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export const SHARED_SKILLS_MODES = ['auto', 'manual', 'off']
export const DEFAULT_MCP_HUB_URL = 'http://127.0.0.1:3425/mcp/magpie/hub'

export const PROJECT_GUIDANCE_SYSTEM =
  '若是单纯寒暄、测试或无需文件的普通问答，直接回复即可，不必强行读取文件或执行命令。'

const HANDOFF_HEADER = '[跨 Runtime 会话交接背景 — 以下为本会话此前在其他模型/Runtime 中已完成的对话要点，请直接承接上下文回答用户最新问题，不必重复复述]\n'

// 与 event-bridge 的 DELIVERABLE_USER_SOURCES 保持一致：`dsh-workplace-pro` 的主/子编排回执属于真实用户轮次，
// 切 Runtime 时必须进入交接背景；`dsh-mnemon` 等上下文注入消息继续屏蔽。
const USER_MESSAGE_SOURCES = new Set(['user', 'plugin:dsh-workplace-pro'])

function isUserMessage(item) {
  return item?.role === 'user' && (!item.source || USER_MESSAGE_SOURCES.has(item.source.kind))
}

export function buildHandoffContext({ messages, currentMessageId, lastKnownMessageId, maxTurns = 6, maxTotalChars = 4000 }) {
  const empty = { text: '', turns: 0 }
  if (!Array.isArray(messages) || !currentMessageId || maxTurns < 1) return empty
  const current = messages.findIndex(item => item?.id === currentMessageId)
  if (current <= 0) return empty
  const lastKnown = lastKnownMessageId == null ? -1 : messages.findIndex(item => item?.id === lastKnownMessageId)
  if (lastKnown >= current) return empty

  let start = lastKnown + 1
  if (lastKnown >= 0 && isUserMessage(messages[lastKnown])) {
    // 绑定记录的是本 Runtime 最后处理的用户消息，其后的回复已在原生会话内。
    while (start < current && !isUserMessage(messages[start])) start++
  }

  const turns = []
  let pendingUser
  for (let index = start; index < current; index++) {
    const item = messages[index]
    const user = isUserMessage(item)
    if (!user && item?.role !== 'assistant') continue
    const content = Array.isArray(item.content)
      ? item.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
      : user && typeof item.content === 'string' ? item.content : ''
    const value = content.trim().slice(0, user ? 500 : 800).replace(/[\uD800-\uDBFF]$/u, '')
    if (user) {
      if (pendingUser) turns.push(pendingUser)
      pendingUser = value ? '用户：' + value : undefined
    } else if (value) {
      const reply = '助手：' + value
      turns.push(pendingUser ? pendingUser + '\n' + reply : reply)
      pendingUser = undefined
    }
  }
  if (pendingUser) turns.push(pendingUser)

  const selected = []
  let budget = maxTotalChars - HANDOFF_HEADER.length
  for (const turn of turns.slice(-maxTurns).reverse()) {
    if (budget <= 3) break
    selected.push(turn.slice(0, budget).replace(/[\uD800-\uDBFF]$/u, ''))
    budget -= turn.length + 2
  }
  return selected.length ? { text: HANDOFF_HEADER + selected.reverse().join('\n\n'), turns: selected.length } : empty
}

export function parseSharedSkills(raw) {
  if (Array.isArray(raw)) {
    return raw.map(item => String(item ?? '').trim()).filter(Boolean)
  }
  return String(raw ?? '')
    .split(/[\s,，;；]+/u)
    .map(item => item.trim())
    .filter(Boolean)
}

function isOutsideWorkspace(cwd, dir) {
  const rel = relative(cwd, dir)
  return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)
}

function externalSkillDirs(cwd, items) {
  const counts = new Map()
  const dirs = items.map(item => dirname(item.path)).filter(dir => isOutsideWorkspace(cwd, dir))
  for (const dir of dirs) {
    const root = dirname(dir)
    counts.set(root, (counts.get(root) ?? 0) + 1)
  }
  return [...new Set(dirs.map(dir => {
    const root = dirname(dir)
    // 只折叠工作区外的技能根目录，避免上溯到工作区祖先。
    return counts.get(root) >= 2 && isOutsideWorkspace(cwd, root) ? root : dir
  }))]
}

function describeSkill({ name, description, whenToUse, path }) {
  const summary = [description, whenToUse].filter(Boolean).join('；').replace(/\s+/gu, ' ').trim()
  const short = summary.length > 140 ? summary.slice(0, 139).trimEnd() + '…' : summary
  return `- ${name}${short ? ': ' + short : ''} -> ${path}`
}

export async function catalog(ctx, agent, cwd, options, signal) {
  const { sharedSkillsMode = 'auto', sharedSkills } = Array.isArray(options)
    ? { sharedSkillsMode: 'manual', sharedSkills: options }
    : (options ?? { sharedSkillsMode: 'manual' })
  const names = parseSharedSkills(sharedSkills)
  const empty = { instructions: '', addDirs: [] }
  if (sharedSkillsMode === 'off' || (sharedSkillsMode === 'manual' && !names.length)) return empty

  const registry = ctx.get('agentPresets')?.serviceFor?.(agent, 'skills') ?? ctx.get('skills')
  if (typeof registry?.snapshot !== 'function') {
    if (sharedSkillsMode === 'auto') return empty
    throw new Error('当前会话缺少技能注册服务')
  }
  const snapshot = await registry.snapshot({ cwd, scope: agent, signal })
  if (snapshot.complete === false) {
    if (sharedSkillsMode === 'auto') return empty
    throw new Error('DSH 技能目录尚不完整')
  }

  const available = new Map()
  for (const row of snapshot.skills) {
    if (row.invocation?.modelInvocable && row.path && isAbsolute(row.path) && !available.has(row.name)) {
      available.set(row.name, row)
    }
  }
  const selected = new Map()
  for (const name of names) {
    const skill = available.get(name)
    if (skill) selected.set(name, skill)
    else if (sharedSkillsMode === 'manual') throw new Error('技能未启用或缺少可读取路径：' + name)
  }
  if (sharedSkillsMode === 'auto') {
    for (const [name, skill] of available) selected.set(name, skill)
  }
  const items = [...selected.values()]
  if (!items.length) return empty
  return {
    instructions: [
      '仅在任务相关时按下列绝对路径读取对应的 SKILL.md，并相对该文件解析资源路径。',
      ...items.map(describeSkill),
    ].join('\n'),
    addDirs: externalSkillDirs(cwd, items),
  }
}

export async function discoverContextPaths({ cwd, dshHome = process.env.DSH_HOME || resolve(homedir(), '.dsh') }) {
  const paths = [resolve(cwd, 'AGENTS.md'), resolve(dshHome, 'AGENTS.md')]
  const [project, global] = await Promise.all(paths.map(async path => {
    const info = await stat(path).catch(() => undefined)
    return info?.isFile() ? path : undefined
  }))
  return { project, global }
}

export function buildSystemAppend({ injectProjectGuidance = true, instructions = '', contextPaths = {}, mcpHubUrl } = {}) {
  if (!injectProjectGuidance) return instructions
  const { project, global } = contextPaths
  const guidance = [
    PROJECT_GUIDANCE_SYSTEM,
    '当任务涉及项目、工作区规则或历史背景时，按需查阅相关 AGENTS.md 和工作记录。遵守当前文件访问权限。',
    project && '项目级 AGENTS.md：' + project,
    global && 'DSH 全局 AGENTS.md：' + global,
    '需要补充背景时，可按需用 mnemon --readonly recall 查询本机共享记忆，或用 kdocs-cli 查阅金山文档。',
    mcpHubUrl && '当前 Runtime 如已挂载 Magpie MCP，可按任务需要使用其中的工具。',
  ].filter(Boolean).join('\n')
  return [guidance, instructions].filter(Boolean).join('\n\n')
}
