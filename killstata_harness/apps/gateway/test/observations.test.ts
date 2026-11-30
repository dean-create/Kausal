import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
const cache = path.resolve(import.meta.dir, "../../../.cache/observation-tests"), moduleFile = path.resolve(import.meta.dir, "../src/observations.ts")
fs.mkdirSync(cache, { recursive: true })
async function api() { expect(fs.existsSync(moduleFile), "observation module is missing").toBe(true); return import("../src/observations") }
function fixture() { const root = path.join(fs.mkdtempSync(path.join(cache, "event-")), randomUUID()); fs.mkdirSync(root); const threadId = randomUUID(), turnId = randomUUID(), w = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), repro: path.join(root, "repro"), deliveries: path.join(root, "deliveries"), codexHome: path.join(root, "codex-home") }; return { w, threadId, turnId, file: path.join(root, "outcomes", threadId + ".jsonl") } }
const binding = { productDigest: "a".repeat(64), contextDigest: "b".repeat(64), baseInstructionsSHA256: "c".repeat(64), developerInstructionsSHA256: "d".repeat(64), conventionsSHA256: "e".repeat(64), modeInstructionsSHA256: "f".repeat(64), instructionSource: "new_thread", serverVersion: "0.166.0" }
const route = { requestedModelSHA256: "1".repeat(64), endpointId: "endpoint:" + "2".repeat(64), inputBytes: 55 }
test("闭字段真实文件记录/只读projection，完整窗口才补零且不公开原身份", async () => {
  const s = await api(), f = fixture(), recorder = new s.ObservationRecorder(f.w), turnSource = { kind: "turn", id: f.turnId }, requestSource = { kind: "upstream", id: randomUUID() }, rpcSource = { kind: "rpc", rpcInstanceId: randomUUID(), requestId: 1, method: "item/tool/call" }
  expect(fs.existsSync(path.dirname(f.file))).toBe(false)
  const add = (event: string, phase: string, payload: unknown, source: unknown = turnSource) => expect(recorder.record({ threadId: f.threadId, turnId: f.turnId, source, event, phase, payload })).toBe(true)
  add("turn", "binding", binding); add("turn", "started", { collector: "complete" }); add("interaction", "requested", { kind: "question" }, rpcSource); add("interaction", "received", { kind: "question" }, rpcSource); add("interaction", "decision", { kind: "spec", choice: "approve" }, rpcSource)
  add("gateway_tool", "requested", { tool: "research_spec" }, rpcSource); add("gateway_tool", "terminal", { tool: "research_spec", success: false, dispatch: "returned" }, rpcSource)
  add("command", "started", {}, { kind: "item", id: "native-command" }); add("command", "terminal", { status: "completed", exitCode: 0, durationMs: 12 }, { kind: "item", id: "native-command" })
  add("upstream", "observed", route, requestSource); add("upstream", "sent", route, requestSource); add("upstream", "terminal", { ...route, outcome: "completed", reportedTokens: 15, elapsedMs: 7, code: "none" }, requestSource)
  add("turn", "terminal", { status: "completed", collector: "complete" })
  const before = fs.readFileSync(f.file), projection = s.projectObservations(before, f.threadId, f.turnId)
  expect(projection.coverage).toBe("complete"); expect(projection.counts).toMatchObject({ questions: 1, answersReceived: 1, localApprovals: 1, localRefusals: 0, gatewayTools: 1, gatewayToolFailures: 1, commands: 1, failedCommands: 0, cancelRequested: 0, upstreamObserved: 1, upstreamAttempts: 1, upstreamKnown: 1, upstreamUnknown: 0 })
  expect(projection.commandDurationMs).toBe(12); expect(projection.upstreamElapsedMs).toBe(7); expect(projection.reportedTokens).toBe(15); expect(projection.versions).toEqual({ instructions: "recorded", runtime: "server_reported", routing: "recorded" })
  const publicText = JSON.stringify(projection); for (const secret of [f.threadId, f.turnId, requestSource.id, rpcSource.rpcInstanceId, binding.contextDigest, route.requestedModelSHA256, route.endpointId]) expect(publicText).not.toContain(secret)
  expect(fs.readFileSync(f.file)).toEqual(before)
})
test("同ID同语义不重复append，异at重复不倍增，冲突不挑赢家", async () => {
  const s = await api(), f = fixture(), r = new s.ObservationRecorder(f.w), input = { threadId: f.threadId, turnId: f.turnId, source: { kind: "item", id: "same" }, event: "command", phase: "terminal", payload: { status: "completed", exitCode: 0, durationMs: 1 } }
  expect(r.record(input)).toBe(true); const original = fs.readFileSync(f.file); expect(new s.ObservationRecorder(f.w).record(input)).toBe(true); expect(fs.readFileSync(f.file)).toEqual(original)
  const row = JSON.parse(original.toString().trim()); const duplicate = Buffer.from(original.toString() + JSON.stringify({ ...row, at: row.at + 1 }) + "\n"); let p = s.projectObservations(duplicate, f.threadId, f.turnId)
  expect(p.uniqueEvents).toBe(1); expect(p.duplicateRows).toBe(1); expect(p.counts.commands).toBeNull(); expect(p.coverage).toBe("partial")
  expect(r.record({ ...input, payload: { ...input.payload, exitCode: 1 } })).toBe(false); p = s.projectObservations(fs.readFileSync(f.file), f.threadId, f.turnId); expect(p.conflicts).toBe(1); expect(p.counts.failedCommands).toBeNull(); expect(p.coverage).not.toBe("complete")
})
test("拒extra/canary/坏源、坏version交projection且不把legacy升格", async () => {
  const s = await api(), f = fixture(), r = new s.ObservationRecorder(f.w), base = { threadId: f.threadId, turnId: f.turnId, source: { kind: "turn", id: f.turnId }, event: "turn", phase: "started", payload: { collector: "complete" } }
  for (const input of [{ ...base, secret: "PRIVATE_CANARY" }, { ...base, payload: { collector: "complete", cmd: "/private/secret" } }, { ...base, turnId: "pending" }, { ...base, source: { kind: "item", id: "wrong-surface" } }]) expect(r.record(input)).toBe(false)
  expect(fs.existsSync(f.file)).toBe(false); expect(s.projectObservations(null, f.threadId).counts.commands).toBeNull()
  expect(r.record(base)).toBe(true); const row = JSON.parse(fs.readFileSync(f.file, "utf8").trim()); expect(s.isObservationRow({ ...row, version: 99 })).toBe(true)
  const bad = s.projectObservations(Buffer.from(JSON.stringify({ ...row, version: 99 }) + "\n"), f.threadId); expect(bad.invalidRows).toBe(1); expect(bad.coverage).toBe("invalid"); expect(bad.uniqueEvents).toBeNull()
  const legacy = s.projectObservations(Buffer.from('{"kind":"turn_completed","commands":100}\n'), f.threadId); expect(legacy.coverage).toBe("missing"); expect(legacy.counts.commands).toBeNull()
})
test("原turn精确筛选、没有sent不冒实发、未闭窗口/半行保持partial", async () => {
  const s = await api(), f = fixture(), r = new s.ObservationRecorder(f.w), source = { kind: "upstream", id: randomUUID() }
  expect(r.record({ threadId: f.threadId, turnId: f.turnId, source, event: "upstream", phase: "observed", payload: route })).toBe(true)
  expect(r.record({ threadId: f.threadId, turnId: f.turnId, source, event: "upstream", phase: "terminal", payload: { ...route, outcome: "unknown", reportedTokens: null, elapsedMs: 1, code: "target_changed_before_fetch" } })).toBe(true)
  let p = s.projectObservations(fs.readFileSync(f.file), f.threadId, f.turnId); expect(p.counts.upstreamObserved).toBe(1); expect(p.counts.upstreamAttempts).toBeNull(); expect(p.counts.upstreamUnknown).toBe(1); expect(p.reportedTokens).toBeNull(); expect(p.coverage).toBe("partial")
  expect(s.projectObservations(fs.readFileSync(f.file), f.threadId, randomUUID()).uniqueEvents).toBeNull(); p = s.projectObservations(Buffer.concat([fs.readFileSync(f.file), Buffer.from('{"kind":')]), f.threadId); expect(p.coverage).not.toBe("complete"); expect(p.invalidRows).toBe(1)
})
test("writer预留gap且限额后不增长；旧超限/链接/坏目录只false并保原件", async () => {
  const s = await api(), f = fixture(), r = new s.ObservationRecorder(f.w); fs.mkdirSync(path.dirname(f.file)); fs.writeFileSync(f.file, '{"kind":"turn_completed"}\n'.repeat(9998))
  const source = { kind: "turn", id: f.turnId }; expect(r.record({ threadId: f.threadId, turnId: f.turnId, source, event: "turn", phase: "started", payload: { collector: "complete" } })).toBe(true)
  expect(r.record({ threadId: f.threadId, turnId: f.turnId, source, event: "turn", phase: "terminal", payload: { status: "completed", collector: "complete" } })).toBe(false)
  const bytes = fs.readFileSync(f.file); expect(s.projectObservations(bytes, f.threadId).coverage).toBe("limit"); expect(r.record({ threadId: f.threadId, turnId: f.turnId, source, event: "turn", phase: "terminal", payload: { status: "completed", collector: "partial" } })).toBe(false); expect(fs.readFileSync(f.file)).toEqual(bytes)
  const g = fixture(); fs.mkdirSync(path.dirname(g.file)); fs.writeFileSync(g.file, Buffer.alloc(2 * 1024 * 1024 + 1, 120)); const old = fs.readFileSync(g.file); expect(new s.ObservationRecorder(g.w).record({ threadId: g.threadId, turnId: g.turnId, source: { kind: "turn", id: g.turnId }, event: "turn", phase: "started", payload: { collector: "complete" } })).toBe(false); expect(fs.readFileSync(g.file)).toEqual(old)
  const linked = fixture(), outside = path.join(path.dirname(linked.w.root), "protected"); fs.mkdirSync(outside); fs.symlinkSync(outside, path.dirname(linked.file)); expect(new s.ObservationRecorder(linked.w).record({ threadId: linked.threadId, turnId: linked.turnId, source: { kind: "turn", id: linked.turnId }, event: "turn", phase: "started", payload: { collector: "complete" } })).toBe(false); expect(fs.readdirSync(outside)).toEqual([])
})

test("缺上游terminal不得完整窗口", async () => {
  const s = await api(), f = fixture(), r = new s.ObservationRecorder(f.w), source = { kind: "turn", id: f.turnId }, upstream = { kind: "upstream", id: randomUUID() }, add = (event: string, phase: string, payload: unknown, from: unknown = source) => r.record({ threadId: f.threadId, turnId: f.turnId, source: from, event, phase, payload })
  add("turn", "started", { collector: "complete" }); add("upstream", "observed", route, upstream); add("turn", "terminal", { status: "completed", collector: "complete" })
  expect(s.projectObservations(fs.readFileSync(f.file), f.threadId).coverage).toBe("partial")
  add("upstream", "terminal", { ...route, outcome: "completed", reportedTokens: 15, elapsedMs: 1, code: "none" }, upstream)
  const missingSent = s.projectObservations(fs.readFileSync(f.file), f.threadId); expect(missingSent.coverage).toBe("partial"); expect(missingSent.reportedTokens).toBeNull(); expect(missingSent.upstreamElapsedMs).toBeNull()
})
test("安全整数聚合溢出保持unknown", async () => {
  const s = await api()
  const g = fixture(), recorder = new s.ObservationRecorder(g.w)
  for (const [i, durationMs] of [Number.MAX_SAFE_INTEGER, 1, 1].entries()) recorder.record({ threadId: g.threadId, turnId: g.turnId, source: { kind: "item", id: "duration-" + i }, event: "command", phase: "terminal", payload: { status: "completed", exitCode: 0, durationMs } })
  expect(s.projectObservations(fs.readFileSync(g.file), g.threadId).commandDurationMs).toBeNull()
})

test("有界IO索引复核stat，自写不重读历史，外改/替换/失败与淘汰必重读", async () => {
  const s = await api(), f = fixture(), r = new s.ObservationRecorder(f.w), input = (id: string, threadId = f.threadId) => ({ threadId, turnId: f.turnId, source: { kind: "item", id }, event: "command", phase: "terminal", payload: { status: "completed", exitCode: 0, durationMs: 1 } }), reads = spyOn(fs, "readSync")
  try {
    expect(r.record(input("owned-0"))).toBe(true); const first = reads.mock.calls.length
    for (let i = 1; i <= 12; i++) expect(r.record(input("owned-" + i))).toBe(true)
    expect(reads.mock.calls.length - first).toBe(0)
    fs.appendFileSync(f.file, '{"kind":"turn_completed","commands":0}\n'); let before = reads.mock.calls.length
    expect(r.record(input("legacy-observed"))).toBe(true); expect(reads.mock.calls.length).toBeGreaterThan(before)
    const rows = fs.readFileSync(f.file, "utf8").trimEnd().split("\n"); const changed = JSON.parse(rows[0]!); changed.payload.durationMs = 2; rows[0] = JSON.stringify(changed)
    fs.writeFileSync(f.file, rows.join("\n") + "\n"); before = reads.mock.calls.length
    expect(r.record(input("owned-0"))).toBe(false); expect(reads.mock.calls.length).toBeGreaterThan(before); expect(s.projectObservations(fs.readFileSync(f.file), f.threadId).conflicts).toBe(1)
    before = reads.mock.calls.length; expect(r.record(input("owned-0"))).toBe(false); expect(reads.mock.calls.length).toBe(before)
    const raw = fs.readFileSync(f.file); fs.renameSync(f.file, f.file + ".original"); fs.writeFileSync(f.file, raw); before = reads.mock.calls.length
    expect(r.record(input("replacement"))).toBe(true); expect(reads.mock.calls.length).toBeGreaterThan(before)
    const dir = path.dirname(f.file); fs.renameSync(dir, dir + ".saved"); fs.symlinkSync(dir + ".saved", dir); expect(r.record(input("unsafe-parent"))).toBe(false)
    fs.renameSync(dir, dir + ".link"); fs.renameSync(dir + ".saved", dir); before = reads.mock.calls.length
    expect(r.record(input("after-failure"))).toBe(true); expect(reads.mock.calls.length).toBeGreaterThan(before)
    for (let i = 0; i < 8; i++) expect(r.record(input("bounded-" + i, randomUUID()))).toBe(true)
    before = reads.mock.calls.length; expect(r.record(input("after-eviction"))).toBe(true); expect(reads.mock.calls.length).toBeGreaterThan(before)
  } finally { reads.mockRestore() }
})

test("Tier 5: ObservationRecorder 接受 research_inspect gateway_tool 事件并产出完整 coverage", async () => {
  const s = await api(), f = fixture(), r = new s.ObservationRecorder(f.w)
  const turnSource = { kind: "turn", id: f.turnId }, rpcSource = { kind: "rpc", rpcInstanceId: randomUUID(), requestId: "insp-1", method: "item/tool/call" }
  expect(r.record({ threadId: f.threadId, turnId: f.turnId, source: turnSource, event: "turn", phase: "started", payload: { collector: "complete" } })).toBe(true)
  expect(r.record({ threadId: f.threadId, turnId: f.turnId, source: rpcSource, event: "gateway_tool", phase: "requested", payload: { tool: "research_inspect" } })).toBe(true)
  expect(r.record({ threadId: f.threadId, turnId: f.turnId, source: rpcSource, event: "gateway_tool", phase: "terminal", payload: { tool: "research_inspect", success: true, dispatch: "returned" } })).toBe(true)
  expect(r.record({ threadId: f.threadId, turnId: f.turnId, source: turnSource, event: "turn", phase: "terminal", payload: { collector: "complete", status: "completed" } })).toBe(true)
  const p = s.projectObservations(fs.readFileSync(f.file), f.threadId, f.turnId)
  expect(p.coverage).toBe("complete")
  expect(p.invalidRows).toBe(0)
  expect(p.counts.gatewayTools).toBe(1)
  expect(p.counts.gatewayToolFailures).toBe(0)
})
