import { expect, test } from "bun:test"
import { toResponsesEvents } from "../src/stream"
import type { UpstreamTerminal } from "../src/accounting"
import { parseReportedUsage } from "../src/usage"

const known = { prompt_tokens: 19, completion_tokens: 7, total_tokens: 26, prompt_cache_hit_tokens: 5, completion_tokens_details: { reasoning_tokens: 2 }, retained: "raw-metadata" }
const delta = (value: object, finish: string | null = null, extra: object = {}) => ({ choices: [{ index: 0, delta: value, finish_reason: finish }], ...extra })
const tool = (index: number, id: string, name: string, arguments_: string) => ({ index, id, type: "function", function: { name, arguments: arguments_ } })
async function run(chunks: object[]) {
  const terminal: UpstreamTerminal[] = [], events: any[] = []; let settled = false
  async function* input() { for (const chunk of chunks) yield JSON.stringify(chunk); yield "[DONE]" }
  for await (const event of toResponsesEvents(input(), "synthetic", new Set(["apply_patch"]), async value => {
    terminal.push(value); await Promise.resolve(); settled = true
  })) {
    if (["response.completed", "response.incomplete", "response.failed"].includes(event.type)) expect(settled).toBe(true)
    events.push(event)
  }
  return { events, terminal, final: events.at(-1) }
}
function noExecutableCompletion(events: any[]) {
  expect(events.filter(event => event.type === "response.function_call_arguments.done" || event.type === "response.custom_tool_call_input.done")).toEqual([])
  expect(events.filter(event => event.type === "response.output_item.done" && ["function_call", "custom_tool_call"].includes(event.item.type))).toEqual([])
  expect(events.filter(event => event.type === "response.completed")).toEqual([])
}

test("length：合法 JSON 的并行 function/custom 也不能完成派发，known usage 原样结算一次", async () => {
  const command = JSON.stringify({ cmd: "printf incomplete-must-not-run" }), patch = JSON.stringify({ input: "*** Begin Patch\n*** End Patch" })
  const result = await run([
    delta({ reasoning_content: "diagnostic reasoning" }), delta({ content: "diagnostic text" }),
    delta({ tool_calls: [tool(0, "command", "exec_command", command.slice(0, 8)), tool(1, "patch", "apply_patch", patch.slice(0, 12))] }),
    delta({ tool_calls: [tool(1, "patch", "", patch.slice(12)), tool(0, "command", "", command.slice(8)), tool(2, "read", "inspect", "{}")] }),
    delta({}, "length"), { choices: [], usage: known },
  ])
  expect(result.terminal).toEqual([{ outcome: "incomplete", rawUsage: known }])
  expect(parseReportedUsage(result.terminal[0]!.rawUsage)).toMatchObject({ input: 19, output: 7, total: 26 })
  noExecutableCompletion(result.events)
  expect(result.final.type).toBe("response.incomplete")
  expect(result.final.response).toMatchObject({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 19, output_tokens: 7, total_tokens: 26 } })
  const calls = result.final.response.output.filter((item: any) => ["function_call", "custom_tool_call"].includes(item.type))
  expect(calls.map((item: any) => [item.type, item.call_id, item.name, item.arguments ?? item.input, item.status])).toEqual([
    ["function_call", "command", "exec_command", command, "incomplete"],
    ["custom_tool_call", "patch", "apply_patch", patch, "incomplete"],
    ["function_call", "read", "inspect", "{}", "incomplete"],
  ])
  expect(result.events.filter(event => event.type === "response.output_item.done").map(event => event.item.type)).toEqual(["reasoning", "message"])
})

test("length：截断/空参数转为单终态可恢复 response.failed，缺失/null/partial 最终 usage 仍保持 unknown 且回调恰一次", async () => {
  const fragment = '{"input":"*** Begin Patch'
  for (const rawUsage of [undefined, null, { prompt_tokens: 19 }]) {
    const result = await run([
      delta({ tool_calls: [tool(0, "empty", "inspect", ""), tool(1, "partial", "apply_patch", fragment)] }, null, { usage: known }),
      delta({}, "length", rawUsage === undefined ? {} : { usage: rawUsage }),
    ])
    expect(result.terminal).toEqual([{ outcome: "incomplete", rawUsage, reason: "truncated_tool_arguments" }])
    expect(parseReportedUsage(result.terminal[0]!.rawUsage)).toBeUndefined()
    noExecutableCompletion(result.events)
    expect(result.events.filter(event => ["response.completed", "response.incomplete", "response.failed"].includes(event.type))).toHaveLength(1)
    expect(result.final.type).toBe("response.failed")
    expect(result.final.response.error.code).toBe("server_error")
    expect(result.final.response.error.message).toContain("单步输出超限导致工具调用参数截断，请精简思考或缩短单次脚本后重试")
    expect(result.final.response.output).toEqual([])
  }
})

test("length：完整合法 JSON 工具调用伴随缺失/null/partial 最终 usage 保持 response.incomplete 与 unknown 记账且回调恰一次", async () => {
  for (const rawUsage of [undefined, null, { prompt_tokens: 19 }]) {
    const result = await run([
      delta({ tool_calls: [tool(0, "valid", "inspect", "{}")] }, null, { usage: known }),
      delta({}, "length", rawUsage === undefined ? {} : { usage: rawUsage }),
    ])
    expect(result.terminal).toEqual([{ outcome: "incomplete", rawUsage }])
    expect(parseReportedUsage(result.terminal[0]!.rawUsage)).toBeUndefined()
    noExecutableCompletion(result.events)
    expect(result.final.type).toBe("response.incomplete")
    expect(result.final.response.incomplete_details).toEqual({ reason: "max_output_tokens" })
    expect(result.final.response.output.map((item: any) => [item.call_id, item.arguments ?? item.input, item.status])).toEqual([
      ["valid", "{}", "incomplete"],
    ])
  }
})

test("正常 stop/tool_calls：custom 解包、畸形 custom 工具校验、空 function 默认值及核账不变", async () => {
  const input = "*** Begin Patch\n*** End Patch", wrapped = JSON.stringify({ input }), malformed = '{"input":"unfinished'
  for (const finish of ["stop", "tool_calls"]) {
    const result = await run([
      delta({ tool_calls: [tool(0, "normal", "apply_patch", wrapped), tool(1, "malformed", "apply_patch", malformed), tool(2, "empty", "inspect", "")] }),
      delta({}, finish, { usage: known }),
    ])
    expect(result.terminal).toEqual([{ outcome: "completed", rawUsage: known }])
    expect(result.final.type).toBe("response.completed")
    expect(result.final.response.output.map((item: any) => [item.call_id, item.arguments ?? item.input, item.status])).toEqual([
      ["normal", input, "completed"], ["malformed", malformed, "completed"], ["empty", "{}", "completed"],
    ])
    expect(result.events.filter(event => event.type === "response.custom_tool_call_input.done").map(event => event.input)).toEqual([input, malformed])
    expect(result.events.filter(event => event.type === "response.function_call_arguments.done").map(event => event.arguments)).toEqual(["{}"])
    expect(result.events.filter(event => event.type === "response.output_item.done").map(event => event.item.call_id)).toEqual(["normal", "malformed", "empty"])
    expect(result.final.response.usage).toMatchObject({ input_tokens: 19, output_tokens: 7, total_tokens: 26 })
  }
})
