// Real fixed Python entrypoints and trusted Node receipts; synthetic approval, no Native/Provider.
import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { paths } from "../src/config"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { captureThreadInstructions } from "../src/codex-home"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { confirmMainSpec, parseMainSpec } from "../src/ledger"
import { prepareDataChangePreview } from "../src/data-changes"
import { readCompletedManagedRun, runManagedExecution } from "../src/managed-run"

const H = path.resolve(import.meta.dir, "../../.."), root = path.join(H, ".cache/s09-prefix-integration-20261116")
mkdirSync(root, { recursive: true })
const savedData = process.env.KILLSTATA_DATA_DIR, savedEngine = paths.engine
afterEach(() => { paths.engine = savedEngine; if (savedData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = savedData })
const hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex")
function fixture() {
  const data = mkdtempSync(path.join(root, "data-")); process.env.KILLSTATA_DATA_DIR = data
  const engine = path.join(data, "engine"); mkdirSync(engine)
  for (const rel of ["src", "pyproject.toml", "requirements.lock"]) cpSync(path.join(savedEngine, rel), path.join(engine, rel), { recursive: true, filter: file => path.basename(file) !== "__pycache__" })
  paths.engine = engine
  for (const [file, fn, marker] of [["managed_data.py", "_step", "KILLSTATA_TEST_STEP"], ["managed_fit.py", "fit_managed_feols", "KILLSTATA_TEST_FIT"]]) {
    const name = path.join(engine, "src/killstata_econometrics_engine", file!)
    writeFileSync(name, readFileSync(name, "utf8") + `\n_fixture_original = ${fn}\ndef ${fn}(*args, **kwargs):\n    import sys\n    sys.stderr.write('${marker}\\n')\n    return _fixture_original(*args, **kwargs)\n`)
  }
  const w = workspacePaths(createWorkspace("前缀缓存工程夹具").id), threadId = randomUUID()
  bindThreadInstructions(w, threadId, captureThreadInstructions(w))
  const panel = "id,g,x,y\n1,A,0,1.1\n2,A,10,2.4\n3,A,20,2.7\n4,A,100,4.2\n5,B,10,5.4\n6,B,20,5.7\n7,B,30,7.3\n8,B,40,8.9\n"
  writeFileSync(path.join(w.inputs, "panel.csv"), panel); writeFileSync(path.join(w.inputs, "extra.csv"), "id,z\n1,1\n2,4\n3,2\n4,7\n5,3\n6,8\n7,6\n8,5\n")
  const spec = parseMainSpec({ dependent: "y", explanatory: ["x"], controls: ["z"], sample: "公开八行工程夹具", fixedEffects: ["g"], clusterBy: ["g"], inference: "显式CRV1", identification: "只验缓存工程，不作科学识别结论", execution: {
    reads: [{ name: "a", inputName: "panel.csv" }, { name: "b", inputName: "extra.csv" }], steps: [
      { kind: "merge", left: "a", right: "b", output: "m", leftOn: ["id"], rightOn: ["id"], relationship: "one_to_one", how: "left", suffixes: ["", "_r"] },
      { kind: "filter", input: "m", output: "f", predicates: [{ column: "id", op: "ge", value: 2 }], match: "all", missing: "exclude" },
      { kind: "winsor", input: "f", output: "v", columns: ["x"], lower: .25, upper: .75, by: ["g"], interpolation: "linear", missing: "preserve" },
      { kind: "unit", input: "v", output: "u", column: "x", factor: .001, from: "千", to: "一" }], data: "u", model: { vcov: "CRV1" } } })
  const scope = { threadId, turnId: randomUUID() as string, mode: "default" as const, modeDeveloperInstructionsSHA256: hash("synthetic fixture turn"), isCurrent: () => true }
  const runtime = path.join(data, "runtime"); for (const rel of ["home", "tmp", "mpl", "jit"]) mkdirSync(path.join(runtime, rel), { recursive: true })
  const calls: any[] = []
  const exec = async (command: string[], cwd: string, env: Record<string, string>, timeout: number) => {
    const isolated = { ...env, HOME: path.join(runtime, "home"), TMPDIR: path.join(runtime, "tmp"), MPLCONFIGDIR: path.join(runtime, "mpl"), NUMBA_CACHE_DIR: path.join(runtime, "jit") }
    const result = await new Promise<any>((resolve, reject) => {
      const child = spawn(command[0]!, command.slice(1), { cwd, env: isolated, stdio: ["ignore", "pipe", "pipe"] }); let stdout = "", stderr = "", timedOut = false
      child.stdout!.on("data", b => stdout += b); child.stderr!.on("data", b => stderr += b)
      const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, Math.min(timeout, 40_000))
      child.once("error", error => { clearTimeout(timer); reject(error) }); child.once("close", exitCode => { clearTimeout(timer); resolve({ exitCode, stdout, stderr, timedOut }) })
    })
    calls.push({ entry: command[3], steps: result.stderr.split("KILLSTATA_TEST_STEP").length - 1, fits: result.stderr.split("KILLSTATA_TEST_FIT").length - 1, result })
    return result
  }
  return { w, spec, scope, panel, exec, calls, data }
}
test("real preview and fit reuse actual frames: four cold steps, zero repeat, one changed suffix", async () => {
  const f = fixture(), first: any = await prepareDataChangePreview(f.w, f.spec, f.scope, f.exec)
  expect(first.cache).toMatchObject({ reused: 0, computed: 4, uncached: 0 })
  expect(f.calls[0]).toMatchObject({ steps: 4, fits: 0 })
  const repeat: any = await prepareDataChangePreview(f.w, f.spec, { ...f.scope, turnId: randomUUID() }, f.exec)
  expect(repeat.cache).toMatchObject({ reused: 4, computed: 0, uncached: 0 }); expect(f.calls[1]).toMatchObject({ steps: 0, fits: 0 })
  expect(repeat.preview).toEqual(first.preview); expect(repeat.binding.preparedRunId).not.toBe(first.binding.preparedRunId)
  const changed = structuredClone(f.spec), step = changed.execution!.steps[3]; if (step?.kind !== "unit") throw Error("unit fixture required"); step.factor = .002
  const changedScope = { ...f.scope, turnId: randomUUID() }, next: any = await prepareDataChangePreview(f.w, changed, changedScope, f.exec)
  expect(next.cache).toMatchObject({ reused: 3, computed: 1, uncached: 0 }); expect(f.calls[2]).toMatchObject({ steps: 1, fits: 0 })
  expect(next.preview.steps.slice(0, 3)).toEqual(first.preview.steps.slice(0, 3)); expect(next.preview.final.proof.contentHash).not.toBe(first.preview.final.proof.contentHash)
  const decision = confirmMainSpec(f.w, f.scope.threadId, changedScope.turnId, changed, next.binding)
  const completed: any = await runManagedExecution(f.w, changedScope, decision.id, f.exec)
  expect(completed.cache).toMatchObject({ reused: 4, computed: 0, uncached: 0 }); expect(f.calls[3]).toMatchObject({ steps: 0, fits: 1 })
  const receipt = readCompletedManagedRun(f.w, completed.runId)!
  expect(receipt.observations.fit.input).toEqual(next.preview.final.proof.lineage); expect(receipt.resultRecord.nobs).toBe(7)
  expect(readFileSync(path.join(f.w.inputs, "panel.csv"), "utf8")).toBe(f.panel)
  writeFileSync(path.join(f.w.inputs, "panel.csv"), f.panel.replace("2,A,10", "2,A,11"))
  const different: any = await prepareDataChangePreview(f.w, changed, { ...f.scope, turnId: randomUUID() }, f.exec)
  expect(different.cache).toMatchObject({ reused: 0, computed: 4 }); expect(f.calls[4]).toMatchObject({ steps: 4, fits: 0 })
  const beforeGroups = readdirSync(path.join(f.w.codexHome, "harness-prefix-cache"))
  await expect(prepareDataChangePreview(f.w, changed, { ...f.scope, turnId: randomUUID() }, async command => {
    const manifest = command[command.indexOf("--manifest") + 1]!, sidecar = path.join(path.dirname(manifest), "prefix-cache.json"), staged = JSON.parse(readFileSync(sidecar, "utf8"))
    expect(staged.entries.length).toBeGreaterThan(0)
    const packet = path.join(path.dirname(manifest), staged.entries[0].packet.path); chmodSync(packet, 0o600); writeFileSync(packet, "changed")
    return { exitCode: 0, stdout: "{}", stderr: "", timedOut: false }
  })).rejects.toThrow()
  expect(readdirSync(path.join(f.w.codexHome, "harness-prefix-cache"))).toEqual(beforeGroups)
  writeFileSync(path.join(f.data, "INTEGRATION-RESULT.json"), JSON.stringify({ calls: f.calls, previewDigestUnchanged: first.receipt.previewDigest === repeat.receipt.previewDigest, fittedRunId: completed.runId, syntheticApproval: true, native: 0, provider: 0 }, null, 2) + "\n")
}, 120_000)
