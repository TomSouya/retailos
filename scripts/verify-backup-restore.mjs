// 备份恢复端到端演练：dump 主库 → 导入临时库 → 逐项比对 → 清理。
// 不进 CI（需要 mysql CLI 与建库权限）；本地/运维执行。
// 用法：node scripts/verify-backup-restore.mjs
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const host = process.env.DB_HOST || '127.0.0.1'
const port = process.env.DB_PORT || '3306'
const user = process.env.DB_USER || 'root'
const password = process.env.DB_PASSWORD || 'root'
const database = process.env.DB_NAME || 'retailos'
const drillDatabase = `${database}_restore_drill`
const dumpFile = path.join(
  os.tmpdir(),
  `retailos-backup-drill-${Date.now()}.sql`,
)

const env = { ...process.env, MYSQL_PWD: password }

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    env,
    encoding: 'utf8',
    ...options,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(
      `${command} 失败（${result.status}）：${(result.stderr || '').slice(-500)}`,
    )
  }
  return result.stdout
}

const CHECK_SQL = `SELECT
  (SELECT COUNT(*) FROM stores) AS stores,
  (SELECT COUNT(*) FROM inventory_items) AS inventory,
  (SELECT COUNT(*) FROM members) AS members,
  (SELECT COUNT(*) FROM sales_orders) AS orders,
  (SELECT ROUND(SUM(amount), 2) FROM sales_orders) AS sales,
  (SELECT COUNT(*) FROM products) AS products,
  (SELECT COUNT(*) FROM roles) AS roles,
  (SELECT COUNT(*) FROM users) AS users;`

function snapshot(target) {
  return run('mysql', [
    '-h', host, '-P', port, '-u', user,
    '-N', '-B', target, '-e', CHECK_SQL,
  ]).trim()
}

let created = false
try {
  console.log('1) 源库快照')
  const source = snapshot(database)
  console.log('   ' + source)

  console.log('2) mysqldump（单事务 + 例程 + 触发器）')
  const dump = spawnSync(
    'mysqldump',
    [
      '-h', host, '-P', port, '-u', user,
      '--single-transaction', '--routines', '--triggers',
      '--add-drop-table', database,
    ],
    { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  if (dump.status !== 0) {
    throw new Error('mysqldump 失败：' + (dump.stderr || '').slice(-500))
  }
  fs.writeFileSync(dumpFile, dump.stdout, 'utf8')
  console.log(`   dump 写入 ${dumpFile}（${Math.round(dump.stdout.length / 1024)} KB）`)

  console.log('3) 创建演练库')
  run('mysql', [
    '-h', host, '-P', port, '-u', user, '-e',
    `DROP DATABASE IF EXISTS \`${drillDatabase}\`; CREATE DATABASE \`${drillDatabase}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`,
  ])
  created = true

  console.log('4) 导入备份')
  const sql = fs.readFileSync(dumpFile, 'utf8')
  run('mysql', ['-h', host, '-P', port, '-u', user, drillDatabase], {
    input: sql,
  })

  console.log('5) 恢复库快照')
  const restored = snapshot(drillDatabase)
  console.log('   ' + restored)

  if (source !== restored) {
    console.error('\nBACKUP_RESTORE FAIL：快照不一致')
    console.error('源库    ' + source)
    console.error('恢复库  ' + restored)
    process.exitCode = 1
  } else {
    console.log('\nBACKUP_RESTORE PASS（8 项指标逐项一致）')
  }
} catch (error) {
  console.error('\nBACKUP_RESTORE ERROR: ' + error.message)
  process.exitCode = 1
} finally {
  if (created) {
    try {
      run('mysql', [
        '-h', host, '-P', port, '-u', user, '-e',
        `DROP DATABASE IF EXISTS \`${drillDatabase}\`;`,
      ])
      console.log(`6) 已清理演练库 ${drillDatabase}`)
    } catch (error) {
      console.error('清理演练库失败：' + error.message)
      process.exitCode = 1
    }
  }
  if (fs.existsSync(dumpFile)) fs.unlinkSync(dumpFile)
}
