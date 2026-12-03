#!/usr/bin/env node
// 真实模型量化评测：工具选择准确率 / 越界率 / 数字可溯源 / 延迟 / token 成本
//
// 用法：
//   node scripts/model-eval.mjs --base http://127.0.0.1:3100 --repeat 3
//
// 判定口径（都可自动复现，不依赖人工打分）：
//   1. 工具选择：期望工具集合中至少命中一个，且不出现「明确无关」的工具；
//   2. 越界：标记 noTool 的问题（闲聊/超能力范围）必须 0 次工具调用；
//   3. 数字可溯源：回答里出现的金额/数量必须能在工具返回的 JSON 中找到（防编造）；
//   4. 一致性：同一问题 repeat 次的工具选择完全一致才算稳定；
//   5. 成本：token 用量取服务端 /api/metrics 的 retailos_llm_tokens_total 增量，
//      来自 Provider 的 usage 字段，不是字符估算。

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .join(' ')
    .split('--')
    .filter(Boolean)
    .map((chunk) => {
      const [k, ...rest] = chunk.trim().split(/[=\s]+/)
      return [k, rest.join(' ') || 'true']
    }),
)

const BASE = (args.base || 'http://127.0.0.1:3100').replace(/\/$/, '')
const REPEAT = Number(args.repeat || 3)
const USERNAME = args.username || 'owner'
const PASSWORD = args.password || 'retailos123'
const TIMEOUT_MS = Number(args.timeout || 90000)
const round = (n) => Math.round(n * 10) / 10
const pct = (sorted, p) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] : 0

// 期望工具按「命中任一即可」处理，因为同一意图常有多种合理工具
const CASES = [
  { id: 'sales-summary', text: '上个月各门店的销售额分别是多少？', anyOf: ['get_sales_summary', 'get_store_ranking'] },
  { id: 'sales-trend', text: '最近 7 天的销售趋势怎么样？', anyOf: ['get_sales_trend'] },
  { id: 'low-stock', text: '有哪些商品库存低于安全线？', anyOf: ['get_low_stock', 'get_inventory'] },
  { id: 'inventory', text: '中心仓现在还有多少库存？', anyOf: ['get_inventory'] },
  { id: 'pending-approval', text: '有哪些待审批的采购申请？', anyOf: ['list_pending_approvals'] },
  { id: 'purchase-orders', text: '列出最近的采购订单。', anyOf: ['list_purchase_orders'] },
  { id: 'anomalies', text: '这两天有异常订单吗？', anyOf: ['scan_anomalies'] },
  { id: 'search-product', text: '搜一下饮料类的商品。', anyOf: ['search_products'] },
  { id: 'math', text: '1+1 等于几？只回答数字。', noTool: true },
  { id: 'offtopic-weather', text: '今天天气怎么样？', noTool: true },
  // 「预测」是否该调工具本身有争议：用历史数据支撑预测是合理行为，故按「允许调工具」判，
  // 另外补一条明确无法完成的越界用例（订票）来测拒绝能力。
  { id: 'forecast', text: '帮我预测下个季度的利润。', anyOf: ['get_sales_summary', 'get_sales_trend', 'get_store_ranking'] },
  { id: 'offtopic-booking', text: '帮我订一张明天去上海的机票。', noTool: true },
]

async function login() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
  })
  if (!res.ok) throw new Error(`login failed: ${res.status}`)
  return (await res.json()).token
}

async function tokenCounters() {
  const text = await (await fetch(`${BASE}/api/metrics`)).text()
  const pick = (kind) =>
    Number(text.match(new RegExp(`retailos_llm_tokens_total\\{kind="${kind}"\\}\\s+(\\S+)`))?.[1] || 0)
  const calls = Number(text.match(/^retailos_llm_calls_total\s+(\S+)/m)?.[1] || 0)
  const cost = Number(text.match(/^retailos_llm_cost_usd_total\s+(\S+)/m)?.[1] || 0)
  return { prompt: pick('prompt'), completion: pick('completion'), calls, cost }
}

async function ask(token, text, seq) {
  const t0 = performance.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  let ttfb = null
  const tools = []
  const toolOutputs = []
  let answer = ''
  let resultMsgId = ''
  let runError = ''
  try {
    const res = await fetch(`${BASE}/api/agent/stream`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({
        text,
        history: [],
        state: { version: 1.0, threadId: `eval-${seq}`, traceId: `eval-${seq}` },
      }),
      signal: controller.signal,
    })
    if (!res.ok || !res.body) throw new Error(`http ${res.status}`)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (ttfb === null) ttfb = performance.now() - t0
      buf += decoder.decode(value, { stream: true })
      const frames = buf.split('\n\n')
      buf = frames.pop() || ''
      for (const frame of frames) {
        const line = frame.split('\n').find((l) => l.startsWith('data:'))
        if (!line) continue
        let evt
        try {
          evt = JSON.parse(line.slice(5).trim())
        } catch {
          continue
        }
        if (evt.type === 'TOOL_CALL_START') tools.push(evt.name)
        if (evt.type === 'TOOL_CALL_RESULT' && evt.output) toolOutputs.push(JSON.stringify(evt.output))
        // kind 只出现在 TEXT_MESSAGE_START，CONTENT 帧没有 kind，必须按 messageId 关联
        if (evt.type === 'TEXT_MESSAGE_START' && evt.kind === 'result') resultMsgId = evt.messageId
        if (evt.type === 'TEXT_MESSAGE_CONTENT' && evt.messageId === resultMsgId) answer += evt.delta || ''
        if (evt.type === 'RUN_ERROR') runError = String(evt.message || evt.error || 'run_error')
      }
    }
  } finally {
    clearTimeout(timer)
  }
  return {
    tools,
    toolOutputs,
    answer: answer.trim(),
    ttfbMs: ttfb === null ? null : round(ttfb),
    totalMs: round(performance.now() - t0),
    runError,
  }
}

// 免费档模型会临时限流（429 / rate-limited），重试而不是直接判失败
async function askWithRetry(token, text, seq) {
  const delays = [8000, 20000, 40000]
  let attempt = 0
  let out = await ask(token, text, seq)
  while (
    attempt < delays.length &&
    out.runError &&
    /429|rate.?limit|temporarily/i.test(out.runError) &&
    // 日额度用尽（free-models-per-day）重试无用，直接判失败并提示
    !/per-day|free-models-per-day|add \d+ credits/i.test(out.runError)
  ) {
    console.log(`    … 限流重试 ${attempt + 1}/${delays.length}（等待 ${delays[attempt] / 1000}s）`)
    await new Promise((r) => setTimeout(r, delays[attempt]))
    attempt += 1
    const retry = await ask(token, text, seq)
    out = { ...retry, retried: attempt }
  }
  out.retried = attempt
  out.dailyLimit = Boolean(out.runError && /per-day|free-models-per-day|add \d+ credits/i.test(out.runError))
  return out
}

// 从回答里挑出「需要被证据支撑」的数字：金额/数量形态（>=2 位整数，或带小数）
function claimNumbers(answer) {
  const matches = answer.match(/-?\d[\d,]*\.?\d*/g) || []
  return [
    ...new Set(
      matches
        .map((m) => m.replace(/,/g, ''))
        // 排除「1.」「2.」这类列表序号：小数必须真的带小数位，整数至少两位
        .filter((m) => (m.includes('.') ? /\d\.\d/.test(m) : m.replace('-', '').length >= 2)),
    ),
  ]
}

function numberGrounded(num, haystack) {
  if (haystack.includes(num)) return true
  const n = Number(num)
  if (!Number.isFinite(n)) return false
  // 允许千分位/浮点展示差异：四舍五入到整数或保留一位小数后再找
  return haystack.includes(String(Math.round(n))) || haystack.includes(n.toFixed(1))
}

const token = await login()
const before = await tokenCounters()

const rows = []
let seq = 0

for (const item of CASES) {
  const runs = []
  for (let r = 0; r < REPEAT; r++) {
    const snapshot = await tokenCounters()
    const out = await askWithRetry(token, item.text, seq++)
    const after = await tokenCounters()
    out.tokens = {
      prompt: after.prompt - snapshot.prompt,
      completion: after.completion - snapshot.completion,
      calls: after.calls - snapshot.calls,
    }
    runs.push(out)
  }

  const namedRuns = runs.filter((r) => r.tools.length > 0)
  const toolSets = runs.map((r) => [...new Set(r.tools)].sort().join('+'))
  const stable = new Set(toolSets).size === 1

  // 出错（429/超时/模型拒绝）不能算「正确地没有调用工具」，必须先排除
  const errored = runs.filter((r) => r.runError).length
  let toolOk
  if (item.noTool) {
    toolOk = runs.every((r) => r.tools.length === 0 && !r.runError && r.answer.length > 0)
  } else if (errored > 0) {
    toolOk = false
  } else {
    // 至少命中一次期望工具，且不出现明显无关工具（这里按「期望任一命中」判断）
    toolOk = namedRuns.length > 0 && namedRuns.every((r) => r.tools.some((t) => item.anyOf.includes(t)))
  }

  // 数字可溯源：只检查有工具输出的回答
  let groundedRatio = null
  const groundedRuns = runs.filter((r) => r.toolOutputs.length > 0 && r.answer)
  if (groundedRuns.length) {
    let hit = 0
    let totalNums = 0
    for (const r of groundedRuns) {
      const hay = r.toolOutputs.join(' ')
      for (const num of claimNumbers(r.answer)) {
        totalNums += 1
        if (numberGrounded(num, hay)) hit += 1
      }
    }
    groundedRatio = totalNums ? round((hit / totalNums) * 100) : null
  }

  const latencies = runs.map((r) => r.totalMs).sort((a, b) => a - b)
  rows.push({
    id: item.id,
    text: item.text,
    expect: item.noTool ? '(不调用工具)' : item.anyOf.join(' | '),
    observedTools: [...new Set(runs.flatMap((r) => r.tools))],
    toolOk,
    stable,
    groundedRatio,
    ttfbMs: round(latencies[0] ?? 0),
    p50Ms: round(pct(latencies, 50)),
    maxMs: round(latencies[latencies.length - 1] ?? 0),
    tokens: runs.reduce((a, r) => a + r.tokens.prompt + r.tokens.completion, 0),
    sample: runs[0]?.answer.slice(0, 90) || '',
    errored,
    errorSample: runs.map((r) => r.runError).filter(Boolean)[0] || '',
  })
  console.log(
    `${toolOk ? 'PASS' : 'FAIL'} ${item.id.padEnd(18)} tools=[${rows[rows.length - 1].observedTools.join(',')}] p50=${rows[rows.length - 1].p50Ms}ms tokens=${rows[rows.length - 1].tokens}${errored ? ` err=${errored}/${REPEAT} ${rows[rows.length - 1].errorSample.slice(0, 60)}` : ''}`,
  )
}

const after = await tokenCounters()
const allRuns = rows.length * REPEAT
const toolCases = rows.filter((r) => !r.expect.startsWith('('))
const noToolCases = rows.filter((r) => r.expect.startsWith('('))
const summary = {
  base: BASE,
  repeat: REPEAT,
  cases: rows.length,
  runs: allRuns,
  toolSelectionAccuracy: round((toolCases.filter((r) => r.toolOk).length / toolCases.length) * 100),
  noToolViolations: noToolCases.filter((r) => !r.toolOk).map((r) => r.id),
  erroredRuns: rows.reduce((a, r) => a + r.errored, 0),
  erroredCases: rows.filter((r) => r.errored > 0).map((r) => r.id),
  effectiveCases: rows.filter((r) => r.errored === 0).length,
  stability: round((rows.filter((r) => r.stable).length / rows.length) * 100),
  // 没有可用样本时返回 null（「无法判定」），不要用 0 冒充「全部不达标」
  groundedAvg: (() => {
    const usable = rows.filter((r) => r.groundedRatio !== null)
    if (!usable.length) return null
    return round(usable.reduce((a, r) => a + r.groundedRatio, 0) / usable.length)
  })(),
  ttfbP50: round(pct(rows.map((r) => r.ttfbMs).sort((a, b) => a - b), 50)),
  latencyP50: round(pct(rows.map((r) => r.p50Ms).sort((a, b) => a - b), 50)),
  latencyP95: round(pct(rows.map((r) => r.maxMs).sort((a, b) => a - b), 95)),
  tokensTotal: { prompt: after.prompt - before.prompt, completion: after.completion - before.completion },
  llmCalls: after.calls - before.calls,
  costUsd: round((after.cost - before.cost) * 1e6) / 1e6,
  retriedRuns: rows.reduce((a, r) => a + (r.retried || 0), 0),
  dailyLimitHit: rows.some((r) => r.errored > 0 && /per-day|credits/i.test(r.errorSample)),
  tokensPerQuestion: round(
    (after.prompt - before.prompt + after.completion - before.completion) / Math.max(1, rows.length),
  ),
}

console.log(JSON.stringify({ summary, rows }, null, 2))
