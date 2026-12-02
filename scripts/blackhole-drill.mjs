#!/usr/bin/env node
// 「黑洞型」数据库故障演练：验证监控在请求挂起、没有 5xx 的情况下仍然有效。
//
// 注入方式：容器内 iptables 丢弃/拒绝到 3306 的出站包（默认 icmp-port-unreachable，
// 与「网络静默丢包」等效：连接既不建立也不立即报错）。
//
// 验证点：
//   1. 故障期间 /api/metrics 仍然可抓（修复前会被同步查库拖死，实测超时）；
//   2. retailos_db_up 变 0，retailos_db_health_age_seconds 变大；
//   3. /api/health/ready 在有限时间内返回 503（不再挂起）→ blackbox 的 probe_success=0 可触发告警；
//   4. retailos_http_inflight_requests 明显升高（请求进入后不结束）；
//   5. 恢复后 db_up 回 1、在飞请求回落。
//
// 用法：node scripts/blackhole-drill.mjs --base http://127.0.0.1:13001 --container retailos-staging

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
const HANGING = Number(args.hanging || 26)
const INFLIGHT_THRESHOLD = Number(args.threshold || 20)
const REJECT = args.reject || 'icmp-port-unreachable'

const docker = (cmdArgs) => execFileSync('docker', ['exec', CONTAINER, ...cmdArgs], { encoding: 'utf8' })
const block = () =>
  docker(['iptables', '-A', 'OUTPUT', '-p', 'tcp', '--dport', '3306', '-j', 'REJECT', '--reject-with', REJECT])
const unblock = () =>
  docker(['iptables', '-D', 'OUTPUT', '-p', 'tcp', '--dport', '3306', '-j', 'REJECT', '--reject-with', REJECT])

const results = []
const step = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

async function scrape(timeoutMs = 5000) {
  const started = Date.now()
  const res = await fetch(`${BASE}/api/metrics`, { signal: AbortSignal.timeout(timeoutMs) })
  const text = await res.text()
  return { status: res.status, ms: Date.now() - started, text }
}

function pick(text, name) {
  const match = new RegExp(`^${name}\\s+([\\d.]+)$`, 'm').exec(text)
  return match ? Number(match[1]) : null
}

const login = async () => {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'retailos123' }),
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) throw new Error(`登录失败 ${res.status}`)
  return (await res.json()).token
}

const token = await login()

const baseline = await scrape()
step(
  '基线：指标可抓取且数据库可用',
  baseline.status === 200 && pick(baseline.text, 'retailos_db_up') === 1,
  `http=${baseline.status} ${baseline.ms}ms db_up=${pick(baseline.text, 'retailos_db_up')}`,
)

let blocked = false
const cleanup = () => {
  if (!blocked) return
  try {
    unblock()
    blocked = false
    console.log('已移除 iptables 规则')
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

// 30 秒仍不结束的请求视为「挂起」，演练结束时统一 abort
const controllers = []
let hanging = 0
try {
  block()
  blocked = true
  await new Promise((r) => setTimeout(r, 1000))

  for (let i = 0; i < HANGING; i += 1) {
    const controller = new AbortController()
    controllers.push(controller)
    hanging += 1
    fetch(`${BASE}/api/orders?page=1&pageSize=20`, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    }).catch(() => {})
  }

  // 给挂起请求足够时间进入「在飞」状态，并让后台探活至少失败一轮
  await new Promise((r) => setTimeout(r, 9000))

  const during = await scrape(5000).catch((error) => ({ status: 0, ms: 0, error }))
  const dbUp = during.status === 200 ? pick(during.text, 'retailos_db_up') : null
  const inflight = during.status === 200 ? pick(during.text, 'retailos_http_inflight_requests') : null
  const age = during.status === 200 ? pick(during.text, 'retailos_db_health_age_seconds') : null

  step(
    '故障期指标仍可抓取（不再被数据库拖死）',
    during.status === 200 && during.ms < 3000,
    `http=${during.status} ${during.ms}ms`,
  )
  step('retailos_db_up 变为 0', dbUp === 0, `db_up=${dbUp}`)
  step('retailos_db_health_age_seconds 增大', (age ?? 0) >= 5, `age=${age}s`)
  step(
    `在飞请求数超过 ${INFLIGHT_THRESHOLD}（RetailOSRequestsStuck 判据）`,
    (inflight ?? 0) > INFLIGHT_THRESHOLD,
    `inflight=${inflight}`,
  )

  const readyStarted = Date.now()
  const ready = await fetch(`${BASE}/api/health/ready`, { signal: AbortSignal.timeout(8000) }).catch(
    (error) => ({ status: error?.name === 'TimeoutError' ? 'TIMEOUT' : 0 }),
  )
  const readyMs = Date.now() - readyStarted
  step(
    '就绪探针在有限时间内返回 503（probe_success 才能变 0）',
    ready.status === 503 && readyMs < 6000,
    `ready=${ready.status} ${readyMs}ms`,
  )
} finally {
  cleanup()
  for (const controller of controllers) controller.abort()
}

let recovered = false
let finalInFlight = null
for (let i = 0; i < 40; i += 1) {
  const res = await scrape(5000).catch(() => null)
  if (res && res.status === 200 && pick(res.text, 'retailos_db_up') === 1) {
    recovered = true
    finalInFlight = pick(res.text, 'retailos_http_inflight_requests')
    break
  }
  await new Promise((r) => setTimeout(r, 1000))
}
step('恢复后 db_up 回到 1', recovered, recovered ? `inflight=${finalInFlight}` : '仍不可用')

if (recovered) {
  await new Promise((r) => setTimeout(r, 2500))
  const res = await scrape(5000).catch(() => null)
  const drained = res && res.status === 200 ? pick(res.text, 'retailos_http_inflight_requests') : null
  step(
    '恢复后在飞请求回落',
    (drained ?? 999) < INFLIGHT_THRESHOLD,
    `inflight=${drained}`,
  )
}

const failed = results.filter((r) => !r.ok)
console.log(
  JSON.stringify({
    hangingRequests: hanging,
    inflightThreshold: INFLIGHT_THRESHOLD,
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
  }),
)
if (failed.length) process.exit(1)
console.log('BLACKHOLE DRILL PASS')
