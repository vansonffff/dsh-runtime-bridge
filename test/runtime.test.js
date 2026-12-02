import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Runtime } from '../lib/runtime.js'

test('会话绑定、恢复、模型切换、项目隔离与重复投递', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-runtime-test-'))
  t.after(() => rm(root, {recursive:true, force:true}))
  const other = join(root,'workspace')
  await mkdir(other)
  const calls = []
  let ids = 0
  const spawn = async cwd => ({
    async open(_, binding, instructions, signal, persist) {
      this.id = binding?.id ?? 'native-' + (++ids)
      if (!binding) await persist(this.id)
      calls.push([binding ? 'resume' : 'new', this.id, cwd])
    },
    async select(model) { this.model = model },
    async request(method, {prompt}) {
      assert.equal(method,'session/prompt')
      assert.match(prompt[0].text, /AGENTS\.md/)
      assert.match(prompt[0].text, /记忆/)
      calls.push(['send',this.id,this.model,prompt[1].text])
      this.turn.update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'OK'}})
      return {stopReason:'end_turn'}
    },
    close() {},
  })
  const create = () => new Runtime(join(root,'store'), spawn)
  let runtime = create()
  const turn = (id, workspace=root, model='model-a') => Array.fromAsync(runtime.run({
    sessionId:'test', workspace, model, message:{role:'user',id,content:id}, signal:new AbortController().signal,
  }))
  assert.deepEqual(await turn('one'),['OK'])
  await assert.rejects(turn('one'), /重复执行/)
  await turn('two',root,'model-b')
  runtime.close()
  runtime = create()
  await turn('three')
  await turn('four', other)
  assert.deepEqual(calls.map(row=>row.slice(0,2)),[
    ['new','native-1'],['send','native-1'],['send','native-1'],['resume','native-1'],['send','native-1'],
    ['new','native-2'],['send','native-2'],
  ])
  assert.deepEqual(calls.filter(row => row[0] === 'send').map(row => row[3]), ['one','two','three','four'])
  assert.equal(calls[2][2],'model-b')
  runtime.close()
})

test('真实 stdio 管道、ACP 权限答复、变更模型、取消及恢复', async t => {
  const {Worker} = await import('../lib/acp.js')
  const {fileURLToPath} = await import('node:url')
  const binary = fileURLToPath(new URL('./fixture-agy', import.meta.url))
  const root = await mkdtemp(join(tmpdir(), 'agy-stdio-test-'))
  const runtime = new Runtime(join(root,'store'), cwd => new Worker(binary,cwd))
  t.after(async () => { runtime.close(); await rm(root,{recursive:true,force:true}) })
  let approved = false
  const run = (id, model, signal = AbortSignal.timeout(5000)) => Array.fromAsync(runtime.run({
    sessionId:'fixture', workspace:root, model:'fixture-'+model,
    message:{id, content:id}, signal, approve:async () => approved,
  }))
  assert.deepEqual(await run('first','low'),['low/cancelled'])
  approved = true
  assert.deepEqual(await run('second','high'),['high/selected'])
  const controller = new AbortController()
  const waiting = run('wait','low',controller.signal)
  await new Promise(resolve=>setTimeout(resolve,80))
  await assert.rejects(run('concurrent','high'), /正在执行/)
  controller.abort()
  await assert.rejects(waiting)
  assert.deepEqual(await run('after-cancel','high'),['high/selected'])
})
