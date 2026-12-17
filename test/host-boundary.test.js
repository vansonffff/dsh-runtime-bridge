import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import pkg from 'dsh-runtime-bridge/package.json' with { type: 'json' }
import { inject, name } from 'dsh-runtime-bridge'

test('包入口沿用宿主服务，所有宿主依赖保持可选 peer 或开发依赖', () => {
  assert.equal(name, pkg.name)
  assert.deepEqual(inject, ['llm', 'agents', 'workingDirectory', 'typert'])
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    assert.equal(name.startsWith('@deepseek-ai/'), false, `${name} 应由宿主提供`)
  }
  for (const name of Object.keys(pkg.peerDependencies ?? {}).filter(name => name.startsWith('@deepseek-ai/'))) {
    assert.equal(pkg.peerDependenciesMeta[name]?.optional, true)
  }
  assert.ok(pkg.files.includes('lib'), '打包入口应包含 orchestrator 和 adapters')
  assert.equal(pkg.exports['./typert'], './typert.host.js')
  assert.equal(pkg.exports['./remote-client'], './typert.remote-client.js')
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-typert-protocol'], '>=0.3.0-rc.1 <0.4.0')
  assert.ok(pkg.files.includes('typert.host.js') && pkg.files.includes('typert.remote-client.js'))
})

test('阶段 1 保留 Desktop 配置模块的 ModuleLoader 入口', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  let registration
  runInNewContext(source, {
    window: { __ModuleLoader__: { load(module) { registration = module } } },
  })
  assert.equal(registration.id, pkg.name)
  const client = registration.factory(name => {
    assert.equal(name, 'react')
    return {}
  })
  assert.deepEqual(Array.from(client.inject), ['slots', 'locale', 'configForms'])
  assert.equal(typeof client.apply, 'function')
})
