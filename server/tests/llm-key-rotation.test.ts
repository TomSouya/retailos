import { afterEach, describe, expect, it, vi } from 'vitest'
import { LlmService } from '../src/agent/llm.service'

function makeService(env: Record<string, string>) {
  const config = {
    get: (key: string, fallback?: any) => (key in env ? env[key] : fallback),
  }
  return new LlmService(config as any)
}

function jsonResponse(body: any, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** 流式响应：先给一段 content，最后给 usage */
function sseResponse(chunks: any[]) {
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('LlmService 多 key 兜底', () => {
  it('第一段额度耗尽时自动切第二段，并丢弃第一次的错误响应', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({ error: { message: 'insufficient balance' } }, 429),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [{ message: { content: '2', tool_calls: [] } }],
        }),
      )

    const service = makeService({
      LLM_PROVIDER: 'openai',
      LLM_BASE_URL: 'https://example.test/v1',
      LLM_MODEL: 'test-model',
      LLM_API_KEY: 'key-primary',
      LLM_API_KEY_FALLBACK: 'key-secondary',
    })

    const reply = await service.chat([{ role: 'user', content: '1+1' }], [])

    expect(reply.content).toBe('2')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const secondAuth = (fetchMock.mock.calls[1][1] as any).headers.Authorization
    expect(secondAuth).toBe('Bearer key-secondary')
  })

  it('鉴权失败（401）同样触发切换', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ error: 'invalid key' }, 401))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'ok' } }] }))

    const service = makeService({
      LLM_PROVIDER: 'openai',
      LLM_API_KEY: 'bad',
      LLM_API_KEY_FALLBACK: 'good',
    })

    await service.chat([{ role: 'user', content: 'hi' }], [])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('所有 key 都失败时不再无限重试', async () => {
    // 每次调用都返回新的 Response，避免 body 被重复读取
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        jsonResponse({ error: { message: 'insufficient balance' } }, 429),
      )

    const service = makeService({
      LLM_PROVIDER: 'openai',
      LLM_API_KEY: 'k1',
      LLM_API_KEY_FALLBACK: 'k2,k3',
    })

    await expect(service.chat([{ role: 'user', content: 'hi' }], [])).rejects.toThrow(/429/)
    // 三个 key 各试一次，正好三次
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('流式：非 2xx 时切换，正常时把 delta 透传给调用方', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'quota exceeded' } }, 429))
      .mockResolvedValueOnce(
        sseResponse([
          { choices: [{ delta: { content: '你' } }] },
          { choices: [{ delta: { content: '好' } }] },
          { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
        ]),
      )

    const deltas: string[] = []
    const service = makeService({
      LLM_PROVIDER: 'openai',
      LLM_API_KEY: 'k1',
      LLM_API_KEY_FALLBACK: 'k2',
    })

    const reply = await service.chatStream([{ role: 'user', content: 'hi' }], [], (d) => deltas.push(d))

    expect(deltas.join('')).toBe('你好')
    expect(reply.content).toBe('你好')
    expect(reply.usage?.totalTokens).toBe(12)
  })

  it('编号式配置：第二段可以是完全不同的供应商（base url 与 model 都换）', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'insufficient balance' } }, 429))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'ok' } }] }))

    const service = makeService({
      LLM_PROVIDER: 'openai',
      LLM_1_BASE_URL: 'https://api.coarena.example/v1',
      LLM_1_MODEL: 'coarena-chat',
      LLM_1_API_KEY: 'c-key',
      LLM_2_BASE_URL: 'https://api-inference.modelscope.cn/v1',
      LLM_2_MODEL: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
      LLM_2_API_KEY: 'ms-key',
    })

    await service.chat([{ role: 'user', content: 'hi' }], [])

    const [firstUrl, firstInit] = fetchMock.mock.calls[0]
    const [secondUrl, secondInit] = fetchMock.mock.calls[1]
    expect(String(firstUrl)).toContain('api.coarena.example/v1/chat/completions')
    expect(JSON.parse(String(firstInit.body)).model).toBe('coarena-chat')
    expect(String(secondUrl)).toContain('api-inference.modelscope.cn/v1/chat/completions')
    expect(JSON.parse(String(secondInit.body)).model).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1017')
    expect((secondInit as any).headers.Authorization).toBe('Bearer ms-key')
  })

  it('兼容式配置：fallback 可用独立的 base url / model', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'quota exceeded' } }, 429))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'ok' } }] }))

    const service = makeService({
      LLM_PROVIDER: 'openai',
      LLM_BASE_URL: 'https://api.coarena.example/v1',
      LLM_MODEL: 'coarena-chat',
      LLM_API_KEY: 'c-key',
      LLM_FALLBACK_BASE_URL: 'https://api-inference.modelscope.cn/v1',
      LLM_FALLBACK_MODEL: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
      LLM_API_KEY_FALLBACK: 'ms-key',
    })

    await service.chat([{ role: 'user', content: 'hi' }], [])
    expect(String(fetchMock.mock.calls[1][0])).toContain('modelscope.cn')
  })

  it('编号式优先于兼容式，且忽略没有 key 的段', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'insufficient balance' } }, 429))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'ok' } }] }))

    const service = makeService({
      LLM_PROVIDER: 'openai',
      LLM_BASE_URL: 'https://should-be-ignored.example/v1',
      LLM_API_KEY: 'legacy-key',
      LLM_1_BASE_URL: 'https://api.coarena.example/v1',
      LLM_1_MODEL: 'coarena-chat',
      LLM_1_API_KEY: 'c-key',
      LLM_2_BASE_URL: 'https://api-inference.modelscope.cn/v1',
      LLM_2_MODEL: 'deepseek-chat',
      LLM_3_BASE_URL: 'https://third.example/v1',
      LLM_3_MODEL: 'third-model',
      LLM_3_API_KEY: 'third-key',
    })

    await service.chat([{ role: 'user', content: 'hi' }], [])
    expect(String(fetchMock.mock.calls[0][0])).toContain('api.coarena.example')
    expect(String(fetchMock.mock.calls[1][0])).toContain('third.example')
  })

  it('没有配置 fallback 时沿用原行为（直接抛错）', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      jsonResponse({ error: { message: 'insufficient balance' } }, 429),
    )

    const service = makeService({
      LLM_PROVIDER: 'openai',
      LLM_API_KEY: 'only-one',
    })

    await expect(service.chat([{ role: 'user', content: 'hi' }], [])).rejects.toThrow(/429/)
  })
})
