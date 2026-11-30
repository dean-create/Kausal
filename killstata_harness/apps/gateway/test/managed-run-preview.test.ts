import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { captureThreadInstructions } from "../src/codex-home"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { captureManagedApproval } from "../src/managed-approval"
import { confirmMainSpec, parseMainSpec } from "../src/ledger"
import { readCompletedManagedRun, runManagedExecution } from "../src/managed-run"
import { prepareDataChangePreview } from "../src/data-changes"
import { paths } from "../src/config"
import type { ManagedExec, ManagedRunScope } from "../src/managed-run"

const priorData = process.env.KILLSTATA_DATA_DIR, engine = paths.engine
const cache = path.resolve(import.meta.dir, "../../../.cache")
mkdirSync(cache, { recursive: true })
afterEach(() => { paths.engine = engine; if (priorData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = priorData })
const hash = (raw: string | Buffer) => createHash("sha256").update(raw).digest("hex")
const replace = (file: string, raw: string | Buffer) => { chmodSync(file, 0o600); writeFileSync(file, raw) }
function fixture() {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(cache, "managed-preview-run-"))
  const w = workspacePaths(createWorkspace("预览绑定运行").id), threadId = randomUUID()
  bindThreadInstructions(w, threadId, captureThreadInstructions(w))
  writeFileSync(path.join(w.inputs, "data.csv"), "x,y\n0,1\n1,3.5\n2,6\n3,8.5\n")
  const spec = parseMainSpec({ dependent: "y", explanatory: ["x"], sample: "公开合成", inference: "iid", identification: "固定预览机械验收", execution: {
    reads: [{ name: "a", inputName: "data.csv" }], steps: [], data: "a", model: { vcov: "iid" } } })
  const binding = captureManagedApproval(w, threadId, spec.execution!.reads)
  const decision = confirmMainSpec(w, threadId, "approved", spec, binding)
  const scope: ManagedRunScope = { threadId, turnId: randomUUID(), mode: "default", modeDeveloperInstructionsSHA256: hash("current actual turn"), isCurrent: () => true }
  return { w, spec, binding, decision, scope }
}
const completed = (w: ReturnType<typeof workspacePaths>) => readdirSync(path.join(w.codexHome, "harness-runs")).filter(id => existsSync(path.join(w.codexHome, "harness-runs", id, "completed.json")))
type Frozen = { w: ReturnType<typeof workspacePaths>; scope: ReturnType<typeof fixture>["scope"]; spec: ReturnType<typeof parseMainSpec>; specId: string; runId: string }
let frozen: Frozen | undefined
function cloneFrozen(original: Frozen): Frozen {
  const base = mkdtempSync(path.join(cache, "managed-v2-clone-")), root = path.join(base, path.basename(original.w.root))
  cpSync(original.w.root, root, { recursive: true, preserveTimestamps: true })
  const w = Object.fromEntries(Object.entries(original.w).map(([key, value]) => [key, value.replace(original.w.root, root)])) as Frozen["w"]
  function rebase(directory: string) {
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name), st = lstatSync(file)
      if (st.isDirectory()) rebase(file)
      else if (name.endsWith(".json")) {
        const value = JSON.parse(readFileSync(file, "utf8")); let changed = false
        const visit = (item: any) => { if (item && typeof item === "object") for (const key of Object.keys(item)) {
          if (key === "workspaceRoot" && item[key] === original.w.root) { item[key] = root; changed = true } else visit(item[key])
        } }
        visit(value); if (changed) { chmodSync(file, 0o600); writeFileSync(file, JSON.stringify(value) + "\n"); chmodSync(file, st.mode & 0o777) }
      }
    }
  }
  rebase(path.join(w.inputs, ".ks-managed")); rebase(path.join(w.codexHome, "harness-runs"))
  rmSync(path.join(w.codexHome, "harness-prefix-cache"), { recursive: true, force: true })
  paths.engine = path.join(w.root, "fixture-engine")
  return { ...original, w, scope: { ...original.scope, isCurrent: () => true } }
}
const getFrozen = () => cloneFrozen(frozen ?? JSON.parse(readFileSync(process.env.KILLSTATA_MANAGED_V2_TEST_FIXTURE!, "utf8")))
function locations(command: string[]) { return { manifest: command[command.indexOf("--manifest") + 1]!, output: command[command.indexOf("--output") + 1]! } }
const success = { exitCode: 0, timedOut: false, stdout: "untrusted", stderr: "" }
function replayExecution(f: Frozen, command: string[]) {
  const { manifest, output } = locations(command), run = JSON.parse(readFileSync(manifest, "utf8"))
  const originalRoot = path.join(f.w.codexHome, "harness-runs", f.runId), observed = JSON.parse(readFileSync(path.join(originalRoot, "observed.json"), "utf8"))
  const result = JSON.parse(readFileSync(path.join(originalRoot, "result.json"), "utf8")), preview = readFileSync(path.join(originalRoot, "data.preview.observed.json"))
  for (const key of ["workspaceId", "threadId", "turnId", "runId", "specId", "specRevision", "codeSHA256"]) observed[key] = run[key]
  Object.assign(result.identity, { run_id: run.runId, spec_id: run.specId, code_sha256: run.codeSHA256 })
  const raw = Buffer.from(JSON.stringify(result) + "\n")
  observed.result = { path: "model.result.json", sha256: hash(raw), bytes: raw.length }
  observed.preview = { path: "data.preview.observed.json", sha256: hash(preview), bytes: preview.length }
  mkdirSync(output, { recursive: true }); writeFileSync(path.join(output, "model.result.json"), raw)
  writeFileSync(path.join(output, "run.observed.json"), JSON.stringify(observed) + "\n")
  writeFileSync(path.join(output, "model.result.csv"), readFileSync(path.join(f.w.outputs, `managed/${f.runId}/model.result.csv`)))
  writeFileSync(path.join(output, "data.preview.observed.json"), preview)
  return { ...locations(command), run, observed, result, preview }
}

test("真实preview→原用户确认→固定v2执行；四文件/expected原bytes/独立双去均值beta核对", async () => {
  if (process.env.KILLSTATA_MANAGED_V2_TEST_FIXTURE) frozen = getFrozen()
  else {
    const f = fixture(), inputs = path.resolve(import.meta.dir, "../../web/public/demos/synthetic-panel-v1/inputs")
    for (const name of ["synthetic_panel_predictors.csv", "synthetic_panel_outcomes.csv"]) cpSync(path.join(inputs, name), path.join(f.w.inputs, name))
    paths.engine = path.join(f.w.root, "fixture-engine"); cpSync(engine, paths.engine, { recursive: true })
    const spec = parseMainSpec({ dependent: "y", explanatory: ["x"], sample: "公开合成48行面板", fixedEffects: ["unit_id", "year"], clusterBy: ["unit_id"], inference: "显式CRV1", identification: "仅工程夹具，不作研究识别声明", execution: {
      reads: [{ name: "a", inputName: "synthetic_panel_predictors.csv" }, { name: "b", inputName: "synthetic_panel_outcomes.csv" }], steps: [{ kind: "merge", left: "a", right: "b", output: "m", leftOn: ["unit_id", "year"], rightOn: ["unit_id", "year"], relationship: "one_to_one", how: "inner", suffixes: ["", "_right"] }], data: "m", model: { vcov: "CRV1" } } })
    const runtime = path.join(f.w.repro, "fixture-runtime")
    for (const dir of ["home", "tmp", "mpl", "jit-cache"]) mkdirSync(path.join(runtime, dir), { recursive: true })
    let actualCalls = 0
    const actual: ManagedExec = async (command, cwd, env, timeout) => {
      actualCalls++; expect(env.PATH).toBe(path.dirname(command[0]!) + ":/usr/bin:/bin")
      expect(env.PYTHONPATH).toEndWith("/code/src")
      const isolated = { ...env, HOME: path.join(runtime, "home"), TMPDIR: path.join(runtime, "tmp"), MPLCONFIGDIR: path.join(runtime, "mpl"), NUMBA_CACHE_DIR: path.join(runtime, "jit-cache") }
      const outcome = await new Promise<typeof success>((resolve, reject) => {
        const child = spawn(command[0]!, command.slice(1), { cwd, env: isolated, stdio: ["ignore", "pipe", "pipe"] }); let stdout = "", stderr = "", timedOut = false
        child.stdout.on("data", chunk => { stdout += chunk }); child.stderr.on("data", chunk => { stderr += chunk })
        const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, timeout)
        child.on("error", error => { clearTimeout(timer); reject(error) }); child.on("close", exitCode => { clearTimeout(timer); resolve({ exitCode: exitCode!, stdout, stderr, timedOut }) })
      })
      writeFileSync(path.join(cache, `managed-v2-actual-${actualCalls}.json`), JSON.stringify({ command, cwd, env: isolated, outcome }) + "\n")
      expect(outcome.exitCode).toBe(0); return outcome
    }
    const ready = await prepareDataChangePreview(f.w, spec, f.scope, actual), decision = confirmMainSpec(f.w, f.scope.threadId, "approved-preview", spec, ready.binding)
    const scope = { ...f.scope, turnId: "later-run-turn" }, run = await runManagedExecution(f.w, scope, decision.id, actual)
    frozen = { w: f.w, scope, spec, specId: decision.id, runId: run.runId }
    writeFileSync(path.join(cache, "managed-v2-frozen-fixture.json"), JSON.stringify(frozen) + "\n")
    expect(actualCalls).toBe(2)
  }
  const f = frozen!, r = readCompletedManagedRun(f.w, f.runId)!
  expect(r.version).toBe(2); expect(r.artifacts.map(a => path.basename(a.path))).toEqual(["model.result.json", "model.result.csv", "run.observed.json", "data.preview.observed.json"])
  expect(r.observations.fit.physical_count).toBe(48); expect(r.observations.fit.statistical_nobs).toBe(48)
  const original = readFileSync(path.join(f.w.codexHome, "harness-runs", r.executionBinding.preparedRunId, "preview.observed.json"))
  expect(readFileSync(path.join(f.w.inputs, ".ks-managed", f.runId, "expected-preview.json"))).toEqual(original)
  expect(lstatSync(path.join(f.w.inputs, ".ks-managed", f.runId, "expected-preview.json")).mode & 0o777).toBe(0o444)
  expect(r.preview?.expected).toEqual({ sha256: hash(original), bytes: original.length })
  expect(r.preview?.preparedRunId).toBe(r.executionBinding.preparedRunId); expect(r.preview?.preparedRunId).not.toBe(f.runId)
  for (const artifact of r.artifacts) { const raw = readFileSync(path.join(f.w.outputs, artifact.path)); expect(hash(raw)).toBe(artifact.sha256); expect(raw.length).toBe(artifact.bytes) }
  const readCSV = (name: string) => readFileSync(path.join(f.w.inputs, name), "utf8").trim().split("\n").slice(1).map(line => line.trim().split(","))
  const x = readCSV("synthetic_panel_predictors.csv"), y = new Map(readCSV("synthetic_panel_outcomes.csv").map(row => [row.slice(0, 2).join(":"), Number(row[2])]))
  const rows = x.map(row => ({ unit: row[0], year: row[1], x: Number(row[2]), y: y.get(row.slice(0, 2).join(":"))! }))
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length
  const residual = (key: "x" | "y") => rows.map(row => row[key] - mean(rows.filter(v => v.unit === row.unit).map(v => v[key])) - mean(rows.filter(v => v.year === row.year).map(v => v[key])) + mean(rows.map(v => v[key])))
  const dx = residual("x"), dy = residual("y"), beta = dx.reduce((sum, v, i) => sum + v * dy[i]!, 0) / dx.reduce((sum, v) => sum + v * v, 0)
  expect(beta).toBeCloseTo(2.5, 12); expect(r.resultRecord.coefficients.estimate[0]).toBeCloseTo(beta, 12)
}, 60_000)

test("当前新运行必须原user决定和私有ready预览；旧批准或公开伪预览均0执行", async () => {
  for (const kind of ["missing", "public", "model", "unknown"] as const) {
    const f = fixture(); let calls = 0
    if (kind === "public") {
      const publicRoot = path.join(f.w.repro, "preview-" + f.binding.preparedRunId)
      mkdirSync(publicRoot); writeFileSync(path.join(publicRoot, "preview.observed.json"), JSON.stringify({ status: "ready", approved: true }))
    }
    if (kind === "model") {
      const file = path.join(f.w.root, "ledger", f.scope.threadId + ".json"), entries = JSON.parse(readFileSync(file, "utf8"))
      entries[0].decidedBy = "model"; writeFileSync(file, JSON.stringify(entries))
    }
    await expect(runManagedExecution(f.w, f.scope, kind === "unknown" ? "f".repeat(16) : f.decision.id, async () => {
      calls++; return { exitCode: 1, timedOut: false, stdout: "public ready", stderr: "" }
    })).rejects.toThrow()
    expect(calls).toBe(0); expect(completed(f.w)).toEqual([])
  }
})

test("Plan/错thread/取消作用域在任何固定执行前拒绝", async () => {
  const f = fixture(); let calls = 0
  for (const scope of [{ ...f.scope, mode: "plan" as const }, { ...f.scope, threadId: randomUUID() }, { ...f.scope, isCurrent: () => false }]) {
    await expect(runManagedExecution(f.w, scope, f.decision.id, async () => {
      calls++; return { exitCode: 1, timedOut: false, stdout: "", stderr: "" }
    })).rejects.toThrow()
  }
  expect(calls).toBe(0); expect(completed(f.w)).toEqual([])
})

test.skipIf(!process.env.KILLSTATA_MANAGED_V2_PREVIEW_BASELINE)("复用旧真实纯预览的前置负控：source/原blob/实现/spec/公开伪造/取消均0执行", async () => {
  const metadata = JSON.parse(readFileSync(process.env.KILLSTATA_MANAGED_V2_PREVIEW_BASELINE!, "utf8")), prior = JSON.parse(readFileSync(metadata.receipt, "utf8")), f = fixture()
  const spec = parseMainSpec(prior.spec)
  for (const input of prior.prepared.inputs) cpSync(path.join(metadata.workspace, "inputs/.ks-managed", prior.preparedRunId, "inputs", input.inputName), path.join(f.w.inputs, input.inputName))
  paths.engine = path.join(f.w.root, "fixture-engine"); cpSync(engine, paths.engine, { recursive: true })
  const ready = await prepareDataChangePreview(f.w, spec, f.scope, async command => {
    const { manifest, output } = locations(command), run = JSON.parse(readFileSync(manifest, "utf8")), observation = JSON.parse(readFileSync(metadata.rawObservation, "utf8"))
    for (const key of ["workspaceId", "threadId", "turnId", "preparedRunId", "codeSHA256"]) observation[key] = run[key]
    mkdirSync(output); writeFileSync(path.join(output, "preview.observed.json"), JSON.stringify(observation) + "\n"); return success
  })
  const decision = confirmMainSpec(f.w, f.scope.threadId, "approved-ready", spec, ready.binding)
  const base: Frozen = { w: f.w, scope: f.scope, spec, specId: decision.id, runId: randomUUID() }
  for (const kind of ["source", "blob", "public", "code", "spec", "plan", "thread", "cancel", "python"] as const) {
    const c = cloneFrozen(base), blob = path.join(c.w.codexHome, "harness-runs", ready.binding.preparedRunId, "preview.observed.json"); let calls = 0
    if (kind === "source") replace(path.join(c.w.inputs, spec.execution!.reads[0]!.inputName), "same-name changed-source")
    if (kind === "blob") writeFileSync(blob, "changed private original blob")
    if (kind === "public") { renameSync(blob, blob + ".saved"); writeFileSync(path.join(c.w.repro, "preview-" + ready.binding.preparedRunId, "preview.observed.json"), JSON.stringify(ready.preview)) }
    if (kind === "code") writeFileSync(path.join(paths.engine, "src/added.py"), "# changed implementation\n")
    if (kind === "spec") { const file = path.join(c.w.root, "ledger", c.scope.threadId + ".json"), ledger = JSON.parse(readFileSync(file, "utf8")); ledger.find((d: any) => d.id === c.specId).spec.inference = "changed"; writeFileSync(file, JSON.stringify(ledger)) }
    if (kind === "plan") c.scope.mode = "plan"
    if (kind === "thread") c.scope.threadId = randomUUID()
    if (kind === "cancel") c.scope.isCurrent = () => false
    const selected = process.env.KILLSTATA_PYTHON
    if (kind === "python") process.env.KILLSTATA_PYTHON = paths.python + ".other"
    try {
      await expect(runManagedExecution(c.w, c.scope, c.specId, async () => { calls++; return success })).rejects.toThrow()
      expect(calls).toBe(0); expect(completed(c.w)).toEqual([])
    } finally { if (selected === undefined) delete process.env.KILLSTATA_PYTHON; else process.env.KILLSTATA_PYTHON = selected }
  }
})

test.skipIf(!process.env.KILLSTATA_MANAGED_V1_TEST_FIXTURE)("旧v1冻结事实只读兼容：只改clone的workspaceRoot，不调用Python", () => {
  const old = JSON.parse(readFileSync(process.env.KILLSTATA_MANAGED_V1_TEST_FIXTURE!, "utf8")), r = JSON.parse(readFileSync(path.join(old.w.codexHome, "harness-runs", old.runId, "completed.json"), "utf8"))
  const cloned = cloneFrozen({ ...old, scope: { threadId: r.threadId, turnId: r.turnId, mode: "default", modeDeveloperInstructionsSHA256: r.modeDeveloperInstructionsSHA256, isCurrent: () => true }, spec: r.spec, specId: r.specId })
  const value = readCompletedManagedRun(cloned.w, cloned.runId)!
  expect(value.version).toBe(1); expect(value.artifacts).toHaveLength(3); expect(value).not.toHaveProperty("preview")
  for (const item of value.artifacts) expect(readFileSync(path.join(cloned.w.outputs, item.path))).toEqual(readFileSync(path.join(old.w.outputs, item.path)))
  replace(path.join(cloned.w.inputs, r.prepared.inputs[0].inputName), "later live input")
  expect(readCompletedManagedRun(cloned.w, cloned.runId)?.version).toBe(1)
})

test("冻结真实事实的fake执行：正常可完成，取消/字节/观测/locator变异均不发布新completed", async () => {
  for (const kind of ["positive", "source", "original", "expected", "expectedMode", "execution", "code", "cancel", "turn", "read", "step", "mapping", "previewValue", "statistics", "locator", "duplicate", "nonfinite", "missing", "timeout", "exit"] as const) {
    const f = getFrozen(), before = completed(f.w); let calls = 0
    const exec: ManagedExec = async command => {
      calls++; const p = replayExecution(f, command), observedFile = path.join(p.output, "run.observed.json"), previewFile = path.join(p.output, "data.preview.observed.json")
      if (kind === "source") replace(path.join(f.w.inputs, f.spec.execution!.reads[0]!.inputName), "changed live input")
      if (kind === "original") replace(path.join(f.w.codexHome, "harness-runs", p.run.preview.preparedRunId, "preview.observed.json"), "changed original")
      if (kind === "expected") replace(path.join(path.dirname(p.manifest), "expected-preview.json"), Buffer.concat([readFileSync(path.join(path.dirname(p.manifest), "expected-preview.json")), Buffer.from(" ")]))
      if (kind === "expectedMode") chmodSync(path.join(path.dirname(p.manifest), "expected-preview.json"), 0o644)
      if (kind === "execution") replace(p.manifest, "{}")
      if (kind === "code") writeFileSync(path.join(paths.engine, "src/extra.py"), "# added during execution")
      if (kind === "cancel") f.scope.isCurrent = () => false
      if (kind === "turn") f.scope.turnId = "changed-turn"
      if (kind === "read") p.observed.reads[0].receipt.sourcePositions.reverse()
      if (kind === "step") p.observed.steps[0].after.rows--
      if (kind === "mapping") p.observed.fit.input_mapping.reverse()
      if (kind === "previewValue" || kind === "statistics") {
        const preview = JSON.parse(p.preview.toString())
        if (kind === "previewValue") preview.final.proof.contentHash = "0".repeat(64)
        else preview.final.statistics.columns[0].missing = -1
        const raw = Buffer.from(JSON.stringify(preview) + "\n"); writeFileSync(previewFile, raw)
        p.observed.preview = { path: "data.preview.observed.json", sha256: hash(raw), bytes: raw.length }
      }
      if (kind === "locator") p.observed.preview.path = "elsewhere.json"
      if (kind === "duplicate") { const raw = p.preview.toString().replace('"version": 1', '"version": 1,"version":1'); expect(raw).not.toBe(p.preview.toString()); writeFileSync(previewFile, raw); p.observed.preview = { path: "data.preview.observed.json", sha256: hash(raw), bytes: Buffer.byteLength(raw) } }
      if (kind === "nonfinite") { const raw = p.preview.toString().replace('"version": 1', '"version": 1e999'); expect(raw).not.toBe(p.preview.toString()); writeFileSync(previewFile, raw); p.observed.preview = { path: "data.preview.observed.json", sha256: hash(raw), bytes: Buffer.byteLength(raw) } }
      if (kind === "missing") renameSync(previewFile, previewFile + ".saved")
      writeFileSync(observedFile, JSON.stringify(p.observed) + "\n")
      return { ...success, timedOut: kind === "timeout", exitCode: kind === "exit" ? 1 : 0 }
    }
    if (kind === "positive") { const value = await runManagedExecution(f.w, f.scope, f.specId, exec); expect(readCompletedManagedRun(f.w, value.runId)?.version).toBe(2); expect(completed(f.w)).toHaveLength(before.length + 1) }
    else { await expect(runManagedExecution(f.w, f.scope, f.specId, exec)).rejects.toThrow(); expect(completed(f.w)).toEqual(before) }
    expect(calls).toBe(1)
  }
}, 60_000)

test("v2私有读回核原批准/expected原bytes/实际完整preview；public不补签且历史不依live", () => {
  const base = getFrozen(), receipt = readCompletedManagedRun(base.w, base.runId)!
  expect(receipt.version).toBe(2)
  const mutations: [string, (f: Frozen, r: any, file: string) => void][] = [
    ["user", (f, r) => { const file = path.join(f.w.root, "ledger", r.threadId + ".json"), entries = JSON.parse(readFileSync(file, "utf8")); entries.find((d: any) => d.id === r.specId).decidedBy = "model"; writeFileSync(file, JSON.stringify(entries)) }],
    ["binding", (_, r) => { r.executionBinding.preparedRunId = randomUUID() }],
    ["spec", (_, r) => { r.spec.inference = "changed" }],
    ["previewId", (_, r) => { r.preview.preparedRunId = randomUUID() }],
    ["previewDigest", (_, r) => { r.preview.previewDigest = "0".repeat(64) }],
    ["expectedHash", (_, r) => { r.preview.expected.sha256 = "0".repeat(64) }],
    ["expectedBytes", (_, r) => { r.preview.expected.bytes++ }],
    ["inventory", (_, r) => { r.artifacts.pop() }],
    ["observedLocator", (_, r) => { r.preview.observed.path = "managed/foreign/data.preview.observed.json" }],
    ["extraField", (_, r) => { r.preview.approved = true }],
    ["expectedRaw", (f) => { const file = path.join(f.w.inputs, ".ks-managed", f.runId, "expected-preview.json"); replace(file, Buffer.concat([readFileSync(file), Buffer.from(" ")])) }],
    ["expectedMode", (f) => chmodSync(path.join(f.w.inputs, ".ks-managed", f.runId, "expected-preview.json"), 0o644)],
    ["originalRaw", (f, r) => replace(path.join(f.w.codexHome, "harness-runs", r.executionBinding.preparedRunId, "preview.observed.json"), "tampered")],
    ["originalReceipt", (f, r) => { const file = path.join(f.w.codexHome, "harness-runs", r.executionBinding.preparedRunId, "preview.json"), value = JSON.parse(readFileSync(file, "utf8")); value.preview.final.proof.contentHash = "0".repeat(64); writeFileSync(file, JSON.stringify(value)) }],
    ["privateMissing", (_, __, file) => renameSync(file, file + ".saved")],
    ["privateMode", (_, __, file) => chmodSync(file, 0o644)],
    ["privateLink", (_, __, file) => { renameSync(file, file + ".saved"); symlinkSync(file + ".saved", file) }],
    ["actualSameNValues", (_, r, file) => { const value = JSON.parse(readFileSync(file, "utf8")); value.final.proof.contentHash = "0".repeat(64); const raw = Buffer.from(JSON.stringify(value) + "\n"); writeFileSync(file, raw); Object.assign(r.preview.observed, { sha256: hash(raw), bytes: raw.length }); Object.assign(r.artifacts[3], r.preview.observed); Object.assign(r.observations.preview, { sha256: hash(raw), bytes: raw.length }) }],
  ]
  for (const [kind, mutate] of mutations) {
    const f = cloneFrozen(base), privateRoot = path.join(f.w.codexHome, "harness-runs", f.runId), completedFile = path.join(privateRoot, "completed.json"), r = JSON.parse(readFileSync(completedFile, "utf8"))
    mutate(f, r, path.join(privateRoot, "data.preview.observed.json"))
    if (kind === "actualSameNValues") { const raw = Buffer.from(JSON.stringify(r.observations) + "\n"); writeFileSync(path.join(privateRoot, "observed.json"), raw); Object.assign(r.observed, { sha256: hash(raw), bytes: raw.length }); Object.assign(r.artifacts[2], r.observed) }
    writeFileSync(completedFile, JSON.stringify(r) + "\n")
    expect(() => readCompletedManagedRun(f.w, f.runId)).toThrow()
  }
  const f = cloneFrozen(base)
  for (const input of receipt.prepared.inputs) replace(path.join(f.w.inputs, input.inputName), "later live data")
  writeFileSync(path.join(paths.engine, "src/new.py"), "# later implementation")
  for (const artifact of receipt.artifacts) replace(path.join(f.w.outputs, artifact.path), "public forgery")
  expect(readCompletedManagedRun(f.w, f.runId)?.preview).toEqual(receipt.preview)
}, 30_000)

test("direct-locators：复用冻结事实的fake成功返回四原receipt定位，取消/失败无完成响应", async () => {
  for (const kind of ["positive", "cancel", "exit"] as const) {
    const f = getFrozen(), before = completed(f.w); let calls = 0, returned: unknown
    const exec: ManagedExec = async command => {
      calls++; replayExecution(f, command)
      if (kind === "cancel") f.scope.isCurrent = () => false
      return { ...success, exitCode: kind === "exit" ? 1 : 0 }
    }
    if (kind === "positive") {
      const value = await runManagedExecution(f.w, f.scope, f.specId, exec), receipt = readCompletedManagedRun(f.w, value.runId)!
      expect(value.status).toBe("completed"); expect(value.artifacts).toEqual(receipt.artifacts); expect(value.artifacts).toHaveLength(4)
      expect(value.artifacts.map(item => path.basename(item.path))).toEqual(["model.result.json", "model.result.csv", "run.observed.json", "data.preview.observed.json"])
      expect(value.artifacts[0]).toEqual(value.result)
      for (const item of value.artifacts) { const raw = readFileSync(path.join(f.w.outputs, item.path)); expect(item.sha256).toBe(hash(raw)); expect(item.bytes).toBe(raw.length) }
      expect(Object.keys(value).sort()).toEqual(["runId", "specId", "status", "result", "resultSummary", "artifacts", "physicalCount", "statisticalNobs", "cache", "qualityGate"].sort())
      expect(value.qualityGate.status).toBe("passed")
      expect(completed(f.w)).toHaveLength(before.length + 1)
    } else {
      await expect((async () => { returned = await runManagedExecution(f.w, f.scope, f.specId, exec) })()).rejects.toThrow()
      expect(returned).toBeUndefined(); expect(completed(f.w)).toEqual(before)
    }
    expect(calls).toBe(1)
  }
}, 60_000)
