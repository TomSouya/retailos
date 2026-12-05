# 备份恢复演练

- 脚本：`scripts/verify-backup-restore.mjs`
- 首次执行：2026-12-05，**PASS**
- 不进 CI：需要 `mysqldump` / `mysql` CLI 与建库权限，属于运维演练而非代码单测

## 1. 做什么

```
源库快照 → mysqldump（单事务 + 例程 + 触发器）
        → 创建临时库 <db>_restore_drill
        → 导入备份
        → 恢复库快照
        → 8 项指标逐项比对
        → 清理临时库与临时文件
```

比对指标：

| # | 指标 |
| --- | --- |
| 1 | `stores` 行数 |
| 2 | `inventory_items` 行数 |
| 3 | `members` 行数 |
| 4 | `sales_orders` 行数 |
| 5 | `sales_orders.amount` 合计（2 位小数） |
| 6 | `products` 行数 |
| 7 | `roles` 行数 |
| 8 | `users` 行数 |

任一项不一致即 `BACKUP_RESTORE FAIL` 并以非零状态退出；`finally` 块保证临时库与 dump 文件一定被清理。

## 2. 执行

```bash
# 默认连本地 root/root 的 retailos 库
node scripts/verify-backup-restore.mjs

# 自定义连接
DB_HOST=127.0.0.1 DB_PORT=3306 DB_USER=root DB_PASSWORD=xxx DB_NAME=retailos \
  node scripts/verify-backup-restore.mjs
```

密码通过 `MYSQL_PWD` 环境变量传给 CLI，不出现在命令行参数中。

## 3. 实测输出（2026-12-05）

```
1) 源库快照
   50  600  94  8869  1122667.90  12  7  7
2) mysqldump（单事务 + 例程 + 触发器）
   dump 写入 ...\retailos-backup-drill-1796454164329.sql（2233 KB）
3) 创建演练库
4) 导入备份
5) 恢复库快照
   50  600  94  8869  1122667.90  12  7  7

BACKUP_RESTORE PASS（8 项指标逐项一致）
6) 已清理演练库 retailos_restore_drill
```

> 注：`sales_orders.amount` 合计（1,122,667.90）大于驾驶舱全年销售额（1,053,279.77），因为前者是订单原额、后者按退款净额计算。演练只要求两库一致，不要求等于驾驶舱口径。

## 4. 边界

- 不校验二进制一致、字符集排序规则与存储过程逻辑正确性，只校验行数与金额合计；
- 演练库固定命名 `<db>_restore_drill`，执行前会 `DROP DATABASE IF EXISTS`，**不要把这个名字用于真实业务**；
- 大库 dump 可能占用较多磁盘与内存（`maxBuffer` 64 MB），超过时需改为流式导入。
