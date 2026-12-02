// 告警演练：用真实流量推动 /api/metrics，按 deploy/alerts.example.yml 的阈值判断是否应触发。
// 覆盖三条可主动构造的规则：慢请求（平均耗时）、前端错误激增、5xx 比例（以状态码序列存在性验证）。
// 用法：node scripts/alert-drill.mjs
const base = process.env.SERVER_BASE_URL || 'http://127.0.0.1:3000'

const SLOW_AVG_SECONDS = 0.8 // RetailOSSlowRequests
const CLIENT_ERROR_COUNT = 10 // RetailOSClientErrorSpike
const RATE_5XX = 0.02 // RetailOSHigh5xxRate

async function login(username = 'owner', password = 'retailos123') {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  return (await res.json()).token
}

function parseMetrics(text) {
  const out = { total: 0, total5xx: 0, durationSum: 0, durationCount: 0, clientErrors: 0, statuses: {} }
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue
    const match = /^([a-zA-Z0-9_]+)(\{[^}]*\})?\s+([\d.eE+-]+)$/.exec(line)
    if (!match) continue
    const [, name, labels, raw] = match
    const value = Number(raw)
    if (name === 'retailos_http_requests_total') {
      const status = /status="(\d+)"/.exec(labels || '')?.[1]
      out.total += value
      out.statuses[status] = (out.statuses[status] || 0) + value
      if (status && status.startsWith('5')) out.total5xx += value
    } else if (name === 'retailos_http_request_duration_seconds_sum') out.durationSum += value
    else if (name === 'retailos_http_request_duration_seconds_count') out.durationCount += value
    else if (name === 'retailos_client_errors_total') out.clientErrors += value
  }
  return out
}

const snapshot = async () => parseMetrics(await fetch(`${base}/api/metrics`).then((r) => r.text()))

const token = await login()
const auth = { authorization: `Bearer ${token}` }
const before = await snapshot()

// 1) 慢请求：并发打驾驶舱 + Agent SSE（单次约 3s，含模拟工具耗时）
const dashboardTargets = 30
const agentTargets = 12
let slowIssued = 0
let agentIssued = 0

const agentRun = async () => {
  const res = await fetch(`${base}/api/agent/stream`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({
      text: '本月销售额是多少',
      history: [],
      state: { version: 1, threadId: 'alert-drill', traceId: 'alert-drill' },
    }),
  })
  await res.text()
}

await Promise.all([
  ...Array.from({ length: 30 }, async () => {
    while (slowIssued < dashboardTargets) {
      slowIssued += 1
      await fetch(`${base}/api/dashboard?range=90d`, { headers: auth }).then((r) => r.arrayBuffer())
    }
  }),
  ...Array.from({ length: 4 }, async () => {
    while (agentIssued < agentTargets) {
      agentIssued += 1
      await agentRun()
    }
  }),
])

// 2) 前端错误激增：上报 12 条
for (let i = 0; i < 12; i += 1) {
  await fetch(`${base}/api/client-errors`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: `alert-drill-${i}`, route: '/orders' }),
  })
}

const after = await snapshot()

const delta = {
  total: after.total - before.total,
  total5xx: after.total5xx - before.total5xx,
  durationSum: after.durationSum - before.durationSum,
  durationCount: after.durationCount - before.durationCount,
  clientErrors: after.clientErrors - before.clientErrors,
}
const avgSeconds = delta.durationCount ? delta.durationSum / delta.durationCount : 0
const rate5xx = delta.total ? delta.total5xx / delta.total : 0

const rows = [
  {
    rule: 'RetailOSSlowRequests（平均耗时 > 800ms 持续 10m）',
    observed: `${avgSeconds.toFixed(3)}s`,
    expectFire: avgSeconds > SLOW_AVG_SECONDS,
  },
  {
    rule: 'RetailOSClientErrorSpike（10m 内前端错误 > 10）',
    observed: `${delta.clientErrors} 条`,
    expectFire: delta.clientErrors > CLIENT_ERROR_COUNT,
  },
  {
    rule: 'RetailOSHigh5xxRate（5xx 占比 > 2%）',
    observed: `${(rate5xx * 100).toFixed(2)}%（${delta.total5xx}/${delta.total}）`,
    expectFire: rate5xx > RATE_5XX,
  },
]

console.log(JSON.stringify({ delta, avgSeconds: Number(avgSeconds.toFixed(3)), rate5xx: Number(rate5xx.toFixed(4)) }))
for (const row of rows) console.log(`${row.expectFire ? 'WOULD FIRE' : 'SILENT    '} ${row.rule} — 实测 ${row.observed}`)

const hasStatusLabel = Object.keys(after.statuses).every((key) => key !== 'undefined')
console.log(
  `${hasStatusLabel ? 'PASS' : 'FAIL'} 指标按 status 标签分组（5xx 选择器 status=~"5.." 可用），当前分组：${Object.keys(after.statuses).sort().join(',')}`,
)

const ok = rows[0].expectFire && rows[1].expectFire && hasStatusLabel
if (!ok) process.exit(1)
