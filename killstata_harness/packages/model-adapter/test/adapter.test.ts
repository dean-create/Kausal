import { describe, expect, test } from "bun:test"
import { toChatRequest, AdapterRequestError } from "../src/translate"
import { parseSse, toResponsesEvents } from "../src/stream"
import { startAdapter } from "../src/server"

const sse = (...chunks: (object | "[DONE]")[]) => chunks.map((c) => `data: ${c === "[DONE]" ? c : JSON.stringify(c)}\n\n`).join("")
const delta = (d: object, finish: string | null = null) => ({ choices: [{ index: 0, delta: d, finish_reason: finish }] })
const toStream = (s: string, cut?: number) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(cut ? s.slice(0, cut) : s)); c.close() } })
const run = async (s: string, cut?: number, custom: string[] = []) => { const out: any[] = []; for await (const e of toResponsesEvents(parseSse(toStream(s, cut)), "m", new Set(custom))) out.push(e); return out }

describe("请求转换", () => {
  test("instructions/developer→system，reasoning+function_call 合并为一条 assistant，并回传 reasoning_content", () => {
    const { chat } = toChatRequest({ model: "deepseek-chat", instructions: "基础",
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "规则" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "跑回归" }] },
        { type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "先想想" }] },
        { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{\"cmd\":\"ls\"}" },
        { type: "function_call", call_id: "c2", name: "exec_command", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "a.csv" },
        { type: "function_call_output", call_id: "c2", output: "ok" },
      ],
      tools: [{ type: "function", name: "exec_command", parameters: { type: "object" } }, { type: "web_search" }], max_output_tokens: 100 })
    expect(chat.messages.map((m: any) => m.role)).toEqual(["system", "system", "user", "assistant", "tool", "tool"])
    const a: any = chat.messages[3]
    expect(a.reasoning_content).toBe("先想想"); expect(a.tool_calls).toHaveLength(2); expect(a.content).toBeNull()
    expect(chat.max_tokens).toBe(100); expect(chat.tools).toHaveLength(1)
  })
  test("未知输入项、以及模型不支持时的图片被明确拒绝而不是静默丢弃", () => {
    expect(() => toChatRequest({ input: [{ type: "local_shell_call" }] })).toThrow(AdapterRequestError)
    expect(() => toChatRequest({ input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "x" }] }] }, { imageInput: false })).toThrow(AdapterRequestError)
  })
  test("function_call 空白或缺失 arguments 兜底为合法 JSON {}", () => {
    const { chat } = toChatRequest({
      model: "deepseek-chat",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "查文件" }] },
        { type: "function_call", call_id: "c1", name: "research_inspect", arguments: "   " },
        { type: "function_call", call_id: "c2", name: "research_inspect" },
      ],
    })
    const a: any = chat.messages[1]
    expect(a.tool_calls[0].function.arguments).toBe("{}")
    expect(a.tool_calls[1].function.arguments).toBe("{}")
  })
})

describe("流式转换", () => {
  test("思考→文本→完成，带 usage", async () => {
    const ev = await run(sse(delta({ reasoning_content: "想" }), delta({ reasoning_content: "想" }), delta({ content: "你" }), delta({ content: "好" }), delta({}, "stop"),
      { choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }, "[DONE]"))
    expect(ev.map((e) => e.type)).toEqual(["response.created", "response.output_item.added", "response.reasoning_text.delta", "response.reasoning_text.delta",
      "response.output_item.done", "response.output_item.added", "response.content_part.added", "response.output_text.delta", "response.output_text.delta", "response.output_item.done", "response.completed"])
    const done = ev.at(-1)
    expect(done.response.output.map((o: any) => o.type)).toEqual(["reasoning", "message"])
    expect(done.response.output[0].content[0].text).toBe("想想"); expect(done.response.output[1].content[0].text).toBe("你好")
    expect(done.response.usage).toMatchObject({ input_tokens: 5, output_tokens: 3 })
  })
  test("多个并行 tool_call 按 index 拼装参数", async () => {
    const ev = await run(sse(
      delta({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "exec_command", arguments: "" } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: "{\"cmd\":" } }] }),
      delta({ tool_calls: [{ index: 1, id: "c2", type: "function", function: { name: "view_image", arguments: "{}" } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: "\"ls\"}" } }] }), delta({}, "tool_calls"), "[DONE]"))
    const calls = ev.at(-1).response.output
    expect(calls.map((c: any) => [c.call_id, c.name, c.arguments])).toEqual([["c1", "exec_command", "{\"cmd\":\"ls\"}"], ["c2", "view_image", "{}"]])
  })
  test("流在 finish_reason 之前中断 → response.failed，而不是假装完成", async () => {
    const ev = await run(sse(delta({ content: "半句" })))
    expect(ev.at(-1).type).toBe("response.failed")
    expect(ev.at(-1).response.error.message).toContain("中断")
  })
  test("上游流内 error 与坏 JSON → response.failed", async () => {
    expect((await run(sse({ error: { message: "boom" } }))).at(-1).type).toBe("response.failed")
    expect((await run("data: {bad\n\n")).at(-1).type).toBe("response.failed")
  })
  test("finish_reason=length → incomplete", async () => {
    expect((await run(sse(delta({ content: "x" }), delta({}, "length"), "[DONE]"))).at(-1).type).toBe("response.incomplete")
  })
})

describe("HTTP 服务", () => {
  const post = (port: number, body: object) => fetch(`http://127.0.0.1:${port}/v1/responses`, { method: "POST", body: JSON.stringify(body) })
  test("429 的 Retry-After 被透传", async () => {
    const s = startAdapter({ upstreamBaseURL: "http://x/v1", apiKey: () => "k", fetchImpl: (async () => new Response("slow", { status: 429, headers: { "retry-after": "7" } })) as any })
    const r = await post(s.port!, { input: [] }); s.stop(true)
    expect(r.status).toBe(429); expect(r.headers.get("retry-after")).toBe("7")
  })
  test("上游 401/429/500 原状态返回，且不泄露密钥", async () => {
    for (const status of [401, 429, 500]) {
      const s = startAdapter({ upstreamBaseURL: "http://x/v1", apiKey: () => "sk-SECRET", fetchImpl: (async () => new Response("bad sk-SECRET key", { status })) as any })
      const r = await post(s.port!, { input: [] }); const t = await r.text(); s.stop(true)
      expect(r.status).toBe(status); expect(t).not.toContain("sk-SECRET"); expect(t).toContain("已脱敏")
    }
  })
  test("未配置密钥 → 401，且不访问上游", async () => {
    let hit = false
    const s = startAdapter({ upstreamBaseURL: "http://x/v1", apiKey: () => undefined, fetchImpl: (async () => { hit = true; return new Response() }) as any })
    const r = await post(s.port!, { input: [] }); s.stop(true)
    expect(r.status).toBe(401); expect(hit).toBe(false)
  })
  test("格式非法密钥 → 401 且不访问上游、不泄露原文；首尾空白密钥自动 trim 后放行", async () => {
    for (const bad of ["sk-abc\ndef123456", "sk-密钥123456", "sk-abc def123456"]) {
      let hit = false
      const s = startAdapter({ upstreamBaseURL: "http://x/v1", apiKey: () => bad, fetchImpl: (async () => { hit = true; return new Response() }) as any })
      const r = await post(s.port!, { input: [] }); const t = await r.text(); s.stop(true)
      expect(r.status).toBe(401); expect(hit).toBe(false)
      expect(t).toContain("invalid_api_key_format")
      expect(t).not.toContain("abc"); expect(t).not.toContain("def123456"); expect(t).not.toContain("密钥123456")
    }
    let hit = false
    let authHeader: string | undefined
    const ok = sse(delta({ content: "好" }), delta({}, "stop"), "[DONE]")
    const s = startAdapter({
      upstreamBaseURL: "http://x/v1",
      apiKey: () => "sk-validkey123456\n",
      fetchImpl: (async (_u: string, init: any) => { hit = true; authHeader = init?.headers?.authorization; return new Response(ok) }) as any,
    })
    const r = await post(s.port!, { input: [] }); await r.text(); s.stop(true)
    expect(r.status).toBe(200); expect(hit).toBe(true); expect(authHeader).toBe("Bearer sk-validkey123456")
  })
  test("上游不可达 → 502；成功流端到端转换", async () => {
    const s1 = startAdapter({ upstreamBaseURL: "http://x/v1", apiKey: () => "k", fetchImpl: (async () => { throw new Error("ECONNREFUSED") }) as any })
    expect((await post(s1.port!, { input: [] })).status).toBe(502); s1.stop(true)
    const ok = sse(delta({ content: "好" }), delta({}, "stop"), "[DONE]")
    let seen: any
    const s2 = startAdapter({ upstreamBaseURL: "http://x/v1", apiKey: () => "k", model: "deepseek-chat", fetchImpl: (async (_u: string, init: any) => { seen = JSON.parse(init.body); return new Response(ok) }) as any })
    const r = await post(s2.port!, { model: "gpt-x", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }); const t = await r.text(); s2.stop(true)
    expect(seen.model).toBe("deepseek-chat"); expect(seen.stream_options.include_usage).toBe(true)
    expect(t).toContain("response.completed")
  })
})

describe("图片与自由文本工具", () => {
  test("用户图片转为 image_url 内容；模型不支持图片时明确报错而不是丢弃", () => {
    const body = { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "看图" }, { type: "input_image", image_url: "data:image/png;base64,AAAA" }] }] }
    const m: any = toChatRequest(body).chat.messages[0]
    expect(m.content).toEqual([{ type: "text", text: "看图" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }])
    expect(() => toChatRequest(body, { imageInput: false })).toThrow(/不支持图片/)
  })
  test("工具结果里的图片：文本留在 tool 消息，图片作为随后的 user 消息送达", () => {
    const { chat } = toChatRequest({ input: [
      { type: "function_call", call_id: "c1", name: "view_image", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: [{ type: "input_text", text: "图1" }, { type: "input_image", image_url: "data:image/png;base64,BBBB" }] },
    ] })
    expect(chat.messages.map((m: any) => m.role)).toEqual(["assistant", "tool", "user"])
    expect((chat.messages[1] as any).content).toBe("图1")
    expect(JSON.stringify(chat.messages[2])).toContain("BBBB")
    expect(() => toChatRequest({ input: [{ type: "function_call_output", call_id: "c", output: [{ type: "input_image", image_url: "x" }] }] }, { imageInput: false })).toThrow(AdapterRequestError)
  })
  test("imageInput=false 时从 tools 过滤 view_image 并记入 droppedTools；默认与 imageInput=true 保留", () => {
    const body = {
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "跑回归" }] }],
      tools: [
        { type: "function", name: "exec_command", description: "执行", parameters: { type: "object" } },
        { type: "function", name: "view_image", description: "看图", parameters: { type: "object" } },
      ],
    }
    const textOnly = toChatRequest(body, { imageInput: false })
    expect(textOnly.chat.tools.map((t: any) => t.function.name)).toEqual(["exec_command"])
    expect(textOnly.droppedTools).toEqual(["view_image"])

    const onlyView = toChatRequest({ ...body, tools: [{ type: "function", name: "view_image", parameters: { type: "object" } }] }, { imageInput: false })
    expect(onlyView.chat.tools).toBeUndefined()
    expect(onlyView.chat.tool_choice).toBeUndefined()
    expect(onlyView.droppedTools).toEqual(["view_image"])

    const defaultKeep = toChatRequest(body)
    expect(defaultKeep.chat.tools.map((t: any) => t.function.name)).toEqual(["exec_command", "view_image"])
    expect(defaultKeep.droppedTools).toEqual([])

    const explicitKeep = toChatRequest(body, { imageInput: true })
    expect(explicitKeep.chat.tools.map((t: any) => t.function.name)).toEqual(["exec_command", "view_image"])
    expect(explicitKeep.droppedTools).toEqual([])
  })
  test("custom 工具（apply_patch）：请求侧包成 {input} 函数，回程还原为 custom_tool_call，历史项可回放", async () => {
    const { chat, customTools } = toChatRequest({ tools: [{ type: "custom", name: "apply_patch", description: "补丁" }],
      input: [{ type: "custom_tool_call", call_id: "p1", name: "apply_patch", input: "*** Begin Patch" }, { type: "custom_tool_call_output", call_id: "p1", output: "Done" }] })
    expect((chat.tools as any)[0].function.parameters.required).toEqual(["input"])
    expect(JSON.parse((chat.messages[0] as any).tool_calls[0].function.arguments)).toEqual({ input: "*** Begin Patch" })
    expect(chat.messages[1]).toMatchObject({ role: "tool", tool_call_id: "p1", content: "Done" })
    const ev = await run(sse(delta({ tool_calls: [{ index: 0, id: "p2", type: "function", function: { name: "apply_patch", arguments: "{\"input\":\"*** Begin" } }] }), delta({ tool_calls: [{ index: 0, function: { arguments: " Patch\"}" } }] }), delta({}, "tool_calls"), "[DONE]"), undefined, ["apply_patch"])
    const item = ev.at(-1).response.output[0]
    expect(ev.at(-1).type).toBe("response.completed")
    expect(item).toMatchObject({ type: "custom_tool_call", call_id: "p2", name: "apply_patch", input: "*** Begin Patch" })
    expect(ev.some((e) => e.type === "response.function_call_arguments.delta")).toBe(false)
  })
  test("非对象 JSON 或非数组 input/tools 返回 400 invalid_request 且零上游调用（OpenAI 与 Anthropic）", async () => {
    for (const protocol of ["openai-completions", "anthropic-messages"] as const) {
      let fetched = 0
      const adapter = startAdapter({
        resolve: () => ({ baseURL: "http://127.0.0.1:9/v1", apiKey: "sk-bad-shape-secret", model: "m", protocol }),
        fetchImpl: (async () => { fetched++; return new Response("ok") }) as unknown as typeof fetch,
      })
      try {
        for (const raw of ["null", "[]", '"str"', "123", '{"input":123}', '{"tools":"bad"}']) {
          const r = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: raw,
          })
          expect(r.status).toBe(400)
          const j = (await r.json()) as any
          expect(j.error?.code).toBe("invalid_request")
          expect(JSON.stringify(j)).not.toContain("sk-bad-shape-secret")
        }
        expect(fetched).toBe(0)
      } finally {
        adapter.stop(true)
      }
    }
  })
})
