import { afterEach, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createWorkspace } from "../src/workspaces"
import { WorkspaceWorker, type DataChangePreviewToolHandler } from "../src/worker"
import { CONFIRM_LABEL, parseMainSpec, readLedger, specCard } from "../src/ledger"
import { assertManagedApprovalCurrent, captureManagedApproval } from "../src/managed-approval"
import type { DataChangePreviewReceipt } from "../src/data-changes"
import { managedMergePreview } from "../src/data-change-card"

const original = process.env.KILLSTATA_DATA_DIR
afterEach(() => { if (original === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = original })
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const spec = () => parseMainSpec({ dependent: "y", explanatory: ["x"], controls: [], fixedEffects: [], clusterBy: [], sample: "all", inference: "iid", identification: "association", execution: {
  reads: [{ name: "a", inputName: "data.csv" }], steps: [{ kind: "unit", input: "a", output: "b", column: "x", factor: .001, from: "千", to: "一" },
    { kind: "unit", input: "b", output: "c", column: "x", factor: 2, from: "一", to: "二" }], data: "c", model: { vcov: "iid" } } })
function state(rows = 2): any {
  return { proof: { rows, contentHash: "a".repeat(64) }, statistics: { rows, duplicateRows: 0, duplicateExcessRows: 0, units: { status: "unknown", count: null, keys: null }, keys: [], columns: [
    { name: "x", missing: 0, numeric: { arithmetic: "float64", min: 1, q25: 2, median: 3, q75: 4, max: 5, mean: 3, std: 1 } }] } }
}
function preview(s = spec()): any {
  return { schema: "killstata_data_change_preview", version: 1, status: "ready", plan: s.execution, reads: [{ name: "a", inputName: "data.csv", receipt: { rowIdentity: { readSha256: "r".repeat(64) } }, state: state() }],
    steps: s.execution!.steps.map((parameters, index) => ({ index, parameters, prefixHash: hash(parameters), before: { [parameters.kind === "merge" ? parameters.left : parameters.input]: state() }, after: state(), changed: { rows: 2, cells: 2 },
      identityDelta: { sources: [{ source_ref: "a", retained: 2, removed: 0, added: 0, expanded: 0, examples: { removed: [], added: [], expanded: [] } }] }, effective: { cutoffs: [] } })), final: state(), error: null }
}
async function fixture(options: { missing?: boolean; mode?: "default" | "plan"; probe?: boolean } = {}) {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/worker-preview-"))
  const receipts = new Map<string, DataChangePreviewReceipt>(), calls: any[] = [], replies: any[] = [], events: any[] = []
  let worker: WorkspaceWorker, gate: Promise<void> | undefined, mutate: ((r: any) => void) | undefined, prepares = 0, currents = 0
  const handler: DataChangePreviewToolHandler = {
    async prepare(s, context, exec) {
      prepares++; expect(context.isCurrent()).toBe(true)
      const binding = captureManagedApproval(worker.paths, context.threadId, s.execution!.reads), prepared = assertManagedApprovalCurrent(worker.paths, context.threadId, s, binding), observed = preview(s)
      const receipt = { schema: "killstata_data_change_preview_receipt", version: 1, status: "ready", workspaceId: worker.id, workspaceRoot: worker.paths.root, threadId: context.threadId, turnId: context.turnId, preparedRunId: binding.preparedRunId,
        spec: s, binding, prepared, code: { schema: "killstata_managed_code", version: 1, status: "code_prepared", workspaceId: worker.id, workspaceRoot: worker.paths.root, runId: binding.preparedRunId, digest: "c".repeat(64), files: [] }, python: { executable: "/fixed/python", realpath: "/fixed/python", sha256: "d".repeat(64) }, executionSHA256: "e".repeat(64), observed: { sha256: "f".repeat(64), bytes: 1 }, previewDigest: hash([s, prepared.inputs]), preview: observed } as DataChangePreviewReceipt
      receipts.set(binding.preparedRunId, receipt)
      if (gate) await gate
      mutate?.(receipt)
      await exec(["fixed-preview"], worker.paths.repro, {}, 100)
      return { binding, receipt, preview: observed }
    },
    current(s, context, id) { currents++; if (!context.isCurrent()) throw new Error("ended"); const r = receipts.get(id); if (!r) throw new Error("missing receipt"); assertManagedApprovalCurrent(worker.paths, context.threadId, s, r.binding); return r }
  }
  worker = new WorkspaceWorker(options.probe ? randomUUID() : createWorkspace("纯预览入口").id, { url: "http://127.0.0.1:1/v1", token: "fake", modelId: "synthetic", expectedCodexVersion: "0.166.0" }, { ...(!options.missing ? { dataChanges: handler } : {}), ...(options.probe ? { purpose: "probe" as const } : {}) } as any)
  const rpc = { async request(method: string, params: any) { calls.push({ method, params }); if (method === "thread/start") return { thread: { id: randomUUID() } }; if (method === "turn/start") return { turn: { id: randomUUID() } }; return { exitCode: 0, stdout: "", stderr: "" } }, respond(id: unknown, body: any) { replies.push({ id, body }) } }
  ;(worker as any).rpc = rpc
  worker.subscribe(event => events.push(event))
  const thread = await worker.createThread(options.probe ? {} : { profile: "managed" }), turn = await worker.startTurn(thread, "synthetic", options.mode)
  writeFileSync(path.join(worker.paths.inputs, "data.csv"), "id,x,y\n1,2,3\n2,4,5\n")
  const call = (id: string | number = "original-spec-request", args: unknown = spec(), threadId = thread, turnId = turn) => (worker as any).onDynamicTool({ id, method: "item/tool/call", params: { tool: "research_spec", threadId, turnId, arguments: args } })
  return { worker, thread, turn, rpc, replies, calls, events, receipts, call, handler, get prepares() { return prepares }, get currents() { return currents }, setGate(value: Promise<void>) { gate = value }, setMutate(fn: typeof mutate) { mutate = fn },
    answer(value = CONFIRM_LABEL) { worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: [value] } }) } }
}
const result = (f: Awaited<ReturnType<typeof fixture>>) => JSON.parse(f.replies.at(-1)!.body.contentItems[0].text)

test("确认与复用回传同一有界合并证据，拒绝不回传，避免读取全部输入", async () => {
  const f = await fixture(), input = "second.csv"
  writeFileSync(path.join(f.worker.paths.inputs, input), "id,x\n1,2\n2,4\n3,6\n")
  const s = spec()
  s.execution!.reads.push({ name: "b", inputName: input })
  const columns = ["id"], step = { kind: "merge" as const, left: "a", right: "b", output: "m", leftOn: columns, rightOn: columns, relationship: "one_to_one" as const, how: "inner" as const, suffixes: ["", "_right"] as [string, string] }
  s.execution!.steps = [step]; s.execution!.data = "m"
  const ns = "f".repeat(64), audit = { columns, nullKeyRows: 0, duplicateRows: 0, distinctNonNullKeys: 2, fullTableUnique: true, examples: [{ values: ["PRIVATE_CELL_CANARY"] }] }
  f.setMutate(receipt => {
    const p = receipt.preview, left = state(2), right = state(3)
    left.statistics.keys = [audit]; right.statistics.keys = [{ ...audit, distinctNonNullKeys: 3 }]
    Object.assign(p.steps[0], { before: { a: left, b: right }, identityDelta: { sources: [
      { source_ref: "a", namespace: ns, removed: 0, examples: { removed: [] } },
      { source_ref: "b", namespace: ns, removed: 1, examples: { removed: [`row:v2:${ns}:4`] } },
    ] } })
  })
  await f.call("reject", s); f.answer("需要修改")
  expect(result(f)).not.toHaveProperty("mergePreview"); expect(readLedger(f.worker.paths, f.thread)).toHaveLength(0)
  await f.call("approve", s); f.answer()
  const first = result(f)
  expect(first).toMatchObject({ confirmed: true, mergePreview: { schema: "killstata_managed_merge_preview", version: 1, omittedSteps: 0, steps: [{
    step: 1, how: "inner", relationship: "one_to_one", left: { name: "a", rows: 2, nullKeyRows: 0, duplicateKeyRows: 0, distinctNonNullKeys: 2, unique: true },
    right: { name: "b", rows: 3, nullKeyRows: 0, duplicateKeyRows: 0, distinctNonNullKeys: 3, unique: true }, outputRows: 2,
    sourceRows: [{ name: "a", removed: 0, positions: [], omittedPositions: 0 }, { name: "b", removed: 1, positions: ["4"], omittedPositions: 0 }], omittedSources: 0,
  }] } })
  expect(JSON.stringify(first.mergePreview)).not.toContain("PRIVATE_CELL_CANARY")
  expect(JSON.stringify(first.mergePreview)).not.toContain(ns)
  await f.call("reuse", s)
  expect(result(f).mergePreview).toEqual(first.mergePreview)
  expect(result(f).specId).toEqual(first.specId); expect(readLedger(f.worker.paths, f.thread)).toHaveLength(1)
}, 30_000)

test("合并摘要只展示有界来源坐标，缺键统计保持未知", () => {
  const ns = "a".repeat(64), merge = { parameters: { kind: "merge", left: "l", right: "r", leftOn: ["id"], rightOn: ["id"], how: "outer", relationship: "many_to_many" },
    before: { l: state(4), r: state(5) }, after: state(7), identityDelta: { sources: Array.from({ length: 7 }, (_, i) => ({
      source_ref: `source${i}`, namespace: ns, removed: 6, examples: { removed: [`row:v2:${ns}:2`, `row:v2:${ns}:3`, `row:v2:${ns}:4`] },
    })) } }
  const value = managedMergePreview({ steps: Array.from({ length: 10 }, (_, index) => ({ ...merge, index })) })!
  expect(value.steps).toHaveLength(4); expect(value.omittedSteps).toBe(6)
  for (const row of value.steps) {
    expect(row.left).toEqual({ name: "l", rows: 4, nullKeyRows: null, duplicateKeyRows: null, distinctNonNullKeys: null, unique: null })
    expect(row.outputRows).toBe(7); expect(row.omittedSources).toBe(3); expect(row.sourceRows).toHaveLength(4)
    expect(row.sourceRows[0]).toMatchObject({ positions: ["2", "3"], removed: 6, omittedPositions: 4 })
  }
  expect(managedMergePreview({ steps: [] })).toBeUndefined()
}, 30_000)

test("固定预览后原ID只投影一张完整卡；同方案仍新预览再复用，末步实变一张新卡", async () => {
  const f = await fixture(); await f.call()
  expect(f.prepares).toBe(1); expect(f.worker.pendingInteractions()).toHaveLength(1)
  const interaction = f.worker.pendingInteractions()[0]!, card = interaction.kind === "question" ? interaction.questions[0]!.card! : undefined
  expect(card!.title).toBe("主规格卡"); expect(JSON.stringify(card)).toContain("float64"); expect(JSON.stringify(card)).toContain("单位数未知")
  f.answer(); const id = result(f).specId
  expect(f.replies[0].id).toBe("original-spec-request"); expect(readLedger(f.worker.paths, f.thread)).toHaveLength(1)
  await f.call(2); expect(f.prepares).toBe(2); expect(f.currents).toBeGreaterThanOrEqual(3); expect(result(f).specId).toBe(id); expect(f.worker.pendingInteractions()).toHaveLength(0)
  const changed = spec(); (changed.execution!.steps.at(-1) as any).factor = 3
  await f.call(3, changed); expect(f.worker.pendingInteractions()).toHaveLength(1)
  expect(JSON.stringify(f.worker.pendingInteractions()[0])).toContain("前1步前缀未变；首个实变为第2步")
  f.answer(); expect(result(f).specId).not.toBe(id); expect(readLedger(f.worker.paths, f.thread)).toHaveLength(2)
  expect(f.events.filter(e => e.type === "interaction.requested")).toHaveLength(2)
}, 30_000)

test("缺服务、缺actual context、错线程/回合和Plan在预览前拒绝；probe不注入", async () => {
  for (const options of [{ missing: true }, { mode: "plan" as const }, { probe: true }]) {
    const f = await fixture(options); await f.call(); expect(f.prepares).toBe(0); expect(f.worker.pendingInteractions()).toHaveLength(0); expect(f.replies.at(-1).body.success).toBe(false)
  }
  for (const kind of ["context", "thread", "turn"]) {
    const f = await fixture(); if (kind === "context") (f.worker as any).managedTurnContexts.clear()
    await f.call(1, spec(), kind === "thread" ? randomUUID() : f.thread, kind === "turn" ? "wrong-turn" : f.turn)
    expect(f.prepares).toBe(0); expect(f.worker.pendingInteractions()).toHaveLength(0); expect(readLedger(f.worker.paths, f.thread)).toEqual([])
  }
}, 30_000)

test("预览await期间原RPC撤销、interrupt、换RPC或回合结束，迟到结果不发卡不批准", async () => {
  for (const kind of ["withdraw", "interrupt", "rpc", "turn"]) {
    const f = await fixture(); let release!: () => void; f.setGate(new Promise(resolve => { release = resolve })); const request = f.call()
    expect(f.prepares).toBe(1)
    if (kind === "withdraw") (f.worker as any).onNotification({ method: "serverRequest/resolved", params: { requestId: "original-spec-request", threadId: f.thread } })
    if (kind === "interrupt") await f.worker.interrupt(f.thread, f.turn)
    const newer: unknown[] = []; if (kind === "rpc") (f.worker as any).rpc = { respond(...args: unknown[]) { newer.push(args) } }
    if (kind === "turn") (f.worker as any).active.delete(f.thread)
    release(); await request
    expect(f.calls.filter(c => c.method === "command/exec")).toHaveLength(0); expect(f.worker.pendingInteractions()).toHaveLength(0); expect(readLedger(f.worker.paths, f.thread)).toEqual([]); expect(newer).toEqual([])
    if (kind === "rpc") expect(f.replies).toEqual([]); else expect(result(f).confirmed).toBe(false)
  }
}, 30_000)

test("拒绝/不知道、重复回答和坏receipt均不能写user批准", async () => {
  for (const answer of ["需要修改", "不知道"]) { const f = await fixture(); await f.call(); const id = f.worker.pendingInteractions()[0]!.id; f.answer(answer); expect(result(f).confirmed).toBe(false); expect(readLedger(f.worker.paths, f.thread)).toEqual([]); expect(() => f.worker.reply(id, { kind: "answers", answers: { spec: [CONFIRM_LABEL] } })).toThrow() }
  for (const kind of ["prepare", "reply"]) {
    const f = await fixture()
    if (kind === "prepare") f.setMutate(receipt => { receipt.threadId = randomUUID() })
    await f.call()
    if (kind === "reply") { const receipt = [...f.receipts.values()][0]!; f.receipts.set(receipt.preparedRunId, { ...receipt, previewDigest: "bad" }); f.answer() }
    expect(f.worker.pendingInteractions()).toHaveLength(0); expect(f.replies.at(-1).body.success).toBe(false); expect(readLedger(f.worker.paths, f.thread)).toEqual([])
  }
}, 30_000)

test("同预览语义但代码/Python变化不复用旧批准；坏指纹在展示前拒绝", async () => {
  for (const field of ["code", "python", "preview"]) {
    const f = await fixture(); await f.call(); f.answer()
    f.setMutate(r => { if (field === "code") r.code.digest = "e".repeat(64); else if (field === "python") r.python.sha256 = "e".repeat(64); else r.previewDigest = "e".repeat(64) })
    await f.call(2); expect(f.worker.pendingInteractions()).toHaveLength(1); expect(readLedger(f.worker.paths, f.thread)).toHaveLength(1)
  }
  for (const mutate of [(r: any) => { r.previewDigest = "invalid" }, (r: any) => { r.code = null }, (r: any) => { r.python.realpath = "relative" }]) {
    const f = await fixture(); f.setMutate(mutate); await f.call(); expect(f.worker.pendingInteractions()).toHaveLength(0); expect(result(f).confirmed).toBe(false); expect(readLedger(f.worker.paths, f.thread)).toEqual([])
  }
}, 30_000)

test("重复原请求只预览和发卡一次；其他线程的撤销不影响本请求", async () => {
  const f = await fixture(); let release!: () => void; f.setGate(new Promise(resolve => { release = resolve })); const request = f.call()
  await f.call(); expect(f.prepares).toBe(1)
  ;(f.worker as any).onNotification({ method: "serverRequest/resolved", params: { requestId: "original-spec-request", threadId: randomUUID() } })
  release(); await request; await f.call()
  expect(f.prepares).toBe(1); expect(f.worker.pendingInteractions()).toHaveLength(1); expect(f.events.filter(e => e.type === "interaction.requested")).toHaveLength(1)
  expect(f.calls.find(c => c.method === "command/exec").params.permissionProfile).toBe("repro")
  f.answer(); expect(result(f).confirmed).toBe(true)
}, 30_000)

test("预览投影包含实际cutoff/显式键/原ID增减，示例截断且最大整卡不超100行", async () => {
  const file = path.resolve(import.meta.dir, "../src/data-change-card.ts"); expect(existsSync(file)).toBe(true)
  const { dataChangeRows } = await import(file), s = spec(), p = preview(s), before = p.steps[0].before.a
  before.statistics.keys = [{ columns: ["id"], origin: "explicit_merge", nullKeyRows: 1, duplicateRows: 2, duplicateExcessRows: 1, examples: Array.from({ length: 8 }, () => ({ values: [{ type: "text", value: "长".repeat(200), truncated: true }], framePosition: 0 })) }]
  p.steps[0].effective.cutoffs = [{ column: "x", by: ["g"], groups: Array.from({ length: 8 }, () => ({ values: [{ type: "text", value: "A", truncated: false }], lower: { value: 1 }, upper: { value: 10 }, rows: 2 })) }]
  p.steps[0].identityDelta.sources[0].removed = 1
  const receipt = { preview: p, prepared: { inputs: [{ inputName: "data.csv", sha256: "e".repeat(64), bytes: 100 }] }, previewDigest: "f".repeat(64), code: { digest: "a".repeat(64) }, python: { sha256: "b".repeat(64) } }
  const text = JSON.stringify(dataChangeRows(receipt)); for (const phrase of ["cutoff", "显式键", "原ID", "丢弃1", "截断", "float64", "单位数未知"]) expect(text).toContain(phrase)
  expect(text).toContain(receipt.code.digest); expect(text).toContain(receipt.python.sha256)
  expect(text.length).toBeLessThan(6000)
  const maximum = spec(); maximum.execution!.reads = Array.from({ length: 10 }, (_, i) => ({ name: `a${i}`, inputName: `data${i}.csv` })); maximum.execution!.steps = Array.from({ length: 30 }, (_, i) => ({ kind: "unit", input: i ? `b${i-1}` : "a0", output: `b${i}`, column: "x", factor: .001, from: "千", to: "一" })); maximum.execution!.data = "b29"
  const full = preview(maximum); full.reads = maximum.execution!.reads.map(r => ({ ...r, receipt: {}, state: state() }))
  expect(specCard(maximum).rows.length + dataChangeRows({ ...receipt, preview: full }, { ...receipt, preview: full }).length).toBe(98)
}, 30_000)
