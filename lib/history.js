/**
 * 从本机会话日志回算「今日 / 本月 / 本会话」花费。
 *
 * 为什么需要它：插件自己的账本从第一次运行才开始记账，装上之前的调用不在其中。
 * 会话日志里有每条回复的 usage（inputTokens / cacheReadTokens / outputTokens）
 * 和模型名，按事件时间与官方价目表折算，就能补上今天早些时候的账。
 *
 * 去重：同一个对话被 fork / 复制后，几个 session 目录里会有相同的消息（message.id），
 * 只按 id 算一次，避免重复计费。
 *
 * 性能：按文件 mtime + size 缓存解析结果，只有正在写的会话文件需要重新解压；
 * 聚合结果再缓存 10 秒。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { cacheSavedOf, costOf, dayKey, monthKey } from './prices.js'
import { dshHome } from './state.js'

const AGG_TTL_MS = 10_000
const fileCache = new Map() // path -> { mtimeMs, size, entries }
let aggregateCache = { at: 0, value: null }
let aggregateInflight = null

function sessionsRoot() {
  return join(dshHome(), 'sessions')
}

function sessionIdOf(dirName) {
  return dirName.startsWith('session-') ? dirName : `session-${dirName}`
}

/** 列出所有会话日志文件。读不到目录就返回空。 */
export function listSessionFiles() {
  const out = []
  let workspaces
  try {
    workspaces = readdirSync(sessionsRoot(), { withFileTypes: true })
  } catch {
    return out
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory() || workspace.name.startsWith('.')) continue
    const workspaceDir = join(sessionsRoot(), workspace.name)
    let sessions
    try {
      sessions = readdirSync(workspaceDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory() || !session.name.startsWith('session-')) continue
      const sessionDir = join(workspaceDir, session.name)
      let files
      try {
        files = readdirSync(sessionDir)
      } catch {
        continue
      }
      for (const name of files) {
        if (!/^session\.v\d+\.jsonl\.zstd$/.test(name)) continue
        out.push({ path: join(sessionDir, name), sessionId: sessionIdOf(session.name) })
      }
    }
  }
  return out
}

/** 解析一个会话日志里的 usage 事件（带缓存）。 */
function entriesOf(path, sessionId) {
  let stat
  try {
    stat = statSync(path)
  } catch {
    return []
  }
  const hit = fileCache.get(path)
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.entries

  let raw
  try {
    raw = zstdDecompressSync(readFileSync(path)).toString('utf8')
  } catch {
    return []
  }
  const entries = []
  for (const line of raw.split('\n')) {
    if (!line) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record.type !== 'assistant/message') continue
    const data = record.data
    const usage = data?.usage
    if (!usage) continue
    const atMs = Number(record.time)
    if (!Number.isFinite(atMs)) continue
    const model = typeof data?.message?.source?.model === 'string' ? data.message.source.model : ''
    const provider = typeof data?.message?.source?.provider === 'string' ? data.message.source.provider : ''
    const id = typeof data?.message?.id === 'string' && data.message.id !== ''
      ? data.message.id
      : `${sessionId}|${data?.turn}|${data?.step}`
    entries.push({
      id,
      sessionId,
      model,
      provider,
      atMs,
      turn: Number(data?.turn),
      step: Number(data?.step),
      usage: {
        input: Number(usage.inputTokens) || 0,
        cacheRead: Number(usage.cacheReadTokens) || 0,
        cacheWrite: Number(usage.cacheWriteTokens) || 0,
        output: Number(usage.outputTokens) || 0,
      },
    })
  }
  fileCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, entries })
  return entries
}

function money(value) {
  return Number.isFinite(value) && value > 0 ? value : 0
}

function aggregate(table) {
  const byDay = new Map()
  const byMonth = new Map()
  const bySession = new Map()
  const savedByDay = new Map()
  const callsByDay = new Map()
  const seen = new Set()
  let lastAt = 0

  for (const file of listSessionFiles()) {
    for (const entry of entriesOf(file.path, file.sessionId)) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      const { cny } = costOf(entry.model, entry.usage, entry.atMs, table)
      const saved = cacheSavedOf(entry.model, entry.usage, entry.atMs, table)
      const day = dayKey(entry.atMs)
      const month = monthKey(entry.atMs)
      byDay.set(day, (byDay.get(day) ?? 0) + money(cny))
      byMonth.set(month, (byMonth.get(month) ?? 0) + money(cny))
      bySession.set(entry.sessionId, (bySession.get(entry.sessionId) ?? 0) + money(cny))
      savedByDay.set(day, (savedByDay.get(day) ?? 0) + money(saved))
      callsByDay.set(day, (callsByDay.get(day) ?? 0) + 1)
      if (entry.atMs > lastAt) lastAt = entry.atMs
    }
  }

  return { byDay, byMonth, bySession, savedByDay, callsByDay, lastAt, scanned: seen.size }
}

/** 聚合结果（10 秒缓存；refresh=true 强制重算）。 */
function totals(table, refresh = false) {
  const now = Date.now()
  if (!refresh && aggregateCache.value && now - aggregateCache.at < AGG_TTL_MS) return aggregateCache.value
  if (aggregateInflight) return aggregateInflight
  try {
    const value = aggregate(table)
    aggregateCache = { at: now, value }
    return value
  } catch {
    return aggregateCache.value ?? { byDay: new Map(), byMonth: new Map(), bySession: new Map(), savedByDay: new Map(), callsByDay: new Map(), lastAt: 0, scanned: 0 }
  }
}

/**
 * 回算结果。
 * @param {object|null} table 价格表（自定义价时传入，缺省内置）
 * @param {string} [sessionId] 当前会话，用于「本会话」
 * @param {boolean} [refresh] 强制重算
 */
export function historyTotals(table = null, sessionId = '', refresh = false) {
  const value = totals(table, refresh)
  const day = dayKey()
  const month = monthKey()
  return {
    today: value.byDay.get(day) ?? 0,
    todaySaved: value.savedByDay.get(day) ?? 0,
    todayCalls: value.callsByDay.get(day) ?? 0,
    month: value.byMonth.get(month) ?? 0,
    session: sessionId === '' ? 0 : (value.bySession.get(sessionId) ?? 0),
    scanned: value.scanned,
    lastAt: value.lastAt,
  }
}

/** 清空文件缓存（测试用）。 */
export function resetHistoryCache() {
  fileCache.clear()
  aggregateCache = { at: 0, value: null }
}
