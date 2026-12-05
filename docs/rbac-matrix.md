# RBAC 角色与权限矩阵

- 更新日期：2026-12-05
- 依据：PRD 第二章（7 类角色）、第十章验收标准第 2 条（总部与门店权限隔离正确）
- 权威实现：`server/src/domain/permissions.ts`

## 1. 七个内置角色

| 角色 key | 名称 | 数据范围 `scopeType` | 定位 |
| --- | --- | --- | --- |
| `owner` | 企业老板 | `global` | 全部权限（含全部业务写操作） |
| `super_admin` | 超级管理员 | `global` | 系统管理全权；业务模块只读 |
| `regional_manager` | 区域经理 | `region` | 区域经营、补货与采购审批 |
| `store_manager` | 店长 | `store` | 本店经营、库存预警、补货发起 |
| `cashier` | 收银员 | `store` | 本店订单、退款申请、会员登记 |
| `warehouse` | 仓库管理员 | `region` | 库存调整、采购到货验收 |
| `buyer` | 采购员 | `global` | 采购单创建、供应商维护 |

设计取舍：

- **超管管系统、不管经营**。若给 `super_admin` 全部业务写权限，它就退化成第二个 `owner`，越权矩阵失去区分度。因此业务模块只读 + 系统管理全权。
- **收银员与店长数据范围相同（`store`）但权限不同**：店长能发起补货、看驾驶舱全量；收银员只能看订单与会员。
- **采购员范围是 `global`**：采购需要跨店汇总需求，按单店或单区域都会切断流程。

## 2. 权限矩阵（探测接口 × 角色）

`scripts/verify-role-matrix.mjs` 用 9 个真实接口探测 63 格，结果如下（✓ 放行 / ✗ 403）：

| 角色 | 驾驶舱 | 库存 | 订单 | 商品 | 采购 | 门店 | 会员 | 系统 | 审计 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| owner | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| super_admin | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| regional_manager | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✗ | ✗ |
| store_manager | ✓ | ✓ | ✓ | ✓ | ✗ | ✗ | ✓ | ✗ | ✗ |
| cashier | ✓ | ✓ | ✓ | ✓ | ✗ | ✗ | ✓ | ✗ | ✗ |
| warehouse | ✗ | ✓ | ✗ | ✓ | ✓ | ✗ | ✗ | ✗ | ✗ |
| buyer | ✓ | ✓ | ✗ | ✓ | ✓ | ✓ | ✗ | ✗ | ✗ |

探测对应的权限点：

| 列 | 接口 | 权限点 |
| --- | --- | --- |
| 驾驶舱 | `GET /api/dashboard?range=week` | `dashboard.read` |
| 库存 | `GET /api/inventory` | `inventory.read` |
| 订单 | `GET /api/orders` | `orders.read` |
| 商品 | `GET /api/products` | `products.read` |
| 采购 | `GET /api/purchase-orders` | `procurement.read` |
| 门店 | `GET /api/stores` | `stores.read` |
| 会员 | `GET /api/members` | `members.read` |
| 系统 | `GET /api/system/users` | `system.accounts` |
| 审计 | `GET /api/audit` | `system.audit` |

## 3. 数据范围隔离

除接口权限外，脚本对 `store` 范围角色额外断言：订单列表返回的每一条 `storeId` 必须等于账号所属门店，出现跨界记录即失败。

服务端实现为 `scopedStores(actor)`：`global` 返回全部门店，`region` 按 `actor.region` 过滤，`store` 只返回 `actor.storeId`。接口不信任客户端传入的 `storeId`，越权请求抛 `ForbiddenException`（403）。

## 4. 一处设计修正

`system.service.ts` 原先有 `ensureOwner()`，硬编码 `actor.key !== 'owner'` 即拒绝。这导致新增的超级管理员无法接管系统管理——它是"角色写死在代码里"的典型症状。

已改为 `ensureSystemAdmin()`，按权限点 `system.accounts` 判定。同类硬编码若再现，应同样改为权限点驱动。

## 5. 如何验证

```bash
# 需服务已启动（默认 8080）
node scripts/verify-role-matrix.mjs --base=http://127.0.0.1:8080
# → ROLE_MATRIX PASS（7 角色 × 9 模块 = 63 格）
```

演示账号（密码均为 `retailos123`）：`owner` / `superadmin` / `regional` / `store` / `cashier` / `warehouse` / `buyer`。

## 6. 已知限制

- 权限点定义仍在代码中（`PERMISSION_MATRIX`），没有可视化配置界面；自定义角色通过 `roles.permissions` 覆盖，但需要在系统管理页逐条勾选。
- 门店范围只有 `store` 一种粒度，不支持"多店"（例如一人管三家店）。PRD 未要求，扩展时需改 `users.store_id` 为关联表。
- 角色与账号种子采用**增量补种**（只补缺失项，不覆盖已有密码），因此重命名角色 key 不会被自动迁移。
