# RetailOS 经营工作台

面向连锁零售的经营管理演示系统：4 类角色登录后查看经营数据、管理库存与采购、处理退款，并可通过内置经营助手用自然语言查询数据、生成补货/采购/退款确认卡。

- 前端：Vue 3 + Vite + Element Plus + Pinia + ECharts
- 后端：NestJS + TypeORM + MySQL 8
- Agent：SSE 事件流（AG-UI 风格）+ 声明式 UI（A2UI 白名单）

## 目录结构

```text
retailos/
├─ src/                    前端源码（views / stores / components / features/agent）
├─ server/                 后端源码（NestJS 模块 + TypeORM 实体与迁移）
├─ scripts/                e2e、契约校验、架构守卫、密钥扫描、Chrome 探测
├─ deploy/nginx.conf       生产反向代理（含 SSE 关闭缓冲）
├─ screenshots/            e2e 产出的页面截图
├─ .github/workflows/ci.yml
├─ Dockerfile              前端镜像（构建后由 nginx 托管）
├─ server/Dockerfile       后端镜像
└─ docker-compose.yml
```

## 快速开始

前置：Node.js 22、MySQL 8、Chrome 或 Edge（仅 e2e 需要）。

### 1. 创建数据库

```bash
mysql -u root -p < server/scripts/init-mysql.sql
```

默认库名 `retailos`，账号 `retailos / retailos_dev`，仅用于本地开发。

### 2. 配置环境变量

```bash
cp server/.env.example server/.env
cp .env.example .env.local
```

- `server/.env`：数据库、JWT、模型配置；默认 `LLM_PROVIDER=rule`，无需外部模型即可运行。
- `.env.local`：前端默认 `VITE_AGENT_TRANSPORT=mock`；连接本地后端时改为 `sse`（示例已写在文件内）。

`.env` 与 `.env.local` 均已被忽略，不会进入版本库。

### 3. 安装依赖

```bash
npm ci
npm ci --prefix server
```

### 4. 启动

```bash
npm run server    # 后端 http://127.0.0.1:3000
npm run dev       # 前端 http://127.0.0.1:5173，/api 代理到 3000
```

Windows 上若 3000 报 `EACCES`（落入 `netsh interface ipv4 show excludedportrange` 的保留段），换端口启动：

```bash
PORT=3100 npm run server
VITE_API_PROXY_TARGET=http://127.0.0.1:3100 npm run dev
```

彻底恢复 3000 可用需管理员执行 `net stop winnat && net start winnat`（会重建 Hyper-V 保留段）。

首次启动会自动执行迁移并写入演示数据。

### 5. 演示账号

| 角色 | 用户名 | 密码 | 数据范围 |
| --- | --- | --- | --- |
| 企业老板 | `owner` | `retailos123` | 全国 |
| 区域经理 | `regional` | `retailos123` | 华东区 |
| 店长 | `store` | `retailos123` | 静安店 S001 |
| 仓库管理员 | `warehouse` | `retailos123` | 华东中心仓 |

## 环境变量

### 前端

| 变量 | 说明 |
| --- | --- |
| `VITE_AGENT_TRANSPORT` | `mock`（前端模拟，无需后端）或 `sse`（走后端） |
| `VITE_AGENT_API_URL` | SSE 地址，留空/`/api/agent/stream` 走同源代理 |
| `VITE_API_BASE_URL` | 留空走同源代理；直连后端时填 `http://127.0.0.1:3000` |

### 后端

| 变量 | 说明 |
| --- | --- |
| `DB_HOST` / `DB_PORT` / `DB_USER` / `DB_PASSWORD` / `DB_NAME` | MySQL 连接 |
| `DB_SYNCHRONIZE` | 必须为 `false`，结构变更走 migration |
| `DB_MIGRATIONS_RUN` | 启动时自动迁移，默认 `true` |
| `JWT_SECRET` | 令牌密钥，生产必须替换为随机长字符串 |
| `PII_ENCRYPTION_KEY` | 会员手机号、供应商联系方式加密密钥；32 字节 hex 或 base64，生产必填 |
| `PII_ENCRYPTION_OLD_KEYS` | 密钥轮换期间的旧密钥，逗号分隔；`dev` 哨兵仅限本地 |
| `LLM_PROVIDER` | `rule` / `stub` / OpenAI 兼容（`deepseek`、`modelscope` 等） |
| `LLM_BASE_URL` / `LLM_MODEL` / `LLM_API_KEY` | 真实模型配置，仅非 rule 模式需要 |
| `HOST` / `PORT` | 监听地址与端口，默认 `127.0.0.1:3000` |
| `CORS_ORIGINS` | 允许的前端来源，逗号分隔；未配置时使用本地默认列表 |
| `TRUST_PROXY` | 位于 Nginx 等代理后设为 `1`，用于取真实客户端 IP |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX` | 全局限流窗口与上限，默认 60000ms / 1200 次 |
| `JWT_EXPIRES_IN` | 令牌有效期，默认 `8h` |
| `METRICS_TOKEN` | 设置后访问 `/api/metrics` 需携带 `Authorization: Bearer <token>` |

## 常用脚本

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | 前端开发服务器（5173） |
| `npm run build` | 前端生产构建 |
| `npm run server` | 后端开发启动（ts-node） |
| `npm run db:reset` | 重置演示数据，保留 users / roles / migrations |
| `npm run e2e` | 主 e2e：登录、驾驶舱、Agent、审批、审计、移动端 |
| `npm run e2e:phase2` | 业务 e2e：商品、采购、库存、退款、分页搜索 |
| `npm run e2e:phase3` | 深化 e2e：导出、系统账号、Agent 确认卡 |
| `npm run e2e:concurrency` | 并发一致性：验收只入库一次、退款只成功一次 |
| `npm run test:server` | 服务层单元测试（退款、分页、采购状态机、PII、CSV、错误上报） |
| `npm run verify:agent` | A2UI / AG-UI 契约校验（8 项） |
| `npm run check:arch` | 架构守卫：Agent 层禁止直连数据库 |
| `npm run check:secrets` | 扫描已跟踪文件中的密钥与私钥 |
| `npm run security:check` | 安全回归：安全头、CORS、JWT 篡改、越权、SQL 注入、PII 脱敏 |
| `node scripts/security-probe-extra.mjs` | 补充安全探针：跨店 IDOR、storeId 绕过、退款金额篡改、alg=none、Agent 范围与 SSE 注入 |
| `node scripts/security-probe-logic.mjs` | 业务逻辑探针：导出作用域与脱敏、审批门店范围、鉴权先于存在性、分页边界、CSV 公式转义 |
| `node scripts/baseline-scan.mjs --web ... --api ...` | HTTP 安全基线：安全头、版本泄露、source map、敏感文件、目录列举、HTTP 方法、未授权、缓存、错误页、CORS、前端密钥（12 项） |
| `node scripts/load-test.mjs --scenario all` | 容量基线压测：订单分页 / 库存 / 驾驶舱 / Agent SSE，输出 RPS 与 p50/p95/p99 |
| `node scripts/lb.mjs --upstreams ...` | 轮询负载均衡（验证用，不缓冲 SSE、带 `X-LB-Upstream` 与 `/__lb/stats`） |
| `node scripts/dual-replica-drill.mjs --phase lb\|quota` | 双副本演练：流量分摊、SSE 不缓冲、指标可合并、并发下共享配额是否精确 |
| `node scripts/model-eval.mjs --repeat 3` | 真实模型量化评测（17 条）：工具选择、越界、多轮指代、角色越权、数字可溯源、延迟、token 成本 |
| `node scripts/alert-drill.mjs` | 告警演练：按 `deploy/alerts.example.yml` 阈值判断慢请求与前端错误是否应触发 |
| `bash scripts/deploy-drill.sh` | 发布/回滚演练：沙箱内验证健康检查门禁、失败自动回滚、`rollback.sh` 恢复上一版 |
| `node scripts/verify-mobile-sticky.mjs` | 移动端宽表首列固定验证（`NEGATIVE_CONTROL=1` 作为负向对照） |

e2e 说明：

- 每个 e2e 命令会自动重置演示数据，结束后恢复基线；
- 需要后端与前端已启动；各脚本默认端口为 4174 / 4175，建议统一指定：`$env:E2E_BASE_URL='http://127.0.0.1:4173'`；
- 指定端口：`$env:E2E_BASE_URL='http://127.0.0.1:4173'; npm run e2e`；
- 浏览器默认自动探测 Chrome/Edge，也可用 `CHROME_PATH` 指定。

## 数据运维

| 命令 | 说明 |
| --- | --- |
| `npm run db:backup` | mysqldump 备份到 `backups/`，默认保留 14 天（读取 `DB_PASSWORD`） |
| `npm run db:restore -- -File backups/xxx.sql -Yes` | 从备份恢复，覆盖当前库 |
| `npm run db:archive-audit -- --days 90 --dry-run` | 导出 N 天前审计记录为 JSONL；去掉 `--dry-run` 后删除 |
| `npm run db:reconcile` | 只读对账：退款金额与状态、负库存、采购时间戳、库存流水 |
| `npm --prefix server run pii:encrypt` | 加密存量会员手机号与供应商联系方式，支持 `-- --dry-run` |
| `npm --prefix server run pii:rotate -- --yes` | 用当前密钥重加密全部 PII，轮换旧密钥时使用 |
| `npm --prefix server run db:migration-drill` | 在临时库执行全量迁移、回滚 2 个版本并重跑，需 CREATE/DROP DATABASE 权限 |

PII 字段使用 AES-256-GCM 加密存储（`enc:v1:` 前缀），读取时由 TypeORM transformer 透明解密。店长只能看到脱敏后的会员手机号与供应商联系方式；老板、区域经理与仓库管理员按权限查看完整值。

密钥轮换步骤：

1. 新密钥写入 `PII_ENCRYPTION_KEY`，旧密钥写入 `PII_ENCRYPTION_OLD_KEYS`，重启服务确认读取正常；
2. `npm --prefix server run pii:rotate -- --yes` 用新密钥重加密存量数据；
3. 确认无 `pii_decrypt_failed` 日志后移除 `PII_ENCRYPTION_OLD_KEYS` 并重启。

定时执行示例：

- Windows：`powershell -ExecutionPolicy Bypass -File scripts/register-maintenance-tasks.ps1`
  - 每日 02:00 备份、06:30 对账、每周日 03:30 审计归档；
  - 卸载：追加 `-Unregister`；
  - 日志：`backups/maintenance.log`。
- Linux cron：

```cron
0 2 * * *  cd /opt/retailos && npm run db:backup
30 6 * * * cd /opt/retailos && npm run db:reconcile
30 3 * * 0 cd /opt/retailos && npm run db:archive-audit -- --days 90
```

建议每次发布前跑一次 `db:reconcile` 与恢复演练，确认备份可用。

## 经营助手

- **rule（默认）**：规则场景，覆盖销售/库存/商品/采购单查询、补货申请、采购单提交与审批、退款申请；写操作先出确认卡。
- **stub**：本地确定性模型，用于自动化测试。
- **真实模型**：任何 OpenAI 兼容接口；只输出 JSON Schema 组件描述，服务端白名单校验后渲染，禁止直出 HTML/CSS。

接真实模型只需四个变量（示例为 ModelScope 托管的 DeepSeek，其他 OpenAI 兼容服务同理）：

```bash
LLM_PROVIDER=openai
LLM_BASE_URL=https://api-inference.modelscope.cn/v1
LLM_MODEL=deepseek-ai/DeepSeek-V4.1-Flash-1017
# 最后一行填你自己的 key，切勿提交真实值
LLM_API_KEY=
```

两点注意：`LLM_BASE_URL` 要带 `/v1`（客户端会自行拼接 `/chat/completions`）；`LLM_PROVIDER` 只是标识，具体模型由 `LLM_MODEL` 决定。

换 OpenRouter 只改这三行（注意是 `/api/v1`，不是 Claude Code 用的 `/api`）：

```bash
LLM_BASE_URL=https://openrouter.ai/api/v1
LLM_MODEL=nvidia/nemotron-3.5-super-vl:free
# 填你自己的 key，切勿提交真实值
LLM_API_KEY=
```

OpenRouter 的 `:free` 模型有每日请求上限，且回传 `usage.cost = 0`；付费模型才会填 `retailos_llm_cost_usd_total`。

免费额度按天计，用完要等次日，因此支持多段配置顺序兜底。**每段可以是不同供应商**（base url、模型、key 都可以不同）：

```bash
LLM_1_BASE_URL=https://<供应商A>/v1     # 第一段，优先
LLM_1_MODEL=<模型A>
LLM_1_API_KEY=

LLM_2_BASE_URL=https://api-inference.modelscope.cn/v1
LLM_2_MODEL=deepseek-ai/DeepSeek-V4.1-Flash-1017
LLM_2_API_KEY=
```

编号从 1 到 5，连续排列；**没有 API key 的段会被跳过**（方便先占位、后填 key）。

某段返回 401/402/403/429，或错误里含 quota/balance/额度 时，自动切到下一段并重试（切换发生在收到响应头之前，还没有任何内容推给前端，重试是安全的）。切换是**进程内粘性**的，不会回头反复试探。

可观测：`retailos_llm_fallback_switches_total`、`retailos_llm_active_profile_index`，日志 `llm_fallback_switch index=1 total=2 host=… model=…`（只打 host，不打 key）。

兼容旧写法：若没有任何 `LLM_N_*`，回退到 `LLM_BASE_URL`/`LLM_MODEL`/`LLM_API_KEY` + `LLM_API_KEY_FALLBACK`（多段共用 `LLM_FALLBACK_BASE_URL`/`LLM_FALLBACK_MODEL`）。
工具调用走 OpenAI 的 `tools` / `tool_calls` 协议，不支持该协议的模型会退化为纯文本回答。

销售类工具（`get_sales_summary` / `get_sales_trend` / `get_store_ranking`）支持三种时间口径：`range=today|week|month`（**自然周期至今**：今日 / 本周一至今 / 本月 1 日至今）、`month=YYYY-MM`（自然月，按天分桶）、`year=YYYY`（自然年，按月分桶），优先级 `month > year > range`。环比一律与「等长的上一周期」比较（本月 1–3 日 vs 上月 1–3 日）。

成本可观测：请求体带 `stream_options.include_usage`，服务端把 Provider 回传的用量累加到
`retailos_llm_calls_total` 与 `retailos_llm_tokens_total{kind="prompt|completion"}`，
可直接按实例统计花费；量化评测口径与已取得的数据见 `docs/model-eval.md`。

## 可观测性

| 端点 | 用途 |
| --- | --- |
| `GET /api/health` | 完整健康检查（含数据库） |
| `GET /api/health/live` | 存活探针，不依赖数据库 |
| `GET /api/health/ready` | 就绪探针，数据库不可用时返回 503 |
| `GET /api/metrics` | Prometheus 文本指标（请求数、耗时、5xx、前端错误、DB 状态、运行时长） |

访问日志为单行 JSON（`event=http_request`，含 service、requestId、traceId、耗时、状态码、慢请求标记）；Nest 框架日志为 `event=nest_log`，前端上报为 `event=client_error`，均可直接由 Loki / CloudWatch / ELK 采集。

- `LOG_LEVEL`：`debug` / `info` / `warn` / `error`，默认 `info`；
- `LOG_FILE`：可选，追加写入文件；`LOG_FILE_MAX_MB`（默认 20）与 `LOG_FILE_KEEP`（默认 5）控制滚动；
- 前端错误：全局捕获 Vue、`window.onerror` 与 `unhandledrejection`，上报到 `POST /api/client-errors`，同一错误 60 秒去重、每次会话最多 20 条；指标为 `retailos_client_errors_total{source=...}`；
- 采集示例：`deploy/promtail.example.yml`（Docker stdout → Loki），也可用 Fluent Bit / Vector 采集同样的 JSON 行。

### 多实例部署

服务本身无状态，可以直接起多副本，但有三件事必须一起做：

| 项 | 做法 | 不做的后果 |
| --- | --- | --- |
| 限流计数 | 设 `REDIS_URL`（如 `redis://127.0.0.1:6379`），用 Redis 共享计数 | 每台机器各自放行，总配额被放大 N 倍 |
| 指标聚合 | 每个实例分别抓 `/api/metrics`（Prometheus 多 target），耗时用 `histogram_quantile()` 聚合 | summary 的分位数不可跨实例合并，p95 会失真 |
| 数据库迁移 | 部署时跑一次 `npm --prefix server run migration:run`，实例启动设 `DB_MIGRATIONS_RUN=false` | 多实例同时启动会并发执行迁移，可能互相锁表 |

其他约束：

- 未配置 `REDIS_URL` 或 Redis 不可用时自动降级为进程内计数，**只对单实例正确**，日志会打 `rate_limit_redis_failed_fallback`；
- `/api/health*` 与 `/api/metrics` 不参与限流，避免流量高峰把监控自己限成 429；
- Agent 走 SSE 长连接，负载均衡需支持流式响应（不要开响应缓冲）；
- 各环境使用独立数据库（开发 `retailos`、准 staging `retailos_staging`），避免测试互相污染。

详细的 Redis 与 staging 独立库部署步骤见 `docs/deploy-redis-staging.md`。

实测数据与解读见 `docs/lb-dual-replica.md`（双副本 + 负载均衡压测，2026-12-03）：订单分页在并发 40 下吞吐 68 → 87.6 RPS（+29%），p95 798 → 929ms（+16%），说明瓶颈已转移到共享 MySQL；并发 400 时共享配额仍精确等于单窗口上限。负载均衡生产配置见 `deploy/nginx-lb.example.conf`（SSE 必须 `proxy_buffering off`）。

### 监控与告警

- 抓取配置示例：`deploy/prometheus.example.yml`；
- 告警规则示例：`deploy/alerts.example.yml`（数据库不可用、5xx 比例、慢请求、5xx 突增、前端错误突增，以及黑洞型故障：抓取中断、就绪探针失败、在飞请求不回落、探活结果过期）；
- 限流后端：`RetailOSRateLimitFallback` / `RetailOSRateLimitRedisErrors` 由请求驱动，零流量时不会更新；因此额外接入 `redis_exporter`（`deploy/prometheus.example.yml` 的 `job_name: redis`），用 `redis_up` / `up` 做主动探测，补 `RetailOSRedisDown`、`RetailOSRedisExporterDown`、`RetailOSRedisNoMemoryLimit` 三条规则；
- 黑洞型故障专用指标：`retailos_http_inflight_requests`（请求进入后不结束会持续升高）与 `retailos_db_health_age_seconds`（探活被阻塞时增大）；`/api/metrics` 只读后台探活缓存，数据库挂起时仍可抓取；
- 探针：`/api/health/live`（存活）、`/api/health/ready`（就绪）；
- 若设置 `METRICS_TOKEN`，在 Prometheus 中用 `authorization.credentials_file` 提供令牌。
- 日志：设置 `LOG_FILE` 可直接采集文件，Docker 部署可直接复用 `deploy/promtail.example.yml`。

### 发布清单

1. `npm run test:server`；
2. `npm run check:secrets` 与依赖审计；
3. `npm run db:reconcile` 确认无对账异常；
4. `npm run db:backup` 留恢复点；
5. 确认 CI 全绿后打 tag：`git tag vX.Y.Z && git push origin vX.Y.Z`；
6. 部署后检查 `/api/health/ready` 与 `/api/metrics`。

`master` 已启用分支保护，要求 `build-and-smoke` 与 `e2e` 两个检查通过。需要收紧为「必须 PR、管理员不可绕过」时：

```powershell
npm run security:protect-branch -- --dry-run
$env:GITHUB_TOKEN='fine-grained-token'
npm run security:protect-branch
```

- Token 需要 `Administration: write` 权限；
- 收紧后 `master` 只能通过 PR 合入，管理员也不能直接推送；请先确认团队已采用 PR 流程。

## 质量门禁

- 单元测试：退款计算、分页归一、采购状态机、PII 加解密、CSV 注入防护、前端错误上报校验；
- 契约：`verify:agent` 8/8；
- 架构：`check:arch` 通过；
- 安全：`check:secrets` 无命中，依赖审计无高危漏洞，`security:check` 14 项通过；
- 迁移：`db:migration-drill` 在临时库完成全量迁移 + 回滚 + 重跑；
- 回归：主 e2e、phase2、phase3、并发一致性全部通过（rule 模式，无外部模型依赖）。

CI 见 `.github/workflows/ci.yml`：`build-and-smoke` 负责安装、迁移回滚演练、密钥扫描、契约、架构、构建、健康检查、smoke 与安全自检；`e2e` 负责 MySQL + 后端 + 前端 + 四套浏览器/接口回归。

## 部署（可选）

### HTTPS 与安全

- 反向代理示例：`deploy/nginx-tls.example.conf`（HTTP→HTTPS、TLS 1.2/1.3、HSTS、SSE 关闭缓冲）；
- 证书可用 Let's Encrypt：

```bash
certbot certonly --nginx -d retail.example.com
```

- 后端环境变量：
  - `TRUST_PROXY=1`（取真实客户端 IP）；
  - `CORS_ORIGINS=https://retail.example.com`（多个用逗号分隔）；
  - 生产 `JWT_SECRET` 至少 32 位随机字符串。
- 示例中 HSTS 默认注释，确认证书与 HTTPS 正常后再开启。
- 验证：
  - `curl -I https://retail.example.com/api/health/ready`；
  - 检查证书链、HSTS、CORS 与 SSE 长连接。

### 发布流水线（staging / production）

- 工作流：`.github/workflows/deploy.yml`，手动选择环境与 ref，勾选 `rollback` 可回滚上一版；
- 服务器目录：

```text
/opt/retailos/
├─ releases/<git-sha>/     # 每次发布独立目录
├─ current -> releases/... # 当前版本软链
├─ shared/.env             # 生产环境变量（含 PII_ENCRYPTION_KEY）
└─ previous-release        # 上一成功版本，供回滚
```

- 首次准备：
  - 创建 `retailos` 用户与上述目录，`shared/.env` 权限设为 600；
  - 安装 `deploy/retailos.service` 到 `/etc/systemd/system/` 并 `systemctl enable retailos`；
  - Nginx 静态目录指向 `/opt/retailos/current/dist`，`/api` 反代到 `127.0.0.1:3000`。
- GitHub Secrets：`DEPLOY_HOST`、`DEPLOY_USER`、`DEPLOY_SSH_KEY`，可选 `DEPLOY_PORT`、`DEPLOY_PATH`、`DEPLOY_KNOWN_HOSTS`；
- 服务器需安装 Node.js 22 与 npm，部署用户需有 `sudo systemctl restart retailos` 权限（建议配置 NOPASSWD）；
- `deploy/deploy.sh` 依次执行解压、`npm ci --omit=dev`、迁移、切换软链、重启与健康检查；健康检查失败会自动切回上一版；
- `deploy/rollback.sh` 用于手动回滚，同样带健康检查。

### 容器

```bash
docker compose up -d --build
```

- 前端由 nginx 托管并反向代理 `/api`，SSE 已关闭缓冲；
- 生产必须替换 `DB_PASSWORD`、`JWT_SECRET` 与 `PII_ENCRYPTION_KEY`，并在外层配置 HTTPS；
- 仅需容器时也可分别构建 `Dockerfile` 与 `server/Dockerfile`。

## 已知边界

- 单企业、以门店为数据范围，未实现多租户隔离；
- PII 加密覆盖会员手机号与供应商联系人/电话；会员姓名、订单会员名与审计操作人仍为明文，用于搜索与审计追溯；
- 更换 `PII_ENCRYPTION_KEY` 时需短暂保留 `PII_ENCRYPTION_OLD_KEYS` 并执行 `pii:rotate`，完成后再移除旧密钥；
- 迁移回滚演练需要临时库的 CREATE/DROP 权限；`PiiEncryption` 的 down 为安全空回滚，生产回退请使用备份恢复；
- `security:check` 是可重复的安全回归探针，不替代第三方渗透测试；
- 指标、限流与日志文件为单实例内存/本地实现，集中日志与告警需按 `deploy/` 示例接入 Loki / Prometheus；
- 退款为演示流程，未接入真实支付渠道与对账系统。

上线前仍需完成第三方渗透测试、PII 密钥轮换方案，并把分支保护收紧为要求 PR、禁止管理员绕过。
