import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

function checkManifest(pkg) {
  const hostPackages = Object.keys(pkg.dependencies ?? {}).filter(name =>
    name.startsWith('@deepseek-ai/dsh-') ||
    name === '@deepseek-ai/cordis' ||
    name === '@deepseek-ai/schemastery')
  assert.deepEqual(hostPackages, [], '安装包引入宿主核心')
  // 接受任意 0.3.x 宿主；0.4 及其后不放行（预发布需显式列 commit 门槛，故用区间而非 caret）。
  assert.equal(pkg.dsh.compatibility.dsh, '>=0.3.0-rc.1 <0.4.0')
  assert.equal(pkg.peerDependencies['@deepseek-ai/cordis'], '~4.2.0')
  assert.equal(pkg.peerDependenciesMeta['@deepseek-ai/cordis'].optional, true)
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-llm'], '>=0.3.0-rc.1 <0.4.0')
  assert.equal(pkg.peerDependenciesMeta['@deepseek-ai/dsh-llm'].optional, true)
  assert.equal(pkg.peerDependencies['@deepseek-ai/schemastery'], '~3.20.0')
  assert.equal(pkg.peerDependenciesMeta['@deepseek-ai/schemastery'].optional, true)
}

test('宿主核心依赖边界、坏包对照及前端去按钮声明', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  checkManifest(pkg)
  const bad = { ...pkg, dependencies: { ...pkg.dependencies, '@deepseek-ai/cordis': '4.1.0' } }
  assert.throws(() => checkManifest(bad), /引入宿主核心/)

  const clientCode = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.equal(clientCode.includes('conversation.input.left'), false, '不应再往输入框插入按钮')
  assert.equal(clientCode.includes('plugins.bundle.config'), true, '应注册插件页可视化配置')
})
