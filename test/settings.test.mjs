import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_SETTINGS, readSettings, resolvePriceTable, validateTable, writeSettings } from '../lib/settings.js'

test('没有设置文件时用默认值', () => {
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'money-settings-'))
  const settings = readSettings()
  assert.equal(settings.mode, DEFAULT_SETTINGS.mode)
  assert.equal(settings.lowBalance, 5)
  assert.equal(settings.priceSource, 'builtin')
})

test('设置写入后可读回，坏值回退默认', () => {
  const home = mkdtempSync(join(tmpdir(), 'money-settings-'))
  process.env.DSH_HOME = home
  const saved = writeSettings({ mode: 'compact', lowBalance: 20 })
  assert.equal(saved.mode, 'compact')
  const settings = readSettings()
  assert.equal(settings.mode, 'compact')
  assert.equal(settings.lowBalance, 20)
})

test('自定义价格表校验', () => {
  const good = {
    flash: { off: { hit: 0.02, miss: 1, out: 4 }, peak: { hit: 0.04, miss: 2, out: 8 } },
    pro: { off: { hit: 0.15, miss: 4.5, out: 13.5 }, peak: { hit: 0.3, miss: 9, out: 27 } },
  }
  assert.deepEqual(validateTable(good), good)
  assert.equal(validateTable({ flash: good.flash }), null)
  assert.equal(validateTable({ flash: { off: { hit: -1, miss: 1, out: 4 }, peak: good.flash.peak }, pro: good.pro }), null)
})

test('只有 priceSource=custom 时才读覆盖文件', () => {
  const home = mkdtempSync(join(tmpdir(), 'money-settings-'))
  process.env.DSH_HOME = home
  mkdirSync(join(home, 'dsh-go'), { recursive: true })
  const table = {
    flash: { off: { hit: 0.01, miss: 0.5, out: 2 }, peak: { hit: 0.02, miss: 1, out: 4 } },
    pro: { off: { hit: 0.1, miss: 2, out: 6 }, peak: { hit: 0.2, miss: 4, out: 12 } },
  }
  writeFileSync(join(home, 'dsh-go', 'dsh-go-money-meter.prices.json'), JSON.stringify(table))
  assert.equal(resolvePriceTable({ priceSource: 'builtin' }), null)
  assert.deepEqual(resolvePriceTable({ priceSource: 'custom' }), table)
})
