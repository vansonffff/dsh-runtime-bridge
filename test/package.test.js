import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

function checkManifest(pkg) {
  const hostPackages = Object.keys(pkg.dependencies ?? {}).filter(name =>
    name.startsWith('@deepseek-ai/dsh-') || name === '@deepseek-ai/cordis')
  assert.deepEqual(hostPackages, [], '安装包引入宿主核心')
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-llm'], '0.2.2-rc.5')
  assert.equal(pkg.peerDependenciesMeta['@deepseek-ai/dsh-llm'].optional, true)
}

test('宿主核心依赖边界及坏包对照', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url),'utf8'))
  checkManifest(pkg)
  const bad = {...pkg, dependencies:{...pkg.dependencies,'@deepseek-ai/cordis':'4.1.0'}}
  assert.throws(() => checkManifest(bad), /引入宿主核心/)
})
