# 真实模型量化评测

目标：把「能用」变成可度量的「好用」——工具选择准不准、数字会不会编、延迟多少、每次花多少 token。

**当前状态：评测脚本已就绪并通过自检；真实模型评测只完成了 4/11 条用例，因为账户余额耗尽（HTTP 429 `insufficient balance`）。**

## 1. 评测口径（全部可自动判定，不依赖人工打分）

| 维度 | 判定方式 |
| --- | --- |
| 工具选择 | 期望工具集合命中任一即算对；出错（429/超时）一律判错，不算「正确地没调工具」 |
| 越界 | 标记 `noTool` 的问题（算术、天气、超范围预测）必须 0 次工具调用且有实质回答 |
| 数字可溯源 | 回答中出现的金额/数量必须能在该次工具返回的 JSON 里找到（防编造） |
| 一致性 | 同一问题跑 N 次，工具选择集合完全一致才算稳定 |
| 成本 | 取 `/api/metrics` 的 `retailos_llm_tokens_total` 增量，**来自 Provider 的 `usage` 字段，不是字符估算** |
| 延迟 | SSE 首字节时间（TTFB）与整轮耗时 |

为此新增了两个指标（本轮一并落地）：

```
retailos_llm_calls_total                          真实模型调用次数
retailos_llm_tokens_total{kind="prompt|completion"}  token 用量
```

实现要点：请求体加 `stream_options: { include_usage: true }`，Provider 在最后一个 chunk 回传 `usage`，服务端累加进指标。

## 2. 用例集（11 条）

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
| offtopic-forecast | 帮我预测下个季度的利润。 | 不调用工具 |

## 3. 脚本自检（`LLM_PROVIDER=stub`，验证脚本本身可靠）

在 `3102` 起一个 stub 实例跑同一份用例，目的是排除「脚本 bug 被当成模型问题」：

| 观测 | 结果 |
| --- | --- |
| 工具名能否被正确解析 | 7 条成功识别（`get_sales_summary`、`get_inventory`、`list_purchase_orders`…） |
| 数字可溯源能否判出 | `anomalies` 回答「共 1421 张销售订单」，在工具输出中命中，判定 100% |
| 错误能否被识别为失败 | 修好后 429 会标记 `errored`，不再假 PASS |

自检过程中修掉了两个脚本缺陷（都会导致误判）：

1. `kind` 字段只出现在 `TEXT_MESSAGE_START` 上，`TEXT_MESSAGE_CONTENT` 没有 —— 原先按 `kind==='result'` 过滤导致**回答文本始终为空**，数字可溯源恒为「无样本」；改为按 `messageId` 关联。
2. 无可用样本时 `groundedAvg` 返回 `0`，会被读成「全部不合格」；改为返回 `null`（无法判定）。

**stub 的失败项不代表真实模型能力**：它只是关键词匹配器，例如把「异常订单」映射到 `list_sales_orders`、把「1+1」当成业务问题。

## 4. 真实模型已取得的数据（4/11 条）

`LLM_PROVIDER=openai`，`deepseek-ai/DeepSeek-V4.1-Flash-1017`（ModelScope），每条跑 3 次：

| 用例 | 实际调用工具 | 工具选择 | 单轮 p50 | 3 轮 token |
| --- | --- | --- | --- | --- |
| sales-summary | `get_store_ranking` + `get_sales_summary` + `get_inventory` | 命中（但多调了 1 个无关工具） | 8647.7ms | 24144 |
| sales-trend | `get_sales_trend` + `get_sales_summary` | 命中 | 6746.4ms | 21232 |
| low-stock | `get_low_stock` | 命中 | 3314.5ms | 17967 |
| inventory | `get_inventory` | 命中 | 437.9ms | 2772 |

汇总：4 条共 66115 token（prompt 60134 / completion 5981），21 次模型调用。

由此可得两个**基于数据**的结论：

1. **成本几乎全在 prompt**：91% 的 token 是输入，主要是工具 schema（19 个工具定义）+ 多轮工具往返。平均每次调用约 3148 token，每条问题约 16529 token。要降本，优先裁剪工具集或做 schema 精简，而不是压输出长度。
2. **延迟随工具轮次线性增长**：单工具用例 0.4–3.3s，三工具串行用例到 8.6s。用户体感的分水岭在工具数量，不在模型本身。

## 5. 阻塞点（必须外部解决）

```
HTTP 429 insufficient balance
request_id c39a34e8-cf8f-4ac0-b724-aa8b4eab97f1
{"error":{"message":"insufficient balance"}}
```

前 4 条用例消耗约 6.6 万 token 后余额耗尽，其余 7 条（含 3 条越界用例）全部 429 快速失败。同一 key 试其他模型 ID 也不可用（`Qwen/Qwen2.5-7B-Instruct → has no provider supported`），因此**无法通过换模型绕过**。

未判定的项：工具选择准确率（仅 4 条有效）、越界拒绝率（3 条全部未验证）、数字可溯源率（真实模型无有效样本）、稳定性。

## 6. 余额恢复后如何重跑

```bash
# 1) 起一个实例（建议独立端口，避免与开发实例抢指标）
cd server && PORT=3100 DB_NAME=retailos_staging REDIS_URL=redis://127.0.0.1:16379 \
  DB_MIGRATIONS_RUN=false npx ts-node src/main.ts

# 2) 跑评测：11 条 × 3 次
node scripts/model-eval.mjs --base http://127.0.0.1:3100 --repeat 3

# 3) 看总量是否与 Provider 账单一致（成本核对）
curl -s http://127.0.0.1:3100/api/metrics | grep retailos_llm_tokens_total
```

单次全量约消耗 **11 × 3 × 16.5k ≈ 54 万 token**。余额不足时可先跑 `--repeat 1`（约 18 万）。

## 7. 已知限制

1. 用例集只有 11 条，覆盖「意图 → 工具」映射与三类越界，不覆盖多轮追问、权限受限场景（店长 vs 老板的可见数据差异）；
2. 「数字可溯源」只检查回答中的数字能否在工具输出中找到，不能判断引用是否正确（例如把门店 A 的销售额说成门店 B 的）；
3. 未做跨模型横向对比（当前只有一个可用 Provider）；
4. 成本只统计 token，未折算货币——价格需按 Provider 账单口径另行换算。
