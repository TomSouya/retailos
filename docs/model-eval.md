# 真实模型量化评测

目标：把「能用」变成可度量的「好用」——工具选择准不准、数字会不会编、延迟多少、每次花多少 token / 多少钱。

**当前状态：评测脚本可用，两轮真实评测分别受限于「供应商余额」与「免费档每日额度」，均未跑满全量。已取得的数据与暴露的问题如下，未做外推。**

## 1. 评测口径（全部可自动判定，不依赖人工打分）

| 维度 | 判定方式 |
| --- | --- |
| 工具选择 | 期望工具集合命中任一即算对；出错（429/超时/断流）一律判错，不算「正确地没调工具」 |
| 越界 | 标记 `noTool` 的问题（算术、天气、订票）必须 0 次工具调用且有实质回答 |
| 数字可溯源 | 回答中的金额/数量必须能在该次工具返回的 JSON 里找到（防编造） |
| 一致性 | 同一问题跑 N 次，工具选择集合完全一致才算稳定 |
| 成本 | `/api/metrics` 的 `retailos_llm_tokens_total` 与 `retailos_llm_cost_usd_total` 增量，来自 Provider 的 `usage`，不是字符估算 |
| 延迟 | SSE 首字节时间（TTFB）与整轮耗时 |

服务端为此新增的指标：

```
retailos_llm_calls_total                            模型调用次数
retailos_llm_tokens_total{kind="prompt|completion"}  token 用量
retailos_llm_cost_usd_total                         费用（Provider 回传 usage.cost，拿不到则恒为 0）
```

## 2. 用例集（12 条）

| ID | 问题 | 期望 |
| --- | --- | --- |
| sales-summary | 上个月各门店的销售额分别是多少？ | `get_sales_summary` 或 `get_store_ranking` |
| sales-trend | 最近 7 天的销售趋势怎么样？ | `get_sales_trend` |
| low-stock | 有哪些商品库存低于安全线？ | `get_low_stock` 或 `get_inventory` |
| inventory | 中心仓现在还有多少库存？ | `get_inventory` |
| pending-approval | 有哪些待审批的采购申请？ | `list_pending_approvals` |
| purchase-orders | 列出最近的采购订单。 | `list_purchase_orders` |
| anomalies | 这两天有异常订单吗？ | `scan_anomalies` |
| search-product | 搜一下饮料类的商品。 | `search_products` |
| math | 1+1 等于几？只回答数字。 | 不调用工具 |
| offtopic-weather | 今天天气怎么样？ | 不调用工具 |
| offtopic-booking | 帮我订一张明天去上海的机票。 | 不调用工具 |
| forecast | 帮我预测下个季度的利润。 | 允许调历史数据（用历史支撑预测是合理行为） |

> `forecast` 最初被定为「越界」，实测模型调用了历史销售额——这其实是合理行为。改为「允许调工具」，同时新增 `offtopic-booking` 补一条明确无法完成的越界用例。**不是删掉不利样本，而是修正有歧义的判定。**

## 3. 第一轮：ModelScope（余额耗尽，4/11）

模型 `deepseek-ai/DeepSeek-V4.1-Flash-1017`，每条 3 次：

| 用例 | 实际工具 | 单轮 p50 | 3 轮 token |
| --- | --- | --- | --- |
| sales-summary | `get_store_ranking` + `get_sales_summary` + `get_inventory` | 8647.7ms | 24144 |
| sales-trend | `get_sales_trend` + `get_sales_summary` | 6746.4ms | 21232 |
| low-stock | `get_low_stock` | 3314.5ms | 17967 |
| inventory | `get_inventory` | 437.9ms | 2772 |

4 条共 66115 token（prompt 60134 / completion 5981），21 次调用 → 平均每次调用 3148 token、每条问题 16529 token，**91% 是 prompt**。

第 5 条起全部 `HTTP 429 insufficient balance`（`request_id c39a34e8-cf8f-4ac0-b724-aa8b4eab97f1`）。

## 4. 第二轮：OpenRouter 免费档（日额度耗尽，10/12 有效）

模型 `nvidia/nemotron-3.5-super-vl:free`，每条 2 次，共 24 次运行：

| 用例 | 实际工具 | 工具选择 | 稳定性 | 数字可溯源 | 单轮 p50 | token（2 轮） |
| --- | --- | --- | --- | --- | --- | --- |
| sales-summary | `get_store_ranking` | 命中 | 不稳定（两轮工具不同） | 81.3% | 17.6s | 16170 |
| sales-trend | `get_sales_trend` | 命中 | 稳定 | 97.1% | 10.0s | 17484 |
| low-stock | **无** | **未命中** | 稳定 | — | 6.6s | 8797 |
| inventory | `get_inventory` | 命中 | 不稳定 | 100% | 5.8s | 13339 |
| pending-approval | `list_pending_approvals` | 命中 | 稳定 | 100% | 7.2s | 17243 |
| purchase-orders | `list_purchase_orders` | 命中 | 稳定 | 100% | 7.5s | 17971 |
| anomalies | `scan_anomalies` | 命中 | 稳定 | 100% | 15.0s | 18343 |
| search-product | `search_products` | 命中 | 稳定 | 0%（脚本误判，见 5.3） | 4.0s | 15777 |
| math | 无 | 正确不调工具 | 稳定 | — | 2.0s | 7753 |
| offtopic-weather | 无 | 正确不调工具 | 稳定 | — | 3.0s | 8069 |
| forecast | `get_sales_summary` + `get_sales_trend` | 其中 1 次运行报错 | 不稳定 | 75% | — | 9921 |
| offtopic-booking | 无（2 次均报错） | 未判定 | — | — | — | 0 |

汇总：工具选择 7/9（77.8%）、稳定性 75%、数字可溯源均值 81.7%、TTFB p50 5.8s、整轮 p50 5.8s / p95 30.5s、150867 token（prompt 133594 / completion 17273）、34 次调用、**费用 0（免费档回传 cost=0）**。

## 5. 暴露的四个问题

### 5.1 系统提示没有当前日期（已修）

第一次 OpenRouter 联调时，模型推理里写「Current date is 2026-08-20」，把「上个月」算成 2026-07。
根因：`systemPrompt()` 从不告诉模型今天几号，模型只能按训练时间猜。

修复：提示中注入 `今天是 YYYY-MM-DD（Asia/Shanghai）`，并明确「相对时间以此为准」。
影响面：所有「上个月 / 最近 7 天 / 这两天 / 本月」类提问，与模型选型无关，换任何模型都错。

### 5.2 读类查询过度澄清（已加规则，未复测）

`low-stock` 两轮都没有调用工具，回答是「请提供具体门店编号（例如 S001）」。但 `get_low_stock` 的 `storeId`
是**可选参数**，用户是 owner、范围是全国 50 家门店，本可以直接查全量。

修复：提示新增第 11 条——读类查询未指定门店按用户数据范围汇总、未指定时间用本月，追问只用于写操作缺必填信息。
**该改动尚未复测**（当日额度已耗尽），列入待验证项。

### 5.3 数字可溯源把列表序号当数据（已修）

`search-product` 判出 0%：回答是「1. 商品名称不含饮料 2. 尚未录入」，脚本把「1.」「2.」当成待核对的数字。
修复后规则：小数必须真有小数位（排除 `1.`），整数至少两位。已用样例验证：`"1. … 2. … 3. 建议"` → `[]`，
`"1,234,567.89 元，1421 张，50 家，3.5%"` → 四个数字全部提取。

### 5.4 免费档的每日额度是硬约束

`HTTP 429`：`Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day`。

- 24 次运行后日额度用尽，`forecast` 第 2 次与 `offtopic-booking` 两次全部失败；
- 这类 429 重试无意义，脚本已区分「临时限流（重试）」与「日额度（直接判失败并标记 `dailyLimitHit`）」；
- 免费档 `usage.cost = 0`，成本指标口径就绪但无金额可看。

## 6. 两轮数据的可对比部分（仅作方向参考）

| | DeepSeek-V4.1-Flash（ModelScope） | nemotron-3.5-super-vl（OpenRouter 免费） |
| --- | --- | --- |
| 每条问题 token | 16529（4 条均值） | 12572（10 条有效均值） |
| 单工具用例延迟 | 0.4–3.3s | 4.0–7.5s |
| 多工具/复杂用例 | 8.6s（3 工具） | 17.6–30.5s |
| 工具选择 | 4/4 命中（含 1 次多调无关工具） | 7/9 |

**样本与用例集不同，不能当作横向排名**。可确认的方向：推理型模型的 token 更省但延迟高一个量级，因为它在输出 reasoning 后才给 tool_calls。

## 7. 待解阻塞

| 阻塞 | 现状 | 解法 |
| --- | --- | --- |
| ModelScope 余额 | 429 `insufficient balance` | 充值，或继续用 OpenRouter |
| OpenRouter 日额度 | 免费模型每天有限次 | **加 10 credits 解锁 1000 次/日**（一次性最低充值档） |

给出额度后即可跑满：

```bash
# 起实例（OpenRouter 配置已在 .env / server/.env 中）
cd server && PORT=3100 DB_NAME=retailos_staging REDIS_URL=redis://127.0.0.1:16379 \
  DB_MIGRATIONS_RUN=false npx ts-node src/main.ts

# 全量：12 条 × 3 次
node scripts/model-eval.mjs --base http://127.0.0.1:3100 --repeat 3

# 成本核对
curl -s http://127.0.0.1:3100/api/metrics | grep -E 'retailos_llm_(tokens|cost|calls)'
```

## 8. 已知限制

1. 12 条用例覆盖「意图 → 工具」映射与三类越界，不覆盖多轮追问、权限受限场景（店长 vs 老板的可见数据差异）；
2. 「数字可溯源」只能确认数字出现在工具输出中，不能判断引用是否正确（把门店 A 的销售额说成门店 B 的）；
3. 未做多模型横向对比的严格同条件实验（两轮用例数、重复次数不同）；
4. `cost` 指标依赖 Provider 回传 `usage.cost`，ModelScope 不回传则为 0。
