import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { captureThreadInstructions } from "../src/codex-home"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { captureManagedApproval } from "../src/managed-approval"
import { confirmMainSpec, parseMainSpec } from "../src/ledger"
import { prepareDataChangePreview } from "../src/data-changes"
import { cloneManagedFixture, managedFixtureIndex, replayManagedExecution } from "./fixtures/managed-v2"

const previousData = process.env.KILLSTATA_DATA_DIR
afterEach(() => { if (previousData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = previousData })
const hash = (raw: string | Buffer) => createHash("sha256").update(raw).digest("hex")
const api = async () => {
  const file = path.resolve(import.meta.dir, "../src/managed-run.ts")
  expect(existsSync(file)).toBe(true)
  return import(file)
}
function freshFixture() {
  mkdirSync(path.resolve(import.meta.dir, "../../../.cache"), { recursive: true })
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/managed-run-fixture-"))
  const w = workspacePaths(createWorkspace("固定运行夹具").id), threadId = randomUUID()
  bindThreadInstructions(w, threadId, captureThreadInstructions(w))
  const left = "id,firm,x,y,freq\n" + Array.from({ length: 24 }, (_, i) => `${i},${Math.floor(i / 4)},${i % 5},${2.5 * (i % 5) + Math.floor(i / 4) + (i % 7) / 10},2\n`).join("")
  const right = "id,z\n" + Array.from({ length: 23 }, (_, i) => `${i},${(i * i) % 11}\n`).join("")
  writeFileSync(path.join(w.inputs, "panel.csv"), left); writeFileSync(path.join(w.inputs, "controls.csv"), right)
  const spec = parseMainSpec({ dependent: "y", explanatory: ["x"], controls: ["z"], sample: "公开合成", fixedEffects: ["firm"], clusterBy: ["firm"], inference: "显式参数", identification: "机械验收", execution: {
    reads: [{ name: "a", inputName: "panel.csv" }, { name: "b", inputName: "controls.csv" }], steps: [{ kind: "merge", left: "a", right: "b", output: "m", leftOn: ["id"], rightOn: ["id"], relationship: "one_to_one", how: "left", suffixes: ["", "_right"] }], data: "m", model: { vcov: "CRV1", weights: { column: "freq", type: "fweights" } } } })
  const scope = { threadId, turnId: randomUUID(), mode: "default" as const, modeDeveloperInstructionsSHA256: hash("actual turn instructions"), isCurrent: () => true }
  return { w, spec, scope }
}
type Fixture = ReturnType<typeof freshFixture> & { decision: ReturnType<typeof confirmMainSpec>; completed: Awaited<ReturnType<(Awaited<ReturnType<typeof api>>)["runManagedExecution"]>> }
let frozen: Fixture | undefined, pythonCalls = 0, fitCalls = 0
async function fixture(omitCompleted = true): Promise<Fixture> {
  if (!frozen) {
    const reuse = process.env.KILLSTATA_MANAGED_RUN_TEST_FIXTURE
    if (reuse) frozen = cloneManagedFixture<Fixture>(JSON.parse(readFileSync(reuse, "utf8")))
    else {
      const service = await api(), f = freshFixture(), preview = await prepareDataChangePreview(f.w, f.spec, f.scope, actualExec)
      const decision = confirmMainSpec(f.w, f.scope.threadId, "approved", f.spec, preview.binding)
      const completed = await service.runManagedExecution(f.w, f.scope, decision.id, actualExec)
      frozen = cloneManagedFixture({ ...f, decision, completed })
    }
    if (!reuse) writeFileSync(managedFixtureIndex("managed-run"), JSON.stringify(frozen) + "\n")
  }
  return cloneManagedFixture(frozen, omitCompleted)
}
async function actualExec(command: string[], cwd: string, env: Record<string, string>, timeout: number) {
  pythonCalls++; if (command[3] === "killstata_econometrics_engine.managed_execution") fitCalls++
  expect(command.slice(1, 3)).toEqual(["-P", "-m"])
  expect(["killstata_econometrics_engine.managed_preview", "killstata_econometrics_engine.managed_execution"]).toContain(command[3])
  expect(env.PATH).toBe(path.dirname(command[0]!) + ":/usr/bin:/bin")
  expect(env.PYTHONPATH).toContain("/inputs/.ks-managed/"); expect(env.PYTHONPATH).toEndWith("/code/src")
  expect(Object.keys(env).sort()).toEqual(["MPLBACKEND", "PATH", "PYTHONDONTWRITEBYTECODE", "PYTHONHASHSEED", "PYTHONPATH"])
  const runtime = path.join(cwd, "fixture-runtime")
  for (const name of ["home", "tmp", "mpl", "jit-cache"]) mkdirSync(path.join(runtime, name), { recursive: true, mode: 0o700 })
  const fixtureEnv = { ...env, HOME: path.join(runtime, "home"), TMPDIR: path.join(runtime, "tmp"), MPLCONFIGDIR: path.join(runtime, "mpl"), NUMBA_CACHE_DIR: path.join(runtime, "jit-cache") }
  return new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { cwd, env: fixtureEnv, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = "", stderr = "", timedOut = false
    child.stdout.on("data", chunk => { stdout += chunk }); child.stderr.on("data", chunk => { stderr += chunk })
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, timeout)
    child.on("error", error => { clearTimeout(timer); reject(error) })
    child.on("close", exitCode => { clearTimeout(timer); const outcome = { exitCode, stdout, stderr, timedOut }; writeFileSync(path.join(runtime, `actual-${pythonCalls}.json`), JSON.stringify({ command, cwd, env: fixtureEnv, outcome }) + "\n"); resolve(outcome) })
  })
}
const receiptFiles = (f: Fixture) => readdirSync(path.join(f.w.codexHome, "harness-runs")).flatMap(run => existsSync(path.join(f.w.codexHome, "harness-runs", run, "completed.json")) ? [run] : [])
function output(command: string[]) { return command[command.indexOf("--output") + 1]! }

test("actual固定Python：私有末发布，fweights统计N与nullable物理行分开，public不代receipt", async () => {
  const service = await api(), f = await fixture(false), value = f.completed
  expect(value.status).toBe("completed"); expect(value.physicalCount).toBe(23); expect(value.statisticalNobs).toBe(46)
  expect(receiptFiles(f)).toEqual([value.runId])
  expect(value.result.path).toBe(`managed/${value.runId}/model.result.json`)
  const result = readFileSync(path.join(f.w.outputs, value.result.path))
  expect(value.result.sha256).toBe(hash(result)); expect(value.result.bytes).toBe(result.length)
  const privateFile = path.join(f.w.codexHome, "harness-runs", value.runId, "completed.json")
  const receipt = service.readCompletedManagedRun(f.w, value.runId)
  expect(receipt.version).toBe(2)
  expect(receipt.artifacts.map((artifact: { path: string }) => path.basename(artifact.path))).toEqual(["model.result.json", "model.result.csv", "run.observed.json", "data.preview.observed.json"])
  for (const artifact of receipt.artifacts) {
    const published = readFileSync(path.join(f.w.outputs, artifact.path))
    expect(hash(published)).toBe(artifact.sha256); expect(published.length).toBe(artifact.bytes)
    expect(published).toEqual(readFileSync(path.join(f.w.repro, `managed-${value.runId}`, "outputs", path.basename(artifact.path))))
  }
  expect(receipt.observations.fit.used_mapping).toHaveLength(23)
  expect(receipt.observations.fit.input_mapping).toHaveLength(24)
  expect(receipt.observations.fit.expected).toEqual(receipt.observations.fit.actual)
  expect(receipt.modeDeveloperInstructionsSHA256).toBe(f.scope.modeDeveloperInstructionsSHA256)
  expect(JSON.parse(result.toString()).analysis_sample.count).toBeNull()
  const original = readFileSync(privateFile), accepted: string[] = [], rejected: string[] = []
  const probe = (name: string, mutate: (r: any) => void) => {
    const changed = structuredClone(receipt); mutate(changed); writeFileSync(privateFile, JSON.stringify(changed))
    try { service.readCompletedManagedRun(f.w, value.runId); accepted.push(name) } catch { rejected.push(name) }
    finally { writeFileSync(privateFile, original) }
  }
  for (const key of ["productDigest", "contextDigest", "baseInstructionsSHA256", "developerInstructionsSHA256", "conventionsSHA256"]) {
    probe("valid_digest_wrong_" + key, r => { r.executionBinding[key] = "0".repeat(64) })
  }
  probe("observed_sha_not_content_bound", r => { r.observed.sha256 = "0".repeat(64); r.artifacts[2].sha256 = "0".repeat(64) })
  probe("math_changed_with_original_sha", r => { r.observations.fit.extracted.coefficients.estimate[0] += 100; r.resultRecord.coefficients.estimate[0] += 100 })
  console.log(JSON.stringify({ privateReadProbes: { accepted, rejected }, actualPythonCalls: pythonCalls, actualFitCalls: fitCalls }))
  expect(accepted).toEqual([]); expect(rejected).toHaveLength(7)
  for (const name of ["observed.json", "result.json"]) {
    const blob = path.join(path.dirname(privateFile), name), raw = readFileSync(blob)
    expect(raw).toEqual(readFileSync(path.join(f.w.repro, `managed-${value.runId}`, "outputs", name === "observed.json" ? "run.observed.json" : "model.result.json")))
    renameSync(blob, blob + ".saved"); expect(() => service.readCompletedManagedRun(f.w, value.runId)).toThrow(); renameSync(blob + ".saved", blob)
    writeFileSync(blob, "corrupt private blob"); expect(() => service.readCompletedManagedRun(f.w, value.runId)).toThrow(); writeFileSync(blob, raw)
  }
  const laterSpec = parseMainSpec({ ...f.spec, inference: "后续新规格" })
  confirmMainSpec(f.w, f.scope.threadId, "later", laterSpec, captureManagedApproval(f.w, f.scope.threadId, laterSpec.execution!.reads))
  writeFileSync(path.join(f.w.inputs, "controls.csv"), "later live input")
  expect(service.readCompletedManagedRun(f.w, value.runId)?.specId).toBe(f.decision.id)
  const threadFile = path.join(f.w.codexHome, "harness-threads", f.scope.threadId + ".json")
  renameSync(threadFile, threadFile + ".saved"); expect(() => service.readCompletedManagedRun(f.w, value.runId)).toThrow(); renameSync(threadFile + ".saved", threadFile)
  const ledgerFile = path.join(f.w.root, "ledger", f.scope.threadId + ".json"), ledger = readFileSync(ledgerFile)
  writeFileSync(ledgerFile, JSON.stringify(JSON.parse(ledger.toString()).filter((d: any) => d.id !== f.decision.id)))
  expect(() => service.readCompletedManagedRun(f.w, value.runId)).toThrow(); writeFileSync(ledgerFile, ledger)
  renameSync(privateFile, privateFile + ".saved")
  expect(service.readCompletedManagedRun(f.w, value.runId)).toBeNull()
  renameSync(privateFile + ".saved", privateFile)
  writeFileSync(privateFile, JSON.stringify({ ...receipt, executionBinding: { ...receipt.executionBinding, productDigest: "forged" } }), { mode: 0o600 })
  expect(() => service.readCompletedManagedRun(f.w, value.runId)).toThrow()
  writeFileSync(privateFile, JSON.stringify({ ...receipt, threadId: randomUUID() }), { mode: 0o600 })
  expect(() => service.readCompletedManagedRun(f.w, value.runId)).toThrow()
  writeFileSync(privateFile, original)
}, 60_000)

test("plan/结束scope/错specId拒绝且0执行", async () => {
  const service = await api(), f = await fixture(); let calls = 0
  const never = async () => { calls++; throw new Error("unexpected exec") }
  for (const [scope, id] of [[{ ...f.scope, mode: "plan" }, f.decision.id], [{ ...f.scope, isCurrent: () => false }, f.decision.id], [f.scope, "f".repeat(16)]]) {
    await expect(service.runManagedExecution(f.w, scope, id, never)).rejects.toThrow()
  }
  expect(calls).toBe(0); expect(receiptFiles(f)).toEqual([])
}, 30_000)

test("实际exec后source/obs/参数/result/scope实变均拒绝，过程保留无completed", async () => {
  const service = await api()
  for (const kind of ["source", "observed", "parameter", "result", "scope", "timeout"] as const) {
    const f = await fixture(); let current = true, produced = ""
    const scope = { ...f.scope, isCurrent: () => current }
    const exec = async (command: string[], cwd: string, env: Record<string, string>, timeout: number) => {
      const result = replayManagedExecution(f.w, f.completed.runId, command); expect(result.exitCode).toBe(0)
      produced = output(command)
      const observedFile = path.join(produced, "run.observed.json"), observed = JSON.parse(readFileSync(observedFile, "utf8"))
      if (kind === "source") writeFileSync(path.join(f.w.inputs, "panel.csv"), "changed")
      if (kind === "observed") { observed.fit.actual.set_hash = "0".repeat(64); writeFileSync(observedFile, JSON.stringify(observed)) }
      if (kind === "parameter") { observed.fit.parameters.model.vcov = "iid"; writeFileSync(observedFile, JSON.stringify(observed)) }
      if (kind === "result") {
        const resultFile = path.join(produced, "model.result.json"), document = JSON.parse(readFileSync(resultFile, "utf8"))
        document.coefficients.estimate[0] += 1
        const raw = JSON.stringify(document); writeFileSync(resultFile, raw)
        observed.result.sha256 = hash(raw); observed.result.bytes = Buffer.byteLength(raw); writeFileSync(observedFile, JSON.stringify(observed))
      }
      if (kind === "scope") current = false
      return { ...result, timedOut: kind === "timeout" }
    }
    await expect(service.runManagedExecution(f.w, scope, f.decision.id, exec)).rejects.toThrow()
    expect(receiptFiles(f)).toEqual([]); expect(existsSync(path.join(produced, "run.observed.json"))).toBe(true)
  }
}, 60_000)

test("建模前数据质量门禁阻断未确认过量样本损失(0次Python执行)，acknowledgeSampleLoss=true降级warning并写入ResearchStateSnapshot", async () => {
  const service = await api(), { ResearchStateService } = await import("../src/research-state")
  const f = freshFixture()
  // Filter keeps only 4 of 24 rows (>83% sample loss)
  const lossSpec = parseMainSpec({
    dependent: "y", explanatory: ["x"], controls: [], sample: "仅保留4行测试样本损失门禁", fixedEffects: [], clusterBy: [], inference: "iid", identification: "质量门禁测试",
    execution: {
      reads: [{ name: "a", inputName: "panel.csv" }],
      steps: [{ kind: "filter", input: "a", output: "f", predicates: [{ column: "id", op: "lt", value: 4 }], match: "all", missing: "exclude" }],
      data: "f", model: { vcov: "iid" },
    },
  })
  // Allow preview with enforceQualityGate: false so we can test runManagedExecution pre-exec gate blocking
  const preview = await prepareDataChangePreview(f.w, lossSpec, f.scope, actualExec, undefined, { enforceQualityGate: false })
  expect(preview.qualityGate.status).toBe("blocked")
  const decision = confirmMainSpec(f.w, f.scope.threadId, "loss-test", lossSpec, preview.binding)

  let blockedExecCalls = 0
  await expect(service.runManagedExecution(f.w, f.scope, decision.id, async (...args) => { blockedExecCalls++; return actualExec(...args) })).rejects.toMatchObject({ code: "run_invalid" })
  expect(blockedExecCalls).toBe(0)
  expect(receiptFiles(f)).toEqual([])

  // Explicitly acknowledge sample loss -> warning, allowed to execute
  const completed = await service.runManagedExecution(f.w, f.scope, decision.id, actualExec, undefined, { acknowledgeSampleLoss: true })
  expect(completed.status).toBe("completed")
  expect(completed.qualityGate.status).toBe("warning")
  expect(completed.qualityGate.acknowledged).toBe(true)
  expect(completed.qualityGate.blocked).toBe(false)

  // ResearchStateSnapshot projects qualityGate when present
  const stateSvc = new ResearchStateService(f.w)
  const snap = await stateSvc.summary({
    threadId: f.scope.threadId, turnId: null, isCurrent: () => true,
    readThread: async () => ({ id: f.scope.threadId, status: { type: "idle" }, turns: [{ id: f.scope.turnId, status: "completed", items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: "ok" }] }] }] }),
    volatile: () => ({ bootId: "b", active: null, pending: [] }),
  })
  expect(snap.qualityGate).toBeDefined()
  expect(snap.qualityGate?.schema).toBe("killstata_data_quality_gate")
  expect(snap.qualityGate?.status).toBe("blocked")

  // Plan-level acknowledgeSampleLoss: true passes preview, run, and ResearchStateSnapshot as "warning"
  const ackSpec = parseMainSpec({
    ...lossSpec,
    sample: "显式确认样本损失后的门禁放行测试",
    execution: { ...lossSpec.execution!, acknowledgeSampleLoss: true },
  })
  const ackPreview = await prepareDataChangePreview(f.w, ackSpec, f.scope, actualExec)
  expect(ackPreview.qualityGate.status).toBe("warning"); expect(ackPreview.qualityGate.acknowledged).toBe(true)
  const ackDecision = confirmMainSpec(f.w, f.scope.threadId, "loss-ack", ackSpec, ackPreview.binding)
  const ackRun = await service.runManagedExecution(f.w, f.scope, ackDecision.id, actualExec)
  expect(ackRun.qualityGate.status).toBe("warning"); expect(ackRun.qualityGate.acknowledged).toBe(true)
  const ackSnap = await stateSvc.summary({
    threadId: f.scope.threadId, turnId: null, isCurrent: () => true,
    readThread: async () => ({ id: f.scope.threadId, status: { type: "idle" }, turns: [{ id: f.scope.turnId, status: "completed", items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: "ok" }] }] }] }),
    volatile: () => ({ bootId: "b", active: null, pending: [] }),
  })
  expect(ackSnap.qualityGate?.status).toBe("warning")
  expect(ackSnap.qualityGate?.acknowledged).toBe(true)
}, 90_000)

test("组合主键(entity_key+time)重复阻断runManagedExecution(0次估计)，四步清洗(coerce_numeric/pad_code/deduplicate/dropna)后通过并投影", async () => {
  const service = await api(), { updateDictionary } = await import("../src/data-dictionary"), { ResearchStateService } = await import("../src/research-state")

  // (a) Duplicate composite (firm, year) with zero nulls blocks runManagedExecution with 0 estimation calls
  const fDup = freshFixture()
  writeFileSync(path.join(fDup.w.inputs, "panel_comp.csv"), "firm,year,y,x\n1,2020,10,1\n1,2020,11,2\n2,2020,12,3\n2,2021,13,4\n3,2020,14,5\n3,2021,15,6\n")
  const dupSpec = parseMainSpec({
    dependent: "y", explanatory: ["x"], controls: [], sample: "组合主键重复阻断", fixedEffects: [], clusterBy: [], inference: "iid", identification: "组合主键门禁",
    execution: { reads: [{ name: "a", inputName: "panel_comp.csv" }], steps: [], data: "a", model: { vcov: "iid" } },
  })
  const dupPreview = await prepareDataChangePreview(fDup.w, dupSpec, fDup.scope, actualExec, undefined, { enforceQualityGate: false })
  const r0 = dupPreview.preview.reads[0]
  updateDictionary(fDup.w, {
    workspaceId: path.basename(fDup.w.root),
    inputName: r0.inputName,
    inputSHA256: r0.receipt.sha256,
    readSpecHash: r0.receipt.rowIdentity.readSha256,
    columns: r0.state.statistics.columns.map((c: any) => c.name),
  }, 0, [
    { column: "firm", values: { roles: ["entity_key"] } },
    { column: "year", values: { roles: ["time"] } },
  ])
  const dupDecision = confirmMainSpec(fDup.w, fDup.scope.threadId, "dup-comp", dupSpec, dupPreview.binding)
  let estCalls = 0
  await expect(service.runManagedExecution(fDup.w, fDup.scope, dupDecision.id, async (...args) => { estCalls++; return actualExec(...args) })).rejects.toMatchObject({ code: "run_invalid" })
  expect(estCalls).toBe(0)
  expect(receiptFiles(fDup)).toEqual([])

  // (b) All 4 new cleaning steps (coerce_numeric, pad_code, deduplicate, dropna) pass composite key gate and runManagedExecution cleanly
  const fClean = freshFixture()
  writeFileSync(
    path.join(fClean.w.inputs, "panel_clean.csv"),
    "firm,year,x,y,score\n"
    + "1,2020,\"1,000\",10,1\n"
    + "1,2020,\"2,000\",20,2\n"
    + "2,2020,\"3,000\",31,5\n"
    + "2,2021,\"4,000\",39,5\n"
    + "3,2020,\"5,000\",51,5\n"
    + "3,2021,\"bad\",60,5\n"
    + "4,2020,\"6,000\",NA,5\n"
    + "4,2021,\"7,000\",70,5\n",
  )
  const cleanSpec = parseMainSpec({
    dependent: "y", explanatory: ["x"], controls: [], sample: "四步清洗与组合主键通过", fixedEffects: [], clusterBy: [], inference: "iid", identification: "四步清洗端到端",
    execution: {
      reads: [{ name: "a", inputName: "panel_clean.csv" }],
      steps: [
        { kind: "coerce_numeric", input: "a", output: "c", columns: ["x"], on_error: "null", strip_commas: true },
        { kind: "pad_code", input: "c", output: "p", columns: ["firm"], width: 4, fillchar: "0", side: "left" },
        { kind: "deduplicate", input: "p", output: "d", subset: ["firm", "year"], keep: "first", missing: "preserve", order_by: [{ column: "score", ascending: false }] },
        { kind: "dropna", input: "d", output: "clean", subset: ["x", "y"], how: "any" },
      ],
      data: "clean",
      model: { vcov: "iid" },
    },
  })
  const cleanPreview0 = await prepareDataChangePreview(fClean.w, cleanSpec, fClean.scope, actualExec, undefined, { enforceQualityGate: false })
  const rc = cleanPreview0.preview.reads[0]
  // Fresh workspace with user dictionary set BEFORE preview
  const fReady = freshFixture()
  writeFileSync(path.join(fReady.w.inputs, "panel_clean.csv"), readFileSync(path.join(fClean.w.inputs, "panel_clean.csv")))
  updateDictionary(fReady.w, {
    workspaceId: path.basename(fReady.w.root),
    inputName: rc.inputName,
    inputSHA256: rc.receipt.sha256,
    readSpecHash: rc.receipt.rowIdentity.readSha256,
    columns: rc.state.statistics.columns.map((c: any) => c.name),
  }, 0, [
    { column: "firm", values: { roles: ["entity_key"] } },
    { column: "year", values: { roles: ["time"] } },
  ])
  const cleanPreview = await prepareDataChangePreview(fReady.w, cleanSpec, fReady.scope, actualExec)
  expect(cleanPreview.qualityGate.status).toBe("passed")
  expect(cleanPreview.qualityGate.declaredKeys).toEqual(["firm", "year"])
  const cleanDecision = confirmMainSpec(fReady.w, fReady.scope.threadId, "clean-comp", cleanSpec, cleanPreview.binding)
  const completed = await service.runManagedExecution(fReady.w, fReady.scope, cleanDecision.id, actualExec)
  expect(completed.status).toBe("completed")
  expect(completed.physicalCount).toBe(5)
  expect(completed.qualityGate.status).toBe("passed")
  expect(completed.qualityGate.declaredKeys).toEqual(["firm", "year"])
  expect(service.readCompletedManagedRun(fReady.w, completed.runId)?.runId).toBe(completed.runId)

  const snap = await new ResearchStateService(fReady.w).summary({
    threadId: fReady.scope.threadId, turnId: null, isCurrent: () => true,
    readThread: async () => ({ id: fReady.scope.threadId, status: { type: "idle" }, turns: [{ id: fReady.scope.turnId, status: "completed", items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: "ok" }] }] }] }),
    volatile: () => ({ bootId: "b", active: null, pending: [] }),
  })
  expect(snap.qualityGate?.status).toBe("passed")
  expect(snap.qualityGate?.declaredKeys).toEqual(["firm", "year"])
}, 90_000)
