import { afterEach, describe, expect, test } from "bun:test"
import type { UpstreamTerminal } from "../src/accounting"
import { startAdapter } from "../src/server"
import { parseSse, toResponsesEvents } from "../src/stream"
import { toAnthropicResponsesEvents } from "../src/stream-anthropic"
import { toChatRequest } from "../src/translate"
import { toAnthropicRequest } from "../src/translate-anthropic"
import { parseReportedUsage } from "../src/usage"

const services: Array<{ stop(force?: boolean): unknown }> = []
afterEach(() => {
  for (const s of services.splice(0)) s.stop(true)
})

const TERMINAL_TYPES = new Set(["response.completed", "response.incomplete", "response.failed"])
const EXPECTED_TRUNCATION_MSG = "单步输出超限导致工具调用参数截断，请精简思考或缩短单次脚本后重试"

const toStream = (s: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(s))
      c.close()
    },
  })

const openaiSse = (...chunks: (object | "[DONE]")[]) =>
  chunks.map((c) => `data: ${c === "[DONE]" ? c : JSON.stringify(c)}\n\n`).join("")

const anthropicSse = (...frames: Array<{ event?: string; data: unknown }>) =>
  frames.map((f) => `${f.event ? `event: ${f.event}\n` : ""}data: ${typeof f.data === "string" ? f.data : JSON.stringify(f.data)}\n\n`).join("")

async function runOpenAi(chunks: (object | "[DONE]")[], custom: string[] = ["apply_patch"]) {
  const events: any[] = []
  const terminals: UpstreamTerminal[] = []
  let settled = false
  for await (const ev of toResponsesEvents(
    parseSse(toStream(openaiSse(...chunks))),
    "deepseek-reasoner",
    new Set(custom),
    async (t) => {
      terminals.push(t)
      await Promise.resolve()
      settled = true
    },
  )) {
    if (TERMINAL_TYPES.has(ev.type)) expect(settled).toBe(true)
    events.push(ev)
  }
  return { events, terminals, final: events.at(-1) }
}

async function runAnthropic(frames: Array<{ event?: string; data: unknown }>, custom: string[] = ["apply_patch"]) {
  const events: any[] = []
  const terminals: UpstreamTerminal[] = []
  let settled = false
  for await (const ev of toAnthropicResponsesEvents(
    parseSse(toStream(anthropicSse(...frames))),
    "claude-sonnet-4-5",
    new Set(custom),
    async (t) => {
      terminals.push(t)
      await Promise.resolve()
      settled = true
    },
  )) {
    if (TERMINAL_TYPES.has(ev.type)) expect(settled).toBe(true)
    events.push(ev)
  }
  return { events, terminals, final: events.at(-1) }
}

function assertSingleTerminal(events: any[], expectedType: "response.failed" | "response.incomplete") {
  const terminals = events.filter((e) => TERMINAL_TYPES.has(e.type))
  expect(terminals).toHaveLength(1)
  expect(terminals[0]!.type).toBe(expectedType)
  expect(events.at(-1)?.type).toBe(expectedType)
}

function assertNoToolDispatched(events: any[]) {
  expect(events.filter((e) => e.type === "response.function_call_arguments.done")).toEqual([])
  expect(events.filter((e) => e.type === "response.custom_tool_call_input.done")).toEqual([])
  expect(events.filter((e) => e.type === "response.output_item.done" && ["function_call", "custom_tool_call"].includes(e.item?.type))).toEqual([])
}

describe("Stage 5 #2: OpenAI Chat Completions length 截断工具调用可恢复重试", () => {
  const knownUsage = { prompt_tokens: 4000, completion_tokens: 16384, total_tokens: 20384 }

  test("finish=length + 截断 function_call / custom_tool_call / 空参数 / 无名槽位 → 单终态可恢复 response.failed (server_error)", async () => {
    const cases: Array<{ label: string; calls: object[]; expectToolName: string }> = [
      {
        label: "truncated exec_command script JSON",
        calls: [{ index: 0, id: "call_exec", type: "function", function: { name: "exec_command", arguments: '{"cmd":"cat <<EOF > analysis.py\\nimport pandas as pd' } }],
        expectToolName: "exec_command",
      },
      {
        label: "truncated apply_patch custom tool JSON",
        calls: [{ index: 0, id: "call_patch", type: "function", function: { name: "apply_patch", arguments: '{"input":"*** Begin Patch\\n*** Add File: analysis.py' } }],
        expectToolName: "apply_patch",
      },
      {
        label: "empty arguments cut off right after function name",
        calls: [{ index: 0, id: "call_empty", type: "function", function: { name: "exec_command", arguments: "" } }],
        expectToolName: "exec_command",
      },
      {
        label: "nameless tool call slot cut off early",
        calls: [{ index: 0, id: "call_noname", type: "function", function: { name: "", arguments: '{"cmd":"ls"}' } }],
        expectToolName: "unknown",
      },
      {
        label: "parallel valid + truncated calls must not dispatch either",
        calls: [
          { index: 0, id: "call_ok", type: "function", function: { name: "inspect", arguments: '{"action":"files"}' } },
          { index: 1, id: "call_bad", type: "function", function: { name: "exec_command", arguments: '{"cmd":"python3 -c ' } },
        ],
        expectToolName: "exec_command",
      },
      {
        label: "non-object JSON array arguments on length",
        calls: [{ index: 0, id: "call_arr", type: "function", function: { name: "exec_command", arguments: "[1,2,3]" } }],
        expectToolName: "exec_command",
      },
    ]

    for (const c of cases) {
      const res = await runOpenAi([
        { choices: [{ index: 0, delta: { reasoning_content: "长思考链..." }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: c.calls }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: knownUsage },
        "[DONE]",
      ])
      assertSingleTerminal(res.events, "response.failed")
      assertNoToolDispatched(res.events)
      expect(res.final.response.status).toBe("failed")
      expect(res.final.response.output).toEqual([])
      expect(res.final.response.error.code).toBe("server_error")
      expect(res.final.response.error.message).toContain(EXPECTED_TRUNCATION_MSG)
      expect(res.final.response.error.message).toContain(c.expectToolName)
      expect(res.terminals).toEqual([{ outcome: "incomplete", rawUsage: knownUsage, reason: "truncated_tool_arguments" }])
      expect(parseReportedUsage(res.terminals[0]!.rawUsage)).toMatchObject({ input: 4000, output: 16384, total: 20384 })
    }
  })

  test("finish=length + 纯文本/思考回复（无 tool_call）→ 严格保留 response.incomplete (max_output_tokens)", async () => {
    const res = await runOpenAi([
      { choices: [{ index: 0, delta: { reasoning_content: "推理中" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "这是一段被长度截断的纯文本分析报告..." }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: knownUsage },
      "[DONE]",
    ])
    assertSingleTerminal(res.events, "response.incomplete")
    expect(res.final.response).toMatchObject({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      usage: { input_tokens: 4000, output_tokens: 16384, total_tokens: 20384 },
    })
    expect(res.final.response.output.map((item: any) => item.type)).toEqual(["reasoning", "message"])
    expect(res.terminals).toEqual([{ outcome: "incomplete", rawUsage: knownUsage }])
  })

  test("finish=length + 完整合法 JSON 的 tool_call → 安全保留 response.incomplete 且不派发执行", async () => {
    const res = await runOpenAi([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_valid", type: "function", function: { name: "exec_command", arguments: '{"cmd":"pwd"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: knownUsage },
      "[DONE]",
    ])
    assertSingleTerminal(res.events, "response.incomplete")
    assertNoToolDispatched(res.events)
    expect(res.final.response.incomplete_details).toEqual({ reason: "max_output_tokens" })
    expect(res.final.response.output).toMatchObject([
      { type: "function_call", call_id: "call_valid", name: "exec_command", arguments: '{"cmd":"pwd"}', status: "incomplete" },
    ])
    expect(res.terminals).toEqual([{ outcome: "incomplete", rawUsage: knownUsage }])
  })

  test("端到端 HTTP SSE：OpenAI 流 length + 截断工具参数单终态返回 server_error 且不含 response.incomplete", async () => {
    const payload = openaiSse(
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "exec_command", arguments: '{"cmd":"cat <<EOF' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: knownUsage },
      "[DONE]",
    )
    const adapter = startAdapter({
      upstreamBaseURL: "http://fake.local/v1",
      apiKey: () => "sk-secret-trunc-openai",
      fetchImpl: (async () => new Response(payload, { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch,
    })
    services.push(adapter)

    const res = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-reasoner", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "跑脚本" }] }] }),
    })
    expect(res.status).toBe(200)
    const sseText = await res.text()
    expect(sseText).toContain("event: response.failed")
    expect(sseText).toContain('"code":"server_error"')
    expect(sseText).toContain(EXPECTED_TRUNCATION_MSG)
    expect(sseText).not.toContain("event: response.incomplete")
    expect(sseText).not.toContain("event: response.completed")
    expect(sseText).not.toContain("response.function_call_arguments.done")
  })
})

describe("Stage 5 #2: Anthropic Messages max_tokens 截断工具调用对称可恢复重试", () => {
  test("stop_reason=max_tokens + 截断 tool_use / custom tool_use / 空参数 / 并行含坏块 → 单终态可恢复 response.failed (server_error)", async () => {
    const cases: Array<{ label: string; blocks: Array<{ event: string; data: unknown }>; expectToolName: string }> = [
      {
        label: "truncated function tool_use JSON",
        blocks: [
          { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_exec", name: "exec_command", input: {} } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"cmd":"cat <<EOF > run.py\\nimport statspai' } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
        ],
        expectToolName: "exec_command",
      },
      {
        label: "truncated custom apply_patch tool_use JSON without content_block_stop",
        blocks: [
          { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_patch", name: "apply_patch", input: {} } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"input":"*** Begin Patch' } } },
        ],
        expectToolName: "apply_patch",
      },
      {
        label: "tool_use cut off before any input_json_delta",
        blocks: [
          { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_empty", name: "exec_command", input: {} } } },
        ],
        expectToolName: "exec_command",
      },
      {
        label: "parallel valid + truncated tool_use blocks",
        blocks: [
          { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_ok", name: "inspect", input: {} } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"action":"files"}' } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
          { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_bad", name: "exec_command", input: {} } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"cmd":"python3 ' } } },
        ],
        expectToolName: "exec_command",
      },
    ]

    for (const c of cases) {
      const res = await runAnthropic([
        { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 3000, output_tokens: 1 } } } },
        ...c.blocks,
        { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 16384 } } },
        { event: "message_stop", data: { type: "message_stop" } },
      ])
      assertSingleTerminal(res.events, "response.failed")
      assertNoToolDispatched(res.events)
      expect(res.final.response.status).toBe("failed")
      expect(res.final.response.output).toEqual([])
      expect(res.final.response.error.code).toBe("server_error")
      expect(res.final.response.error.message).toContain(EXPECTED_TRUNCATION_MSG)
      expect(res.final.response.error.message).toContain(c.expectToolName)
      expect(res.terminals).toEqual([
        {
          outcome: "incomplete",
          rawUsage: { prompt_tokens: 3000, completion_tokens: 16384, total_tokens: 19384 },
          reason: "truncated_tool_arguments",
        },
      ])
      expect(parseReportedUsage(res.terminals[0]!.rawUsage)).toMatchObject({ input: 3000, output: 16384, total: 19384 })
    }
  })

  test("stop_reason=max_tokens + 纯文本/思考回复 → 严格保留 response.incomplete (max_output_tokens)", async () => {
    const res = await runAnthropic([
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 500, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "分析中" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "纯文本截断内容" } } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 16384 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ])
    assertSingleTerminal(res.events, "response.incomplete")
    expect(res.final.response).toMatchObject({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      usage: { input_tokens: 500, output_tokens: 16384, total_tokens: 16884 },
    })
    expect(res.final.response.output.map((item: any) => item.type)).toEqual(["reasoning", "message"])
    expect(res.terminals).toEqual([
      { outcome: "incomplete", rawUsage: { prompt_tokens: 500, completion_tokens: 16384, total_tokens: 16884 } },
    ])
  })

  test("stop_reason=max_tokens + 完整合法 JSON 的 tool_use → 安全保留 response.incomplete 且不派发执行", async () => {
    const res = await runAnthropic([
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 120, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_ok", name: "exec_command", input: {} } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"cmd":"ls"}' } } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 50 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ])
    assertSingleTerminal(res.events, "response.incomplete")
    assertNoToolDispatched(res.events)
    expect(res.final.response.incomplete_details).toEqual({ reason: "max_output_tokens" })
    expect(res.final.response.output).toMatchObject([
      { type: "function_call", call_id: "tu_ok", name: "exec_command", arguments: '{"cmd":"ls"}', status: "incomplete" },
    ])
  })

  test("端到端 HTTP SSE：Anthropic 流 max_tokens + 截断 tool_use 单终态返回 server_error 且不含 response.incomplete", async () => {
    const payload = anthropicSse(
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "exec_command", input: {} } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"cmd":"cat <<EOF' } } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 16384 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    )
    const adapter = startAdapter({
      resolve: () => ({ protocol: "anthropic-messages", baseURL: "http://fake.local/anthropic", apiKey: "sk-ant-trunc-secret", model: "claude-sonnet-4-5" }),
      fetchImpl: (async () => new Response(payload, { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch,
    })
    services.push(adapter)

    const res = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "跑脚本" }] }] }),
    })
    expect(res.status).toBe(200)
    const sseText = await res.text()
    expect(sseText).toContain("event: response.failed")
    expect(sseText).toContain('"code":"server_error"')
    expect(sseText).toContain(EXPECTED_TRUNCATION_MSG)
    expect(sseText).not.toContain("event: response.incomplete")
    expect(sseText).not.toContain("event: response.completed")
    expect(sseText).not.toContain("response.function_call_arguments.done")
  })
})

describe("Stage 5 #2: translate.ts / translate-anthropic.ts 大 maxOutputTokens 与长历史参数无多余硬截断", () => {
  test("32768 / 65536 maxOutputTokens 与 >16KB 合法历史 function_call 参数原样透传", () => {
    const bigScript = "x = 1\n".repeat(4000)
    const bigArgs = JSON.stringify({ cmd: bigScript })
    expect(bigArgs.length).toBeGreaterThan(20_000)

    const body = {
      model: "deepseek-reasoner",
      max_output_tokens: 65536,
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "跑完整计量脚本" }] },
        { type: "function_call", call_id: "c_big", name: "exec_command", arguments: bigArgs },
        { type: "function_call_output", call_id: "c_big", output: "ok" },
      ],
    }

    const chatBodyCap = toChatRequest(body).chat
    expect(chatBodyCap.max_tokens).toBe(65536)
    expect((chatBodyCap.messages[1] as any).tool_calls[0].function.arguments).toBe(bigArgs)

    const chatOptsCap = toChatRequest({ ...body, max_output_tokens: undefined }, { maxOutputTokens: 32768, maxTokensField: "max_completion_tokens" }).chat
    expect(chatOptsCap.max_completion_tokens).toBe(32768)

    const anthBodyCap = toAnthropicRequest(body).chat
    expect(anthBodyCap.max_tokens).toBe(65536)
    expect(anthBodyCap.messages[1].content[0].input).toEqual({ cmd: bigScript })

    const anthOptsCap = toAnthropicRequest({ ...body, max_output_tokens: undefined }, { maxOutputTokens: 65536 }).chat
    expect(anthOptsCap.max_tokens).toBe(65536)
  })
})

describe("Stage 5 #2: 对抗边界验证（textOnly、尾块 usage、脱敏、结算抛错单终态）", () => {
  test("textOnly=true 时即使发生 length/max_tokens 截断工具调用仍返回 text_only_tool_call 而非 server_error", async () => {
    const oaEvents: any[] = []
    for await (const ev of toResponsesEvents(
      parseSse(toStream(openaiSse(
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "exec_command", arguments: '{"cmd":"cat' } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
        "[DONE]",
      ))),
      "deepseek-reasoner",
      new Set(),
      undefined,
      (s) => s,
      true,
    )) {
      oaEvents.push(ev)
    }
    assertSingleTerminal(oaEvents, "response.failed")
    expect(oaEvents.at(-1).response.error.code).toBe("text_only_tool_call")

    const anEvents: any[] = []
    for await (const ev of toAnthropicResponsesEvents(
      parseSse(toStream(anthropicSse(
        { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "exec_command", input: {} } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"cmd":"cat' } } },
        { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 5 } } },
        { event: "message_stop", data: { type: "message_stop" } },
      ))),
      "claude-sonnet-4-5",
      new Set(),
      undefined,
      (s) => s,
      true,
    )) {
      anEvents.push(ev)
    }
    assertSingleTerminal(anEvents, "response.failed")
    expect(anEvents.at(-1).response.error.code).toBe("text_only_tool_call")
  })

  test("OpenAI 尾块 usage-only + Anthropic 缺失 usage 均保持准确记账语义，且结算抛错仍保持单终态", async () => {
    const trailingUsage = { prompt_tokens: 2048, completion_tokens: 16384, total_tokens: 18432 }
    const oaTrailing = await runOpenAi([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "exec_command", arguments: '{"cmd":"import' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
      { choices: [], usage: trailingUsage },
      "[DONE]",
    ])
    assertSingleTerminal(oaTrailing.events, "response.failed")
    expect(oaTrailing.terminals).toEqual([{ outcome: "incomplete", rawUsage: trailingUsage, reason: "truncated_tool_arguments" }])

    const anUnknownUsage = await runAnthropic([
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "exec_command", input: {} } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"cmd":"import' } } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: {} } },
      { event: "message_stop", data: { type: "message_stop" } },
    ])
    assertSingleTerminal(anUnknownUsage.events, "response.failed")
    expect(parseReportedUsage(anUnknownUsage.terminals[0]!.rawUsage)).toBeUndefined()
    expect(anUnknownUsage.terminals).toHaveLength(1)

    // 结算回调抛错时仍只产出单个 response.failed 且不二次调用 terminal
    let settleCalls = 0
    const oaErrEvents: any[] = []
    for await (const ev of toResponsesEvents(
      parseSse(toStream(openaiSse(
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "exec_command", arguments: '{"cmd":"cut' } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: trailingUsage },
        "[DONE]",
      ))),
      "deepseek-reasoner",
      new Set(),
      async () => {
        settleCalls++
        throw new Error("settle failed")
      },
    )) {
      oaErrEvents.push(ev)
    }
    assertSingleTerminal(oaErrEvents, "response.failed")
    expect(settleCalls).toBe(1)
    expect(oaErrEvents.at(-1).response.error.message).toContain("实验预算结算失败")

    // safeError 脱敏：即使异常工具名中混入密钥片段，response.failed error.message 也必须脱敏
    const oaRedactEvents: any[] = []
    for await (const ev of toResponsesEvents(
      parseSse(toStream(openaiSse(
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "sk-secret-key-leak", arguments: '{"cmd":"cut' } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: trailingUsage },
        "[DONE]",
      ))),
      "deepseek-reasoner",
      new Set(),
      undefined,
      (s) => s.replaceAll("sk-secret-key-leak", "[已脱敏]"),
    )) {
      oaRedactEvents.push(ev)
    }
    assertSingleTerminal(oaRedactEvents, "response.failed")
    expect(oaRedactEvents.at(-1).response.error.message).toContain("[已脱敏]")
    expect(oaRedactEvents.at(-1).response.error.message).not.toContain("sk-secret-key-leak")

    // Anthropic 对称：结算抛错单终态 + safeError 脱敏
    let anSettleCalls = 0
    const anErrEvents: any[] = []
    for await (const ev of toAnthropicResponsesEvents(
      parseSse(toStream(anthropicSse(
        { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "exec_command", input: {} } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"cmd":"cut' } } },
        { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 5 } } },
        { event: "message_stop", data: { type: "message_stop" } },
      ))),
      "claude-sonnet-4-5",
      new Set(),
      async () => {
        anSettleCalls++
        throw new Error("anthropic settle failed")
      },
    )) {
      anErrEvents.push(ev)
    }
    assertSingleTerminal(anErrEvents, "response.failed")
    expect(anSettleCalls).toBe(1)

    const anRedactEvents: any[] = []
    for await (const ev of toAnthropicResponsesEvents(
      parseSse(toStream(anthropicSse(
        { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "sk-ant-leak-secret", input: {} } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"cmd":"cut' } } },
        { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 5 } } },
        { event: "message_stop", data: { type: "message_stop" } },
      ))),
      "claude-sonnet-4-5",
      new Set(),
      undefined,
      (s) => s.replaceAll("sk-ant-leak-secret", "[已脱敏]"),
    )) {
      anRedactEvents.push(ev)
    }
    assertSingleTerminal(anRedactEvents, "response.failed")
    expect(anRedactEvents.at(-1).response.error.message).toContain("[已脱敏]")
    expect(anRedactEvents.at(-1).response.error.message).not.toContain("sk-ant-leak-secret")
  })
})

