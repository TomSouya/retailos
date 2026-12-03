import { Injectable } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { STORES } from '../domain/data'
import { recordLlmKeySwitch, recordLlmUsage } from '../common/metrics'

export interface LlmToolCall {
  id: string
  name: string
  arguments: Record<string, any>
}

export interface LlmUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  costUsd: number
}

export interface LlmReply {
  content: string
  toolCalls: LlmToolCall[]
  usage?: LlmUsage
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: string
  tool_calls?: any[]
  tool_call_id?: string
}

function safeJson(value: any): Record<string, any> {
  if (!value) return {}
  if (typeof value === 'object') return value
  try {
    return JSON.parse(String(value))
  } catch {
    return {}
  }
}

function mentionedStoreId(text: string) {
  const store = STORES.find(
    (item) => text.includes(item.name) || text.includes(item.city),
  )
  return store?.id
}

/**
 * OpenAI 兼容的模型调用层。
 * - LLM_PROVIDER=rule：始终走规则场景（默认，无外部依赖）
 * - LLM_PROVIDER=stub：本地确定性模型，用于自动化测试
 * - 其他值 + LLM_API_KEY：调用真实模型（支持 DeepSeek / OpenAI 等兼容接口）
 */
@Injectable()
export class LlmService {
  constructor(private readonly config: ConfigService) {}

  private get provider() {
    return this.config.get<string>('LLM_PROVIDER', 'rule')
  }

  /**
   * 按顺序排列的 key：LLM_API_KEY 优先，LLM_API_KEY_FALLBACK 支持逗号分隔多段。
   * 免费额度按天计，第一段耗尽后切第二段，进程内粘住不再反复试探。
   */
  private get apiKeys(): string[] {
    const primary = String(this.config.get<string>('LLM_API_KEY', '') || '').trim()
    const fallback = String(this.config.get<string>('LLM_API_KEY_FALLBACK', '') || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
    return [primary, ...fallback].filter(Boolean)
  }

  private keyIndex = 0

  private get apiKey() {
    return this.apiKeys[this.keyIndex] || ''
  }

  /** 额度耗尽、余额不足、key 失效都属于「换一段 key 可能就好」 */
  private switchable(status: number, detail: string) {
    if ([401, 402, 403, 429].includes(status)) return true
    return /insufficient|quota|balance|rate limit|exceeded|限流|额度/i.test(detail)
  }

  /** 切到下一段 key；没有更多可用 key 时返回 false */
  private advanceKey() {
    const keys = this.apiKeys
    if (this.keyIndex + 1 >= keys.length) return false
    this.keyIndex += 1
    recordLlmKeySwitch(this.keyIndex)
    // 只打 key 下标，不打印 key 本身
    console.warn(
      `llm_key_switch index=${this.keyIndex} reason=quota_or_auth total=${keys.length}`,
    )
    return true
  }

  private get baseUrl() {
    return this.config
      .get<string>('LLM_BASE_URL', 'https://api.openai.com/v1')
      .replace(/\/$/, '')
  }

  private get model() {
    return this.config.get<string>('LLM_MODEL', 'deepseek-chat')
  }

  get enabled() {
    if (this.provider === 'rule') return false
    return this.provider === 'stub' || this.apiKeys.length > 0
  }

  get mode() {
    if (this.provider === 'stub') return 'stub'
    return this.enabled ? `${this.provider}:${this.model}` : 'rule'
  }

  async chat(
    messages: LlmMessage[],
    tools: any[],
  ): Promise<LlmReply> {
    if (this.provider === 'stub') return this.stubReply(messages)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 60000)
    try {
      let response: Response | null = null
      for (let attempt = 0; attempt < Math.max(1, this.apiKeys.length); attempt++) {
        const res = await fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: this.model,
            messages,
            tools,
            tool_choice: 'auto',
            temperature: 0.2,
          }),
          signal: controller.signal,
        })
        if (res.ok) {
          response = res
          break
        }
        const detail = await res.text()
        if (this.switchable(res.status, detail) && this.advanceKey()) continue
        throw new Error(
          `模型调用失败（${res.status}）：${detail.slice(0, 160)}`,
        )
      }
      if (!response) {
        throw new Error('模型调用失败：所有 LLM_API_KEY 均已耗尽或被拒绝')
      }

      const data = await response.json()
      const message = data.choices?.[0]?.message || {}
      return {
        content: String(message.content || ''),
        toolCalls: (message.tool_calls || [])
          .map((call: any) => ({
            id: call.id,
            name: call.function?.name,
            arguments: safeJson(call.function?.arguments),
          }))
          .filter((call: LlmToolCall) => Boolean(call.name)),
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async chatStream(
    messages: LlmMessage[],
    tools: any[],
    onDelta: (delta: string) => void,
  ): Promise<LlmReply> {
    if (this.provider === 'stub') {
      const reply = this.stubReply(messages)
      if (reply.content) onDelta(reply.content)
      return reply
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 90000)
    try {
      let response: Response | null = null
      for (let attempt = 0; attempt < Math.max(1, this.apiKeys.length); attempt++) {
        const res = await fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: this.model,
            messages,
            tools,
            tool_choice: 'auto',
            temperature: 0.2,
            stream: true,
            // 让 OpenAI 兼容 Provider 在最后一个 chunk 回传 usage，用于成本核算
            stream_options: { include_usage: true },
          }),
          signal: controller.signal,
        })
        if (res.ok) {
          response = res
          break
        }
        const detail = await res.text()
        // 走到这里说明还没有任何 delta 发给前端，换 key 重试是安全的
        if (this.switchable(res.status, detail) && this.advanceKey()) continue
        throw new Error(
          `模型调用失败（${res.status}）：${detail.slice(0, 160)}`,
        )
      }
      if (!response) {
        throw new Error('模型调用失败：所有 LLM_API_KEY 均已耗尽或被拒绝')
      }

      const reader = response.body?.getReader()
      if (!reader) throw new Error('模型未返回流式响应')

      const decoder = new TextDecoder()
      let buffer = ''
      let content = ''
      let usage: LlmUsage | undefined
      const toolCalls = new Map<
        number,
        { id: string; name: string; arguments: string }
      >()

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''

        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) continue
          const payload = trimmed.slice(5).trim()
          if (!payload || payload === '[DONE]') continue

          let data: any
          try {
            data = JSON.parse(payload)
          } catch {
            continue
          }

          if (data.usage) {
            usage = {
              promptTokens: Number(data.usage.prompt_tokens) || 0,
              completionTokens: Number(data.usage.completion_tokens) || 0,
              totalTokens: Number(data.usage.total_tokens) || 0,
              // OpenRouter 回传真实费用；其他 Provider 没有这个字段，记 0
              costUsd: Number(data.usage.cost) || 0,
            }
          }

          const delta = data.choices?.[0]?.delta || {}
          if (delta.content) {
            content += delta.content
            onDelta(delta.content)
          }

          for (const call of delta.tool_calls || []) {
            const index = Number.isInteger(call.index) ? call.index : 0
            const entry =
              toolCalls.get(index) || {
                id: call.id || `call_${index}`,
                name: '',
                arguments: '',
              }
            if (call.id) entry.id = call.id
            if (call.function?.name) entry.name = call.function.name
            if (call.function?.arguments) {
              entry.arguments += call.function.arguments
            }
            toolCalls.set(index, entry)
          }
        }
      }

      if (usage) recordLlmUsage(usage.promptTokens, usage.completionTokens, usage.costUsd)

      return {
        content,
        toolCalls: [...toolCalls.values()]
          .map((call) => ({
            id: call.id,
            name: call.name,
            arguments: safeJson(call.arguments),
          }))
          .filter((call) => Boolean(call.name)),
        usage,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  private stubReply(messages: LlmMessage[]): LlmReply {
    const lastUser = [...messages]
      .reverse()
      .find((message) => message.role === 'user')
    const text = String(lastUser?.content || '')
    const toolMessages = messages.filter((message) => message.role === 'tool')

    if (toolMessages.length) {
      const parts = toolMessages.map((message) => {
        const payload = safeJson(message.content)
        if (payload.kind === 'products') return `共 ${payload.total} 个商品`
        if (payload.kind === 'purchase_orders') {
          return `共 ${payload.total} 张采购单`
        }
        if (payload.kind === 'sales_orders') {
          return `共 ${payload.total} 张销售订单`
        }
        if (Array.isArray(payload.items)) {
          return `共 ${payload.items.length} 条库存记录`
        }
        return '已获取查询结果'
      })
      return {
        content: `已完成查询：${parts.join('；')}。详细数据见下方卡片。`,
        toolCalls: [],
      }
    }

    if (/审批|待办/.test(text)) {
      return {
        content: '',
        toolCalls: [
          {
            id: 'stub_call_1',
            name: 'list_pending_approvals',
            arguments: {},
          },
        ],
      }
    }
    if (/采购/.test(text)) {
      return {
        content: '',
        toolCalls: [
          {
            id: 'stub_call_1',
            name: 'list_purchase_orders',
            arguments: { keyword: '', limit: 8 },
          },
        ],
      }
    }
    if (/库存|缺货|安全库存/.test(text)) {
      const storeId = mentionedStoreId(text)
      return {
        content: '',
        toolCalls: [
          {
            id: 'stub_call_1',
            name: 'get_inventory',
            arguments: storeId ? { storeId } : {},
          },
        ],
      }
    }
    if (/订单/.test(text)) {
      return {
        content: '',
        toolCalls: [
          {
            id: 'stub_call_1',
            name: 'list_sales_orders',
            arguments: { keyword: '', limit: 8 },
          },
        ],
      }
    }
    if (/销售|营业额|经营|环比|趋势|毛利|周转|售罄/.test(text)) {
      const storeId = mentionedStoreId(text)
      return {
        content: '',
        toolCalls: [
          {
            id: 'stub_call_1',
            name: 'get_sales_summary',
            arguments: storeId ? { storeId } : {},
          },
        ],
      }
    }
    if (/异常|风险/.test(text)) {
      return {
        content: '',
        toolCalls: [
          {
            id: 'stub_call_1',
            name: 'scan_anomalies',
            arguments: {},
          },
        ],
      }
    }
    if (/商品|产品|SKU/i.test(text)) {
      const keyword = text
        .replace(/(查询|搜索|查找|看看|商品|产品|SKU)/gi, ' ')
        .trim()
      return {
        content: '',
        toolCalls: [
          {
            id: 'stub_call_1',
            name: 'search_products',
            arguments: { keyword, limit: 8 },
          },
        ],
      }
    }

    return {
      content:
        '我可以帮你查询商品、采购单、销售订单、库存和门店经营数据。',
      toolCalls: [],
    }
  }
}
