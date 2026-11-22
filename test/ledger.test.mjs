import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createLedger } from '../lib/ledger.js'
import { dayKey, monthKey } from '../lib/prices.js'

function tempLedger() {
  const dir = mkdtempSync(join(tmpdir(), 'money-meter-'))
  return join(dir, 'local-money-meter.ledger.json')
}

const usage = { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000 }

test('记账与查询：日 / 月 / 会话', () => {
  const file = tempLedger()
  const ledger = createLedger(file)
  const now = Date.now()
  ledger.record({ sessionId: 's1', model: 'deepseek-flash', kind: 'flash', atMs: now, usage, cny: 1.5, saved: 0.1 })
  ledger.record({ sessionId: 's1', model: 'deepseek-v4-pro', kind: 'pro', atMs: now, usage, cny: 2.5, saved: 0.2 })
  ledger.record({ sessionId: 's2', model: 'deepseek-flash', kind: 'flash', atMs: now, usage, cny: 1, saved: 0 })

  assert.ok(Math.abs(ledger.sessionCny('s1') - 4) < 1e-9)
  assert.ok(Math.abs(ledger.sessionCny('s2') - 1) < 1e-9)
  assert.ok(Math.abs(ledger.dayCny() - 5) < 1e-9)
  assert.ok(Math.abs(ledger.monthCny() - 5) < 1e-9)
  assert.ok(Math.abs(ledger.daySaved() - 0.3) < 1e-9)
  assert.equal(ledger.dayCalls(), 3)
  assert.equal(ledger.last().model, 'deepseek-flash')
})

test('账本落盘后可重新读取', () => {
  const file = tempLedger()
  const first = createLedger(file)
  const now = Date.now()
  first.record({ sessionId: 's1', model: 'deepseek-flash', kind: 'flash', atMs: now, usage, cny: 3, saved: 0 })
  first.flush()

  const second = createLedger(file)
  assert.ok(Math.abs(second.dayCny() - 3) < 1e-9)
  assert.ok(Math.abs(second.sessionCny('s1') - 3) < 1e-9)
  assert.ok(readFileSync(file, 'utf8').includes('"s1"'))
})

test('坏账本改名后重建，不抛错', () => {
  const file = tempLedger()
  writeFileSync(file, '{ 这不是 JSON')
  const ledger = createLedger(file)
  ledger.record({ sessionId: 's1', model: 'deepseek-flash', kind: 'flash', atMs: Date.now(), usage, cny: 1, saved: 0 })
  const bad = readdirSync(join(file, '..')).filter((name) => name.includes('.bad-'))
  assert.equal(bad.length, 1)
  assert.ok(Math.abs(ledger.dayCny() - 1) < 1e-9)
})

test('按北京日期分天分月', () => {
  const file = tempLedger()
  const ledger = createLedger(file)
  const lastMonth = Date.UTC(2026, 9, 15, 5, 0, 0) // 北京 2026-10-15 13:00
  ledger.record({ sessionId: 's1', model: 'deepseek-flash', kind: 'flash', atMs: lastMonth, usage, cny: 2, saved: 0 })
  ledger.record({ sessionId: 's1', model: 'deepseek-flash', kind: 'flash', atMs: Date.now(), usage, cny: 1, saved: 0 })
  assert.equal(dayKey(lastMonth), '2026-10-15')
  assert.equal(monthKey(lastMonth), '2026-10')
  assert.ok(Math.abs(ledger.monthCny('2026-10') - 2) < 1e-9)
  assert.ok(Math.abs(ledger.monthCny() - 1) < 1e-9)
})
