// 驾驶舱数字基线：把 4 个口径（今日 / 本周 / 本月 / 本年）的关键指标落成可比对的文件。
// range 语义改成「自然周期至今」后，旧截图与旧数字全部失效，需要这份基线作为新起点。
//
// 用法：node scripts/dashboard-baseline.mjs [--base http://127.0.0.1:3100] [--user owner]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')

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

const base = (args.base || 'http://127.0.0.1:3100').replace(/\/$/, '')
const username = args.user || 'owner'
const password = args.password || 'retailos123'
const year = new Date().getFullYear()

const login = await fetch(`${base}/api/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username, password }),
})
if (!login.ok) throw new Error(`login failed ${login.status}`)
const token = (await login.json()).token

const targets = [
  { id: 'today', query: 'range=today', label: '今日' },
  { id: 'week', query: 'range=week', label: '本周（周一起）' },
  { id: 'month', query: 'range=month', label: '本月（1 日起）' },
  { id: 'year', query: `year=${year}`, label: `${year} 年（按月）` },
]

const rows = []
const raw = {}

for (const target of targets) {
  const res = await fetch(`${base}/api/dashboard?${target.query}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new Error(`${target.id} -> ${res.status}`)
  const data = await res.json()
  raw[target.id] = data
  rows.push({
    id: target.id,
    label: data.rangeLabel || target.label,
    start: data.period?.start || '',
    granularity: data.period?.granularity || '',
    dataStart: data.dataStart || '',
    sales: data.kpis?.sales ?? 0,
    orders: data.kpis?.orders ?? 0,
    aov: data.kpis?.aov ?? 0,
    grossProfit: data.kpis?.grossProfit ?? 0,
    grossMargin: data.kpis?.grossMargin ?? 0,
    memberShare: data.kpis?.memberShare ?? 0,
    salesDelta: data.kpis?.salesDelta ?? null,
    trendPoints: data.trend?.labels?.length ?? 0,
    buckets: (data.trend?.labels || []).map((label, index) => ({
      label,
      sales: data.trend?.sales?.[index] ?? 0,
    })),
  })
}

const stamp = new Date()
  .toISOString()
  .replace(/[:.]/g, '-')
  .slice(0, 19)
const outDir = path.join(root, 'reports', 'dashboard-baseline')
fs.mkdirSync(outDir, { recursive: true })

fs.writeFileSync(
  path.join(outDir, `${stamp}.json`),
  JSON.stringify({ capturedAt: stamp, base, rows, raw }, null, 2),
)

const money = (value) =>
  `¥${Number(value || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const pct = (value) => (value === null || value === undefined ? '—' : `${Number(value).toFixed(2)}%`)

const lines = [
  `# 驾驶舱数字基线 ${stamp}`,
  '',
  `- 后端：${base}`,
  `- 账号：${username}`,
  '- 口径：range 为「自然周期至今」（今日 / 本周一至今 / 本月 1 日至今），year 为自然年按月。',
  '',
  '| 口径 | 窗口起点 | 粒度 | 数据起点 | 销售额 | 订单量 | 客单价 | 毛利额 | 毛利率 | 会员占比 | 环比 | 趋势点数 |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ...rows.map(
    (row) =>
      `| ${row.label} | ${row.start} | ${row.granularity} | ${row.dataStart} | ${money(row.sales)} | ${row.orders} | ${money(row.aov)} | ${money(row.grossProfit)} | ${pct(row.grossMargin)} | ${pct(row.memberShare)} | ${pct(row.salesDelta)} | ${row.trendPoints} |`,
  ),
  '',
  '## 分桶明细',
  '',
  ...rows.flatMap((row) => [
    `### ${row.label}`,
    '',
    row.buckets.length
      ? row.buckets.map((bucket) => `- ${bucket.label}：${money(bucket.sales)}`).join('\n')
      : '- 无数据',
    '',
  ]),
]

fs.writeFileSync(path.join(outDir, `${stamp}-summary.md`), lines.join('\n'))
console.log(lines.slice(6, 6 + rows.length + 2).join('\n'))
console.log(`\nBASELINE_WRITTEN reports/dashboard-baseline/${stamp}-summary.md`)
