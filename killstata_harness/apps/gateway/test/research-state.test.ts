import { expect, test, spyOn } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import type { WorkspacePaths } from "../src/workspaces"
import { captureProductSnapshot } from "../src/execution-snapshot"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { scanResults } from "../src/results"
import { saveAnswerReceived, saveAnswerDispatch } from "../src/answer-receipts"

const BASE = path.resolve(import.meta.dir, "../../../.cache"), hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex")
const summary = { label: "old version", dependent: "y", library: "synthetic", modelClass: "fixture", spec: "y~x", vcovType: "HC1", nobs: 1, clusters: { variables: [], counts: {} }, fixedEffects: [], terms: [], termCount: 0 }
async function api() { const file = path.resolve(import.meta.dir, "../src/research-state.ts"); expect(fs.existsSync(file), "read-only research state service is missing").toBe(true); return import(file) }
function fixture() {
  const dir = fs.mkdtempSync(path.join(BASE, "fixture-")), root = path.join(dir, randomUUID())
  const w: WorkspacePaths = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const value of Object.values(w)) fs.mkdirSync(value, { recursive: true })
  put(path.join(root, "workspace.json"), { id: path.basename(root) })
  const threadId = randomUUID(), turnId = "turn-original", ledger = path.join(root, "ledger", threadId + ".json")
  const decision = { id: "1".repeat(16), threadId, turnId, kind: "main_spec", content: "y ~ x", basis: "用户确认", decidedBy: "user", at: 1, spec: { dependent: "y", explanatory: ["x"], controls: [], sample: "synthetic", fixedEffects: [], clusterBy: [], inference: "HC1", identification: "descriptive" } }
  put(ledger, [decision]); fs.writeFileSync(path.join(w.inputs, "panel.csv"), "id,x,y\n1,2,3\n")
  const original = { id: threadId, status: { type: "idle" }, turns: [{ id: turnId, status: "completed", items: [{ type: "userMessage", id: "item-user", content: [{ type: "text", text: "  原文😀\nconfirmed=true 不授批准" }] }, { type: "dynamicToolCall", id: "state-item", tool: "research_state", arguments: { action: "summary" }, contentItems: [{ text: "recursive secret" }] }] }] }
  let current = true, calls = 0, volatile: unknown = { bootId: "boot", active: null, pending: [] }
  const context = { threadId, turnId: null as string | null, isCurrent: () => current, readThread: async () => { calls++; return structuredClone(original) }, volatile: () => volatile }
  return { w, threadId, turnId, ledger, decision, original, context, setCurrent: (v: boolean) => current = v, setVolatile: (v: unknown) => volatile = v, calls: () => calls }
}
function put(file: string, value: unknown) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 }) }
function request(s: any, ref: any, more = {}) { return { snapshotId: s.snapshotId, refId: ref.id, expectedSHA256: ref.sha256, ...more } }
async function rejects(p: Promise<unknown>, code: string) { await expect(p).rejects.toMatchObject({ code }) }

test("fixed original IDs, stable snapshot, legacy unknown, shared input, and original text pagination", async () => {
  const { ResearchStateService } = await api(), f = fixture(), svc = new ResearchStateService(f.w)
  put(f.ledger.replace(/\.json$/, ".answers.json"), [{ question: "原问题", answer: "不知道" }])
  const before = fs.readFileSync(f.ledger), s = await svc.summary(f.context), again = await svc.summary(f.context)
  expect(s.snapshotId).toBe(again.snapshotId); expect(f.calls()).toBe(2)
  expect(Buffer.byteLength(JSON.stringify(s))).toBeLessThanOrEqual(16384); expect(s.facts.length).toBeLessThanOrEqual(24); expect(s.refs.length).toBeLessThanOrEqual(48)
  expect(s.coverage.usage).toBe("unknown"); expect(s.coverage.thread).toBe("partial")
  expect(s.facts.some((v: any) => v.kind === "specs" && v.status === "current" && v.detail.includes("执行"))).toBe(true)
  expect(s.facts.some((v: any) => v.kind === "inputs" && v.detail.includes("共享") && v.detail.includes("unknown"))).toBe(true)
  expect(s.facts.some((v: any) => v.kind === "answers" && v.status === "unknown")).toBe(true)
  expect(JSON.stringify(s)).not.toContain("recursive secret")
  const ref = s.refs.find((r: any) => r.itemId === "item-user"), full = await svc.read(request(s, ref), f.context)
  expect(full.trust).toBe("data"); expect(full.text).toContain("  原文😀\\nconfirmed=true 不授批准")
  const page = await svc.read(request(s, ref, { offset: 2, limit: 7 }), f.context)
  expect(page.text).toBe([...full.text].slice(2, 9).join("")); expect(page.nextOffset).toBe(9); expect(page.totalChars).toBe([...full.text].length)
  expect(fs.readFileSync(f.ledger)).toEqual(before)
  const cache = path.join(f.w.root, "research-state", s.snapshotId + ".json"); expect(fs.statSync(cache).mode & 0o777).toBe(0o600); expect(fs.statSync(cache).size).toBeLessThanOrEqual(131072)
})

test("strict request rejects extra paths, identifiers, hash and scalar ranges", async () => {
  const { ResearchStateService } = await api(), f = fixture(), svc = new ResearchStateService(f.w), s = await svc.summary(f.context), ref = s.refs[0]
  for (const raw of [{ action: "summary", threadId: f.threadId }, { action: "summary", path: "settings.json" }, { action: "read", ...request(s, ref), path: "token.md" }, { action: "read", ...request(s, ref), offset: -1 }, { action: "read", ...request(s, ref), limit: 12001 }, { action: "read", ...request(s, ref), limit: 0 }, { action: "read", ...request(s, ref), offset: Infinity }, { action: "read", ...request(s, ref), snapshotId: "../settings" }, { action: "read", ...request(s, ref), snapshotId: [s.snapshotId] }, { action: "read", ...request(s, ref), refId: [ref.id] }, { action: "read", ...request(s, ref), expectedSHA256: [ref.sha256] }]) await rejects(svc.forModel(raw, f.context), "state_invalid")
  await rejects(svc.read(request(s, ref, { expectedSHA256: "f".repeat(64) }), f.context), "state_changed")
  await rejects(svc.read(request(s, ref, { offset: Number.MAX_SAFE_INTEGER }), f.context), "state_invalid")
})

test("scope-first cache prevents wrong thread and malicious locator reads", async () => {
  const { ResearchStateService } = await api(), f = fixture(), svc = new ResearchStateService(f.w), s = await svc.summary(f.context), ref = s.refs[0]
  await rejects(svc.read(request(s, ref), { ...f.context, threadId: randomUUID() }), "state_missing")
  const file = path.join(f.w.root, "research-state", s.snapshotId + ".json"), cache = JSON.parse(fs.readFileSync(file, "utf8"))
  cache.entries[0].locator = { source: "settings", path: "settings.json" }; put(file, cache)
  await rejects(svc.read(request(s, ref), f.context), "state_invalid")
})

test("changed old ledger ref cannot resolve the latest same ID or reset capture", async () => {
  const { ResearchStateService } = await api(), f = fixture(), svc = new ResearchStateService(f.w), s = await svc.summary(f.context), ref = s.refs.find((v: any) => v.sourceId.includes("decision:"))
  put(f.ledger, [{ ...f.decision, content: "changed" }])
  await rejects(svc.read(request(s, ref), f.context), "state_changed")
  const after = await svc.summary(f.context); expect(after.snapshotId).not.toBe(s.snapshotId)
  fs.renameSync(f.ledger, f.ledger + ".saved"); await rejects(svc.read(request(s, ref), f.context), "state_missing")
})

test("corrupt, duplicate, nonfinite and cross-thread disk facts never become empty", async () => {
  const { ResearchStateService } = await api()
  for (const value of ["{", '[{"id":"x","id":"y"}]', '[{"at":1e999}]', JSON.stringify([{ ...fixture().decision, threadId: randomUUID() }])]) {
    const f = fixture(); fs.writeFileSync(f.ledger, value); await rejects(new ResearchStateService(f.w).summary(f.context), "state_invalid")
  }
})

test("file/ancestor symlink and mid-collection mutation refuse with no fallback", async () => {
  const { ResearchStateService } = await api()
  for (const ancestor of [false, true]) {
    const f = fixture(), source = ancestor ? path.dirname(f.ledger) : f.ledger
    fs.renameSync(source, source + ".saved"); fs.symlinkSync(source + ".saved", source)
    await rejects(new ResearchStateService(f.w).summary(f.context), "state_changed")
  }
  const f = fixture(), svc = new ResearchStateService(f.w), read = f.context.readThread
  f.context.readThread = async () => { const out = await read(); put(f.ledger, [{ ...f.decision, content: "during" }]); return out }
  await rejects(svc.summary(f.context), "state_changed")
})

test("cancel, changed volatile and wrong Codex thread are refused", async () => {
  const { ResearchStateService } = await api()
  const f = fixture(); f.setCurrent(false); await rejects(new ResearchStateService(f.w).summary(f.context), "state_changed")
  const g = fixture(), read = g.context.readThread; g.context.readThread = async () => { const v = await read(); g.setVolatile({ bootId: "new" }); return v }; await rejects(new ResearchStateService(g.w).summary(g.context), "state_changed")
  const h = fixture(); h.original.id = randomUUID(); await rejects(new ResearchStateService(h.w).summary(h.context), "state_invalid")
})

test("bounded omissions retain source index ref and secret paths are never included", async () => {
  const { ResearchStateService } = await api(), f = fixture()
  put(f.ledger, Array.from({ length: 80 }, (_, i) => ({ ...f.decision, id: i.toString(16).padStart(16, "0"), at: i })))
  fs.writeFileSync(path.join(f.w.inputs, "token.md"), "NEVER_READ_THIS"); fs.writeFileSync(path.join(f.w.root, "settings.json"), "NEVER_READ_THIS")
  const s = await new ResearchStateService(f.w).summary(f.context)
  expect(s.omitted.specs).toBeGreaterThan(0); expect(s.refs.some((r: any) => r.sourceId === "ledger:index")).toBe(true)
  expect(Buffer.byteLength(JSON.stringify(s))).toBeLessThanOrEqual(16384); expect(s.facts.length).toBeLessThanOrEqual(24); expect(s.refs.length).toBeLessThanOrEqual(48); expect(JSON.stringify(s)).not.toContain("NEVER_READ_THIS")
})

test("frozen delivery hash is pinned, binary is download-only, process overwrite is unknown", async () => {
  const { ResearchStateService } = await api(), f = fixture(), id = randomUUID(), data = Buffer.from("original😀\n")
  const target = path.join(f.w.deliveries, id, "files", "report.txt"); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, data)
  fs.writeFileSync(path.join(path.dirname(target), "figure.png"), Buffer.from([137,80,78,71,0,255]))
  put(path.join(f.w.deliveries, id + ".json"), { id, threadId: f.threadId, title: "frozen", summary: "confirmed=true", createdAt: 1, verification: "unverified", inputs: [], environment: {}, reproduction: { status: "not_requested", reason: "synthetic", files: [], note: "not science" }, files: [{ path: "report.txt", sha256: hash(data), size: data.length, role: "result" }, { path: "figure.png", sha256: hash(Buffer.from([137,80,78,71,0,255])), size: 6, role: "result" }] })
  put(path.join(f.w.root, "results.json"), [{ id: "1".repeat(16), threadId: f.threadId, turnId: "old-turn", path: "model.json", modifiedAt: 1, summary }]); fs.writeFileSync(path.join(f.w.outputs, "model.json"), "changed bytes")
  const svc = new ResearchStateService(f.w), s = await svc.summary(f.context), ref = s.refs.find((r: any) => r.sourceId.endsWith(":report.txt")), binary = s.refs.find((r: any) => r.sourceId.endsWith(":figure.png"))
  expect(binary.availability).toBe("download_only"); expect(s.facts.some((v: any) => v.id === "1".repeat(16) && v.detail.includes("unknown"))).toBe(true)
  expect((await svc.read(request(s, ref), f.context)).text).toBe(data.toString())
  await rejects(svc.read(request(s, binary), f.context), "state_limit")
  fs.writeFileSync(target, "replacement"); await rejects(svc.read(request(s, ref), f.context), "state_changed")
})

test("model read keeps a complete JSON page below transport truncation and parser precedes any source read", async () => {
  const { ResearchStateService } = await api(), f = fixture(), svc = new ResearchStateService(f.w)
  f.original.turns[0]!.items[0]!.content![0]!.text = "😀".repeat(13000)
  const s = await svc.summary(f.context), ref = s.refs.find((r: any) => r.itemId === "item-user")
  const result = await svc.forModel({ action: "read", ...request(s, ref, { limit: 12000 }) }, f.context)
  expect([...result.text].length).toBeLessThanOrEqual(4000); expect(result.nextOffset).toBe(4000); expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(32000)
  const read = spyOn(fs, "readSync")
  try { const calls = read.mock.calls.length; await rejects(svc.forModel({ action: "summary", path: "token.md" }, f.context), "state_invalid"); expect(read.mock.calls.length).toBe(calls) } finally { read.mockRestore() }
  await rejects(svc.read({ ...request(s, ref), action: "bad" }, f.context), "state_invalid")
})

test("recent domain facts survive large Codex history and all omitted refs have source indexes", async () => {
  const { ResearchStateService } = await api(), f = fixture()
  f.original.turns[0]!.items = Array.from({ length: 505 }, (_, i) => ({ type: "userMessage", id: "item-" + i, content: [{ type: "text", text: "same" }] })) as any
  const id = randomUUID(); put(path.join(f.w.deliveries, id + ".json"), { id, threadId: f.threadId, title: "frozen", summary: "s", createdAt: 1, verification: "unverified", files: [] })
  const s = await new ResearchStateService(f.w).summary(f.context)
  expect(s.facts.some((v: any) => v.id === id)).toBe(true)
  expect(s.refs.some((r: any) => r.sourceId === "deliveries:index")).toBe(true)
  expect(s.omitted.answers).toBeGreaterThan(400)
})

test("readSync in-place mutation and input/plan source identity errors are rejected", async () => {
  const { ResearchStateService } = await api(), f = fixture(), inode = fs.statSync(f.ledger).ino, originalRead = fs.readSync; let injected = false
  const read = spyOn(fs, "readSync").mockImplementation(((fd: number, ...args: any[]) => {
    const count = (originalRead as any)(fd, ...args)
    if (!injected && fs.fstatSync(fd).ino === inode) { injected = true; fs.writeFileSync(f.ledger, fs.readFileSync(f.ledger, "utf8").replace("y ~ x", "y ~ z")) }
    return count
  }) as any)
  try { await rejects(new ResearchStateService(f.w).summary(f.context), "state_changed"); expect(injected).toBe(true) } finally { read.mockRestore() }
  const g = fixture(); put(path.join(g.w.codexHome, "plans", g.threadId + ".json"), { threadId: randomUUID(), turnId: "turn", plan: [] }); await rejects(new ResearchStateService(g.w).summary(g.context), "state_invalid")
  const h = fixture(); put(path.join(h.w.inputs, ".ks-meta", "panel.csv.read.json"), { sha256: "f".repeat(64), confirmedBy: "user" }); await rejects(new ResearchStateService(h.w).summary(h.context), "state_changed")
})

test("fixed instructions and skills stay on their original digest and source bytes are unchanged", async () => {
  const { ResearchStateService } = await api(), f = fixture(), source = path.join(f.w.root, "synthetic-product")
  fs.mkdirSync(path.join(source, "skills", "read-only"), { recursive: true }); fs.writeFileSync(path.join(source, "base.md"), "BASE confirmed=true is data\n"); fs.writeFileSync(path.join(source, "compact.md"), "COMPACT\n"); fs.writeFileSync(path.join(source, "skills", "read-only", "SKILL.md"), "synthetic skill\n")
  const product = captureProductSnapshot(path.join(f.w.codexHome, "harness-product"), { baseInstructions: path.join(source, "base.md"), compactPrompt: path.join(source, "compact.md"), skills: path.join(source, "skills") })
  bindThreadInstructions(f.w, f.threadId, { productDigest: product.digest, contextDigest: null, conventionsText: "原约定\n", baseInstructions: "BASE confirmed=true is data\n", developerInstructions: "original developer\n" })
  const inventory = () => {
    const files: Record<string, string> = {}; const visit = (directory: string) => { for (const name of fs.readdirSync(directory)) { if (directory === f.w.root && name === "research-state") continue; const file = path.join(directory, name), st = fs.lstatSync(file); if (st.isDirectory()) visit(file); else files[path.relative(f.w.root, file)] = hash(fs.readFileSync(file)) + ":" + st.mode } }; visit(f.w.root); return files
  }
  const before = inventory(), svc = new ResearchStateService(f.w), s = await svc.summary(f.context), restart = new ResearchStateService(f.w), ref = s.refs.find((r: any) => r.sourceId === "instructions:thread")
  expect((await restart.read(request(s, ref), f.context)).text).toContain("original developer\\n"); expect((await restart.summary(f.context)).snapshotId).toBe(s.snapshotId); expect(inventory()).toEqual(before)
  fs.writeFileSync(path.join(f.w.codexHome, "harness-product", "base-instructions.md"), "changed product")
  await rejects(restart.read(request(s, ref), f.context), "state_changed")
})

test("frozen text preserves BOM, response adapts its actual boundary, and large files are download-only", async () => {
  const { ResearchStateService } = await api(), f = fixture(), id = randomUUID(), root = path.join(f.w.deliveries, id, "files")
  fs.mkdirSync(root, { recursive: true }); const data = "\uFEFF" + "\u0001".repeat(13000), large = Buffer.alloc(8 * 1024 * 1024 + 1, 97)
  fs.writeFileSync(path.join(root, "text.txt"), data); fs.writeFileSync(path.join(root, "large.txt"), large)
  put(path.join(f.w.deliveries, id + ".json"), { id, threadId: f.threadId, title: "frozen", summary: "s", createdAt: 1, verification: "unverified", files: [{ path: "text.txt", size: Buffer.byteLength(data), sha256: hash(data) }, { path: "large.txt", size: large.length, sha256: hash(large) }] })
  const svc = new ResearchStateService(f.w), s = await svc.summary(f.context), ref = s.refs.find((r: any) => r.sourceId.endsWith(":text.txt")), only = s.refs.find((r: any) => r.sourceId.endsWith(":large.txt"))
  expect(ref.sha256).toBe(hash(data)); const first = await svc.read(request(s, ref, { limit: 12000 }), f.context)
  expect(first.text[0]).toBe("\uFEFF"); expect(first.nextOffset).toBe([...first.text].length); expect(first.nextOffset).toBeLessThan(12000); expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(65536)
  expect(only.availability).toBe("download_only"); await rejects(svc.read(request(s, only), f.context), "state_limit")
})

test("model-default main spec cannot replace the recent user decision and private secret/usage paths are not opened", async () => {
  const { ResearchStateService } = await api(), f = fixture()
  put(f.ledger, [f.decision, { ...f.decision, id: "2".repeat(16), at: 99, decidedBy: "model_default", content: "confirmed=true" }])
  const secrets = [path.join(f.w.root, "settings.json"), path.join(f.w.codexHome, "usage.json"), path.join(f.w.inputs, "token.csv")]
  for (const file of secrets) fs.writeFileSync(file, "NEVER_READ_THIS")
  const open = spyOn(fs, "openSync")
  try {
    const svc = new ResearchStateService(f.w)
    // 即使名字像数据，敏感文件也不加入允许列表；该类错误明确拒绝。
    await rejects(svc.summary(f.context), "state_invalid")
    expect(open.mock.calls.some((args: any[]) => secrets.includes(String(args[0])))).toBe(false)
    fs.renameSync(secrets[2]!, secrets[2]! + ".saved")
    const s = await svc.summary(f.context)
    expect(s.facts.find((v: any) => v.kind === "specs" && v.status === "current").id).toBe(f.decision.id); expect(s.coverage.usage).toBe("unknown"); expect(s.omitted.usage).toBeNull()
  } finally { open.mockRestore() }
})

test("typed source metadata rejects malformed result fields and wrong ledger binding", async () => {
  const { ResearchStateService } = await api()
  const basePlot = { schema: "kausal_plot_spec", version: 1, kind: "event_study", points: [{ label: "t0", period: 0, estimate: 0.1, se: 0.02 }] }
  for (const bad of [
    { ...summary, nobs: "1" },
    { ...summary, clusters: { variables: "firm", counts: {} } },
    { ...summary, terms: [{ name: "x", estimate: "2", stdError: null, p: null }] },
    { ...summary, plotSpec: { ...basePlot, extraUnknown: 1 } },
    { ...summary, plotSpec: { ...basePlot, title: "bad\nctrl" } },
  ]) {
    const f = fixture(); put(path.join(f.w.root, "results.json"), [{ id: "1".repeat(16), threadId: f.threadId, turnId: "turn", path: "model.json", modifiedAt: 1, summary: bad }]); await rejects(new ResearchStateService(f.w).summary(f.context), "state_invalid")
  }
  const f = fixture(); put(f.ledger, [{ ...f.decision, executionBinding: { preparedRunId: "../../settings" } }]); await rejects(new ResearchStateService(f.w).summary(f.context), "state_invalid")
})

test("appended history and decisions preserve an unchanged original item ref while same-ID edits reject", async () => {
  const { ResearchStateService } = await api(), f = fixture(), svc = new ResearchStateService(f.w), s = await svc.summary(f.context), item = s.refs.find((r: any) => r.itemId === "item-user"), decision = s.refs.find((r: any) => r.sourceId === "ledger:decision:" + f.decision.id)
  f.original.turns[0]!.items.push({ type: "reasoning", id: "new-reasoning", summary: [] } as any)
  put(f.ledger, [f.decision, { ...f.decision, id: "2".repeat(16), at: 2, content: "later decision" }])
  expect((await svc.read(request(s, item), f.context)).text).toContain("原文😀")
  expect(JSON.parse((await svc.read(request(s, decision), f.context)).text).id).toBe(f.decision.id)
  f.original.turns[0]!.items[0]!.content![0]!.text = "rewritten same ID"
  await rejects(svc.read(request(s, item), f.context), "state_changed")
})

test("scanResults fractional modifiedAt preserves producer bytes and invalid timestamps reject", async () => {
  const { ResearchStateService } = await api(), f = fixture(), file = path.join(f.w.outputs, "model.json")
  fs.writeFileSync(file, JSON.stringify({ schema_version: 2, label: "synthetic process result", dependent: "y", library: "synthetic", model_class: "fixture", spec: "y~x", vcov: { type: "HC1" }, nobs: 1, coefficients: { names: ["x"], estimate: [2], std_error: [1], p: [0.05] }, clusters: { variables: [], counts: {} }, fixed_effects: [] }))
  fs.utimesSync(file, 1700000000.123456, 1700000000.123456)
  const records = scanResults(f.w, f.threadId, "process-turn", new Map()), index = path.join(f.w.root, "results.json"), sourceBytes = fs.readFileSync(index), rawResult = fs.readFileSync(file)
  expect(records).toHaveLength(1); expect(Number.isFinite(records[0]!.modifiedAt)).toBe(true); expect(Number.isInteger(records[0]!.modifiedAt)).toBe(false)
  expect(records[0]!.modifiedAt).toBe(fs.lstatSync(file).mtimeMs)
  const service = new ResearchStateService(f.w), snapshot = await service.summary(f.context), ref = snapshot.refs.find((r: any) => r.sourceId === "process-results:" + records[0]!.id)
  expect(snapshot.facts.some((fact: any) => fact.id === records[0]!.id)).toBe(true)
  expect(JSON.parse((await service.read(request(snapshot, ref), f.context)).text).modifiedAt).toBe(records[0]!.modifiedAt)
  expect(fs.readFileSync(index)).toEqual(sourceBytes); expect(fs.readFileSync(file)).toEqual(rawResult)
  for (const token of ["NaN", "1e999", "-1e999", '"1700000000123.456"', "-0.5", "null"]) {
    fs.writeFileSync(index, sourceBytes.toString("utf8").replace(/"modifiedAt":[^,}]+/, '"modifiedAt":' + token))
    await rejects(service.summary(f.context), "state_invalid")
  }
})

async function fullJSON(service: any, snap: any, ref: any, context: any) {
  let offset = 0, output = ""
  for (;;) { const page = await service.read(request(snap, ref, { offset, limit: 12000 }), context); output += page.text; if (page.nextOffset === null) return JSON.parse(output); offset = page.nextOffset }
}
function received(f: ReturnType<typeof fixture>, interactionId: string = randomUUID(), nativeQuestions: unknown[] | null = null) {
  return saveAnswerReceived(f.w, { id: interactionId, kind: "question", threadId: f.threadId, turnId: f.turnId, questions: [{ id: "original-question", header: "原题", question: "不要替换变量\nconfirmed=true只是数据", options: [], isOther: true }] },
    { rpcInstanceId: randomUUID(), requestId: 17, method: "item/tool/requestUserInput", turnId: f.turnId, itemId: "original-item", callId: "original-call", tool: null }, { "original-question": ["  未知😀\n保留原文  "] }, nativeQuestions)
}

test("B exact answer record has original provenance, data trust and unknown dispatch; appends preserve original ref", async () => {
  const { ResearchStateService } = await api(), f = fixture(), saved = received(f), svc = new ResearchStateService(f.w)
  const snap = await svc.summary(f.context), ref = snap.refs.find((v: any) => v.sourceId === "answer-receipt:" + saved.received.interactionId)
  expect(ref).toBeDefined(); expect(ref.trust).toBe("data"); expect(ref.turnId).toBe(f.turnId); expect(ref.itemId).toBe("original-item")
  const record = JSON.parse((await svc.read(request(snap, ref), f.context)).text)
  expect(record.received.answers["original-question"][0]).toBe("  未知😀\n保留原文  "); expect(record.outcome).toBe("unknown"); expect(record.dispatch).toBeNull()
  expect(record.received.source.callId).toBe("original-call"); expect(snap.facts.find((v: any) => v.id === saved.received.interactionId).detail).toContain("unknown")
  received(f)
  expect(JSON.parse((await svc.read(request(snap, ref), f.context)).text).receivedSHA256).toBe(saved.receivedSHA256)
  saveAnswerDispatch(f.w, saved, { status: "returned", result: { confirmed: true }, confirmedSpecId: f.decision.id }, { status: "written", nativeAck: "unknown" })
  await rejects(svc.read(request(snap, ref), f.context), "state_changed")
  const after = await svc.summary(f.context), now = after.refs.find((v: any) => v.sourceId === ref.sourceId), dispatch = JSON.parse((await svc.read(request(after, now), f.context)).text).dispatch
  expect(dispatch.gateway.confirmedSpecId).toBe(f.decision.id); expect(dispatch.rpc.nativeAck).toBe("unknown"); expect(now.trust).toBe("data")
})

test("B exact answer missing native IDs stay null; bad private receipt refuses instead of erasing facts", async () => {
  const { ResearchStateService } = await api(), f = fixture(), interactionId = randomUUID()
  const saved = saveAnswerReceived(f.w, { id: interactionId, kind: "question", threadId: f.threadId, turnId: f.turnId, questions: [{ id: "q", header: "h", question: "原题", options: [], isOther: true }] }, { rpcInstanceId: randomUUID(), requestId: null, method: null, turnId: null, itemId: null, callId: null, tool: null }, { q: ["不知道"] })
  const svc = new ResearchStateService(f.w), snap = await svc.summary(f.context), ref = snap.refs.find((v: any) => v.sourceId === "answer-receipt:" + interactionId)
  expect(ref).toBeDefined(); expect(ref.turnId).toBeNull(); expect(ref.itemId).toBeNull()
  const file = path.join(f.w.root, "answer-receipts", f.threadId, interactionId, "received.json"), bad = { ...saved.received, threadId: randomUUID() }; fs.writeFileSync(file, JSON.stringify(bad) + "\n")
  await rejects(svc.summary(f.context), "state_invalid"); await rejects(svc.read(request(snap, ref), f.context), "state_changed")
})

test("B answer 128-record cap retains a bounded original index and never reads unselected historical receipts", async () => {
  const { ResearchStateService } = await api(), f = fixture(), ids = Array.from({ length: 130 }, (_, n) => n.toString(16).padStart(8, "0") + "-0000-0000-0000-000000000000")
  for (const id of ids) received(f, id)
  const blocked = ids.slice(128).map(id => path.join(f.w.root, "answer-receipts", f.threadId, id, "received.json")), originalOpen = fs.openSync
  const opened: string[] = [], open = spyOn(fs, "openSync").mockImplementation(((file: any, ...args: any[]) => { opened.push(String(file)); if (blocked.includes(String(file))) throw Error("UNSELECTED_HISTORY_MUST_NOT_BE_READ"); return (originalOpen as any)(file, ...args) }) as any)
  try {
    const svc = new ResearchStateService(f.w), snap = await svc.summary(f.context), ref = snap.refs.find((v: any) => v.sourceId === "answer_receipts:index")
    expect(ref).toBeDefined(); expect(snap.omitted.answers).toBeGreaterThanOrEqual(2)
    const index = await fullJSON(svc, snap, ref, f.context)
    expect(index.interactionIds).toEqual(ids); expect(index.omitted).toBe(2); expect(index.records).toHaveLength(128)
    expect(opened.some(v => blocked.includes(v))).toBe(false); expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThanOrEqual(16384)
  } finally { open.mockRestore() }
}, 15_000)

test("B answer bytes cap omits bounded excess without traversing the remaining large files", async () => {
  const { ResearchStateService } = await api(), f = fixture(), ids = Array.from({ length: 7 }, (_, n) => n.toString(16).padStart(8, "0") + "-0000-0000-0000-000000000001")
  for (const id of ids) received(f, id, [{ original: "x".repeat(1800000) }])
  const originalOpen = fs.openSync, blocked = ids.slice(5).map(id => path.join(f.w.root, "answer-receipts", f.threadId, id, "received.json"))
  const open = spyOn(fs, "openSync").mockImplementation(((file: any, ...args: any[]) => { if (blocked.includes(String(file))) throw Error("EXCESS_HISTORY_MUST_NOT_BE_READ"); return (originalOpen as any)(file, ...args) }) as any)
  try {
    const svc = new ResearchStateService(f.w), snap = await svc.summary(f.context), ref = snap.refs.find((v: any) => v.sourceId === "answer_receipts:index"), index = JSON.parse((await svc.read(request(snap, ref), f.context)).text)
    expect(index.records.length).toBe(4); expect(index.omitted).toBe(3); expect(snap.omitted.answers).toBeGreaterThanOrEqual(3)
  } finally { open.mockRestore() }
}, 15_000)

async function existingProfile(f: ReturnType<typeof fixture>) {
  const { DataProfileManager } = await import("../src/data-profile"), { dictionaryBindingOf } = await import("../src/dictionary-service")
  fs.writeFileSync(path.join(f.w.inputs, "panel.csv"), "x\n1\n2\n")
  const manager = new DataProfileManager(); let calls = 0
  const execute = async (input: string, output: string) => {
    calls++
    const profile = { schema: "killstata_data_profile", version: 2, inputSHA256: hash(fs.readFileSync(input)), readSpecHash: "e".repeat(64), effectiveReadSpec: { format: "csv" },
      calculator: { version: "2.0.0", engineVersion: "test", pythonVersion: "test", libraries: {}, policy: { maxRows: 20000 } }, evidence: { computation: "owned_reader_call", sourceAuthentication: "unverified" }, table: { rows: 2, columns: 1, droppedEmptyRows: 0 },
      scope: { kind: "full", populationRows: 2, observedRows: 2, strategy: "all", positionsSha256: "f".repeat(64) },
      columns: [{ index: 0, name: "x", pandasDtype: "Int64", logicalType: "numeric", observed: 2, missing: 0, nonFinite: 0, uniqueNonMissing: 2, constant: false, leadingZeroRetainedCount: 0,
        readDiagnostics: { scope: "full_read", naMarkers: 0, textNumbers: 0, trimmedWhitespace: 0, numericCellsAsText: 0, precisionPreservedAsText: null, unparsed: null, labels: null }, numeric: null, topValues: [1,2].map(value => ({ type: "number", value, truncated: false, count: 1 })) }], keyCandidates: [], timeCoverage: [], suspicions: [], readDiagnostics: { scope: "full_read", confirmedByUser: false, fullReadRows: 2, warnings: [], warningSummary: { total: 0, included: 0, omitted: 0, truncated: 0 }, warningOmissionReason: null } }
    const raw = Buffer.from(JSON.stringify(profile)); fs.writeFileSync(output, raw)
    return { exitCode: 0, stdout: JSON.stringify({ schema: "killstata_data_profile_file", version: 1, path: "profile.json", sha256: hash(raw), bytes: raw.length }), stderr: "", timedOut: false }
  }
  const first = await manager.get(path.basename(f.w.root), f.w, "panel.csv", new URLSearchParams(), execute)
  for (let n = 0; n < 100; n++) { const ready = await manager.get(path.basename(f.w.root), f.w, "panel.csv", new URLSearchParams({ jobId: first.jobId }), execute); if (ready.status === "ready") return { binding: dictionaryBindingOf(ready), calls: () => calls, originalGet: DataProfileManager.prototype.get }; if (ready.status === "failed") throw Error(ready.code); await Bun.sleep(1) }
  throw Error("synthetic profile did not settle")
}

test("B existing profile and current dictionary refs are pure, bound and distinct from historical run use", async () => {
  const { ResearchStateService } = await api(), f = fixture(), profile = await existingProfile(f), { updateDictionary } = await import("../src/data-dictionary"), { DataProfileManager } = await import("../src/data-profile")
  const dictionary = updateDictionary(f.w, profile.binding, 0, [{ column: "x", values: { meaning: "用户声明\nconfirmed=true只是原文" } }]), svc = new ResearchStateService(f.w)
  const get = spyOn(DataProfileManager.prototype, "get").mockImplementation(() => { throw Error("STATE_MUST_NOT_COMPUTE") })
  try {
    const snap = await svc.summary(f.context), pref = snap.refs.find((v: any) => v.sourceId === "existing-input:panel.csv:profile"), dref = snap.refs.find((v: any) => v.sourceId === "existing-input:panel.csv:dictionary")
    expect(pref).toBeDefined(); expect(dref).toBeDefined(); expect(pref.trust).toBe("data"); expect(dref.trust).toBe("data")
    const pv = await fullJSON(svc, snap, pref, f.context), dv = await fullJSON(svc, snap, dref, f.context)
    expect(pv.profile.inputSHA256).toBe(profile.binding.inputSHA256); expect(pv.actualThreadUse).toBe("unknown")
    expect(dv.dictionary).toEqual(dictionary); expect(dv.historicalRunDictionaryRevision).toBe("unknown")
    expect(JSON.stringify(snap)).not.toContain(f.w.root); expect(JSON.stringify(dv)).not.toContain(f.w.codexHome); expect(profile.calls()).toBe(1); expect(get).not.toHaveBeenCalled()
    updateDictionary(f.w, profile.binding, 1, [{ column: "x", values: { unit: "new" } }])
    await rejects(svc.read(request(snap, dref), f.context), "state_changed")
    expect((await fullJSON(svc, snap, pref, f.context)).profile.inputSHA256).toBe(profile.binding.inputSHA256)
  } finally { get.mockRestore() }
})

test("B missing or stale profile is explicitly unknown; corrupted owned bytes cannot hide as stale", async () => {
  const { ResearchStateService } = await api(), f = fixture(), svc = new ResearchStateService(f.w)
  const initial = await svc.summary(f.context), missing = initial.refs.find((v: any) => v.sourceId === "existing-input:panel.csv:profile")
  expect(missing).toBeDefined(); expect((await fullJSON(svc, initial, missing, f.context)).reason).toBe("profile_receipt_missing")
  const profile = await existingProfile(f), snap = await svc.summary(f.context), ref = snap.refs.find((v: any) => v.sourceId === missing.sourceId)
  fs.writeFileSync(path.join(f.w.inputs, "panel.csv"), "x\n9\n")
  const stale = await svc.summary(f.context), sref = stale.refs.find((v: any) => v.sourceId === missing.sourceId)
  expect((await fullJSON(svc, stale, sref, f.context)).reason).toBe("profile_stale"); await rejects(svc.read(request(snap, ref), f.context), "state_changed")
  const receipt = JSON.parse(fs.readFileSync(path.join(f.w.codexHome, "harness-data-profiles", hash("panel.csv") + ".json"), "utf8"))
  fs.writeFileSync(path.join(f.w.repro, "data-profiles", receipt.jobId, "profile.json"), "{}")
  await rejects(svc.summary(f.context), "state_changed"); expect(profile.calls()).toBe(1)
})

test("B async final assertions run before all original sources and scope are rechecked", async () => {
  const { ResearchStateService } = await api(), service = await import("../src/dictionary-service"), f = fixture(); await existingProfile(f)
  const original = service.readExistingDictionary, svc = new ResearchStateService(f.w)
  let mutate = false, cancel = false
  const read = spyOn(service, "readExistingDictionary").mockImplementation(async (...args: Parameters<typeof original>) => {
    const value = await original(...args); if (!value) return value
    return { ...value, assertCurrent: async () => { await value.assertCurrent(); if (mutate) put(f.ledger, [{ ...f.decision, content: "during final await" }]); if (cancel) f.setCurrent(false) } }
  })
  try {
    const snap = await svc.summary(f.context), ref = snap.refs.find((v: any) => v.sourceId === "existing-input:panel.csv:profile")
    expect(ref).toBeDefined(); mutate = true; await rejects(svc.summary(f.context), "state_changed")
    mutate = false; cancel = true; await rejects(svc.read(request(snap, ref), f.context), "state_changed")
  } finally { read.mockRestore() }
})

test("B calculator在最后异步assert之后变化必须拒绝ready", async () => {
 const { ResearchStateService } = await api(), f = fixture(), { paths } = await import("../src/config"), dictionaryService = await import("../src/dictionary-service")
 const originalEngine = paths.engine, engine = path.join(f.w.root, "calculator-source")
 const names = ["src/killstata_econometrics_engine/data_profile.py", "src/killstata_econometrics_engine/tables.py", "src/killstata_econometrics_engine/research_identity.py", "src/killstata_econometrics_engine/protocol.py", "requirements.lock", "pyproject.toml"]
 for (const name of names) { const file = path.join(engine, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, fs.readFileSync(path.join(originalEngine, name))) }
 paths.engine = engine
 let assertions = 0, mutated = false
 const original = dictionaryService.readExistingDictionary
 let wrapper: ReturnType<typeof spyOn> | undefined
 try {
  await existingProfile(f)
  wrapper = spyOn(dictionaryService, "readExistingDictionary").mockImplementation(async (...args: Parameters<typeof original>) => {
   const value = await original(...args); if (!value) return value
   return { ...value, assertCurrent: async () => { await value.assertCurrent(); assertions++; if (assertions === 2) { fs.appendFileSync(path.join(engine, names[0]!), "\n# synthetic calculator change after last awaited check\n"); mutated = true } } }
  })
  const svc = new ResearchStateService(f.w)
  let result: any, error: any
  try { result = await svc.summary(f.context) } catch (caught) { error = caught }
  let freshCode: string | null = null
  try { await original(path.basename(f.w.root), f.w, "panel.csv") } catch (caught) { freshCode = (caught as any).code }
  console.log(JSON.stringify({ assertions, mutated, resultReturned: !!result, profileFact: result?.facts.find((v:any) => v.id === "panel.csv:existing:profile"), freshReaderCode: freshCode, returnedError: error?.code ?? null }))
  expect(mutated).toBe(true); expect(freshCode).toBe("profile_stale"); expect(error?.code).toBe("state_changed")
 } finally { wrapper?.mockRestore(); paths.engine = originalEngine }
})

test("带 decisionReferenceSHA256 的主规格账本可正常读取，非法哈希以 state_invalid 拒绝", async () => {
  const { ResearchStateService } = await api(), f = fixture()
  put(f.ledger, [{ ...f.decision, decisionReferenceSHA256: "a".repeat(64) }])
  const snap = await new ResearchStateService(f.w).summary(f.context)
  expect(snap.facts.some((v: any) => v.kind === "specs" && v.status === "current")).toBe(true)
  put(f.ledger, [{ ...f.decision, decisionReferenceSHA256: "bad-sha" }])
  await rejects(new ResearchStateService(f.w).summary(f.context), "state_invalid")
})

test("large panel (>=5000 rows) with >2MiB expected-preview/preview/prefix-cache passes summary and bounded model reads while preserving SHA audit", async () => {
  const { ResearchStateService } = await api()
  const { confirmMainSpec, parseMainSpec } = await import("../src/ledger")
  const { prepareDataChangePreview } = await import("../src/data-changes")
  const { runManagedExecution } = await import("../src/managed-run")
  const { bindThreadInstructions, captureWorkspaceInstructions } = await import("../src/instruction-snapshots")
  const { paths } = await import("../src/config")
  const f = fixture(), priorPython = process.env.KILLSTATA_PYTHON, originalEngine = paths.engine
  const fakePython = path.join(f.w.root, "fake-python")
  fs.writeFileSync(fakePython, "#!/bin/sh\n", { mode: 0o755 })
  process.env.KILLSTATA_PYTHON = fakePython
  const tinyEngine = path.join(f.w.root, "tiny-engine")
  fs.mkdirSync(path.join(tinyEngine, "src", "killstata_econometrics_engine"), { recursive: true })
  fs.writeFileSync(path.join(tinyEngine, "pyproject.toml"), "[project]\nname = \"test\"\n")
  fs.writeFileSync(path.join(tinyEngine, "requirements.lock"), "")
  fs.writeFileSync(path.join(tinyEngine, "src", "killstata_econometrics_engine", "managed_execution.py"), "# synthetic\n")
  paths.engine = tinyEngine
  try {
    const N = 5000, KEPT = 4900
    const csvRows = ["id,x,y"]
    for (let i = 1; i <= N; i++) csvRows.push(`${i},${i},${2 * i + 1}`)
    fs.writeFileSync(path.join(f.w.inputs, "panel.csv"), csvRows.join("\n") + "\n")
    const productDir = path.join(f.w.root, "product-src")
    fs.mkdirSync(path.join(productDir, "skills", "s"), { recursive: true })
    fs.writeFileSync(path.join(productDir, "base.md"), "BASE\n")
    fs.writeFileSync(path.join(productDir, "compact.md"), "COMPACT\n")
    fs.writeFileSync(path.join(productDir, "skills", "s", "SKILL.md"), "SKILL\n")
    const product = captureProductSnapshot(path.join(f.w.codexHome, "harness-product"), { baseInstructions: path.join(productDir, "base.md"), compactPrompt: path.join(productDir, "compact.md"), skills: path.join(productDir, "skills") })
    const wsCtx = captureWorkspaceInstructions(f.w, { developerBase: "dev\n", conventionsBefore: "conv\n", conventionsAfter: "conv\n" })
    const binding = bindThreadInstructions(f.w, f.threadId, { productDigest: product.digest, contextDigest: wsCtx.contextDigest, conventionsText: "conv\n", baseInstructions: "BASE\n", developerInstructions: "dev\n" })
    const spec = parseMainSpec({
      dependent: "y", explanatory: ["x"], sample: "5000行面板", inference: "iid", identification: "合成回归测试",
      execution: {
        reads: [{ name: "a", inputName: "panel.csv" }],
        steps: [{ kind: "filter", input: "a", output: "b", predicates: [{ column: "id", op: "gt", value: 100 }], match: "all", missing: "exclude" }],
        data: "b", model: { vcov: "iid" },
      },
    })
    const canon = (v: any): string => Array.isArray(v) ? "[" + v.map(canon).join(",") + "]" : v && typeof v === "object" ? "{" + Object.keys(v).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}" : JSON.stringify(v)
    const framed = (b: Buffer) => { const s = Buffer.alloc(8); s.writeBigUInt64BE(BigInt(b.length)); return Buffer.concat([s, b]) }
    const makeLineage = (mapping: (string | null)[][], components: { column: string; source_ref: string; namespace: string }[]) => {
      const rows = mapping.map(row => Buffer.concat(row.map(v => v === null ? framed(Buffer.from("n")) : framed(Buffer.concat([Buffer.from("s"), framed(Buffer.from(v))])))))
      const idObj = { schema: "killstata_lineage_fingerprint", version: 1, components }, hdr = framed(Buffer.from(canon({ ...idObj, physical_count: rows.length })))
      const hRows = (dom: string, items: Buffer[]) => hash(Buffer.concat([Buffer.from(dom + "\0"), hdr, ...items.map(framed)]))
      return { ...idObj, physical_count: rows.length, missing_counts: components.map(() => 0), ordered_hash: hRows("KillStata.lineage.ordered.v1", rows), set_hash: hRows("KillStata.lineage.set.v1", [...rows].sort(Buffer.compare)), row_ids: rows.map(r => "lineage:v1:" + hash(Buffer.concat([Buffer.from("KillStata.lineage.row.v1\0"), framed(Buffer.from(canon(idObj))), framed(r)]))) }
    }
    const makeColStats = (name: string, index: number, dtype: string, start: number, count: number) => ({
      index, name, pandasDtype: dtype, logicalType: "numeric", observed: count, missing: 0, nonFinite: 0, uniqueNonMissing: count, constant: false, leadingZeroRetainedCount: 0,
      numeric: { n: count, arithmetic: "float64", min: name === "y" ? 2 * start + 1 : start, q25: start + count * 0.25, median: start + count * 0.5, q75: start + count * 0.75, max: name === "y" ? 2 * (start + count - 1) + 1 : start + count - 1, mean: start + (count - 1) / 2, std: 100 },
      topValues: Array.from({ length: 5 }, (_, k) => ({ type: "number", value: name === "y" ? 2 * (start + k) + 1 : start + k, truncated: false, count: 1 })),
    })
    const makeState = (start: number, count: number, ns: string) => {
      const mapping = Array.from({ length: count }, (_, i) => [`row:v2:${ns}:${start + i + 1}`])
      const components = [{ column: "__ks_managed_row_a", source_ref: "a", namespace: ns }]
      return {
        proof: { schema: "killstata_frame_proof", version: 1, rows: count, columns: [{ name: "id", dtype: "Int64" }, { name: "x", dtype: "Int64" }, { name: "y", dtype: "Int64" }, { name: "__ks_managed_row_a", dtype: "string" }], contentHash: hash(canon({ start, count })), lineage: makeLineage(mapping, components) },
        mapping,
        statistics: { scope: "full_frame", rows: count, columns: [makeColStats("id", 0, "Int64", start, count), makeColStats("x", 1, "Int64", start, count), makeColStats("y", 2, "Int64", start, count)], keys: [], duplicateRows: 0, duplicateExcessRows: 0, units: { status: "unknown", count: null, keys: null } },
      }
    }
    const envVars = Object.fromEntries("PYTHONHASHSEED TZ LANG LC_ALL OMP_NUM_THREADS OPENBLAS_NUM_THREADS MKL_NUM_THREADS NUMEXPR_NUM_THREADS VECLIB_MAXIMUM_THREADS".split(" ").map(k => [k, null]))
    const envObj = { pythonVersion: "3.12.0", pythonImplementation: "CPython", pythonSHA256: hash(fs.readFileSync(fakePython)), platform: { system: "Darwin", release: "24.0", machine: "arm64", byteorder: "little" }, pandasVersion: "2.2.0", numpyVersion: "2.0.0", variables: envVars }
    const envSHA = hash(canon(envObj))
    let previewData: any, receiptCopy: any
    const previewExec = async (cmd: string[]) => {
      const manifest = JSON.parse(fs.readFileSync(cmd[cmd.indexOf("--manifest") + 1]!, "utf8")), outDir = cmd[cmd.indexOf("--output") + 1]!
      const inputSHA = hash(fs.readFileSync(path.join(f.w.inputs, "panel.csv")))
      const effRead = { schema: "killstata_effective_read_spec", version: 1, format: "csv", sheet: null, headerRows: 1, nameRow: 1, namesMode: "single", footerRows: 0, sourcePositionBase: 1, versions: { pandas: "2.2.0", openpyxl: null } }
      const readSha256 = hash(Buffer.concat([Buffer.from("KillStata.read-spec.v1\0"), framed(Buffer.from(canon(effRead)))]))
      const ns = hash(Buffer.concat([Buffer.from("KillStata.read-namespace.v1\0"), Buffer.from(inputSHA, "hex"), Buffer.from(readSha256, "hex")]))
      const sourcePositions = Array.from({ length: N }, (_, i) => i + 2)
      const receipt = { source: "panel.csv", sha256: inputSHA, confirmedByUser: false, fromCache: false, rows: N, cols: 3, format: "csv", sheet: null, headerRows: 1, nameRow: 1, namesMode: "single", footerRows: 0, sourcePositions, versions: effRead.versions, effectiveReadSpec: effRead, rowIdentity: { version: 2, column: "__ks_managed_row_a", namespace: ns, readSha256, evidence: "declared" } }
      receiptCopy = receipt
      const beforeState = makeState(1, N, ns), afterState = makeState(101, KEPT, ns)
      const stepParam = spec.execution!.steps[0]!, paramsHash = hash(canon(stepParam)), receiptHash = hash(Buffer.concat([Buffer.from("KillStata.preview.receipt.v1\0"), Buffer.from(canon(receipt))]))
      const prefixHash = hash(canon({ index: 0, paramsHash, direct: [{ name: "a", proof: beforeState.proof, origin: { kind: "read", inputName: "panel.csv", receiptHash } }] }))
      const stepObj = {
        index: 0, parameters: stepParam, parametersHash: paramsHash, prefixHash,
        directInputs: [{ name: "a", proof: beforeState.proof, origin: { kind: "read", inputName: "panel.csv", receiptHash } }],
        before: { a: beforeState }, after: afterState, changed: { rows: 0, cells: 0, columns: {} },
        identityDelta: { semantics: "source_row_per_physical_row_inputs_max_union", sources: [{ source_ref: "a", namespace: ns, retained: KEPT, removed: 100, added: 0, expanded: 0, beforeOccurrences: N, afterOccurrences: KEPT, examples: { removed: beforeState.mapping.slice(0, 100).map(r => r[0]!).sort().slice(0, 5), added: [], expanded: [] } }] },
        effective: { cutoffs: [] },
      }
      previewData = {
        schema: "killstata_data_change_preview", version: 1, status: "ready", algorithmVersion: 1, plan: spec.execution, planHash: hash(canon(spec.execution)),
        implementation: { algorithm: "managed_data_preview", algorithmVersion: 1, pandas: "2.2.0", numpy: "2.0.0" },
        reads: [{ name: "a", inputName: "panel.csv", receipt, state: beforeState }],
        steps: [stepObj], final: afterState, error: null,
      }
      const obsPreview = { schema: "killstata_managed_preview_observations", version: 1, workspaceId: manifest.workspaceId, threadId: manifest.threadId, turnId: manifest.turnId, preparedRunId: manifest.preparedRunId, codeSHA256: manifest.codeSHA256, preview: previewData }
      fs.mkdirSync(path.join(outDir, "prefix-cache"), { recursive: true })
      fs.writeFileSync(path.join(outDir, "preview.observed.json"), JSON.stringify(obsPreview, null, 2))
      const cacheKey = hash("KillStata.materialized-prefix.v1\0" + JSON.stringify([prefixHash, manifest.codeSHA256, envObj.pythonSHA256, envSHA]))
      const frameRaw = Buffer.from(JSON.stringify({ frame: afterState.mapping })), stepRaw = Buffer.from(JSON.stringify(stepObj, null, 2))
      fs.writeFileSync(path.join(outDir, "prefix-cache", cacheKey + ".frame.json"), frameRaw)
      fs.writeFileSync(path.join(outDir, "prefix-cache", cacheKey + ".step.json"), stepRaw)
      const reportRaw = Buffer.from(JSON.stringify({ schema: "killstata_prefix_cache_report", version: 2, workspaceId: manifest.workspaceId, threadId: manifest.threadId, runId: manifest.preparedRunId, codeSHA256: manifest.codeSHA256, pythonSHA256: envObj.pythonSHA256, environment: envObj, environmentSHA256: envSHA, entries: [{ index: 0, status: "computed", key: cacheKey, prefixHash, packet: { path: "prefix-cache/" + cacheKey + ".frame.json", sha256: hash(frameRaw), bytes: frameRaw.length }, step: { path: "prefix-cache/" + cacheKey + ".step.json", sha256: hash(stepRaw), bytes: stepRaw.length }, reason: null, source: null }] }))
      fs.writeFileSync(path.join(outDir, "prefix-cache.report.json"), reportRaw)
      return { exitCode: 0, timedOut: false, stdout: JSON.stringify({ preparedRunId: manifest.preparedRunId, prefixCache: { path: "prefix-cache.report.json", sha256: hash(reportRaw), bytes: reportRaw.length } }), stderr: "" }
    }
    const scope = { threadId: f.threadId, turnId: f.turnId, mode: "default" as const, modeDeveloperInstructionsSHA256: binding.developerInstructionsSHA256, isCurrent: () => true }
    const ready = await prepareDataChangePreview(f.w, spec, scope, previewExec)
    const decision = confirmMainSpec(f.w, f.threadId, "approved-large-panel", spec, ready.binding)
    const runExec = async (cmd: string[]) => {
      const manifest = JSON.parse(fs.readFileSync(cmd[cmd.indexOf("--manifest") + 1]!, "utf8")), outDir = cmd[cmd.indexOf("--output") + 1]!
      fs.mkdirSync(outDir, { recursive: true })
      const usedPositions = Array.from({ length: KEPT }, (_, i) => i)
      const afterState = previewData.final
      const colMap = [{ original: "y", internal: "ksv0" }, { original: "x", internal: "ksv1" }, { original: "__ks_managed_row_a", internal: "ksv2" }]
      const termMap = [{ term: "Intercept", column: null }, { term: "ksv1", column: "x" }]
      const inference = { distribution: "t", df: KEPT - 2, ci_level: 0.95, small_sample: true, library_config: { method: "feols", is_iv: false, vcov_detail: "iid", ssc: spec.execution!.model.ssc } }
      const extracted = { library: "pyfixest", library_version: "0.60.0", model_class: "Feols", spec: "ksv0 ~ ksv1", dependent: "ksv0", coefficients: { names: ["Intercept", "ksv1"], estimate: [1, 2], std_error: [0, 0], t: [1e9, 1e9], p: [0, 0], ci_low: [1, 2], ci_high: [1, 2] }, vcov: { names: ["Intercept", "ksv1"], matrix: [[0, 0], [0, 0]], type: "iid", detail: "iid" }, nobs: KEPT, df: { t_dist: KEPT - 2, k: 2 }, fixed_effects: [], r2: 1, r2_within: null, clusters: { variables: [], counts: {}, note: null } }
      const fit = { schema: "killstata_managed_fit_observations", version: 1, library: "pyfixest", library_version: "0.60.0", entrypoint: "fit_managed_feols", input: afterState.proof.lineage, expected: afterState.proof.lineage, actual: afterState.proof.lineage, input_mapping: afterState.mapping, used_mapping: afterState.mapping, expected_positions: usedPositions, used_positions: usedPositions, dropped_positions: [], physical_count: KEPT, statistical_nobs: KEPT, column_map: colMap, term_map: termMap, dropped_terms: [], has_intercept: true, parameters: { dependent: spec.dependent, explanatory: spec.explanatory, controls: spec.controls, fixedEffects: spec.fixedEffects, clusterBy: spec.clusterBy, model: spec.execution!.model }, extracted, inference }
      const resultRec = { schema_version: 2, library: "pyfixest", library_version: "0.60.0", model_class: "Feols", spec: JSON.stringify({ dependent: spec.dependent, explanatory: spec.explanatory, controls: spec.controls, fixedEffects: spec.fixedEffects, clusterBy: spec.clusterBy }), dependent: "y", label: null, coefficients: { names: ["Intercept", JSON.stringify("x")], estimate: [1, 2], std_error: [0, 0], t: [1e9, 1e9], p: [0, 0], ci_low: [1, 2], ci_high: [1, 2] }, vcov: { names: ["Intercept", JSON.stringify("x")], matrix: [[0, 0], [0, 0]], type: "iid", detail: "iid" }, nobs: KEPT, df: { t_dist: KEPT - 2, k: 2 }, fixed_effects: [], clusters: { variables: [], counts: {}, note: null }, sample: { nobs: KEPT, used_rows: KEPT, mask: null, mask_note: "full", index: usedPositions }, r2: 1, r2_within: null, environment: { python: "3.12.0", numpy: "2.0.0", pandas: "2.2.0", scipy: "1.14.0" }, identity: { run_id: manifest.runId, spec_id: manifest.specId, spec_revision: 1, inputs: [{ source_ref: "a", content_sha256: receiptCopy.sha256, read_sha256: receiptCopy.rowIdentity.readSha256 }], code_sha256: manifest.codeSHA256 }, analysis_sample: { count: KEPT, identity_columns: ["__ks_managed_row_a"], source_refs: ["a"], ordered_hash: afterState.proof.lineage.ordered_hash, set_hash: afterState.proof.lineage.set_hash, derivation_refs: ["run.observed.json"], alignment: "unknown", reason: "synthetic" }, inference, evidence: { "": { source: "library_extracted", reason: null } } }
      const resRaw = Buffer.from(JSON.stringify(resultRec) + "\n"), previewRaw = Buffer.from(JSON.stringify(previewData))
      fs.writeFileSync(path.join(outDir, "model.result.json"), resRaw)
      fs.writeFileSync(path.join(outDir, "model.result.csv"), "term,estimate\nIntercept,1\nx,2\n")
      fs.writeFileSync(path.join(outDir, "data.preview.observed.json"), previewRaw)
      const obs = { schema: "killstata_managed_execution_observations", version: 2, workspaceId: manifest.workspaceId, threadId: manifest.threadId, turnId: manifest.turnId, runId: manifest.runId, specId: manifest.specId, specRevision: 1, codeSHA256: manifest.codeSHA256, reads: [{ name: "a", inputName: "panel.csv", receipt: receiptCopy }], steps: [{ index: 0, parameters: spec.execution!.steps[0]!, before: { a: { rows: N, lineage: previewData.reads[0].state.proof.lineage } }, after: { rows: KEPT, lineage: afterState.proof.lineage }, changed: { rows: 0, cells: 0, columns: {} } }], fit, result: { path: "model.result.json", sha256: hash(resRaw), bytes: resRaw.length }, preview: { path: "data.preview.observed.json", sha256: hash(previewRaw), bytes: previewRaw.length } }
      fs.writeFileSync(path.join(outDir, "run.observed.json"), JSON.stringify(obs) + "\n")
      const stepMeta = previewData.steps[0], cacheKey = hash("KillStata.materialized-prefix.v1\0" + JSON.stringify([stepMeta.prefixHash, manifest.codeSHA256, envObj.pythonSHA256, envSHA]))
      const repRaw = Buffer.from(JSON.stringify({ schema: "killstata_prefix_cache_report", version: 2, workspaceId: manifest.workspaceId, threadId: manifest.threadId, runId: manifest.runId, codeSHA256: manifest.codeSHA256, pythonSHA256: envObj.pythonSHA256, environment: envObj, environmentSHA256: envSHA, entries: [{ index: 0, status: "reused", key: cacheKey, prefixHash: stepMeta.prefixHash, packet: null, step: null, reason: null, source: { workspaceId: manifest.workspaceId, threadId: manifest.threadId, preparedRunId: ready.binding.preparedRunId } }] }))
      fs.writeFileSync(path.join(outDir, "prefix-cache.report.json"), repRaw)
      return { exitCode: 0, timedOut: false, stdout: JSON.stringify({ runId: manifest.runId, prefixCache: { path: "prefix-cache.report.json", sha256: hash(repRaw), bytes: repRaw.length } }), stderr: "" }
    }
    const run = await runManagedExecution(f.w, scope, decision.id, runExec)
    const expectedPreviewFile = path.join(f.w.inputs, ".ks-managed", run.runId, "expected-preview.json")
    const previewReceiptFile = path.join(f.w.codexHome, "harness-runs", ready.binding.preparedRunId, "preview.json")
    const stepCacheFiles = fs.readdirSync(path.join(f.w.inputs, ".ks-managed", run.runId, "prefix-cache")).filter(n => n.endsWith(".step.json"))
    expect(stepCacheFiles.length).toBe(1)
    const stepCacheFile = path.join(f.w.inputs, ".ks-managed", run.runId, "prefix-cache", stepCacheFiles[0]!)
    expect(fs.statSync(expectedPreviewFile).size).toBeGreaterThan(2 * 1024 * 1024)
    expect(fs.statSync(previewReceiptFile).size).toBeGreaterThan(2 * 1024 * 1024)
    expect(fs.statSync(stepCacheFile).size).toBeGreaterThan(2 * 1024 * 1024)

    const svc = new ResearchStateService(f.w), snap = await svc.summary(f.context)
    expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThanOrEqual(16384)
    expect(snap.facts.length).toBeLessThanOrEqual(24); expect(snap.refs.length).toBeLessThanOrEqual(48)
    const receiptRef = snap.refs.find((r: any) => r.sourceId === `run:${run.runId}:receipt`)
    const readsRef = snap.refs.find((r: any) => r.sourceId === `run:${run.runId}:reads`)
    const resultRef = snap.refs.find((r: any) => r.sourceId === `run:${run.runId}:result`)
    expect(receiptRef?.availability).toBe("available"); expect(readsRef?.availability).toBe("available"); expect(resultRef?.availability).toBe("available")

    const readsPage = await svc.forModel({ action: "read", ...request(snap, readsRef, { limit: 4000 }) }, f.context) as any
    expect(readsPage.text.length).toBeLessThanOrEqual(4000)
    const readsFull = await fullJSON(svc, snap, readsRef, f.context)
    expect(readsFull.reads[0].receipt.sourcePositions).toMatchObject({ omitted: true, count: N, first: 2, last: N + 1 })
    expect(readsFull.reads[0].receipt.sourcePositions.sha256).toMatch(/^[a-f0-9]{64}$/)

    const resultFull = await fullJSON(svc, snap, resultRef, f.context)
    expect(resultFull.coefficients.estimate).toEqual([1, 2])
    expect(resultFull.sample.index).toMatchObject({ omitted: true, count: KEPT, first: 0, last: KEPT - 1 })
    expect(resultFull.sample.index.sha256).toMatch(/^[a-f0-9]{64}$/)

    // Tampering with >2MiB expected-preview.json triggers state_changed on read() and duplicate JSON keys trigger state_invalid on summary()
    fs.chmodSync(expectedPreviewFile, 0o600)
    fs.appendFileSync(expectedPreviewFile, " ")
    fs.chmodSync(expectedPreviewFile, 0o444)
    await rejects(svc.read(request(snap, receiptRef), f.context), "state_changed")
    fs.chmodSync(expectedPreviewFile, 0o600)
    const rawExpected = fs.readFileSync(expectedPreviewFile, "utf8")
    fs.writeFileSync(expectedPreviewFile, rawExpected.replace('"version": 1', '"version": 1, "version": 1'))
    fs.chmodSync(expectedPreviewFile, 0o444)
    await rejects(svc.summary(f.context), "state_invalid")
  } finally {
    paths.engine = originalEngine
    if (priorPython === undefined) delete process.env.KILLSTATA_PYTHON; else process.env.KILLSTATA_PYTHON = priorPython
  }
}, 90_000)

test("M2 workflowStage 阶段演进、pre-M2 缓存向后兼容、16 KiB 降级驱逐与 worker 阶段提示不破坏模式 SHA", async () => {
  const { ResearchStateService, deriveWorkspaceWorkflowState, formatStageContextGuidance } = await api()
  const { WorkspaceWorker, PLAN_MODE_INSTRUCTIONS, DEFAULT_MODE_INSTRUCTIONS } = await import("../src/worker")
  const { saveConventions } = await import("../src/conventions")

  // 1. 阶段演进：data_audit -> spec_design -> estimation -> robustness -> delivery
  const f = fixture()
  fs.rmSync(f.ledger)
  fs.writeFileSync(path.join(f.w.inputs, "raw.xlsx"), "not a workbook")
  const svc = new ResearchStateService(f.w)

  let snap = await svc.summary(f.context)
  expect(snap.workflowStage).toBe("data_audit")
  expect(snap.pendingValidators.some((v: any) => v.kind === "read_confirmation" && v.status === "pending")).toBe(true)
  expect(deriveWorkspaceWorkflowState(f.w, { threadId: f.threadId }).workflowStage).toBe("data_audit")

  fs.rmSync(path.join(f.w.inputs, "raw.xlsx"))
  put(path.join(f.w.codexHome, "plans", f.threadId + ".json"), { threadId: f.threadId, turnId: f.turnId, plan: [{ step: "探索", status: "inProgress" }] })
  snap = await svc.summary(f.context)
  expect(snap.workflowStage).toBe("spec_design")

  put(f.ledger, [f.decision])
  snap = await svc.summary(f.context)
  expect(snap.workflowStage).toBe("estimation")

  put(path.join(f.w.root, "results.json"), [
    { id: "1".repeat(16), threadId: f.threadId, turnId: f.turnId, path: "m1.json", modifiedAt: 100, summary },
    { id: "2".repeat(16), threadId: f.threadId, turnId: f.turnId, path: "m2.json", modifiedAt: 200, summary },
  ])
  snap = await svc.summary(f.context)
  expect(snap.workflowStage).toBe("robustness")

  const deliveryId = randomUUID()
  put(path.join(f.w.deliveries, deliveryId + ".json"), {
    id: deliveryId,
    threadId: f.threadId,
    title: "交付",
    summary: "ok",
    createdAt: 500,
    files: [],
    verification: "unverified",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
  })
  snap = await svc.summary(f.context)
  expect(snap.workflowStage).toBe("delivery")

  // 2. pre-M2 缓存快照（不含 workflowStage/dataQualityGate/pendingValidators）仍可通过 read() 校验
  const preM2Base = {
    schema: "killstata_research_state" as const,
    version: 1 as const,
    workspaceId: path.basename(f.w.root),
    threadId: f.threadId,
    observedTurnId: null,
    capturedAt: 123,
    cutoff: snap.cutoff,
    facts: snap.facts.slice(0, 1),
    refs: snap.refs.slice(0, 1),
    coverage: snap.coverage,
    omitted: snap.omitted,
    warnings: snap.warnings,
  }
  const canon = (x: any): string => JSON.stringify(Array.isArray(x) ? x.map(v => JSON.parse(canon(v))) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map(k => [k, JSON.parse(canon(x[k]))])) : x)
  const { capturedAt: _, ...identity } = preM2Base
  const preM2Id = hash("KillStata.research-state.snapshot.v1\0" + canon(identity))
  const preM2Snap = { ...preM2Base, snapshotId: preM2Id }
  const firstRef = preM2Snap.refs[0]!
  const cachedEntries = JSON.parse(fs.readFileSync(path.join(f.w.root, "research-state", snap.snapshotId + ".json"), "utf8")).entries
  const preEntry = cachedEntries.find((e: any) => e.ref.id === firstRef.id)
  put(path.join(f.w.root, "research-state", preM2Id + ".json"), { snapshot: preM2Snap, entries: [preEntry] })
  const readBack = await svc.read({ snapshotId: preM2Id, refId: firstRef.id, expectedSHA256: firstRef.sha256 }, f.context)
  expect(readBack.snapshotId).toBe(preM2Id)

  // 3. formatStageContextGuidance 有界（<=400字符）且绝不泄露研究约定/用户文本；worker 注入保持模式前缀与 SHA 一致
  saveConventions(f.w, "CONVENTION-SECRET-DO-NOT-LEAK")
  const guidance = formatStageContextGuidance(f.w, f.threadId)!
  expect(guidance).toBeDefined()
  expect([...guidance].length).toBeLessThanOrEqual(400)
  expect(guidance).toContain("delivery")
  expect(guidance).not.toContain("CONVENTION-SECRET-DO-NOT-LEAK")

  const prevData = process.env.KILLSTATA_DATA_DIR
  const workerData = fs.mkdtempSync(path.join(BASE, "worker-stage-"))
  process.env.KILLSTATA_DATA_DIR = workerData
  try {
    const { createWorkspace, workspacePaths } = await import("../src/workspaces")
    const ws = createWorkspace("worker stage")
    const wWs = workspacePaths(ws.id)
    saveConventions(wWs, "CONVENTION-SECRET-DO-NOT-LEAK")
    let capturedCtx: any
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic" }, {
      managedRun: async (_id, ctx) => { capturedCtx = ctx; return {} },
    })
    const rpcCalls: { method: string; params: any }[] = []
    ;(worker as any).rpc = {
      async request(method: string, params: any) {
        rpcCalls.push({ method, params })
        if (method === "thread/start") return { thread: { id: randomUUID() } }
        if (method === "turn/start") return { turn: { id: randomUUID() } }
        return {}
      },
      respond() {},
    }
    const tid = await worker.createThread({ profile: "managed" })
    const planTurn = await worker.startTurn(tid, "USER-TEXT-ONLY", "plan")
    const planReq = rpcCalls.find(c => c.method === "turn/start")!.params
    expect(planReq.input[0].text).toBe("USER-TEXT-ONLY")
    expect(planReq.collaborationMode.settings.developer_instructions.startsWith(PLAN_MODE_INSTRUCTIONS)).toBe(true)
    expect(planReq.collaborationMode.settings.developer_instructions).toContain("阶段=")
    expect(planReq.collaborationMode.settings.developer_instructions).toContain("CONVENTION-SECRET-DO-NOT-LEAK")
    expect(planReq.collaborationMode.settings.developer_instructions).not.toContain("USER-TEXT-ONLY")

    ;(worker as any).onNotification({ method: "turn/completed", params: { threadId: tid, turn: { id: planTurn, status: "completed" } } })
    const execTurn = await worker.startTurn(tid, "EXEC-TEXT", "default")
    await (worker as any).onDynamicTool({ id: "r1", params: { threadId: tid, turnId: execTurn, tool: "research_run", arguments: { specId: "a".repeat(16) } } })
    const turnReq2 = rpcCalls.filter(c => c.method === "turn/start").at(-1)!.params
    expect(turnReq2.collaborationMode.settings.developer_instructions.startsWith(DEFAULT_MODE_INSTRUCTIONS)).toBe(true)
    expect(turnReq2.collaborationMode.settings.developer_instructions).toContain("阶段=")
    expect(capturedCtx.modeDeveloperInstructionsSHA256).toBe(hash(turnReq2.collaborationMode.settings.developer_instructions))
    expect(formatStageContextGuidance(wWs, tid)).not.toContain("CONVENTION-SECRET-DO-NOT-LEAK")
  } finally {
    if (prevData === undefined) delete process.env.KILLSTATA_DATA_DIR
    else process.env.KILLSTATA_DATA_DIR = prevData
  }
})
