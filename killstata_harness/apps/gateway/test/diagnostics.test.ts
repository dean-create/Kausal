import { expect, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { captureProductSnapshot } from "../src/execution-snapshot"
import { captureWorkspaceInstructions, bindThreadInstructions } from "../src/instruction-snapshots"
import { saveAnswerReceived, saveAnswerDispatch } from "../src/answer-receipts"

const cache = path.resolve(import.meta.dir, "../../../.cache/diagnostics-tests"), file = path.resolve(import.meta.dir, "../src/diagnostics.ts")
fs.mkdirSync(cache, { recursive: true })
const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex")
const write = (f: string, v: unknown) => fs.writeFileSync(f, JSON.stringify(v) + "\n", { mode: 0o600 })
async function api() { expect(fs.existsSync(file), "diagnostics service is missing").toBe(true); return import("../src/diagnostics") }
function tree(root: string): unknown { return fs.readdirSync(root).sort().map(name => { const f = path.join(root, name), s = fs.lstatSync(f); return [name, s.mode, s.isSymbolicLink() ? fs.readlinkSync(f) : s.isDirectory() ? tree(f) : hash(fs.readFileSync(f))] }) }
function fixture() {
  const home = fs.mkdtempSync(path.join(cache, "diagnostics-")), root = path.join(home, randomUUID()), thread = randomUUID(), turn = randomUUID(), otherTurn = randomUUID(), secret = "PRIVATE_CELL_李四_sk-SYNTHETIC_abcdef0123456789"
  const w = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const p of Object.values(w)) fs.mkdirSync(p, { recursive: true, mode: 0o700 })
  const live = path.join(home, "live"); fs.mkdirSync(path.join(live, "skills/example"), { recursive: true }); fs.writeFileSync(path.join(live, "base.md"), "program base"); fs.writeFileSync(path.join(live, "compact.md"), "program compact"); fs.writeFileSync(path.join(live, "skills/example/SKILL.md"), "program skill")
  const product = captureProductSnapshot(path.join(w.codexHome, "harness-product"), { baseInstructions: path.join(live, "base.md"), compactPrompt: path.join(live, "compact.md"), skills: path.join(live, "skills") })
  const context = captureWorkspaceInstructions(w, { developerBase: secret, conventionsBefore: "before", conventionsAfter: "after" })
  const instructions = bindThreadInstructions(w, thread, { productDigest: product.digest, contextDigest: context.contextDigest, conventionsText: secret, baseInstructions: "program base", developerInstructions: secret })
  fs.mkdirSync(path.join(root, "outcomes")); const outcomes = path.join(root, "outcomes", thread + ".jsonl")
  const completed = { at: 10, kind: "turn_completed", threadId: thread, turnId: turn, status: "completed", commands: 2, activeSeconds: 2, waitingSeconds: 3, tokens: 999, tokenSource: "codex_context", nested: { path: "/private/" + secret, instruction: secret }, harnessVersion: "legacy-private-version" }
  const refused = { at: 11, kind: "delivery_refused", threadId: thread, turnId: turn, reason: secret, code: "SECRET_ARBITRARY_CODE", dataSHA: hash(secret), reproduction: "reproduced" }
  fs.writeFileSync(outcomes, [completed, refused].map(v => JSON.stringify(v)).join("\n") + "\n")
  fs.mkdirSync(path.join(root, "usage"), { mode: 0o700 }); const usageFile = path.join(root, "usage", thread + ".json")
  const usage = { schema: "killstata_usage_snapshot", version: 1, threadId: thread, revision: 1, updatedAt: 10000, availability: "available", codexContext: { turnId: turn, total: { input: 4000, output: 1000, total: 5000, cachedInput: 0 }, last: { input: 10, output: 7, total: 17, cachedInput: 0 }, modelContextWindow: 128000 }, consumption: { source: "provider_reported", turnId: turn, turn: { input: 100, output: 20, total: 120, cachedInput: 0 }, cumulative: { input: 100, output: 20, total: 120, cachedInput: 0 }, complete: true }, timing: { turnId: turn, phase: "ended", startedAt: 1000, phaseSince: 9000, activeMs: 1500, waitingMs: 2500, observedAt: 10000 }, privateExtra: { secret } }
  write(usageFile, usage)
  fs.writeFileSync(path.join(root, "usage", thread + ".provider.jsonl"), JSON.stringify({ schema: "killstata_provider_usage", version: 1, threadId: thread, fresh: true }) + "\n" + JSON.stringify({ kind: "started", requestId: randomUUID(), turnId: turn, fingerprint: "f".repeat(64) }) + "\n", { mode: 0o600 })
  write(path.join(root, "thread-bindings.json"), { [thread]: { provider: "private-provider-" + secret, model: "private-model-" + secret, nested: { url: "https://private.invalid/" + secret } } })
  const interaction = { id: randomUUID(), threadId: thread, turnId: turn, kind: "question" as const, questions: [{ id: "q", header: "private header", question: secret, isOther: true, options: [], extra: { secret } }] }
  const saved = saveAnswerReceived(w, interaction, { rpcInstanceId: randomUUID(), requestId: 1, method: "item/tool/requestUserInput", turnId: turn, itemId: null, callId: null, tool: null }, { q: [secret] })
  saveAnswerDispatch(w, saved, { status: "returned", result: { private: secret }, confirmedSpecId: "a".repeat(16) }, { status: "written", nativeAck: "unknown" })
  return { w, thread, turn, otherTurn, secret, live, product, context, instructions, outcomes, completed, refused, usage, usageFile }
}

test("只读诊断复用实际版本与记录，预览等于导出且不生成恢复写入", async () => {
  const s = await api(), f = fixture(), before = tree(f.w.root), view = s.readDiagnostics(f.w, f.thread, f.turn)
  expect(view.scope).toEqual({ workspaceId: path.basename(f.w.root), threadId: f.thread, turnId: f.turn })
  expect(view.versions).toEqual({ productDigest: f.product.digest, instructionSource: "new_thread", modelBinding: "recorded", historicalRuntime: "unknown" })
  expect(view.observed.outcomeRecords).toEqual({ turn_completed: 1, turn_halted: 0, delivery_created: 0, delivery_refused: 1 }); expect(view.observed.outcomeCounting).toBe("record_rows")
  expect(view.observed.turn).toEqual({ status: "completed", commands: 2, activeMs: 1500, waitingMs: 2500, contextTokens: 999 })
  expect(view.observed.usage).toMatchObject({ source: "provider_snapshot", turn: { input: 100, output: 20, total: 120, cachedInput: 0 }, cumulative: { input: null, output: null, total: null, cachedInput: null }, recordedComplete: true, rawRequestsVerified: false, knownRequests: null, unknownRequests: null, pendingRequests: null })
  expect(view.observed.answers).toEqual({ received: 1, dispatched: 1, confirmedSpecs: 1, nativeAcknowledgement: "unknown" }); expect(view.reproducedEvidence).toEqual([])
  expect(s.readDiagnostics(f.w, f.thread, f.turn).snapshotId).toBe(view.snapshotId); expect(s.exportDiagnostics(f.w, f.thread, { snapshotId: view.snapshotId }, f.turn)).toEqual(view.exportPreview)
  expect(tree(f.w.root)).toEqual(before)
})

test("默认导出闭白名单排除身份、私有文本与摘要，不从reproduced产物推原因", async () => {
  const s = await api(), f = fixture(), view = s.readDiagnostics(f.w, f.thread, f.turn), payload = JSON.stringify(view.exportPreview)
  for (const forbidden of [f.secret, f.w.root, f.thread, f.turn, f.context.contextDigest, f.instructions.conventionsSHA256, f.instructions.developerInstructionsSHA256, hash(f.secret), "legacy-private-version", "SECRET_ARBITRARY_CODE", "private-provider", "private-model", "https://", "snapshotId", "rpcInstanceId"]) expect(payload).not.toContain(forbidden)
  expect(view.exportPreview.modelAlias).toBe("model-1"); expect(view.candidateCauses.every(v => v.evidenceLevel === "candidate")).toBe(true); expect(view.reproducedEvidence).toEqual([])
  expect(view.observed).toMatchObject({ cpuMs: null, modelMs: null, networkMs: null, repeatedReads: null, apiUsageErrors: null, repairs: null })
})

test("thread只给累计，选旧turn不借最近snapshot；live技能变动不改历史版本", async () => {
  const s = await api(), f = fixture(), before = s.readDiagnostics(f.w, f.thread), digest = before.versions.productDigest
  expect(before.observed.turn).toBeNull(); expect(before.observed.usage.turn.total).toBeNull(); expect(before.observed.usage.cumulative.total).toBe(120)
  fs.writeFileSync(path.join(f.live, "base.md"), "live changed private instructions"); expect(s.readDiagnostics(f.w, f.thread).versions.productDigest).toBe(digest)
  fs.appendFileSync(f.outcomes, JSON.stringify({ ...f.completed, turnId: f.otherTurn, commands: 9, activeSeconds: 4, waitingSeconds: 2, tokens: 7 }) + "\n")
  const old = s.readDiagnostics(f.w, f.thread, f.otherTurn)
  expect(old.observed.turn).toEqual({ status: "completed", commands: 9, activeMs: 4000, waitingMs: 2000, contextTokens: 7 }); expect(old.observed.usage.source).toBe("unknown"); expect(old.observed.usage.turn.total).toBeNull(); expect(old.observed.usage.cumulative.total).toBeNull(); expect(old.observed.usage.recordedComplete).toBeNull(); expect(old.observed.answers!.received).toBe(0)
})

test("预览后原事实变化409，即使未知字段变化不改变安全payload", async () => {
  const s = await api(), f = fixture(), before = s.readDiagnostics(f.w, f.thread, f.turn)
  write(f.usageFile, { ...f.usage, privateExtra: { secret: "new-private-fact" } }); const after = s.readDiagnostics(f.w, f.thread, f.turn)
  expect(after.exportPreview).toEqual(before.exportPreview); expect(after.snapshotId).not.toBe(before.snapshotId)
  expect(() => s.exportDiagnostics(f.w, f.thread, { snapshotId: before.snapshotId }, f.turn)).toThrow(s.DiagnosticsError)
  try { s.exportDiagnostics(f.w, f.thread, { snapshotId: before.snapshotId }, f.turn) } catch (e: any) { expect(e.code).toBe("diagnostics_changed"); expect(e.status).toBe(409) }
})

test("重复完成不合并turn指标，坏行/坏数值/跨thread不混进计数", async () => {
  const s = await api(), f = fixture(), rows = [f.completed, f.completed, { ...f.completed, threadId: randomUUID() }, { ...f.completed, turnId: f.otherTurn }, { ...f.completed, commands: -1 }]
  fs.writeFileSync(f.outcomes, rows.map(v => JSON.stringify(v)).join("\n") + "\ninvalid json\n")
  const view = s.readDiagnostics(f.w, f.thread, f.turn)
  expect(view.observed.outcomeRecords!.turn_completed).toBe(2); expect(view.coverage.outcomes).toMatchObject({ status: "partial", records: 2, invalidRows: 3 }); expect(view.observed.turn).toEqual({ status: null, commands: null, activeMs: null, waitingMs: null, contextTokens: null })
})

test("缺失旧记录保unknown/null且GET不创建目录或补拍版本", async () => {
  const s = await api(), root = path.join(cache, randomUUID()); fs.mkdirSync(root); const w = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }, before = tree(root)
  const view = s.readDiagnostics(w, randomUUID(), randomUUID()); expect(view.versions.productDigest).toBeNull(); expect(view.versions.instructionSource).toBe("unknown"); expect(view.observed.outcomeRecords).toBeNull(); expect(view.observed.answers).toBeNull(); expect(view.observed.usage.turn.total).toBeNull(); expect(view.observed.usage.recordedComplete).toBeNull(); expect(Object.values(view.coverage).every(v => v.status === "missing")).toBe(true); expect(tree(root)).toEqual(before)
})

test("unsafe scope与自由export字段先拒，固定错误不泄露调用者内容", async () => {
  const s = await api(), f = fixture(), before = tree(f.w.root)
  for (const invoke of [() => s.readDiagnostics(f.w, "../escape"), () => s.readDiagnostics(f.w, f.thread, "bad-turn"), () => s.readDiagnostics({ ...f.w, inputs: f.live }, f.thread), () => s.exportDiagnostics(f.w, f.thread, { snapshotId: "a".repeat(64), path: f.secret }), () => s.exportDiagnostics(f.w, f.thread, { snapshotId: "bad" })]) {
    try { invoke(); throw Error("should reject") } catch (e: any) { expect(e).toBeInstanceOf(s.DiagnosticsError); expect(e.code).toBe("diagnostics_invalid"); expect(e.message).not.toContain(f.secret); expect(e.message).not.toContain(f.w.root) }
  }
  expect(tree(f.w.root)).toEqual(before)
})

test("source文件链接/硬链接/超限/坏UTF8进入coverage而不读成缺失或0", async () => {
  const s = await api()
  for (const fault of ["symlink", "hardlink", "oversize", "utf8"] as const) { const f = fixture()
    if (fault === "symlink") { fs.renameSync(f.outcomes, f.outcomes + ".saved"); fs.symlinkSync(f.outcomes + ".saved", f.outcomes) }
    if (fault === "hardlink") fs.linkSync(f.outcomes, f.outcomes + ".alias")
    if (fault === "oversize") fs.writeFileSync(f.outcomes, Buffer.alloc(2 * 1024 * 1024 + 1, 120))
    if (fault === "utf8") fs.writeFileSync(f.outcomes, Buffer.from([255]))
    const before = tree(f.w.root), view = s.readDiagnostics(f.w, f.thread, f.turn)
    expect(view.coverage.outcomes.status).toBe(fault === "oversize" ? "limit" : "invalid"); expect(view.observed.outcomeRecords).toBeNull(); expect(view.observed.usage.turn.total).toBe(120); expect(tree(f.w.root)).toEqual(before)
  }
})

test("outcomes行数与单行限额明确omitted，不把半行计为完整记录", async () => {
  const s = await api(), f = fixture(), row = JSON.stringify({ at: 0, kind: "turn_halted", threadId: f.thread }) + "\n"
  fs.writeFileSync(f.outcomes, row.repeat(10001)); let view = s.readDiagnostics(f.w, f.thread)
  expect(view.coverage.outcomes).toMatchObject({ status: "limit", records: 10000, omitted: 1 }); expect(view.observed.outcomeRecords!.turn_halted).toBe(10000)
  fs.writeFileSync(f.outcomes, JSON.stringify({ ...f.completed, extra: "x".repeat(64 * 1024) }) + "\n"); view = s.readDiagnostics(f.w, f.thread)
  expect(view.coverage.outcomes.status).toBe("limit"); expect(view.coverage.outcomes.omitted).toBe(1)
  fs.writeFileSync(f.outcomes, JSON.stringify(f.completed)); view = s.readDiagnostics(f.w, f.thread)
  expect(view.coverage.outcomes.status).toBe("partial"); expect(view.coverage.outcomes.omitted).toBe(1); expect(view.observed.outcomeRecords).toBeNull()
})

test("usage纯validator别名拒坏值，不恢复pending或运行时钟", async () => {
  const f = fixture(), before = tree(f.w.root), usage = await import("../src/usage")
  expect(usage.validateUsageSnapshot(f.usage, f.thread)?.consumption.turn.total).toBe(120)
  expect(usage.validateUsageSnapshot({ ...f.usage, timing: { ...f.usage.timing, activeMs: -1 } }, f.thread)).toBeUndefined()
  expect(usage.validateUsageSnapshot({ ...f.usage, consumption: { ...f.usage.consumption, source: "unknown" } }, f.thread)).toBeUndefined()
  expect(usage.validateUsageSnapshot(f.usage, randomUUID())).toBeUndefined(); expect(tree(f.w.root)).toEqual(before)
})

test("Tier 5: readDiagnostics 对包含 research_inspect gateway_tool 的完整观察窗口给出 complete/0 invalidRows", async () => {
  const s = await api(), f = fixture(), { ObservationRecorder } = await import("../src/observations")
  const rec = new ObservationRecorder(f.w), rpcSource = { kind: "rpc" as const, rpcInstanceId: randomUUID(), requestId: "insp-diag-1", method: "item/tool/call" }
  expect(rec.record({ threadId: f.thread, turnId: f.turn, source: { kind: "turn", id: f.turn }, event: "turn", phase: "started", payload: { collector: "complete" } })).toBe(true)
  expect(rec.record({ threadId: f.thread, turnId: f.turn, source: rpcSource, event: "gateway_tool", phase: "requested", payload: { tool: "research_inspect" } })).toBe(true)
  expect(rec.record({ threadId: f.thread, turnId: f.turn, source: rpcSource, event: "gateway_tool", phase: "terminal", payload: { tool: "research_inspect", success: true, dispatch: "returned" } })).toBe(true)
  expect(rec.record({ threadId: f.thread, turnId: f.turn, source: { kind: "turn", id: f.turn }, event: "turn", phase: "terminal", payload: { collector: "complete", status: "completed" } })).toBe(true)
  const view = s.readDiagnostics(f.w, f.thread, f.turn)
  expect(view.observed.observations.coverage).toBe("complete")
  expect(view.observed.observations.invalidRows).toBe(0)
  expect(view.observed.observations.counts.gatewayTools).toBeGreaterThanOrEqual(1)
  expect(view.observed.observations.counts.gatewayToolFailures).toBe(0)
  const exported = s.exportDiagnostics(f.w, f.thread, { snapshotId: view.snapshotId }, f.turn)
  expect(exported.observed.observations?.coverage).toBe("complete")
  expect(exported.observed.observations?.counts.gatewayTools).toBeGreaterThanOrEqual(1)
})
