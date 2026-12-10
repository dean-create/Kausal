import { afterAll, expect, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { captureEnvSnapshot, restoreEnvSnapshot } from "../../../scripts/test-env-isolation"
import { providers } from "../src/providers"
import { captureProductSnapshot } from "../src/execution-snapshot"
import { captureWorkspaceInstructions, bindThreadInstructions } from "../src/instruction-snapshots"
import { projectObservations, isObservationRow } from "../src/observations"
const __envSnapshot = captureEnvSnapshot()
const data = path.resolve(import.meta.dir, "../../../.cache/worker-observations-tests")
process.env.KILLSTATA_DATA_DIR = data
for (const p of providers) for (const key of p.envKeys) process.env[key] = "SYNTHETIC_ONLY_123456789"
process.env.UPSTREAM_BASE_URL = "https://synthetic.invalid/v1"
afterAll(() => {
  restoreEnvSnapshot(__envSnapshot)
  fs.rmSync(data, { recursive: true, force: true })
})
const { WorkspaceWorker } = await import("../src/worker")
const { CONFIRM_LABEL } = await import("../src/ledger")
const { readDiagnostics } = await import("../src/diagnostics")
const PRIVATE = "PRIVATE_CELL_QUESTION_COMMAND_MODEL_CANARY"
async function fixture(probe = false) {
  const id = randomUUID(), thread = randomUUID(), w: any = new WorkspaceWorker(id, { url: "http://127.0.0.1:1/v1", token: "SYNTHETIC_ADAPTER_TOKEN", ...(probe ? { modelId: "synthetic", expectedCodexVersion: "0.166.0" } : {}) }, { ...(probe ? { purpose: "probe" as const } : {}), researchState: async () => ({ safe: true }), inspect: async () => ({ schema: "killstata_inspect_files", files: [] }) })
  for (const p of Object.values(w.paths) as string[]) fs.mkdirSync(p, { recursive: true, mode: 0o700 })
  if (!probe) {
    const live = path.join(data, "products", id); fs.mkdirSync(path.join(live, "skills"), { recursive: true }); fs.writeFileSync(path.join(live, "base"), "program"); fs.writeFileSync(path.join(live, "compact"), "compact")
    const product = captureProductSnapshot(path.join(w.paths.codexHome, "harness-product"), { baseInstructions: path.join(live, "base"), compactPrompt: path.join(live, "compact"), skills: path.join(live, "skills") })
    const context = captureWorkspaceInstructions(w.paths, { developerBase: PRIVATE, conventionsBefore: "", conventionsAfter: "" })
    bindThreadInstructions(w.paths, thread, { productDigest: product.digest, contextDigest: context.contextDigest, conventionsText: PRIVATE, baseInstructions: "program", developerInstructions: PRIVATE })
  }
  let active = ""; const replies: unknown[] = []
  const rpc: any = { serverVersion: "0.166.0", respond(id: unknown, result: unknown) { replies.push({ id, result }) }, async request(method: string) { if (method === "turn/start") { active = randomUUID(); w.onNotification({ method: "turn/started", params: { threadId: thread, turn: { id: active } } }, rpc); return { turn: { id: active } } }; if (method === "turn/interrupt") return {}; throw Error("Unexpected fake RPC: " + method) } }
  w.rpc = rpc; w.ensure = async () => {}; w.load = async () => {}; w.loaded.add(thread)
  const file = path.join(w.paths.root, "outcomes", thread + ".jsonl"), projection = (turn?: string) => projectObservations(fs.existsSync(file) ? fs.readFileSync(file) : null, thread, turn)
  const note = (method: string, params: any) => w.onNotification({ method, params: { threadId: thread, turnId: active, ...params } }, rpc)
  const start = async () => { await w.startTurn(thread, PRIVATE); return active }
  const finish = (status = "completed") => note("turn/completed", { turn: { id: active, status } })
  const request = async (id: number, method: string, params: any) => w.onServerRequest({ id, method, params: { threadId: thread, turnId: active, ...params } })
  return { w, rpc, thread, file, projection, note, start, finish, request, replies }
}
test("Worker真实提交/提问/选择/工具/命令/上游/取消hook闭字段且保原RPC", async () => {
  const { saveDefaultApprovalPolicy } = await import("../src/approval-policy")
  saveDefaultApprovalPolicy("ask")
  const f = await fixture(); expect(typeof f.w.observeUpstream).toBe("function"); const turn = await f.start()
  await f.request(1, "item/tool/requestUserInput", { questions: [{ id: "q", header: "q", question: PRIVATE, isOther: false, options: [] }] }); let pending = f.w.pendingInteractions()[0]; f.w.reply(pending.id, { kind: "answers", answers: { q: [PRIVATE] } })
  await f.request(2, "item/commandExecution/requestApproval", { itemId: "approve-item", command: PRIVATE }); pending = f.w.pendingInteractions()[0]; f.w.reply(pending.id, { kind: "decision", approve: false })
  await f.request(3, "item/tool/call", { callId: "tool-state", tool: "research_state", arguments: { action: "summary" } })
  await f.request(4, "item/tool/call", { callId: "tool-spec", tool: "research_spec", arguments: { dependent: "y", explanatory: ["x"], controls: [], sample: "all", fixedEffects: [], clusterBy: [], inference: "iid", identification: "synthetic" } }); pending = f.w.pendingInteractions()[0]; f.w.reply(pending.id, { kind: "answers", answers: { spec: [CONFIRM_LABEL] } })
  f.note("item/started", { item: { type: "commandExecution", id: "command-1", command: PRIVATE, status: "inProgress" } }); f.note("item/completed", { item: { type: "commandExecution", id: "command-1", command: PRIVATE, status: "completed", exitCode: 0, durationMs: 5, aggregatedOutput: PRIVATE } })
  const meta = { requestId: randomUUID(), threadId: f.thread, turnId: turn, model: PRIVATE, endpointId: "endpoint:" + "a".repeat(64), inputBytes: 10, maxOutputTokens: 256, startedAt: Date.now() }
  f.w.observeUpstream("observed", meta); f.w.observeUpstream("sent", meta); f.w.observeUpstream("terminal", meta, { outcome: "completed", rawUsage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })
  await f.w.interrupt(f.thread, turn); f.finish("interrupted")
  const p = f.projection(turn); expect(p.coverage).toBe("complete"); expect(p.counts).toMatchObject({ questions: 2, answersReceived: 2, localApprovals: 1, localRefusals: 1, gatewayTools: 2, commands: 1, cancelRequested: 1, cancelAcknowledged: 1, cancelCompleted: 1, upstreamObserved: 1, upstreamAttempts: 1, upstreamKnown: 1 }); expect(p.reportedTokens).toBe(12)
  expect(f.replies).toHaveLength(4); const rows = fs.readFileSync(f.file, "utf8").trim().split("\n").map(line => JSON.parse(line)); expect(rows.some(v => v.kind === "turn_completed")).toBe(true); expect(JSON.stringify(rows.filter(isObservationRow))).not.toContain(PRIVATE)
})
test("一次record false使窗口永久partial，probe不记研究观察", async () => {
  const f = await fixture(); const turn = await f.start(), original = f.w.observations.record.bind(f.w.observations); let failed = false
  f.w.observations.record = (input: any) => { if (!failed && input.event === "command") { failed = true; return false }; return original(input) }
  f.note("item/started", { item: { type: "commandExecution", id: "lost", command: PRIVATE } }); f.note("item/completed", { item: { type: "commandExecution", id: "lost", status: "completed", exitCode: 0, durationMs: 1, aggregatedOutput: PRIVATE } }); f.finish()
  expect(failed).toBe(true); expect(f.projection(turn).coverage).toBe("partial"); expect(fs.readFileSync(f.file, "utf8")).toContain('"event":"coverage"')
  const probe = await fixture(true), pt = await probe.start(); probe.finish(); const rows = fs.readFileSync(probe.file, "utf8").trim().split("\n").map(line => JSON.parse(line)); expect(rows.some(isObservationRow)).toBe(false); expect(probe.projection(pt).counts.commands).toBeNull()
})
test("迟到terminal留原turn，异RPC/空scope不挪新turn；before-fetch不补sent", async () => {
  const f = await fixture(), old = await f.start(), meta = { requestId: randomUUID(), threadId: f.thread, turnId: old, model: PRIVATE, endpointId: "endpoint:" + "b".repeat(64), inputBytes: 10, maxOutputTokens: 256, startedAt: Date.now() }
  f.w.observeUpstream("observed", meta); f.finish(); const next = await f.start()
  f.w.observeUpstream("terminal", meta, { outcome: "unknown", reason: "target_changed_before_fetch" }); f.w.observeUpstream("sent", { ...meta, requestId: randomUUID(), threadId: null })
  f.w.onNotification({ method: "item/started", params: { threadId: f.thread, turnId: next, item: { type: "commandExecution", id: "old-rpc", command: PRIVATE } } }, { serverVersion: "9.9.9" })
  f.finish(); const p = f.projection(old); expect(p.counts.upstreamObserved).toBe(1); expect(p.counts.upstreamAttempts).toBe(0); expect(p.counts.upstreamUnknown).toBe(1); expect(f.projection(next).counts.upstreamKnown ?? 0).toBe(0); expect(f.projection(next).counts.commands).toBeNull()
})

test("原usageCoverageGap使已开启观察窗口partial但不分派未知请求", async () => {
  const f = await fixture(), turn = await f.start(); f.w.usageCoverageGap(f.thread); f.finish()
  const p = f.projection(turn); expect(p.coverage).toBe("partial"); expect(p.counts.upstreamObserved).toBeNull(); expect(fs.readFileSync(f.file, "utf8")).toContain('"event":"coverage"')
})

test("Tier 5: WorkspaceWorker 记录 research_inspect 不触发 recording_failed 且诊断完整", async () => {
  const f = await fixture(), turn = await f.start()
  await f.request(10, "item/tool/call", { callId: "tool-inspect", tool: "research_inspect", arguments: { action: "files" } })
  f.finish()
  const rows = fs.readFileSync(f.file, "utf8").trim().split("\n").map(line => JSON.parse(line))
  expect(rows.some(r => r.kind === "observation" && r.event === "coverage" && r.payload?.code === "recording_failed")).toBe(false)
  const p = f.projection(turn)
  expect(p.coverage).toBe("complete")
  expect(p.invalidRows).toBe(0)
  expect(p.counts.gatewayTools).toBe(1)
  expect(p.counts.gatewayToolFailures).toBe(0)
  const diag = readDiagnostics(f.w.paths, f.thread, turn)
  expect(diag.observed.observations.coverage).toBe("complete")
  expect(diag.observed.observations.invalidRows).toBe(0)
  expect(diag.observed.observations.counts.gatewayTools).toBe(1)
})
