// 评测（第一轮）暴露的三类真实中断的回归测试。每条在修复前都会失败。
import { describe, expect, test } from "bun:test"
import { toChatRequest } from "../src/translate"
import { startAdapter } from "../src/server"

const png = "data:image/png;base64,iVBORw0KGgo="
const user = (t: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text: t }] })
const call = (id: string) => ({ type: "function_call", call_id: id, name: "view_image", arguments: "{}" })
const imgOut = (id: string) => ({ type: "function_call_output", call_id: id, output: [{ type: "input_image", image_url: png }] })
const txtOut = (id: string) => ({ type: "function_call_output", call_id: id, output: "ok" })

/** Chat 协议要求：带 tool_calls 的 assistant 消息之后，必须紧跟对应每个 call id 的 tool 消息。 */
function assertToolMessagesAdjacent(messages: any[]) {
  messages.forEach((m, i) => {
    if (m.role !== "assistant" || !m.tool_calls?.length) return
    const ids = m.tool_calls.map((c: any) => c.id)
    const next = messages.slice(i + 1, i + 1 + ids.length)
    expect(next.every((x) => x.role === "tool")).toBe(true)
    expect(next.map((x) => x.tool_call_id).sort()).toEqual([...ids].sort())
  })
}

describe("并行工具调用的图片结果（缺 tool 消息 400）", () => {
  test("两个并行看图：两条 tool 消息连续，图片 user 消息在整组之后，图片不丢", () => {
    const { chat } = toChatRequest({ model: "m", input: [user("看图"), call("c1"), call("c2"), imgOut("c1"), imgOut("c2")], tools: [] }, { imageInput: true })
    assertToolMessagesAdjacent(chat.messages as any[])
    const images = (chat.messages as any[]).filter((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((c: any) => c.type === "image_url"))
    expect(images.length).toBe(2)
  })
  test("图片结果与文本结果混合并行也保持连续", () => {
    const { chat } = toChatRequest({ model: "m", input: [user("x"), call("c1"), call("c2"), call("c3"), txtOut("c1"), imgOut("c2"), txtOut("c3")], tools: [] }, { imageInput: true })
    assertToolMessagesAdjacent(chat.messages as any[])
  })
  test("单个看图调用的既有行为不变：assistant → tool → user(图片)", () => {
    const { chat } = toChatRequest({ model: "m", input: [user("x"), call("c1"), imgOut("c1")], tools: [] }, { imageInput: true })
    expect((chat.messages as any[]).map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"])
  })
})

describe("只有思考的 assistant 消息（空 assistant 400）", () => {
  test("历史里只有 reasoning、没有正文和工具调用时，不得发出 content 为空且无 tool_calls 的 assistant 消息", () => {
    const { chat } = toChatRequest({ model: "m", input: [user("a"), { type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "想" }] }, user("b")], tools: [] })
    for (const m of chat.messages as any[]) if (m.role === "assistant") expect(Boolean(m.content) || Boolean(m.tool_calls?.length)).toBe(true)
  })
  test("既有行为不变：reasoning 与 function_call 合并，思考内容仍回传", () => {
    const { chat } = toChatRequest({ model: "m", input: [user("a"), { type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "想" }] }, call("c1"), txtOut("c1")], tools: [] })
    const a: any = (chat.messages as any[]).find((m) => m.role === "assistant")
    expect(a.reasoning_content).toBe("想"); expect(a.tool_calls).toHaveLength(1)
  })
})

describe("上游长时间没有首包（流式中断）", () => {
  test("上游 12 秒后才开始输出时，适配层不得提前掐断连接（Bun 默认空闲超时只有 10 秒）", async () => {
    const delayed = (async () => new Response(new ReadableStream({ async start(c) {
      await Bun.sleep(12000)
      c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "好" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`)); c.close() } }), { headers: { "content-type": "text/event-stream" } })) as any
    const a = startAdapter({ upstreamBaseURL: "http://fake/v1", apiKey: () => "k", fetchImpl: delayed })
    try {
      const r = await fetch(`http://127.0.0.1:${a.port}/v1/responses`, { method: "POST", body: JSON.stringify({ model: "m", input: [user("你好")], tools: [] }) })
      const text = await r.text()
      expect(text).toContain("response.completed")
    } finally { a.stop(true) }
  }, 40000)
})

describe("上游畸形 finish_reason（MALFORMED_RESPONSE / MALFORMED_FUNCTION_CALL）", () => {
  test("MALFORMED_RESPONSE 与 MALFORMED_FUNCTION_CALL 必须发出可重试的 response.failed 而非静默 completed", async () => {
    for (const reason of ["MALFORMED_RESPONSE", "MALFORMED_FUNCTION_CALL"]) {
      const malformed = (async () => new Response(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "" }, finish_reason: reason }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      )) as any
      const a = startAdapter({ upstreamBaseURL: "http://fake/v1", apiKey: () => "k", fetchImpl: malformed })
      try {
        const r = await fetch(`http://127.0.0.1:${a.port}/v1/responses`, { method: "POST", body: JSON.stringify({ model: "m", input: [user("你好")], tools: [] }) })
        const text = await r.text()
        expect(text).toContain("response.failed")
        expect(text).toContain("server_error")
        expect(text).not.toContain("response.completed")
      } finally { a.stop(true) }
    }
  })
})

describe("上游安全拒答与内容拦截（content_filter / refusal）", () => {
  test("OpenAI finish_reason=content_filter 与结构化 delta.refusal 必须发出 content_filter response.failed", async () => {
    const cases = [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "半截" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }] })}\n\ndata: [DONE]\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { refusal: "cannot assist" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    ]
    for (const payload of cases) {
      const blocked = (async () => new Response(payload, { headers: { "content-type": "text/event-stream" } })) as any
      const a = startAdapter({ upstreamBaseURL: "http://fake/v1", apiKey: () => "k", fetchImpl: blocked })
      try {
        const r = await fetch(`http://127.0.0.1:${a.port}/v1/responses`, { method: "POST", body: JSON.stringify({ model: "m", input: [user("你好")], tools: [] }) })
        const text = await r.text()
        expect(text).toContain("response.failed")
        expect(text).toContain("content_filter")
        expect(text).not.toContain("response.completed")
      } finally { a.stop(true) }
    }
  })

  test("Anthropic stop_reason=refusal 必须发出 content_filter response.failed", async () => {
    const sse = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 5, output_tokens: 0 } } })}`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 1 } })}`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
    ].join("\n\n") + "\n\n"
    const blocked = (async () => new Response(sse, { headers: { "content-type": "text/event-stream" } })) as any
    const a = startAdapter({ resolve: () => ({ protocol: "anthropic-messages", baseURL: "http://fake/anthropic", apiKey: "k", model: "m" }), fetchImpl: blocked })
    try {
      const r = await fetch(`http://127.0.0.1:${a.port}/v1/responses`, { method: "POST", body: JSON.stringify({ model: "m", input: [user("你好")], tools: [] }) })
      const text = await r.text()
      expect(text).toContain("response.failed")
      expect(text).toContain("content_filter")
      expect(text).not.toContain("response.completed")
    } finally { a.stop(true) }
  })
})
