// 数据库探活：带超时、单飞（single-flight）与缓存。
//
// 背景：数据库「黑洞型」故障（连接被静默丢弃）时，`SELECT 1` 会长时间挂起；
// 若 /api/metrics 与 /api/health/ready 每次都同步等它，监控抓取本身也会被拖死（实测超时），
// 结果就是既拿不到指标、也看不到 503，形成告警盲区。
//
// 这里的约束：
// 1. 探活最多等待 DB_PROBE_TIMEOUT_MS（默认 2000ms），超时即判定不可用；
// 2. 同一时刻只允许一个探活查询在飞，避免故障期间把连接池排队打满；
// 3. 探活结果缓存，供 /api/metrics 直接读取，抓取路径不再触碰数据库。

import type { DataSource } from 'typeorm'

const PROBE_TIMEOUT_MS = Number(process.env.DB_PROBE_TIMEOUT_MS || 2000)

let healthy = true
let lastCheckAt = 0
let pending: Promise<boolean> | null = null
let timer: ReturnType<typeof setInterval> | null = null

export type DbHealthSnapshot = {
  healthy: boolean
  ageSeconds: number | null
}

export function dbHealthSnapshot(): DbHealthSnapshot {
  return {
    healthy,
    ageSeconds: lastCheckAt ? (Date.now() - lastCheckAt) / 1000 : null,
  }
}

function withTimeout<T>(promise: Promise<T>): Promise<T | null> {
  return new Promise((resolve) => {
    const handle = setTimeout(() => resolve(null), PROBE_TIMEOUT_MS)
    handle.unref?.()
    promise
      .then((value) => resolve(value))
      .catch(() => resolve(null))
      .finally(() => clearTimeout(handle))
  })
}

/**
 * 探活一次；若有探活在飞则复用它（单飞），最多等待 PROBE_TIMEOUT_MS。
 */
export async function probeDb(dataSource: DataSource): Promise<boolean> {
  if (!pending) {
    const current: Promise<boolean> = (async () => {
      try {
        await dataSource.query('SELECT 1')
        healthy = true
        return true
      } catch {
        healthy = false
        return false
      } finally {
        lastCheckAt = Date.now()
        if (pending === current) pending = null
      }
    })()
    pending = current
  }
  const result = await withTimeout(pending)
  if (result === null) {
    // 超时：数据库没在约定时间内回应，直接判定不可用（否则 db_up 会停留在旧值 1）
    healthy = false
    return false
  }
  return result
}

/**
 * 启动后台探活（幂等）。让 /api/metrics 能拿到较新的状态而无需自己查库。
 */
export function ensureDbHealthMonitor(
  dataSource: DataSource,
  intervalMs = Number(process.env.DB_PROBE_INTERVAL_MS || 5000),
) {
  if (timer) return
  void probeDb(dataSource)
  timer = setInterval(() => void probeDb(dataSource), intervalMs)
  timer.unref?.()
}
