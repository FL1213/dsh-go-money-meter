/**
 * DeepSeek 余额查询（只读，不发消息、不落密钥）。
 *
 * 主路径：本机 DSH 登录的 DeepSeek 平台账号 —— 从 $DSH_HOME/.credentials.yaml
 * 的 `deepseek-account-platform/default` 取 token 和 issuer，请求
 *   GET {issuer}/api/v0/users/get_user_summary
 *   x-dsh-auth-token: <token>
 * 返回的 normal_wallets（充值）与 bonus_wallets（赠金）按币种汇总。
 *
 * 兜底：没有平台登录时用环境变量 DEEPSEEK_API_KEY 请求
 *   GET https://api.deepseek.com/user/balance
 *
 * 失败不覆盖上次成功值；60 秒内不重复请求。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { patchState, readState, dshHome } from './state.js'

const REFRESH_MS = 60_000
const SUMMARY_PATH = '/api/v0/users/get_user_summary'
const API_BALANCE_URL = 'https://api.deepseek.com/user/balance'
const CREDENTIALS = '.credentials.yaml'
const GRANT_KEY = 'deepseek-account-platform/default'

let inflight = null
let attemptedAt = 0

/** 从 credentials.yaml 里取平台登录的 token / issuer（结构固定，用正则就够）。 */
export function readGrant(rawText) {
  let raw = rawText
  if (typeof raw !== 'string') {
    try {
      raw = readFileSync(join(dshHome(), CREDENTIALS), 'utf8')
    } catch {
      return undefined
    }
  }
  const start = raw.indexOf(`${GRANT_KEY}:`)
  if (start < 0) return undefined
  const block = raw.slice(start, start + 700)
  const token = /token:\s*(\S+)/.exec(block)?.[1]
  const issuer = /issuer:\s*(\S+)/.exec(block)?.[1]
  if (!token || !issuer) return undefined
  return { token, issuer }
}

function walletNumber(wallet) {
  for (const key of ['balance', 'total_balance', 'amount']) {
    const n = Number(wallet?.[key])
    if (Number.isFinite(n)) return n
  }
  return 0
}

function sumWallets(list) {
  const byCurrency = new Map()
  for (const wallet of Array.isArray(list) ? list : []) {
    const currency = typeof wallet?.currency === 'string' && wallet.currency !== '' ? wallet.currency : 'CNY'
    const value = walletNumber(wallet)
    byCurrency.set(currency, (byCurrency.get(currency) ?? 0) + value)
  }
  return byCurrency
}

/** 优先人民币，没有就取第一种币种。 */
function pickCurrency(byCurrency) {
  if (byCurrency.size === 0) return null
  const currency = byCurrency.has('CNY') ? 'CNY' : [...byCurrency.keys()][0]
  return { currency, normal: byCurrency.get(currency) ?? 0 }
}

async function fetchJson(url, headers, signal) {
  const response = await fetch(url, { method: 'GET', headers, signal })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}

async function fetchPlatform(grant, signal) {
  let body
  try {
    body = await fetchJson(new URL(SUMMARY_PATH, grant.issuer).href, {
      accept: 'application/json',
      'x-dsh-auth-token': grant.token,
    }, signal)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `DeepSeek 查询失败：${message.slice(0, 60)}` }
  }
  if (body?.code === 40003) return { ok: false, reason: 'DeepSeek 登录已失效，请重新登录' }
  if (body?.code !== 0) {
    const msg = typeof body?.msg === 'string' && body.msg !== '' ? body.msg : `code ${body?.code}`
    return { ok: false, reason: `DeepSeek 查询失败：${msg.slice(0, 60)}` }
  }
  const data = body?.data?.biz_data ?? {}
  const cash = sumWallets(data?.normal_wallets)
  const bonus = sumWallets(data?.bonus_wallets)
  const picked = pickCurrency(cash.size > 0 ? cash : bonus)
  if (!picked) return { ok: false, reason: 'DeepSeek 没有返回余额' }
  const cashValue = cash.get(picked.currency) ?? 0
  const bonusValue = bonus.get(picked.currency) ?? 0
  // 平台给的「累计消费」是官方账单口径，可能比实时略滞后；不是余额，单独放。
  let spent = null
  for (const item of Array.isArray(data?.total_costs) ? data.total_costs : []) {
    if (item && item.currency === picked.currency) {
      const amount = Number(item.amount)
      if (Number.isFinite(amount)) spent = amount
      break
    }
  }
  return {
    ok: true,
    source: 'platform',
    currency: picked.currency,
    cash: cashValue,
    bonus: bonusValue,
    spent,
    total: cashValue + bonusValue,
    at: Date.now(),
  }
}

async function fetchApiKey(signal) {
  const key = process.env.DEEPSEEK_API_KEY
  if (!key) return { ok: false, reason: '未登录 DeepSeek 平台账号' }
  let body
  try {
    body = await fetchJson(API_BALANCE_URL, {
      accept: 'application/json',
      authorization: `Bearer ${key}`,
    }, signal)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `DeepSeek API 查询失败：${message.slice(0, 60)}` }
  }
  const info = Array.isArray(body?.balance_infos) ? body.balance_infos[0] : null
  if (!info) return { ok: false, reason: 'DeepSeek 没有返回余额' }
  const total = Number(info.total_balance)
  const cash = Number(info.topped_up_balance)
  const bonus = Number(info.granted_balance)
  return {
    ok: true,
    source: 'apikey',
    currency: typeof info.currency === 'string' && info.currency !== '' ? info.currency : 'CNY',
    cash: Number.isFinite(cash) ? cash : 0,
    bonus: Number.isFinite(bonus) ? bonus : 0,
    total: Number.isFinite(total) ? total : 0,
    at: Date.now(),
  }
}

async function refreshNow() {
  attemptedAt = Date.now()
  let result
  const grant = readGrant()
  if (grant) {
    result = await fetchPlatform(grant, AbortSignal.timeout(15_000))
  } else {
    result = await fetchApiKey(AbortSignal.timeout(15_000))
  }
  if (result.ok) {
    patchState({ balance: result, balanceAt: result.at, balanceError: '' })
  } else {
    patchState({ balanceError: result.reason, balanceCheckedAt: Date.now() })
  }
  return result
}

/**
 * 触发一次刷新（60 秒内复用上次结果）。不会抛错。
 * @returns {Promise<object>} 最新余额结果；失败时返回 ok:false 与上次成功值。
 */
export function ensureBalance(force = false) {
  const now = Date.now()
  if (!force && now - attemptedAt < REFRESH_MS) {
    return inflight ?? Promise.resolve(currentBalance())
  }
  if (inflight) return inflight
  inflight = refreshNow()
    .catch((error) => ({ ok: false, reason: error instanceof Error ? error.message : String(error) }))
    .finally(() => { inflight = null })
  return inflight
}

/** 上次成功余额：{ balance, at, current }；没有就是 null。 */
export function currentBalance() {
  const state = readState()
  const balance = state.balance && typeof state.balance === 'object' ? state.balance : null
  if (!balance) return null
  return { ...balance, current: Date.now() - Number(balance.at ?? 0) < REFRESH_MS }
}

/** 上次失败原因（用于面板提示）。 */
export function lastError() {
  return readState().balanceError ?? ''
}
