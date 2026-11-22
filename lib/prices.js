/**
 * 官方价目表 + 峰谷判定 + 金额格式化。
 *
 * 价格单位：人民币 / 百万 tokens。数据取自 DeepSeek 官方定价页
 * https://api-docs.deepseek.com/zh-cn/quick_start/pricing （2026-11-23 核对）：
 *
 *   模型             缓存命中(谷/峰)   输入未命中(谷/峰)   输出(谷/峰)
 *   deepseek-flash   0.02 / 0.04       1 / 2              4 / 8
 *   deepseek-v4-pro  0.15 / 0.30       4.5 / 9.0          13.5 / 27.0
 *
 * 谷价 = 峰价的一半。峰时：北京时间工作日 9:00-12:00、14:00-18:00（不含法定
 * 节假日）；其余时段（含周末、节假日全天、周一到周五的其余时间）都是谷时。
 *
 * 这个文件不碰任何 IO，方便直接单测。
 */

/** 元 / 百万 tokens。 */
export const PRICES_CNY = {
  flash: {
    off: { hit: 0.02, miss: 1, out: 4 },
    peak: { hit: 0.04, miss: 2, out: 8 },
  },
  pro: {
    off: { hit: 0.15, miss: 4.5, out: 13.5 },
    peak: { hit: 0.30, miss: 9, out: 27 },
  },
}

/** 价格表里展示用的模型名。 */
export const KIND_MODEL = {
  flash: 'deepseek-flash',
  pro: 'deepseek-v4-pro',
}

/** 当前模型显示名。 */
export function modelLabel(model) {
  const kind = modelKind(model)
  const raw = String(model ?? '').trim()
  return raw === '' ? KIND_MODEL[kind] : raw
}

/**
 * 认模型：DeepSeek 只有 flash / pro 两档价。
 * 带 provider 前缀、旧模型名、大小写都能认；认不出按 flash 算（宁可小估）。
 */
export function modelKind(model) {
  const raw = String(model ?? '').toLowerCase().trim()
  // 只认模型名那一段：`some/provider/deepseek-v4-flash` 里的 provider 不算 pro。
  const segment = raw.includes('/') ? raw.split('/').pop() : raw
  const tail = segment.includes(':') ? segment.split(':').pop() : segment
  if (tail.includes('pro')) return 'pro'
  return 'flash'
}

/** 2026 年中国法定节假日（只用来判断高峰/谷时，官方口径是不含节假日）。 */
const CN_HOLIDAYS = new Set([
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07',
])

const DAY_MS = 24 * 60 * 60 * 1000
const BJ_OFFSET_MS = 8 * 60 * 60 * 1000

/** 北京时间（UTC+8）的日期字段。 */
function bjParts(atMs) {
  const d = new Date(Number(atMs) + BJ_OFFSET_MS)
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(),
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  }
}

/** 北京时间某天某小时对应的毫秒时间戳。 */
function bjTime(year, month, day, hour) {
  return Date.UTC(year, month, day, hour - 8)
}

/** `YYYY-MM-DD` 的北京日期（也用于账本按天分桶，与宿主时区一致）。 */
export function dayKey(atMs = Date.now()) {
  const p = bjParts(atMs)
  return `${p.year}-${String(p.month + 1).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

/** `YYYY-MM` 的北京月份。 */
export function monthKey(atMs = Date.now()) {
  return dayKey(atMs).slice(0, 7)
}

/** 这个时刻是否处于高峰价时段。 */
export function isPeakAt(atMs = Date.now()) {
  const p = bjParts(atMs)
  if (p.weekday === 0 || p.weekday === 6) return false
  if (CN_HOLIDAYS.has(dayKey(atMs))) return false
  return (p.minutes >= 9 * 60 && p.minutes < 12 * 60)
    || (p.minutes >= 14 * 60 && p.minutes < 18 * 60)
}

/** 当前模型在某个时刻的单价（元/百万 tokens）。 */
export function priceFor(model, atMs = Date.now(), table = PRICES_CNY) {
  const kind = modelKind(model)
  const peak = isPeakAt(atMs)
  const source = table && table[kind] ? table[kind] : PRICES_CNY[kind]
  const tier = peak ? source.peak : source.off
  return { kind, tier: peak ? 'peak' : 'off', ...tier }
}

/** 一次调用的花费（元）。usage 里是 token 数，input 为未命中缓存的输入。 */
export function costOf(model, usage, atMs = Date.now(), table = PRICES_CNY) {
  const p = priceFor(model, atMs, table)
  const n = (v) => {
    const x = Number(v)
    return Number.isFinite(x) && x > 0 ? x : 0
  }
  // cacheWrite 单独计价；DeepSeek 不单收写入费，按命中价算（与宿主计时口径一致）。
  const cny = (n(usage?.input) * p.miss
    + n(usage?.cacheRead) * p.hit
    + n(usage?.cacheWrite) * p.hit
    + n(usage?.output) * p.out) / 1_000_000
  return { ...p, cny: Number.isFinite(cny) && cny > 0 ? cny : 0 }
}

/** 缓存命中相比未命中省下的钱（元）。 */
export function cacheSavedOf(model, usage, atMs = Date.now(), table = PRICES_CNY) {
  const p = priceFor(model, atMs, table)
  const read = Number(usage?.cacheRead)
  if (!Number.isFinite(read) || read <= 0) return 0
  return read * (p.miss - p.hit) / 1_000_000
}

/**
 * 下一次峰谷切换的时刻。
 * @returns {{ atMs: number, toPeak: boolean, ms: number } | null}
 */
export function nextTierChange(atMs = Date.now()) {
  const now = Number(atMs)
  const currentPeak = isPeakAt(now)
  const nowParts = bjParts(now)
  for (let offset = 0; offset <= 14; offset += 1) {
    const base = new Date(bjTime(nowParts.year, nowParts.month, nowParts.day, 0) + offset * DAY_MS)
    const p = {
      year: base.getUTCFullYear(),
      month: base.getUTCMonth(),
      day: base.getUTCDate(),
      weekday: base.getUTCDay(),
    }
    if (p.weekday === 0 || p.weekday === 6) continue
    const key = `${p.year}-${String(p.month + 1).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
    if (CN_HOLIDAYS.has(key)) continue
    for (const hour of [9, 12, 14, 18]) {
      const candidate = bjTime(p.year, p.month, p.day, hour)
      if (candidate <= now) continue
      if (isPeakAt(candidate) !== currentPeak) {
        return { atMs: candidate, toPeak: !currentPeak, ms: candidate - now }
      }
    }
  }
  return null
}

/** 「1h20m」「3h」「12m」这种倒计时文案。 */
export function fmtDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 60_000))
  const hours = Math.floor(total / 60)
  const minutes = total % 60
  if (hours > 0) return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`
  return `${minutes}m`
}

/** 金额：不足 0.01 元时多留几位，避免显示成一堆 ¥0.00。 */
export function fmtMoney(cny) {
  const n = Number(cny)
  if (!Number.isFinite(n) || n <= 0) return '¥0.00'
  if (n < 0.01) return `¥${Number(n.toFixed(4))}`
  if (n < 1) return `¥${Number(n.toFixed(3))}`
  return `¥${n.toFixed(2)}`
}

/** 状态条用的紧凑金额：去掉多余的 0。 */
export function fmtMoneyShort(cny) {
  const n = Number(cny)
  if (!Number.isFinite(n) || n <= 0) return '¥0'
  const fixed = n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)
  return `¥${fixed.replace(/\.?0+$/, '')}`
}

/** 单价：0.02 / 1 / 4.5 这种紧凑写法。 */
export function fmtPrice(price) {
  const n = Number(price)
  if (!Number.isFinite(n) || n <= 0) return '0'
  const fixed = n >= 10 ? n.toFixed(0) : n.toFixed(2)
  return fixed.replace(/\.?0+$/, '')
}

/** token 数：12K / 8.5M。 */
export function fmtTokens(n) {
  const v = Number(n)
  if (!Number.isFinite(v) || v <= 0) return '0'
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`
  if (v >= 1_000) return `${Math.round(v / 1_000)}K`
  return String(Math.round(v))
}
