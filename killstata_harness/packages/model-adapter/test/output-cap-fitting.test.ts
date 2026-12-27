import { afterEach, describe, expect, test } from "bun:test"
import { endpointId, type AdapterAccounting, type UpstreamRequestMeta, type UpstreamTerminal } from "../src/accounting"
import { startAdapter } from "../src/server"
import {
  estimateChatInputTokens,
  fitOutputTokenCap,
  MIN_FITTED_OUTPUT_TOKENS,
  toChatRequest,
} from "../src/translate"
import { toAnthropicRequest } from "../src/translate-anthropic"

const services: Array<{ stop(force?: boolean): unknown }> = []

afterEach(() => {
  for (const s of services.splice(0)) s.stop(true)
})

const okOpenAiSse = (usage?: Record<string, unknown>) =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], ...(usage ? { usage } : {}) })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  )

const okAnthropicSse = () =>
  new Response(
    [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } })}`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
    ].join("\n\n") + "\n\n",
    { headers: { "content-type": "text/event-stream" } },
  )

const longTextReq = (text: string, extra: Record<string, unknown> = {}) => ({
  model: "test-model",
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }],
  ...extra,
})

describe("fitOutputTokenCap 纯函数边界", () => {
  test("输入 + 上限在窗口内或等于窗口时原样保留请求上限", () => {
    expect(fitOutputTokenCap(8192, 10_000, 128_000)).toBe(8192)
    expect(fitOutputTokenCap(8192, 119_808, 128_000)).toBe(8192)
  })

  test("输入 + 上限超出窗口时精准下调至剩余窗口", () => {
    expect(fitOutputTokenCap(32_768, 110_000, 128_000)).toBe(18_000)
    expect(fitOutputTokenCap(8192, 6000, 8192)).toBe(2192)
  })

  test("输入已超出窗口或剩余极小时保持正安全下限，绝不发送 <= 0 且永不抬高于原请求上限", () => {
    expect(fitOutputTokenCap(32_768, 150_000, 128_000)).toBe(MIN_FITTED_OUTPUT_TOKENS)
    expect(fitOutputTokenCap(32_768, 127_950, 128_000)).toBe(MIN_FITTED_OUTPUT_TOKENS)
    // 原请求上限小于安全下限时不得抬高
    expect(fitOutputTokenCap(64, 150_000, 128_000)).toBe(64)
    expect(fitOutputTokenCap(1, 150_000, 128_000)).toBe(1)
    // 小窗口下安全下限按窗口比例收敛且始终 >= 1
    expect(fitOutputTokenCap(800, 800, 1000)).toBe(200)
    expect(fitOutputTokenCap(800, 1200, 1000)).toBe(125)
    expect(fitOutputTokenCap(10, 100, 4)).toBe(1)
  })

  test("未知或非法 contextWindow 时原样返回 requestedCap", () => {
    for (const cw of [undefined, null, 0, -100, Number.NaN, Number.POSITIVE_INFINITY, 4096.5]) {
      expect(fitOutputTokenCap(16_384, 999_999, cw as any)).toBe(16_384)
    }
  })
})

describe("estimateChatInputTokens 估算行为", () => {
  test("base64 图片按固定预算估算，不会被百万字符 base64 误判撑爆上下文；Anthropic thinking 跳过签名", () => {
    const hugeBase64 = "A".repeat(400_000)
    const openaiImg = toChatRequest({
      input: [{
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "看图" },
          { type: "input_image", image_url: `data:image/png;base64,${hugeBase64}` },
        ],
      }],
    }).chat
    const estOpenAi = estimateChatInputTokens(openaiImg)
    expect(estOpenAi).toBeGreaterThanOrEqual(1600)
    expect(estOpenAi).toBeLessThan(3000)

    const anthImg = toAnthropicRequest({
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "分析" }] },
        { type: "reasoning", encrypted_content: "S".repeat(50_000), content: [{ type: "reasoning_text", text: "短思考" }] },
        { type: "function_call", call_id: "c1", name: "view_image", arguments: "{}" },
        {
          type: "function_call_output",
          call_id: "c1",
          output: [{ type: "input_image", image_url: `data:image/png;base64,${hugeBase64}` }],
        },
      ],
    }, { reasoningEffort: "high", reasoningDialect: "anthropic-adaptive" }).chat
    const estAnth = estimateChatInputTokens(anthImg)
    expect(estAnth).toBeGreaterThanOrEqual(1600)
    expect(estAnth).toBeLessThan(3000)
  })

  test("中英文长文本均按预期增长估算 token", () => {
    const cjkEst = estimateChatInputTokens({ messages: [{ role: "user", content: "计量".repeat(2000) }] })
    expect(cjkEst).toBeGreaterThan(4000)
    const asciiEst = estimateChatInputTokens({ messages: [{ role: "user", content: "abcd".repeat(3500) }] })
    expect(asciiEst).toBeGreaterThanOrEqual(4000)
  })
})

describe("toChatRequest / toAnthropicRequest 动态输出上限裁剪", () => {
  test("OpenAI max_tokens 与 max_completion_tokens 在 contextWindow 已知时下调，未知或未设上限时不动", () => {
    const body = longTextReq("a".repeat(21_000)) // ~6000 tokens
    // 1) 未传 contextWindow：保持 4096
    const unchanged = toChatRequest(body, { maxOutputTokens: 4096 }).chat
    expect(unchanged.max_tokens).toBe(4096)

    // 2) 未指定任何 cap：即使传了 contextWindow 也不凭空注入 max_tokens
    const noCap = toChatRequest(body, { contextWindow: 8192 }).chat
    expect(noCap.max_tokens).toBeUndefined()
    expect(noCap.max_completion_tokens).toBeUndefined()

    // 3) max_tokens 超窗 -> 下调至剩余窗口
    const fitted = toChatRequest(body, { maxOutputTokens: 4096, contextWindow: 8192 }).chat
    const est = estimateChatInputTokens(fitted)
    expect(fitted.max_tokens).toBeLessThan(4096)
    expect(fitted.max_tokens).toBeGreaterThanOrEqual(MIN_FITTED_OUTPUT_TOKENS)
    expect(est + fitted.max_tokens).toBeLessThanOrEqual(8192)

    // 4) max_completion_tokens 同样适配
    const fittedCompletion = toChatRequest(body, {
      maxTokensField: "max_completion_tokens",
      maxOutputTokens: 4096,
      contextWindow: 8192,
    }).chat
    expect(fittedCompletion.max_tokens).toBeUndefined()
    expect(fittedCompletion.max_completion_tokens).toBe(fitted.max_tokens)
  })

  test("Anthropic 默认 8192 与显式 maxOutputTokens 均按 contextWindow 裁剪", () => {
    const body = longTextReq("中".repeat(5000)) // ~6500 tokens
    const unchanged = toAnthropicRequest(body).chat
    expect(unchanged.max_tokens).toBe(8192)

    const fitted = toAnthropicRequest(body, { contextWindow: 8192 }).chat
    const est = estimateChatInputTokens(fitted)
    expect(fitted.max_tokens).toBeLessThan(8192)
    expect(fitted.max_tokens).toBeGreaterThanOrEqual(MIN_FITTED_OUTPUT_TOKENS)
    expect(est + fitted.max_tokens).toBeLessThanOrEqual(8192)
  })
})

describe("startAdapter 动态裁剪与严格实验记账隔离", () => {
  test("普通模式 OpenAI/Anthropic 均按 contextWindow 动态裁剪，与 fallbackMaxTokensCache 正确取较小值，且 context limit 400 不污染缓存", async () => {
    const seenOpenAi: number[] = []
    let currentPrompt = "x".repeat(28_000) // ~8000 tokens
    let forceLimit400 = false
    const openaiAdapter = startAdapter({
      resolve: () => ({
        baseURL: "http://fit-openai.local/v1",
        apiKey: "k",
        model: "deepseek-chat",
        maxOutputTokens: 16_384,
        contextWindow: 10_000,
      }),
      fetchImpl: (async (_url: any, init: any) => {
        const payload = JSON.parse(String(init.body))
        seenOpenAi.push(payload.max_tokens)
        if (forceLimit400 && payload.max_tokens > 1000) {
          return new Response(
            "Input tokens (9000) plus max_tokens (1996) total 10996, which exceeds the model context limit 10000",
            { status: 400 },
          )
        }
        return okOpenAiSse()
      }) as typeof fetch,
    })
    services.push(openaiAdapter)

    const sendOpenAi = () =>
      fetch(`http://127.0.0.1:${openaiAdapter.port}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(longTextReq(currentPrompt)),
      })

    // 1) 长提示词：16384 被压低到 ~2000 以适配 10000 窗口
    const r1 = await sendOpenAi()
    expect(r1.status).toBe(200)
    await r1.text()
    expect(seenOpenAi[0]!).toBeLessThan(2500)
    expect(seenOpenAi[0]!).toBeGreaterThan(1500)

    // 2) 上游仍返回 context limit 400 -> 降额重试成功但不写入 fallbackMaxTokensCache
    forceLimit400 = true
    const r2 = await sendOpenAi()
    expect(r2.status).toBe(200)
    await r2.text()
    expect(seenOpenAi).toHaveLength(3)
    expect(seenOpenAi[2]!).toBeLessThan(seenOpenAi[1]!)

    // 3) 恢复短提示词：窗口装得下且缓存未被污染 -> 回到原上限（按 10000 窗口拟合到接近 9990，而非锁死在 ~998）
    forceLimit400 = false
    currentPrompt = "hi"
    const r3 = await sendOpenAi()
    expect(r3.status).toBe(200)
    await r3.text()
    expect(seenOpenAi[3]!).toBeGreaterThan(9500)

    // 4) Anthropic + cache_control 400 重试也保持动态裁剪后的 max_tokens
    const seenAnth: Array<{ maxTokens: number; hasCache: boolean }> = []
    const anthAdapter = startAdapter({
      resolve: () => ({
        protocol: "anthropic-messages",
        baseURL: "http://fit-anth.local/anthropic",
        apiKey: "k",
        model: "claude-compat",
        maxOutputTokens: 16_384,
        contextWindow: 10_000,
      }),
      fetchImpl: (async (_url: any, init: any) => {
        const raw = String(init.body)
        const payload = JSON.parse(raw)
        const hasCache = raw.includes('"cache_control"')
        seenAnth.push({ maxTokens: payload.max_tokens, hasCache })
        if (hasCache) return new Response("unknown field: cache_control", { status: 400 })
        return okAnthropicSse()
      }) as typeof fetch,
    })
    services.push(anthAdapter)

    const rAnth = await fetch(`http://127.0.0.1:${anthAdapter.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(longTextReq("a".repeat(28_000))),
    })
    expect(rAnth.status).toBe(200)
    await rAnth.text()
    expect(seenAnth).toHaveLength(2)
    expect(seenAnth[0]!.hasCache).toBe(true)
    expect(seenAnth[1]!.hasCache).toBe(false)
    expect(seenAnth[0]!.maxTokens).toBeLessThan(2500)
    expect(seenAnth[1]!.maxTokens).toBe(seenAnth[0]!.maxTokens)
  })

  test("严格实验记账模式（accounting）100% 不受 contextWindow 动态裁剪影响，且原校验规则完全保持", async () => {
    let sentBody: any = null
    let upstreamCalls = 0
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        upstreamCalls++
        sentBody = await req.json()
        return okOpenAiSse({ prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 })
      },
    })
    services.push(upstream)

    const baseURL = `http://127.0.0.1:${upstream.port}/v1`
    const reserved: UpstreamRequestMeta[] = []
    const settled: Array<{ meta: UpstreamRequestMeta; terminal: UpstreamTerminal }> = []
    const accounting: AdapterAccounting = {
      maxOutputTokens: 512,
      reserve(meta) { reserved.push(meta) },
      settle(meta, terminal) { settled.push({ meta, terminal }) },
    }

    // 1) 即使 resolve 提供极小 contextWindow=200 且输入远超 200 tokens，实验策略仍严格保持 max_tokens=512，不被下调
    const adapter = startAdapter({
      accounting,
      resolve: () => ({
        baseURL,
        apiKey: "synthetic-experiment-key-not-public",
        model: "fake-model",
        contextWindow: 200,
      }),
    })
    services.push(adapter)

    const resOk = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(longTextReq("x".repeat(4000), { model: "fake-model" })),
    })
    expect(resOk.status).toBe(200)
    expect(await resOk.text()).toContain("response.completed")
    expect(upstreamCalls).toBe(1)
    expect(sentBody.max_tokens).toBe(512)
    expect(reserved).toHaveLength(1)
    expect(reserved[0]).toMatchObject({ endpointId: endpointId(baseURL), maxOutputTokens: 512 })
    expect(settled).toHaveLength(1)
    expect(settled[0]!.terminal.outcome).toBe("completed")

    // 2) 实验模式下请求超范围 max_output_tokens 仍被 400 严格拒绝，绝不会先被动态下调从而绕过实验上限校验！
    const resRejected = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(longTextReq("x".repeat(4000), { model: "fake-model", max_output_tokens: 9999 })),
    })
    expect(resRejected.status).toBe(400)
    expect(((await resRejected.json()) as any).error?.code).toBe("experiment_request_rejected")
    expect(upstreamCalls).toBe(1)
    expect(reserved).toHaveLength(1)

    // 3) Anthropic 实验模式同样不受 contextWindow 动态裁剪影响
    const anthSent: any[] = []
    const anthAccounting: AdapterAccounting = {
      maxOutputTokens: 512,
      reserve(meta) { reserved.push(meta) },
      settle(meta, terminal) { settled.push({ meta, terminal }) },
    }
    const anthAdapter = startAdapter({
      accounting: anthAccounting,
      resolve: () => ({
        protocol: "anthropic-messages",
        baseURL: "http://policy-anth.local/anthropic",
        apiKey: "synthetic-experiment-key-not-public",
        model: "claude-test",
        contextWindow: 200,
      }),
      fetchImpl: (async (_url: any, init: any) => {
        anthSent.push(JSON.parse(String(init.body)))
        return okAnthropicSse()
      }) as typeof fetch,
    })
    services.push(anthAdapter)
    const resAnth = await fetch(`http://127.0.0.1:${anthAdapter.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(longTextReq("x".repeat(4000), { model: "claude-test" })),
    })
    expect(resAnth.status).toBe(200)
    await resAnth.text()
    expect(anthSent).toHaveLength(1)
    expect(anthSent[0].max_tokens).toBe(512)
  })
})
