// 盘点全流程验证：创建 → 录入 → 提交 → 库存与流水核对 → 回滚 → 幂等与越权。
// 注意：每跑一次会在库里留下一张已提交的验证盘点单（库存已回滚）
// 用法：node scripts/verify-stocktake.mjs [--base http://127.0.0.1:8080]
const base = (
  process.argv.find((arg) => arg.startsWith('--base='))?.split('=')[1] ||
  process.env.E2E_BASE_URL ||
  'http://127.0.0.1:8080'
).replace(/\/$/, '')
const call = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, init)
  const text = await response.text()
  let body = text
  try {
    body = JSON.parse(text)
  } catch {}
  return { status: response.status, body }
}

const login = await call('/api/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: 'owner', password: 'retailos123' }),
})
const token = login.body.token
const auth = { Authorization: `Bearer ${token}` }
const json = { 'content-type': 'application/json', ...auth }

// 选一个末位门店，减少对演示基线的影响
const storeId = 'S050'
const before = await call(`/api/inventory?storeId=${storeId}`, { headers: auth })
const target = before.body.items[0]
console.log('1) 初始库存', target.sku, target.stock)

const created = await call('/api/stocktakes', {
  method: 'POST',
  headers: json,
  body: JSON.stringify({ storeId, note: '盘点流程验证' }),
})
console.log('2) 创建盘点单', created.status, created.body.id, 'SKU 数', created.body.itemsTotal)

// 对第一个 SKU 录实盘 +2，第二个按系统数原样录（差异 0）
const second = created.body.items.find((item) => item.sku !== target.sku)
const items = [
  { sku: target.sku, countedStock: Number(target.stock) + 2 },
  { sku: second.sku, countedStock: second.systemStock - 1 },
]
const recorded = await call(`/api/stocktakes/${created.body.id}/items`, {
  method: 'PATCH',
  headers: json,
  body: JSON.stringify({ items }),
})
console.log('3) 录入实盘', recorded.status, JSON.stringify(recorded.body.items.slice(0, 2)))

const submitted = await call(`/api/stocktakes/${created.body.id}/submit`, {
  method: 'POST',
  headers: json,
})
console.log('4) 提交', submitted.status, 'status', submitted.body.status, 'diffTotal', submitted.body.diffTotal)

const after = await call(`/api/inventory?storeId=${storeId}`, { headers: auth })
const updated = after.body.items.find((item) => item.sku === target.sku)
console.log('5) 提交后库存', updated.stock, '（应为', Number(target.stock) + 2, '）')

const movements = await call(`/api/stock-movements?storeId=${storeId}&limit=5`, { headers: auth })
console.log('6) 流水', movements.body.movements.slice(0, 2).map((m) => `${m.typeLabel} ${m.quantity}`).join(' | '))

// 回滚这次验证造成的库存差异，保持演示数据不变
const rollbackA = await call(`/api/inventory/${target.sku}/adjust`, {
  method: 'PATCH',
  headers: json,
  body: JSON.stringify({ storeId, delta: -2, reason: '盘点验证回滚' }),
})
const rollbackB = await call(`/api/inventory/${second.sku}/adjust`, {
  method: 'PATCH',
  headers: json,
  body: JSON.stringify({ storeId, delta: 1, reason: '盘点验证回滚' }),
})
console.log('7) 回滚', rollbackA.status, rollbackB.status, '库存', rollbackA.body?.item?.stock, rollbackB.body?.item?.stock)

// 已提交的单不能重复提交
const again = await call(`/api/stocktakes/${created.body.id}/submit`, {
  method: 'POST',
  headers: json,
})
console.log('8) 重复提交（应 400）', again.status, again.body.message || '')

// 越权：店长查别的门店盘点
const storeLogin = await call('/api/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: 'store', password: 'retailos123' }),
})
const forbidden = await call(`/api/stocktakes/${created.body.id}`, {
  headers: { Authorization: `Bearer ${storeLogin.body.token}` },
})
console.log('9) 店长查他店盘点（应 403）', forbidden.status, forbidden.body.message || '')

const checks = [
  ['创建盘点单', created.status === 201 && created.body.itemsTotal === 12],
  ['录入实盘并算出差异', recorded.status === 200 && recorded.body.items.some((i) => i.diff === 2)],
  ['提交盘点', submitted.status === 201 && submitted.body.status === 'submitted'],
  ['差异数正确', submitted.body.diffTotal === 2],
  ['库存按差异调整', Number(updated.stock) === Number(target.stock) + 2],
  ['流水写入盘点调整', movements.body.movements.some((m) => m.typeLabel === '盘点调整')],
  ['回滚成功', rollbackA.status === 200 && rollbackB.status === 200],
  ['重复提交被拒', again.status === 400],
  ['跨店查看被拒', forbidden.status === 403],
]
const failed = checks.filter(([, ok]) => !ok)
if (failed.length) {
  console.error('\nSTOCKTAKE_VERIFY FAIL: ' + failed.map(([name]) => name).join('; '))
  process.exit(1)
}
console.log(`\nSTOCKTAKE_VERIFY PASS（${checks.length} 项）`)
