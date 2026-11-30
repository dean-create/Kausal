import { afterEach, expect, spyOn, test } from "bun:test"
import { randomUUID, createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { captureThreadInstructions } from "../src/codex-home"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { captureManagedApproval, assertManagedApprovalCurrent, sameManagedApproval } from "../src/managed-approval"
import * as previews from "../src/data-changes"
import { confirmMainSpec, parseMainSpec, readApprovedManagedSpec, readLedger, reusableMainSpec } from "../src/ledger"

const oldData = process.env.KILLSTATA_DATA_DIR
afterEach(() => { if (oldData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = oldData })
function fixture() {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/managed-binding-"))
  const w = workspacePaths(createWorkspace("合成绑定").id), thread = randomUUID()
  bindThreadInstructions(w, thread, captureThreadInstructions(w))
  writeFileSync(path.join(w.inputs, "data.csv"), "x,y\n1,2\n")
  const spec = parseMainSpec({ dependent: "y", explanatory: ["x"], sample: "all", inference: "iid", identification: "association", execution: { reads: [{ name: "a", inputName: "data.csv" }], steps: [], data: "a", model: { vcov: "iid" } } })
  return { w, thread, spec, capture: () => captureManagedApproval(w, thread, spec.execution!.reads) }
}

test("复用须同私有预览/代码/解释器，legacy无预览不能借新预览追认", () => {
  const f = fixture(), a = f.capture(), b = f.capture()
  const ready = { spec: f.spec, previewDigest: "1".repeat(64), code: { digest: "2".repeat(64) }, python: { executable: "/fixture/python", realpath: "/fixture/bin/python", sha256: "3".repeat(64) } }
  let first: any = null, second: any = structuredClone(ready)
  const read = spyOn(previews, "readDataChangePreview").mockImplementation((_w, id) => id === a.preparedRunId ? first : second)
  try {
    expect(sameManagedApproval(f.w, f.thread, f.spec, a, b)).toBe(false)
    first = structuredClone(ready)
    expect(sameManagedApproval(f.w, f.thread, f.spec, a, b)).toBe(true)
    for (const edit of [
      (r: any) => { r.previewDigest = "4".repeat(64) },
      (r: any) => { r.code.digest = "4".repeat(64) },
      (r: any) => { r.python.sha256 = "4".repeat(64) },
      (r: any) => { r.spec.sample = "另一样本" },
    ]) {
      second = structuredClone(ready); edit(second)
      expect(sameManagedApproval(f.w, f.thread, f.spec, a, b)).toBe(false)
    }
  } finally { read.mockRestore() }
})

test("不同prepared UUID但相同输入语义复用；按当前specId读取批准须核private/live/线程", () => {
  const f = fixture(), a = f.capture(), b = f.capture()
  expect(a.preparedRunId).not.toBe(b.preparedRunId)
  const first = confirmMainSpec(f.w, f.thread, "a", f.spec, a), second = confirmMainSpec(f.w, f.thread, "b", f.spec, b)
  expect(second).toEqual(first); expect(readLedger(f.w, f.thread)).toHaveLength(1)
  const read = readApprovedManagedSpec(f.w, f.thread, first.id)
  expect(read.decision).toEqual(first); expect(read.prepared.runId).toBe(a.preparedRunId)
  expect(() => readApprovedManagedSpec(f.w, f.thread, "model-supplied-fake")).toThrow()
  expect(() => readApprovedManagedSpec(f.w, randomUUID(), first.id)).toThrow()
  expect(() => assertManagedApprovalCurrent(f.w, f.thread, f.spec, { ...a, conventionsSHA256: "0".repeat(64) })).toThrow()
  expect(() => assertManagedApprovalCurrent(f.w, f.thread, f.spec, { ...a, approved: true } as any)).toThrow()
})

test("源或确认实变失效；新user决定绑定新字节，旧specId不可再授执行", () => {
  const f = fixture(), a = f.capture(), first = confirmMainSpec(f.w, f.thread, "a", f.spec, a)
  writeFileSync(path.join(f.w.inputs, "data.csv"), "x,y\n1,9\n")
  expect(() => assertManagedApprovalCurrent(f.w, f.thread, f.spec, a)).toThrow()
  expect(reusableMainSpec(f.w, f.thread, f.spec, a)).toBeUndefined()
  const b = f.capture(), second = confirmMainSpec(f.w, f.thread, "b", f.spec, b)
  expect(second.id).not.toBe(first.id)
  mkdirSync(path.join(f.w.inputs, ".ks-meta"))
  const sha256 = createHash("sha256").update(readFileSync(path.join(f.w.inputs, "data.csv"))).digest("hex")
  writeFileSync(path.join(f.w.inputs, ".ks-meta/data.csv.read.json"), JSON.stringify({ sha256, textColumnIndexes: [0] }))
  expect(() => readApprovedManagedSpec(f.w, f.thread, second.id)).toThrow()
  const third = confirmMainSpec(f.w, f.thread, "c", f.spec, f.capture())
  expect(third.id).not.toBe(second.id); expect(() => readApprovedManagedSpec(f.w, f.thread, first.id)).toThrow()
  expect(readLedger(f.w, f.thread)).toHaveLength(3)
})

test("legacy参数确认不能补签，unknown指令和损坏private prepared确实拒绝", () => {
  const f = fixture(), legacy = confirmMainSpec(f.w, f.thread, "legacy", f.spec)
  expect(() => readApprovedManagedSpec(f.w, f.thread, legacy.id)).toThrow()
  const unknown = randomUUID(); bindThreadInstructions(f.w, unknown, { productDigest: null, contextDigest: null, conventionsText: "", baseInstructions: "legacy", developerInstructions: "legacy" })
  expect(() => captureManagedApproval(f.w, unknown, f.spec.execution!.reads)).toThrow()
  const binding = f.capture(); writeFileSync(path.join(f.w.codexHome, "harness-runs", binding.preparedRunId, "prepared.json"), "{}")
  expect(() => confirmMainSpec(f.w, f.thread, "a", f.spec, binding)).toThrow()
  expect(readLedger(f.w, f.thread)).toEqual([legacy])
})
