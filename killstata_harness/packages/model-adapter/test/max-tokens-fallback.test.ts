import { afterEach, describe, expect, test } from "bun:test"
import { extractFallbackMaxTokens, startAdapter } from "../src/server"

const services: Array<{ stop(force?: boolean): unknown }> = []
afterEach(() => {
  for (const s of services.splice(0)) s.stop(true)
})

const okOpenAiSse = () =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  )

const okAnthropicSse = () =>
  new Response(
    [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } })}`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
    ].join("\n\n") + "\n\n",
    { headers: { "content-type": "text/event-stream" } },
  )

const userReq = (model = "test-model") => ({
  model,
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
})

describe("extractFallbackMaxTokens 中英文上限报错解析", () => {
  test("准确解析国内主流厂商中文 max_tokens 上限与区间报错", () => {
    const cases: Array<[string, number, number]> = [
      ["参数 max_tokens 不能超过 8192", 32768, 8192],
      ["max_tokens 最大为 8192", 32768, 8192],
      ["max_tokens 最大值为4096", 32768, 4096],
      ["max_tokens 上限：16384", 32768, 16384],
      ["max_tokens 超出模型最大输出限制 8192", 32768, 8192],
      ["max_tokens(32768) 超出上限，范围 [1, 8192]", 32768, 8192],
      ["max_tokens 范围 1~16384", 32768, 16384],
      ["max_tokens 合法区间：1～8192", 32768, 8192],
      ["max_tokens 必须在 1 到 4096 之间", 32768, 4096],
      ["max_tokens 须在 1 至 8192 之间", 32768, 8192],
      ["max_tokens 必须小于 8193", 32768, 8192],
      ["max_tokens 小于等于 8192", 32768, 8192],
      ["max_tokens ≤ 8192", 32768, 8192],
      ["max_tokens 超出限制: 32768, 最大值为 8192", 32768, 8192],
      ["claude-3-7-sonnet max_tokens 不能超过 8192", 32768, 8192],
      ["最大输出长度不能超过 4096", 32768, 4096],
      ["max_tokens 超出模型最大输出限制", 32768, 4096],
    ]
    for (const [msg, sent, expected] of cases) {
      expect(extractFallbackMaxTokens(msg, sent)).toBe(expected)
    }
  })

  test("兼容英文上限与区间报错（DeepSeek / DashScope / OpenAI）", () => {
    expect(extractFallbackMaxTokens("Invalid max_tokens value, the valid range of max_tokens is [1, 8192]", 32768)).toBe(8192)
    expect(extractFallbackMaxTokens("Range of max_tokens should be [1, 8192]", 32768)).toBe(8192)
    expect(extractFallbackMaxTokens("max_completion_tokens exceeds maximum of 16384", 32768)).toBe(16384)
    expect(extractFallbackMaxTokens("max_tokens must be less than 8193", 32768)).toBe(8192)
    expect(extractFallbackMaxTokens("max_tokens > maximum allowed of 8192", 16384)).toBe(8192)
  })

  test("拒绝无关 400 报错与非法 sentCap（返回 null，绝不误触发降额重试）", () => {
    const unrelated = [
      "prompt is too long",
      "输入长度超过最大上限 32768",
      "上下文长度超出范围 [1, 32768]",
      "unknown field: max_tokens",
      "temperature 必须在 [0, 2] 范围内",
      "max_tokens 必须为正整数",
      "最大输出token 必须为正整数",
    ]
    for (const msg of unrelated) {
      expect(extractFallbackMaxTokens(msg, 32768)).toBeNull()
    }
    expect(extractFallbackMaxTokens("max_tokens 不能超过 8192", 1)).toBeNull()
    expect(extractFallbackMaxTokens("max_tokens 不能超过 8192", 0)).toBeNull()
    expect(extractFallbackMaxTokens("max_tokens 不能超过 8192", Number.NaN)).toBeNull()
  })
})

describe("startAdapter 按 (baseURL, model) 缓存降额 maxOutputTokens 上限", () => {
  test("OpenAI 中文 400 降额重试成功后缓存，二次请求（含尾斜杠差异）直接带降额上限且不污染其他模型或更小用户上限", async () => {
    const seen: Array<{ model: string; cap: number }> = []
    let activeBase = "http://cn-provider.local/v1"
    let activeModel = "deepseek-chat"
    let activeCap: number | null = 32768

    const adapter = startAdapter({
      resolve: () => ({ baseURL: activeBase, apiKey: "k", model: activeModel, maxOutputTokens: activeCap }),
      fetchImpl: (async (_url: any, init: any) => {
        const body = JSON.parse(String(init.body))
        seen.push({ model: body.model, cap: body.max_tokens })
        if (body.model === "deepseek-chat" && body.max_tokens > 8192) {
          return new Response(JSON.stringify({ error: { message: "参数 max_tokens 不能超过 8192" } }), { status: 400 })
        }
        return okOpenAiSse()
      }) as typeof fetch,
    })
    services.push(adapter)

    const post = () =>
      fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(userReq(activeModel)),
      })

    // 第 1 次：32768 -> 400 中文报错 -> 自动降额 8192 -> 200 并写入缓存
    const r1 = await post()
    expect(r1.status).toBe(200)
    expect(await r1.text()).toContain("response.completed")
    expect(seen).toEqual([
      { model: "deepseek-chat", cap: 32768 },
      { model: "deepseek-chat", cap: 8192 },
    ])

    // 第 2 次（尾斜杠不同但同一 baseURL+model）：直接发 8192，仅 1 次上游调用，零 400
    activeBase = "http://cn-provider.local/v1///"
    const r2 = await post()
    expect(r2.status).toBe(200)
    expect(await r2.text()).toContain("response.completed")
    expect(seen).toHaveLength(3)
    expect(seen[2]).toEqual({ model: "deepseek-chat", cap: 8192 })

    // 第 3 次（用户显式配置更小值 2048）：不抬高至缓存 8192
    activeCap = 2048
    const r3 = await post()
    expect(r3.status).toBe(200)
    expect(await r3.text()).toContain("response.completed")
    expect(seen[3]).toEqual({ model: "deepseek-chat", cap: 2048 })

    // 第 4 次（换用同端点另一模型 deepseek-reasoner）：不受 deepseek-chat 缓存影响，仍发 32768
    activeModel = "deepseek-reasoner"
    activeCap = 32768
    const r4 = await post()
    expect(r4.status).toBe(200)
    expect(await r4.text()).toContain("response.completed")
    expect(seen[4]).toEqual({ model: "deepseek-reasoner", cap: 32768 })
  })

  test("Anthropic 协议区间 400 降额并缓存，二次请求直接发降额上限", async () => {
    const sentCaps: number[] = []
    const adapter = startAdapter({
      resolve: () => ({
        protocol: "anthropic-messages",
        baseURL: "http://cn-anth.local/anthropic",
        apiKey: "k",
        model: "claude-compat",
        maxOutputTokens: 32768,
      }),
      fetchImpl: (async (_url: any, init: any) => {
        const body = JSON.parse(String(init.body))
        sentCaps.push(body.max_tokens)
        if (body.max_tokens > 16384) {
          return new Response(JSON.stringify({ error: { message: "max_tokens 范围 1~16384" } }), { status: 400 })
        }
        return okAnthropicSse()
      }) as typeof fetch,
    })
    services.push(adapter)

    const r1 = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(userReq("claude-compat")),
    })
    expect(r1.status).toBe(200)
    expect(await r1.text()).toContain("response.completed")

    const r2 = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(userReq("claude-compat")),
    })
    expect(r2.status).toBe(200)
    expect(await r2.text()).toContain("response.completed")
    expect(sentCaps).toEqual([32768, 16384, 16384])
  })

  test("降额重试失败（非 2xx）或上下文长度溢出不污染缓存；超 256 项时有界淘汰", async () => {
    // 1) 重试失败不写入缓存
    const failedRetryCaps: number[] = []
    let mode: "fail-retry" | "context-overflow" | "ok" = "fail-retry"
    let attempt = 0
    const adapter1 = startAdapter({
      resolve: () => ({ baseURL: "http://edge.local/v1", apiKey: "k", model: "m-edge", maxOutputTokens: 32768 }),
      fetchImpl: (async (_url: any, init: any) => {
        const body = JSON.parse(String(init.body))
        failedRetryCaps.push(body.max_tokens)
        attempt++
        if (mode === "fail-retry") {
          if (attempt === 1) return new Response("max_tokens 不能超过 8192", { status: 400 })
          return new Response("upstream down", { status: 500 })
        }
        if (mode === "context-overflow") {
          if (body.max_tokens > 4096) return new Response("input_tokens + max_tokens exceeds context length 32768", { status: 400 })
          return okOpenAiSse()
        }
        return okOpenAiSse()
      }) as typeof fetch,
    })
    services.push(adapter1)

    const send1 = () =>
      fetch(`http://127.0.0.1:${adapter1.port}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(userReq("m-edge")),
      })

    const rFail = await send1()
    expect(rFail.status).toBe(500)
    mode = "ok"
    const rAfterFail = await send1()
    expect(rAfterFail.status).toBe(200)
    expect(await rAfterFail.text()).toContain("response.completed")
    // 重试失败未写入缓存，下一次仍按 32768 发送
    expect(failedRetryCaps).toEqual([32768, 8192, 32768])

    // 2) 单次上下文+输出溢出：本次降额重试成功，但不永久污染缓存
    mode = "context-overflow"
    const rCtx = await send1()
    expect(rCtx.status).toBe(200)
    expect(await rCtx.text()).toContain("response.completed")
    mode = "ok"
    const rAfterCtx = await send1()
    expect(rAfterCtx.status).toBe(200)
    expect(await rAfterCtx.text()).toContain("response.completed")
    expect(failedRetryCaps.slice(3)).toEqual([32768, 4096, 32768])

    // 3) 超过 256 项 (baseURL, model) 触发有界 LRU 淘汰，最早项被逐出而不内存泄漏
    let curModel = "m-0"
    const seenByModel = new Map<string, number[]>()
    const adapterBounded = startAdapter({
      resolve: () => ({ baseURL: "http://bounded.local/v1", apiKey: "k", model: curModel, maxOutputTokens: 32768 }),
      fetchImpl: (async (_url: any, init: any) => {
        const body = JSON.parse(String(init.body))
        const arr = seenByModel.get(body.model) ?? []
        arr.push(body.max_tokens)
        seenByModel.set(body.model, arr)
        if (body.max_tokens > 8192) return new Response("max_tokens 不能超过 8192", { status: 400 })
        return okOpenAiSse()
      }) as typeof fetch,
    })
    services.push(adapterBounded)

    for (let i = 0; i < 257; i++) {
      curModel = `m-${i}`
      const res = await fetch(`http://127.0.0.1:${adapterBounded.port}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(userReq(curModel)),
      })
      expect(res.status).toBe(200)
      await res.text()
    }
    // m-256 仍在缓存内 -> 再次请求直接发 8192（1 次上游调用）
    curModel = "m-256"
    await (await fetch(`http://127.0.0.1:${adapterBounded.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(userReq(curModel)),
    })).text()
    expect(seenByModel.get("m-256")).toEqual([32768, 8192, 8192])

    // m-0 已被有界 Map 淘汰 -> 再次请求重新尝试 32768 后降额 8192
    curModel = "m-0"
    await (await fetch(`http://127.0.0.1:${adapterBounded.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(userReq(curModel)),
    })).text()
    expect(seenByModel.get("m-0")).toEqual([32768, 8192, 32768, 8192])
  })
})
