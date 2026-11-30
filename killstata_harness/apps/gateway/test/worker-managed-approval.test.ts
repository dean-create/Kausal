import { afterEach, expect, test } from "bun:test"
import { randomUUID, createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createWorkspace } from "../src/workspaces"
import { WorkspaceWorker } from "../src/worker"
import { assertManagedApprovalCurrent, captureManagedApproval } from "../src/managed-approval"
import type { DataChangePreviewReceipt } from "../src/data-changes"
import { CONFIRM_LABEL, readLedger } from "../src/ledger"

const oldData = process.env.KILLSTATA_DATA_DIR
afterEach(() => { if (oldData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = oldData })
const spec = () => ({ dependent: "y", explanatory: ["x"], controls: [], fixedEffects: [], clusterBy: [], sample: "all", inference: "iid", identification: "association", execution: { reads: [{ name: "a", inputName: "data.csv" }], steps: [], data: "a", model: { vcov: "iid" } } })
async function fixture() {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/managed-approval-"))
  const id = createWorkspace("合成批准").id, receipts = new Map<string, DataChangePreviewReceipt>()
  let worker: WorkspaceWorker
  worker = new WorkspaceWorker(id, { url: "http://127.0.0.1:1/v1", token: "fake" }, { dataChanges: {
    async prepare(spec, context) {
      const binding = captureManagedApproval(worker.paths, context.threadId, spec.execution!.reads), prepared = assertManagedApprovalCurrent(worker.paths, context.threadId, spec, binding)
      const state = { proof: { rows: 1 }, statistics: { rows: 1, columns: [], keys: [], duplicateRows: 0, duplicateExcessRows: 0 } }
      const preview = { status: "ready", plan: spec.execution, reads: spec.execution!.reads.map(r => ({ ...r, receipt: {}, state })), steps: [], final: state }
      const receipt = { schema: "killstata_data_change_preview_receipt", version: 1, status: "ready", workspaceId: id, workspaceRoot: worker.paths.root, threadId: context.threadId, turnId: context.turnId, preparedRunId: binding.preparedRunId,
        spec, binding, prepared, code: { schema: "killstata_managed_code", version: 1, status: "code_prepared", workspaceId: worker.id, workspaceRoot: worker.paths.root, runId: binding.preparedRunId, digest: "c".repeat(64), files: [] }, python: { executable: "/fixed/python", realpath: "/fixed/python", sha256: "d".repeat(64) }, executionSHA256: "e".repeat(64), observed: { sha256: "f".repeat(64), bytes: 1 }, previewDigest: createHash("sha256").update(JSON.stringify([spec, prepared.inputs])).digest("hex"), preview } as DataChangePreviewReceipt
      receipts.set(binding.preparedRunId, receipt); return { binding, preview, receipt }
    },
    current(spec, context, id) { const receipt = receipts.get(id); if (!receipt || !context.isCurrent()) throw new Error("预览失效"); assertManagedApprovalCurrent(worker.paths, context.threadId, spec, receipt.binding); return receipt }
  } })
  const replies: { id: unknown; body: any }[] = []
  const rpc = { async request(method: string) { return method === "turn/start" ? { turn: { id: "turn-a" } } : { thread: { id: randomUUID() } } }, respond(id: unknown, body: any) { replies.push({ id, body }) } }
  ;(worker as any).rpc = rpc
  const threadId = await worker.createThread({ profile: "managed" }), turnId = "turn-a"
  await worker.startTurn(threadId, "synthetic")
  writeFileSync(path.join(worker.paths.inputs, "data.csv"), "id,x,y\r\n1,2,3\r\n")
  const call = (id = 1, arguments_: any = spec()) => (worker as any).onDynamicTool({ id, method: "item/tool/call", params: { tool: "research_spec", threadId, turnId, arguments: arguments_ } })
  const answer = (value = CONFIRM_LABEL) => worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: [value] } })
  return { worker, threadId, turnId, rpc, replies, call, answer }
}
const result = (f: Awaited<ReturnType<typeof fixture>>) => JSON.parse(f.replies.at(-1)!.body.contentItems[0].text)

test("execution卡展示前固定源，确认绑定后同源同参数复用原决定不再弹卡", async () => {
  const f = await fixture(); await f.call()
  const runs = path.join(f.worker.paths.codexHome, "harness-runs")
  expect(existsSync(runs)).toBe(true)
  expect(readdirSync(runs)).toHaveLength(1)
  const shown = JSON.stringify(f.worker.pendingInteractions()[0])
  const sha = createHash("sha256").update(readFileSync(path.join(f.worker.paths.inputs, "data.csv"))).digest("hex")
  expect(shown).toContain(sha); expect(shown).toContain("尚未")
  f.answer(); const decision = readLedger(f.worker.paths, f.threadId)[0]!
  expect(decision.executionBinding?.preparedRunId).toBe(readdirSync(runs)[0])
  expect(decision.decidedBy).toBe("user"); expect(result(f).confirmed).toBe(true)
  await f.call(2)
  expect(f.worker.pendingInteractions()).toHaveLength(0)
  expect(result(f).specId).toBe(decision.id); expect(readLedger(f.worker.paths, f.threadId)).toHaveLength(1)
  expect(readdirSync(runs)).toHaveLength(2) // 同方案也先重新预览，再复用原用户决定。
})

test("同参数换源必须新卡新决定，等待回答时再变源不能记user", async () => {
  const f = await fixture(); await f.call(); f.answer(); const first = result(f).specId
  writeFileSync(path.join(f.worker.paths.inputs, "data.csv"), "id,x,y\n1,8,9\n")
  await f.call(2); expect(f.worker.pendingInteractions()).toHaveLength(1); f.answer()
  expect(result(f).specId).not.toBe(first); expect(readLedger(f.worker.paths, f.threadId)).toHaveLength(2)
  const changed = spec(); changed.execution.model.vcov = "hetero"; await f.call(3, changed)
  writeFileSync(path.join(f.worker.paths.inputs, "data.csv"), "id,x,y\n2,8,9\n")
  f.answer()
  expect(result(f).confirmed).toBe(false); expect(f.replies.at(-1)!.body.success).toBe(false)
  expect(readLedger(f.worker.paths, f.threadId)).toHaveLength(2)
})

test("取消、活动回合结束或换RPC后原卡不授批准、不回复新RPC", async () => {
  for (const kind of ["cancel", "turn", "rpc"]) {
    const f = await fixture(); await f.call(); const id = f.worker.pendingInteractions()[0]!.id, newer: unknown[] = []
    if (kind === "cancel") (f.worker as any).onNotification({ method: "serverRequest/resolved", params: { requestId: 1, threadId: f.threadId } })
    if (kind === "turn") (f.worker as any).active.delete(f.threadId)
    if (kind === "rpc") (f.worker as any).rpc = { respond(...args: unknown[]) { newer.push(args) } }
    expect(() => f.worker.reply(id, { kind: "answers", answers: { spec: [CONFIRM_LABEL] } })).toThrow()
    expect(readLedger(f.worker.paths, f.threadId)).toEqual([]); expect(newer).toEqual([]); expect(f.worker.pendingInteractions()).toHaveLength(0)
  }
})

test("公开interrupt发出即撤当前execution和legacy卡，不等待native通知", async () => {
  for (const managed of [true, false]) {
    const f = await fixture(); (f.worker as any).active.delete(f.threadId)
    const calls: string[] = []
    ;(f.rpc as any).request = async (method: string) => { calls.push(method); return method === "turn/start" ? { turn: { id: f.turnId } } : {} }
    await f.worker.startTurn(f.threadId, "synthetic")
    const { execution: _, ...legacy } = spec(); await f.call(1, managed ? spec() : legacy)
    const id = f.worker.pendingInteractions()[0]!.id
    const stopping = f.worker.interrupt(f.threadId, f.turnId)
    expect(f.worker.pendingInteractions()).toHaveLength(0)
    await stopping; expect(calls.at(-1)).toBe("turn/interrupt")
    if (managed) {
      expect(() => f.worker.reply(id, { kind: "answers", answers: { spec: [CONFIRM_LABEL] } })).toThrow()
      expect(readLedger(f.worker.paths, f.threadId)).toEqual([])
      await f.call(2)
      expect(f.worker.pendingInteractions()).toHaveLength(0)
      expect(result(f).confirmed).toBe(false); expect(readLedger(f.worker.paths, f.threadId)).toEqual([])
    } else {
      expect(() => f.worker.reply(id, { kind: "answers", answers: { spec: [CONFIRM_LABEL] } })).toThrow()
      expect(readLedger(f.worker.paths, f.threadId)).toEqual([])
    }
  }
})

test("畸形CSV读取说明在展示execution卡前拒绝，不能记user", async () => {
  const f = await fixture()
  const directory = path.join(f.worker.paths.inputs, ".ks-meta")
  mkdirSync(directory)
  writeFileSync(path.join(directory, "data.csv.read.json"), JSON.stringify({ sha256: false, textColumnIndexes: "invalid-array" }))
  await f.call()
  expect(f.worker.pendingInteractions()).toHaveLength(0); expect(result(f).confirmed).toBe(false)
  expect(readLedger(f.worker.paths, f.threadId)).toEqual([])
})

test("拒绝和不知道不写user；legacy无execution卡保原且不补binding", async () => {
  for (const answer of ["需要修改", "不知道"]) {
    const f = await fixture(); await f.call(); f.answer(answer)
    expect(result(f).confirmed).toBe(false); expect(readLedger(f.worker.paths, f.threadId)).toEqual([])
  }
  const f = await fixture(), { execution: _, ...legacy } = spec(); await f.call(1, legacy); f.answer()
  expect(result(f).confirmed).toBe(true); expect(readLedger(f.worker.paths, f.threadId)[0]!.executionBinding).toBeUndefined()
})
