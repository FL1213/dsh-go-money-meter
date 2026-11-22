/**
 * 本地 dsh-go 原生插件：余额 · 单价。
 *
 * 只做钱：DeepSeek 余额、当前模型单价、本会话/今日/本月估算花费，外加缓存节省、
 * 余额可跑多少 token、本月预测、峰谷倒计时、低余额提醒。不做 token 统计图表，
 * 不读对话正文。
 *
 * 数据来源：
 *   - 余额：DeepSeek 平台账号（本机登录凭据）或 DEEPSEEK_API_KEY
 *   - 花费：宿主 llm/stream 钩子接每次调用的 usage，按官方价目表折算
 *   - 单价：lib/prices.js 内置官方价，可用 prices.json 覆盖
 */
import { cacheSavedOf, costOf, dayKey, fmtDuration, fmtMoney, fmtMoneyShort, fmtPrice, fmtTokens, modelKind, modelLabel, nextTierChange, priceFor, PRICES_CNY } from './prices.js'
import { currentBalance, ensureBalance, lastError } from './balance.js'
import { historyTotals } from './history.js'
import { createLedger } from './ledger.js'
import { readSettings, resolvePriceTable, writeSettings } from './settings.js'
import { flushState, patchState, readState } from './state.js'
import { moneyView, pricesView } from './views.js'

export const name = 'dsh-go-money-meter'

const STRIP_TICK_MS = 15_000
const PANEL_TICK_MS = 15_000
const STRIP_MAX_CHARS = 24

function asCount(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function readUsage(usage) {
  return {
    input: asCount(usage?.inputTokens ?? usage?.uncachedInputTokens ?? usage?.input),
    cacheRead: asCount(usage?.cacheReadTokens ?? usage?.cacheRead),
    cacheWrite: asCount(usage?.cacheWriteTokens ?? usage?.cacheWrite),
    output: asCount(usage?.outputTokens ?? usage?.output),
  }
}

function truncate(text, max) {
  const chars = [...String(text)]
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('')
}

function optionValue(event) {
  const value = event?.value
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && typeof value.value === 'string') return value.value
  return undefined
}

function turnNumberFromId(turnId) {
  const match = /^(?:turn[:_-]?)?(\d{1,6})$/i.exec(String(turnId ?? ''))
  return match ? Number(match[1]) : null
}

function ageText(atMs) {
  const ms = Date.now() - Number(atMs)
  if (!Number.isFinite(ms) || ms < 0) return ''
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours} 小时前` : `${Math.floor(hours / 24)} 天前`
}

function currencySymbol(currency) {
  const code = String(currency ?? 'CNY').toUpperCase()
  if (code === 'USD') return '$'
  if (code === 'EUR') return '€'
  return '¥'
}

/** 一次调用的花费归属：记住当前回合，供回合脚注使用。 */
function createMemory(settings) {
  const state = readState()
  return {
    settings,
    table: resolvePriceTable(settings),
    lastModel: typeof state.model === 'string' ? state.model : '',
    lastUsage: state.lastUsage && typeof state.lastUsage === 'object' ? state.lastUsage : null,
    currentTurn: new Map(), // sessionId -> turn number
    lastDoneTurn: new Map(), // sessionId -> turn number
    turnCost: new Map(), // `${sessionId}|${turn}` -> cny
    pendingCost: new Map(), // sessionId -> cny（拿不到回合号的调用）
  }
}

export function apply(ctx) {
  // 从本地开发期的文件名迁过来（首次升级用；已迁过就什么都不做）。
  try { migrateLegacyData() } catch { /* 迁移失败按新装处理 */ }
  const settings = readSettings()
  const mem = createMemory(settings)
  const ledger = createLedger()
  // 加载标记：重启引擎后看 state 文件就知道宿主有没有把插件装起来。
  patchState({ loadedAt: Date.now(), version: '0.1.0' })

  // 回合边界：用于把每次调用记到正确回合，脚注才能显示「本轮」而不是整场。
  try {
    if (typeof ctx.on === 'function') {
      ctx.on('session/event', (session, event) => {
        try {
          const sid = session?.id
          const type = event?.type
          if (typeof sid !== 'string' || sid === '') return
          if (type === 'turn/start') {
            const turn = Number(event?.data?.turn)
            if (Number.isFinite(turn)) mem.currentTurn.set(sid, turn)
          } else if (type === 'turn/end') {
            const turn = Number(event?.data?.turn)
            if (Number.isFinite(turn)) mem.lastDoneTurn.set(sid, turn)
            mem.currentTurn.delete(sid)
          }
        } catch { /* 单个坏事件不影响记账 */ }
      }, { global: true })
    }
  } catch { /* 老宿主没有 session/event，脚注退化为不显示 */ }

  // 记账：挂在宿主的 llm/stream 瀑布上，只读 usage 数据块，不改流。
  try {
    if (typeof ctx.on === 'function') {
      ctx.on('llm/stream', (options, next) => {
        const atMs = Date.now()
        const model = typeof options?.model === 'string' ? options.model : ''
        const sessionId = typeof options?.sessionId === 'string' ? options.sessionId : ''
        const source = next()
        let recorded = false
        return (async function* relay() {
          for await (const chunk of source) {
            try {
              if (!recorded && chunk?.type === 'usage' && chunk?.usage !== undefined) {
                recorded = true
                recordUsage(chunk.usage, { model, sessionId, atMs })
              }
            } catch { /* 坏 usage 跳过，不影响对话 */ }
            yield chunk
          }
        })()
      }, { global: true })
    }
  } catch { /* 挂不上钩子时余额仍可用，花费显示 — */ }

  function recordUsage(rawUsage, { model, sessionId, atMs }) {
    const usage = readUsage(rawUsage)
    if (usage.input + usage.cacheRead + usage.cacheWrite + usage.output <= 0) return
    const kind = modelKind(model)
    const { cny } = costOf(model, usage, atMs, mem.table ?? PRICES_CNY)
    const saved = cacheSavedOf(model, usage, atMs, mem.table ?? PRICES_CNY)
    ledger.record({ sessionId, model, kind, atMs, usage, cny, saved })
    mem.lastModel = model
    mem.lastUsage = usage
    patchState({ model, lastUsage: usage, lastUsageAt: atMs })
    if (sessionId === '') return
    const turn = mem.currentTurn.get(sessionId)
    if (Number.isFinite(turn)) {
      const key = `${sessionId}|${turn}`
      mem.turnCost.set(key, (mem.turnCost.get(key) ?? 0) + cny)
    } else {
      mem.pendingCost.set(sessionId, (mem.pendingCost.get(sessionId) ?? 0) + cny)
    }
  }

  try {
    ctx.effect?.(() => () => {
      ledger.flush()
      flushState()
    }, 'dsh-go-money-meter: flush ledger')
  } catch { /* ignore */ }

  ctx.inject(['dshGo'], (dctx) => {
    const go = dctx.dshGo

    // ── 输入框上方状态条 ───────────────────────────────────────────────
    go.strip('money-strip', (scope, emit) => {
      let stopped = false
      const tick = () => {
        try {
          void ensureBalance(false)
          if (!stopped) emit(buildStrip(scope))
        } catch { /* 状态条永远不报错 */ }
      }
      tick()
      const timer = setInterval(tick, STRIP_TICK_MS)
      if (typeof timer.unref === 'function') timer.unref()
      return () => {
        stopped = true
        clearInterval(timer)
      }
    })

    // ── 主面板 ─────────────────────────────────────────────────────────
    go.panel('money', {
      view: () => moneyView(),
      data: (scope, emit) => {
        let stopped = false
        const push = () => {
          if (!stopped) {
            try { emit(buildPanelData(scope)) } catch { /* ignore */ }
          }
        }
        push()
        void ensureBalance(false).then(push).catch(() => {})
        const timer = setInterval(() => {
          void ensureBalance(false).then(push).catch(() => {})
        }, PANEL_TICK_MS)
        if (typeof timer.unref === 'function') timer.unref()
        return () => {
          stopped = true
          clearInterval(timer)
        }
      },
      actions: {
        refresh: async () => {
          await ensureBalance(true)
          return { refresh: true, toast: '余额已刷新' }
        },
        openPrices: () => ({ open: 'panel:prices' }),
        copy: (scope) => ({ copy: summaryText(scope), toast: '摘要已复制' }),
        setMode: (scope, event) => {
          const value = optionValue(event)
          if (!['standard', 'compact', 'balance'].includes(value)) return { toast: '不认识这个档位' }
          mem.settings = writeSettings({ mode: value })
          return { patch: { mode: mem.settings.mode }, toast: value === 'standard' ? '标准档' : value === 'compact' ? '精简档' : '只看余额' }
        },
        setThreshold: (scope, event) => {
          const value = Number(optionValue(event))
          if (!Number.isFinite(value) || value < 0) return { toast: '阈值不对' }
          mem.settings = writeSettings({ lowBalance: value })
          return { patch: { lowBalance: String(mem.settings.lowBalance) } }
        },
        setPrice: (scope, event) => {
          const value = optionValue(event) === 'custom' ? 'custom' : 'builtin'
          mem.settings = writeSettings({ priceSource: value })
          mem.table = resolvePriceTable(mem.settings)
          return value === 'custom' && mem.table === null
            ? { patch: { priceSource: value }, toast: '没有可用的 prices.json，仍按内置价估算' }
            : { patch: { priceSource: value }, toast: value === 'custom' ? '已切到自定义价' : '已切回内置价' }
        },
      },
    })

    // ── 价目表 ─────────────────────────────────────────────────────────
    go.panel('prices', {
      view: () => pricesView(mem.table),
    })

    // ── 回合脚注：这一轮的估算花费 ─────────────────────────────────────
    go.turnNote('money-turn', (scope, emit) => {
      const sid = typeof scope?.sessionId === 'string' ? scope.sessionId : ''
      const turnId = typeof scope?.turnId === 'string' && scope.turnId !== '' ? scope.turnId : '0'
      let cny = null
      if (sid !== '') {
        let turn = turnNumberFromId(turnId)
        if (turn === null || !mem.turnCost.has(`${sid}|${turn}`)) turn = mem.lastDoneTurn.get(sid) ?? null
        if (turn !== null) {
          const known = mem.turnCost.get(`${sid}|${turn}`)
          const pending = mem.pendingCost.get(sid) ?? 0
          mem.pendingCost.delete(sid)
          cny = (known ?? 0) + pending
        }
      }
      if (cny === null) return () => {}
      emit({ [turnId]: { text: fmtMoney(cny), tone: cny >= 0.5 ? 'warn' : 'muted' } })
      return () => {}
    })
  })

  // ── 状态条文案 ───────────────────────────────────────────────────────
  function buildStrip(scope) {
    const balance = currentBalance()
    const total = balance && typeof balance.total === 'number' ? balance.total : null
    const symbol = currencySymbol(balance?.currency)
    const threshold = Number(mem.settings.lowBalance) || 0
    const today = Math.max(historyTotals(mem.table, scope?.sessionId).today, ledger.dayCny())
    const model = mem.lastModel || readState().model || 'deepseek-flash'
    const price = priceFor(model, Date.now(), mem.table ?? PRICES_CNY)
    const mode = mem.settings.mode

    let text
    if (mode === 'balance') {
      text = total === null ? '余额 未登录' : `余额 ${symbol}${fmtNum(total)}`
    } else if (mode === 'compact') {
      text = total === null
        ? `余— 今${fmtMoneyShort(today)}`
        : `余${symbol}${fmtNum(total)} 今${fmtMoneyShort(today)}`
    } else {
      const priceText = `入${fmtPrice(price.miss)}·出${fmtPrice(price.out)}`
      text = total === null
        ? `余— ${price.tier === 'peak' ? '峰' : '谷'}${priceText} 今${fmtMoneyShort(today)}`
        : `余${symbol}${fmtNum(total)} ${price.tier === 'peak' ? '峰' : '谷'}${priceText} 今${fmtMoneyShort(today)}`
    }

    let tone = 'muted'
    if (total !== null) {
      tone = total < 1 ? 'bad' : total < threshold ? 'warn' : 'good'
    }
    return { text: truncate(text, STRIP_MAX_CHARS), tone, icon: 'wallet' }
  }

  // ── 主面板数据 ───────────────────────────────────────────────────────
  function buildPanelData(scope) {
    const now = Date.now()
    const balance = currentBalance()
    const total = balance && typeof balance.total === 'number' ? balance.total : null
    const symbol = currencySymbol(balance?.currency)
    const threshold = Number(mem.settings.lowBalance) || 0
    const model = mem.lastModel || readState().model || 'deepseek-flash'
    const table = mem.table ?? PRICES_CNY
    const price = priceFor(model, now, table)
    const change = nextTierChange(now)
    const sessionId = typeof scope?.sessionId === 'string' && scope.sessionId !== ''
      ? scope.sessionId
      : (ledger.last()?.sessionId ?? '')
    const hist = historyTotals(mem.table, sessionId)
    // 会话日志可能还没落盘最新一轮：和实时账本取较大值，避免数字回跳。
    const session = Math.max(hist.session, ledger.sessionCny(sessionId))
    const today = Math.max(hist.today, ledger.dayCny())
    const month = Math.max(hist.month, ledger.monthCny())
    const saved = Math.max(hist.todaySaved, ledger.daySaved())
    const error = lastError()
    const spent = Number(balance?.spent)
    const spentText = Number.isFinite(spent) ? `${symbol}${fmtNum(spent)}` : '—'
    const spentCaption = Number.isFinite(spent) ? '官方账单累计，可能有延迟' : '需要平台登录'

    let balanceCaption
    if (balance) {
      const parts = []
      const cash = Number(balance.cash)
      const bonus = Number(balance.bonus)
      if (Number.isFinite(cash) && cash > 0) parts.push(`充值 ${symbol}${fmtNum(cash)}`)
      if (Number.isFinite(bonus) && bonus > 0) parts.push(`赠金 ${symbol}${fmtNum(bonus)}`)
      parts.push(balance.current ? '刚刚刷新' : `${ageText(balance.at)}刷新`)
      balanceCaption = parts.join(' · ')
    } else {
      balanceCaption = error || '未登录 DeepSeek'
    }

    let balanceTone = 'muted'
    if (total !== null) balanceTone = total < 1 ? 'bad' : total < threshold ? 'warn' : 'good'

    let notice
    let noticeTone = 'info'
    if (total === null) {
      notice = error === '' ? '未登录 DeepSeek，面板只显示估算花费；花费按官方价目表折算。' : `${error}；花费按官方价目表折算。`
      noticeTone = 'warn'
    } else if (total < threshold) {
      notice = `余额低于 ${symbol}${fmtNum(threshold)}，记得充值。`
      noticeTone = total < 1 ? 'bad' : 'warn'
    } else {
      notice = '平台累计是官方账单口径（可能滞后几分钟）；今日 / 本月按本机会话日志估算，缓存命中按命中价计。'
      noticeTone = 'info'
    }

    const tier = price.tier === 'peak' ? '峰时' : '谷时'
    const tierText = change
      ? `${tier} · ${fmtDuration(change.ms)} 后${change.toPeak ? '进高峰' : '回谷价'}`
      : tier

    return {
      balance: total === null ? '—' : `${symbol}${fmtNum(total)}`,
      balanceCaption,
      spent: spentText,
      spentCaption,
      balanceTone,
      session: fmtMoney(session),
      today: fmtMoney(today),
      month: fmtMoney(month),
      saved: fmtMoney(saved),
      model: modelLabel(model),
      tier: tierText,
      price: `入 ¥${fmtPrice(price.miss)} · 缓存 ¥${fmtPrice(price.hit)} · 出 ¥${fmtPrice(price.out)}`,
      range: total === null ? '—' : `≈${fmtTokens(estimateTokens(total, price, model))} tokens`,
      forecast: fmtMoney(monthForecast(today, month)),
      notice,
      noticeTone,
      mode: mem.settings.mode,
      lowBalance: String(mem.settings.lowBalance),
      priceSource: mem.settings.priceSource,
    }
  }

  /** 按最近一次调用的输入/输出结构，把余额折算成还能跑多少 token。 */
  function estimateTokens(total, price, model) {
    const usage = mem.lastUsage
    let missShare = 0.5
    let hitShare = 0
    let outShare = 0.5
    const sum = usage ? usage.input + usage.cacheRead + usage.cacheWrite + usage.output : 0
    if (usage && sum > 0) {
      const input = usage.input + usage.cacheWrite
      missShare = input / sum
      hitShare = usage.cacheRead / sum
      outShare = usage.output / sum
    }
    const blended = missShare * price.miss + hitShare * price.hit + outShare * price.out
    if (!Number.isFinite(blended) || blended <= 0) return 0
    return (total / blended) * 1_000_000
  }

  /** 本月预测：本月已花 + 按今日日均线性外推剩余天数（不足 3 天不外推）。 */
  function monthForecast(todayCny, monthCny) {
    if (todayCny <= 0) return monthCny
    const bj = new Date(Date.now() + 8 * 60 * 60 * 1000)
    const day = bj.getUTCDate()
    const days = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth() + 1, 0)).getUTCDate()
    if (day < 3) return monthCny
    return monthCny + (todayCny / day) * (days - day)
  }

  /** 复制摘要：面板里点一下，几行文字进剪贴板。 */
  function summaryText(scope) {
    const data = buildPanelData(scope)
    const lines = [
      `余额 ${data.balance}${data.balanceCaption ? `（${data.balanceCaption}）` : ''}`,
      `${data.model} · ${data.tier}`,
      `单价 ${data.price}（元/百万 tokens）`,
      `平台累计 ${data.spent} · 本会话 ${data.session} · 今日 ${data.today} · 本月 ${data.month}`,
      `缓存已省 ${data.saved} · 余额可跑 ${data.range}`,
      `本月预测 ${data.forecast}`,
    ]
    return truncate(lines.join('\n'), 8000)
  }
}

/** 金额显示：整数两位，小数按需。 */
function fmtNum(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '0'
  const fixed = n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)
  return fixed.replace(/\.?0+$/, '') || '0'
}
