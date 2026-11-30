// 固定Codex运行版的入站身份与原始终态观察；只用本机fake，不把协议测试叫Provider验收。
import { afterAll, beforeAll, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import { startAdapter } from "../src/server"
import type { UpstreamRequestMeta, UpstreamTerminal } from "../src/accounting"
import { CodexRpc } from "../../codex-client/src/rpc"

const envNames = ["KILLSTATA_DATA_DIR", "KILLSTATA_MODEL", "KILLSTATA_AUTO_COMPACT_TOKENS", "UPSTREAM_BASE_URL"] as const
const savedEnv = Object.fromEntries(envNames.map((k) => [k, process.env[k]]))
const root = path.resolve(import.meta.dir, "../../.."), data = mkdtempSync(path.join(root, ".cache/usage-identity-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.KILLSTATA_MODEL = "synthetic-identity-model"
process.env.KILLSTATA_AUTO_COMPACT_TOKENS = "5000"
const token = randomBytes(24).toString("base64url"), started: UpstreamRequestMeta[] = [], finished: { meta: UpstreamRequestMeta; terminal: UpstreamTerminal }[] = []
let input = 10, retry = false, fakeCalls = 0, compactions = 0
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const body = await req.json(); fakeCalls++
  if (retry) { retry = false; return new Response("synthetic busy", { status: 429, headers: { "retry-after": "0" } }) }
  const compact = JSON.stringify(body.messages.at(-1)).includes("CONTEXT CHECKPOINT COMPACTION")
  if (compact) compactions++
  const count = compact ? 10 : input
  const chunk = { choices: [{ index: 0, delta: { content: compact ? "Synthetic protocol summary. No data or tools." : "Synthetic protocol reply." }, finish_reason: "stop" }], usage: { prompt_tokens: count, completion_tokens: 2, total_tokens: count + 2 } }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
} })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const adapter = startAdapter({ requireToken: token, resolve: () => ({ baseURL: process.env.UPSTREAM_BASE_URL!, apiKey: "synthetic-identity-only", model: "synthetic-identity-model" }), observe: {
  started(meta) { started.push(structuredClone(meta)) }, finished(meta, terminal) { finished.push({ meta: structuredClone(meta), terminal: structuredClone(terminal) }) },
} })
const { prepareCodexHome } = await import("../../../apps/gateway/src/codex-home")
const { createWorkspace, workspacePaths } = await import("../../../apps/gateway/src/workspaces")
const wp = workspacePaths(createWorkspace("synthetic identity").id)
prepareCodexHome(wp, `http://127.0.0.1:${adapter.port}/v1`)
let rpc: CodexRpc
const notes: any[] = []
async function connect() {
  rpc = new CodexRpc({ KILLSTATA_ADAPTER_TOKEN: token }, wp.codexHome, wp.outputs)
  rpc.onNotification = (m) => { const p = m.params ?? {}; if (["turn/started", "turn/completed"].includes(m.method)) notes.push({ method: m.method, threadId: p.threadId, turnId: p.turn.id, status: p.turn.status }) }
  rpc.onServerRequest = (m) => rpc.respond(m.id, { decision: "decline" })
  await rpc.init()
}
async function until(check: () => boolean, ms = 30000) { const at = Date.now(); while (!check()) { if (Date.now() - at > ms) throw new Error("identity probe timeout"); await Bun.sleep(20) } }
async function thread() { return (await rpc.request("thread/start", { cwd: wp.outputs, permissions: "research", approvalPolicy: "never", baseInstructions: "Reply briefly. This is a synthetic local protocol check. Do not use tools." })).thread.id as string }
async function turn(threadId: string) {
  const r = await rpc.request("turn/start", { threadId, input: [{ type: "text", text: "Reply briefly for the synthetic protocol check.", text_elements: [] }] })
  await until(() => notes.some((n) => n.method === "turn/completed" && n.threadId === threadId && n.turnId === r.turn.id))
  expect(notes.find((n) => n.method === "turn/completed" && n.threadId === threadId && n.turnId === r.turn.id).status).toBe("completed")
  return r.turn.id as string
}
function assertBindings(from: number) {
  for (const meta of started.slice(from)) {
    expect(meta.threadId).not.toBeNull(); expect(meta.turnId).not.toBeNull()
    expect(notes.some((n) => n.method === "turn/started" && n.threadId === meta.threadId && n.turnId === meta.turnId)).toBe(true)
    expect(finished.filter((e) => e.meta.requestId === meta.requestId)).toHaveLength(1)
  }
}
beforeAll(connect)
afterAll(async () => {
  if (rpc) await rpc.closeAndWait(); adapter.stop(true); upstream.stop(true); rmSync(data, { recursive: true, force: true })
  for (const k of envNames) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k] }
})

test("同一app-server的并发threads按独立真实turn归属", async () => {
  const a = await thread(), b = await thread(), from = started.length
  const [ta, tb] = await Promise.all([turn(a), turn(b)])
  expect(started.slice(from).map((m) => [m.threadId, m.turnId]).sort()).toEqual([[a, ta], [b, tb]].sort())
  assertBindings(from)
}, 60000)

test("429重试共享同turn但有不同requestId，失败终态保持unknown", async () => {
  const tid = await thread(), from = started.length; retry = true
  const id = await turn(tid), observed = finished.filter((e) => started.slice(from).some((m) => m.requestId === e.meta.requestId))
  expect(started.slice(from)).toHaveLength(2); expect(new Set(started.slice(from).map((m) => m.requestId)).size).toBe(2)
  expect(started.slice(from).every((m) => m.threadId === tid && m.turnId === id)).toBe(true)
  expect(observed.map((e) => e.terminal.outcome)).toEqual(["unknown", "completed"])
  expect(observed[0]!.terminal).toMatchObject({ reason: "http_429" }); expect(observed[0]!.terminal.rawUsage).toBeUndefined()
  expect(observed[1]!.terminal.rawUsage).toMatchObject({ prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 })
  assertBindings(from)
}, 60000)

test("自动compact的额外上游请求也携带权威身份并被观察，恢复不重放旧请求", async () => {
  const tid = await thread(); input = 9000; await turn(tid); input = 10
  const from = started.length, beforeCompact = compactions
  await turn(tid); expect(compactions - beforeCompact).toBeGreaterThanOrEqual(1)
  expect(started.length - from).toBeGreaterThanOrEqual(2); expect(started.slice(from).every((m) => m.threadId === tid)).toBe(true)
  assertBindings(from)
  const count = fakeCalls; await rpc.closeAndWait(); await connect()
  await rpc.request("thread/resume", { threadId: tid, cwd: wp.outputs, permissions: "research", approvalPolicy: "never" })
  expect(fakeCalls).toBe(count)
  const resumedFrom = started.length, id = await turn(tid)
  expect(started.slice(resumedFrom).every((m) => m.threadId === tid && m.turnId === id)).toBe(true)
  expect(started.length).toBe(resumedFrom + 1); assertBindings(resumedFrom)
}, 90000)
