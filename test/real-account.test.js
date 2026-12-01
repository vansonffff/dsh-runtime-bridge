import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {listModels} from '../lib/acp.js'
import {Runtime} from '../lib/runtime.js'

test('真实账号：独立进程恢复原生会话', {skip:process.env.AGY_ACCOUNT_TEST !== '1'}, async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'agy-account-test-'))
  const state = await mkdtemp(join(tmpdir(), 'agy-account-state-'))
  let rt = new Runtime(state)
  t.after(async () => {
    rt.close()
    await Promise.all([temporary,state].map(path => rm(path,{recursive:true,force:true})))
  })
  const models = await listModels()
  const model = models.find(item => item.id.endsWith('-low')) ?? models[0]
  assert.ok(model)
  const marker = randomUUID()
  const sessionId = randomUUID()
  const ask = async content => (await Array.fromAsync(rt.run({
    workspace:temporary, model:model.id, sessionId, message:{id:randomUUID(),content},
    approve:async () => false, signal:AbortSignal.timeout(120000),
  }))).join('')
  assert.match(await ask('Remember '+marker+' for my next question. Reply only OK. Do not use tools.'), /OK/i)
  rt.close()
  rt = new Runtime(state)
  assert.ok((await ask('What exact value did I ask you to remember? Reply without tools.')).includes(marker))
})
