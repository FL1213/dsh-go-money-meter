import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { costOf, dayKey } from '../lib/prices.js'
import { historyTotals, resetHistoryCache } from '../lib/history.js'

let HOME = ''

function freshHome() {
  HOME = mkdtempSync(join(tmpdir(), 'money-history-'))
  process.env.DSH_HOME = HOME
  resetHistoryCache()
}

function writeSession(workspace, session, messages) {
  const dir = join(HOME, 'sessions', workspace, `session-${session}`)
  mkdirSync(dir, { recursive: true })
  const lines = messages.map((message, index) => JSON.stringify({
    type: 'assistant/message',
    seq: index + 1,
    time: message.time,
    data: {
      turn: message.turn ?? 1,
      step: message.step ?? index + 1,
      message: { role: 'assistant', id: message.id, source: { kind: 'model', provider: 'deepseek-account', model: message.model ?? 'deepseek-flash' } },
      usage: { inputTokens: message.input ?? 0, outputTokens: message.output ?? 0, cacheReadTokens: message.cacheRead ?? 0, cacheWriteTokens: 0 },
    },
  }))
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8')))
}

test('回算今日花费并按 message id 去重（fork 会话不重复计）', () => {
  freshHome()
  const now = Date.now()
  const usage = { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000 }
  const expected = costOf('deepseek-flash', usage, now).cny
  // 原会话 + 一个复制出来的 fork，两条消息 id 相同
  writeSession('--ws--', 'aaa', [{ id: 'm1', time: now, input: 1_000_000, output: 1_000_000, turn: 1, step: 1 }])
  writeSession('--ws--', 'bbb', [{ id: 'm1', time: now, input: 1_000_000, output: 1_000_000, turn: 1, step: 1 }])
  const totals = historyTotals(null, 'session-aaa', true)
  assert.ok(Math.abs(totals.today - expected) < 1e-9, `${totals.today} != ${expected}`)
  assert.equal(totals.todayCalls, 1)
})

test('本会话与今日分开统计', () => {
  freshHome()
  const now = Date.now()
  writeSession('--ws--', 'aaa', [
    { id: 'a1', time: now, input: 1_000_000, output: 0, step: 1 },
    { id: 'a2', time: now, input: 0, output: 1_000_000, step: 2 },
  ])
  writeSession('--ws--', 'ccc', [{ id: 'c1', time: now, input: 1_000_000, output: 0, step: 1 }])
  const totals = historyTotals(null, 'session-aaa', true)
  assert.equal(totals.todayCalls, 3)
  // 本会话只算 aaa 的两条
  assert.ok(totals.session > 0 && totals.session < totals.today)
})

test('没有会话日志时返回 0', () => {
  freshHome()
  const totals = historyTotals(null, 'session-x', true)
  assert.equal(totals.today, 0)
  assert.equal(totals.month, 0)
  assert.equal(totals.session, 0)
})

test('记录时间为今天的才会进今日', () => {
  freshHome()
  const now = Date.now()
  const old = now - 40 * 86_400_000
  writeSession('--ws--', 'ddd', [
    { id: 'o1', time: old, input: 1_000_000, output: 0 },
    { id: 'n1', time: now, input: 1_000_000, output: 0 },
  ])
  const totals = historyTotals(null, '', true)
  const dayCost = costOf('deepseek-flash', { input: 1_000_000 }, now).cny
  assert.ok(Math.abs(totals.today - dayCost) < 1e-9)
  assert.equal(dayKey(now), dayKey())
})
