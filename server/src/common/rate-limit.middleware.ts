// 限流中间件：固定窗口，按 IP + 方法计数。
//
// 多实例部署时计数必须共享，否则每台机器各自放行 → 总配额被放大。
// 因此优先使用 Redis（REDIS_URL），未配置或连接失败时退回进程内内存，
// 保证单机开发与 Redis 故障降级都能继续服务。
import type { NextFunction, Request, Response } from 'express'
import Redis from 'ioredis'
import { log } from './logger'
import { recordRateLimitRedisError, setRateLimitStore } from './metrics'

type Bucket = { count: number; resetAt: number }
type Hit = { count: number; resetAt: number; store: 'redis' | 'memory' }

const buckets = new Map<string, Bucket>()
let windowMs = 60_000
let maxRequests = 1200
let loaded = false

let redis: Redis | null = null
let redisUnavailable = false
// 降级后每隔一段时间重试一次，Redis 恢复后能自动切回共享计数
const REDIS_RETRY_MS = 30_000
let redisRetryAt = 0

function loadConfig() {
  if (loaded) return
  loaded = true
  const windowValue = Number(process.env.RATE_LIMIT_WINDOW_MS)
  const maxValue = Number(process.env.RATE_LIMIT_MAX)
  if (Number.isFinite(windowValue) && windowValue >= 1000) windowMs = windowValue
  if (Number.isFinite(maxValue) && maxValue > 0) maxRequests = maxValue
}

function client(): Redis | null {
  if (redisUnavailable) {
    if (Date.now() < redisRetryAt) return null
    // 到点重试：丢弃旧连接，重新建立
    redisUnavailable = false
    if (redis) {
      redis.disconnect()
      redis = null
    }
  }
  const url = String(process.env.REDIS_URL || '').trim()
  if (!url) {
    redisUnavailable = true
    return null
  }
  if (redis) return redis
  try {
    redis = new Redis(url, {
      lazyConnect: false,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: true,
      connectTimeout: 2000,
      retryStrategy: (times: number) => Math.min(times * 200, 2000),
    })
    redis.on('error', (error) => {
      // 只记录一次，避免刷屏；后续请求自动走内存降级
      if (!redisUnavailable) {
        redisUnavailable = true
        redisRetryAt = Date.now() + REDIS_RETRY_MS
        recordRateLimitRedisError()
        log('warn', 'rate_limit_redis_unavailable', {
          message: error instanceof Error ? error.message : String(error),
        })
      }
    })
    return redis
  } catch (error) {
    redisUnavailable = true
    log('warn', 'rate_limit_redis_init_failed', {
      message: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

function clientKey(req: Request) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown'
  return `${ip}:${req.method}`
}

async function hitRedis(redisClient: Redis, key: string): Promise<Hit> {
  const namespaced = `retailos:ratelimit:${key}`
  const results = await redisClient.multi().incr(namespaced).pttl(namespaced).exec()
  const count = Number(results?.[0]?.[1] ?? 0)
  const ttl = Number(results?.[1]?.[1] ?? -1)
  if (!Number.isFinite(ttl) || ttl < 0) {
    await redisClient.pexpire(namespaced, windowMs)
    return { count, resetAt: Date.now() + windowMs, store: 'redis' }
  }
  return { count, resetAt: Date.now() + ttl, store: 'redis' }
}

function hitMemory(key: string, now: number): Hit {
  let bucket = buckets.get(key)
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs }
    buckets.set(key, bucket)
  }
  bucket.count += 1
  return { count: bucket.count, resetAt: bucket.resetAt, store: 'memory' }
}

async function hit(key: string): Promise<Hit> {
  const redisClient = client()
  if (redisClient) {
    try {
      return await hitRedis(redisClient, key)
    } catch (error) {
      if (!redisUnavailable) {
        redisUnavailable = true
        redisRetryAt = Date.now() + REDIS_RETRY_MS
        recordRateLimitRedisError()
        log('warn', 'rate_limit_redis_failed_fallback', {
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
  return hitMemory(key, Date.now())
}

export async function rateLimit(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  loadConfig()
  // 探针与指标不参与限流：否则流量高峰会把监控自己限成 429，等于自瞎
  if (
    req.path === '/api/health' ||
    req.path.startsWith('/api/health/') ||
    req.path === '/api/metrics'
  ) {
    return next()
  }

  try {
    const result = await hit(clientKey(req))
    setRateLimitStore(result.store)
    const remaining = Math.max(maxRequests - result.count, 0)
    res.setHeader('X-RateLimit-Limit', String(maxRequests))
    res.setHeader('X-RateLimit-Remaining', String(remaining))
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(result.resetAt / 1000)))
    res.setHeader('X-RateLimit-Store', result.store)

    if (result.count > maxRequests) {
      const retryAfter = Math.max(
        Math.ceil((result.resetAt - Date.now()) / 1000),
        1,
      )
      res.setHeader('Retry-After', String(retryAfter))
      res.status(429).json({
        statusCode: 429,
        message: '请求过于频繁，请稍后重试',
        retryAfter,
      })
      return
    }
    return next()
  } catch (error) {
    return next(error)
  }
}

// 定期清理过期桶，避免内存随 IP 数增长（Redis 模式下这些桶不会被使用）。
setInterval(() => {
  const now = Date.now()
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key)
  }
}, 60_000).unref()
