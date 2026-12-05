# 会话与可观测性

- 更新日期：2026-12-05
- 涉及：`server/src/auth/*`、`server/src/common/metrics.ts`、`app.controller.ts`、`scripts/verify-session.mjs`

## 1. 令牌模型

| 令牌 | 用途 | 默认有效期 | 载荷标记 |
| --- | --- | --- | --- |
| access token | 访问业务接口 | `JWT_EXPIRES_IN`（8h） | `typ: 'access'` |
| refresh token | 仅用于换新 access | `JWT_REFRESH_EXPIRES_IN`（7d） | `typ: 'refresh'` |

两条硬规则：

1. **refresh token 不能直连业务接口**。`JwtAuthGuard` 检出 `typ === 'refresh'` 直接返回 401「请使用访问令牌」，避免长效令牌被当成会话通行证。
2. **令牌有效性绑定 `users.token_version`**。JWT 内 `ver` 与库中版本不一致即失效，登出、改密都会让已签发的令牌立刻作废。

## 2. 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/login` | 返回 `token` + `refreshToken` + `user` |
| POST | `/api/auth/refresh` | 凭 `refreshToken` 换新 `token`（响应结构同登录，便于前端直接复用） |
| POST | `/api/auth/logout` | 需 access token；`token_version += 1`，旧令牌立即失效 |
| GET | `/api/auth/me` | 返回当前 actor |

登出为什么必须打服务端：前端清 localStorage 只是删掉本地副本，令牌在过期前依然可用。这是本项要解决的核心问题，而不是「有个退出按钮」。

## 3. 指标（既有能力，本次仅补文档）

`GET /api/metrics` 返回 Prometheus 文本，`METRICS_TOKEN` 可选鉴权。指标清单：

| 指标 | 类型 | 用途 |
| --- | --- | --- |
| `retailos_http_requests_total{method,status}` | counter | 请求量与状态分布 |
| `retailos_http_request_duration_seconds` | histogram | 延迟分位，可跨实例聚合 |
| `retailos_http_requests_5xx_total` | counter | 错误率告警 |
| `retailos_http_inflight_requests` | gauge | 长时间不回落 = 请求挂起 |
| `retailos_client_errors_total{source}` | counter | 前端上报错误 |
| `retailos_db_up` / `retailos_db_health_age_seconds` | gauge | 后台探活结果与其新鲜度 |
| `retailos_rate_limit_fallback_active` | gauge | 1 = 限流降级到进程内，配额被放大 |
| `retailos_rate_limit_redis_errors_total` | counter | Redis 限流异常 |
| `retailos_llm_*` | counter/gauge | 调用数、token、成本、降级切换、当前配置序号 |
| `retailos_process_uptime_seconds` | gauge | 进程存活时长 |

指标采集在 `request-logger.middleware.ts`，不依赖数据库（数据库挂起时抓取仍返回）。

## 4. 构建号

| 位置 | 来源 |
| --- | --- |
| 镜像 | `docker compose build` 时 `BUILD_SHA=<sha>` → `server/Dockerfile` 的 `ENV BUILD_SHA`、根 `Dockerfile` 的 `ENV VITE_BUILD_SHA` |
| 服务端 | `GET /api/health`、`/api/health/live`、`/api/health/ready` 的 `build` 字段 |
| 前端 | 侧栏底部 `build <sha>`（读 `import.meta.env.VITE_BUILD_SHA`） |

发布后核对方式：`curl /api/health/live` 与页面角标应显示同一个 sha。曾出现"改了源码但 8080 仍是三天前镜像"，根因是镜像烘焙产物未重建，构建号能把这类问题在 10 秒内暴露。

## 5. 验证

```bash
# 8 项会话断言：两种令牌、refresh 禁直连、换令牌、登出后双令牌失效
node scripts/verify-session.mjs --base=http://127.0.0.1:8080
# → SESSION_VERIFY PASS（8 项）

# 前端 401 自动续期（篡改 access token 后页面无感恢复）
node scripts/verify-token-refresh.mjs --base=http://127.0.0.1:8080
# → TOKEN_REFRESH PASS（4 项）

# 构建号一致性
curl -s http://127.0.0.1:8080/api/health/live | jq -r .build
```

## 6. 前端自动续期（2026-12-05 补齐）

`src/api/client.js` 的 `request()` 包装所有业务请求：

```
401 + 有 refreshToken → 刷新 access（并发共用一次）
                     → 用新令牌重放原请求一次
                     → 仍失败才派发 retailos:unauthorized 清理会话
```

刷新成功后派发 `retailos:token-refreshed`，`main.js` 监听并同步 store + localStorage——否则 UI 还持有旧 token，下一次刷新页面又退回 401。

实测：把 localStorage 的 `token` 改成 `tampered.invalid.token` 后 reload，页面正常显示且 localStorage 写回了新令牌，无 JS 异常。

## 7. 已知限制

- 401 自动续期只重放**一次**：若重放后仍是 401，则按既有逻辑清理会话并跳登录，不做无限重试。
- 并发 401 共用一次 refresh（`refreshing` 单例），避免刷新风暴；但刷新期间的其他请求会各自等待同一次结果。
- access token 仍是无状态 JWT，`token_version` 校验要查库，高并发下每次请求多一次主键查询（当前 P95 影响 < 5ms，未优化）。
- `/api/metrics` 默认无鉴权（仅 `METRICS_TOKEN` 可选），生产环境应绑定内网或强制令牌；
- 驾驶舱缓存 TTL 5s（stale-while-revalidate），数据延迟最多 5s + 刷新时长；Redis 不可用时自动降级直查，此时 500 店会退回秒级响应。
