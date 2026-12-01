#!/usr/bin/env node
// 容量基线压测：订单分页 / 库存 / 驾驶舱 / Agent SSE
//
// 零依赖（Node 22 内置 fetch），闭环保守并发模型：
//   N 个 worker 循环发请求，直到达到总请求数上限或时长为 0，记录每次耗时。
//
// 用法：
//   node scripts/load-test.mjs --scenario all --concurrency 20 --requests 400
//   node scripts/load-test.mjs --scenario agent --concurrency 4 --requests 40
//
// 说明：单实例本地 MySQL，结果用于相对基线，不等同生产容量结论。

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

const BASE = args.base || process.env.LOAD_BASE || 'http://127.0.0.1:3000'
const USERNAME = args.username || 'owner'
const PASSWORD = args.password || 'retailos123'
const CONCURRENCY = Number(args.concurrency || 20)
const REQUESTS = Number(args.requests || 400)
const SCENARIO = args.scenario || 'all'
const TIMEOUT_MS = Number(args.timeout || 30000)

const percentile = (sorted, p) => {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

const round = (n) => Math.round(n * 10) / 10

async function login() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
  })
  if (!res.ok) throw new Error(`login failed: ${res.status}`)
  const json = await res.json()
  return json.token
}

function summarize(name, latencies, errors, wallMs, extra = {}) {
  const sorted = [...latencies].sort((a, b) => a - b)
  const total = latencies.length + errors.length
  return {
    scenario: name,
    requests: total,
    ok: latencies.length,
    errors: errors.length,
    errorRate: total ? round((errors.length / total) * 100) : 0,
    wallSec: round(wallMs / 1000),
    rps: wallMs ? round(latencies.length / (wallMs / 1000)) : 0,
    p50: round(percentile(sorted, 50)),
    p90: round(percentile(sorted, 90)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    max: round(sorted[sorted.length - 1] || 0),
    ...extra,
  }
}

async function closedLoop(name, url, token, headers = {}) {
  const latencies = []
  const errors = []
  let issued = 0
  const startedAt = Date.now()

  const worker = async () => {
    while (true) {
      const seq = issued++
      if (seq >= REQUESTS) return
      const t0 = performance.now()
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
        const res = await fetch(url, {
          headers: { authorization: `Bearer ${token}`, ...headers },
          signal: controller.signal,
        })
        const body = await res.arrayBuffer()
        clearTimeout(timer)
        if (!res.ok) {
          errors.push({ status: res.status, body: Buffer.from(body).toString('utf8').slice(0, 120) })
        } else {
          latencies.push(performance.now() - t0)
        }
      } catch (err) {
        errors.push({ status: 'ERR', body: String(err).slice(0, 120) })
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker))
  return summarize(name, latencies, errors, Date.now() - startedAt)
}

async function agentSse(token, text) {
  const latencies = []
  const errors = []
  const ttfb = []
  let events = 0
  let finished = 0
  let issued = 0
  const startedAt = Date.now()

  const worker = async () => {
    while (true) {
      const seq = issued++
      if (seq >= REQUESTS) return
      const t0 = performance.now()
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
        const res = await fetch(`${BASE}/api/agent/stream`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'text/event-stream',
          },
          body: JSON.stringify({
            text,
            history: [],
            state: { version: 1, threadId: `load-${seq}`, traceId: `load-${seq}` },
          }),
          signal: controller.signal,
        })
        if (!res.ok) {
          errors.push({ status: res.status })
          clearTimeout(timer)
          continue
        }
        const reader = res.body.getReader()
        let first = true
        let localEvents = 0
        let localDone = false
        const decoder = new TextDecoder()
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          if (first) {
            ttfb.push(performance.now() - t0)
            first = false
          }
          const chunk = decoder.decode(value, { stream: true })
          localEvents += (chunk.match(/event:/g) || []).length
          if (chunk.includes('RUN_FINISHED')) localDone = true
        }
        clearTimeout(timer)
        events += localEvents
        if (localDone) finished += 1
        latencies.push(performance.now() - t0)
      } catch (err) {
        errors.push({ status: 'ERR', body: String(err).slice(0, 120) })
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker))
  const sortedTtfb = [...ttfb].sort((a, b) => a - b)
  return summarize('agent-sse', latencies, errors, Date.now() - startedAt, {
    ttfbP50: round(percentile(sortedTtfb, 50)),
    ttfbP95: round(percentile(sortedTtfb, 95)),
    avgEventsPerRun: latencies.length ? round(events / latencies.length) : 0,
    runFinished: finished,
  })
}

const scenarios = {
  orders: (token) => closedLoop('orders-pagination', `${BASE}/api/orders?page=1&pageSize=20`, token),
  inventory: (token) => closedLoop('inventory-list', `${BASE}/api/inventory`, token),
  dashboard: (token) => closedLoop('dashboard', `${BASE}/api/dashboard?range=30d`, token),
  agent: (token) => agentSse(token, '本月销售额是多少'),
}

const main = async () => {
  const token = await login()
  const picks = SCENARIO === 'all' ? Object.keys(scenarios) : SCENARIO.split(',')
  const results = []
  for (const name of picks) {
    if (!scenarios[name]) throw new Error(`unknown scenario: ${name}`)
    process.stderr.write(`running ${name} (c=${CONCURRENCY}, n=${REQUESTS})...\n`)
    results.push(await scenarios[name](token))
  }
  console.log(
    JSON.stringify(
      { base: BASE, concurrency: CONCURRENCY, requestsPerScenario: REQUESTS, results },
      null,
      2,
    ),
  )
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
