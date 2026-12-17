import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { parseAgyUsage } from '../lib/adapters/agy.js'
import { applyRateLimitsNotification, parseCodexRateLimits } from '../lib/adapters/codex.js'
import { formatWorkbuddyUsageNote, readQuota as readWorkbuddyQuota } from '../lib/adapters/workbuddy.js'
import {
  normalizeQuotaSnapshot, QuotaService, QUOTA_STALE_MS, QUOTA_TTL_MS, sanitizeReason,
} from '../lib/orchestrator/quota-service.js'
import { formatQuotaText } from '../lib/index.js'

const fixture = JSON.parse(await readFile(new URL('./fixtures/agy-usage.json', import.meta.url), 'utf8'))
const clock = { value: 1_760_000_000_000 }

function okSnapshot(runtimeId) {
  return {
    runtimeId,
    status: 'ok',
    windows: [{
      id: 'primary', label: '5 小时窗口', remainingPercent: 78, usedPercent: 22,
      resetsAtMs: clock.value + 3_600_000, windowDurationMins: 300,
    }],
  }
}

test('AGY usage 真实脱敏夹具：解析分组与窗口、百分比与重置时间', () => {
  const parsed = parseAgyUsage(fixture)
  assert.equal(parsed.runtimeId, 'agy')
  assert.equal(parsed.status, 'ok')
  assert.deepEqual(parsed.windows.map(window => window.id), ['gemini-weekly', 'gemini-5h', '3p-weekly', '3p-5h'])
  const [weekly, fiveHour] = parsed.windows
  assert.equal(weekly.remainingPercent, 45)
  assert.equal(weekly.usedPercent, 55)
  assert.equal(weekly.windowDurationMins, 10080)
  assert.equal(weekly.resetsAtMs, Date.parse('2026-12-20T01:57:44Z'))
  assert.match(weekly.label, /Gemini Models/)
  assert.match(fiveHour.label, /Gemini Models .*5 小时窗口/)
  assert.equal(fiveHour.windowDurationMins, 300)
  const text = JSON.stringify(parsed)
  assert.equal(text.includes('conversation_id'), false)
  assert.equal(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text), false)
})

test('Codex RateLimitSnapshot 解析：优先 codex 桶、百分比换算、积分与套餐，不含账号标识', () => {
  const sample = {
    rateLimits: { limitId: 'wrong', primary: { usedPercent: 50 }, secondary: { usedPercent: 50 } },
    rateLimitsByLimitId: {
      codex: {
        limitId: 'codex',
        primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1797534498 },
        secondary: { usedPercent: 99, windowDurationMins: 10080, resetsAt: 1797660731 },
        credits: { hasCredits: false, unlimited: false, balance: '0' },
        planType: 'plus',
      },
    },
    accountId: 'acct-secret',
    email: 'user@example.com',
  }
  const parsed = parseCodexRateLimits(sample)
  assert.equal(parsed.runtimeId, 'codex')
  assert.equal(parsed.status, 'ok')
  assert.equal(parsed.planLabel, 'Plus')
  assert.deepEqual(parsed.windows.map(window => [window.id, window.remainingPercent, window.usedPercent]), [
    ['primary', 100, 0], ['secondary', 1, 99],
  ])
  assert.equal(parsed.windows[0].resetsAtMs, 1797534498 * 1000)
  assert.equal(parsed.windows[0].windowDurationMins, 300)
  assert.equal(parsed.windows[1].windowDurationMins, 10080)
  assert.deepEqual(parsed.credits, { hasCredits: false, unlimited: false, balance: '0' })
  const text = JSON.stringify(parsed)
  assert.equal(text.includes('acct-secret'), false)
  assert.equal(text.includes('user@example.com'), false)
})

test('Codex account/rateLimits/updated 通知写入最新快照并触发回调', () => {
  const seen = []
  const worker = { onRateLimits: value => seen.push(value) }
  const params = { rateLimits: { primary: { usedPercent: 10 }, secondary: { usedPercent: 20 } } }
  applyRateLimitsNotification(worker, params)
  assert.equal(worker.lastRateLimits, params.rateLimits)
  assert.deepEqual(seen, [params.rateLimits])
})

test('WorkBuddy 无可执行路径校验后返回 unsupported；最近消耗 / 限流附注可读', async () => {
  const snapshot = await readWorkbuddyQuota({ command: '/bin/echo' })
  assert.equal(snapshot.status, 'unsupported')
  assert.equal(snapshot.windows.length, 0)
  assert.match(snapshot.note, /暂未开放/)
  const note = formatWorkbuddyUsageNote({
    usage: { input_tokens: 12, output_tokens: 34 },
    totalCostUsd: 0.12,
    quotaExceed: { subject: 'tokens', consumed: 10, limit: 10, cycleStart: 's', cycleEnd: 'e' },
  })
  assert.match(note, /12 输入 \/ 34 输出 tokens/)
  assert.match(note, /\$0\.12/)
  assert.match(note, /subject=tokens/)
  assert.equal(formatWorkbuddyUsageNote(undefined), '')
})

test('60s TTL、强制刷新与并发去重', async () => {
  clock.value = 1_760_000_000_000
  let calls = 0
  let release
  const adapter = {
    readQuota: () => {
      calls += 1
      if (calls === 2) return new Promise(resolve => { release = () => resolve(okSnapshot('agy')) })
      return Promise.resolve(okSnapshot('agy'))
    },
  }
  const service = new QuotaService({ adapters: { agy: adapter }, optionsFor: () => ({ enabled: true }), now: () => clock.value, timeoutMs: 100 })
  const first = await service.query('agy')
  assert.equal(first.status, 'ok')
  await service.query('agy')
  assert.equal(calls, 1, 'TTL 内复用缓存')
  clock.value += QUOTA_TTL_MS + 1
  const pendingA = service.query('agy')
  const pendingB = service.query('agy')
  assert.equal(calls, 2, '并发的相同查询只拉起一次')
  release()
  assert.deepEqual(await pendingA, await pendingB)
  await service.query('agy', true)
  assert.equal(calls, 3, 'forceRefresh 跳过缓存')
})

test('15s 级超时：查询在 timeoutMs 后返回 error 快照', async () => {
  const adapter = {
    readQuota: (_options, signal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
  }
  const service = new QuotaService({ adapters: { agy: adapter }, optionsFor: () => ({ enabled: true }), timeoutMs: 15 })
  const started = Date.now()
  const snapshot = await service.query('agy')
  assert.equal(snapshot.status, 'error')
  assert.match(snapshot.note, /超时/)
  assert.ok(Date.now() - started < 2000)
})

test('上行失败时 5 分钟内返回 stale 旧缓存，超过 5 分钟才报 error', async () => {
  clock.value = 1_760_000_000_000
  let fail = false
  const adapter = {
    readQuota: async () => {
      if (fail) throw new Error('upstream down')
      return okSnapshot('codex')
    },
  }
  const service = new QuotaService({ adapters: { codex: adapter }, optionsFor: () => ({ enabled: true }), now: () => clock.value, timeoutMs: 100 })
  const first = await service.query('codex')
  assert.equal(first.stale, false)
  fail = true
  clock.value += QUOTA_TTL_MS + 1
  const stale = await service.query('codex')
  assert.equal(stale.stale, true)
  assert.equal(stale.windows[0].remainingPercent, 78)
  assert.match(stale.note, /刷新失败/)
  clock.value += QUOTA_STALE_MS + 1
  const error = await service.query('codex')
  assert.equal(error.status, 'error')
  assert.equal(error.stale, false)
  assert.match(error.note, /upstream down/)
})

test('停用态零子进程：enabled=false 直接返回 disabled 且不调用适配器', async () => {
  let calls = 0
  const service = new QuotaService({
    adapters: { agy: { readQuota: async () => { calls += 1; return okSnapshot('agy') } } },
    optionsFor: () => ({ enabled: false }),
  })
  const snapshot = await service.query('agy')
  assert.equal(snapshot.status, 'disabled')
  assert.equal(calls, 0)
})

test('Codex 通知使缓存失效：observeWorker 收到 account/rateLimits/updated 后下次查询重读', async () => {
  clock.value = 1_760_000_000_000
  let calls = 0
  const service = new QuotaService({
    adapters: { codex: { readQuota: async () => { calls += 1; return okSnapshot('codex') } } },
    optionsFor: () => ({ enabled: true }),
    now: () => clock.value,
    timeoutMs: 100,
  })
  await service.query('codex')
  await service.query('codex')
  assert.equal(calls, 1)
  let handler
  service.observeWorker({ set onRateLimits(value) { handler = value } })
  handler({ primary: { usedPercent: 5 } })
  await service.query('codex')
  assert.equal(calls, 2)
})

test('返回体脱敏：邮箱 / cookie / bearer / 账号标识都不进入快照', () => {
  const clean = normalizeQuotaSnapshot('codex', {
    status: 'ok',
    email: 'leak@example.com',
    accountId: 'acct-1',
    note: '联系人 a@b.com，cookie=zzz，Bearer abc123',
    windows: [{
      id: 'primary', label: '5 小时窗口', remainingPercent: 20, usedPercent: 80, resetsAtMs: 5,
      email: 'window@example.com', accountId: 'acct-window',
    }],
    credits: { hasCredits: true, unlimited: false, balance: '4', token: 'secret-token' },
  }, 123)
  const text = JSON.stringify(clean)
  assert.equal(text.includes('leak@example.com'), false)
  assert.equal(text.includes('accountId'), false)
  assert.equal(text.includes('acct-'), false)
  assert.equal(text.includes('zzz'), false)
  assert.equal(text.includes('abc123'), false)
  assert.equal(text.includes('secret-token'), false)
  assert.match(clean.note, /\[已隐去邮箱\]/)
  assert.equal(clean.credits.balance, '4')
  assert.equal(sanitizeReason('Authorization: Bearer xyz').includes('xyz'), false)
})

test('/runtime-quota 文本包含百分比、重置倒计时与 WorkBuddy 说明', () => {
  clock.value = 1_760_000_000_000
  const text = formatQuotaText([
    {
      runtimeId: 'agy', status: 'ok',
      windows: [{ id: 'gemini-5h', label: 'Gemini Models · 5 小时窗口', remainingPercent: 78, usedPercent: 22, resetsAtMs: clock.value + 3_600_000, windowDurationMins: 300 }],
    },
    { runtimeId: 'workbuddy', status: 'unsupported', windows: [], note: 'WorkBuddy CLI 暂未开放账号剩余额度查询接口' },
  ], clock.value)
  assert.match(text, /AGY CLI 额度/)
  assert.match(text, /剩余 78%/)
  assert.match(text, /1 小时 0 分后重置/)
  assert.match(text, /WorkBuddy CLI 额度/)
  assert.match(text, /暂未开放账号剩余额度查询接口/)
})
