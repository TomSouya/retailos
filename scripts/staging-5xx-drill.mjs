#!/usr/bin/env node
// 5xx 故障注入演练（只影响准 staging 容器，不动宿主机 MySQL 与其他进程）
//
// 流程：容器内 iptables REJECT 出站 3306 → 数据库连接失败 → 业务接口报错；
// 采集故障期状态码分布与就绪探针，恢复后读取累计指标计算 5xx 占比，
// 再按 deploy/alerts.example.yml 阈值判断告警是否应触发。
//
// 为什么恢复后才读指标：数据库不可用时 /api/metrics 自身也会被阻塞，故障期快照会超时。
// 计数器是累计值，恢复后读取仍能算出本次窗口增量。
//
// 用法：
//   node scripts/staging-5xx-drill.mjs --base http://127.0.0.1:13001 --container retailos-staging
//   node scripts/staging-5xx-drill.mjs --reject tcp-reset --requests 12 --timeout 20000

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

const BASE = args.base || 'http://127.0.0.1:13001'
const CONTAINER = args.container || 'retailos-staging'
const REQUESTS = Number(args.requests || 12)
const CONCURRENCY = Number(args.concurrency || 4)
const REQUEST_TIMEOUT = Number(args.timeout || 20000)
const REJECT = args.reject || 'tcp-reset'
const RATE_5XX = 0.02
const BURST_5XX = 5

const docker = (cmdArgs) => execFileSync('docker', ['exec', CONTAINER, ...cmdArgs], { encoding: 'utf8' })
const block = () =>
  docker(['iptables', '-A', 'OUTPUT', '-p', 'tcp', '--dport', '3306', '-j', 'REJECT', '--reject-with', REJECT])
const unblock = () =>
  docker(['iptables', '-D', 'OUTPUT', '-p', 'tcp', '--dport', '3306', '-j', 'REJECT', '--reject-with', REJECT])

const timedFetch = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT) })

async function login() {
  const res = await timedFetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'retailos123' }),
  })
  if (!res.ok) throw new Error(`登录失败 ${res.status}（演练前服务应可用）`)
  return (await res.json()).token
}

function parseMetrics(text) {
  const out = { total: 0, fivexx: 0, byStatus: {} }
  for (const line of text.split('\n')) {
    const m = /^retailos_http_requests_total\{method="([A-Z]+)",status="(\d+)"\}\s+([\d.]+)$/.exec(line)
    if (!m) continue
    const value = Number(m[3])
    out.total += value
    out.byStatus[m[2]] = (out.byStatus[m[2]] || 0) + value
    if (m[2].startsWith('5')) out.fivexx += value
  }
  return out
}

const snapshot = async () => parseMetrics(await timedFetch(`${BASE}/api/metrics`).then((r) => r.text()))

const results = []
const step = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const token = await login()
const before = await snapshot()
const healthBefore = await timedFetch(`${BASE}/api/health/ready`).catch(() => ({ status: 'TIMEOUT' }))
step('注入前服务就绪', healthBefore.status === 200, `ready=${healthBefore.status}`)

let blocked = false
const cleanup = () => {
  if (!blocked) return
  try {
    unblock()
    blocked = false
    console.log('已移除 iptables 规则，出站 3306 恢复')
  } catch (error) {
    console.error(`移除规则失败，请手动清理：docker exec ${CONTAINER} iptables -D OUTPUT -p tcp --dport 3306 -j REJECT --reject-with ${REJECT}`)
    console.error(String(error).slice(0, 200))
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    cleanup()
    process.exit(130)
  })
}

const statuses = []
let readyDuring = 'TIMEOUT'

try {
  block()
  blocked = true
  await new Promise((r) => setTimeout(r, 1200))

  let issued = 0
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (issued < REQUESTS) {
        issued += 1
        try {
          const res = await timedFetch(`${BASE}/api/orders?page=1&pageSize=20`, {
            headers: { authorization: `Bearer ${token}` },
          })
          await res.arrayBuffer()
          statuses.push(res.status)
        } catch (error) {
          statuses.push(String(error?.name) === 'TimeoutError' ? 'TIMEOUT' : 'CONNERR')
        }
      }
    }),
  )

  readyDuring = (await timedFetch(`${BASE}/api/health/ready`).catch(() => ({ status: 'TIMEOUT' }))).status
} finally {
  cleanup()
}

let recovered = false
for (let i = 0; i < 40; i += 1) {
  const res = await timedFetch(`${BASE}/api/health/ready`).catch(() => null)
  if (res && res.status === 200) {
    recovered = true
    break
  }
  await new Promise((r) => setTimeout(r, 1000))
}

const counts = statuses.reduce((acc, s) => {
  acc[s] = (acc[s] || 0) + 1
  return acc
}, {})
const fivexx = statuses.filter((s) => typeof s === 'number' && s >= 500).length
const timeouts = statuses.filter((s) => s === 'TIMEOUT').length

const after = await snapshot()
const delta = { total: after.total - before.total, fivexx: after.fivexx - before.fivexx }
const rate = delta.total ? delta.fivexx / delta.total : 0

step('数据库不可用时业务接口报错', fivexx > 0 || timeouts > 0, `状态分布 ${JSON.stringify(counts)}`)
step('就绪探针在故障期不可用', readyDuring === 503 || readyDuring === 'TIMEOUT', `ready=${readyDuring}`)
step('恢复后就绪探针回 200', recovered, recovered ? '200' : '仍不可用')
step('5xx 指标计数增长', delta.fivexx > 0, `Δ5xx=${delta.fivexx} / Δtotal=${delta.total}（含恢复期流量）`)
step('RetailOSHigh5xxRate（>2%）应按阈值触发', rate > RATE_5XX, `占比 ${(rate * 100).toFixed(2)}%`)
step('RetailOS5xxBurst（5 分钟新增 >5）应按阈值触发', delta.fivexx > BURST_5XX, `Δ5xx=${delta.fivexx}`)

const failed = results.filter((r) => !r.ok)
console.log(
  JSON.stringify({
    statuses: counts,
    fivexx,
    timeouts,
    readyDuring,
    metricDelta: delta,
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
  }),
)

if (fivexx === 0 && timeouts > 0) {
  console.log('注意：本次故障表现为请求超时而非 5xx，说明存在告警盲区（见结论）')
}
if (failed.length) process.exit(1)
console.log('STAGING 5XX DRILL PASS')
