// 7 角色 × 9 模块 的越权矩阵验证。
// 对应 PRD 第十章验收标准第 2 条「总部与门店权限隔离正确」。
// 用法：node scripts/verify-role-matrix.mjs [--base http://127.0.0.1:8080]
const base = (
  process.argv.find((arg) => arg.startsWith('--base='))?.split('=')[1] ||
  process.env.E2E_BASE_URL ||
  'http://127.0.0.1:8080'
).replace(/\/$/, '')

const PASSWORD = 'retailos123'

// 每列对应一个探测接口及其所需权限点
const MODULES = [
  { key: 'dashboard', path: '/api/dashboard?range=week', permission: 'dashboard.read' },
  { key: 'inventory', path: '/api/inventory', permission: 'inventory.read' },
  { key: 'orders', path: '/api/orders', permission: 'orders.read' },
  { key: 'products', path: '/api/products', permission: 'products.read' },
  { key: 'procurement', path: '/api/purchase-orders', permission: 'procurement.read' },
  { key: 'stores', path: '/api/stores', permission: 'stores.read' },
  { key: 'members', path: '/api/members', permission: 'members.read' },
  { key: 'system', path: '/api/system/users', permission: 'system.accounts' },
  { key: 'audit', path: '/api/audit', permission: 'system.audit' },
]

// 期望：true=应放行，false=应拒绝 403
const EXPECTED = {
  owner: [1, 1, 1, 1, 1, 1, 1, 1, 1],
  super_admin: [1, 1, 1, 1, 1, 1, 1, 1, 1],
  regional_manager: [1, 1, 1, 1, 1, 1, 1, 0, 0],
  store_manager: [1, 1, 1, 1, 0, 0, 1, 0, 0],
  cashier: [1, 1, 1, 1, 0, 0, 1, 0, 0],
  warehouse: [0, 1, 0, 1, 1, 0, 0, 0, 0],
  buyer: [1, 1, 0, 1, 1, 1, 0, 0, 0],
}

const ACCOUNTS = [
  { role: 'owner', username: 'owner', storeId: null },
  { role: 'super_admin', username: 'superadmin', storeId: null },
  { role: 'regional_manager', username: 'regional', storeId: null },
  { role: 'store_manager', username: 'store', storeId: 'S001' },
  { role: 'cashier', username: 'cashier', storeId: 'S003' },
  { role: 'warehouse', username: 'warehouse', storeId: null },
  { role: 'buyer', username: 'buyer', storeId: null },
]

async function login(username) {
  const response = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: PASSWORD }),
  })
  if (!response.ok) throw new Error(`登录失败 ${username}: ${response.status}`)
  const body = await response.json()
  return { token: body.token, actor: body.user }
}

const failures = []
const rows = []

for (const account of ACCOUNTS) {
  const { token, actor } = await login(account.username)
  const cells = []
  for (const [index, module] of MODULES.entries()) {
    const response = await fetch(`${base}${module.path}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    const denied = response.status === 403
    const allowed = response.status >= 200 && response.status < 400
    const expected = EXPECTED[account.role][index] === 1
    if (denied && expected) {
      failures.push(`${account.role} 应能访问 ${module.key}(${module.permission}) 却被拒`)
    }
    if (allowed && !expected) {
      failures.push(`${account.role} 不应访问 ${module.key}(${module.permission}) 却被放行`)
    }
    if (!allowed && !denied) {
      failures.push(`${account.role} 访问 ${module.key} 返回异常状态 ${response.status}`)
    }
    cells.push(denied ? '✗' : '✓')
  }

  // 数据范围：本店角色只能看到本店数据
  if (account.storeId) {
    const response = await fetch(`${base}/api/orders`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    if (response.ok) {
      const body = await response.json()
      const foreign = (body.orders || []).filter((order) => order.storeId !== account.storeId)
      if (foreign.length) {
        failures.push(
          `${account.role} 越界看到 ${foreign.length} 条非本店订单（应为 ${account.storeId}）`,
        )
      }
    }
  }

  rows.push({ role: account.role, name: actor?.name || '', cells })
}

console.log('权限矩阵（✓ 放行 / ✗ 403）')
console.log(`角色            ${MODULES.map((m) => m.key.padEnd(12)).join('')}`)
for (const row of rows) {
  console.log(`${row.role.padEnd(16)}${row.cells.map((c) => c.padEnd(12)).join('')}`)
}

if (failures.length) {
  console.error(`\nROLE_MATRIX FAIL（${failures.length} 项）`)
  for (const item of failures) console.error(' - ' + item)
  process.exit(1)
}

console.log(`\nROLE_MATRIX PASS（${ACCOUNTS.length} 角色 × ${MODULES.length} 模块 = ${ACCOUNTS.length * MODULES.length} 格）`)
