/**
 * 花费账本（只存 token 数与金额，不存对话内容）。
 *
 * 文件：$DSH_HOME/dsh-go/dsh-go-money-meter.ledger.json
 * 结构：totals / days / sessions / models / last。
 * 写入限频（默认 3 秒），临时文件 + rename，坏了改名为 .bad-<时间> 再重建。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { dayKey, monthKey } from './prices.js'
import { dataPath } from './state.js'

const LEDGER_FILE = 'dsh-go-money-meter.ledger.json'
const KEEP_DAYS = 180
const KEEP_SESSIONS = 200
const FLUSH_MS = 3000

function bucket() {
  return { cny: 0, saved: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }
}

function blank() {
  return { version: 1, totals: bucket(), days: {}, sessions: {}, models: {}, last: null }
}

function number(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function addInto(target, entry) {
  target.cny = number(target.cny) + number(entry.cny)
  target.saved = number(target.saved) + number(entry.saved)
  target.input = number(target.input) + number(entry.input)
  target.cacheRead = number(target.cacheRead) + number(entry.cacheRead)
  target.cacheWrite = number(target.cacheWrite) + number(entry.cacheWrite)
  target.output = number(target.output) + number(entry.output)
  target.calls = number(target.calls) + 1
  target.at = entry.atMs
  return target
}

function normalize(raw) {
  const base = blank()
  if (!raw || typeof raw !== 'object') return base
  for (const key of ['totals', 'days', 'sessions', 'models']) {
    if (raw[key] && typeof raw[key] === 'object') base[key] = raw[key]
  }
  base.last = raw.last && typeof raw.last === 'object' ? raw.last : null
  if (!base.totals || typeof base.totals !== 'object') base.totals = bucket()
  for (const key of Object.keys(base.totals)) base.totals[key] = number(base.totals[key])
  return base
}

/**
 * @param {string} [file] 账本路径（测试用；默认 $DSH_HOME/dsh-go/dsh-go-money-meter.ledger.json）
 */
export function createLedger(file = dataPath(LEDGER_FILE)) {
  let data = load()
  let timer
  let dirty = false

  function load() {
    try {
      return normalize(JSON.parse(readFileSync(file, 'utf8')))
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        try {
          renameSync(file, `${file}.bad-${Date.now()}`)
        } catch { /* 坏文件改名失败就算了，下面重建 */ }
      }
      return blank()
    }
  }

  function prune() {
    const cutoff = dayKey(Date.now() - KEEP_DAYS * 86_400_000)
    for (const day of Object.keys(data.days)) {
      if (day < cutoff) delete data.days[day]
    }
    const sessions = Object.entries(data.sessions)
      .sort((a, b) => number(b[1]?.at) - number(a[1]?.at))
    for (const [sid] of sessions.slice(KEEP_SESSIONS)) delete data.sessions[sid]
  }

  function flush() {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!dirty) return
    dirty = false
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 })
      renameSync(tmp, file)
    } catch { /* 写不进去只影响重启后，不影响当前显示 */ }
  }

  function schedule() {
    if (timer !== undefined) return
    timer = setTimeout(flush, FLUSH_MS)
    if (typeof timer.unref === 'function') timer.unref()
  }

  /**
   * 记一次模型调用。
   * @param {{ sessionId?: string, model?: string, kind?: string, atMs: number,
   *           usage: object, cny: number, saved?: number }} entry
   */
  function record(entry) {
    const atMs = Number(entry.atMs) > 0 ? Number(entry.atMs) : Date.now()
    const sid = typeof entry.sessionId === 'string' && entry.sessionId !== '' ? entry.sessionId : ''
    const kind = entry.kind === 'pro' ? 'pro' : 'flash'
    const usage = entry.usage ?? {}
    const row = {
      cny: number(entry.cny),
      saved: number(entry.saved),
      input: number(usage.input),
      cacheRead: number(usage.cacheRead),
      cacheWrite: number(usage.cacheWrite),
      output: number(usage.output),
      atMs,
    }
    addInto(data.totals, row)
    const day = dayKey(atMs)
    data.days[day] ??= bucket()
    addInto(data.days[day], row)
    if (sid !== '') {
      data.sessions[sid] ??= bucket()
      addInto(data.sessions[sid], row)
    }
    data.models[kind] ??= bucket()
    addInto(data.models[kind], row)
    data.last = { cny: row.cny, saved: row.saved, at: atMs, sessionId: sid, model: String(entry.model ?? '') }
    dirty = true
    schedule()
  }

  function sessionCny(sessionId) {
    const entry = data.sessions[sessionId]
    return entry ? number(entry.cny) : 0
  }

  function sessionSaved(sessionId) {
    const entry = data.sessions[sessionId]
    return entry ? number(entry.saved) : 0
  }

  /** 某天（北京日期）的花费。 */
  function dayCny(day = dayKey()) {
    return number(data.days[day]?.cny)
  }

  function daySaved(day = dayKey()) {
    return number(data.days[day]?.saved)
  }

  function dayCalls(day = dayKey()) {
    return number(data.days[day]?.calls)
  }

  /** 本月花费（按北京日期分桶求和）。 */
  function monthCny(month = monthKey()) {
    let total = 0
    for (const [day, entry] of Object.entries(data.days)) {
      if (day.startsWith(month)) total += number(entry?.cny)
    }
    return total
  }

  function last() {
    return data.last
  }

  function totals() {
    return data.totals
  }

  prune()
  return { record, flush, sessionCny, sessionSaved, dayCny, daySaved, dayCalls, monthCny, last, totals }
}
