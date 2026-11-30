import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import path from "node:path"
import { preparePrefixCache } from "../src/prefix-cache"

const area = path.resolve(import.meta.dir, "../../../.cache/code-ref-prefix-tests")
mkdirSync(area, { recursive: true })
const workspace = { kind: "workspace_python", path: "helpers/python_execute.py", sha256: "a".repeat(64), bytes: 20 }
const packageRef = { kind: "method_package", packageId: "11111111-1111-4111-8111-111111111111", contentHash: "b".repeat(64), selectionRevision: 1 }
function fixture(ref: unknown, present = true) {
  const root = path.join(mkdtempSync(path.join(area, "scope-")), randomUUID()), runId = randomUUID()
  const w: any = { root, inputs: path.join(root, "inputs"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const file of [...Object.values(w), path.join(w.inputs, ".ks-managed", runId), path.join(w.codexHome, "harness-runs", runId)] as string[]) mkdirSync(file, { recursive: true })
  const plan: any = { version: 1, reads: [{ name: "a", inputName: "data.csv" }], steps: [], data: "a", model: { engine: "killstata.ar_f@1", intercept: true, alpha: .05, instrument: "z", missing: "error" } }
  if (present) plan.codeRef = ref
  const prepared = { schema: "killstata_managed_inputs", version: 1, status: "prepared", workspaceId: path.basename(root), workspaceRoot: root, runId, reads: structuredClone(plan.reads),
    inputs: [{ inputName: "data.csv", sha256: "c".repeat(64), bytes: 4, confirmation: null, effectiveReadSHA256: null }] }
  const options: any = { threadId: randomUUID(), runId, codeSHA256: "d".repeat(64), pythonSHA256: "e".repeat(64), prepared, plan, readPreview: () => null }
  return { w, options, sidecar: path.join(w.inputs, ".ks-managed", runId, "prefix-cache.json") }
}

test("codeRef合法时仍创建原cache旁证，无ref规范字节不变", () => {
  for (const ref of [workspace, packageRef, { ...workspace, path: "中".repeat(99) + ".py", bytes: 512 * 1024 }]) {
    const f = fixture(ref), raw = JSON.stringify(f.options.plan), stage = preparePrefixCache(f.w, f.options)
    expect(JSON.stringify(f.options.plan)).toBe(raw); expect(stage.input.entries).toEqual([]); expect(existsSync(f.sidecar)).toBe(true); stage.assertCurrent()
  }
  const f = fixture(undefined, false), raw = JSON.stringify(f.options.plan)
  preparePrefixCache(f.w, f.options)
  expect(JSON.stringify(f.options.plan)).toBe(raw); expect(Object.hasOwn(f.options.plan, "codeRef")).toBe(false)
  expect(JSON.parse(readFileSync(f.sidecar, "utf8")).schema).toBe("killstata_prefix_cache_input")
})

test("坏ref或FE带ref在写cache前真拒，ref变动仍触发原scope守卫", () => {
  const invalid = [null, undefined, false, {}, { ...workspace, path: "../bad.py" }, { ...workspace, path: ".hidden.py" }, { ...workspace, path: "a /b.py" },
    { ...workspace, bytes: true }, { ...workspace, bytes: 0 }, { ...workspace, path: "a.py;command" }, { ...workspace, env: {} }, { ...packageRef, selectionRevision: 0 }, { ...packageRef, known: true }]
  for (const ref of invalid) {
    const f = fixture(ref)
    expect(() => preparePrefixCache(f.w, f.options)).toThrow(); expect(existsSync(f.sidecar)).toBe(false)
  }
  const fe = fixture(workspace); fe.options.plan.model = { engine: "pyfixest.feols@0.60.0", intercept: true, weights: null, vcov: "iid", ssc: { k_adj: true, k_fixef: "nonnested", G_adj: true, G_df: "min" }, fixef_rm: "none", collin_tol: 1e-9 }
  expect(() => preparePrefixCache(fe.w, fe.options)).toThrow(); expect(existsSync(fe.sidecar)).toBe(false)
  const f = fixture(structuredClone(workspace)), stage = preparePrefixCache(f.w, f.options)
  f.options.plan.codeRef.sha256 = "f".repeat(64)
  expect(() => stage.assertCurrent()).toThrow()
})
