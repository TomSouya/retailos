#!/usr/bin/env node
// Redis 掉线降级演练：验证「限流降级」能被指标与告警发现。
//
// 流程：确认初态 store=redis → 停容器 → 请求 3 次（应 store=memory、fallback_active=1、errors+1）
//      → 启动容器 → 等待自动重试（30s）→ 再次请求（应回到 store=redis、fallback_active=0）。
//
// 用法：node scripts/redis-fallback-drill.mjs --base http://127.0.0.1:3100 --container retailos-redis
// 注意：演练期间同机其他实例会一起降级，仅用于本地/准 staging。

import { execFileSync } from 'node:child_process'

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .join(' ')
    .split('--')
    .filter(Boolean)
    .map((chunk) => {
      const [k, ...rest] = chunk.trim().split(/[=\s]+/)
      return [k, rest.join(' ') || 'true']
    }),
)

const BASE = args.base || 'http://127.0.0.1:3100'
const CONTAINER = args.container || 'retailos-redis'
const RETRY_WAIT_MS = Number(args.wait || 35000)

const results = []
const step = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const metric = async (name) => {
  const text = await fetch(`${BASE}/api/metrics`, { signal: AbortSignal.timeout(5000) }).then((r) => r.text())
  const match = new RegExp(`^${name}\\s+([\\d.]+)$`, 'm').exec(text)
  return match ? Number(match[1]) : null
}

const storeOf = async () => {
  const res = await fetch(`${BASE}/api/orders`, { signal: AbortSignal.timeout(8000) })
  return res.headers.get('x-ratelimit-store')
}

const docker = (cmdArgs) => execFileSync('docker', cmdArgs, { encoding: 'utf8' })

// 初态
await fetch(`${BASE}/api/orders`).catch(() => {})
const before = { store: await storeOf(), fallback: await metric('retailos_rate_limit_fallback_active'), errors: await metric('retailos_rate_limit_redis_errors_total') }
step('初态使用 Redis 共享计数', before.store === 'redis' && before.fallback === 0, `store=${before.store} fallback=${before.fallback} errors=${before.errors}`)

let stopped = false
try {
  docker(['stop', CONTAINER])
  stopped = true
  await new Promise((r) => setTimeout(r, 1500))

  for (let i = 0; i < 3; i += 1) await fetch(`${BASE}/api/orders`).catch(() => {})
  const during = {
    store: await storeOf(),
    fallback: await metric('retailos_rate_limit_fallback_active'),
    errors: await metric('retailos_rate_limit_redis_errors_total'),
  }

  step('Redis 停机后降级为内存计数', during.store === 'memory', `store=${during.store}`)
  step('降级指标置 1（RetailOSRateLimitFallback 判据）', during.fallback === 1, `fallback_active=${during.fallback}`)
  step('Redis 失败计数增长', (during.errors ?? 0) > (before.errors ?? 0), `errors ${before.errors} -> ${during.errors}`)
} finally {
  if (stopped) {
    docker(['start', CONTAINER])
    console.log(`已重启 ${CONTAINER}，等待 ${Math.round(RETRY_WAIT_MS / 1000)}s 自动重试…`)
  }
}

await new Promise((r) => setTimeout(r, RETRY_WAIT_MS))
await fetch(`${BASE}/api/orders`).catch(() => {})
const after = { store: await storeOf(), fallback: await metric('retailos_rate_limit_fallback_active') }
step('Redis 恢复后自动切回共享计数', after.store === 'redis' && after.fallback === 0, `store=${after.store} fallback=${after.fallback}`)

const failed = results.filter((r) => !r.ok)
console.log(JSON.stringify({ total: results.length, passed: results.length - failed.length, failed: failed.length }))
if (failed.length) process.exit(1)
console.log('REDIS FALLBACK DRILL PASS')
