import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtempSync } from "node:fs"
import path from "node:path"
import { assessDelivery } from "../src/ledger"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import type { ManagedDeliveryEvidence } from "../../../packages/contract/src"

const oldData = process.env.KILLSTATA_DATA_DIR
afterEach(() => { if (oldData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = oldData })
function assess(previewChecks: ManagedDeliveryEvidence["checks"]) {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/preview-publication-"))
  const w = workspacePaths(createWorkspace("发布策略合成").id)
  const managed: ManagedDeliveryEvidence = { version: 1, runId: randomUUID(), mainResult: "result.json", checks: [{ name: "private_completed_run", status: "matched", note: "trusted resolver fixture" }, ...previewChecks] }
  return assessDelivery(w, randomUUID(), { title: "回归结果", summary: "合成", method: undefined }, [], { forceEstimation: true, resolveManaged: () => managed })
}
test("新正式交付必须有唯一已核数据预览，历史来源事实不能代替它", () => {
  const legacy = assess([])
  expect(legacy.ledger.checks.find(c => c.name === "data_change_preview")?.ok).toBe(false)
  expect(legacy.problems.some(p => p.includes("预览"))).toBe(true)
  const duplicate = assess([{ name: "data_change_preview", status: "matched", note: "a" }, { name: "data_change_preview", status: "matched", note: "b" }])
  expect(duplicate.ledger.checks.find(c => c.name === "data_change_preview")?.ok).toBe(false)
})
test("唯一matched预览可进入后续交付检查，unknown/mismatch仍拒", () => {
  expect(assess([{ name: "data_change_preview", status: "matched", note: "fixed actual preview" }]).ledger.checks.find(c => c.name === "data_change_preview")?.ok).toBe(true)
  for (const status of ["unknown", "mismatched"] as const) expect(assess([{ name: "data_change_preview", status, note: "not complete" }]).problems.length).toBeGreaterThan(0)
})
