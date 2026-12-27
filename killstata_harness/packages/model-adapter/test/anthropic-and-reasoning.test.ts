import { afterEach, describe, expect, test } from "bun:test"
import { AdapterRequestError, toChatRequest } from "../src/translate"
import {
  anthropicMessagesURL,
  anthropicModelsURL,
  encodeScopedSignature,
  rememberThinkingSignature,
  toAnthropicRequest,
} from "../src/translate-anthropic"
import { parseSse } from "../src/stream"
import { toAnthropicResponsesEvents } from "../src/stream-anthropic"
import { startAdapter } from "../src/server"
import type { UpstreamTerminal } from "../src/accounting"
import { parseReportedUsage } from "../src/usage"

const services: Array<{ stop(force?: boolean): unknown }> = []
afterEach(() => {
  for (const s of services.splice(0)) s.stop(true)
})

const anthropicSse = (...frames: Array<{ event?: string; data: unknown }>) =>
  frames
    .map((f) => `${f.event ? `event: ${f.event}\n` : ""}data: ${typeof f.data === "string" ? f.data : JSON.stringify(f.data)}\n\n`)
    .join("")

const toStream = (s: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(s))
      c.close()
    },
  })

async function runAnthropicSse(s: string, custom: string[] = [], textOnly = false) {
  const events: any[] = []
  const terminals: UpstreamTerminal[] = []
  let settled = false
  for await (const ev of toAnthropicResponsesEvents(
    parseSse(toStream(s)),
    "claude-like",
    new Set(custom),
    async (t) => {
      terminals.push(t)
      await Promise.resolve()
      settled = true
    },
    (msg) => msg.replaceAll("sk-SECRET", "[已脱敏]"),
    textOnly,
  )) {
    if (ev.type === "response.completed" || ev.type === "response.incomplete") expect(settled).toBe(true)
    events.push(ev)
  }
  return { events, terminals, final: events.at(-1) }
}

describe("URL 规范化（OpenAI 与 Anthropic）", () => {
  test("兼容 /anthropic、/v1、/v1/messages 等基础路径", () => {
    expect(anthropicMessagesURL("https://api.deepseek.com/anthropic")).toBe("https://api.deepseek.com/anthropic/v1/messages")
    expect(anthropicMessagesURL("https://api.scnet.cn/api/llm/anthropic/")).toBe("https://api.scnet.cn/api/llm/anthropic/v1/messages")
    expect(anthropicMessagesURL("https://api.siliconflow.cn/v1")).toBe("https://api.siliconflow.cn/v1/messages")
    expect(anthropicMessagesURL("https://tokenhub.tencentmaas.com/v1/")).toBe("https://tokenhub.tencentmaas.com/v1/messages")
    expect(anthropicMessagesURL("https://api.anthropic.com")).toBe("https://api.anthropic.com/v1/messages")
    expect(anthropicMessagesURL("https://custom.example.com/v1/messages")).toBe("https://custom.example.com/v1/messages")

    expect(anthropicModelsURL("https://api.deepseek.com/anthropic")).toBe("https://api.deepseek.com/anthropic/v1/models")
    expect(anthropicModelsURL("https://api.siliconflow.cn/v1/messages")).toBe("https://api.siliconflow.cn/v1/models")
  })
})

describe("OpenAI 协议推理档位与历史回传", () => {
  const baseBody = {
    model: "deepseek-flash",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "你好" }] },
      { type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "内心想法" }] },
      { type: "function_call", call_id: "c1", name: "ls", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "ok" },
    ],
  }

  test("未传 reasoningEffort 或 none 方言时不额外注入字段，并保留历史 reasoning_content", () => {
    const { chat } = toChatRequest(baseBody, { reasoningEffort: null, reasoningDialect: "deepseek" })
    expect(chat.thinking).toBeUndefined()
    expect(chat.reasoning_effort).toBeUndefined()
    expect((chat.messages[1] as any).reasoning_content).toBe("内心想法")
  })

  test("deepseek 方言 off 关闭思考并丢弃历史 reasoning_content；low/high 启用思考并传 reasoning_effort", () => {
    const offChat = toChatRequest(baseBody, { reasoningEffort: "off", reasoningDialect: "deepseek" }).chat
    expect(offChat.thinking).toEqual({ type: "disabled" })
    expect(offChat.reasoning_effort).toBeUndefined()
    expect((offChat.messages[1] as any).reasoning_content).toBeUndefined()

    const highChat = toChatRequest(baseBody, { reasoningEffort: "high", reasoningDialect: "deepseek" }).chat
    expect(highChat.thinking).toEqual({ type: "enabled" })
    expect(highChat.reasoning_effort).toBe("high")
    expect((highChat.messages[1] as any).reasoning_content).toBe("内心想法")
  })

  test("openai-effort 方言映射 off→none、high→high", () => {
    expect(toChatRequest(baseBody, { reasoningEffort: "off", reasoningDialect: "openai-effort" }).chat.reasoning_effort).toBe("none")
    expect(toChatRequest(baseBody, { reasoningEffort: "high", reasoningDialect: "openai-effort" }).chat.reasoning_effort).toBe("high")
  })
})

describe("Anthropic 请求转换", () => {
  test("system 聚合、连续同角色合并、thinking signature 回传与 apply_patch 包装", () => {
    rememberThinkingSignature("rs_cached", "先查缓存", "sig_from_cache")
    const png = "data:image/png;base64,AAAA"
    const { chat, customTools, droppedTools } = toAnthropicRequest(
      {
        model: "deepseek-v4-pro",
        instructions: "基础系统指令",
        input: [
          { type: "message", role: "developer", content: [{ type: "input_text", text: "补充规则" }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "第1句" }] },
          { type: "message", role: "user", content: [{ type: "input_image", image_url: png }] },
          { type: "reasoning", id: "rs_cached", summary: [], content: [{ type: "reasoning_text", text: "先查缓存" }] },
          { type: "function_call", call_id: "c1", name: "exec", arguments: "{\"cmd\":\"pwd\"}" },
          { type: "custom_tool_call", call_id: "p1", name: "apply_patch", input: "*** Begin Patch\n*** End Patch" },
          { type: "function_call_output", call_id: "c1", output: [{ type: "input_text", text: "图" }, { type: "input_image", image_url: png }] },
          { type: "custom_tool_call_output", call_id: "p1", output: "Patched" },
          { type: "message", role: "user", content: [{ type: "input_text", text: "继续" }] },
        ],
        tools: [
          { type: "function", name: "exec", description: "执行", parameters: { type: "object" } },
          { type: "custom", name: "apply_patch", description: "补丁" },
          { type: "web_search" },
        ],
        max_output_tokens: 2048,
      },
      { imageInput: true, reasoningEffort: "low", reasoningDialect: "deepseek" },
    )

    expect(customTools).toEqual(new Set(["apply_patch"]))
    expect(droppedTools).toEqual(["web_search"])
    expect(chat.system).toEqual([
      { type: "text", text: "基础系统指令" },
      { type: "text", text: "补充规则", cache_control: { type: "ephemeral" } },
    ])
    expect(chat.max_tokens).toBe(2048)
    expect(chat.thinking).toEqual({ type: "enabled" })
    expect(chat.output_config).toEqual({ effort: "low" })
    expect(chat.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user"])
    expect(chat.messages[0].content).toEqual([
      { type: "text", text: "第1句" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ])
    expect(chat.messages[1].content).toEqual([
      { type: "thinking", thinking: "先查缓存", signature: "sig_from_cache" },
      { type: "tool_use", id: "c1", name: "exec", input: { cmd: "pwd" } },
      { type: "tool_use", id: "p1", name: "apply_patch", input: { input: "*** Begin Patch\n*** End Patch" } },
    ])
    expect(chat.messages[2].content.map((b: any) => b.type)).toEqual(["tool_result", "tool_result", "text"])
  })

  test("图片禁用意图显式拒绝、关闭推理时不回传 thinking、无签名 thinking 不伪造", () => {
    expect(() =>
      toAnthropicRequest(
        { input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "https://example.com/a.png" }] }] },
        { imageInput: false },
      ),
    ).toThrow(AdapterRequestError)

    const offReq = toAnthropicRequest(
      {
        input: [
          { type: "reasoning", encrypted_content: "sig_1", content: [{ type: "reasoning_text", text: "想" }] },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "答" }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "问" }] },
        ],
      },
      { reasoningEffort: "off", reasoningDialect: "deepseek" },
    ).chat
    expect(offReq.thinking).toEqual({ type: "disabled" })
    expect(offReq.messages[0].content).toEqual([{ type: "text", text: "答" }])

    const noSig = toAnthropicRequest(
      {
        input: [
          { type: "reasoning", content: [{ type: "reasoning_text", text: "没有签名的思考" }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "问" }] },
        ],
      },
      { reasoningEffort: null },
    ).chat
    expect(noSig.messages).toHaveLength(1)
    expect(noSig.thinking).toBeUndefined()
  })

  test("imageInput=false 时过滤 view_image 并记入 droppedTools；默认与 imageInput=true 保留", () => {
    const body = {
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "跑回归" }] }],
      tools: [
        { type: "function", name: "exec", description: "执行", parameters: { type: "object" } },
        { type: "function", name: "view_image", description: "看图", parameters: { type: "object" } },
      ],
    }
    const textOnly = toAnthropicRequest(body, { imageInput: false })
    expect(textOnly.chat.tools.map((t: any) => t.name)).toEqual(["exec"])
    expect(textOnly.droppedTools).toEqual(["view_image"])

    const onlyView = toAnthropicRequest(
      { ...body, tools: [{ type: "function", name: "view_image", parameters: { type: "object" } }] },
      { imageInput: false },
    )
    expect(onlyView.chat.tools).toBeUndefined()
    expect(onlyView.chat.tool_choice).toBeUndefined()
    expect(onlyView.droppedTools).toEqual(["view_image"])

    const defaultKeep = toAnthropicRequest(body)
    expect(defaultKeep.chat.tools.map((t: any) => t.name)).toEqual(["exec", "view_image"])
    expect(defaultKeep.droppedTools).toEqual([])

    const explicitKeep = toAnthropicRequest(body, { imageInput: true })
    expect(explicitKeep.chat.tools.map((t: any) => t.name)).toEqual(["exec", "view_image"])
    expect(explicitKeep.droppedTools).toEqual([])
  })
})

describe("Anthropic 流式 SSE 转换", () => {
  test("思考 + 签名 + 文本 + 并行工具 + custom 工具与缓存用量统计", async () => {
    const s = anthropicSse(
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 20, cache_read_input_tokens: 60, cache_creation_input_tokens: 10, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "思考步骤" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_abc" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "结果如下" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
      { event: "content_block_start", data: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tu_1", name: "exec", input: {} } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"cmd":"ls"}' } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 2 } },
      { event: "content_block_start", data: { type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "tu_2", name: "apply_patch", input: {} } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: '{"input":"*** Begin Patch"}' } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 3 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 15 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    )
    const res = await runAnthropicSse(s, ["apply_patch"])
    expect(res.final.type).toBe("response.completed")
    expect(res.events.some((e) => e.type === "response.custom_tool_call_input.delta")).toBe(false)
    expect(res.events.filter((e) => e.type === "response.custom_tool_call_input.done").map((e) => e.input)).toEqual(["*** Begin Patch"])
    expect(res.final.response.output).toMatchObject([
      { type: "reasoning", content: [{ type: "reasoning_text", text: "思考步骤" }], encrypted_content: "sig_abc" },
      { type: "message", content: [{ type: "output_text", text: "结果如下" }] },
      { type: "function_call", call_id: "tu_1", name: "exec", arguments: '{"cmd":"ls"}', status: "completed" },
      { type: "custom_tool_call", call_id: "tu_2", name: "apply_patch", input: "*** Begin Patch", status: "completed" },
    ])
    expect(res.final.response.usage).toEqual({
      input_tokens: 90,
      output_tokens: 15,
      total_tokens: 105,
      input_tokens_details: { cached_tokens: 60 },
    })
    expect(parseReportedUsage(res.terminals[0]!.rawUsage)).toEqual({
      input: 90,
      output: 15,
      total: 105,
      cachedInput: 60,
      reasoningOutput: null,
    })
  })

  test("max_tokens 截断不派发 tool.done；缺 message_stop、空流或提前 abandon 保持 unknown 记账语义", async () => {
    const maxTok = anthropicSse(
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "exec", input: {} } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"cmd":"ls"}' } } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: {} } },
      { event: "message_stop", data: { type: "message_stop" } },
    )
    const r1 = await runAnthropicSse(maxTok)
    expect(r1.final.type).toBe("response.incomplete")
    expect(r1.events.filter((e) => e.type === "response.function_call_arguments.done")).toEqual([])
    expect(parseReportedUsage(r1.terminals[0]!.rawUsage)).toBeUndefined()

    const interrupted = anthropicSse(
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "半截" } } },
    )
    const r2 = await runAnthropicSse(interrupted)
    expect(r2.final.type).toBe("response.failed")
    expect(r2.terminals).toEqual([{ outcome: "unknown", reason: "upstream_stream_failed" }])

    const emptyRes = await runAnthropicSse("")
    expect(emptyRes.final.type).toBe("response.failed")
    expect(emptyRes.final.response.error.message).toContain("上游没有返回任何数据")

    const abandoned: UpstreamTerminal[] = []
    const gen = toAnthropicResponsesEvents(parseSse(toStream(interrupted)), "claude-like", new Set(), (t) => {
      abandoned.push(t)
    })
    await gen.next()
    await gen.return(undefined as any)
    expect(abandoned).toEqual([{ outcome: "unknown", reason: "stream_abandoned" }])
  })
})

describe("Adapter HTTP 服务路由（Anthropic 协议、textOnly、脱敏、accounting）", () => {
  test("发送至 anthropic/v1/messages、使用 x-api-key + anthropic-version、支持 accounting 与 textOnly", async () => {
    const calls: Array<{ url: string; headers: Headers; body: any }> = []
    const sse = anthropicSse(
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 8, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    )
    const adapter = startAdapter({
      resolve: () => ({
        protocol: "anthropic-messages",
        baseURL: "https://api.deepseek.com/anthropic",
        apiKey: "sk-ant-secret",
        model: "deepseek-flash",
        reasoningEffort: "low",
        reasoningDialect: "deepseek",
      }),
      accounting: { maxOutputTokens: 32, reserve() {}, settle() {} },
      textOnly: { expectedUserText: "only this" },
      fetchImpl: (async (url: string, init: RequestInit) => {
        calls.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) })
        return new Response(sse, { headers: { "content-type": "text/event-stream" } })
      }) as typeof fetch,
    })
    services.push(adapter)

    const ok = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
      method: "POST",
      body: JSON.stringify({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "only this" }] }], tools: [{ type: "function", name: "forbidden" }] }),
    })
    expect(ok.status).toBe(200)
    expect(await ok.text()).toContain("response.completed")
    expect(calls[0]!.url).toBe("https://api.deepseek.com/anthropic/v1/messages")
    expect(calls[0]!.headers.get("x-api-key")).toBe("sk-ant-secret")
    expect(calls[0]!.headers.get("anthropic-version")).toBe("2023-06-01")
    expect(calls[0]!.headers.get("authorization")).toBeNull()
    expect(calls[0]!.body.tools).toBeUndefined()
    expect(calls[0]!.body.max_tokens).toBe(32)
    expect(calls[0]!.body.thinking).toEqual({ type: "enabled" })
    expect(calls[0]!.body.output_config).toEqual({ effort: "low" })

    const rejected = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
      method: "POST",
      body: JSON.stringify({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "tampered" }] }] }),
    })
    expect(rejected.status).toBe(409)
  })
})

describe("Anthropic 回归校验：UUID 签名隔离、tool 后文本、结束标记尾块与对象图片", () => {
  test("连续两轮思考生成唯一 rs_ UUID，signatureById 不跨轮串台", async () => {
    const turn = (thinking: string, signature: string) =>
      anthropicSse(
        { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
        { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } } },
        { event: "message_stop", data: { type: "message_stop" } },
      )
    const r1 = await runAnthropicSse(turn("共同推理步骤", "sig_turn_1"))
    const r2 = await runAnthropicSse(turn("共同推理步骤", "sig_turn_2"))
    const id1 = r1.final.response.output[0].id
    const id2 = r2.final.response.output[0].id
    expect(id1).not.toBe(id2)

    const back1 = toAnthropicRequest({
      input: [
        { type: "reasoning", id: id1, content: [{ type: "reasoning_text", text: "共同推理步骤" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "答" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "继续" }] },
      ],
    }).chat
    const back2 = toAnthropicRequest({
      input: [
        { type: "reasoning", id: id2, content: [{ type: "reasoning_text", text: "共同推理步骤" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "答" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "继续" }] },
      ],
    }).chat
    expect(back1.messages[0].content[0].signature).toBe("sig_turn_1")
    expect(back2.messages[0].content[0].signature).toBe("sig_turn_2")
  })

  test("text → tool_use → text 顺序产出两条独立已完成 message 而不丢失后半段文本", async () => {
    const sse = anthropicSse(
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "先调工具：" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_mid", name: "exec", input: {} } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"cmd":"pwd"}' } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
      { event: "content_block_start", data: { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "调用后补充。" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 2 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    )
    const res = await runAnthropicSse(sse)
    expect(res.final.type).toBe("response.completed")
    expect(res.final.response.output).toMatchObject([
      { type: "message", status: "completed", content: [{ type: "output_text", text: "先调工具：" }] },
      { type: "function_call", call_id: "tu_mid", name: "exec", arguments: '{"cmd":"pwd"}', status: "completed" },
      { type: "message", status: "completed", content: [{ type: "output_text", text: "调用后补充。" }] },
    ])
  })

  test("message_stop 之后再出现增量块判定失败；input_image 支持对象 url", async () => {
    const afterStop = anthropicSse(
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } } },
      { event: "message_stop", data: { type: "message_stop" } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    )
    const r = await runAnthropicSse(afterStop)
    expect(r.final.type).toBe("response.failed")
    expect(r.terminals).toEqual([{ outcome: "unknown", reason: "upstream_stream_failed" }])

    const imgReq = toAnthropicRequest({
      input: [
        { type: "message", role: "user", content: [{ type: "input_image", image_url: { url: "data:image/jpeg;base64,AQI=" } }] },
      ],
    }).chat
    expect(imgReq.messages[0].content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AQI=" }, cache_control: { type: "ephemeral" } },
    ])
  })

  test("dashscope 与 thinking-toggle 方言在 OpenAI/Anthropic 协议按官方开关字段映射", () => {
    const body = { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }
    const qwenOn = toChatRequest(body, { reasoningEffort: "high", reasoningDialect: "dashscope" }).chat
    expect(qwenOn.enable_thinking).toBe(true)
    expect(qwenOn.reasoning_effort).toBeUndefined()
    expect(qwenOn.thinking).toBeUndefined()

    const qwenOff = toChatRequest(body, { reasoningEffort: "off", reasoningDialect: "dashscope" }).chat
    expect(qwenOff.enable_thinking).toBe(false)

    const zhipuOn = toChatRequest(body, { reasoningEffort: "low", reasoningDialect: "thinking-toggle" }).chat
    expect(zhipuOn.thinking).toEqual({ type: "enabled" })
    expect(zhipuOn.reasoning_effort).toBeUndefined()

    const zhipuOff = toChatRequest(body, { reasoningEffort: "off", reasoningDialect: "thinking-toggle" }).chat
    expect(zhipuOff.thinking).toEqual({ type: "disabled" })

    const anthQwen = toAnthropicRequest(body, { reasoningEffort: "high", reasoningDialect: "dashscope" }).chat
    expect(anthQwen.thinking).toEqual({ type: "enabled" })
    expect(anthQwen.output_config).toBeUndefined()

    const anthZhipuOff = toAnthropicRequest(body, { reasoningEffort: "off", reasoningDialect: "thinking-toggle" }).chat
    expect(anthZhipuOff.thinking).toEqual({ type: "disabled" })
    expect(anthZhipuOff.output_config).toBeUndefined()

    // MiniMax / openai-effort 走 Anthropic Messages 协议时使用 thinking.adaptive + output_config.effort，
    // 且 MiniMax-M4 / MiniMax-M3.1-Flash 在 effort="off" 时退回 low 避免上游 400 (2013)
    const anthMinimaxLow = toAnthropicRequest(body, { model: "DeepSeek-Flash", reasoningEffort: "low", reasoningDialect: "openai-effort" }).chat
    expect(anthMinimaxLow.thinking).toEqual({ type: "adaptive" })
    expect(anthMinimaxLow.output_config).toEqual({ effort: "low" })

    const anthDeepSeekFlashOff = toAnthropicRequest(body, { model: "DeepSeek-Flash", reasoningEffort: "off", reasoningDialect: "openai-effort" }).chat
    expect(anthDeepSeekFlashOff.thinking).toEqual({ type: "disabled" })
    expect(anthDeepSeekFlashOff.output_config).toBeUndefined()

    const anthM31Off = toAnthropicRequest(body, { model: "MiniMax-M3.1-Flash", reasoningEffort: "off", reasoningDialect: "openai-effort" }).chat
    expect(anthM31Off.thinking).toEqual({ type: "adaptive" })
    expect(anthM31Off.output_config).toEqual({ effort: "low" })

    const anthM4Off = toAnthropicRequest(body, { model: "MiniMax-M4", reasoningEffort: "off", reasoningDialect: "openai-effort" }).chat
    expect(anthM4Off.thinking).toEqual({ type: "adaptive" })
    expect(anthM4Off.output_config).toEqual({ effort: "low" })

    const openaiM31Off = toChatRequest(body, { model: "MiniMax-M3.1-Flash", reasoningEffort: "off", reasoningDialect: "openai-effort" }).chat
    expect(openaiM31Off.reasoning_effort).toBe("low")

    const openaiDeepSeekOff = toChatRequest(body, { model: "DeepSeek-Flash", reasoningEffort: "off", reasoningDialect: "openai-effort" }).chat
    expect(openaiDeepSeekOff.reasoning_effort).toBe("none")

    // 非 openai-effort 方言在 MiniMax-M4 + off 时不同时输出 thinking.disabled 与 reasoning_content
    const activeToolBody = {
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "q" }] },
        { type: "reasoning", content: [{ type: "reasoning_text", text: "t" }] },
        { type: "function_call", call_id: "c1", name: "ls", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "ok" },
      ],
    }
    const toggleM4Off = toChatRequest(activeToolBody, { model: "MiniMax-M4", reasoningEffort: "off", reasoningDialect: "thinking-toggle" }).chat
    expect(toggleM4Off.thinking).toEqual({ type: "disabled" })
    expect((toggleM4Off.messages.find((m: any) => m.role === "assistant") as any).reasoning_content).toBeUndefined()

    // brokenToolLoop（missingCurrentTurnThinking=true）下 MiniMax-M4 + off 保持省略 thinking/output_config 防 400
    const anthBrokenM4Off = toAnthropicRequest(activeToolBody, { model: "MiniMax-M4", reasoningEffort: "off", reasoningDialect: "openai-effort", signatureScope: "s" }).chat
    expect(anthBrokenM4Off.thinking).toBeUndefined()
    expect(anthBrokenM4Off.output_config).toBeUndefined()
  })

  test("跨厂商/跨模型兼容：OpenAI 纯文本省略 reasoning_content、工具调用保留且追加轮次前缀稳定，Anthropic 签名按域隔离", async () => {
    const multiTurnOpenAI = {
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "第一问" }] },
        { type: "reasoning", content: [{ type: "reasoning_text", text: "上一轮思考" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "上一轮答复" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "第二问" }] },
        { type: "reasoning", content: [{ type: "reasoning_text", text: "本轮工具前思考" }] },
        { type: "function_call", call_id: "c_now", name: "ls", arguments: "{}" },
        { type: "function_call_output", call_id: "c_now", output: "ok" },
      ],
    }
    const { chat } = toChatRequest(multiTurnOpenAI, { reasoningEffort: "high", reasoningDialect: "deepseek" })
    const assistants = chat.messages.filter((m) => m.role === "assistant") as any[]
    expect(assistants).toHaveLength(2)
    expect(assistants[0].content).toBe("上一轮答复")
    expect(assistants[0].reasoning_content).toBeUndefined()
    expect(assistants[1].reasoning_content).toBe("本轮工具前思考")
    expect(assistants[1].tool_calls).toHaveLength(1)

    const toolTurnBase = {
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "第一问" }] },
        { type: "reasoning", content: [{ type: "reasoning_text", text: "工具前思考" }] },
        { type: "function_call", call_id: "c_1", name: "ls", arguments: "{}" },
        { type: "function_call_output", call_id: "c_1", output: "ok" },
      ],
    }
    const toolTurnSameTurnNext = {
      input: [
        ...toolTurnBase.input,
        { type: "reasoning", content: [{ type: "reasoning_text", text: "第二步思考" }] },
        { type: "function_call", call_id: "c_2", name: "ls", arguments: "{}" },
        { type: "function_call_output", call_id: "c_2", output: "ok2" },
      ],
    }
    const toolTurnWithFollowup = {
      input: [
        ...toolTurnBase.input,
        { type: "message", role: "user", content: [{ type: "input_text", text: "第二问" }] },
      ],
    }
    const baseMsgs = toChatRequest(toolTurnBase, { reasoningEffort: "high", reasoningDialect: "deepseek" }).chat.messages
    const sameTurnMsgs = toChatRequest(toolTurnSameTurnNext, { reasoningEffort: "high", reasoningDialect: "deepseek" }).chat.messages
    expect(JSON.stringify(sameTurnMsgs.slice(0, baseMsgs.length))).toBe(JSON.stringify(baseMsgs))
    const followupMsgs = toChatRequest(toolTurnWithFollowup, { reasoningEffort: "high", reasoningDialect: "deepseek" }).chat.messages
    expect((followupMsgs.find((m) => m.role === "assistant") as any).reasoning_content).toBeUndefined()
    const offMsgs = toChatRequest(toolTurnBase, { reasoningEffort: "off", reasoningDialect: "deepseek" }).chat.messages
    expect((offMsgs.find((m) => m.role === "assistant") as any).reasoning_content).toBeUndefined()

    // Anthropic 签名按 (baseURL, model) signatureScope 封装与隔离
    const scopedStream = anthropicSse(
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "特定端点思考" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "raw_sig_xyz" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "完成" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    )
    const evs: any[] = []
    for await (const e of toAnthropicResponsesEvents(parseSse(toStream(scopedStream)), "m-a", new Set(), undefined, (s) => s, false, "scope-provider-a")) {
      evs.push(e)
    }
    const reasonItem = evs.find((e) => e.type === "response.output_item.done" && e.item?.type === "reasoning").item
    expect(reasonItem.encrypted_content).toBe(encodeScopedSignature("raw_sig_xyz", "scope-provider-a"))

    const baseHistory = [
      { type: "reasoning", id: reasonItem.id, encrypted_content: reasonItem.encrypted_content, content: [{ type: "reasoning_text", text: "特定端点思考" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "完成" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "追问" }] },
    ]
    const sameTarget = toAnthropicRequest({ input: baseHistory }, { signatureScope: "scope-provider-a" }).chat
    expect(sameTarget.messages[0].content).toEqual([
      { type: "thinking", thinking: "特定端点思考", signature: "raw_sig_xyz" },
      { type: "text", text: "完成" },
    ])

    // 换上游或换模型时，异域 signature 及其 thinking 块被安全剥离，不再触发上游 400
    const switchedTarget = toAnthropicRequest({ input: baseHistory }, { signatureScope: "scope-provider-b" }).chat
    expect(switchedTarget.messages[0].content).toEqual([{ type: "text", text: "完成" }])

    // 即使只靠内存缓存查签名（未传 encrypted_content），不同 scope 也绝不串用
    const cacheOnly = toAnthropicRequest({
      input: [
        { type: "reasoning", id: reasonItem.id, content: [{ type: "reasoning_text", text: "特定端点思考" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "完成" }] },
      ],
    }, { signatureScope: "scope-provider-b" }).chat
    expect(cacheOnly.messages[0].content).toEqual([{ type: "text", text: "完成" }])

    // 开启 signatureScope 时，无前缀旧签名与无 scope 缓存项同样被拒绝
    rememberThinkingSignature("rs_legacy", "旧会话思考", "legacy_sig_only")
    const legacyBypass = toAnthropicRequest({
      input: [
        { type: "reasoning", id: "rs_legacy", encrypted_content: "legacy_bare_sig", content: [{ type: "reasoning_text", text: "旧会话思考" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "旧答复" }] },
        { type: "reasoning", id: "rs_legacy", content: [{ type: "reasoning_text", text: "旧会话思考" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "旧缓存答复" }] },
      ],
    }, { signatureScope: "scope-provider-b" }).chat
    expect(legacyBypass.messages[0].content).toEqual([{ type: "text", text: "旧答复" }, { type: "text", text: "旧缓存答复" }])

    // 未闭合工具链缺失有效 thinking 时，省略 chat.thinking 与 output_config 防止 Anthropic 400
    const brokenToolLoop = {
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "跑一下" }] },
        { type: "reasoning", id: reasonItem.id, encrypted_content: reasonItem.encrypted_content, content: [{ type: "reasoning_text", text: "特定端点思考" }] },
        { type: "function_call", call_id: "c_open", name: "ls", arguments: "{}" },
        { type: "function_call_output", call_id: "c_open", output: "ok" },
      ],
    }
    const degradedAnthropic = toAnthropicRequest(brokenToolLoop, { reasoningEffort: "high", reasoningDialect: "anthropic-adaptive", signatureScope: "scope-provider-b" }).chat
    expect(degradedAnthropic.thinking).toBeUndefined()
    expect(degradedAnthropic.output_config).toBeUndefined()
    const intactAnthropic = toAnthropicRequest(brokenToolLoop, { reasoningEffort: "high", reasoningDialect: "anthropic-adaptive", signatureScope: "scope-provider-a" }).chat
    expect(intactAnthropic.thinking).toEqual({ type: "adaptive" })
    expect(intactAnthropic.output_config).toEqual({ effort: "high" })
    const disabledAnthropic = toAnthropicRequest(brokenToolLoop, { reasoningEffort: "off", reasoningDialect: "anthropic-adaptive", signatureScope: "scope-provider-b" }).chat
    expect(disabledAnthropic.thinking).toEqual({ type: "disabled" })

    // OpenAI 严格非推理端点（reasoningDialect: "none"）省略 reasoning_content，且非对象 input 抛 400
    const strictOpenAI = toChatRequest(toolTurnBase, { reasoningDialect: "none" }).chat
    expect((strictOpenAI.messages.find((m: any) => m.role === "assistant") as any).reasoning_content).toBeUndefined()
    expect(() => toChatRequest({ input: ["not-an-object"] })).toThrow(AdapterRequestError)
  })

  test("startAdapter 规范化 baseURL 尾斜杠共享同一 signatureScope，并把请求头 threadId/turnId 传给 resolve", async () => {
    const seenContexts: Array<{ threadId: string | null; turnId: string | null } | undefined> = []
    let activeBase = "http://fake.local/anthropic"
    let callIdx = 0
    const adapter = startAdapter({
      resolve: (ctx) => {
        seenContexts.push(ctx)
        return { baseURL: activeBase, apiKey: "k", model: "m-slash", protocol: "anthropic-messages", reasoningEffort: "high", reasoningDialect: "anthropic-adaptive" }
      },
      fetchImpl: (async (_url: any, init: any) => {
        callIdx++
        const parsed = JSON.parse(init.body)
        if (callIdx === 1) {
          return new Response(anthropicSse(
            { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 4, output_tokens: 1 } } } },
            { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
            { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "斜杠同域" } } },
            { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-slash-ok" } } },
            { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
            { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
            { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "第一段" } } },
            { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
            { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } } },
            { event: "message_stop", data: { type: "message_stop" } },
          ), { headers: { "content-type": "text/event-stream" } })
        }
        expect(parsed.messages[0].content[0]).toEqual({ type: "thinking", thinking: "斜杠同域", signature: "sig-slash-ok" })
        return new Response(anthropicSse(
          { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 8, output_tokens: 1 } } } },
          { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "第二段" } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
          { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } } },
          { event: "message_stop", data: { type: "message_stop" } },
        ), { headers: { "content-type": "text/event-stream" } })
      }) as typeof fetch,
    })
    services.push(adapter)

    const tid = "11111111-1111-4111-8111-111111111111", turnId = "22222222-2222-4222-8222-222222222222"
    const headers = { "content-type": "application/json", "thread-id": tid, "x-codex-turn-metadata": JSON.stringify({ turn_id: turnId }) }
    const r1Text = await (await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
      method: "POST", headers, body: JSON.stringify({ model: "m-slash", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "问1" }] }] }),
    })).text()
    const itemLine = r1Text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6))).find((e) => e.type === "response.output_item.done" && e.item?.type === "reasoning")
    activeBase = "http://fake.local/anthropic///"
    await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "m-slash",
        input: [
          { type: "reasoning", id: itemLine.item.id, encrypted_content: itemLine.item.encrypted_content, content: [{ type: "reasoning_text", text: "斜杠同域" }] },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "第一段" }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "问2" }] },
        ],
      }),
    })
    expect(seenContexts).toEqual([{ threadId: tid, turnId }, { threadId: tid, turnId }])
  })

  test("maxOutputTokens 透传、上游 400 上限拒收单次降级重试，以及 Anthropic→OpenAI 切换彻底剥离签名", async () => {
    expect(toChatRequest({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }, { maxTokensField: "max_completion_tokens", maxOutputTokens: 4096 }).chat.max_completion_tokens).toBe(4096)
    expect(toAnthropicRequest({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }, { maxOutputTokens: 2048 }).chat.max_tokens).toBe(2048)

    const chatFromAnth = toChatRequest({
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "问" }] },
        { type: "reasoning", encrypted_content: "ks-sig-v1:abc:ANTHROPIC_SECRET", content: [{ type: "reasoning_text", text: "思考 ks-sig-v1:abc:ANTHROPIC_SECRET" }] },
        { type: "function_call", call_id: "c1", name: "ls", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "ok" },
      ],
    }, { reasoningEffort: "high", reasoningDialect: "openai-effort" }).chat
    expect(JSON.stringify(chatFromAnth)).not.toContain("ANTHROPIC_SECRET")
    expect(JSON.stringify(chatFromAnth)).not.toContain("ks-sig-v1:")

    const sentCaps: number[] = []
    const adapter = startAdapter({
      resolve: () => ({ baseURL: "http://fake.local/v1", apiKey: "k", model: "gpt-4o", maxTokensField: "max_completion_tokens", maxOutputTokens: 32768 }),
      fetchImpl: (async (_url: any, init: any) => {
        const body = JSON.parse(String(init.body))
        sentCaps.push(body.max_completion_tokens)
        if (sentCaps.length === 1) {
          return new Response(JSON.stringify({ error: { message: "max_completion_tokens exceeds maximum of 16384" } }), { status: 400 })
        }
        return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      }) as typeof fetch,
    })
    services.push(adapter)
    const res = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
      method: "POST",
      body: JSON.stringify({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }),
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain("response.completed")
    expect(sentCaps).toEqual([32768, 16384])
  })

  test("拒绝透传非正/非整数 body.max_output_tokens，且正确解析 'maximum allowed of <N>' 回退上限", async () => {
    const userInput = { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }
    for (const bad of [-10, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const openaiChat = toChatRequest({ ...userInput, max_output_tokens: bad }, {}).chat
      expect(openaiChat.max_tokens).toBeUndefined()
      const anthChat = toAnthropicRequest({ ...userInput, max_output_tokens: bad }, {}).chat
      expect(anthChat.max_tokens).toBe(8192)
    }

    const sentCaps: number[] = []
    const adapter = startAdapter({
      resolve: () => ({ baseURL: "http://fake.local/v1", apiKey: "k", model: "gpt-4o", maxOutputTokens: 16384 }),
      fetchImpl: (async (_url: any, init: any) => {
        const body = JSON.parse(String(init.body))
        sentCaps.push(body.max_tokens)
        if (sentCaps.length === 1) {
          return new Response(JSON.stringify({ error: { message: "max_tokens > maximum allowed of 8192" } }), { status: 400 })
        }
        return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      }) as typeof fetch,
    })
    services.push(adapter)
    const res = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
      method: "POST",
      body: JSON.stringify(userInput),
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain("response.completed")
    expect(sentCaps).toEqual([16384, 8192])
  })
})

describe("Issue #1: Anthropic KV Prompt Cache 与会话中 developer 隔离", () => {
  test("仅前置 system/developer 进 chat.system；会话中 developer 转为 <system_update> 且不破坏 system/tools 前缀", () => {
    const tools = [
      { type: "function", name: "exec", description: "执行", parameters: { type: "object" } },
      { type: "function", name: "read", description: "读取", parameters: { type: "object" } },
    ]
    const turn1 = toAnthropicRequest({
      model: "claude-sonnet-4-5",
      instructions: "基础系统指令",
      tools,
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "前置开发者规则" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "第一轮提问" }] },
      ],
    }).chat

    const turn2 = toAnthropicRequest({
      model: "claude-sonnet-4-5",
      instructions: "基础系统指令",
      tools,
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "前置开发者规则" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "第一轮提问" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "第一轮答复" }] },
        { type: "message", role: "developer", content: [{ type: "input_text", text: "动态权限变更" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "第二轮提问" }] },
      ],
    }).chat

    // system 与 tools 逐字节保持一致，确保 KV prefix cache 不失效
    expect(JSON.stringify(turn2.system)).toBe(JSON.stringify(turn1.system))
    expect(JSON.stringify(turn2.tools)).toBe(JSON.stringify(turn1.tools))
    expect(turn2.system).toEqual([
      { type: "text", text: "基础系统指令" },
      { type: "text", text: "前置开发者规则", cache_control: { type: "ephemeral" } },
    ])
    // 会话中 developer 被合并进当前 user 消息作为 <system_update> 文本块
    expect(turn2.messages).toHaveLength(3)
    expect(turn2.messages[2].role).toBe("user")
    expect(turn2.messages[2].content).toEqual([
      { type: "text", text: "<system_update>\n动态权限变更\n</system_update>" },
      { type: "text", text: "第二轮提问", cache_control: { type: "ephemeral" } },
    ])
  })

  test("cache_control 断点落在最后 tool、最后 system 块与最后 user 非 thinking 块，且 disableCacheControl 可关闭", () => {
    const body = {
      model: "claude-sonnet-4-5",
      instructions: "系统",
      tools: [
        { type: "function", name: "t1", description: "1", parameters: { type: "object" } },
        { type: "function", name: "t2", description: "2", parameters: { type: "object" } },
      ],
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "u1" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "a1" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "u2" }] },
      ],
    }
    const withCache = toAnthropicRequest(body).chat
    expect(withCache.tools[0].cache_control).toBeUndefined()
    expect(withCache.tools[1].cache_control).toEqual({ type: "ephemeral" })
    expect(withCache.system[0].cache_control).toEqual({ type: "ephemeral" })
    expect(withCache.messages[0].content[0].cache_control).toBeUndefined()
    expect(withCache.messages[2].content[0].cache_control).toEqual({ type: "ephemeral" })
    // 断点数不超过 Anthropic 4 个上限
    const countBreakpoints = (obj: any): number => {
      if (!obj || typeof obj !== "object") return 0
      if (Array.isArray(obj)) return obj.reduce((n, x) => n + countBreakpoints(x), 0)
      return (obj.cache_control ? 1 : 0) + Object.values(obj).reduce<number>((n, v) => n + countBreakpoints(v), 0)
    }
    expect(countBreakpoints(withCache)).toBeLessThanOrEqual(4)
    expect(countBreakpoints(withCache)).toBe(3)

    const withoutCache = toAnthropicRequest(body, { disableCacheControl: true }).chat
    expect(countBreakpoints(withoutCache)).toBe(0)
  })

  test("server.ts 上游 400 拒绝 cache_control 时自动降级重试一次，并缓存该 baseURL::model 不再发送", async () => {
    const sentBodies: any[] = []
    const okSse = anthropicSse(
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    )
    const adapter = startAdapter({
      resolve: () => ({
        protocol: "anthropic-messages",
        baseURL: "http://compat.local/anthropic",
        apiKey: "k",
        model: "compat-model",
      }),
      fetchImpl: (async (_url: any, init: any) => {
        const body = JSON.parse(String(init.body))
        sentBodies.push(body)
        if (JSON.stringify(body).includes("cache_control")) {
          return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: "extra_forbidden: cache_control" } }), { status: 400 })
        }
        return new Response(okSse, { headers: { "content-type": "text/event-stream" } })
      }) as typeof fetch,
    })
    services.push(adapter)

    const payload = JSON.stringify({
      instructions: "系统",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "你好" }] }],
    })
    // 第一次请求：带 cache_control -> 400 -> 自动重试一次去掉 cache_control -> 200
    const r1 = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, { method: "POST", body: payload })
    expect(r1.status).toBe(200)
    expect(await r1.text()).toContain("response.completed")
    expect(sentBodies).toHaveLength(2)
    expect(JSON.stringify(sentBodies[0])).toContain("cache_control")
    expect(JSON.stringify(sentBodies[1])).not.toContain("cache_control")

    // 第二次请求：直接不带 cache_control，只发 1 次上游请求
    const r2 = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, { method: "POST", body: payload })
    expect(r2.status).toBe(200)
    expect(await r2.text()).toContain("response.completed")
    expect(sentBodies).toHaveLength(3)
    expect(JSON.stringify(sentBodies[2])).not.toContain("cache_control")
  })

  test("普通 invalid_request_error 或非 cache_control 失败的 unknown field 400 不误禁用 cache_control", async () => {
    const sentBodies: any[] = []
    let mode: "context_400" | "other_unknown_400" | "ok" = "context_400"
    const okSse = anthropicSse(
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    )
    const adapter = startAdapter({
      resolve: () => ({
        protocol: "anthropic-messages",
        baseURL: "http://strict.local/anthropic",
        apiKey: "k",
        model: "claude-sonnet-4-5",
      }),
      fetchImpl: (async (_url: any, init: any) => {
        const body = JSON.parse(String(init.body))
        sentBodies.push(body)
        if (mode === "context_400") {
          return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "prompt is too long" } }), { status: 400 })
        }
        if (mode === "other_unknown_400") {
          return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "unknown field: bogus_param" } }), { status: 400 })
        }
        return new Response(okSse, { headers: { "content-type": "text/event-stream" } })
      }) as typeof fetch,
    })
    services.push(adapter)

    const payload = JSON.stringify({
      instructions: "系统",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "你好" }] }],
    })
    // 1) 普通 invalid_request_error（无 cache_control/unknown field/extra_forbidden）：不重试，直接返回 400
    const r1 = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, { method: "POST", body: payload })
    expect(r1.status).toBe(400)
    expect(sentBodies).toHaveLength(1)

    // 2) 非 cache_control 的 unknown field 400：尝试降级重试仍 400，不永久污染 cacheControlUnsupported
    mode = "other_unknown_400"
    const r2 = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, { method: "POST", body: payload })
    expect(r2.status).toBe(400)
    expect(sentBodies).toHaveLength(3)

    // 3) 恢复正常后，仍然保留 cache_control
    mode = "ok"
    const r3 = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, { method: "POST", body: payload })
    expect(r3.status).toBe(200)
    expect(await r3.text()).toContain("response.completed")
    expect(sentBodies).toHaveLength(4)
    expect(JSON.stringify(sentBodies[3])).toContain("cache_control")
  })

  test("tool_result 后追加会话中 developer（<system_update>）不干扰 lastHumanUserIdx 与 missingCurrentTurnThinking", () => {
    const req = toAnthropicRequest(
      {
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "跑一下" }] },
          // 无有效签名的 thinking 被剥离，当前轮 assistant tool_use 缺失 thinking
          { type: "reasoning", encrypted_content: encodeScopedSignature("sig_other", "scope-a"), content: [{ type: "reasoning_text", text: "旧域思考" }] },
          { type: "function_call", call_id: "c_open", name: "ls", arguments: "{}" },
          { type: "function_call_output", call_id: "c_open", output: "ok" },
          { type: "message", role: "developer", content: [{ type: "input_text", text: "动态提醒" }] },
        ],
      },
      { reasoningEffort: "high", reasoningDialect: "anthropic-adaptive", signatureScope: "scope-b" },
    ).chat

    expect(req.messages).toHaveLength(3)
    expect(req.messages[2].content.map((b: any) => b.type)).toEqual(["tool_result", "text"])
    expect(req.messages[2].content[1].text).toBe("<system_update>\n动态提醒\n</system_update>")
    // 仍识别出当前人类轮次的 tool_use 缺少 thinking，省略 chat.thinking 防 Anthropic 400
    expect(req.thinking).toBeUndefined()
    expect(req.output_config).toBeUndefined()
  })
})

describe("Issue #3: 跨轮 reasoning_content 清理", () => {
  test("多轮对话剥离已完成历史轮次的 reasoning_content，仅保留当前活跃轮次工具调用的 reasoning_content", () => {
    const png = "data:image/png;base64,iVBORw0KGgo="
    const { chat } = toChatRequest(
      {
        model: "deepseek-reasoner",
        input: [
          // Turn 1 (已完成历史轮次)
          { type: "message", role: "user", content: [{ type: "input_text", text: "第一轮问题" }] },
          { type: "reasoning", content: [{ type: "reasoning_text", text: "第一轮工具前思考" }] },
          { type: "function_call", call_id: "c1", name: "ls", arguments: "{}" },
          { type: "function_call_output", call_id: "c1", output: "a.csv" },
          { type: "reasoning", content: [{ type: "reasoning_text", text: "第一轮总结思考" }] },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "第一轮回答" }] },
          // Turn 2 (当前活跃轮次，含图片工具结果与二次工具调用)
          { type: "message", role: "user", content: [{ type: "input_text", text: "第二轮问题" }] },
          { type: "reasoning", content: [{ type: "reasoning_text", text: "第二轮第一次思考" }] },
          { type: "function_call", call_id: "c2", name: "view_image", arguments: "{}" },
          { type: "function_call_output", call_id: "c2", output: [{ type: "input_image", image_url: png }] },
          { type: "reasoning", content: [{ type: "reasoning_text", text: "第二轮第二次思考" }] },
          { type: "function_call", call_id: "c3", name: "ls", arguments: "{}" },
          { type: "function_call_output", call_id: "c3", output: "b.csv" },
        ],
      },
      { reasoningEffort: "high", reasoningDialect: "deepseek", imageInput: true },
    )

    const assistants = chat.messages.filter((m) => m.role === "assistant") as any[]
    expect(assistants).toHaveLength(4)
    // Turn 1 tool call & text answer: both stripped
    expect(assistants[0].tool_calls?.[0]?.id).toBe("c1")
    expect(assistants[0].reasoning_content).toBeUndefined()
    expect(assistants[1].content).toBe("第一轮回答")
    expect(assistants[1].reasoning_content).toBeUndefined()
    // Turn 2 active tool calls (both before and after synthetic image user msg): both preserved
    expect(assistants[2].tool_calls?.[0]?.id).toBe("c2")
    expect(assistants[2].reasoning_content).toBe("第二轮第一次思考")
    expect(assistants[3].tool_calls?.[0]?.id).toBe("c3")
    expect(assistants[3].reasoning_content).toBe("第二轮第二次思考")
  })
})
