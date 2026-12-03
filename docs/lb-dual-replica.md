# 双副本 + 负载均衡压测

结论先说：**两个副本可以正常共用一个限流配额，SSE 经负载均衡不被缓冲，指标能跨实例合并；但订单分页这类 DB 密集端点的吞吐只提升约 29%，瓶颈已经转移到共享 MySQL。**

本文记录 2026-12-03 在本机（Windows + Docker Desktop）的实测过程与数据，脚本可重跑。

## 1. 环境与方法

| 项 | 配置 |
| --- | --- |
| 副本 A | `PORT=3100`，`ts-node src/main.ts` |
| 副本 B | `PORT=3101`，同镜像同代码 |
| 数据库 | 两个副本都连 `retailos_staging`（1421 单），与开发库隔离 |
| Redis | `redis://127.0.0.1:16379`，两副本共用 |
| 负载均衡 | `scripts/lb.mjs`（零依赖轮询代理，不缓冲，带 `X-LB-Upstream`）；生产对应 `deploy/nginx-lb.example.conf` |
| 压测工具 | `scripts/load-test.mjs`（同参数下单副本 / 经 LB 交替跑 3 轮） |

启动命令：

```bash
# 副本（各开一个终端）
PORT=3100 DB_NAME=retailos_staging REDIS_URL=redis://127.0.0.1:16379 \
  RATE_LIMIT_MAX=1000000 DB_MIGRATIONS_RUN=false npm run server
PORT=3101 DB_NAME=retailos_staging REDIS_URL=redis://127.0.0.1:16379 \
  RATE_LIMIT_MAX=1000000 DB_MIGRATIONS_RUN=false npm run server

# 负载均衡
node scripts/lb.mjs --listen 18080 --upstreams http://127.0.0.1:3100,http://127.0.0.1:3101
```

> `DB_MIGRATIONS_RUN=false` 必须加：两副本同时启动会并发执行迁移。

## 2. 阶段一：流量分摊 / SSE / 指标（8 项全通过）

```bash
node scripts/dual-replica-drill.mjs --phase lb --requests 400 --concurrency 40
```

| 检查 | 实测 |
| --- | --- |
| 两副本就绪 | 均 `200 {ok:true}` |
| 轮询分摊（40 次顺序请求） | `3100=20`、`3101=20` |
| 两副本都观测到流量（指标） | `count 22 / 21` |
| histogram 跨实例合并 p95 | `mergedCount=43`，合并后 p95≈0.2s |
| SSE 经 LB 逐块到达 | 首块 `47.5ms` / `27ms`，分别 74 / 80 块，总时长 5.1–5.6s |
| 并发 40 × 400 请求 | 400/400 全 200；p50 532ms、p95 869ms、p99 1030ms、77.7 RPS |
| 压测流量同样分摊 | `3100=200`、`3101=200` |

两点值得记录：

- **SSE 首块 27–48ms、总时长 5s**：首块远早于结束，证明代理没有把响应攒完再发。若换成带缓冲的代理，首块时间会接近总时长。
- **histogram 能合并、summary 不能**：`mergedCount` 是两个实例 `_bucket` 相加的结果，这是选 histogram 的直接收益。

## 3. 阶段二：并发下的共享配额（3 项全通过）

两个副本都设 `RATE_LIMIT_MAX=200`，先清空计数，再经 LB 并发打 400 个 GET：

```bash
node scripts/dual-replica-drill.mjs --phase quota --limit 200 --requests 400 --concurrency 40 --flush
```

| 检查 | 实测 |
| --- | --- |
| 放行数等于单窗口配额 | `allowed=200`、`limited=200`（不是 400） |
| 两副本都参与限流 | 各处理 200 个请求（含被拒的） |
| 每个 GET 都被计数 | Redis `retailos:ratelimit:127.0.0.1:GET` 从 0 → 400 |

400 并发下放行数**精确等于 200**，没有出现「每次多放行几个」的竞态偏差。原因是限流用的是 `MULTI/INCR/PTTL` 原子计数，不是先 GET 再 SET。

## 4. 与单副本的对照

同一脚本、同一参数（orders 分页、并发 40、400 请求），单副本与经 LB 交替跑 3 轮：

| 轮次 | 单副本 RPS | 单副本 p95 | 双副本 RPS | 双副本 p95 |
| --- | --- | --- | --- | --- |
| 1 | 61.8 | 798ms | 81.7 | 929ms |
| 2 | 68.0 | 803ms | 87.6 | 841ms |
| 3 | 78.7 | 664ms | 91.5 | 1010ms |
| **中位数** | **68.0** | **798ms** | **87.6** | **929ms** |

- 吞吐：68.0 → 87.6 RPS，**+29%**；
- 尾延迟：p95 798 → 929ms，**+16%（变差）**。

## 5. 怎么解读这组数字

1. **收益不线性，因为瓶颈在数据库。** 副本本身不持有状态，扩容只能分摊 CPU 与连接处理；订单分页的主要耗时在 MySQL 查询。两个副本各自维护连接池，对 MySQL 的总并发连接数翻倍，锁与 IO 竞争上升，所以尾延迟变差。
2. **单机部署两副本会低估收益。** 两个 `ts-node` 进程共享同一台机器的 CPU，扩容本该获得的算力没有增加。真实多机上界应好于这里的数据，但 DB 瓶颈仍会限制。
3. **无状态端点才是扩容的甜点。** 限流计数、鉴权校验、静态聚合这类不碰 DB 的路径可以近似线性扩展；DB 密集端点要提升只能优化查询/索引、或加读副本。
4. **下一步若要继续压**：先对订单分页做慢查询分析（`EXPLAIN` + 索引覆盖），再考虑读副本；单纯加副本对本场景性价比低。

## 6. 演练中额外验证到的一件事

演练期间本机 Docker 守护进程重启，`retailos-redis` 与 `retailos-redis-exporter` 以 `exit 255` 退出（当时未设重启策略）。两个副本在 Redis 消失后**没有报错、没有 5xx**，而是自动降级为进程内计数（`X-RateLimit-Store: memory`）；Redis 复启后，下一个请求即切回 `redis`，`rate_limit_fallback_active` 回到 0。

这是一次非计划的真实故障，结论：降级链路可用，但**降级期间配额会被放大 N 倍**，所以容器必须带 `--restart unless-stopped`（已加到 `docker-compose.yml` 与本机 `docker run` 参数）。

## 7. 已知限制

1. 所有数据来自单机单 MySQL，不等于生产容量结论；
2. `scripts/lb.mjs` 是验证工具，不是生产代理（无健康检查、无重试、无 TLS）；
3. 生产用 `deploy/nginx-lb.example.conf`，其 SSE 关键项为 `proxy_buffering off` + `proxy_read_timeout 300s` + `Connection ''`；
4. 未覆盖：副本滚动重启期间的连接排空、跨机器时钟偏差对限流窗口的影响。
