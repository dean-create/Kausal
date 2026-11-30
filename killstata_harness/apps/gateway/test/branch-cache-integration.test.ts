// One real child fit against a freshly built C1 parent on the current runtime; no Native/Provider/user-data access.
import { afterEach, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { paths } from "../src/config"
import { createWorkspace, trashFile, workspacePaths } from "../src/workspaces"
import { copyIntoInputs } from "../src/local-files"
import { captureThreadInstructions } from "../src/codex-home"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { confirmMainSpec, parseMainSpec, readLedger } from "../src/ledger"
import { ResearchBranchService } from "../src/research-branches"
import { prepareDataChangePreview } from "../src/data-changes"
import { readCompletedManagedRun, runManagedExecution } from "../src/managed-run"

const H = path.resolve(import.meta.dir, "../../..")
const priorData = process.env.KILLSTATA_DATA_DIR, priorEngine = paths.engine
const createdTempRoots: string[] = []
afterEach(() => {
  paths.engine = priorEngine
  if (priorData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = priorData
  while (createdTempRoots.length) rmSync(createdTempRoots.pop()!, { recursive: true, force: true })
})
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")

async function parentFixture() {
  const data = mkdtempSync(path.join(realpathSync(tmpdir()), "ks-branch-cache-"))
  createdTempRoots.push(data)
  process.env.KILLSTATA_DATA_DIR = data
  const parentEngine = path.join(data, "parent-engine"); mkdirSync(parentEngine)
  for (const rel of ["src", "pyproject.toml", "requirements.lock"]) cpSync(path.join(priorEngine, rel), path.join(parentEngine, rel), { recursive: true, filter: file => path.basename(file) !== "__pycache__" })
  const dataPy = path.join(parentEngine, "src/killstata_econometrics_engine/managed_data.py")
  writeFileSync(dataPy, readFileSync(dataPy, "utf8").replace("def _step(step, frames, _observe=None):", "def _step(step, frames, _observe=None):\n    import sys; sys.stderr.write('KILLSTATA_TEST_STEP\\n')"))
  const execPy = path.join(parentEngine, "src/killstata_econometrics_engine/managed_execution.py")
  writeFileSync(execPy, readFileSync(execPy, "utf8").replace("result, fit = fit_managed_feols(", "import sys; sys.stderr.write('KILLSTATA_TEST_FIT\\n')\n            result, fit = fit_managed_feols("))
  paths.engine = parentEngine
  const w = workspacePaths(createWorkspace("缓存父分支").id), threadId = randomUUID()
  bindThreadInstructions(w, threadId, captureThreadInstructions(w))
  writeFileSync(path.join(w.inputs, "panel.csv"), "id,g,x,y\n1,A,0,1.1\n2,A,10,2.4\n3,A,20,2.7\n4,A,100,4.2\n5,B,10,5.4\n6,B,20,5.7\n7,B,30,7.3\n8,B,40,8.9\n")
  writeFileSync(path.join(w.inputs, "extra.csv"), "id,z\n1,1\n2,4\n3,2\n4,7\n5,3\n6,8\n7,6\n8,5\n")
  const spec = parseMainSpec({
    dependent: "y", explanatory: ["x"], controls: ["z"], sample: "公开八行工程夹具", fixedEffects: ["g"], clusterBy: ["g"],
    inference: "显式CRV1", identification: "只验缓存工程，不作科学识别结论",
    execution: {
      reads: [{ name: "a", inputName: "panel.csv" }, { name: "b", inputName: "extra.csv" }],
      steps: [
        { kind: "merge", left: "a", right: "b", output: "m", leftOn: ["id"], rightOn: ["id"], relationship: "one_to_one", how: "left", suffixes: ["", "_r"] },
        { kind: "filter", input: "m", output: "f", predicates: [{ column: "id", op: "ge", value: 2 }], match: "all", missing: "exclude" },
        { kind: "winsor", input: "f", output: "v", columns: ["x"], lower: 0.25, upper: 0.75, by: ["g"], interpolation: "linear", missing: "preserve" },
        { kind: "unit", input: "v", output: "u", column: "x", factor: 0.002, from: "千", to: "一" },
      ],
      data: "u", model: { vcov: "CRV1" },
    },
  })
  const scope = { threadId, turnId: "synthetic-parent-cache-test", mode: "default" as const, modeDeveloperInstructionsSHA256: sha("synthetic offline parent turn"), isCurrent: () => true }
  const runtime = path.join(data, "parent-runtime"); for (const dir of ["home", "tmp", "mpl", "jit"]) mkdirSync(path.join(runtime, dir), { recursive: true })
  const exec = async (command: string[], cwd: string, env: Record<string, string>, timeout: number) => new Promise<any>((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { cwd, env: { ...env, HOME: path.join(runtime, "home"), TMPDIR: path.join(runtime, "tmp"), MPLCONFIGDIR: path.join(runtime, "mpl"), NUMBA_CACHE_DIR: path.join(runtime, "jit") }, stdio: ["ignore", "pipe", "pipe"] }); let stdout = "", stderr = ""
    child.stdout!.on("data", b => stdout += b); child.stderr!.on("data", b => stderr += b)
    const timer = setTimeout(() => child.kill("SIGKILL"), Math.min(timeout, 40_000)); child.once("error", reject); child.once("close", exitCode => { clearTimeout(timer); resolve({ exitCode, stdout, stderr, timedOut: false }) })
  })
  const preview = await prepareDataChangePreview(w, spec, scope, exec)
  expect(preview.cache).toMatchObject({ computed: 4, reused: 0 })
  const decision = confirmMainSpec(w, threadId, scope.turnId, spec, preview.binding)
  const completed = await runManagedExecution(w, scope, decision.id, exec)
  paths.engine = priorEngine
  return { w, data, parent: readCompletedManagedRun(w, completed.runId)! }
}
test("child uses copied parent code and cache after parent is moved, while its own confirmation stays required", async () => {
  expect(existsSync(path.join(H, "apps/gateway/src/managed-source.ts"))).toBe(true)
  const { resolveManagedExecutionSource } = await import("../src/managed-source"), f = await parentFixture()
  expect(f.parent.version).toBe(2)
  const service = new ResearchBranchService(f.w, (id: string) => ({ async start() { const child = workspacePaths(id), thread = randomUUID(); bindThreadInstructions(child, thread, captureThreadInstructions(child)); return thread }, async close() {} }))
  const basis = service.preview(f.parent.threadId, f.parent.runId, f.parent.result.sha256)
  expect(basis.basis.sourceFiles.some(file => file.path.startsWith("codex-home/harness-prefix-cache/"))).toBe(true)
  const branch = await service.create(f.parent.threadId, f.parent.runId, { clientActionId: randomUUID(), expectedBasisSHA256: basis.basisSHA256, expectedResultSHA256: f.parent.result.sha256, name: "只改聚类的缓存分支" })
  const w = workspacePaths(branch.child.workspace.id), source = resolveManagedExecutionSource(w)
  expect(source.inheritedCache?.source).toMatchObject({ workspaceId: f.parent.workspaceId, threadId: f.parent.threadId, preparedRunId: f.parent.preview!.preparedRunId })
  expect(source.engineRoot.startsWith(w.codexHome)).toBe(true); expect(readLedger(w, branch.child.threadId)).toEqual([])
  const live = path.join(f.data, "different-live-engine"); mkdirSync(live)
  for (const rel of ["src", "pyproject.toml", "requirements.lock"]) cpSync(path.join(priorEngine, rel), path.join(live, rel), { recursive: true, filter: file => path.basename(file) !== "__pycache__" })
  writeFileSync(path.join(live, "src/killstata_econometrics_engine/managed_data.py"), readFileSync(path.join(live, "src/killstata_econometrics_engine/managed_data.py"), "utf8") + "\ndef _step(*a, **k): raise AssertionError('live engine must not execute for this branch')\n")
  paths.engine = live; source.assertCurrent()
  const parentGone = path.join(f.data, "trash/owned-parent"); mkdirSync(path.dirname(parentGone)); renameSync(f.w.root, parentGone)
  source.assertCurrent(); const selected = resolveManagedExecutionSource(w)
  const spec = structuredClone(f.parent.spec); spec.clusterBy = ["id"]; spec.inference = "本工程夹具按id聚类，CRV1。"
  const scope = { threadId: branch.child.threadId, turnId: "synthetic-child-cache-test", mode: "default" as const, modeDeveloperInstructionsSHA256: sha("synthetic offline child turn"), isCurrent: () => true }
  const runtime = path.join(f.data, "runtime"); for (const dir of ["home", "tmp", "mpl", "jit"]) mkdirSync(path.join(runtime, dir), { recursive: true })
  const calls: any[] = []
  const exec = async (command: string[], cwd: string, env: Record<string, string>, timeout: number) => {
    const result = await new Promise<any>((resolve, reject) => {
      const child = spawn(command[0]!, command.slice(1), { cwd, env: { ...env, HOME: path.join(runtime, "home"), TMPDIR: path.join(runtime, "tmp"), MPLCONFIGDIR: path.join(runtime, "mpl"), NUMBA_CACHE_DIR: path.join(runtime, "jit") }, stdio: ["ignore", "pipe", "pipe"] }); let stdout = "", stderr = ""
      child.stdout!.on("data", b => stdout += b); child.stderr!.on("data", b => stderr += b)
      const timer = setTimeout(() => child.kill("SIGKILL"), Math.min(timeout, 40_000)); child.once("error", reject); child.once("close", exitCode => { clearTimeout(timer); resolve({ exitCode, stdout, stderr, timedOut: false }) })
    })
    calls.push({ entry: command[3], steps: result.stderr.split("KILLSTATA_TEST_STEP").length - 1, fits: result.stderr.split("KILLSTATA_TEST_FIT").length - 1, result }); return result
  }
  await expect(runManagedExecution(w, scope, f.parent.specId, exec, selected)).rejects.toThrow(); expect(calls).toHaveLength(0)
  const preview: any = await prepareDataChangePreview(w, spec, scope, exec, selected)
  expect(preview.cache).toMatchObject({ reused: 4, computed: 0 }); expect(calls[0]).toMatchObject({ steps: 0, fits: 0 })
  expect(preview.receipt.code.digest).toBe(f.parent.code.digest); expect(preview.receipt.workspaceId).toBe(branch.child.workspace.id)
  const observedCache = JSON.parse(readFileSync(path.join(w.codexHome, "harness-runs", preview.binding.preparedRunId, "prefix-cache.report.json"), "utf8"))
  expect(observedCache.workspaceId).toBe(branch.child.workspace.id); expect(observedCache.entries.every((entry: any) => entry.source.workspaceId === f.parent.workspaceId)).toBe(true)
  const decision = confirmMainSpec(w, scope.threadId, scope.turnId, spec, preview.binding), completed: any = await runManagedExecution(w, scope, decision.id, exec, selected)
  expect(completed.cache).toMatchObject({ reused: 4, computed: 0 }); expect(calls[1]).toMatchObject({ steps: 0, fits: 1 })
  const receipt = readCompletedManagedRun(w, completed.runId)!
  expect(receipt.code.digest).toBe(f.parent.code.digest); expect(receipt.workspaceId).toBe(branch.child.workspace.id); expect(receipt.resultRecord.coefficients.estimate).toEqual(f.parent.resultRecord.coefficients.estimate)
  expect(receipt.resultRecord.clusters.variables).toEqual(["id"]); expect(readLedger(w, scope.threadId)).toHaveLength(1)
  const input = path.join(w.inputs, "panel.csv"), originalInput = readFileSync(input, "utf8"), incoming = mkdtempSync(path.join(realpathSync(tmpdir()), "ks-branch-import-")), replacement = path.join(incoming, "panel.csv")
  createdTempRoots.push(incoming)
  writeFileSync(replacement, originalInput.replace("2,A,10", "2,A,11")); const trashed = trashFile(w, input)
  expect(readFileSync(trashed, "utf8")).toBe(originalInput); await copyIntoInputs(w.inputs, replacement, { limit: 1024 * 1024 })
  const refreshed = resolveManagedExecutionSource(w), updated: any = await prepareDataChangePreview(w, spec, { ...scope, turnId: "changed-active-source" }, exec, refreshed)
  expect(updated.cache).toMatchObject({ reused: 0, computed: 4 }); expect(calls[2]).toMatchObject({ steps: 4, fits: 0 })
  expect(updated.receipt.code.digest).toBe(f.parent.code.digest)
  await expect(runManagedExecution(w, scope, decision.id, exec, refreshed)).rejects.toThrow(); expect(calls).toHaveLength(3)
  const selectedCode = path.join(selected.engineRoot, "src/killstata_econometrics_engine/managed_data.py")
  chmodSync(selectedCode, 0o600); writeFileSync(selectedCode, "changed")
  expect(() => selected.assertCurrent()).toThrow(); expect(() => resolveManagedExecutionSource(w)).toThrow()
  expect(readCompletedManagedRun(w, completed.runId)?.result.sha256).toBe(completed.result.sha256)
  writeFileSync(path.join(f.data, "INTEGRATION-RESULT.json"), JSON.stringify({ branch, parentRunId: f.parent.runId, childRunId: completed.runId, calls, syntheticApproval: true, originalUnchanged: true, native: 0, provider: 0 }, null, 2) + "\n")
}, 120_000)
