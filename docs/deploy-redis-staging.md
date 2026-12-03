# Redis 与 staging 独立库部署步骤

本文是「多实例改造」对应的落地手册，覆盖两件事：**Redis（限流共享计数）** 与 **staging 独立数据库**。
所有命令按本机 Windows + Docker Desktop 环境验证过（2026-12-02），Linux 服务器把路径换成对应目录即可。

## 0. 前置条件

| 项 | 要求 |
| --- | --- |
| Docker | 可用（`docker version` 有 Server 版本） |
| MySQL | 8.x，root 可登录（建库与授权需要） |
| 仓库 | 已在目标机器 clone，`npm ci` 与 `npm ci --prefix server` 完成 |
| 端口 | Windows 上避开保留段（`netsh interface ipv4 show excludedportrange protocol=tcp`） |

---

## 1. 部署 Redis

### 1.1 方式一：单容器（本机 / 准 staging 推荐）

```bash
docker run -d --name retailos-redis -p 16379:6379 redis:7-alpine \
  redis-server --save '' --appendonly no --maxmemory 256mb --maxmemory-policy noeviction
docker exec retailos-redis redis-cli ping     # 期望 PONG
```

参数说明：

- `--save ''` 与 `--appendonly no`：限流计数是短生命周期数据，不需要持久化，关掉可省 IO；
- `--maxmemory 256mb --maxmemory-policy noeviction`：见 1.3，**必须写在启动参数里**；
- 宿主机端口用 `16379` 而不是 6379，避免和机器上其他 Redis 冲突。

### 1.2 方式二：docker compose（与 server 同栈）

`docker-compose.yml` 已内置 `redis` 服务，server 通过 `REDIS_URL=redis://redis:6379` 访问：

```bash
docker compose up -d redis
docker compose exec redis redis-cli ping
```

### 1.3 内存策略（重要）

限流键默认 **无持久化、短 TTL**，但仍建议限制内存，避免异常增长。

**必须写在启动参数里**（见 1.1 的 `--maxmemory 256mb --maxmemory-policy noeviction`）。
`CONFIG SET` 是运行时配置，**容器重启后会丢**（实测：`docker restart` 后 `maxmemory` 回到 `0`），
只适合临时救急：

```bash
docker exec retailos-redis redis-cli config set maxmemory 256mb   # 临时生效，重启即失效
docker exec retailos-redis redis-cli config get maxmemory         # 确认当前值，0 表示无限制
```

不要用 `allkeys-lru`：限流计数被优先淘汰会导致「配额提前重置」，等于放大配额。
`noeviction` 下内存打满会拒绝写入，服务端限流层会记 `redis_errors_total` 并降级，是可观测的失败方式。

### 1.4 接入服务

| 环境 | 配置 |
| --- | --- |
| 本地 npm 进程 | 启动时带 `REDIS_URL=redis://127.0.0.1:16379` |
| compose 栈 | `docker-compose.yml` 里默认 `redis://redis:6379`，可用环境变量 `REDIS_URL` 覆盖 |
| 准 staging 容器（`retailos-staging`） | `/opt/retailos/shared/.env` 增加 `REDIS_URL=redis://host.docker.internal:16379` |

改完重启服务：

```bash
# 本地
PORT=3100 REDIS_URL=redis://127.0.0.1:16379 npm run server

# 准 staging
docker exec retailos-staging systemctl restart retailos
```

### 1.5 验证

```bash
# 1) 存储后端是否为 redis（多实例共享才有意义）
curl -s -D - -o /dev/null http://127.0.0.1:3100/api/orders | grep -i x-ratelimit-store
# 期望：X-RateLimit-Store: redis

# 2) 降级指标必须为 0
curl -s http://127.0.0.1:3100/api/metrics | grep '^retailos_rate_limit_fallback_active'
# 期望：retailos_rate_limit_fallback_active 0

# 3) 跨实例计数（关键验证）
#    起两个实例（limit 设小便于观察），在同一窗口内合计打满阈值
PORT=3100 REDIS_URL=redis://127.0.0.1:16379 RATE_LIMIT_MAX=20 RATE_LIMIT_WINDOW_MS=60000 npm run server
PORT=3101 REDIS_URL=redis://127.0.0.1:16379 RATE_LIMIT_MAX=20 RATE_LIMIT_WINDOW_MS=60000 npm run server
# 10 次打到 3100、10 次打到 3101 应全部放行（返回 401=已计数未限流），第 21 次应返回 429
docker exec retailos-redis redis-cli get "retailos:ratelimit:<ip>:GET"   # 计数应等于总请求数
```

### 1.6 降级与恢复行为

- Redis 不可用时自动降级为**进程内计数**，请求不失败，但多实例配额会被放大；
- 降级后每 **30 秒**重试一次，Redis 恢复后自动切回共享计数，无需重启；
- 降级期间指标 `retailos_rate_limit_fallback_active = 1`，`retailos_rate_limit_redis_errors_total` 累加；
- 对应告警：`RetailOSRateLimitFallback`（5 分钟）与 `RetailOSRateLimitRedisErrors`（10 分钟 >3 次）。

### 1.7 redis_exporter（消灭「零流量盲区」）

上面两条告警都由**业务请求**驱动，没有流量时指标不刷新，Redis 挂了也不会报。补一个主动探测的
`redis_exporter` 来兜底。

```bash
docker run -d --name retailos-redis-exporter \
  -p 19121:9121 \
  --add-host=host.docker.internal:host-gateway \
  -e REDIS_ADDR=redis://host.docker.internal:16379 \
  oliver006/redis_exporter:latest
```

要点：

- `REDIS_ADDR` 用 `host.docker.internal:16379`，因为 Redis 是宿主机端口映射，exporter 在另一个容器里；
- 端口 `19121` 对应 `deploy/prometheus.example.yml` 的 `job_name: redis` target；
- 不需要额外配置，暴露的 `redis_up`（1/0）就是存活信号。

验证：

```bash
curl -s http://127.0.0.1:19121/metrics | grep -E '^redis_up |^redis_connected_clients|^redis_memory_used_bytes'
# 期望：redis_up 1，connected_clients 为正整数
```

停止/启动（演练用）：

```bash
docker stop retailos-redis            # 期望 redis_up 变 0，1 分钟后触发 RetailOSRedisDown
docker start retailos-redis           # 期望 redis_up 回 1，告警自动恢复
```

---

## 2. 拆分 staging 独立数据库

目标：开发库 `retailos` 与准 staging 库 `retailos_staging` 分开，避免重置/压测互相污染。

### 2.1 建库与授权

```bash
mysql -h127.0.0.1 -uroot -proot -e "
  CREATE DATABASE IF NOT EXISTS retailos_staging
    CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
  GRANT ALL PRIVILEGES ON retailos_staging.* TO 'retailos'@'localhost';
  FLUSH PRIVILEGES;"
```

> `GRANT ... TO 'retailos'@'%'` 会报 `ERROR 1410`（该 host 的账号不存在），忽略即可，
> 只授权 `localhost` 就能满足本机与 `host.docker.internal` 的访问。

### 2.2 先跑迁移，再灌数据（顺序不能反）

新库是空的，`reset-demo` 会直接读表统计行数，**空库会报 `Table 'retailos_staging.approval_items' doesn't exist`**。

```bash
cd server
DB_NAME=retailos_staging npm run migration:run      # 建 17 张表
DB_NAME=retailos_staging npx ts-node scripts/reset-demo.ts --yes   # 灌演示数据
```

期望输出包含：`sales_orders 1421`、`sales_order_items 2797`、`members 8`、`users 4`。

### 2.3 切换 staging 指向新库

```bash
docker exec -u root retailos-staging bash -c "
  sed -i 's/^DB_NAME=.*/DB_NAME=retailos_staging/' /opt/retailos/shared/.env
  grep -q '^REDIS_URL=' /opt/retailos/shared/.env || \
    printf 'REDIS_URL=redis://host.docker.internal:16379\n' >> /opt/retailos/shared/.env
  grep -E '^DB_NAME|^REDIS_URL' /opt/retailos/shared/.env
  systemctl restart retailos"
```

### 2.4 验证

```bash
curl -s http://127.0.0.1:18001/api/health/ready            # ok:true, db:up
mysql -h127.0.0.1 -uroot -proot retailos_staging -N -e "SELECT COUNT(*) FROM sales_orders"   # 1421
mysql -h127.0.0.1 -uroot -proot retailos -N -e "SELECT COUNT(*) FROM sales_orders"           # 开发库应保持原样
curl -s -D - -o /dev/null http://127.0.0.1:18001/api/orders | grep -i x-ratelimit-store      # redis
```

### 2.5 回滚

```bash
docker exec -u root retailos-staging bash -c "
  sed -i 's/^DB_NAME=.*/DB_NAME=retailos/' /opt/retailos/shared/.env
  systemctl restart retailos"
```

---

## 3. 排障清单

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 容器起不来，`bind: An attempt was made to access a socket...` | Windows 保留端口段变化 | `netsh interface ipv4 show excludedportrange protocol=tcp` 查保留段，换端口重建容器 |
| SSH 登录报 `System is booting up` | 容器内 `/run/nologin` 存在 | `docker exec retailos-staging rm -f /run/nologin` |
| 日志 `Stream isn't writeable and enableOfflineQueue options is false` | ioredis 首条命令早于连接建立 | 保留 `enableOfflineQueue: true`（当前实现已开） |
| 多实例限流仍各算各的 | 未设 `REDIS_URL` 或 Redis 连不上 | 看 `X-RateLimit-Store` 与 `rate_limit_fallback_active` |
| `config get maxmemory` 返回 `0` | 用了 `CONFIG SET` 而非启动参数 | 按 1.1 重建容器，把 `--maxmemory` 写进 `docker run` / compose |
| 会员手机号显示 `[解密失败]` | 服务进程的 `PII_ENCRYPTION_KEY` 与库内密文不匹配 | 用同一个 key 与 `PII_ENCRYPTION_OLD_KEYS` 重启服务 |
| staging 数据被开发操作污染 | 两个环境还指向同一个库 | 按第 2 节拆库 |

## 4. 与告警的对接

| 告警 | 表达式 | 驱动方式 | 含义 |
| --- | --- | --- | --- |
| `RetailOSRateLimitFallback` | `retailos_rate_limit_fallback_active == 1` for 5m | 请求 | 限流已降级，多实例配额会被放大 |
| `RetailOSRateLimitRedisErrors` | `increase(retailos_rate_limit_redis_errors_total[10m]) > 3` | 请求 | 限流层持续访问 Redis 失败 |
| `RetailOSRedisDown` | `redis_up == 0` for 1m | 主动探测 | Redis 不可达，零流量也能发现 |
| `RetailOSRedisExporterDown` | `up{job="redis"} == 0` for 2m | 主动探测 | exporter 自身失效，`redis_up` 会变过期值 |
| `RetailOSRedisNoMemoryLimit` | `redis_config_maxmemory == 0` for 10m | 主动探测 | 内存上限丢了（`CONFIG SET` 重启失效） |

两层的分工：**请求驱动**的指标告诉你「服务端实际受到了什么影响」，**主动探测**的指标告诉你
「依赖本身是否还活着」。前者零流量时静默，后者不依赖流量，互为补位。

若只有 exporter 挂掉而 Redis 正常，`RetailOSRedisExporterDown` 会先响——不要忽略，因为此时
`redis_up` 停止更新，`RetailOSRedisDown` 已经失效了。

