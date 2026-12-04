# 按店库存健康度接口设计

状态：**接口已实现（2026-12-04），前端散点图尚未接入**。数据前置条件已满足（50 家门店，详见第 4 节）。

早期版本曾受限于「8 家门店只有 2 家有库存」，当时结论是「不要放进默认面板」。该阻塞已解除：现在 50 家门店均有库存与销量，`coverage.complete` 为 true，可以直接出散点图。

## 1. 契约

```
GET /api/dashboard/inventory-health?range=month&month=2026-11&storeId=S001
Authorization: Bearer <jwt>
```

| 参数 | 说明 |
| --- | --- |
| `range` | `today` / `week` / `month`，语义与驾驶舱一致（自然周期至今），默认 `month` |
| `month` / `year` | 明确周期，优先级高于 `range`，复用 `resolvePeriodInput()` |
| `storeId` | 可选，限定单个门店；越权时按现有规则抛 `ForbiddenException` |

权限范围复用 `scopedStores(actor)`：店长只看本店，区域经理看本区域，老板看全国。

### 响应

```jsonc
{
  "period": { "key": "month", "label": "本月", "start": "2026-12-01", "days": 3, "current": true },
  "coverage": {
    "storesInScope": 50,
    "storesWithInventory": 2,     // 有库存记录的门店数
    "storesWithSales": 8,         // 窗口内有销量的门店数
    "complete": false             // 覆盖不足时前端应禁用图表，只给表格
  },
  "totals": {
    "inventoryValue": 6832.8,     // Σ max(stock,0) × costPrice
    "unitsStock": 446,
    "skuCount": 12,
    "lowStockCount": 4,           // stock < safetyStock
    "outOfStockCount": 1,         // stock = 0
    "sellThrough": 18.2,          // unitsSold / (unitsSold + unitsStock) × 100
    "turnoverDays": 22.9,
    "slowMoverCount": 3           // 窗口内零动销且 stock > 0
  },
  "stores": [
    {
      "storeId": "S001",
      "storeName": "静安店",
      "region": "华东",
      "inventoryValue": 6832.8,
      "unitsStock": 398,
      "unitsSold": 88,
      "skuCount": 10,
      "lowStockCount": 3,
      "outOfStockCount": 1,
      "sellThrough": 18.1,
      "turnoverDays": 76.4,
      "slowMoverCount": 2,
      "riskBand": "risk"          // healthy / watch / risk
    }
  ]
}
```

## 2. 指标口径（与现有驾驶舱一致，避免同名不同算法）

| 字段 | 算法 | 说明 |
| --- | --- | --- |
| `inventoryValue` | `Σ max(stock,0) × product.costPrice` | 与 `operations.inventoryValue` 同口径 |
| `sellThrough` | `unitsSold / (unitsSold + unitsStock) × 100` | **数量口径**，与现有实现一致 |
| `turnoverDays` | `inventoryValue × days / cogs` | 与现有实现一致；`cogs = 0` 时返回 `null` 而非 0 |
| `lowStockCount` | `stock < safetyStock` 的 SKU 数 | `safetyStock = 0` 的 SKU 不参与，避免误报 |
| `outOfStockCount` | `stock = 0` 的 SKU 数 | 与低库存分开统计，两者语义不同 |
| `slowMoverCount` | 窗口内该 SKU 销量为 0 且 `stock > 0` | 用于识别呆滞，而非「卖得快」 |

`riskBand` 判定（可配置，给默认值）：

| 等级 | 条件 |
| --- | --- |
| `risk` | 缺货 SKU > 0，或 `slowMoverCount / skuCount ≥ 0.4` |
| `watch` | `lowStockCount / skuCount ≥ 0.3`，或 `turnoverDays > 90` |
| `healthy` | 其余 |

## 3. 实现方式

单查询用 SQL 聚合最省事，但现有代码风格是「仓储查询 + 内存合并」，且数据量小（12 行库存、1421 单），沿用内存合并更易读、易测：

1. `scopedStores(actor)` 拿权限内门店；
2. `inventoryRepository.find({ where: { storeId: In(ids) } })` 取库存；
3. `productsRepository.find()` 建 `costPrice` 映射；
4. `ordersRepository.find({ where: { storeId: In(ids), createdAt: MoreThanOrEqual(period.start) }, relations: { items: true } })` 取窗口内订单，按 `storeId` + `sku` 累加销量；
5. 按店聚合，套上面的口径。

预计 80–110 行，落在 `analytics.service.ts` 的 `inventoryHealth()`，控制器加一条 `@Get('inventory-health')`。

## 4. 数据基础（2026-12-04 已补齐）

### 补齐前

| 事实 | 数值 |
| --- | --- |
| `stores` 门店总数 | 8（而 `owner.scope` 文案写「全国 50 家门店」） |
| 有库存记录的门店 | 2 / 8 |
| 近 30 天有销量的门店 | 8 |
| `inventory_items` 行数 | 12 |
| `products` 商品数 | 10，但库存引用了 12 个 SKU |

后果：散点图只有 2 个点；6 家「有销量、无库存记录」会被算成周转 0 天、售罄 100%，是**错误结论**而不是缺失值。另外 `SKU-1011`/`SKU-1012` 在商品表里不存在，成本按 0 计，把 S002 的库存金额压成了 0。

### 补齐后

| 事实 | 数值 |
| --- | --- |
| `stores` 门店总数 | **50**（与 `owner.scope` 文案一致） |
| 有库存记录的门店 | **50 / 50** |
| 近 30 天有销量的门店 | **50** |
| `inventory_items` 行数 | **600**（50 店 × 12 SKU） |
| `products` 商品数 | **12**（补齐 SKU-1011 手工吐司、SKU-1012 鲜鸡蛋） |
| `members` 会员数 | **94**（50 店全覆盖，此前仅 7 店 8 位） |
| 订单数 | **8869**（覆盖 50 店，60 天） |
| 低库存 SKU | 134 |
| 缺货 SKU | 31 |

数据分布足以支撑散点图：缺货、低库存、呆滞样本都存在，不会出现「所有点挤在一处」。

**实现方式**（`server/src/domain/`）：

| 文件 | 改动 |
| --- | --- |
| `data.ts` | `STORES` 8 → 50；`INVENTORY` 改为「12 条人工样本 + 程序化生成」，覆盖 50 店 × 12 SKU |
| `phase2-data.ts` | `PRODUCT_SEED` 补 SKU-1011/1012，消除库存孤儿引用 |
| `profile-data.ts` | `MEMBER_SEED` 8 → 94，每店至少 2 位会员，避免会员订单占比被稀释 |

生成规则是确定性的（按门店/商品序号取模），不依赖随机数，重复执行结果一致。

### 仍需注意

- 行业务数据已重建：主库与 staging 均为 **50 店 / 8869 单 / 600 库存**，基线见 `reports/dashboard-baseline/2026-12-04T03-55-40-summary.md`；
- 库存金额从「0」变为 **¥525,006.90**，周转 65.8 天——之前 S002 金额为 0 是孤儿 SKU 导致的，不是真实缺货。

## 5. 落地进度

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| 1 | 接口 + 纯函数单测 | **已完成**（`inventory-health.ts` 17 条用例） |
| 2 | 覆盖度字段 `coverage` | **已完成**（接口返回，前端降级待接） |
| 3 | 补齐库存 seed | **已完成**（50 店 / 600 条库存） |
| 4 | 散点图（x=周转天数、y=售罄率、气泡=库存金额、色=riskBand） | 待做 |
| 5 | 下钻：点选门店 → 低库存明细 | 待做 |

### 实测结果（2026-12-04，staging 库，owner / month）

```
coverage = { storesInScope: 50, storesWithInventory: 50, storesWithSales: 50, complete: true }
totals   = { inventoryValue: 525006.9, unitsStock: 33847, unitsSold: 2084,
             skuCount: 12, lowStockCount: 165, outOfStockCount: 31,
             sellThrough: 5.8, turnoverDays: 65.8, slowMoverCount: 167 }
```

与 `/api/dashboard` 的 `operations` 对账：`inventoryValue` 525,006.90、`turnoverDays` 65.8、`sellThrough` 5.8 三项一致。

权限实测：店长账号只返回 S001 一条；查 `storeId=S005` 返回 403；owner 查 S005 返回单条。

仍需保留 `coverage` 与降级逻辑——门店新建时库存可能为空，覆盖度会临时下降。


## 6. 边界与错误处理矩阵

| 场景 | 期望行为 | 不能怎么做 |
| --- | --- | --- |
| 门店无库存记录但有销量 | `inventoryValue=0`、`turnoverDays=null`、`riskBand=watch`，并在 `coverage` 里计数 | 算成「周转 0 天」——那是最健康的假象 |
| 窗口内 `cogs = 0`（新店/无销量） | `turnoverDays = null` | 返回 0 或 Infinity |
| `safetyStock = 0` 的 SKU | 不参与 `lowStockCount` | 把 `stock < 0` 之外的情况都算低库存，会虚高 |
| `storeId` 不在权限范围 | 抛 `ForbiddenException`（与 `collect()` 一致） | 静默返回空数组，用户会以为「这家店没库存」 |
| `coverage.storesWithInventory = 0` | 返回 `complete=false` + 空 `stores`，HTTP 200 | 返回 404，前端无法区分「没权限」与「没数据」 |
| 月份格式非法 | 回退到 `range`（复用 `resolvePeriodInput` 的既有行为） | 抛 500 |

## 7. 性能与索引

数据量小（库存 12 行、订单 1421），当前实现无性能压力。但按店聚合落地前需确认两个索引，避免门店数增长后全表扫：

```sql
-- 订单按门店 + 时间过滤（现有查询已在用）
INDEX (store_id, created_at)
-- 库存按门店过滤（主键是 store_id + sku，已覆盖）
PRIMARY KEY (store_id, sku)
```

单次查询规模估算：8 店 × 约 180 单/店 ≈ 1.4k 订单 + 关联明细，内存合并耗时 < 50ms。门店数到 500 时应改为 SQL 聚合（`GROUP BY store_id`），否则订单全量加载会吃掉内存。

## 8. 单测清单（纯函数优先）

把口径抽成可测的纯函数，避免测试依赖数据库：

| 被测函数 | 用例 |
| --- | --- |
| `turnoverOf(inventoryValue, cogs, days)` | `cogs=0 → null`；正常值四舍五入到 1 位；`days` 参与缩放 |
| `sellThroughOf(unitsSold, unitsStock)` | 两者皆为 0 → 0；只有库存 → 0；正常比例 |
| `riskBandOf({ skuCount, lowStockCount, outOfStockCount, slowMoverCount, turnoverDays })` | 缺货 → `risk`；呆滞超 40% → `risk`；低库存超 30% → `watch`；`turnoverDays=null` 不参与判定 |
| `coverageOf(stores, inventoryRows, orderRows)` | 门店数、有库存数、有销量数、`complete` 阈值 |

## 9. 前端交互

| 状态 | 展示 |
| --- | --- |
| `complete=true` | 散点图：x=周转天数、y=售罄率、气泡大小=库存金额、颜色=riskBand；点击气泡筛选右侧明细表 |
| `complete=false` 且 `storesWithInventory>0` | 顶部黄条：「库存数据仅覆盖 2/8 家门店，图表已停用」+ 只给表格 |
| `storesWithInventory=0` | 空状态：「尚未录入库存数据」，引导去库存页 |
| 单店模式（`storeId` 传入） | 不出散点（单点无意义），直接给该店低库存/呆滞明细 |

散点要求至少 5 个有效点才有意义，`coverage` 里可用 `complete` 一并表达。

## 10. 验收标准

1. `GET /api/dashboard/inventory-health?range=month` 在 owner 账号下返回 8 条门店记录（含库存为 0 的门店），`coverage.storesInScope = 8`；
2. 店长账号（`store`）只返回本店 1 条，且 `storeId=S005` 时抛 403；
3. `turnoverDays` 在无销量门店上为 `null`，不是 0；
4. 与现有 `operations.inventoryValue` 对账：单店模式求和应等于全局 `inventoryValue`（误差 ≤ 0.01，允许分桶四舍五入）；
5. 前端在 `complete=false` 时不出散点图。

## 11. 实施估算

| 步骤 | 改动 | 规模 |
| --- | --- | --- |
| 1 | `analytics.service.ts` 新增 `inventoryHealth()` + 3 个纯函数 | ~110 行 |
| 2 | `analytics.controller.ts` 加 `@Get('inventory-health')` | 4 行 |
| 3 | `tests/inventory-health.test.ts` | ~80 行，8–10 用例 |
| 4 | 前端 `InventoryHealthCard.vue`（散点 + 降级） | ~160 行 |
| 5 | seed 脚本补齐 8 店库存 | ~60 行 |

顺序建议：1→2→3 先合并（接口可用但前端不接），再补 5，最后做 4。
