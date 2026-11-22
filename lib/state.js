/**
 * 插件自己的小状态文件（余额快照、当前模型等）。
 *
 * 放在 $DSH_HOME/dsh-go/dsh-go-money-meter.state.json，和旧插件的文件互不覆盖。
 * 写入用「临时文件 + rename」，并限频，避免每轮调用都写盘。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const FILE = 'dsh-go-money-meter.state.json'

export function dshHome() {
  const env = process.env.DSH_HOME
  return env && env !== '' ? env : join(homedir(), '.dsh')
}

export function dataDir() {
  return join(dshHome(), 'dsh-go')
}

export function dataPath(name) {
  return join(dataDir(), name)
}

let current
let timer

function read() {
  try {
    const parsed = JSON.parse(readFileSync(dataPath(FILE), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function readState() {
  if (current === undefined) current = read()
  return current
}

function writeNow() {
  timer = undefined
  try {
    mkdirSync(dataDir(), { recursive: true, mode: 0o700 })
    const target = dataPath(FILE)
    const tmp = `${target}.tmp`
    writeFileSync(tmp, JSON.stringify(current), { mode: 0o600 })
    renameSync(tmp, target)
  } catch {
    /* 写不进去只影响下次启动，不影响当前显示 */
  }
}

/** 合并写：字段级覆盖，1 秒内最多落盘一次。 */
export function patchState(patch) {
  current = { ...readState(), ...patch }
  if (timer === undefined) {
    timer = setTimeout(writeNow, 1000)
    if (typeof timer.unref === 'function') timer.unref()
  }
  return current
}

/** 立即落盘（插件卸载/测试用）。 */
export function flushState() {
  if (timer !== undefined) {
    clearTimeout(timer)
    timer = undefined
  }
  if (current !== undefined) writeNow()
}
