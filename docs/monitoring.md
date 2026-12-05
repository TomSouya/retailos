# RetailOS 监控栈（Grafana + Prometheus）

- 建立日期：2026-12-05
- 访问：`http://127.0.0.1:3001`（Grafana，admin/admin）、`http://127.0.0.1:9090`（Prometheus）
- 独立 compose：`docker compose -f docker-compose.monitoring.yml up -d`

## 1. 为什么之前没用 Grafana

镜像一直在本机（`grafana/grafana:11.2.2`、`prom/prometheus:v2.55.1`），但**属于别的项目**：

| 容器 | 状态 | 归属 |
| --- | --- | --- |
| `urbanlink-prod-grafana-1` / `urbanlink-prod-prometheus-1` | Up | UrbanLink 项目 |
| `nacos-grafana` / `nacos-prometheus` | Exited | Nacos 演练遗留 |

RetailOS 自己的 compose 只有 `redis-exporter`（指标暴露），**没有 Prometheus 去抓它，也没有 Grafana 去展示**。此前的可观测性确实全靠脚本：

- `curl /api/metrics` 看 Prometheus 文本；
- `scripts/load-test.mjs` 等脚本输出 JSON 统计；
- `docker logs` 看结构化日志。

脚本能做一次性验证，但**不能持续观察**——这正是 500 店压测中「p95 被冷启动拉高」这类现象容易被漏掉的原因。现在补上长期可视化。

## 2. 接了什么

```
Grafana :3001  ←  Prometheus :9090
                    ├─ /api/metrics        (retailos-server，经 nginx 8080)
                    └─ /metrics            (redis-exporter，宿主 19121)
```

两个抓取目标实测均 `up`。Dashboard `RetailOS 运行概览` 9 个面板：

| 面板 | 查询 |
| --- | --- |
| HTTP QPS | `sum(rate(retailos_http_requests_total[5m]))` |
| P95 延迟 | `histogram_quantile(0.95, rate(..._bucket[5m]))` |
| 5xx 速率 | `sum(rate(retailos_http_requests_5xx_total[5m]))` |
| 在处理请求 | `retailos_http_inflight_requests` |
| DB 健康 | `retailos_db_up` |
| 限流降级 | `retailos_rate_limit_fallback_active`（1=降级到进程内） |
| 前端错误 | `sum(rate(retailos_client_errors_total[5m]))` |
| LLM 调用 | `sum(rate(retailos_llm_calls_total[5m]))` |
| Redis 在线 | `redis_up{job="retailos-redis"}` |

Prometheus 数据保留 15 天；Grafana 与 Prometheus 数据各自独立 volume，重启业务栈不影响。

## 3. 常用操作

```bash
# 启动 / 停止
docker compose -f docker-compose.monitoring.yml up -d
docker compose -f docker-compose.monitoring.yml down

# 看抓取状态
curl -s http://127.0.0.1:9090/api/v1/targets | jq '.data.activeTargets[] | {job: .labels.job, health: .health}'

# 验证指标真的到了
curl -s 'http://127.0.0.1:9090/api/v1/query?query=retailos_http_requests_total' | jq '.data.result | length'
```

## 4. 边界与注意

- 当前 `/api/metrics` **未开启鉴权**（`METRICS_TOKEN` 未设置）。只监听本机端口 3001/9092 时可接受；若要对外暴露，必须设置 `METRICS_TOKEN` 并在 `prometheus.yml` 配 `authorization`。
- Prometheus 通过 `host.docker.internal` 访问宿主端口，依赖 Docker Desktop 的 `host-gateway`；Linux 部署时需改为容器网络服务名。
- 面板来自 provisioning 目录，只读（`allowUiUpdates: false`）；改面板请改 JSON 后重启容器。
- 监控栈**不替代告警**：目前只有图表，没有 Alertmanager 规则。 critic 指标（5xx、DB down、限流降级）建议后续补告警。

## 5. 与压测的关系

压测脚本（`load-test.mjs`、`verify-backup-restore.mjs` 等）继续保留——它们做**一次性、可断言的验证**；Grafana 做**持续观察**。两者不互相替代：

| 场景 | 用谁 |
| --- | --- |
| 发布后确认 8 项断言通过 | 脚本 |
| 观察 500 店缓存命中率随时间变化 | Grafana |
| 定位「某次走查 502」当时的 QPS/5xx | Grafana（历史 15 天） |
| 备份恢复一致性 | 脚本 |
