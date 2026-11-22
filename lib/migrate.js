/**
 * 一次性迁移：从本地开发期的 `local-money-meter.*` 文件搬到正式包名
 * `dsh-go-money-meter.*`，让升级后的插件接着用原来的余额快照、设置和账本。
 *
 * 只在目标文件不存在时复制，不删除旧文件；迁移失败不影响插件加载。
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { dataPath } from './state.js'

const FILES = ['state.json', 'settings.json', 'ledger.json', 'prices.json']

export function migrateLegacyData() {
  const copies = []
  for (const suffix of FILES) {
    const target = dataPath(`dsh-go-money-meter.${suffix}`)
    const legacy = dataPath(`local-money-meter.${suffix}`)
    if (existsSync(target) || !existsSync(legacy)) continue
    try {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      copyFileSync(legacy, target)
      copies.push(suffix)
    } catch { /* 读不到旧数据就当新装 */ }
  }
  return copies
}
