// 驾驶舱聚合缓存：把一次完整的 dashboard 响应缓存到 Redis，缓解 500 店时的全量内存聚合。
//
// 设计要点：
// - TTL 5s，对应 PRD「核心数据延迟低于 5 秒」；
// - 缓存键包含角色/数据范围/时间参数，避免跨租户越权命中；
// - Redis 不可用（未配置或故障）时静默降级为直查，不让缓存成为新的单点；
// - 失败重试有退避，避免 Redis 恢复前每次请求都重试。
import Redis from 'ioredis'
import { log } from './logger'
import { scopeTypeOf } from '../domain/permissions'
import { Actor } from '../domain/types'

const TTL_SECONDS = Number(process.env.DASHBOARD_CACHE_TTL || 5)
const TTL_MS = TTL_SECONDS * 1000
const RETRY_MS = 30_000

// 同一 key 的后台刷新只发一次，避免过期瞬间 N 个请求同时打爆聚合
const refreshing = new Map<string, Promise<void>>()

let redis: Redis | null = null
let unavailable = false
let retryAt = 0

function client(): Redis | null {
  if (unavailable) {
    if (Date.now() < retryAt) return null
    unavailable = false
    if (redis) {
      redis.disconnect()
      redis = null
    }
  }
  const url = String(process.env.REDIS_URL || '').trim()
  if (!url) {
    unavailable = true
    return null
  }
  if (redis) return redis

  try {
    redis = new Redis(url, {
      lazyConnect: false,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 1000,
      retryStrategy: (times) => Math.min(times * 200, 2000),
    })
    redis.on('error', (error) => {
      if (!unavailable) {
        unavailable = true
        retryAt = Date.now() + RETRY_MS
        log('warn', 'dashboard_cache_redis_unavailable', {
          message: error instanceof Error ? error.message : String(error),
        })
      }
    })
    return redis
  } catch {
    unavailable = true
    return null
  }
}

/** 缓存键必须覆盖所有影响结果的参数，否则会串数据 */
export function dashboardCacheKey(
  actor: Actor,
  rangeInput?: string,
  options: { month?: string; year?: string; storeId?: string } = {},
): string {
  const scope = scopeTypeOf(actor.key)
  return [
    'retailos:dashboard:v1',
    actor.key,
    scope,
    scope === 'region' ? actor.region || '-' : '-',
    scope === 'store' ? actor.storeId || '-' : '-',
    rangeInput || 'default',
    options.month || '-',
    options.year || '-',
    options.storeId || '-',
  ].join(':')
}

export async function cachedDashboard<T>(
  key: string,
  loader: () => Promise<T>,
): Promise<T> {
  const connection = client()
  if (!connection) return loader()

  try {
    const raw = await connection.get(key)
    if (raw) {
      const entry = JSON.parse(raw) as { storedAt: number; data: T }
      const age = Date.now() - Number(entry.storedAt || 0)
      if (age < TTL_MS) return entry.data

      // stale-while-revalidate：过期数据先返回，后台刷新。
      // 这样 TTL 到点的请求不会承担 500 店的全量聚合耗时。
      if (!refreshing.has(key)) {
        const job = Promise.resolve()
          .then(() => loader())
          .then((data) =>
            connection.set(
              key,
              JSON.stringify({ storedAt: Date.now(), data }),
              'EX',
              TTL_SECONDS * 4,
            ),
          )
          .catch(() => undefined)
          .finally(() => refreshing.delete(key))
        refreshing.set(key, job as Promise<void>)
      }
      return entry.data
    }
  } catch {
    // 读失败按未命中处理
  }

  // 冷启动：还没有任何缓存，只能同步算一次
  const data = await loader()
  try {
    await connection.set(
      key,
      JSON.stringify({ storedAt: Date.now(), data }),
      'EX',
      TTL_SECONDS * 4,
    )
  } catch {
    // 写失败不影响本次响应
  }
  return data
}

export function dashboardCacheStats() {
  const ttl = TTL_SECONDS
  return { enabled: Boolean(client()), ttlSeconds: ttl }
}
