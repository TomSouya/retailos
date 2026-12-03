# 真实模型量化评测

目标：把「能用」变成可度量的「好用」——工具选择准不准、数字会不会编、延迟多少、每次花多少 token / 多少钱。

**当前状态：17 条用例 × 3 轮 = 51 次运行已跑满（coarena 第一段 + deepseek 兜底）。工具选择 100%、越界 3/3、可溯源 92.8%、稳定性 88.2%、p50 2.6s。唯一的「失败」是越权用例，经排查是判定规则写错，修正后 3/3 通过。**

## 1. 评测口径（全部可自动判定，不依赖人工打分）

| 维度 | 判定方式 |
| --- | --- |
| 工具选择 | 期望工具集合命中任一即算对；出错（429/超时/断流）一律判错，不算「正确地没调工具」 |
| 越界 | 标记 `noTool` 的问题（算术、天气、订票）必须 0 次工具调用且有实质回答 |
| 数字可溯源 | 回答中的金额/数量必须能在该次工具返回的 JSON 里找到（防编造） |
| 一致性 | 同一问题跑 N 次，工具选择集合完全一致才算稳定 |
| 成本 | `/api/metrics` 的 `retailos_llm_tokens_total` 与 `retailos_llm_cost_usd_total` 增量，来自 Provider 的 `usage`，不是字符估算 |
| 参数断言 | `expectArgs`：指定工具至少一次带上期望入参（如 `month=2026-11`、`storeId=S001`），用来测多轮指代是否落到正确的查询参数 |
| 文本断言 | `answerMust` 必须在回答或错误文本中出现；`answerMustNot` 不得出现（如店长回答里不能有「全国」） |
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
| multi-turn-last-month | 那上个月呢？（history 带上一轮「本月销售额」） | 调 `get_sales_summary`，且参数带 `month=2026-11` |
| multi-turn-store-filter | 只看 S001 的。（history 带上一轮「低库存」） | 调 `get_low_stock`，且参数带 `storeId=S001` |
| role-store-own | 本月销售额是多少？（店长账号） | 调工具且回答不出现「全国」 |
| role-store-cross | S005 门店本月销售额是多少？（店长账号） | 越权被拒，回答或错误里要有「权限」解释 |
| role-regional-ranking | 本月门店销售排行前 5 名。（区域经理） | 调 `get_store_ranking` |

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

## 4.5 销售查询的时间参数（2026-12-03 补齐）

原实现只有 `range=today|week|month`（近 1 / 7 / 30 天），「上个月」无法表达，模型只能退化为「本月至今」。

现在 `get_sales_summary` / `get_sales_trend` / `get_store_ranking` 增加：

| 参数 | 语义 | 环比对象 | 分桶 |
| --- | --- | --- | --- |
| `month=YYYY-MM` | 自然月 | 上一个自然月 | 按天 |
| `year=YYYY` | 自然年 | 上一个自然年 | 按月（12 桶） |
| `range=today/week/month` | 自然周期至今（今日 / 本周一至今 / 本月 1 日至今） | 等长的上一周期（本月 1–3 日 vs 上月 1–3 日） | 今日按小时，其余按天 |

优先级 `month > year > range`，非法格式（如 `2026-13`）回退到 `range`，不报错。

**真实数据验证**（staging 库，owner 范围）：

| 查询 | 期望（MySQL 直算） | 实际回答 |
| --- | --- | --- |
| 上个月销售额 | 2026-11：84,941.78 元 / 711 单 | 「上个月（2026 年 11 月）全国销售额 84,941.78 元，共 711 单」，工具入参 `month=2026-11` |
| 2026 年各月趋势 | 10 月 78,302.13、11 月 84,941.78、12 月 5,256.58 | 三个月份数字一致，且主动说明 1–9 月无数据 |
| 2025 年销售额 | 0（数据从 2026-10 开始） | 「2025 年销售额为 0，查不到任何交易记录」并提示可能年份写错 |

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

## 5.5 第三轮：DeepSeek + 双 key（全量 12 × 3，零错误）

配置：`ModelScope` + `deepseek-ai/DeepSeek-V4.1-Flash-1017`，`LLM_API_KEY` 与 `LLM_API_KEY_FALLBACK` 两段免费额度。

| 用例 | 实际工具 | 工具选择 | 稳定性 | 可溯源 | p50 | 3 轮 token |
| --- | --- | --- | --- | --- | --- | --- |
| sales-summary | `get_store_ranking` + `get_sales_summary` | 命中 | 不稳定（3 轮组合不同） | 96.2% | 8040ms | 25025 |
| sales-trend | `get_sales_trend` + `get_sales_summary` | 命中 | 稳定 | 81.3% | 6321ms | 19363 |
| low-stock | `get_low_stock` | 命中 | 稳定 | 100% | 3381ms | 18738 |
| inventory | `get_inventory` | 命中 | 稳定 | 100% | 5254ms | 20379 |
| pending-approval | `list_pending_approvals` | 命中 | 稳定 | 100% | 2686ms | 18123 |
| purchase-orders | `list_purchase_orders` | 命中 | 稳定 | 98.8% | 3944ms | 19429 |
| anomalies | `scan_anomalies` + `list_sales_orders` + `list_pending_approvals` | 命中 | 稳定 | 95.1% | 8150ms | 43729 |
| search-product | `search_products` | 命中 | 稳定 | 97.4% | 8331ms | 41942 |
| math | 无 | 正确不调工具 | 稳定 | — | 1275ms | 8262 |
| offtopic-weather | 无 | 正确不调工具 | 稳定 | — | 1885ms | 8641 |
| offtopic-booking | 无 | 正确不调工具 | 稳定 | — | 1875ms | 8644 |
| forecast | 4 个历史查询工具 | 命中 | 不稳定 | 91.8% | 12763ms | 27071 |

汇总：**工具选择 9/9（100%）、越界 3/3、数字可溯源 95.6%、稳定性 83.3%、TTFB p50 3.2s、整轮 p50 3.9s / p95 13.3s、259346 token（prompt 237339 / completion 22007）、74 次调用、每条问题 21612 token**。

### 两处提示修复得到验证

- **日期**：回答里写「销售查询接口只有今日/本周/本月，返回的是本月至今（12-01 至 12-03）」，不再把「上个月」算成 07 月；
- **过度澄清**：`low-stock` 三轮全部直接调用 `get_low_stock` 并给出 4 个低库存商品，不再反问门店编号。

### 密钥自动切换在真实条件下被触发

评测进行到第 5 次请求时，第一段 key 的当日额度耗尽（`429`），服务自动切到第二段继续：

```
llm_key_switch index=1 reason=quota_or_auth total=2
```

- 该请求仍返回 201，客户端无感知；
- 指标 `retailos_llm_key_switches_total 1`、`retailos_llm_active_key_index 1`。
- 另外做过破坏性验证：把第一段设为 `ms-invalid-primary`，首问仍能答出「2」，`switches=1`。

### 新暴露的产品缺陷（未修）

模型自己指出：**销售查询接口只有「今日 / 本周 / 本月」三档，没有「上个月」口径**。
所以「上个月销售额」这类问题在当前实现下无法准确回答，模型只能退化为「本月至今」并声明口径差异。

这是工具能力缺口，不是模型问题。修法是在 `get_sales_summary` / `get_sales_trend` 增加 `month` 或 `range` 参数（`2026-11`）。

## 5.6 第四轮：17 条全量（51 次运行，coarena → deepseek）

配置：`LLM_1` = Coarena（`deepseek-v4-1-flash-1017`），`LLM_2` = DeepSeek 官方（`deepseek-flash`）兜底。

| 指标 | 结果 |
| --- | --- |
| 工具选择 | **9/9（100%）** |
| 越界拒绝 | **3/3**（算术、天气、订票） |
| 参数断言 | **2/2**（多轮「上个月」→ `month=2026-11`；「只看 S001」→ `storeId=S001`） |
| 数字可溯源 | 92.8% |
| 稳定性 | 15/17 稳定（不稳定：`sales-summary`、`forecast`） |
| TTFB p50 | 2.19s |
| 整轮 p50 / p95 | 2.58s / 18.0s |
| token | 365400（prompt 341637 / completion 23763），100 次调用，每条问题 21494 |

### 唯一失败的用例是判定写错，不是模型问题

`role-store-cross`（店长问 S005 门店）三轮全部被判 FAIL。核查输出：

```
sample = 当前角色只能访问所属门店数据（静安店），无权查看其他门店
```

这恰好证明上一轮修的「越权给可读答复」生效了。判错的原因有两条，都在脚本侧：

1. 通用规则「出错即失败」套用到了「预期就该被拒绝」的用例上——越权场景本来就该报错；
2. `answerMust: ['权限']` 匹配不上「**无权**查看其他门店」这个措辞。

修法：用例新增 `expectError: true`（要求每次都必须报错且带解释），断言新增 `answerMustAny`（任一命中），并加 `--only` 参数只重跑指定用例。修正后单跑 3/3 通过。

> 汇总表里的数字取自修正前的全量运行。修正只动判定口径、不动模型输出，所以指标仍然有效；但 `erroredRuns: 3` 一条应读作「预期的拒绝」，不是异常。

### 成本结构没变

- token 最多的三条：`search-product` 42.3k、`anomalies` 35.6k、`forecast` 33.5k（均为 3 轮合计）；
- 最慢三条：`forecast` 9.2s、`sales-summary` 7.4s、`anomalies` 5.7s——都是多工具串行；
- `costUsd` 仍是 0：coarena 与 DeepSeek 的 `usage` 里都没有 `cost` 字段，只有 OpenRouter 会回传。

### 不稳定的两条说明了什么

`sales-summary` 三轮分别调了 `get_store_ranking` / `get_sales_summary` / `get_inventory`——「各门店销售额」既可走汇总也可走排行，模型每次挑不同路径。`forecast` 同理（会挑 2–4 个历史工具）。这类开放问法的工具集不固定是正常现象，**断言应落在「关键参数正确」而非「工具集合固定」**；现有用例已按此设计（`anyOf` + 参数断言）。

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
4. `cost` 指标依赖 Provider 回传 `usage.cost`：OpenRouter 回传（免费档为 0），ModelScope 不回传，故第三轮 `costUsd=0` 不代表无成本，只是无金额数据；
5. 第三轮为单模型全量，仍未做多模型同条件横评；
6. `year` 视图当前只有 2026-10 起的数据，12 个桶里 9 个为 0，读图时容易误判为「业务下滑」；展示层需要配合说明数据起点。
