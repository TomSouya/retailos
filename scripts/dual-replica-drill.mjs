#!/usr/bin/env node
// 双副本 + 负载均衡演练。两个阶段分开跑，因为「配额打满」会污染后续压测：
//
//   阶段 lb    （实例 RATE_LIMIT_MAX 需足够大）：流量分摊、SSE 不缓冲、指标可聚合、并发 p95
//   阶段 quota （两个实例都要设 RATE_LIMIT_MAX=200）：并发下共享配额是否精确
//
// 用法：
//   node scripts/dual-replica-drill.mjs --phase lb    --lb http://127.0.0.1:18080 \
//     --replicas http://127.0.0.1:3100,http://127.0.0.1:3101 --requests 400 --concurrency 40
//   node scripts/dual-replica-drill.mjs --phase quota --lb http://127.0.0.1:18080 \
//     --replicas http://127.0.0.1:3100,http://127.0.0.1:3101 --limit 200 --requests 400

import net from 'node:net'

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

const LB = (args.lb || 'http://127.0.0.1:18080').replace(/\/$/, '')
const REPLICAS = String(args.replicas || 'http://127.0.0.1:3100,http://127.0.0.1:3101')
  .split(',')
  .map((s) => s.trim().replace(/\/$/, ''))
const PHASE = args.phase || 'lb'
const REQUESTS = Number(args.requests || 400)
const CONCURRENCY = Number(args.concurrency || 40)
const LIMIT = Number(args.limit || 200)
const USERNAME = args.username || 'owner'
const PASSWORD = args.password || 'retailos123'
const REDIS = { host: args['redis-host'] || '127.0.0.1', port: Number(args['redis-port'] || 16379) }

const round = (n) => Math.round(n * 10) / 10
const pct = (sorted, p) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] : 0

// ---------- 最小 RESP 客户端：只为读限流计数，不引入依赖 ----------
function respCommand(...parts) {
  const payload =
    `*${parts.length}\r\n` +
    parts.map((p) => `$${Buffer.byteLength(String(p))}\r\n${p}\r\n`).join('')
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(REDIS, () => sock.write(payload))
    let buf = Buffer.alloc(0)
    const timer = setTimeout(() => {
      sock.destroy()
      reject(new Error('redis timeout'))
    }, 3000)
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d])
      if (buf.includes('\r\n')) {
        clearTimeout(timer)
        sock.end()
        resolve(buf.toString('utf8'))
      }
    })
    sock.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
  })
}

function parseArray(raw) {
  // 够用版：解析 *n 数组，元素为 $len 字符串
  const lines = raw.split('\r\n')
  if (!lines[0].startsWith('*')) return []
  const n = Number(lines[0].slice(1))
  const out = []
  let i = 1
  for (let k = 0; k < n; k++) {
    if (lines[i] && lines[i].startsWith('$')) {
      out.push(lines[i + 1] ?? '')
      i += 2
    } else i += 1
  }
  return out
}

async function rateLimitCounters(method = 'GET') {
  try {
    const keys = parseArray(await respCommand('KEYS', 'retailos:ratelimit:*'))
    let sum = 0
    const detail = []
    for (const key of keys) {
      const raw = await respCommand('GET', key)
      const m = raw.match(/^\$\d+\r\n([^\r]*)/)
      const value = m ? Number(m[1]) : 0
      if (!Number.isFinite(value) || value <= 0) continue
      // 计数键带方法后缀（如 :GET / :POST），只统计被测方法，避免登录请求混进来
      detail.push(`${key}=${value}`)
      if (!method || key.endsWith(`:${method}`)) sum += value
    }
    return { sum, detail, reachable: true }
  } catch (err) {
    return { sum: 0, detail: [], reachable: false, error: String(err).slice(0, 120) }
  }
}

// ---------- HTTP helpers ----------
async function login() {
  const res = await fetch(`${LB}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
  })
  if (!res.ok) throw new Error(`login failed via LB: ${res.status} ${await res.text()}`)
  const json = await res.json()
  return json.token
}

async function burst(url, token, total, concurrency) {
  const statuses = new Map()
  const latencies = []
  const byUpstream = new Map()
  let issued = 0
  const startedAt = Date.now()

  const worker = async () => {
    while (true) {
      const seq = issued++
      if (seq >= total) return
      const t0 = performance.now()
      try {
        const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } })
        await res.arrayBuffer()
        latencies.push(performance.now() - t0)
        const s = res.status
        statuses.set(s, (statuses.get(s) || 0) + 1)
        const up = res.headers.get('x-lb-upstream') || 'unknown'
        byUpstream.set(up, (byUpstream.get(up) || 0) + 1)
      } catch (err) {
        const k = `ERR:${String(err).slice(0, 40)}`
        statuses.set(k, (statuses.get(k) || 0) + 1)
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker))
  const sorted = [...latencies].sort((a, b) => a - b)
  return {
    wallSec: round((Date.now() - startedAt) / 1000),
    rps: round(latencies.length / ((Date.now() - startedAt) / 1000)),
    p50: round(pct(sorted, 50)),
    p95: round(pct(sorted, 95)),
    p99: round(pct(sorted, 99)),
    statuses: Object.fromEntries(statuses),
    byUpstream: Object.fromEntries(byUpstream),
  }
}

// ---------- 阶段 lb ----------
async function phaseLb() {
  const result = { phase: 'lb', lb: LB, replicas: REPLICAS }
  const checks = []
  const token = await login()

  // 1) 两个副本都活着
  for (const r of REPLICAS) {
    const res = await fetch(`${r}/api/health/ready`)
    const body = await res.json().catch(() => ({}))
    checks.push({ name: `replica ready ${r}`, pass: res.ok && body.ok === true, detail: `${res.status} ${JSON.stringify(body).slice(0, 80)}` })
  }

  // 2) 轮询分摊（顺序请求，避免并发噪声）
  const dist = new Map()
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`${LB}/api/orders`, { headers: { authorization: `Bearer ${token}` } })
    await res.arrayBuffer()
    const up = res.headers.get('x-lb-upstream') || 'unknown'
    dist.set(up, (dist.get(up) || 0) + 1)
  }
  const distArr = [...dist.values()]
  const minShare = Math.min(...distArr) / 40
  checks.push({
    name: '轮询分摊（40 次）',
    pass: dist.size === REPLICAS.length && minShare >= 0.3,
    detail: JSON.stringify(Object.fromEntries(dist)),
  })
  result.distribution = Object.fromEntries(dist)

  // 3) 指标可聚合：两边都收到过流量，且 histogram 桶可合并算 p95
  const histograms = []
  for (const r of REPLICAS) {
    const text = await (await fetch(`${r}/api/metrics`)).text()
    const count = Number(text.match(/^retailos_http_request_duration_seconds_count\s+(\S+)/m)?.[1] || 0)
    const buckets = [...text.matchAll(/^retailos_http_request_duration_seconds_bucket\{le="([^"]+)"\}\s+(\S+)/gm)].map((m) => ({
      le: m[1] === '+Inf' ? Infinity : Number(m[1]),
      c: Number(m[2]),
    }))
    histograms.push({ replica: r, count, buckets })
  }
  const anyEmpty = histograms.some((h) => h.count === 0)
  checks.push({ name: '两个副本都观测到流量', pass: !anyEmpty, detail: histograms.map((h) => `${h.replica}=${h.count}`).join(' ') })

  // 合并两个副本的桶，算全局 p95（summary 做不到，histogram 才可以）
  const merged = new Map()
  for (const h of histograms) for (const b of h.buckets) merged.set(b.le, (merged.get(b.le) || 0) + b.c)
  const entries = [...merged.entries()].sort((a, b) => a[0] - b[0])
  const totalCount = entries.length ? entries[entries.length - 1][1] : 0
  let aggP95 = null
  if (totalCount > 0) {
    const target = totalCount * 0.95
    let prev = 0
    for (const [le, c] of entries) {
      if (c >= target) {
        aggP95 = le === Infinity ? prev : le
        break
      }
      prev = le
    }
  }
  result.metrics = { perReplicaCount: histograms.map((h) => h.count), mergedCount: totalCount, aggregatedP95Sec: aggP95 }
  checks.push({
    name: 'histogram 跨实例合并出 p95',
    pass: aggP95 !== null,
    detail: `mergedCount=${totalCount} p95≈${aggP95}s`,
  })

  // 4) SSE 经 LB 不缓冲：首块到达时间应显著早于整体结束
  const sse = []
  for (let i = 0; i < 2; i++) {
    const t0 = performance.now()
    const res = await fetch(`${LB}/api/agent/stream`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ text: '库存最低的三个商品是哪些', history: [], state: { version: 1, threadId: `lb-sse-${i}`, traceId: `lb-sse-${i}` } }),
    })
    if (!res.ok || !res.body) {
      sse.push({ ok: false, status: res.status })
      continue
    }
    const reader = res.body.getReader()
    let first = null
    let chunks = 0
    let bytes = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (first === null) first = performance.now() - t0
      chunks += 1
      bytes += value.length
    }
    sse.push({ ok: true, upstream: res.headers.get('x-lb-upstream'), ttfbMs: round(first ?? -1), chunks, bytes, totalMs: round(performance.now() - t0) })
  }
  result.sse = sse
  const sseOk = sse.every((s) => s.ok && s.chunks > 1 && s.ttfbMs > 0 && s.ttfbMs < s.totalMs)
  checks.push({ name: 'SSE 经 LB 逐块到达', pass: sseOk, detail: sse.map((s) => `ttfb=${s.ttfbMs}ms chunks=${s.chunks} total=${s.totalMs}ms`).join(' | ') })

  // 5) 并发压测
  const load = await burst(`${LB}/api/orders?page=1&pageSize=20`, token, REQUESTS, CONCURRENCY)
  result.load = load
  const errs = Object.entries(load.statuses).filter(([k]) => k !== '200' && k !== '201').reduce((a, [, v]) => a + v, 0)
  checks.push({ name: `并发 ${CONCURRENCY} × ${REQUESTS} 请求`, pass: errs === 0, detail: `p50=${load.p50} p95=${load.p95} p99=${load.p99} rps=${load.rps} status=${JSON.stringify(load.statuses)}` })
  checks.push({ name: '压测流量同样分摊', pass: Object.keys(load.byUpstream).length === REPLICAS.length, detail: JSON.stringify(load.byUpstream) })

  result.checks = checks
  result.passed = checks.filter((c) => c.pass).length
  result.failed = checks.filter((c) => !c.pass).map((c) => c.name)
  return result
}

// ---------- 阶段 quota ----------
async function phaseQuota() {
  const result = { phase: 'quota', lb: LB, limitPerWindow: LIMIT, requests: REQUESTS }
  const checks = []

  if (args.flush !== undefined) {
    const keys = parseArray(await respCommand('KEYS', 'retailos:ratelimit:*'))
    for (const key of keys) await respCommand('DEL', key)
    result.flushed = keys.length
  }

  const before = await rateLimitCounters('GET')
  const token = await login() // POST，计数落在另一个 key 上，不影响 GET 配额

  const load = await burst(`${LB}/api/orders?page=1&pageSize=20`, token, REQUESTS, CONCURRENCY)
  const allowed = Number(load.statuses['200'] || 0) + Number(load.statuses['201'] || 0)
  const limited = Number(load.statuses['429'] || 0)
  const after = await rateLimitCounters('GET')

  result.statuses = load.statuses
  result.allowed = allowed
  result.limited = limited
  result.byUpstream = load.byUpstream
  result.counterBefore = before.sum
  result.counterAfter = after.sum
  result.counterDetail = after.detail.slice(0, 6)

  // 并发下允许极小竞态误差（每个实例一次 READ-MODIFY-WRITE 之间）
  const tolerance = REPLICAS.length * 2
  checks.push({
    name: `放行数≈单窗口配额 ${LIMIT}（不是 ${LIMIT * REPLICAS.length}）`,
    pass: allowed <= LIMIT + tolerance && allowed >= LIMIT - tolerance,
    detail: `allowed=${allowed} limited=${limited}`,
  })
  checks.push({
    name: '两个副本都参与限流',
    pass: Object.keys(load.byUpstream).length === REPLICAS.length,
    detail: JSON.stringify(load.byUpstream),
  })
  checks.push({
    name: '每个 GET 都被计数（共享同一个计数器）',
    pass: after.sum - before.sum === REQUESTS,
    detail: `counter ${before.sum} → ${after.sum}（增量 ${after.sum - before.sum}，请求 ${REQUESTS}）`,
  })

  result.checks = checks
  result.passed = checks.filter((c) => c.pass).length
  result.failed = checks.filter((c) => !c.pass).map((c) => c.name)
  return result
}

const out = PHASE === 'quota' ? await phaseQuota() : await phaseLb()
console.log(JSON.stringify(out, null, 2))
console.log(
  `\nDRILL ${out.passed}/${out.checks.length} ${out.failed.length ? 'FAILED: ' + out.failed.join('; ') : 'PASS'}`,
)
process.exit(out.failed.length ? 1 : 0)
