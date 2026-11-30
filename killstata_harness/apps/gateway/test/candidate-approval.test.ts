import { afterEach, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { captureThreadInstructions } from "../src/codex-home"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { captureManagedApproval, ManagedApprovalError } from "../src/managed-approval"
import { confirmMainSpec, parseMainSpec, readApprovedManagedSpec, reusableMainSpec } from "../src/ledger"

const oldData = process.env.KILLSTATA_DATA_DIR
afterEach(() => { if (oldData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = oldData })
const hash = (s: string) => createHash("sha256").update(s).digest("hex")
function fixture() {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/candidate-approval-"))
  const w = workspacePaths(createWorkspace("候选代码确认").id), thread = randomUUID(), code = "raise RuntimeError('preparation must never import candidate')\n"
  bindThreadInstructions(w, thread, captureThreadInstructions(w))
  writeFileSync(path.join(w.inputs, "data.csv"), "y,x,z,w\n1,2,3,4\n")
  writeFileSync(path.join(w.outputs, "method.py"), code)
  const codeRef = { kind: "workspace_python" as const, path: "method.py", sha256: hash(code), bytes: Buffer.byteLength(code) }
  const spec = parseMainSpec({ dependent: "y", explanatory: ["x"], controls: ["w"], fixedEffects: [], clusterBy: [], sample: "all", inference: "AR-F", identification: "experimental", execution: {
    reads: [{ name: "a", inputName: "data.csv" }], steps: [], data: "a", model: { engine: "killstata.ar_f@1", intercept: true, alpha: .05, instrument: "z", missing: "error" }, codeRef,
  } })
  return { w, thread, spec, codeRef, code }
}

test("确认后候选原件变化使旧批准失效，input不变也不能复用", () => {
  const f = fixture(), binding = captureManagedApproval(f.w, f.thread, f.spec.execution!.reads, f.codeRef)
  const first = confirmMainSpec(f.w, f.thread, "first", f.spec, binding)
  expect(readApprovedManagedSpec(f.w, f.thread, first.id).decision.id).toBe(first.id)
  expect(Object.keys(binding)).toHaveLength(6)
  writeFileSync(path.join(f.w.outputs, "method.py"), f.code + "# changed\n")
  expect(() => readApprovedManagedSpec(f.w, f.thread, first.id)).toThrow(ManagedApprovalError)
  expect(reusableMainSpec(f.w, f.thread, f.spec, binding)).toBeUndefined()
}, 30_000)
