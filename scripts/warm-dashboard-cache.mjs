// 部署后预热驾驶舱缓存：避免首个用户承担 500 店规模下的全量聚合。
// 用法：node scripts/warm-dashboard-cache.mjs [--base http://127.0.0.1:8080]
const base = (
  process.argv.find((arg) => arg.startsWith('--base='))?.split('=')[1] ||
  process.env.E2E_BASE_URL ||
  'http://127.0.0.1:8080'
).replace(/\/$/, '')

const username = process.env.WARM_USERNAME || 'owner'
const password = process.env.WARM_PASSWORD || 'retailos123'
const ranges = (process.env.WARM_RANGES || 'week,month,30d,year').split(',')

const login = await fetch(`${base}/api/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username, password }),
})
if (!login.ok) throw new Error(`登录失败：${login.status}`)
const token = (await login.json()).token
const headers = { Authorization: `Bearer ${token}` }

for (const range of ranges) {
  const started = performance.now()
  const response = await fetch(`${base}/api/dashboard?range=${range}`, { headers })
  if (!response.ok) throw new Error(`${range} 预热失败：${response.status}`)
  console.log(`${range.padEnd(6)} ${Math.round(performance.now() - started)} ms`)
}

console.log(`CACHE_WARMED（${ranges.length} 个视图）`)
