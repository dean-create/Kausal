import { expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import path from "node:path"
import * as ledger from "../src/ledger"
import * as previews from "../src/data-changes"
import { runManagedExecution } from "../src/managed-run"

test("候选执行未接通时在预览/输入准备/CLI前明确拒绝，不执行参考方法", async () => {
  const spec = ledger.parseMainSpec({ dependent: "y", explanatory: ["x"], controls: ["w"], fixedEffects: [], clusterBy: [], sample: "all", inference: "AR-F", identification: "experimental", execution: {
    reads: [{ name: "a", inputName: "data.csv" }], steps: [], data: "a", model: { engine: "killstata.ar_f@1", intercept: true, alpha: .05, instrument: "z", missing: "error" },
    codeRef: { kind: "workspace_python", path: "method.py", sha256: "a".repeat(64), bytes: 1 },
  } })
  const selected = spyOn(ledger, "readApprovedManagedSpec").mockReturnValue({ decision: { spec, executionBinding: { preparedRunId: randomUUID() } }, prepared: {} } as any)
  let previewCalls = 0
  const preview = spyOn(previews, "assertDataChangePreviewCurrent").mockImplementation(() => { previewCalls++; throw Error("candidate must be rejected before preparing reference") })
  const root = path.resolve(import.meta.dir, "../../../.cache/candidate-reference-guard", randomUUID())
  const w = { root, ...Object.fromEntries(["inputs", "outputs", "deliveries", "repro"].map(k => [k, path.join(root, k)])), codexHome: path.join(root, "codex-home") } as any
  let calls = 0
  try {
    const scope = { threadId: randomUUID(), turnId: randomUUID(), mode: "default" as const, modeDeveloperInstructionsSHA256: "b".repeat(64), isCurrent: () => true }
    await expect(runManagedExecution(w, scope, "1234567890abcdef", async () => { calls++; throw Error("reference must not execute") })).rejects.toMatchObject({ code: "run_invalid" })
    expect(calls).toBe(0)
    expect(previewCalls).toBe(0)
  } finally { selected.mockRestore(); preview.mockRestore() }
})
