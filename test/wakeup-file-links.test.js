import assert from 'node:assert/strict'
import test from 'node:test'
import { buildHandoffContext } from '../lib/orchestrator/context-injector.js'
import {
  blocks, createFileLinkNormalizer, selectLatestUserMessage,
} from '../lib/orchestrator/event-bridge.js'

const PLUGIN = 'plugin:dsh-workplace-pro'

function collect(chunks) {
  let text = ''
  let blockText
  for (const chunk of chunks) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'block-end') blockText = chunk.block.text
  }
  return { text, blockText }
}

function streamText(parts) {
  return blocks(parts.map(text => ({ type: 'text', text })))
}

// 逐字符、固定步长与伪随机分块（可复现）切分，覆盖所有 chunk 边界位置。
function splits(text) {
  const out = [[...text]]
  for (const size of [2, 3, 4, 5, 7, 11]) {
    const parts = []
    for (let i = 0; i < text.length; i += size) parts.push(text.slice(i, i + size))
    out.push(parts)
  }
  let seed = 20240401
  for (let round = 0; round < 6; round++) {
    const parts = []
    for (let i = 0; i < text.length;) {
      seed = (seed * 1103515245 + 12345) % 2147483648
      const size = 1 + (seed % 6)
      parts.push(text.slice(i, i + size))
      i += size
    }
    out.push(parts)
  }
  return out
}

test('createFileLinkNormalizer 去掉 file:// 前缀并保留锚点、%20 与尖括号形式', () => {
  const cases = [
    ['[草案](file:///Users/vanson/案件/答辩状.md)', '[草案](/Users/vanson/案件/答辩状.md)'],
    ['[草案](file:///Users/vanson/案件/答辩状.md#L10-L20)', '[草案](/Users/vanson/案件/答辩状.md#L10-L20)'],
    ['[草案](file:///Users/vanson/My%20Case/答辩状.md#L10)', '[草案](/Users/vanson/My%20Case/答辩状.md#L10)'],
    ['[草案](<file:///Users/vanson/My%20Case/答辩状.md>)', '[草案](</Users/vanson/My%20Case/答辩状.md>)'],
    ['[草案](file:///C:/Users/vanson/case.md)', '[草案](C:/Users/vanson/case.md)'],
    ['[草案](<file:///C:/Users/vanson/case.md#L3>)', '[草案](<C:/Users/vanson/case.md#L3>)'],
    ['见 [a](file:///x.md) 与 [b](<file:///D:/y.md#L1>)', '见 [a](/x.md) 与 [b](<D:/y.md#L1>)'],
    // 负向对照：其它协议与普通正文不改写
    ['[外链](https://example.com/a.md)', '[外链](https://example.com/a.md)'],
    ['[外链](http://example.com/a.md#L1)', '[外链](http://example.com/a.md#L1)'],
    ['[邮件](mailto:lawyer@example.com)', '[邮件](mailto:lawyer@example.com)'],
    ['[会话](conversation://abc#L1)', '[会话](conversation://abc#L1)'],
    ['正文里的 file:///Users/x.md 不改写', '正文里的 file:///Users/x.md 不改写'],
    [']，[，](，普通括号 []()', ']，[，](，普通括号 []()'],
  ]
  for (const [input, expected] of cases) {
    const normalizer = createFileLinkNormalizer()
    assert.equal(normalizer.push(input) + normalizer.flush(), expected, input)
  }
})

test('createFileLinkNormalizer 在任意 chunk 边界下输出与整段一致', () => {
  const sources = [
    '结论：[答辩状](file:///Users/vanson/My%20Case/答辩状.md#L10-L20)\n',
    '两处引用 [a](<file:///C:/case/a.md>) 与 [b](file:///D:/case/b.md#L7) 请对照。',
    '无链接段落，仅 file:/// 字样与 https://example.com 对照。',
    '[a](file:///x.md)[b](<file:///y.md>)[c](https://z.com)',
    '](file:///C:/',
  ]
  for (const source of sources) {
    const expected = createFileLinkNormalizer().push(source)
    const whole = createFileLinkNormalizer()
    assert.equal(whole.push(source) + whole.flush(), expected)
    for (const parts of splits(source)) {
      const normalizer = createFileLinkNormalizer()
      let assembled = ''
      for (const part of parts) assembled += normalizer.push(part)
      assembled += normalizer.flush()
      assert.equal(assembled, expected, JSON.stringify(parts))
    }
  }
})

test('blocks() 流式归一化 text 块且拼接结果与整段完全一致', async () => {
  const source = '已完成审查：[审查表](file:///Users/vanson/My%20Case/审查表.md#L10-L20) 与 [附件](<file:///C:/case/附件清单.md>) 请复核。'
  const expected = '已完成审查：[审查表](/Users/vanson/My%20Case/审查表.md#L10-L20) 与 [附件](<C:/case/附件清单.md>) 请复核。'
  for (const parts of splits(source)) {
    const { text, blockText } = collect(await Array.fromAsync(streamText(parts)))
    assert.equal(text, expected, JSON.stringify(parts))
    assert.equal(blockText, expected, JSON.stringify(parts))
  }
  // 单字符流式喂入也必须 100% 一致
  const char = collect(await Array.fromAsync(streamText([...source])))
  assert.equal(char.text, expected)
  assert.equal(char.blockText, expected)
})

test('blocks() 归一化不跨越块边界，且不影响推理块与 finish 事件', async () => {
  const chunks = await Array.fromAsync(blocks([
    { type: 'reasoning', text: '思考 file:///x.md' },
    { type: 'text', text: '[a](file:///x.md' },
    { type: 'text', text: ')' },
    { type: 'reasoning', text: '再思考' },
    { type: 'text', text: '[c](https://example.com)' },
  ]))
  const ends = chunks.filter(chunk => chunk.type === 'block-end')
  assert.deepEqual(ends.map(chunk => chunk.block), [
    { type: 'reasoning', text: '思考 file:///x.md' },
    { type: 'text', text: '[a](/x.md)' },
    { type: 'reasoning', text: '再思考' },
    { type: 'text', text: '[c](https://example.com)' },
  ])
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === ''), false)
})

const userMessage = (id, text, kind = 'user') => ({
  id, role: 'user', source: { kind }, content: [{ type: 'text', text }],
})
const assistantMessage = (id, text) => ({ id, role: 'assistant', source: { kind: 'assistant' }, content: [{ type: 'text', text }] })

test('selectLatestUserMessage 屏蔽其它注入源，仅放行真实用户轮次', () => {
  const real = userMessage('u-1', '真实提问')
  const mnemon = { id: 'ctx-1', role: 'user', source: { kind: 'dsh-mnemon', form: 'snapshot' }, content: [{ type: 'text', text: '记忆快照' }] }
  assert.equal(selectLatestUserMessage([real, mnemon]), real)
  assert.equal(selectLatestUserMessage([mnemon]), undefined)
  assert.equal(selectLatestUserMessage([assistantMessage('a-1', '回复')]), undefined)
  assert.equal(selectLatestUserMessage(undefined), undefined)
  const legacy = { id: 'u-2', role: 'user', content: 'legacy' }
  assert.equal(selectLatestUserMessage([legacy]), legacy)
})

test('selectLatestUserMessage 合并紧邻的 plugin:dsh-workplace-pro 注入与追问', () => {
  const messages = [
    userMessage('ask-1', '请核查 1 号债权'),
    assistantMessage('done-1', '已完成核查'),
    userMessage('inject-1', '子会话回执：审查表.md 已产出，待验收。', PLUGIN),
    userMessage('steer-1', '请继续核查 2 号债权。', PLUGIN),
  ]
  const merged = selectLatestUserMessage(messages)
  assert.equal(merged.id, 'steer-1')
  assert.equal(merged.source.kind, PLUGIN)
  assert.equal(merged.content[0].type, 'text')
  assert.equal(merged.content[0].text, '子会话回执：审查表.md 已产出，待验收。\n\n请继续核查 2 号债权。')
  assert.equal(merged.content.length, 1)
  // 连续三轮同源插件消息同样合并
  const triple = selectLatestUserMessage([
    assistantMessage('done-2', '再次完成'),
    userMessage('inject-2', '回执 A', PLUGIN),
    userMessage('inject-3', '回执 B', PLUGIN),
    userMessage('steer-2', '指令 C', PLUGIN),
  ])
  assert.equal(triple.id, 'steer-2')
  assert.equal(triple.content[0].text, '回执 A\n\n回执 B\n\n指令 C')
  // 单条插件消息保持原样（不做无意义重建）
  const single = userMessage('inject-4', '单条回执', PLUGIN)
  assert.equal(selectLatestUserMessage([assistantMessage('done-3', 'x'), single]), single)
})

test('selectLatestUserMessage 只取本轮 plugin 消息，不混入历史轮次', () => {
  const messages = [
    userMessage('inject-old', '上一轮回执', PLUGIN),
    assistantMessage('done-old', '上一轮已处理'),
    userMessage('inject-new', '本轮回执', PLUGIN),
    userMessage('steer-new', '本轮指令', PLUGIN),
  ]
  const merged = selectLatestUserMessage(messages)
  assert.equal(merged.id, 'steer-new')
  assert.equal(merged.content[0].text, '本轮回执\n\n本轮指令')
  assert.doesNotMatch(merged.content[0].text, /上一轮/)

  // 普通用户消息之后的插件消息仍以最新一条为准；被 assistant 打断则只取插件单条
  assert.equal(selectLatestUserMessage([
    userMessage('u-old', '旧提问'),
    assistantMessage('done-x', '回复'),
    userMessage('inject-only', '单独回执', PLUGIN),
  ]).content[0].text, '单独回执')
})

test('selectLatestUserMessage 合并后仍屏蔽 dsh-mnemon 等注入源', () => {
  // 插件组之后的记忆快照既不会被选中也不会混进合并文本
  const trailing = [
    assistantMessage('done-1', '完成'),
    userMessage('inject-1', '回执正文', PLUGIN),
    userMessage('steer-1', '指令正文', PLUGIN),
    { id: 'mem-1', role: 'user', source: { kind: 'dsh-mnemon' }, content: [{ type: 'text', text: '记忆快照' }] },
  ]
  const merged = selectLatestUserMessage(trailing)
  assert.equal(merged.id, 'steer-1')
  assert.equal(merged.content[0].text, '回执正文\n\n指令正文')
  assert.doesNotMatch(merged.content[0].text, /记忆快照/)

  // 记忆快照打断连续插件组时，只保留被打断后的插件消息（严格同源才合并）
  const interrupted = selectLatestUserMessage([
    assistantMessage('done-2', '完成'),
    userMessage('inject-2', '更早的回执', PLUGIN),
    { id: 'mem-2', role: 'user', source: { kind: 'dsh-mnemon' }, content: [{ type: 'text', text: '记忆快照' }] },
    userMessage('steer-2', '指令正文', PLUGIN),
  ])
  assert.equal(interrupted.id, 'steer-2')
  assert.equal(interrupted.content[0].text, '指令正文')
  assert.doesNotMatch(interrupted.content[0].text, /更早的回执|记忆快照/)
})

test('交接背景把 plugin:dsh-workplace-pro 视为真实用户轮次并继续过滤 dsh-mnemon', () => {
  const messages = [
    { id: 'p-1', role: 'user', source: { kind: PLUGIN }, content: [{ type: 'text', text: '子会话回执要点' }] },
    assistantMessage('a-1', '主会话的处置'),
    { id: 'mem-1', role: 'user', source: { kind: 'dsh-mnemon' }, content: [{ type: 'text', text: '记忆快照' }] },
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '当前提问' }] },
  ]
  const context = buildHandoffContext({ messages, currentMessageId: 'u-1' })
  assert.match(context.text, /用户：子会话回执要点\n助手：主会话的处置/)
  assert.doesNotMatch(context.text, /记忆快照/)
})
