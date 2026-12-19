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

async function runOpenAi(chunks: (object | "[DONE]")[], custom: string[] = []) {
  const events: any[] = []
  const terminals: UpstreamTerminal[] = []
  for await (const ev of toResponsesEvents(
    parseSse(toStream(openaiSse(...chunks))),
    "test-model",
    new Set(custom),
    (t) => { terminals.push(t) },
  )) {
    events.push(ev)
  }
  return { events, terminals, final: events.at(-1) }
}

async function runAnthropic(frames: Array<{ event?: string; data: unknown }>, custom: string[] = []) {
  const events: any[] = []
  const terminals: UpstreamTerminal[] = []
  for await (const ev of toAnthropicResponsesEvents(
    parseSse(toStream(anthropicSse(...frames))),
    "claude-test",
    new Set(custom),
    (t) => { terminals.push(t) },
  )) {
    events.push(ev)
  }
  return { events, terminals, final: events.at(-1) }
}

describe("Wave 3 G-13: malformed tool_call JSON defense (stream.ts & translate.ts)", () => {
  test("stream.ts rejects malformed non-custom function_call JSON with retryable response.failed before output_item.done", async () => {
    for (const badArgs of ['{"cmd":"ls', '{"a":1}{"b":2}', "not-json", "[1,2,3]", '"scalar"']) {
      const res = await runOpenAi([
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_bad", type: "function", function: { name: "exec_command", arguments: badArgs } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
        "[DONE]",
      ])
      expect(res.final.type).toBe("response.failed")
      expect(res.final.response.error.code).toBe("server_error")
      expect(res.events.some((e) => e.type === "response.output_item.done" && e.item?.type === "function_call")).toBe(false)
      expect(res.events.some((e) => e.type === "response.completed")).toBe(false)
      expect(res.terminals).toEqual([{ outcome: "incomplete", rawUsage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, reason: "malformed_tool_arguments" }])
    }
  })

  test("translate.ts safely repairs corrupted historical function_call arguments while preserving valid JSON byte-for-byte", () => {
    const { chat } = toChatRequest({
      model: "deepseek-chat",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
        { type: "function_call", call_id: "c_ok", name: "exec", arguments: '{"cmd":"ls","n":1}' },
        { type: "function_call", call_id: "c_trunc", name: "exec", arguments: '{"cmd":"ls' },
        { type: "function_call", call_id: "c_double", name: "exec", arguments: '{"a":1}{"b":2}' },
        { type: "function_call", call_id: "c_array", name: "exec", arguments: "[1,2]" },
        { type: "function_call", call_id: "c_empty", name: "exec", arguments: "   " },
      ],
    })
    const calls = (chat.messages[1] as any).tool_calls
    expect(calls[0].function.arguments).toBe('{"cmd":"ls","n":1}')
    expect(JSON.parse(calls[1].function.arguments)).toEqual({ _malformed_arguments: '{"cmd":"ls' })
    expect(JSON.parse(calls[2].function.arguments)).toEqual({ _malformed_arguments: '{"a":1}{"b":2}' })
    expect(JSON.parse(calls[3].function.arguments)).toEqual({ _raw: [1, 2] })
    expect(calls[4].function.arguments).toBe("{}")
  })
})

describe("Wave 3 G-14: parallel tool_calls (index, id) merging in stream.ts", () => {
  test("merges duplicate index:0 calls with distinct ids and interleaved id-less chunks without concatenating JSON", async () => {
    const res = await runOpenAi([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "tool_a", arguments: '{"x":' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_b", type: "function", function: { name: "tool_b", arguments: '{"y":' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "2}" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } },
      "[DONE]",
    ])
    expect(res.final.type).toBe("response.completed")
    expect(res.final.response.output.map((o: any) => [o.call_id, o.name, o.arguments])).toEqual([
      ["call_a", "tool_a", '{"x":1}'],
      ["call_b", "tool_b", '{"y":2}'],
    ])
  })

  test("handles missing index with distinct ids cleanly", async () => {
    const res = await runOpenAi([
      { choices: [{ index: 0, delta: { tool_calls: [{ id: "id_1", type: "function", function: { name: "fn1", arguments: '{"a":' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ id: "id_2", type: "function", function: { name: "fn2", arguments: '{"b":2}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ id: "id_1", function: { arguments: "1}" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } },
      "[DONE]",
    ])
    expect(res.final.type).toBe("response.completed")
    expect(res.final.response.output.map((o: any) => [o.call_id, o.name, o.arguments])).toEqual([
      ["id_1", "fn1", '{"a":1}'],
      ["id_2", "fn2", '{"b":2}'],
    ])
  })
})

describe("Wave 3 G-15: terminalUsage preservation & Gemini total_tokens", () => {
  test("stream.ts preserves terminalUsage and usage when trailing chunks have missing, null, or empty usage", async () => {
    const validUsage = { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 }
    const cases: Array<(object | "[DONE]")[]> = [
      // Trailing chunk has usage: null
      [
        { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], usage: validUsage },
        { choices: [], usage: null },
        "[DONE]",
      ],
      // Trailing chunk has usage: {}
      [
        { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], usage: validUsage },
        { choices: [], usage: {} },
        "[DONE]",
      ],
      // Repeated finish_reason chunk without usage
      [
        { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], usage: validUsage },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        "[DONE]",
      ],
      // Usage-only chunk followed by empty-usage chunk
      [
        { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
        { choices: [], usage: validUsage },
        { choices: [], usage: {} },
        "[DONE]",
      ],
    ]
    for (const chunks of cases) {
      const res = await runOpenAi(chunks)
      expect(res.final.type).toBe("response.completed")
      expect(res.terminals).toEqual([{ outcome: "completed", rawUsage: validUsage }])
      expect(res.final.response.usage).toMatchObject({ input_tokens: 42, output_tokens: 18, total_tokens: 60 })
    }
  })

  test("usage.ts accepts Gemini total_tokens > input + output for thinking/cache tokens while rejecting unexplained mismatches", () => {
    // Gemini thinking excluded from completion_tokens (reasoning_tokens > completion_tokens!)
    expect(parseReportedUsage({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 170,
      completion_tokens_details: { reasoning_tokens: 50 },
    })).toEqual({ input: 100, output: 20, total: 170, cachedInput: null, reasoningOutput: 50 })

    // Gemini thinking excluded + cached_tokens included in prompt_tokens
    expect(parseReportedUsage({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 170,
      prompt_tokens_details: { cached_tokens: 80 },
      completion_tokens_details: { reasoning_tokens: 50 },
    })).toEqual({ input: 100, output: 20, total: 170, cachedInput: 80, reasoningOutput: 50 })

    // Gemini thoughts_token_count alias
    expect(parseReportedUsage({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 160,
      thoughts_token_count: 40,
    })).toEqual({ input: 100, output: 20, total: 160, cachedInput: null, reasoningOutput: 40 })

    // Exclusive cached_tokens
    expect(parseReportedUsage({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 180,
      prompt_tokens_details: { cached_tokens: 60 },
    })).toEqual({ input: 100, output: 20, total: 180, cachedInput: 60, reasoningOutput: null })

    // Both cached_tokens and reasoning_tokens exclusive
    expect(parseReportedUsage({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 230,
      prompt_tokens_details: { cached_tokens: 60 },
      completion_tokens_details: { reasoning_tokens: 50 },
    })).toEqual({ input: 100, output: 20, total: 230, cachedInput: 60, reasoningOutput: 50 })

    // Still rejects invalid/unexplained totals and smaller totals
    expect(parseReportedUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 110 })).toBeUndefined()
    expect(parseReportedUsage({ prompt_tokens: 10, completion_tokens: 2, total_tokens: 99 })).toBeUndefined()
    expect(parseReportedUsage({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 270,
      prompt_tokens_details: { cached_tokens: 150 },
      completion_tokens_details: { reasoning_tokens: 150 },
    })).toBeUndefined()
  })
})

describe("Wave 3 G-14: Anthropic stream & interleaved thinking hardening", () => {
  test("stream-anthropic.ts accepts null cache_* fields, aligns output by output_index, and prevents double-JSON pollution", async () => {
    const res = await runAnthropic([
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 30, cache_read_input_tokens: null, cache_creation_input_tokens: null, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "第一段" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      // Provider sends BOTH non-empty block.input AND input_json_delta
      { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_1", name: "exec", input: { cmd: "pwd" } } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"cmd":"pwd"}' } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
      // Provider sends ONLY block.input (no deltas)
      { event: "content_block_start", data: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tu_2", name: "inspect", input: { action: "files" } } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 2 } },
      { event: "content_block_start", data: { type: "content_block_start", index: 3, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 3, delta: { type: "text_delta", text: "第二段" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 3 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 12, cache_read_input_tokens: null, cache_creation_input_tokens: null } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ])

    expect(res.final.type).toBe("response.completed")
    // cache_* : null accepted and reported cleanly
    expect(parseReportedUsage(res.terminals[0]!.rawUsage)).toEqual({ input: 30, output: 12, total: 42, cachedInput: null, reasoningOutput: null })
    // output slots strictly match output_index 0, 1, 2, 3 and no double-JSON pollution!
    expect(res.final.response.output).toMatchObject([
      { type: "message", content: [{ type: "output_text", text: "第一段" }] },
      { type: "function_call", call_id: "tu_1", name: "exec", arguments: '{"cmd":"pwd"}' },
      { type: "function_call", call_id: "tu_2", name: "inspect", arguments: '{"action":"files"}' },
      { type: "message", content: [{ type: "output_text", text: "第二段" }] },
    ])
    const doneEvents = res.events.filter((e) => e.type === "response.output_item.done")
    for (const ev of doneEvents) {
      expect(res.final.response.output[ev.output_index]).toEqual(ev.item)
    }
  })

  test("stream-anthropic.ts rejects malformed non-custom tool_use JSON with retryable response.failed", async () => {
    const res = await runAnthropic([
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_bad", name: "exec", input: {} } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"cmd":"ls' } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ])
    expect(res.final.type).toBe("response.failed")
    expect(res.final.response.error.code).toBe("server_error")
    expect(res.events.some((e) => e.type === "response.output_item.done" && e.item?.type === "function_call")).toBe(false)
  })

  test("translate-anthropic.ts strictly preserves interleaved thinking block order", () => {
    const { chat } = toAnthropicRequest(
      {
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "分析" }] },
          { type: "reasoning", encrypted_content: "sig_1", content: [{ type: "reasoning_text", text: "思考1" }] },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "中间说明" }] },
          { type: "reasoning", encrypted_content: "sig_2", content: [{ type: "reasoning_text", text: "思考2" }] },
          { type: "function_call", call_id: "c1", name: "exec", arguments: '{"cmd":"pwd"}' },
          { type: "function_call_output", call_id: "c1", output: "ok" },
        ],
      },
      { reasoningEffort: "high", reasoningDialect: "anthropic-adaptive" },
    )
    expect(chat.messages[1].role).toBe("assistant")
    expect(chat.messages[1].content).toEqual([
      { type: "thinking", thinking: "思考1", signature: "sig_1" },
      { type: "text", text: "中间说明" },
      { type: "thinking", thinking: "思考2", signature: "sig_2" },
      { type: "tool_use", id: "c1", name: "exec", input: { cmd: "pwd" } },
    ])
  })
})

describe("Wave 3 F-09: upstream HTTP 402 fast-fail", () => {
  test("maps upstream 402 to non-retryable 400 insufficient_quota in normal mode while preserving sanitized 402 detail and policy mode 402", async () => {
    const observed: UpstreamTerminal[] = []
    const normalAdapter = startAdapter({
      upstreamBaseURL: "http://fake.local/v1",
      apiKey: () => "sk-SECRET-402-KEY",
      observe: {
        started() {},
        finished(_meta, term) { observed.push(term) },
      },
      fetchImpl: (async () =>
        new Response('{"error":{"message":"Insufficient Balance for sk-SECRET-402-KEY"}}', {
          status: 402,
          headers: { "retry-after": "30" },
        })) as unknown as typeof fetch,
    })
    services.push(normalAdapter)

    const res = await fetch(`http://127.0.0.1:${normalAdapter.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-chat", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }),
    })
    expect(res.status).toBe(400)
    expect(res.headers.get("retry-after")).toBeNull()
    const payload = (await res.json()) as any
    expect(payload.error.code).toBe("insufficient_quota")
    expect(payload.error.message).toContain("402")
    expect(payload.error.message).toContain("Insufficient Balance")
    expect(payload.error.message).not.toContain("sk-SECRET-402-KEY")
    expect(observed).toEqual([{ outcome: "unknown", reason: "http_402" }])

    // Experiment accounting policy mode keeps raw 402 status + Retry-After
    const policyAdapter = startAdapter({
      upstreamBaseURL: "http://fake.local/v1",
      apiKey: () => "sk-POLICY-402",
      accounting: { maxOutputTokens: 32, reserve() {}, settle() {} },
      fetchImpl: (async () =>
        new Response("Payment Required", { status: 402, headers: { "retry-after": "5" } })) as unknown as typeof fetch,
    })
    services.push(policyAdapter)
    const pRes = await fetch(`http://127.0.0.1:${policyAdapter.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-chat", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }),
    })
    expect(pRes.status).toBe(402)
    expect(pRes.headers.get("retry-after")).toBe("5")
  })
})

describe("Opencode #72241: quota errors (429 / 402) preserve collected usage window across requests", () => {
  test("OpenAI & Anthropic normal mode: 429/402 mid-session never clears prior reported usage, keeps distinct requestIds, and does not poison max_tokens cache or subsequent requests", async () => {
    for (const protocol of ["openai-completions", "anthropic-messages"] as const) {
      const seenMaxTokens: number[] = []
      const observed: Array<{ requestId: string; terminal: UpstreamTerminal }> = []
      let step = 0
      const adapter = startAdapter({
        resolve: () => ({
          baseURL: "http://quota-test.local/v1",
          apiKey: "sk-QUOTA-SECRET-1234567890",
          model: protocol === "anthropic-messages" ? "claude-test" : "deepseek-chat",
          protocol,
          maxOutputTokens: 16384,
        }),
        observe: {
          started() {},
          finished(meta, terminal) {
            observed.push({ requestId: meta.requestId, terminal })
          },
        },
        fetchImpl: (async (_url, init) => {
          step++
          const reqBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, any>
          if (typeof reqBody.max_tokens === "number") seenMaxTokens.push(reqBody.max_tokens)
          // Step 1: 正常成功并回报 usage (120 tokens)
          if (step === 1) {
            const body = protocol === "anthropic-messages"
              ? anthropicSse(
                  { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } } },
                  { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
                  { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok1" } } },
                  { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
                  { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } } },
                  { event: "message_stop", data: { type: "message_stop" } },
                )
              : openaiSse(
                  { choices: [{ index: 0, delta: { content: "ok1" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
                  "[DONE]",
                )
            return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
          }
          // Step 2: HTTP 429 限流
          if (step === 2) {
            return new Response('{"error":{"message":"Rate limit reached"}}', { status: 429, headers: { "retry-after": "12" } })
          }
          // Step 3: HTTP 402 余额不足
          if (step === 3) {
            return new Response('{"error":{"message":"Insufficient Balance"}}', { status: 402 })
          }
          // Step 4+5: 先 400 max_tokens 超限触发降额重试，重试命中 429（不应将未验证降额写入缓存）
          if (step === 4) {
            return new Response('{"error":{"message":"max_tokens must be <= 8192"}}', { status: 400 })
          }
          if (step === 5) {
            return new Response('{"error":{"message":"Too Many Requests"}}', { status: 429, headers: { "retry-after": "3" } })
          }
          // Step 6: 恢复正常，回报 80 tokens，且 max_tokens 未被 Step 4->5 的失败重试锁死
          const body = protocol === "anthropic-messages"
            ? anthropicSse(
                { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 60, output_tokens: 1 } } } },
                { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
                { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok2" } } },
                { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
                { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } } },
                { event: "message_stop", data: { type: "message_stop" } },
              )
            : openaiSse(
                { choices: [{ index: 0, delta: { content: "ok2" }, finish_reason: "stop" }], usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 } },
                "[DONE]",
              )
          return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
        }) as unknown as typeof fetch,
      })
      services.push(adapter)

      const sendOne = () =>
        fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }),
        })

      const r1 = await sendOne()
      expect(r1.status).toBe(200)
      expect(await r1.text()).toContain("response.completed")

      const r2 = await sendOne()
      expect(r2.status).toBe(429)
      expect(r2.headers.get("retry-after")).toBe("12")

      const r3 = await sendOne()
      expect(r3.status).toBe(400)
      expect(((await r3.json()) as any).error?.code).toBe("insufficient_quota")

      const r4 = await sendOne()
      expect(r4.status).toBe(429)
      expect(r4.headers.get("retry-after")).toBe("3")

      const r5 = await sendOne()
      expect(r5.status).toBe(200)
      expect(await r5.text()).toContain("response.completed")

      // 5 次适配层调用各自独立 requestId，前序与后续已采集 usage 完整保真，中间 429/402 均不造假 0 用量
      expect(observed).toHaveLength(5)
      expect(new Set(observed.map((x) => x.requestId)).size).toBe(5)
      expect(observed[0]!.terminal.outcome).toBe("completed")
      expect(parseReportedUsage(observed[0]!.terminal.rawUsage)).toMatchObject({ input: 100, output: 20, total: 120 })
      expect(observed[1]!.terminal).toEqual({ outcome: "unknown", reason: "http_429" })
      expect(observed[2]!.terminal).toEqual({ outcome: "unknown", reason: "http_402" })
      expect(observed[3]!.terminal).toEqual({ outcome: "unknown", reason: "http_429" })
      expect(observed[4]!.terminal.outcome).toBe("completed")
      expect(parseReportedUsage(observed[4]!.terminal.rawUsage)).toMatchObject({ input: 60, output: 20, total: 80 })
      // 400->429 降额重试未成功，不污染 fallbackMaxTokensCache：第 5 次请求仍按配置发 16384
      expect(seenMaxTokens).toEqual([16384, 16384, 16384, 16384, 8192, 16384])
    }
  })
})
