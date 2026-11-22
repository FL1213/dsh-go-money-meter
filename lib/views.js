/**
 * 面板视图（v1 组件 + 数据绑定）。
 *
 * 视图本身是静态 JSON，数值通过 { $: 'data.xxx' } 绑定到 data() 推来的对象；
 * 这样 App 只在数据变化时重绘，不需要插件自己拼整棵视图。
 */
import { PRICES_CNY, KIND_MODEL, fmtPrice } from './prices.js'

/** 主面板：余额、单价、花费、其他几项 + 设置。 */
export function moneyView() {
  return {
    type: 'stack',
    title: '余额 · 单价',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: '余额', value: { $: 'data.balance' }, caption: { $: 'data.balanceCaption' }, tone: { $: 'data.balanceTone' } },
          { type: 'metric', label: '平台累计', value: { $: 'data.spent' }, caption: { $: 'data.spentCaption' } },
        ],
      },
      {
        type: 'keyValue',
        items: [
          ['当前模型', { $: 'data.model' }],
          ['计费时段', { $: 'data.tier' }],
          ['当前单价', { $: 'data.price' }],
          ['本会话（估算）', { $: 'data.session' }],
          ['今日（估算）', { $: 'data.today' }],
          ['本月（估算）', { $: 'data.month' }],
          ['缓存省下', { $: 'data.saved' }],
          ['余额可跑', { $: 'data.range' }],
          ['本月预测（估算）', { $: 'data.forecast' }],
        ],
      },
      { type: 'callout', text: { $: 'data.notice' }, tone: { $: 'data.noticeTone' } },
      {
        type: 'options',
        id: 'setMode',
        selected: { $: 'data.mode' },
        options: [
          { label: '标准', value: 'standard' },
          { label: '精简', value: 'compact' },
          { label: '只看余额', value: 'balance' },
        ],
      },
      {
        type: 'options',
        id: 'setThreshold',
        selected: { $: 'data.lowBalance' },
        options: [
          { label: '低余额 ¥5', value: '5' },
          { label: '低余额 ¥10', value: '10' },
          { label: '低余额 ¥20', value: '20' },
        ],
      },
      {
        type: 'options',
        id: 'setPrice',
        selected: { $: 'data.priceSource' },
        options: [
          { label: '内置价', value: 'builtin' },
          { label: '自定义价', value: 'custom' },
        ],
      },
      {
        type: 'actions',
        items: [
          { label: '刷新余额', action: 'refresh', icon: 'refresh' },
          { label: '价目表', action: 'openPrices', icon: 'table' },
          { label: '复制摘要', action: 'copy', icon: 'copy' },
        ],
      },
    ],
  }
}

/** 价目表面板：内置表或自定义表（元/百万 tokens）。 */
export function pricesView(table) {
  const source = table && table.flash && table.pro ? table : PRICES_CNY
  const rows = []
  for (const kind of ['flash', 'pro']) {
    for (const tier of ['off', 'peak']) {
      const level = source[kind][tier]
      rows.push([
        KIND_MODEL[kind],
        tier === 'peak' ? '峰时' : '谷时',
        `¥${fmtPrice(level.hit)}`,
        `¥${fmtPrice(level.miss)}`,
        `¥${fmtPrice(level.out)}`,
      ])
    }
  }
  return {
    type: 'stack',
    title: '价目表',
    children: [
      { type: 'table', columns: ['模型', '时段', '缓存命中', '输入未命中', '输出'], rows },
      {
        type: 'callout',
        tone: 'info',
        text: '入 = 输入（未命中缓存），缓存 = 命中的输入，出 = 输出；单位都是元 / 百万 tokens。峰时：工作日 9:00–12:00、14:00–18:00（不含法定节假日），其余时段谷价，谷价是峰价的一半。',
      },
      {
        type: 'callout',
        tone: 'info',
        text: '官方价目表 2026-11-23 核对；调价后改 $DSH_HOME/dsh-go/dsh-go-money-meter.prices.json，并把设置里的单价来源切到「自定义」。',
      },
    ],
  }
}
