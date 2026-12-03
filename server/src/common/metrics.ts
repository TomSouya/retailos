// 轻量进程内指标：供 /api/metrics 以 Prometheus 文本格式暴露。
//
// 多实例注意：
// - 耗时用 histogram 而不是 summary：summary 的分位数无法跨实例合并，
//   histogram 的 _bucket 可以用 histogram_quantile() 在多实例上聚合；
// - 计数器天然可累加，按实例抓取后 sum by (...) 得到集群总量；
// - 进程内不做跨实例聚合，交给 Prometheus 多次抓取。
const counters = new Map<string, number>()
const clientErrorCounters = new Map<string, number>()

// 限流后端状态：0=Redis（多实例共享），1=进程内内存（降级，多实例配额会被放大）
let rateLimitFallbackActive = 0
let rateLimitRedisErrors = 0

// LLM 用量：Provider 在 include_usage 下回传，用于量化真实模型的成本与调用次数
let llmPromptTokens = 0
let llmCompletionTokens = 0
let llmCalls = 0
// OpenRouter 等 Provider 在 usage 里直接给 cost（美元），拿不到就保持 0
let llmCostUsd = 0
// 多供应商兜底：额度耗尽时自动切下一个 profile，这里记录切换次数与当前下标
let llmFallbackSwitches = 0
let llmActiveProfileIndex = 0

const DURATION_BUCKETS_MS = [10, 25, 50, 100, 200, 400, 800, 1600, 3200, 6400]
const bucketCounts = new Array(DURATION_BUCKETS_MS.length).fill(0)
let durationSecondsSum = 0
let durationCount = 0
let error5xx = 0
let inflight = 0
const startedAt = Date.now()

/**
 * 请求进入时自增、结束时自减。
 * 数据库挂起（黑洞型故障）时请求不会结束，该值会持续上升，
 * 用于发现「请求卡住但没有 5xx」的监控盲区。
 */
export function beginRequest() {
  inflight += 1
}

export function endRequest() {
  if (inflight > 0) inflight -= 1
}

export function recordHttpRequest(
  method: string,
  status: number,
  durationMs: number,
) {
  const key = `${method}|${status}`
  counters.set(key, (counters.get(key) || 0) + 1)
  durationSecondsSum += durationMs / 1000
  durationCount += 1
  if (status >= 500) error5xx += 1

  // 累积直方图：所有 >= 当前耗时 的桶上界都要 +1
  for (let i = 0; i < DURATION_BUCKETS_MS.length; i += 1) {
    if (durationMs <= DURATION_BUCKETS_MS[i]) bucketCounts[i] += 1
  }
}

export function recordClientError(source: string) {
  clientErrorCounters.set(source, (clientErrorCounters.get(source) || 0) + 1)
}

/**
 * 记录本次请求实际使用的限流后端。
 * Redis 不可用时会降级为内存计数，此时该 gauge 置 1，用于告警兜底。
 */
export function setRateLimitStore(store: 'redis' | 'memory') {
  rateLimitFallbackActive = store === 'memory' ? 1 : 0
}

export function recordRateLimitRedisError() {
  rateLimitRedisErrors += 1
}

export function recordLlmFallback(index: number) {
  llmFallbackSwitches += 1
  llmActiveProfileIndex = index
}

export function recordLlmUsage(promptTokens: number, completionTokens: number, costUsd = 0) {
  llmCalls += 1
  if (Number.isFinite(promptTokens) && promptTokens > 0) llmPromptTokens += promptTokens
  if (Number.isFinite(completionTokens) && completionTokens > 0) llmCompletionTokens += completionTokens
  if (Number.isFinite(costUsd) && costUsd > 0) llmCostUsd += costUsd
}

export function renderMetrics(
  dbUp: boolean,
  dbAgeSeconds: number | null = null,
) {
  const lines: string[] = []

  lines.push(
    '# HELP retailos_http_requests_total HTTP 请求总数',
    '# TYPE retailos_http_requests_total counter',
  )
  for (const [key, count] of counters) {
    const [method, status] = key.split('|')
    lines.push(
      `retailos_http_requests_total{method="${method}",status="${status}"} ${count}`,
    )
  }

  lines.push(
    '# HELP retailos_http_request_duration_seconds HTTP 请求耗时（histogram，可跨实例聚合）',
    '# TYPE retailos_http_request_duration_seconds histogram',
  )
  for (let i = 0; i < DURATION_BUCKETS_MS.length; i += 1) {
    const le = (DURATION_BUCKETS_MS[i] / 1000).toString()
    lines.push(
      `retailos_http_request_duration_seconds_bucket{le="${le}"} ${bucketCounts[i]}`,
    )
  }
  lines.push(
    `retailos_http_request_duration_seconds_bucket{le="+Inf"} ${durationCount}`,
    `retailos_http_request_duration_seconds_sum ${durationSecondsSum.toFixed(6)}`,
    `retailos_http_request_duration_seconds_count ${durationCount}`,
  )

  lines.push(
    '# HELP retailos_http_requests_5xx_total 5xx 响应总数',
    '# TYPE retailos_http_requests_5xx_total counter',
    `retailos_http_requests_5xx_total ${error5xx}`,
  )

  lines.push(
    '# HELP retailos_http_inflight_requests 正在处理中的请求数（长期不回落说明请求挂起）',
    '# TYPE retailos_http_inflight_requests gauge',
    `retailos_http_inflight_requests ${inflight}`,
  )

  lines.push(
    '# HELP retailos_client_errors_total 前端上报错误总数',
    '# TYPE retailos_client_errors_total counter',
  )
  for (const [source, count] of clientErrorCounters) {
    lines.push(`retailos_client_errors_total{source="${source}"} ${count}`)
  }

  lines.push(
    '# HELP retailos_db_up 数据库可用性（1=可用）',
    '# TYPE retailos_db_up gauge',
    `retailos_db_up ${dbUp ? 1 : 0}`,
  )

  if (dbAgeSeconds !== null) {
    lines.push(
      '# HELP retailos_db_health_age_seconds 距上一次数据库探活的时间（秒，过大说明探活被阻塞）',
      '# TYPE retailos_db_health_age_seconds gauge',
      `retailos_db_health_age_seconds ${dbAgeSeconds.toFixed(1)}`,
    )
  }

  lines.push(
    '# HELP retailos_rate_limit_fallback_active 限流是否降级为进程内计数（1=已降级，多实例配额会被放大）',
    '# TYPE retailos_rate_limit_fallback_active gauge',
    `retailos_rate_limit_fallback_active ${rateLimitFallbackActive}`,
  )

  lines.push(
    '# HELP retailos_rate_limit_redis_errors_total 限流访问 Redis 失败次数',
    '# TYPE retailos_rate_limit_redis_errors_total counter',
    `retailos_rate_limit_redis_errors_total ${rateLimitRedisErrors}`,
  )

  lines.push(
    '# HELP retailos_llm_calls_total 真实模型调用次数',
    '# TYPE retailos_llm_calls_total counter',
    `retailos_llm_calls_total ${llmCalls}`,
    '# HELP retailos_llm_tokens_total LLM token 用量（来自 Provider 的 usage 字段）',
    '# TYPE retailos_llm_tokens_total counter',
    `retailos_llm_tokens_total{kind="prompt"} ${llmPromptTokens}`,
    `retailos_llm_tokens_total{kind="completion"} ${llmCompletionTokens}`,
    '# HELP retailos_llm_cost_usd_total 模型调用费用（Provider 回传的 usage.cost，拿不到则恒为 0）',
    '# TYPE retailos_llm_cost_usd_total counter',
    `retailos_llm_cost_usd_total ${llmCostUsd}`,
    '# HELP retailos_llm_fallback_switches_total 因额度/鉴权失败切换到下一个供应商配置的次数',
    '# TYPE retailos_llm_fallback_switches_total counter',
    `retailos_llm_fallback_switches_total ${llmFallbackSwitches}`,
    '# HELP retailos_llm_active_profile_index 当前使用的供应商配置下标（0=第一段）',
    '# TYPE retailos_llm_active_profile_index gauge',
    `retailos_llm_active_profile_index ${llmActiveProfileIndex}`,
  )

  lines.push(
    '# HELP retailos_process_uptime_seconds 进程运行时长',
    '# TYPE retailos_process_uptime_seconds gauge',
    `retailos_process_uptime_seconds ${Math.round((Date.now() - startedAt) / 1000)}`,
  )

  return `${lines.join('\n')}\n`
}
