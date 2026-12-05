# 库存盘点（FR-013）

- 实现日期：2026-12-05
- 依据：PRD 5.3 FR-013「支持盘点差异记录」、任务清单 INV-05
- 权威实现：`server/src/inventory/stocktake.service.ts`

## 1. 状态机

```
draft（创建，快照系统库存）
   │  录入实盘数量（可多次保存）
   ▼
submitted（提交，按差异调整库存 + 写流水 + 审计）
```

**只有两态**：PRD 只要求「盘点差异记录」，没有要求盘点审批流，因此不引入第三态。

## 2. 关键行为

| 环节 | 行为 |
| --- | --- |
| 创建 | 把该门店当前所有 SKU 的 `stock` 快照为 `system_stock`；`counted_stock` 为 null |
| 录入 | 只接受快照范围内的 SKU；数量必须为非负整数；`diff = counted - system` |
| 提交 | 仅对 `diff != 0` 的 SKU 调整库存，写 `stock_movements`(`type=stocktake`)，并记审计 |
| 未录入 | 视为「未盘点」，不参与调整——避免把没盘的 SKU 当成 0 |

**幂等**：已提交的盘点单再提交返回 400；已提交的单不能继续录入。

## 3. 接口

| 方法 | 路径 | 权限 |
| --- | --- | --- |
| GET | `/api/stocktakes?storeId=&status=` | `inventory.read` |
| POST | `/api/stocktakes` | `inventory.adjust` |
| GET | `/api/stocktakes/:id` | `inventory.read` + 门店范围 |
| PATCH | `/api/stocktakes/:id/items` | `inventory.adjust` |
| POST | `/api/stocktakes/:id/submit` | `inventory.adjust` |

所有查询按 `scopedStores(actor)` 过滤：店长只能看/盘本店，区域经理按区域，老板与采购员全局。

## 4. 数据表

- `stocktakes`：盘点单主表（状态、门店、创建人、提交时间、差异数）
- `stocktake_items`：明细（系统库存、实盘数量、差异，`(stocktake_id, sku)` 唯一）

迁移：`1700000014000-Stocktake.ts`（可回滚）。

## 5. 前端

库存管理页新增「库存盘点」tab（`StocktakePanel.vue`）：

- 列表：单号 / 门店 / 状态 / SKU 数 / 差异数 / 操作
- 新建：选门店 + 备注 → 创建后直接打开录入抽屉
- 录入抽屉：逐 SKU 填实盘数，实时显示差异；保存后提交
- 提交前二次确认，明确告知「会调整库存并写流水」

## 6. 验证

```bash
node scripts/verify-stocktake.mjs --base=http://127.0.0.1:8080
# → STOCKTAKE_VERIFY PASS（9 项）
```

9 项断言覆盖：创建、录入差异、提交、库存调整、流水写入、回滚、重复提交 400、跨店查看 403。已接入 CI `e2e` job（`npm run e2e:stocktake`）。

界面实测：空状态「还没有盘点单」、新建必填校验、无 JS 错误。

## 7. 已知限制

- 无盘点审批：提交即调整库存，不做「区域经理复核」。若后续需要，应在 `submitted` 前插入 `pending` 态。
- 无批量导入实盘数：只能逐 SKU 录入；大门店全盘时需要表格粘贴导入。
- 「库存准确率 98.2%」统计卡仍是静态种子值，未与盘点结果联动。
