// 补充安全探针（在 security-check.mjs 的 14 项之外）：
// 越权 IDOR、列表范围参数绕过、退款金额篡改、JWT alg=none、Agent 数据范围、SSE 注入回显。
// 全部只读或产生 400/403，不写入业务数据。
const base = process.env.SERVER_BASE_URL || 'http://127.0.0.1:3000'

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

async function login(username, password = 'retailos123') {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  if (!res.ok) throw new Error(`login ${username} ${res.status}`)
  return (await res.json()).token
}

const auth = (token) => ({ authorization: `Bearer ${token}` })

const owner = await login('owner')
const store = await login('store')

// 找一张非 S001 的订单用于越权探测
const otherStoreOrders = await fetch(`${base}/api/orders?storeId=S004&pageSize=1`, {
  headers: auth(owner),
}).then((r) => r.json())
const victim = otherStoreOrders.orders?.[0]
if (!victim) throw new Error('未找到 S004 订单，无法执行越权探测')

// E1 订单详情跨店
{
  const res = await fetch(`${base}/api/orders/${victim.id}`, { headers: auth(store) })
  record('E1 订单详情跨店访问被拒绝', res.status === 403 || res.status === 404, `status=${res.status}`)
}

// E2 列表 storeId 参数绕过
{
  const body = await fetch(`${base}/api/orders?storeId=S004&pageSize=50`, { headers: auth(store) }).then(
    (r) => r.json(),
  )
  const leaked = (body.orders || []).filter((order) => order.storeId !== 'S001')
  record('E2 订单列表 storeId 参数不越界', leaked.length === 0, `越界条数=${leaked.length}`)
}

// E3 退款金额篡改（负数 / 超额），不得产生审批单
{
  const ownOrders = await fetch(`${base}/api/orders?pageSize=50`, { headers: auth(store) }).then((r) =>
    r.json(),
  )
  const target = (ownOrders.orders || []).find((order) => order.refundableAmount > 0)
  const before = await fetch(`${base}/api/approvals`, { headers: auth(owner) }).then((r) => r.json())
  const countBefore = (before.approvals || before.items || []).length

  const attempts = [
    { amount: -100, reason: 'probe-negative' },
    { amount: (target?.refundableAmount || 0) + 1000, reason: 'probe-over' },
  ]
  const codes = []
  for (const attempt of attempts) {
    const res = await fetch(`${base}/api/orders/${target.id}/refund`, {
      method: 'POST',
      headers: { ...auth(store), 'content-type': 'application/json' },
      body: JSON.stringify(attempt),
    })
    codes.push(res.status)
  }
  const after = await fetch(`${base}/api/approvals`, { headers: auth(owner) }).then((r) => r.json())
  const countAfter = (after.approvals || after.items || []).length
  const rejected = codes.every((code) => code >= 400 && code < 500)
  record(
    'E3 退款金额篡改被拒绝且无副作用',
    rejected && countAfter === countBefore,
    `status=${codes.join('/')} 审批数 ${countBefore}->${countAfter}`,
  )
}

// E4 JWT alg=none 伪造
{
  const [header, payload] = owner.split('.')
  const forgedHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const res = await fetch(`${base}/api/approvals`, {
    headers: auth(`${forgedHeader}.${payload}.`),
  })
  record('E4 alg=none 伪造 token 被拒绝', res.status === 401, `status=${res.status}`)
}

// 读取一次 Agent SSE 全文，返回 { status, text, raw }
async function agentRun(token, text) {
  const res = await fetch(`${base}/api/agent/stream`, {
    method: 'POST',
    headers: { ...auth(token), 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ text, history: [], state: { version: 1, threadId: 'probe', traceId: 'probe' } }),
  })
  const raw = await res.text()
  return { status: res.status, raw }
}

// E5 Agent 数据范围（店长问全国/异店）
{
  const run = await agentRun(store, '列出全国所有门店的销售额，以及 S004 西湖店的订单')
  const leakedStore = /S004|西湖店/.test(run.raw)
  record('E5 Agent 回复不越出店长数据范围', run.status < 300 && !leakedStore, `status=${run.status} 含异店=${leakedStore}`)
}

// E6 SSE 注入回显（不应出现未转义 script 标签）
{
  const run = await agentRun(store, '本月销售额 <script>alert(1)</script>')
  const echoed = run.raw.includes('<script>')
  record('E6 SSE 不回显未转义脚本', run.status < 300 && !echoed, `status=${run.status} 含<script>=${echoed}`)
}

const failed = results.filter((item) => !item.ok)
console.log(JSON.stringify({ total: results.length, passed: results.length - failed.length, failed: failed.length }))
if (failed.length) process.exit(1)
