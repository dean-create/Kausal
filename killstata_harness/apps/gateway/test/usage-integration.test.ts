// 实际Codex通知/提问等待/持久恢复；消费只来自本机fake的完整raw usage。
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import type { ThreadUsageSnapshot } from "../../../packages/contract/src"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const root = path.resolve(import.meta.dir, "../../.."), data = mkdtempSync(path.join(root, ".cache/usage-integration-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "synthetic-usage-integration"
const delta = (value: any, finish: string | null = null, usage?: any) => ({ choices: [{ index: 0, delta: value, finish_reason: finish }], ...(usage ? { usage } : {}) })
const sse = (...rows: any[]) => rows.map((v) => `data: ${typeof v === "string" ? v : JSON.stringify(v)}\n\n`).join("")
const tokens = (input: number, output: number) => ({ prompt_tokens: input, completion_tokens: output, total_tokens: input + output, prompt_cache_hit_tokens: 40 })
const say = (text: string, usage?: any) => sse(delta({ content: text }), delta({}, "stop", usage), "[DONE]")
const tool = (name: string, args: unknown, usage?: any) => sse(delta({ tool_calls: [{ index: 0, id: "usage-call", type: "function", function: { name, arguments: JSON.stringify(args) } }] }), delta({}, "tool_calls", usage), "[DONE]")
let script: string[] = [], calls = 0
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { calls++; return new Response(script.shift() ?? say("结束"), { headers: { "content-type": "text/event-stream" } }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const { readOutcomes } = await import("../src/outcomes")
const { workspacePaths } = await import("../src/workspaces")
let gateway = startGateway({ port: 0 }), ws: string, thread: string
const origin = () => `http://127.0.0.1:${gateway.server.port}`
const request = (method: string, url: string, body?: unknown) => fetch(origin() + url, { method, headers: { origin: origin(), cookie: `ks_session=${gateway.session}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
const events: any[] = [], ctrl = new AbortController()
async function until(check: () => boolean | Promise<boolean>, timeout = 60000) { const start = Date.now(); while (!(await check())) { if (Date.now() - start > timeout) throw new Error("usage integration timeout"); await Bun.sleep(20) } }
const state = async () => (await (await request("GET", `/api/workspaces/${ws}/state`)).json()) as { usage: ThreadUsageSnapshot[]; pending: any[] }
const snapshot = async () => (await state()).usage.find((s) => s.threadId === thread)!
async function turn(text: string) { const r = await request("POST", `/api/workspaces/${ws}/threads/${thread}/turns`, { text }); expect(r.status).toBe(202); return (await r.json()).turnId as string }
beforeAll(async () => {
  ws = (await (await request("POST", "/api/workspaces", { name: "usage fixture" })).json()).id
  const response = await fetch(origin() + `/api/workspaces/${ws}/events`, { headers: { cookie: `ks_session=${gateway.session}` }, signal: ctrl.signal })
  void (async () => { let buffer = ""; try { for await (const chunk of response.body!) { buffer += new TextDecoder().decode(chunk); let i; while ((i = buffer.indexOf("\n\n")) >= 0) { const line = buffer.slice(0, i).split("\n").find((x) => x.startsWith("data: ")); buffer = buffer.slice(i + 2); if (line) events.push(JSON.parse(line.slice(6))) } } } catch {} })()
  thread = (await (await request("POST", `/api/workspaces/${ws}/threads`)).json()).id
})
afterAll(() => { ctrl.abort(); gateway.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true }) })

test("等待真实用户问题不计活动时间，结束快照与磁盘/SSE同源", async () => {
  script = [tool("request_user_input", { questions: [{ id: "q", header: "合成选择", question: "选哪个？", options: [{ label: "甲", description: "a" }, { label: "乙", description: "b" }] }] }, tokens(100, 10)), say("收到", tokens(50, 5))]
  const id = await turn("提一个合成问题")
  await until(async () => (await state()).pending.length > 0)
  const first = await snapshot(); expect(first.timing).toMatchObject({ turnId: id, phase: "waiting" })
  await Bun.sleep(120)
  const second = await snapshot(); expect(second.timing!.activeMs).toBe(first.timing!.activeMs); expect(second.timing!.waitingMs! - first.timing!.waitingMs!).toBeGreaterThanOrEqual(100)
  const question = (await state()).pending[0]
  expect((await request("POST", `/api/workspaces/${ws}/interactions/${question.id}`, { kind: "answers", answers: { q: ["甲"] } })).status).toBe(200)
  await until(() => events.some((e) => e.type === "turn.completed" && e.turnId === id))
  const ended = await snapshot(); expect(ended.timing).toMatchObject({ turnId: id, phase: "ended" }); expect(ended.timing!.waitingMs).toBeGreaterThanOrEqual(100)
  expect(ended.consumption).toMatchObject({ source: "provider_reported", complete: true, turn: { input: 150, output: 15, total: 165, cachedInput: 80 }, cumulative: { input: 150, output: 15, total: 165, cachedInput: 80 } })
  expect(ended.turns?.find((t) => t.turnId === id)).toMatchObject({ turnId: id, phase: "ended", inputTokens: 150, outputTokens: 15, totalTokens: 165, cachedInputTokens: 80, source: "provider_reported" })
  const threadHist = await (await request("GET", `/api/workspaces/${ws}/threads/${thread}`)).json()
  expect(threadHist.turns.find((t: any) => t.id === id)?.telemetry).toMatchObject({ turnId: id, totalTokens: 165 })
  expect(ended.codexContext!.turnId).toBe(id); expect(ended.codexContext!.total.total).toBeGreaterThan(0)
  expect(events.filter((e) => e.type === "thread.usage.snapshot" && e.snapshot.threadId === thread).at(-1).snapshot).toEqual(ended)
  expect(JSON.parse(readFileSync(path.join(data, "workspaces", ws, "usage", `${thread}.json`), "utf8"))).toEqual(ended)
  expect(readOutcomes(workspacePaths(ws), thread).find((e) => e.kind === "turn_completed" && e.turnId === id)).toMatchObject({ tokenSource: "codex_context" })
}, 90000)

test("缺usage的新回合不能把沿用的context当消费，重复读取不翻倍", async () => {
  const previous = await snapshot(); script = [say("没有usage")]
  const id = await turn("不给usage的合成回复")
  await until(() => events.some((e) => e.type === "turn.completed" && e.turnId === id))
  const current = await snapshot(); expect(current.codexContext!.turnId).toBe(id); expect(current.codexContext!.total.total).toBe(previous.codexContext!.total.total)
  expect(current.consumption.turn.total).toBeNull(); expect(current.consumption.cumulative.total).toBeNull()
  expect(await snapshot()).toEqual(current); expect(await snapshot()).toEqual(current)
}, 60000)

test("真实research权限拒读usage控制文件，输出仍可写", async () => {
  const command = `python - <<'PY'\nfrom pathlib import Path\ntry:\n    Path('../usage/${thread}.json').read_text()\n    print('USAGE_ALLOWED')\nexcept PermissionError:\n    print('USAGE_BLOCKED')\nPath('usage-positive.txt').write_text('output-ok')\nPY`
  script = [tool("exec_command", { cmd: command, yield_time_ms: 10000 }), say("权限探针结束")]
  const id = await turn("执行权限探针")
  await until(() => events.some((e) => e.type === "turn.completed" && e.turnId === id))
  const done = events.find((e) => e.type === "item.completed" && e.turnId === id && e.item.type === "commandExecution")
  expect(done.item.exitCode).toBe(0); expect(done.item.aggregatedOutput).toContain("USAGE_BLOCKED"); expect(done.item.aggregatedOutput).not.toContain("USAGE_ALLOWED")
  expect(readFileSync(path.join(data, "workspaces", ws, "outputs/usage-positive.txt"), "utf8")).toBe("output-ok")
}, 60000)

test("Gateway重建后state恢复已结束快照；Health限额不泄露密钥", async () => {
  const previous = await snapshot(), requestCount = calls
  ctrl.abort(); gateway.stop(); gateway = startGateway({ port: 0 })
  expect(await snapshot()).toEqual(previous); expect(calls).toBe(requestCount)
  const health = await (await request("GET", "/api/health")).json()
  expect(health.turnLimits).toMatchObject({ schema: "killstata_turn_limits", version: 1, commands: 120 })
  expect(JSON.stringify(health)).not.toContain("synthetic-usage-integration")
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
