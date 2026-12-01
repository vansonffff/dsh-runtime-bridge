import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { listModels } from './acp.js'
import { Runtime } from './runtime.js'

export const name = 'dsh-runtime-bridge'
export const inject = ['llm', 'agents', 'workingDirectory']

async function catalog(ctx, agent, cwd, names, signal) {
  if (!names?.length) return ''
  const registry = ctx.get('agentPresets')?.serviceFor(agent, 'skills') ?? ctx.get('skills')
  if (!registry) throw new Error('当前会话缺少技能注册服务')
  const snapshot = await registry.snapshot({cwd, scope:agent, signal})
  if (!snapshot.complete) throw new Error('DSH 技能目录尚不完整')
  const items = names.map(name => {
    const skill = snapshot.skills.find(row => row.name === name && row.invocation?.modelInvocable)
    if (!skill?.path || !isAbsolute(skill.path)) throw new Error('技能未启用或缺少可读取路径：' + name)
    return {name, file:skill.path}
  })
  return 'Read a listed SKILL.md only when relevant to the task. Resolve its resources relative to that file.\n' + JSON.stringify(items)
}

export function apply(ctx, config = {}) {
  const root = process.env.DSH_HOME || join(homedir(), '.dsh')
  const runtime = new Runtime(join(root, 'dsh-runtime-bridge', 'sessions'))
  class Adapter extends LlmAdapter {
    providerInfo(provider) { return {id:provider, name:'AGY Runtime'} }
    providerRetryPolicy() { return resolveRetryPolicy({mode:'normal', maxRetries:0}, name) }
    async listModels() { return listModels() }
    async *stream(options) {
      const {sessionId, model, purpose} = options
      const message = options.messages.findLast(item => item.role === 'user')
      if (purpose === 'session-title') {
        const text = typeof message?.content === 'string' ? message.content : message?.content.find(item => item.type === 'text')?.text
        let title = 'AGY 对话'
        try {
          const rows = JSON.parse(text.slice(text.indexOf('\n') + 1))
          const first = rows[0]
          const subject = typeof first === 'string' ? first : first.text
          if (typeof subject === 'string' && subject.trim()) title = subject.trim().split('\n')[0].slice(0, 48)
        } catch {}
        yield* blocks([title])
        return
      }
      if (purpose) throw new Error('AGY 不处理辅助模型请求：' + purpose)
      const signal = options.signal ?? new AbortController().signal
      const agent = ctx.agents.get(sessionId)
      if (!agent) throw new Error('找不到当前 DSH 会话')
      const workspace = await ctx.workingDirectory.ensure(agent, signal)
      const instructions = await catalog(ctx, agent, workspace, config.sharedSkills, signal)
      const approve = async (tool, signal) => {
        const service = ctx.get('approval')
        if (!service) return false
        const detail = (tool.locations ?? []).map(location => location.path).filter(Boolean).slice(0, 6).join('\n')
        signal = AbortSignal.any([signal, AbortSignal.timeout(300000)])
        const result = await service.request({ agent, signal, toolName:'agy_runtime',
          reason:String(tool.title || tool.kind || 'AGY 操作') + '\n' + detail })
        return result === 'allowed-once'
      }
      yield* blocks(runtime.run({sessionId, workspace, model, message, instructions, approve, signal}))
    }
  }
  ctx.llm.registerAdapter(['agy-runtime'], new Adapter())
  ctx.on('agent/disposed', ({agent}) => runtime.release(agent.session.id))
  ctx.effect(() => () => runtime.close())
}

async function* blocks(source) {
  let text = ''
  yield {type:'block-start', index:0, blockType:'text'}
  for await (const part of source) {
    text += part
    yield {type:'text-delta', index:0, text:part}
  }
  yield {type:'block-end', index:0, block:{type:'text', text}}
  yield {type:'finish', reason:{kind:'stop'}}
}
