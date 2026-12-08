// H4：前缀稳定（利于上游前缀缓存）与缓存用量透传。
import { describe, expect, test } from "bun:test"
import { toChatRequest } from "../src/translate"
import { parseSse, toResponsesEvents } from "../src/stream"

const sse = (...c: (object | "[DONE]")[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const stream = (s: string) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(s)); c.close() } })
const completed = async (usage: object) => {
  const body = sse({ choices: [{ index: 0, delta: { content: "x" }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }, { choices: [], usage }, "[DONE]")
  for await (const e of toResponsesEvents(parseSse(stream(body)), "m", new Set())) if (e.type === "response.completed") return (e as any).response.usage
}

describe("缓存用量透传", () => {
  test("DeepSeek 的 prompt_cache_hit_tokens → input_tokens_details.cached_tokens", async () => {
    expect((await completed({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 })).input_tokens_details.cached_tokens).toBe(80)
  })
  test("OpenAI 兼容的 prompt_tokens_details.cached_tokens 同样透传；没有该字段时为 0", async () => {
    expect((await completed({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, prompt_tokens_details: { cached_tokens: 64 } })).input_tokens_details.cached_tokens).toBe(64)
    expect((await completed({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 })).input_tokens_details.cached_tokens).toBe(0)
  })
})

const tools = [{ type: "function", name: "exec_command", description: "运行命令", parameters: { type: "object", properties: { cmd: { type: "string" } } } }, { type: "custom", name: "apply_patch", description: "补丁" }]
const base = [
  { type: "message", role: "developer", content: [{ type: "input_text", text: "规则" }] },
  { type: "message", role: "user", content: [{ type: "input_text", text: "跑回归" }] },
  { type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "先看数据" }] },
  { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{\"cmd\":\"ls\"}" },
  { type: "function_call_output", call_id: "c1", output: "a.csv" },
]
const more = [
  { type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "继续分析" }] },
  { type: "function_call", call_id: "c2", name: "exec_command", arguments: "{\"cmd\":\"pwd\"}" },
  { type: "function_call_output", call_id: "c2", output: "/work" },
]
const ser = (input: any[]) => { const { chat } = toChatRequest({ model: "m", instructions: "基础指令", input, tools }); return { head: JSON.stringify({ model: chat.model, tools: chat.tools, tool_choice: chat.tool_choice }), messages: JSON.stringify(chat.messages), all: JSON.stringify(chat) } }

describe("前缀稳定", () => {
  test("同一历史多次翻译逐字节一致；追加新输入后，旧部分仍是新请求的逐字节前缀", () => {
    expect(ser(base).all).toBe(ser(structuredClone(base)).all)
    const a = ser(base), b = ser([...base, ...more])
    expect(b.head).toBe(a.head)
    expect(b.messages.startsWith(a.messages.slice(0, -1))).toBe(true) // 去掉数组结尾的 ]，其余必须原样出现
  })
  test("请求里没有时间戳或随机内容", () => {
    const s = ser(base).all
    expect(s).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/); expect(s).not.toMatch(/\b1[67]\d{11}\b/)
  })
})
