import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { JSDOM } from 'jsdom'

const styleSelector = 'style[data-dsh-runtime-group-style]'
const marker = 'data-dsh-runtime-group'
const collapsed = 'data-dsh-runtime-group-collapsed'
const names = ['AGY CLI Runtime', 'Codex CLI Runtime', 'WorkBuddy CLI Runtime',
  'DeepSeek', 'OpenAI', 'Codex CLI Runtime Extra']
const popupMarkup = `
  <div role="group" aria-label="模型">
    <div><input type="text" role="searchbox" aria-controls="model-list"></div>
    <div id="model-list" role="menu">
      ${names.map((name, i) => `
        <section role="group" aria-labelledby="heading-${i}" data-menu-group>
          <span aria-hidden="true" data-menu-group-start></span>
          <div id="heading-${i}" data-menu-group-heading>${name}</div>
          <button role="menuitemradio" aria-checked="${i === 0}">模型 ${i}</button>
        </section>
      `).join('')}
      <section role="group" data-menu-group><button>缺少标题</button></section>
    </div>
  </div>
`

test('原生模型分组默认收起，悬停与点击互斥，搜索展开，卸载后完整清理', async t => {
  const dom = new JSDOM('<input id="unrelated">', { runScripts: 'outside-only' })
  const { window } = dom
  const { document } = window
  t.after(() => window.close())
  const listeners = new Map()
  for (const type of ['add', 'remove']) {
    const method = type + 'EventListener'
    const original = document[method].bind(document)
    document[method] = (event, listener, capture) => {
      if (capture === true) {
        if (type === 'add') listeners.set(event, listener)
        else {
          assert.equal(listener, listeners.get(event))
          listeners.delete(event)
        }
      }
      original(event, listener, capture)
    }
  }
  let disconnected = false
  window.MutationObserver = class extends window.MutationObserver {
    disconnect() {
      disconnected = true
      super.disconnect()
    }
  }
  let module
  window.__ModuleLoader__ = { load: value => { module = value } }
  window.eval(await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'))
  const effects = []
  module.factory(() => ({})).apply({
    locale: { bind: () => () => {}, register: () => () => {} },
    slots: { inject: () => () => {} },
    effect: start => effects.push(start()),
    inject: () => {},
  })

  const wrapper = document.createElement('div')
  wrapper.innerHTML = popupMarkup
  document.body.append(wrapper)
  await setImmediate()
  const sections = [...wrapper.querySelectorAll('section[data-menu-group]')]
  const [agy, codex, workbuddy] = sections
  const input = wrapper.querySelector('input')
  const expectCollapsed = expected => {
    assert.deepEqual(sections.map(section => section.getAttribute(collapsed)), [
      ...expected.map(value => value ? 'true' : null), null, null, null, null,
    ])
    for (const [index, section] of sections.entries()) {
      assert.equal(window.getComputedStyle(section.querySelector('button')).display === 'none', expected[index] === true)
    }
  }
  const interact = (section, type) => section.querySelector('[data-menu-group-heading]')
    .dispatchEvent(new window.MouseEvent(type, { bubbles: type === 'click' }))
  const typeIn = (box, value) => {
    box.value = value
    box.dispatchEvent(new window.Event('input', { bubbles: true }))
  }

  assert.equal(document.querySelectorAll(styleSelector).length, 1)
  assert.deepEqual([...wrapper.querySelectorAll('[' + marker + ']')], [agy, codex, workbuddy])
  expectCollapsed([true, true, true])
  typeIn(document.querySelector('#unrelated'), '无关搜索')
  expectCollapsed([true, true, true])
  interact(agy, 'mouseenter')
  expectCollapsed([false, true, true])
  interact(codex, 'pointerenter')
  expectCollapsed([true, false, true])
  interact(codex, 'click')
  expectCollapsed([true, true, true])
  interact(workbuddy, 'click')
  expectCollapsed([true, true, false])

  typeIn(input, '模型')
  expectCollapsed([false, false, false])
  interact(workbuddy, 'click')
  expectCollapsed([false, false, false])
  typeIn(input, '')
  expectCollapsed([true, true, true])
  typeIn(input, '模型')
  input.defaultValue = '模型'
  await setImmediate()
  input.value = input.defaultValue = ''
  await setImmediate()
  expectCollapsed([true, true, true])

  interact(agy, 'click')
  wrapper.remove()
  await setImmediate()
  assert.ok(sections.every(section => !section.hasAttribute(marker) && !section.hasAttribute(collapsed)))
  document.body.append(wrapper)
  await setImmediate()
  expectCollapsed([true, true, true])

  assert.deepEqual([...listeners.keys()], ['mouseenter', 'pointerenter', 'click', 'input'])
  effects.reverse().forEach(dispose => dispose())
  assert.equal(disconnected, true)
  assert.equal(listeners.size, 0)
  assert.equal(document.querySelector(styleSelector), null)
  interact(codex, 'click')
  typeIn(input, '模型')
  wrapper.insertAdjacentHTML('afterend', popupMarkup)
  await setImmediate()
  assert.equal(document.querySelector('[' + marker + '], [' + collapsed + ']'), null)
})
