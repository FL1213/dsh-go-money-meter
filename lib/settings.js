/**
 * 用户设置 + 自定义价格表。
 *
 * 设置文件：$DSH_HOME/dsh-go/dsh-go-money-meter.settings.json
 * 价格覆盖：$DSH_HOME/dsh-go/dsh-go-money-meter.prices.json
 *
 * 两个文件都可缺省；坏了就回退默认值，不要在插件加载阶段抛错。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { dataPath } from './state.js'

export const DEFAULT_SETTINGS = {
  mode: 'standard', // standard | compact | balance
  lowBalance: 5, // 低于这个金额（元）状态条转警示色
  priceSource: 'builtin', // builtin | custom
}

const MODES = new Set(['standard', 'compact', 'balance'])

function readJson(name) {
  try {
    const parsed = JSON.parse(readFileSync(dataPath(name), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 读设置，字段级容错。 */
export function readSettings() {
  const raw = readJson('dsh-go-money-meter.settings.json') ?? {}
  const mode = MODES.has(raw.mode) ? raw.mode : DEFAULT_SETTINGS.mode
  const low = Number(raw.lowBalance)
  const lowBalance = Number.isFinite(low) && low >= 0 ? low : DEFAULT_SETTINGS.lowBalance
  const priceSource = raw.priceSource === 'custom' ? 'custom' : 'builtin'
  return { ...DEFAULT_SETTINGS, ...raw, mode, lowBalance, priceSource }
}

/** 写设置（面板点选时调用），字段少、直接落盘。 */
export function writeSettings(patch) {
  const next = { ...readSettings(), ...patch }
  try {
    const target = dataPath('dsh-go-money-meter.settings.json')
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const tmp = `${target}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
    renameSync(tmp, target)
  } catch { /* 写不进去只影响下次启动 */ }
  return next
}

/** 价格覆盖文件必须形如 { flash: { off: {hit,miss,out}, peak: {...} }, pro: {...} }。 */
function validateTable(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = {}
  for (const kind of ['flash', 'pro']) {
    const entry = raw[kind]
    if (!entry || typeof entry !== 'object') return null
    const levels = {}
    for (const tier of ['off', 'peak']) {
      const level = entry[tier]
      if (!level || typeof level !== 'object') return null
      const numbers = {}
      for (const key of ['hit', 'miss', 'out']) {
        const n = Number(level[key])
        if (!Number.isFinite(n) || n < 0) return null
        numbers[key] = n
      }
      levels[tier] = numbers
    }
    out[kind] = levels
  }
  return out
}

/** 生效的价格表：设置了 custom 且文件合法才用覆盖，否则用内置表。 */
export function resolvePriceTable(settings) {
  if (settings?.priceSource !== 'custom') return null
  return validateTable(readJson('dsh-go-money-meter.prices.json'))
}

export { validateTable }
