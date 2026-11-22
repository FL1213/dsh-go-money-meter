import assert from 'node:assert/strict'
import test from 'node:test'
import {
  PRICES_CNY,
  cacheSavedOf,
  costOf,
  dayKey,
  fmtDuration,
  fmtMoney,
  fmtMoneyShort,
  fmtPrice,
  isPeakAt,
  nextTierChange,
  priceFor,
} from '../lib/prices.js'

/** 北京时间某天某小时/分钟的毫秒时间戳。 */
function bjMs(year, month, day, hour, minute = 0) {
  return Date.UTC(year, month, day, hour - 8, minute)
}

/** 找一个指定星期几（weekday: 0=周日 … 6=周六），返回北京时间的日期字段。 */
function weekdayDate(weekday) {
  let t = Date.UTC(2026, 0, 5) // 2026-01-05 周一
  for (let i = 0; i < 10; i += 1) {
    const date = new Date(t)
    if (date.getUTCDay() === weekday) {
      return { year: date.getUTCFullYear(), month: date.getUTCMonth(), day: date.getUTCDate() }
    }
    t += 86_400_000
  }
  throw new Error('找不到对应的星期几')
}

/** 指定星期几的北京时间某小时。 */
function bjOn(weekday, hour, minute = 0) {
  const date = weekdayDate(weekday)
  return Date.UTC(date.year, date.month, date.day, hour - 8, minute)
}

test('峰谷判定：工作日 9-12 / 14-18 为峰时', () => {
  assert.equal(isPeakAt(bjOn(1, 9)), true)
  assert.equal(isPeakAt(bjOn(1, 11, 59)), true)
  assert.equal(isPeakAt(bjOn(1, 12)), false)
  assert.equal(isPeakAt(bjOn(1, 13)), false)
  assert.equal(isPeakAt(bjOn(1, 14)), true)
  assert.equal(isPeakAt(bjOn(1, 18)), false)
})

test('峰谷判定：周末全天谷价', () => {
  assert.equal(isPeakAt(bjOn(6, 10)), false)
  assert.equal(isPeakAt(bjOn(6, 15)), false)
})

test('峰谷判定：法定节假日全天谷价', () => {
  assert.equal(isPeakAt(bjMs(2026, 9, 1, 10)), false) // 国庆
  assert.equal(isPeakAt(bjMs(2026, 1, 1, 15)), false) // 元旦
})

test('单价：flash 谷时 / 峰时', () => {
  const off = priceFor('deepseek-flash', bjOn(1, 20))
  assert.deepEqual([off.miss, off.hit, off.out], [1, 0.02, 4])
  assert.equal(off.tier, 'off')

  const peak = priceFor('deepseek-flash', bjOn(1, 10))
  assert.deepEqual([peak.miss, peak.hit, peak.out], [2, 0.04, 8])
  assert.equal(peak.tier, 'peak')
})

test('单价：pro 与模型别名', () => {
  const off = priceFor('deepseek-v4-pro', bjOn(2, 20))
  assert.deepEqual([off.miss, off.hit, off.out], [4.5, 0.15, 13.5])
  const alias = priceFor('some/provider/deepseek-v4-flash', bjOn(2, 20))
  assert.equal(alias.kind, 'flash')
})

test('花费：未命中输入、缓存命中、输出分别计价', () => {
  const at = bjOn(1, 20) // 谷价
  const usage = { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 }
  const { cny } = costOf('deepseek-flash', usage, at)
  assert.ok(Math.abs(cny - (1 + 0.02 + 4)) < 1e-9)
})

test('花费：峰时翻倍', () => {
  const usage = { input: 1_000_000, cacheRead: 0, output: 1_000_000 }
  const off = costOf('deepseek-flash', usage, bjOn(1, 20)).cny
  const peak = costOf('deepseek-flash', usage, bjOn(1, 10)).cny
  assert.ok(Math.abs(peak - off * 2) < 1e-9)
})

test('缓存节省：命中价与未命中价的差价', () => {
  const at = bjOn(1, 20)
  const saved = cacheSavedOf('deepseek-flash', { cacheRead: 1_000_000 }, at)
  assert.ok(Math.abs(saved - (1 - 0.02)) < 1e-9)
})

test('下一次峰谷切换', () => {
  const before = nextTierChange(bjOn(1, 8))
  assert.equal(before.toPeak, true)
  assert.equal(new Date(before.atMs).getUTCHours(), 1) // 北京 9:00 = UTC 1:00

  const mid = nextTierChange(bjOn(1, 10))
  assert.equal(mid.toPeak, false)
  assert.equal(new Date(mid.atMs).getUTCHours(), 4) // 北京 12:00 = UTC 4:00

  // 周五晚上 → 下周一早上
  const after = nextTierChange(bjOn(5, 19))
  assert.equal(after.toPeak, true)
  assert.equal(new Date(after.atMs).getUTCDay(), 1) // 周一
  assert.equal(new Date(after.atMs).getUTCHours(), 1)
})

test('格式化', () => {
  assert.equal(fmtPrice(1), '1')
  assert.equal(fmtPrice(0.02), '0.02')
  assert.equal(fmtPrice(4.5), '4.5')
  assert.equal(fmtMoney(0), '¥0.00')
  assert.equal(fmtMoney(0.003), '¥0.003')
  assert.equal(fmtMoney(0.45), '¥0.45')
  assert.equal(fmtMoney(1.234), '¥1.23')
  assert.equal(fmtMoneyShort(9.97), '¥9.97')
  assert.equal(fmtDuration(80 * 60_000), '1h20m')
  assert.equal(fmtDuration(12 * 60_000), '12m')
  assert.equal(dayKey(Date.UTC(2026, 10, 23, 17, 0, 0)), '2026-11-24') // UTC 17:00 = 北京 01:00
  assert.equal(PRICES_CNY.flash.off.out, 4)
})
