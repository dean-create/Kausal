import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { paths } from "../src/config"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { captureThreadInstructions } from "../src/codex-home"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { parseMainSpec } from "../src/ledger"

const priorData = process.env.KILLSTATA_DATA_DIR, priorPython = process.env.KILLSTATA_PYTHON, engine = paths.engine
const cacheRoot = path.resolve(import.meta.dir, "../../../.cache")
mkdirSync(cacheRoot, { recursive: true })
const cache = mkdtempSync(path.join(cacheRoot, "s05-preview-service-")), baseline = process.env.KILLSTATA_PREVIEW_TEST_OBSERVATION ?? path.join(cache, "actual-observed.json")
afterEach(() => {
  paths.engine = engine
  if (priorData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = priorData
  if (priorPython === undefined) delete process.env.KILLSTATA_PYTHON; else process.env.KILLSTATA_PYTHON = priorPython
})
const hash = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
const api = async () => { const file = path.resolve(import.meta.dir, "../src/data-changes.ts"); expect(existsSync(file)).toBe(true); return import(file) }
function fixture() {
  mkdirSync(cache, { recursive: true }); process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(cache, "fixture-"))
  const w = workspacePaths(createWorkspace("合成预览").id), threadId = randomUUID()
  bindThreadInstructions(w, threadId, captureThreadInstructions(w))
  paths.engine = path.join(process.env.KILLSTATA_DATA_DIR, "fakeengine"); cpSync(engine, paths.engine, { recursive: true })
  // 仅自有代码副本：预览一旦误入拟合/保存入口就失败。
  for (const [name, fn] of [["managed_fit.py", "fit_managed_feols"], ["save_result.py", "save_result"]]) {
    const file = path.join(paths.engine, "src/killstata_econometrics_engine", name!)
    writeFileSync(file, readFileSync(file, "utf8") + `\ndef ${fn}(*args, **kwargs):\n    raise RuntimeError('preview must not fit/save')\n`)
  }
  const panel = "id,g,x,y\n1,A,0,1\n2,A,10,2\n3,A,20,3\n4,A,100,4\n5,B,10,5\n6,B,20,6\n7,B,30,7\n8,B,40,8\n"
  const extra = "id,z\n1,1\n2,2\n3,3\n4,4\n5,5\n6,6\n7,7\n8,8\n"
  writeFileSync(path.join(w.inputs, "panel.csv"), panel); writeFileSync(path.join(w.inputs, "extra.csv"), extra)
  const spec = parseMainSpec({ dependent: "y", explanatory: ["x"], controls: ["z"], sample: "合成", fixedEffects: [], clusterBy: [], inference: "iid", identification: "机械预览", execution: {
    reads: [{ name: "a", inputName: "panel.csv" }, { name: "b", inputName: "extra.csv" }], steps: [
      { kind: "merge", left: "a", right: "b", output: "m", leftOn: ["id"], rightOn: ["id"], relationship: "one_to_one", how: "left", suffixes: ["", "_r"] },
      { kind: "filter", input: "m", output: "f", predicates: [{ column: "id", op: "ge", value: 2 }], match: "all", missing: "exclude" },
      { kind: "winsor", input: "f", output: "v", columns: ["x"], lower: .25, upper: .75, by: ["g"], interpolation: "linear", missing: "preserve" },
      { kind: "unit", input: "v", output: "u", column: "x", factor: .001, from: "千", to: "一" }], data: "u", model: { vcov: "iid" } } })
  return { w, spec, scope: { threadId, turnId: randomUUID() as string, mode: "default" as "default" | "plan", isCurrent: () => true }, panel, extra }
}
type Fixture = ReturnType<typeof fixture>
function locations(command: string[]) { return { manifest: command[command.indexOf("--manifest") + 1]!, output: command[command.indexOf("--output") + 1]! } }
function fake(command: string[], observedFile = baseline) {
  const { manifest, output } = locations(command), run = JSON.parse(readFileSync(manifest, "utf8")), observed = JSON.parse(readFileSync(observedFile, "utf8"))
  for (const key of ["workspaceId", "threadId", "turnId", "preparedRunId", "codeSHA256"]) observed[key] = run[key]
  mkdirSync(output); writeFileSync(path.join(output, "preview.observed.json"), JSON.stringify(observed) + "\n")
  return { observed, output, manifest, outcome: { exitCode: 0, stdout: "untrusted", stderr: "", timedOut: false } }
}
async function actual(command: string[], cwd: string, env: Record<string, string>, timeout: number, observedFile = baseline) {
  expect(command.slice(1, 4)).toEqual(["-P", "-m", "killstata_econometrics_engine.managed_preview"])
  expect(Object.keys(env).sort()).toEqual(["MPLBACKEND", "PATH", "PYTHONDONTWRITEBYTECODE", "PYTHONHASHSEED", "PYTHONPATH"])
  expect(env.PYTHONPATH).toEndWith("/code/src"); expect(env.PATH).toBe(path.dirname(command[0]!) + ":/usr/bin:/bin")
  if (existsSync(observedFile)) return fake(command, observedFile).outcome
  const runtime = path.join(cache, "actual-runtime")
  for (const name of ["home", "tmp", "mpl", "jit-cache"]) mkdirSync(path.join(runtime, name), { recursive: true })
  const isolated = { ...env, HOME: path.join(runtime, "home"), TMPDIR: path.join(runtime, "tmp"), MPLCONFIGDIR: path.join(runtime, "mpl"), NUMBA_CACHE_DIR: path.join(runtime, "jit-cache") }
  const result = await new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { cwd, env: isolated, stdio: ["ignore", "pipe", "pipe"] }); let stdout = "", stderr = "", timedOut = false
    child.stdout.on("data", b => { stdout += b }); child.stderr.on("data", b => { stderr += b })
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, timeout)
    child.on("error", error => { clearTimeout(timer); reject(error) }); child.on("close", exitCode => { clearTimeout(timer); resolve({ exitCode, stdout, stderr, timedOut }) })
  })
  const { output } = locations(command)
  writeFileSync(path.join(cache, observedFile === baseline ? "actual-exec.json" : "actual-alias-exec.json"), JSON.stringify({ command, cwd, env: isolated, result }) + "\n")
  if (existsSync(path.join(output, "preview.observed.json"))) cpSync(path.join(output, "preview.observed.json"), observedFile, { errorOnExist: true, force: false })
  expect(result.exitCode).toBe(0); return result
}
const receipts = (f: Fixture) => readdirSync(path.join(f.w.codexHome, "harness-runs")).filter(id => existsSync(path.join(f.w.codexHome, "harness-runs", id, "preview.json")))

test("合法读别名逆序仍按计划左右来源核对，不把JSON键序当数据顺序", async () => {
  const service = await api(), f = fixture(), plan = f.spec.execution!
  plan.reads[0]!.name = "predictors"; plan.reads[1]!.name = "outcomes"
  const merge = plan.steps[0]; if (merge?.kind !== "merge") throw Error("fixture needs merge")
  merge.left = "predictors"; merge.right = "outcomes"
  const observedFile = process.env.KILLSTATA_PREVIEW_ALIAS_TEST_OBSERVATION ?? path.join(cache, "actual-alias-observed.json")
  const ready = await service.prepareDataChangePreview(f.w, f.spec, f.scope, (command, cwd, env, timeout) => actual(command, cwd, env, timeout, observedFile))
  expect(Object.keys(ready.preview.steps[0].before)).toEqual(["outcomes", "predictors"])
  expect(ready.preview.steps[0].identityDelta.sources.map((s: any) => s.source_ref)).toEqual(["predictors", "outcomes"])
  expect(ready.preview.final.proof.rows).toBe(7)
  expect(service.readDataChangePreview(f.w, ready.binding.preparedRunId)).toEqual(ready.receipt)
}, 30_000)

test("固定CLI完整四步，仅ready私有原字节；冻结读回与跨回合current分离", async () => {
  const service = await api(), f = fixture(), value = await service.prepareDataChangePreview(f.w, f.spec, f.scope, actual)
  const id = value.binding.preparedRunId, privateRoot = path.join(f.w.codexHome, "harness-runs", id)
  expect(receipts(f)).toEqual([id]); expect(value.preview.status).toBe("ready"); expect(value.preview.steps).toHaveLength(4)
  expect(value.preview.final.proof.rows).toBe(7)
  expect(value.preview.final.statistics.units).toEqual({ status: "changed", count: 7, keys: ["x"] })
  expect(value.preview.steps[2].after.statistics.units).toEqual({ status: "unknown", count: null, keys: null })
  expect(value.qualityGate.status).toBe("passed")
  expect(value.qualityGate.blocked).toBe(false)
  expect(value.preview.steps[3].after.proof.contentHash).not.toBe(value.preview.steps[3].before.v.proof.contentHash)
  const publicRaw = readFileSync(path.join(f.w.repro, "preview-" + id, "preview.observed.json")), privateRaw = readFileSync(path.join(privateRoot, "preview.observed.json"))
  expect(privateRaw).toEqual(publicRaw); expect(value.receipt.observed).toEqual({ sha256: hash(privateRaw), bytes: privateRaw.length })
  expect(value.receipt.python.executable).toBe(paths.python); expect(value.receipt.python.sha256).toHaveLength(64)
  expect(service.readDataChangePreview(f.w, id)).toEqual(value.receipt)
  expect(service.assertDataChangePreviewCurrent(f.w, f.spec, { ...f.scope, turnId: "later-turn" }, id)).toEqual(value.receipt)
  const privateFile = path.join(privateRoot, "preview.json"), original = readFileSync(privateFile)
  const mutations = [
    (r: any) => { r.preview.steps[0].directInputs[0].proof.contentHash = "0".repeat(64) },
    (r: any) => { r.binding.contextDigest = "0".repeat(64) },
    (r: any) => { r.preview.final.proof.lineage.components[0].namespace = "0".repeat(64) },
    (r: any) => { r.observed.sha256 = "0".repeat(64) },
    (r: any) => { r.previewDigest = "0".repeat(64) },
    (r: any) => { r.threadId = randomUUID() },
  ]
  for (const mutate of mutations) { const changed = structuredClone(value.receipt); mutate(changed); writeFileSync(privateFile, JSON.stringify(changed)); expect(() => service.readDataChangePreview(f.w, id)).toThrow(); writeFileSync(privateFile, original) }
  const blob = path.join(privateRoot, "preview.observed.json"); writeFileSync(blob, "tampered"); expect(() => service.readDataChangePreview(f.w, id)).toThrow(); writeFileSync(blob, privateRaw)
  chmodSync(blob, 0o644); expect(() => service.readDataChangePreview(f.w, id)).toThrow(); chmodSync(blob, 0o600)
  renameSync(blob, blob + ".saved"); symlinkSync(blob + ".saved", blob); expect(() => service.readDataChangePreview(f.w, id)).toThrow(); renameSync(blob + ".saved", blob)
  writeFileSync(path.join(f.w.inputs, "panel.csv"), f.panel.replace("2,A,10", "2,A,11"))
  expect(service.readDataChangePreview(f.w, id)).toEqual(value.receipt)
  expect(() => service.assertDataChangePreviewCurrent(f.w, f.spec, f.scope, id)).toThrow()
  writeFileSync(path.join(f.w.inputs, "panel.csv"), f.panel)
  writeFileSync(path.join(paths.engine, "src/new.py"), "# later implementation\n")
  expect(service.readDataChangePreview(f.w, id)).toEqual(value.receipt)
  expect(() => service.assertDataChangePreviewCurrent(f.w, f.spec, f.scope, id)).toThrow()
  expect(readFileSync(path.join(f.w.inputs, "extra.csv"), "utf8")).toBe(f.extra)
}, 30_000)

test("Plan/过期scope/坏spec在exec前拒绝", async () => {
  const service = await api(), f = fixture(); let calls = 0
  const never = async () => { calls++; throw new Error("must not execute") }
  for (const scope of [{ ...f.scope, mode: "plan" }, { ...f.scope, isCurrent: () => false }, { ...f.scope, threadId: "../foreign" }])
    await expect(service.prepareDataChangePreview(f.w, f.spec, scope, never)).rejects.toThrow()
  await expect(service.prepareDataChangePreview(f.w, { ...f.spec, execution: undefined }, f.scope, never)).rejects.toThrow()
  expect(calls).toBe(0)
}, 30_000)

test("fake负控：取消/源/读法/live与snapshot代码/原manifest/结构/嵌套归属/已存在/执行失败均拒，不发布receipt", async () => {
  const service = await api()
  expect(existsSync(baseline)).toBe(true)
  for (const kind of ["cancel", "turn", "source", "read", "livecode", "snapshotcode", "manifest", "plan", "failed", "status", "nestedID", "upstreamProof", "origin", "parameter", "final", "identitySummary", "cutoff", "readSHA", "receiptHash", "libraryVersion", "nonfinite", "duplicate", "existingBlob", "existingReceipt", "timeout", "exit"] as const) {
    const f = fixture(); let current = true
    f.scope.isCurrent = () => current
    const exec = async (command: string[]) => {
      const p = fake(command), id = p.observed.preparedRunId, file = path.join(p.output, "preview.observed.json")
      if (kind === "cancel") current = false
      if (kind === "turn") f.scope.turnId = "changed-turn"
      if (kind === "source") writeFileSync(path.join(f.w.inputs, "panel.csv"), "changed")
      if (kind === "read") { mkdirSync(path.join(f.w.inputs, ".ks-meta"), { recursive: true }); writeFileSync(path.join(f.w.inputs, ".ks-meta/panel.csv.read.json"), "{}") }
      if (kind === "livecode") writeFileSync(path.join(paths.engine, "src/new.py"), "# changed\n")
      if (kind === "snapshotcode") { const code = path.join(path.dirname(p.manifest), "code/src/sitecustomize.py"); chmodSync(code, 0o644); writeFileSync(code, "# changed\n") }
      if (kind === "manifest") { chmodSync(p.manifest, 0o644); writeFileSync(p.manifest, "{}") }
      if (kind === "plan") p.observed.preview.plan.data = "a"
      if (kind === "failed") { p.observed.preview.status = "failed"; p.observed.preview.final = null; p.observed.preview.error = { code: "INVALID_ARGUMENT" } }
      if (kind === "status") p.observed.preview.status = "completed"
      if (kind === "nestedID") p.observed.preview.steps[0].after.mapping[0][0] = "row:v2:" + "0".repeat(64) + ":2"
      if (kind === "upstreamProof") p.observed.preview.steps[1].before.m.proof.columns.reverse()
      if (kind === "origin") p.observed.preview.steps[1].directInputs[0].origin.prefixHash = "0".repeat(64)
      if (kind === "parameter") p.observed.preview.steps[3].parameters.factor = 2
      if (kind === "final") p.observed.preview.final = p.observed.preview.reads[0].state
      if (kind === "identitySummary") p.observed.preview.steps[0].identityDelta.sources[0].source_ref = "foreign"
      if (kind === "cutoff") p.observed.preview.steps[2].effective.cutoffs[0].column = "foreign"
      if (kind === "readSHA") p.observed.preview.reads[0].receipt.rowIdentity.readSha256 = "0".repeat(64)
      if (kind === "receiptHash") p.observed.preview.steps[0].directInputs[0].origin.receiptHash = "0".repeat(64)
      if (kind === "libraryVersion") p.observed.preview.implementation.pandas = "foreign"
      writeFileSync(file, JSON.stringify(p.observed) + "\n")
      if (kind === "nonfinite") writeFileSync(file, readFileSync(file, "utf8").replace('"version":1', '"version":1e999'))
      if (kind === "duplicate") writeFileSync(file, readFileSync(file, "utf8").replace('"version":1', '"version":1,"version":1'))
      if (kind === "existingBlob" || kind === "existingReceipt") writeFileSync(path.join(f.w.codexHome, "harness-runs", id, kind === "existingBlob" ? "preview.observed.json" : "preview.json"), "preexisting", { mode: 0o600 })
      return { ...p.outcome, timedOut: kind === "timeout", exitCode: kind === "exit" ? 1 : 0 }
    }
    await expect(service.prepareDataChangePreview(f.w, f.spec, f.scope, exec)).rejects.toThrow()
    if (kind === "existingReceipt") { expect(receipts(f)).toHaveLength(1); expect(readFileSync(path.join(f.w.codexHome, "harness-runs", receipts(f)[0]!, "preview.json"), "utf8")).toBe("preexisting") }
    else expect(receipts(f)).toEqual([])
    if (kind !== "source") expect(readFileSync(path.join(f.w.inputs, "panel.csv"), "utf8")).toBe(f.panel)
    expect(readFileSync(path.join(f.w.inputs, "extra.csv"), "utf8")).toBe(f.extra)
  }
}, 60_000)

test("current同thread跨回合可用，错spec/thread/Plan/取消/解释器选择与字节变化拒；历史读回保留", async () => {
  const service = await api(), f = fixture(), localPython = path.join(cache, "selected-python")
  writeFileSync(localPython, readFileSync(paths.python), { flag: "wx", mode: 0o700 }); process.env.KILLSTATA_PYTHON = localPython
  const value = await service.prepareDataChangePreview(f.w, f.spec, f.scope, async (command: string[]) => fake(command).outcome), id = value.binding.preparedRunId
  expect(service.assertDataChangePreviewCurrent(f.w, f.spec, { ...f.scope, turnId: "new-turn" }, id)).toEqual(value.receipt)
  for (const scope of [{ ...f.scope, threadId: randomUUID() }, { ...f.scope, mode: "plan" }, { ...f.scope, isCurrent: () => false }])
    expect(() => service.assertDataChangePreviewCurrent(f.w, f.spec, scope, id)).toThrow()
  expect(() => service.assertDataChangePreviewCurrent(f.w, { ...f.spec, sample: "changed" }, f.scope, id)).toThrow()
  process.env.KILLSTATA_PYTHON = paths.python + ".other"
  expect(() => service.assertDataChangePreviewCurrent(f.w, f.spec, f.scope, id)).toThrow()
  process.env.KILLSTATA_PYTHON = localPython
  writeFileSync(localPython, Buffer.concat([readFileSync(localPython), Buffer.from("changed")]))
  expect(() => service.assertDataChangePreviewCurrent(f.w, f.spec, f.scope, id)).toThrow()
  expect(service.readDataChangePreview(f.w, id)).toEqual(value.receipt)
}, 30_000)

test("统计逐列绑定proof，坏计数/摘要/显式键与例子归属拒绝且不发布", async () => {
  const service = await api()
  const mutations = [
    (s: any) => { s.columns = [{ name: "foreign_column", missing: -1 }] },
    (s: any) => { s.columns[0].name = "foreign_column" },
    (s: any) => { s.columns[0].index = 1 },
    (s: any) => { s.columns[0].pandasDtype = "foreign" },
    (s: any) => { s.columns[0].observed-- },
    (s: any) => { s.columns[0].missing = -1 },
    (s: any) => { s.columns[0].nonFinite = s.rows + 1 },
    (s: any) => { s.columns[0].uniqueNonMissing = s.rows + 1 },
    (s: any) => { s.columns[0].leadingZeroRetainedCount = -1 },
    (s: any) => { s.columns[0].constant = true },
    (s: any) => { s.columns[0].numeric.n-- },
    (s: any) => { s.columns[0].numeric.mean = "bad" },
    (s: any) => { s.columns[0].topValues[0].count = -1 },
    (s: any) => { s.columns[0].topValues[0].value = {} },
    (s: any) => { s.keys = [{ columns: ["id"], status: "unavailable" }] },
  ]
  for (const mutate of mutations) {
    const f = fixture()
    await expect(service.prepareDataChangePreview(f.w, f.spec, f.scope, async (command: string[]) => {
      const p = fake(command); mutate(p.observed.preview.steps[3].after.statistics); mutate(p.observed.preview.final.statistics)
      writeFileSync(path.join(p.output, "preview.observed.json"), JSON.stringify(p.observed)); return p.outcome
    })).rejects.toThrow()
    expect(receipts(f)).toEqual([])
  }
  for (const kind of ["readKey", "wrongColumns", "negative", "inconsistent", "mapping", "position", "value"] as const) {
    const f = fixture()
    await expect(service.prepareDataChangePreview(f.w, f.spec, f.scope, async (command: string[]) => {
      const p = fake(command), preview = p.observed.preview, before = preview.steps[0].before.a, key = before.statistics.keys[0]
      if (kind === "readKey") preview.reads[0].state.statistics.keys = [structuredClone(key)]
      if (kind === "wrongColumns") key.columns = ["foreign_column"]
      if (kind === "negative") key.duplicateRows = -1
      if (kind === "inconsistent") key.distinctNonNullKeys--
      if (["mapping", "position", "value"].includes(kind)) {
        Object.assign(key, { nullKeyRows: 1, distinctNonNullKeys: before.proof.rows - 1, observedUnique: false, fullTableUnique: false,
          examples: [{ values: [{ type: "missing", value: null, truncated: false }], framePosition: 0, mapping: before.mapping[0] }] })
        if (kind === "mapping") key.examples[0].mapping = ["foreign"]
        if (kind === "position") key.examples[0].framePosition = before.proof.rows
        if (kind === "value") key.examples[0].values[0].value = "bad"
      }
      writeFileSync(path.join(p.output, "preview.observed.json"), JSON.stringify(p.observed)); return p.outcome
    })).rejects.toThrow()
    expect(receipts(f)).toEqual([])
  }
}, 60_000)

test("evaluateDataQualityGate 与 prepareDataChangePreview 覆盖样本损失/主键/类型/零样本阻断与确认降级", async () => {
  const service = await api(), f = fixture()
  const base = await service.prepareDataChangePreview(f.w, f.spec, f.scope, async command => fake(command).outcome)
  expect(base.qualityGate.status).toBe("passed")

  // 1. Excessive sample loss (> 50%) blocks unless acknowledged
  const lossPreview = structuredClone(base.preview)
  lossPreview.final.proof.rows = 3
  lossPreview.final.statistics.rows = 3
  const blockedLoss = service.evaluateDataQualityGate({ w: f.w, spec: f.spec, preview: lossPreview })
  expect(blockedLoss.status).toBe("blocked"); expect(blockedLoss.blocked).toBe(true)
  expect(blockedLoss.checks.find((c: any) => c.code === "excessive_sample_loss")?.status).toBe("blocked")

  const ackLoss = service.evaluateDataQualityGate({ w: f.w, spec: f.spec, preview: lossPreview, options: { acknowledgeSampleLoss: true } })
  expect(ackLoss.status).toBe("warning"); expect(ackLoss.blocked).toBe(false); expect(ackLoss.acknowledged).toBe(true)

  // 2. Unparsed / non-numeric model column blocked
  const nonNumPreview = structuredClone(base.preview)
  nonNumPreview.final.statistics.columns.find((c: any) => c.name === "x").logicalType = "text"
  const badCol = service.evaluateDataQualityGate({ w: f.w, spec: f.spec, preview: nonNumPreview })
  expect(badCol.blocked).toBe(true)
  expect(badCol.checks.find((c: any) => c.code === "model_columns_valid")?.status).toBe("blocked")

  // 3. Zero sample size blocked
  const zeroPreview = structuredClone(base.preview)
  zeroPreview.final.proof.rows = 0; zeroPreview.final.statistics.rows = 0
  const zeroGate = service.evaluateDataQualityGate({ w: f.w, spec: f.spec, preview: zeroPreview })
  expect(zeroGate.blocked).toBe(true)
  expect(zeroGate.checks.find((c: any) => c.code === "non_zero_sample")?.status).toBe("blocked")

  // 4. Single declared entity_key with duplicate values blocked via user dictionary
  const { updateDictionary } = await import("../src/data-dictionary")
  const r0 = base.preview.reads[0]
  const dictBinding = {
    workspaceId: path.basename(f.w.root),
    inputName: r0.inputName,
    inputSHA256: r0.receipt.sha256,
    readSpecHash: r0.receipt.rowIdentity.readSha256,
    columns: r0.state.statistics.columns.map((c: any) => c.name),
  }
  updateDictionary(f.w, dictBinding, 0, [{ column: "g", values: { roles: ["entity_key"] } }])
  const keyGate = service.evaluateDataQualityGate({ w: f.w, spec: f.spec, preview: base.preview })
  expect(keyGate.blocked).toBe(true)
  expect(keyGate.declaredKeys).toEqual(["g"])
  expect(keyGate.checks.find((c: any) => c.code === "key_uniqueness")?.status).toBe("blocked")

  // 5. prepareDataChangePreview blocks when qualityGate is blocked (no receipt persisted)
  const fBlocked = fixture()
  const r1 = base.preview.reads[0]
  updateDictionary(fBlocked.w, {
    workspaceId: path.basename(fBlocked.w.root),
    inputName: r1.inputName,
    inputSHA256: r1.receipt.sha256,
    readSpecHash: r1.receipt.rowIdentity.readSha256,
    columns: r1.state.statistics.columns.map((c: any) => c.name),
  }, 0, [{ column: "g", values: { roles: ["entity_key"] } }])
  await expect(service.prepareDataChangePreview(fBlocked.w, fBlocked.spec, fBlocked.scope, async command => fake(command).outcome)).rejects.toMatchObject({ code: "preview_failed" })
  expect(receipts(fBlocked)).toEqual([])
}, 30_000)

async function runRealPreview(command: string[], cwd: string, env: Record<string, string>, timeout: number) {
  const runtime = path.join(cwd, "preview-runtime")
  for (const name of ["home", "tmp", "mpl", "jit-cache"]) mkdirSync(path.join(runtime, name), { recursive: true })
  const isolated = { ...env, HOME: path.join(runtime, "home"), TMPDIR: path.join(runtime, "tmp"), MPLCONFIGDIR: path.join(runtime, "mpl"), NUMBA_CACHE_DIR: path.join(runtime, "jit-cache") }
  return new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { cwd, env: isolated, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = "", stderr = "", timedOut = false
    child.stdout.on("data", b => { stdout += b }); child.stderr.on("data", b => { stderr += b })
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, timeout)
    child.on("error", error => { clearTimeout(timer); reject(error) }); child.on("close", exitCode => { clearTimeout(timer); resolve({ exitCode, stdout, stderr, timedOut }) })
  })
}

test("组合主键(entity_key+time)唯一性门禁：重复阻断/不静默放行，deduplicate与四步清洗全链路通过，篡改字典显式拒绝", async () => {
  const service = await api(), { updateDictionary } = await import("../src/data-dictionary")
  const makePanelFixture = (csvText: string, steps: any[] = []) => {
    const f = fixture()
    writeFileSync(path.join(f.w.inputs, "panel_dup.csv"), csvText)
    const spec = parseMainSpec({
      dependent: "y",
      explanatory: ["x"],
      controls: [],
      sample: "组合主键测试",
      fixedEffects: [],
      clusterBy: [],
      inference: "iid",
      identification: "组合主键门禁",
      execution: {
        reads: [{ name: "a", inputName: "panel_dup.csv" }],
        steps,
        data: steps.length ? steps.at(-1).output : "a",
        model: { vcov: "iid" },
      },
    })
    return { ...f, spec }
  }

  // (a) Duplicate (firm, year) with zero nulls: blocks both evaluateDataQualityGate and prepareDataChangePreview
  const dupCsv = "firm,year,y,x\n1,2020,10,1\n1,2020,11,2\n2,2020,12,3\n2,2021,13,4\n"
  const fDup = makePanelFixture(dupCsv)
  const unblockedPreview = await service.prepareDataChangePreview(fDup.w, fDup.spec, fDup.scope, runRealPreview, undefined, { enforceQualityGate: false })
  const r0 = unblockedPreview.preview.reads[0]
  const dictBinding = {
    workspaceId: path.basename(fDup.w.root),
    inputName: r0.inputName,
    inputSHA256: r0.receipt.sha256,
    readSpecHash: r0.receipt.rowIdentity.readSha256,
    columns: r0.state.statistics.columns.map((c: any) => c.name),
  }
  updateDictionary(fDup.w, dictBinding, 0, [
    { column: "firm", values: { roles: ["entity_key"] } },
    { column: "year", values: { roles: ["time"] } },
  ])
  const gateDup = service.evaluateDataQualityGate({ w: fDup.w, spec: fDup.spec, preview: unblockedPreview.preview })
  expect(gateDup.status).toBe("blocked")
  expect(gateDup.blocked).toBe(true)
  expect(gateDup.declaredKeys).toEqual(["firm", "year"])
  expect(gateDup.checks.find((c: any) => c.code === "key_uniqueness")?.status).toBe("blocked")

  // prepareDataChangePreview with enforceQualityGate (default) blocks and writes no receipt
  const fDupBlock = makePanelFixture(dupCsv)
  updateDictionary(fDupBlock.w, { ...dictBinding, workspaceId: path.basename(fDupBlock.w.root) }, 0, [
    { column: "firm", values: { roles: ["entity_key"] } },
    { column: "year", values: { roles: ["time"] } },
  ])
  await expect(service.prepareDataChangePreview(fDupBlock.w, fDupBlock.spec, fDupBlock.scope, runRealPreview)).rejects.toMatchObject({ code: "preview_failed" })
  expect(receipts(fDupBlock)).toEqual([])

  // Unverified synthetic preview with >=2 declared keys and empty statistics.keys must fail-closed, never assume passed
  const synthNoManifest = makePanelFixture(dupCsv)
  updateDictionary(synthNoManifest.w, { ...dictBinding, workspaceId: path.basename(synthNoManifest.w.root) }, 0, [
    { column: "firm", values: { roles: ["entity_key"] } },
    { column: "year", values: { roles: ["time"] } },
  ])
  const unverifiedGate = service.evaluateDataQualityGate({ w: synthNoManifest.w, spec: synthNoManifest.spec, preview: unblockedPreview.preview })
  expect(unverifiedGate.blocked).toBe(true)
  expect(unverifiedGate.checks.find((c: any) => c.code === "key_uniqueness")?.status).toBe("blocked")
  expect(unverifiedGate.checks.find((c: any) => c.code === "key_uniqueness")?.details?.compositeKeyVerified).toBe(false)

  // Tampered dictionary must surface dictionary_unavailable instead of silently skipping key checks
  const revFile = path.join(fDup.w.root, "data-dictionaries", createHash("sha256").update("KillStata.data-dictionary-binding.v1\0" + JSON.stringify(dictBinding)).digest("hex"), "revisions", "1.json")
  writeFileSync(revFile, "{corrupted")
  expect(() => service.evaluateDataQualityGate({ w: fDup.w, spec: fDup.spec, preview: unblockedPreview.preview })).toThrow(/数据字典记录不可用/)

  // (b) End-to-end 4 cleaning steps (coerce_numeric -> pad_code -> deduplicate -> dropna) passes composite key gate cleanly
  const dirtyCsv = "firm,year,x,y,score\n1,2020,\"1,000\",10,1\n1,2020,\"2,000\",20,2\n2,2020,\"3,000\",30,5\n2,2021,\"4,000\",40,5\n3,2020,\"5,000\",50,5\n3,2021,\"bad\",60,5\n4,2021,\"6,000\",NA,5\n"
  const fClean = makePanelFixture(dirtyCsv, [
    { kind: "coerce_numeric", input: "a", output: "c", columns: ["x"], on_error: "null", strip_commas: true },
    { kind: "pad_code", input: "c", output: "p", columns: ["firm"], width: 4, fillchar: "0", side: "left" },
    { kind: "deduplicate", input: "p", output: "d", subset: ["firm", "year"], keep: "first", missing: "preserve", order_by: [{ column: "score", ascending: false }] },
    { kind: "dropna", input: "d", output: "clean", subset: ["x", "y"], how: "any" },
  ])
  const probeClean = await service.prepareDataChangePreview(fClean.w, fClean.spec, fClean.scope, runRealPreview, undefined, { enforceQualityGate: false })
  const rc = probeClean.preview.reads[0]
  const fClean2 = makePanelFixture(dirtyCsv, fClean.spec.execution!.steps)
  updateDictionary(fClean2.w, {
    workspaceId: path.basename(fClean2.w.root),
    inputName: rc.inputName,
    inputSHA256: rc.receipt.sha256,
    readSpecHash: rc.receipt.rowIdentity.readSha256,
    columns: rc.state.statistics.columns.map((c: any) => c.name),
  }, 0, [
    { column: "firm", values: { roles: ["entity_key"] } },
    { column: "year", values: { roles: ["time"] } },
  ])
  const passed = await service.prepareDataChangePreview(fClean2.w, fClean2.spec, fClean2.scope, runRealPreview)
  expect(passed.qualityGate.status).toBe("passed")
  expect(passed.qualityGate.blocked).toBe(false)
  expect(passed.qualityGate.declaredKeys).toEqual(["firm", "year"])
  expect(passed.qualityGate.checks.find((c: any) => c.code === "key_uniqueness")?.status).toBe("passed")
  expect(passed.preview.final.proof.rows).toBe(4)
}, 60_000)

test("Tier 5 r18：coerce_numeric 产出 float64 >= 2**63 (1e20) 经真实预览与 TS 契约端到端通过", async () => {
  const service = await api(), f = fixture()
  writeFileSync(path.join(f.w.inputs, "bigfloat.csv"), "id,x,y\n1,1e20,10\n2,2.5,20\n")
  const spec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    controls: [],
    sample: "大浮点测试",
    fixedEffects: [],
    clusterBy: [],
    inference: "iid",
    identification: "float64 >= 2**63",
    execution: {
      reads: [{ name: "a", inputName: "bigfloat.csv" }],
      steps: [
        { kind: "coerce_numeric", input: "a", output: "c", columns: ["x"], on_error: "raise", strip_commas: true },
      ],
      data: "c",
      model: { vcov: "iid" },
    },
  })
  const ready = await service.prepareDataChangePreview(f.w, spec, f.scope, runRealPreview)
  expect(ready.preview.status).toBe("ready")
  const xCol = ready.preview.final.statistics.columns.find((c: any) => c.name === "x")
  expect(xCol.numeric.max).toBe(1e20)
  expect(xCol.topValues.some((v: any) => v.type === "number" && v.value === 1e20)).toBe(true)
}, 60_000)

test("只读投影 allowPythonFallback=false：缺 composite-key-check.json 时降级为 warning 且不触发 Python；默认仍严格阻断", async () => {
  const service = await api(), { updateDictionary } = await import("../src/data-dictionary")
  const csv = "firm,year,x,y\n1,2020,1,10\n1,2021,2,20\n2,2020,3,30\n"
  const buildFixture = () => {
    const f = fixture()
    writeFileSync(path.join(f.w.inputs, "panel_dup.csv"), csv)
    const spec = parseMainSpec({
      dependent: "y",
      explanatory: ["x"],
      controls: [],
      sample: "只读降级门禁",
      fixedEffects: [],
      clusterBy: [],
      inference: "iid",
      identification: "只读门禁跳过 Python",
      execution: {
        reads: [{ name: "a", inputName: "panel_dup.csv" }],
        steps: [],
        data: "a",
        model: { vcov: "iid" },
      },
    })
    return { ...f, spec }
  }
  const fProbe = buildFixture()
  const probe = await service.prepareDataChangePreview(fProbe.w, fProbe.spec, fProbe.scope, runRealPreview, undefined, { enforceQualityGate: false })
  const fReadOnly = buildFixture()
  const r0 = probe.preview.reads[0]
  updateDictionary(fReadOnly.w, {
    workspaceId: path.basename(fReadOnly.w.root),
    inputName: r0.inputName,
    inputSHA256: r0.receipt.sha256,
    readSpecHash: r0.receipt.rowIdentity.readSha256,
    columns: r0.state.statistics.columns.map((c: any) => c.name),
  }, 0, [
    { column: "firm", values: { roles: ["entity_key"] } },
    { column: "year", values: { roles: ["time"] } },
  ])
  const readOnlyGate = service.evaluateDataQualityGate({
    w: fReadOnly.w,
    spec: fReadOnly.spec,
    preview: probe.preview,
    options: { allowPythonFallback: false },
  })
  expect(readOnlyGate.status).toBe("warning")
  expect(readOnlyGate.blocked).toBe(false)
  expect(readOnlyGate.warnings.length).toBe(1)
  const keyCheck = readOnlyGate.checks.find((c: any) => c.code === "key_uniqueness")
  expect(keyCheck?.status).toBe("warning")
  expect(keyCheck?.details?.readOnlySkipped).toBe(true)

  const strictGate = service.evaluateDataQualityGate({
    w: fReadOnly.w,
    spec: fReadOnly.spec,
    preview: probe.preview,
  })
  expect(strictGate.status).toBe("blocked")
  expect(strictGate.blocked).toBe(true)
}, 60_000)

test("umask 077 下 prepareDataChangePreview 仍显式落下 0o444 只读文件且不触发 preview_changed", async () => {
  const service = await api(), f = fixture()
  const prevUmask = process.umask(0o077)
  let value: any
  try {
    value = await service.prepareDataChangePreview(f.w, f.spec, f.scope, actual)
  } finally {
    process.umask(prevUmask)
  }
  expect(value.receipt.status).toBe("ready")
  const snapDir = path.join(f.w.inputs, ".ks-managed", value.binding.preparedRunId)
  expect(lstatSync(path.join(snapDir, "preview-execution.json")).mode & 0o777).toBe(0o444)
  expect(lstatSync(path.join(snapDir, "prefix-cache.json")).mode & 0o777).toBe(0o444)
}, 30_000)

test("formatPreviewFailureError 透传质量门禁缺列、样本流失与普通错误并脱敏", async () => {
  const { formatPreviewFailureError } = await import("../src/worker")
  const { DataChangePreviewError } = await api()

  const missingErr = Object.assign(new DataChangePreviewError("preview_failed"), {
    qualityGate: {
      schema: "killstata_data_quality_gate",
      version: 1,
      status: "blocked",
      blocked: true,
      acknowledged: false,
      sourceRows: 100,
      finalRows: 100,
      effectiveRows: 100,
      lossFraction: 0,
      threshold: 0.3,
      declaredKeys: [],
      checks: [
        {
          code: "model_columns_valid",
          status: "blocked",
          message: "模型变量列存在缺失列、未转数值、非有限值或全缺失。",
          details: { missingColumns: ["数字普惠金融指数_w"], invalidNumericColumns: [], invalidOtherColumns: [] },
        },
      ],
      warnings: [],
      blockers: ["模型变量列存在缺失列、未转数值、非有限值或全缺失。"],
    },
  })
  const msgMissing = formatPreviewFailureError(missingErr)
  expect(msgMissing).toContain("固定预览失败")
  expect(msgMissing).toContain("数字普惠金融指数_w")
  expect(msgMissing).toContain("原地覆写")

  const lossErr = Object.assign(new DataChangePreviewError("preview_failed"), {
    qualityGate: {
      schema: "killstata_data_quality_gate",
      version: 1,
      status: "blocked",
      blocked: true,
      acknowledged: false,
      sourceRows: 100,
      finalRows: 50,
      effectiveRows: 50,
      lossFraction: 0.5,
      threshold: 0.3,
      declaredKeys: [],
      checks: [{ code: "excessive_sample_loss", status: "blocked", message: "样本损失达 50%" }],
      warnings: [],
      blockers: ["清洗/筛选后样本损失达 50%"],
    },
  })
  expect(formatPreviewFailureError(lossErr)).not.toContain("acknowledgeSampleLoss: true")
  expect(formatPreviewFailureError(lossErr)).toContain("清洗/筛选后样本损失达 50%")

  const plainErr = new DataChangePreviewError("preview_failed")
  expect(formatPreviewFailureError(plainErr)).toBe("固定预览失败，没有可确认记录。")
})
