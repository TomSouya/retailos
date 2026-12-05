// 容量演练：把 staging 库从 50 店扩到 500 店（订单量同步 ×10）。
// 只接受名字含 staging/drill 的库，避免误伤主库。
// 用法：DB_NAME=retailos_staging node scripts/seed-500-stores.mjs
import { spawnSync } from 'node:child_process'

const host = process.env.DB_HOST || '127.0.0.1'
const port = process.env.DB_PORT || '3306'
const user = process.env.DB_USER || 'root'
const password = process.env.DB_PASSWORD || 'root'
const database = process.env.DB_NAME || ''

if (!/staging|drill/i.test(database)) {
  throw new Error(`拒绝执行：目标库 ${database || '(空)'} 不是 staging/drill 库`)
}

function sql(statement) {
  const result = spawnSync(
    'mysql',
    ['-h', host, '-P', port, '-u', user, database, '-e', statement],
    { env: { ...process.env, MYSQL_PWD: password }, encoding: 'utf8' },
  )
  if (result.status !== 0) throw new Error(result.stderr.slice(-500))
}

const count = () =>
  Number(
    spawnSync(
      'mysql',
      [
        '-h', host, '-P', port, '-u', user, database, '-N', '-B',
        '-e', 'SELECT COUNT(*) FROM stores;',
      ],
      { env: { ...process.env, MYSQL_PWD: password }, encoding: 'utf8' },
    ).stdout.trim(),
  )

console.log(`目标库 ${database}，当前门店 ${count()}`)

for (let round = 1; round <= 9; round += 1) {
  const suffix = `C${round}`
  const storeExpr = `CONCAT('S', LPAD(CAST(SUBSTRING(store_id, 2) AS UNSIGNED) + 50 * ${round}, 3, '0'))`

  sql(`
    INSERT INTO stores (id, name, city, region, manager, phone, status, opened_at, updated_at)
    SELECT CONCAT('S', LPAD(CAST(SUBSTRING(id, 2) AS UNSIGNED) + 50 * ${round}, 3, '0')),
           CONCAT(name, '-扩容', ${round}), city, region, manager, phone, status, opened_at, updated_at
    FROM stores
    WHERE CAST(SUBSTRING(id, 2) AS UNSIGNED) BETWEEN 1 AND 50;
  `)

  sql(`
    INSERT INTO inventory_items (store_id, sku, name, category, stock, safety_stock, unit, price, updated_at)
    SELECT ${storeExpr}, sku, name, category, stock, safety_stock, unit, price, updated_at
    FROM inventory_items
    WHERE CAST(SUBSTRING(store_id, 2) AS UNSIGNED) BETWEEN 1 AND 50;
  `)

  sql(`
    INSERT INTO sales_orders (id, store_id, store_name, member_name, item_count, amount, payment_method, status, refunded_amount, refund_reason, created_at)
    SELECT CONCAT(id, '-${suffix}'),
           CONCAT('S', LPAD(CAST(SUBSTRING(store_id, 2) AS UNSIGNED) + 50 * ${round}, 3, '0')),
           store_name, member_name, item_count, amount, payment_method, status, refunded_amount, refund_reason, created_at
    FROM sales_orders
    WHERE CAST(SUBSTRING(store_id, 2) AS UNSIGNED) BETWEEN 1 AND 50;
  `)

  sql(`
    INSERT INTO sales_order_items (order_id, sku, name, quantity, unit_price, amount)
    SELECT CONCAT(order_id, '-${suffix}'), sku, name, quantity, unit_price, amount
    FROM sales_order_items
    WHERE order_id IN (SELECT id FROM sales_orders WHERE store_id LIKE 'S%' AND CAST(SUBSTRING(store_id, 2) AS UNSIGNED) BETWEEN 1 AND 50);
  `)

  process.stdout.write(`round ${round}/9 ... `)
  console.log(`stores=${count()}`)
}

console.log('最终门店数：' + count())
console.log(
  spawnSync(
    'mysql',
    [
      '-h', host, '-P', port, '-u', user, database, '-N', '-B',
      '-e', 'SELECT (SELECT COUNT(*) FROM inventory_items), (SELECT COUNT(*) FROM sales_orders), (SELECT COUNT(*) FROM sales_order_items);',
    ],
    { env: { ...process.env, MYSQL_PWD: password }, encoding: 'utf8' },
  ).stdout.trim(),
)
