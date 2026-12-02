// 业务逻辑与数据边界探针（在 security-check.mjs 14 项、security-probe-extra.mjs 6 项之外）
//
// 关注点：导出接口的作用域与脱敏、审批列表的门店范围、鉴权与存在性的先后顺序、分页参数边界。
// 全部只读，不写入业务数据（审批只探测不存在的 id）。
//
// 用法：SERVER_BASE_URL=http://127.0.0.1:3100 node scripts/security-probe-logic.mjs

import fs from 'node:fs'
import path from 'node:path'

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

// 极简 CSV 解析：处理引号、转义与 \r\n，兼容 BOM
function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, '')
  const rows = []
  let row = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]
    if (quoted) {
      if (ch === '"' && clean[i + 1] === '"') {
        cell += '"'
        i += 1
      } else if (ch === '"') {
        quoted = false
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"') quoted = true
    else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else if (ch !== '\r') cell += ch
  }
  if (cell || row.length) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

const owner = await login('owner')
const store = await login('store')

// 本店基础信息（用于核对导出范围）
const storeOrders = await fetch(`${base}/api/orders?pageSize=1`, { headers: auth(store) }).then((r) => r.json())
const ownStoreId = storeOrders.orders?.[0]?.storeId
const ownStoreName = storeOrders.orders?.[0]?.storeName
if (!ownStoreId) throw new Error('店长无订单数据，无法执行导出范围探测')

// E7 导出订单：只能包含本店
{
  const csv = await fetch(`${base}/api/exports/orders`, { headers: auth(store) }).then((r) => r.text())
  const rows = parseCsv(csv)
  const header = rows[0] || []
  const storeCol = header.indexOf('门店')
  const names = new Set(rows.slice(1).map((r) => r[storeCol]).filter(Boolean))
  const onlyOwn = names.size === 1 && names.has(ownStoreName)
  record('E7 导出订单只含本店数据', onlyOwn, `端点=${[...names].join('/') || '空'}，期望 ${ownStoreName}`)
}

// E8 导出会员：店长脱敏、老板完整
{
  const storeCsv = await fetch(`${base}/api/exports/members`, { headers: auth(store) }).then((r) => r.text())
  const storeRows = parseCsv(storeCsv)
  const phoneCol = (storeRows[0] || []).indexOf('手机号')
  const storePhones = storeRows.slice(1).map((r) => r[phoneCol]).filter(Boolean)
  const masked = storePhones.length > 0 && storePhones.every((p) => p.includes('*'))
  record('E8a 店长导出会员手机号已脱敏', masked, `样本=${storePhones[0] || '无'}`)

  const ownerCsv = await fetch(`${base}/api/exports/members`, { headers: auth(owner) }).then((r) => r.text())
  const ownerRows = parseCsv(ownerCsv)
  const ownerPhones = ownerRows.slice(1).map((r) => r[phoneCol]).filter(Boolean)
  const plain = ownerPhones.filter((p) => /^1\d{10}$/.test(p)).length
  record('E8b 老板导出会员手机号为完整值（证明脱敏按角色）', plain > 0, `完整号码条数=${plain}/${ownerPhones.length}`)
}

// E9 审批列表按门店范围
{
  const body = await fetch(`${base}/api/approvals`, { headers: auth(store) }).then((r) => r.json())
  const list = body.approvals || body.items || []
  const leaked = list.filter((item) => item.storeId && item.storeId !== ownStoreId)
  record('E9 店长审批列表不越店', leaked.length === 0, `条数=${list.length}，越界=${leaked.length}`)
}

// E10 鉴权先于存在性：店长 403（无审批权），老板 404（有权限但单据不存在）
{
  const probe = (token) =>
    fetch(`${base}/api/approvals/AP-NOT-EXIST-0001`, {
      method: 'PATCH',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approved' }),
    })
  const [asStore, asOwner] = await Promise.all([probe(store), probe(owner)])
  record('E10a 店长审批被拒绝（403，先鉴权后查单据）', asStore.status === 403, `status=${asStore.status}`)
  record('E10b 老板审批不存在单据返回 404', asOwner.status === 404, `status=${asOwner.status}`)
}

// E11 分页参数边界：不得 5xx，pageSize 有上限
{
  const cases = [
    'page=0&pageSize=20',
    'pageSize=0',
    'pageSize=-1',
    'pageSize=100000',
    'page=99999&pageSize=20',
  ]
  const bad = []
  let maxPageSize = 0
  for (const query of cases) {
    const res = await fetch(`${base}/api/orders?${query}`, { headers: auth(owner) })
    const body = await res.json().catch(() => ({}))
    if (res.status >= 500) bad.push(`${query}→${res.status}`)
    if (typeof body.pageSize === 'number') maxPageSize = Math.max(maxPageSize, body.pageSize)
  }
  record('E11a 分页极值不产生 5xx', bad.length === 0, bad.join(',') || `${cases.length} 组均 ≤4xx`)
  record('E11b pageSize 有上限（≤100）', maxPageSize > 0 && maxPageSize <= 100, `最大 pageSize=${maxPageSize}`)
}

// E12 导出 CSV 公式注入防护（静态断言：依赖源码而非运行时构造数据）
{
  const file = path.resolve(process.cwd(), 'server/src/exports/csv.ts')
  const source = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const guarded = /FORMULA_PREFIX/.test(source) && /'\$\{text\}|\`'\$\{/.test(source)
  record('E12 导出 CSV 对公式前缀做转义（静态）', guarded, guarded ? 'csvCell 命中 FORMULA_PREFIX' : '未在源码中匹配到防护')
}

const failed = results.filter((r) => !r.ok)
console.log(JSON.stringify({ total: results.length, passed: results.length - failed.length, failed: failed.length }))
if (failed.length) process.exit(1)
console.log('BUSINESS LOGIC PROBE PASS')
