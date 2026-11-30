import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { captureThreadInstructions } from "../src/codex-home"
import { paths } from "../src/config"
import { prepareDataChangePreview } from "../src/data-changes"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { confirmMainSpec, parseMainSpec } from "../src/ledger"
import { readCompletedManagedRun, runManagedExecution, type ManagedExec, type ManagedRunScope } from "../src/managed-run"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { cloneManagedFixture } from "./fixtures/managed-v2"

const originalEngine = paths.engine, originalData = process.env.KILLSTATA_DATA_DIR, POLICY_SHA = "c7ba5ee7a51255b5ee85951b16e810ff33c510783428743a515d5f6e50c38698"
const tempDirs: string[] = []
const hash = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
const raw = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n")
const api = async () => { const file = path.resolve(import.meta.dir, "../src/verifications.ts"); expect(existsSync(file), "fixed verification service is missing").toBe(true); return import(file) }
afterEach(() => {
  paths.engine = originalEngine
  if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = originalData
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function fixture() {
  const baseline = process.env.KILLSTATA_MANAGED_V2_TEST_FIXTURE ?? path.join(paths.harnessRoot, ".cache/managed-v2-frozen-fixture.json")
  const f = cloneManagedFixture(JSON.parse(readFileSync(baseline, "utf8")))
  const receipt = readCompletedManagedRun(f.w, f.runId)!
  expect(receipt.version).toBe(2)
  const engine = path.join(f.w.root, "verification-transport-engine")
  for (const [name, code] of Object.entries({ "pyproject.toml": "[project]\nname='verification-transport-fixture'\n", "requirements.lock": "# transport only\n",
    "src/killstata_econometrics_engine/managed_execution.py": "# never execute original fit\n", "src/killstata_econometrics_engine/__init__.py": "",
    "src/killstata_econometrics_engine/verification_sample.py": "# transport fixture only\n", "src/killstata_econometrics_engine/verification.py": "# no numerical acceptance\n",
    "src/killstata_econometrics_engine/verification_cli.py": "# exec substitute only\n" })) {
    const file = path.join(engine, name); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, code)
  }
  paths.engine = engine
  const sample = (r: ManagedRunReceipt) => {
    const fit = r.observations.fit, specDocument = JSON.stringify(r.spec).replace('"collin_tol":1e-9', '"collin_tol":1e-09')
    return { schema: "killstata_verification_sample", version: 1,
      source: { workspaceId: r.workspaceId, threadId: r.threadId, turnId: r.turnId, runId: r.runId, specId: r.specId, specRevision: 1, codeSHA256: r.code.digest, resultSHA256: r.result.sha256, specSHA256: hash(specDocument) },
      spec: r.spec, specDocument, fit: Object.fromEntries("library library_version entrypoint parameters physical_count statistical_nobs term_map dropped_terms has_intercept".split(" ").map(key => [key, fit[key]])),
      preparedProof: JSON.parse(readFileSync(path.join(r.workspaceRoot, "codex-home/harness-runs", r.runId, "data.preview.observed.json"), "utf8")).final.proof,
      sampleProof: { schema: "killstata_frame_proof", version: 1, rows: fit.physical_count, columns: [], contentHash: "1".repeat(64), lineage: fit.actual },
      components: fit.actual.components.map((c: any) => [c.column, c.source_ref, c.namespace]), columns: [] }
  }
  return { ...f, receipt, engine, sample: sample(receipt), request: { expectedResultSHA256: receipt.result.sha256, checks: ["row_permutation", "irrelevant_column"] } }
}
function sourceHashes(f: ReturnType<typeof fixture>) {
  const result: Record<string, string> = {}
  const visit = (directory: string) => { for (const name of readdirSync(directory)) { const file = path.join(directory, name), s = lstatSync(file); if (s.isDirectory()) visit(file); else result[file] = hash(readFileSync(file)) } }
  visit(path.join(f.w.inputs, ".ks-managed")); visit(path.join(f.w.codexHome, "harness-runs")); visit(f.w.outputs)
  return result
}
function processFixture(f: ReturnType<typeof fixture>, mutate?: (stage: string, context: any) => void | Promise<void>) {
  const calls: any[] = []
  const exec = async (command: string[], cwd: string, env: Record<string, string>, timeoutMs: number, signal: AbortSignal, isCurrent: () => boolean) => {
    const stage = command[3], requestFile = command[command.indexOf("--request") + 1]!, request = JSON.parse(readFileSync(requestFile, "utf8"))
    const id = request.verificationId, job = path.join(f.w.repro, "verification-" + id), input = path.dirname(requestFile)
    calls.push({ command, cwd, env, timeoutMs, signal, isCurrent, request })
    expect(cwd).toBe(job); expect(signal.aborted).toBe(false); expect(isCurrent()).toBe(true)
    expect(command.slice(0, 3)).toEqual([paths.python, "-P", path.join(input, "verifier/src/killstata_econometrics_engine/verification_cli.py")])
    expect(timeoutMs).toBeGreaterThan(0); expect(timeoutMs).toBeLessThanOrEqual(330_000)
    expect(env.PYTHONPATH).toBe(stage === "prepare" ? path.join(job, "workspace", f.receipt.workspaceId, "inputs/.ks-managed", f.runId, "code/src") : path.join(input, "verifier/src"))
    expect(env.PYTHONDONTWRITEBYTECODE).toBe("1"); expect(env.PYTHONHASHSEED).toBe("0")
    const sample = JSON.parse(JSON.stringify(f.sample))
    const proof = { physicalCount: sample.fit.physical_count, statisticalNobs: sample.fit.statistical_nobs, orderedHash: sample.sampleProof.lineage.ordered_hash, setHash: sample.sampleProof.lineage.set_hash, matrixHash: sample.sampleProof.contentHash }
    const report = { schema: "killstata_verification", version: 1, verificationId: id, workspaceId: request.workspaceId, threadId: request.threadId, runId: request.runId, resultSHA256: request.source.result.sha256, specSHA256: sample.source.specSHA256,
      sampleProof: proof, verifier: { name: "statsmodels_explicit_design", version: 1, codeSHA256: request.verifier.files.find((v: any) => v.path === "src/killstata_econometrics_engine/verification.py").sha256,
        libraries: { statsmodels: "transport-fixture", numpy: "transport-fixture", pandas: "transport-fixture", scipy: "transport-fixture" } }, oracle: { id: "builtin-ols-fe-v1", version: 1, sha256: POLICY_SHA },
      items: request.checks.map((name: string) => ({ name, scope: "invariant", applicable: null, status: "unknown", expected: null, observed: null, error: null, tolerance: null, reason: "transport_fixture_no_scientific_acceptance" })), diagnostics: [], executionOutcome: "completed" }
    const output = path.join(job, stage === "prepare" ? "sample.json" : "report.json")
    const context = { command, requestFile, request, job, input, sample, report, output, signal }
    await mutate?.(stage + ":before", context)
    if (stage === "verify") expect(command.slice(-2)).toEqual(["--sample-sha256", hash(readFileSync(path.join(job, "sample.json")))])
    const document = raw(stage === "prepare" ? sample : report)
    writeFileSync(output, document, { flag: "wx", mode: 0o600 })
    await mutate?.(stage, context)
    return { exitCode: 0, stdout: "KILLSTATA_VERIFICATION_READY\n" + JSON.stringify({ schema: "killstata_verification_file", version: 1, path: path.basename(output), sha256: hash(document), bytes: document.length }) + "\n", stderr: "", timedOut: false }
  }
  return { exec, calls }
}
const publications = (f: ReturnType<typeof fixture>) => { const root = path.join(f.w.codexHome, "harness-verifications"); return existsSync(root) ? readdirSync(root).filter(id => existsSync(path.join(root, id, "record.json"))) : [] }
async function refused(promise: Promise<unknown>, code: string, status: number) { try { await promise; throw Error("unexpected success") } catch (error: any) { expect(error.code).toBe(code); expect(error.status).toBe(status); expect(error.message).not.toContain("/Users/") } }

test("verification request rejects extra paths/code/tolerance, invalid hashes/checks and scope before execution or publication", async () => {
  const { VerificationService } = await api(), f = fixture(), process = processFixture(f), service = new VerificationService(f.w, process.exec)
  for (const request of [null, [], {}, { ...f.request, path: "result.json" }, { ...f.request, code: "pass" }, { ...f.request, tolerance: 9 }, { ...f.request, expectedResultSHA256: "A".repeat(64) }, { ...f.request, checks: ["unknown"] }, { ...f.request, checks: ["row_permutation", "row_permutation"] }, { ...f.request, checks: "row_permutation" }]) await refused(service.create(f.scope.threadId, f.runId, request), "verification_invalid", 400)
  await refused(service.create("../bad", f.runId, f.request), "verification_invalid", 400)
  await refused(service.create(f.scope.threadId, f.runId, { ...f.request, expectedResultSHA256: "0".repeat(64) }), "verification_changed", 409)
  expect(process.calls).toHaveLength(0); expect(publications(f)).toEqual([])
}, 30_000)

test("corrupted original private source is a changed source before execution, rather than a fixed command failure", async () => {
  const { VerificationService } = await api(), f = fixture(), process = processFixture(f)
  const file = path.join(f.w.codexHome, "harness-runs", f.runId, "result.json")
  writeFileSync(file, "corrupt private original\n")
  await refused(new VerificationService(f.w, process.exec).create(f.scope.threadId, f.runId, f.request), "verification_changed", 409)
  expect(process.calls).toHaveLength(0); expect(publications(f)).toEqual([])
}, 30_000)

test("fixed two-stage capture publishes private original bytes last, reuses same checks and reads history without current engine or exec", async () => {
  const { VerificationService } = await api(), f = fixture(), before = sourceHashes(f), process = processFixture(f, stage => { if (stage === "verify") expect(publications(f)).toEqual([]) }), service = new VerificationService(f.w, process.exec)
  const record = await service.create(f.scope.threadId, f.runId, f.request), id = record.report.verificationId
  expect(process.calls).toHaveLength(2); expect(record.report.sampleProof?.physicalCount).toBe(48)
  expect(record.report.items.every((item: any) => item.status === "unknown")).toBe(true)
  const privateRoot = path.join(f.w.codexHome, "harness-verifications", id), reportBytes = readFileSync(path.join(privateRoot, "report.json"))
  expect(hash(reportBytes)).toBe(record.reportSHA256); expect(reportBytes.length).toBe(record.bytes)
  for (const name of ["record.json", "descriptor.json", "request.json", "sample.json", "report.json"]) expect(lstatSync(path.join(privateRoot, name)).mode & 0o777).toBe(0o600)
  expect(await service.create(f.scope.threadId, f.runId, { ...f.request, checks: [...f.request.checks].reverse() })).toEqual(record)
  expect(process.calls).toHaveLength(2); expect(sourceHashes(f)).toEqual(before)
  paths.engine = path.join(f.engine, "missing-current-engine")
  expect(service.read(f.scope.threadId, f.runId, id)).toEqual(record)
  const summaries = service.list(f.scope.threadId, f.runId)
  expect(summaries).toHaveLength(1); expect(summaries[0].counts.unknown).toBe(2)
  expect(process.calls).toHaveLength(2)
  expect(() => service.read("00000000-0000-4000-8000-000000000000", f.runId, id)).toThrow()
}, 30_000)

test("reuse requires the complete original byte sources, including execution bytes when result and code hashes are identical", async () => {
  const { VerificationService } = await api(), f = fixture(), process = processFixture(f), service = new VerificationService(f.w, process.exec)
  const first = await service.create(f.scope.threadId, f.runId, f.request)
  const execution = path.join(f.w.inputs, ".ks-managed", f.runId, "execution.json"), completed = path.join(f.w.codexHome, "harness-runs", f.runId, "completed.json")
  const executionBytes = Buffer.concat([readFileSync(execution), Buffer.from("\n")]), receipt = JSON.parse(readFileSync(completed, "utf8"))
  chmodSync(execution, 0o600); writeFileSync(execution, executionBytes); chmodSync(execution, 0o444)
  receipt.executionSHA256 = hash(executionBytes); writeFileSync(completed, raw(receipt))
  expect(readCompletedManagedRun(f.w, f.runId)?.result.sha256).toBe(first.report.resultSHA256)
  const second = await service.create(f.scope.threadId, f.runId, f.request)
  expect(second.report.verificationId).not.toBe(first.report.verificationId); expect(process.calls).toHaveLength(4)
}, 30_000)

test("candidate index is private completed run scoped, paginated and pure read with no directory creation", async () => {
  const { VerificationService } = await api(), f = fixture(), process = processFixture(f), service = new VerificationService(f.w, process.exec), before = sourceHashes(f)
  expect(service.candidates(f.scope.threadId)).toEqual({ runs: [expect.objectContaining({ runId: f.runId, resultSHA256: f.receipt.result.sha256, nobs: 48, eligible: true, reason: null })], nextOffset: null })
  expect(service.candidates(f.scope.threadId, 1)).toEqual({ runs: [], nextOffset: null })
  expect(service.candidates("00000000-0000-4000-8000-000000000000")).toEqual({ runs: [], nextOffset: null })
  for (const offset of [-1, 0.1, "0", Number.MAX_SAFE_INTEGER + 1]) expect(() => service.candidates(f.scope.threadId, offset)).toThrow()
  expect(service.list(f.scope.threadId, f.runId)).toEqual([])
  expect(existsSync(path.join(f.w.inputs, ".ks-verifications"))).toBe(false); expect(existsSync(path.join(f.w.codexHome, "harness-verifications"))).toBe(false)
  expect(sourceHashes(f)).toEqual(before); expect(process.calls).toHaveLength(0)
}, 30_000)

test("foreign scoped truncated records cannot block current list/reuse, while matching scoped corruption still refuses", async () => {
  const { VerificationService } = await api(), f = fixture(), process = processFixture(f), service = new VerificationService(f.w, process.exec)
  const record = await service.create(f.scope.threadId, f.runId, f.request), parent = path.join(f.w.codexHome, "harness-verifications"), own = path.join(parent, record.report.verificationId)
  const foreignId = randomUUID(), foreign = path.join(parent, foreignId), threadId = randomUUID(), runId = randomUUID()
  mkdirSync(foreign, { mode: 0o700 })
  const request = JSON.parse(readFileSync(path.join(own, "request.json"), "utf8")), descriptor = JSON.parse(readFileSync(path.join(own, "descriptor.json"), "utf8"))
  Object.assign(request, { verificationId: foreignId, threadId, runId }); descriptor.requestSHA256 = hash(raw(request)); Object.assign(descriptor.scope, { verificationId: foreignId, threadId, runId })
  writeFileSync(path.join(foreign, "request.json"), raw(request), { mode: 0o600 }); writeFileSync(path.join(foreign, "descriptor.json"), raw(descriptor), { mode: 0o600 }); writeFileSync(path.join(foreign, "record.json"), "{", { mode: 0o600 })
  expect(service.list(f.scope.threadId, f.runId)).toHaveLength(1)
  expect(await service.create(f.scope.threadId, f.runId, f.request)).toEqual(record); expect(process.calls).toHaveLength(2)
  await refused(Promise.resolve().then(() => service.read(f.scope.threadId, f.runId, foreignId)), "verification_missing", 404)
  writeFileSync(path.join(own, "record.json"), "{")
  expect(() => service.list(f.scope.threadId, f.runId)).toThrow()
  await refused(service.create(f.scope.threadId, f.runId, f.request), "verification_output_invalid", 503)
  expect(process.calls).toHaveLength(2); expect(readFileSync(path.join(foreign, "record.json"), "utf8")).toBe("{")
}, 30_000)

test("bounded stderr warnings preserve private diagnostics and do not reject valid stdout or enter public records/errors", async () => {
  const { VerificationService } = await api(), f = fixture(), process = processFixture(f)
  const marker = "SingularMatrixWarning: /private/diagnostic-only\n", warning = marker + "w".repeat(200_000 - Buffer.byteLength(marker))
  const service = new VerificationService(f.w, async (...args: Parameters<typeof process.exec>) => ({ ...await process.exec(...args), stderr: warning }))
  const record = await service.create(f.scope.threadId, f.runId, f.request), privateRoot = path.join(f.w.codexHome, "harness-verifications", record.report.verificationId)
  expect(process.calls).toHaveLength(2)
  for (const stage of ["prepare", "verify"]) { const file = path.join(privateRoot, stage + ".stderr.txt"); expect(readFileSync(file, "utf8")).toBe(warning); expect(lstatSync(file).mode & 0o777).toBe(0o600) }
  expect(JSON.stringify([record, service.list(f.scope.threadId, f.runId), service.read(f.scope.threadId, f.runId, record.report.verificationId)])).not.toContain(marker.trim())
  for (const stderr of [marker + "警".repeat(66_667), null]) {
    const invalid = fixture(), child = processFixture(invalid)
    await refused(new VerificationService(invalid.w, async (...args: Parameters<typeof child.exec>) => ({ ...await child.exec(...args), stderr })).create(invalid.scope.threadId, invalid.runId, invalid.request), "verification_output_invalid", 503)
    expect(publications(invalid)).toEqual([])
  }
}, 30_000)

test("sample spec raw byte hash, original identity/fit/lineage and every report sample proof field are binding", async () => {
  const { VerificationService } = await api()
  const changes: ((stage: string, c: any) => void)[] = [
    (stage, c) => { if (stage === "prepare:before") c.sample.source.specSHA256 = "f".repeat(64) },
    (stage, c) => { if (stage === "prepare:before") { c.sample.specDocument = JSON.stringify({ changed: true }); c.sample.source.specSHA256 = hash(c.sample.specDocument) } },
    (stage, c) => { if (stage === "prepare:before") c.sample.source.turnId = "other-turn" },
    (stage, c) => { if (stage === "prepare:before") c.sample.fit.statistical_nobs-- },
    (stage, c) => { if (stage === "prepare:before") c.sample.sampleProof.lineage.row_ids.reverse() },
    ...["physicalCount", "statisticalNobs", "orderedHash", "setHash", "matrixHash"].map(key => (stage: string, c: any) => { if (stage === "verify:before") c.report.sampleProof[key] = typeof c.report.sampleProof[key] === "number" ? 47 : "f".repeat(64) }),
    (stage, c) => { if (stage === "verify:before") c.report.verifier.codeSHA256 = "f".repeat(64) },
    (stage, c) => { if (stage === "verify:before") c.report.oracle.sha256 = "f".repeat(64) },
  ]
  for (const change of changes) {
    const f = fixture(), process = processFixture(f, change), service = new VerificationService(f.w, process.exec)
    await refused(service.create(f.scope.threadId, f.runId, f.request), "verification_output_invalid", 503)
    expect(publications(f)).toEqual([])
  }
}, 90_000)

test("source, current verifier, copied request/code/sample and active scope changes across await refuse late publication", async () => {
  const { VerificationService } = await api()
  for (const target of ["source", "current-verifier", "copied-code", "request", "sample", "scope"] as const) {
    const f = fixture(); let current = true
    const process = processFixture(f, (stage, c) => {
      if (stage !== (target === "sample" || target === "scope" ? "verify" : "prepare")) return
      if (target === "scope") { current = false; return }
      const file = target === "source" ? path.join(f.w.inputs, ".ks-managed", f.runId, "execution.json") : target === "current-verifier" ? path.join(f.engine, "src/killstata_econometrics_engine/verification.py") : target === "copied-code" ? path.join(c.job, "workspace", f.receipt.workspaceId, "inputs/.ks-managed", f.runId, "code/src/killstata_econometrics_engine/managed_execution.py") : target === "request" ? c.requestFile : path.join(c.job, "sample.json")
      chmodSync(file, 0o600); writeFileSync(file, "changed\n")
    })
    await refused(new VerificationService(f.w, process.exec).create(f.scope.threadId, f.runId, f.request, { isCurrent: () => current }), "verification_changed", 409)
    expect(publications(f)).toEqual([])
  }
}, 45_000)

test("cancel waits for the owned command terminal and concurrent same-run create refuses; cancelled process cannot publish success", async () => {
  const { VerificationService } = await api(), f = fixture(), controller = new AbortController()
  let release!: () => void, settled = false
  const stopped = new Promise<void>(resolve => { release = resolve }), process = processFixture(f, async stage => { if (stage === "prepare") await stopped }), service = new VerificationService(f.w, process.exec)
  expect(service.hasPending()).toBe(false)
  const pending = service.create(f.scope.threadId, f.runId, f.request, { signal: controller.signal }); void pending.then(() => { settled = true }, () => { settled = true })
  await Promise.resolve(); expect(process.calls).toHaveLength(1); expect(service.hasPending()).toBe(true)
  await refused(service.create(f.scope.threadId, f.runId, f.request), "verification_running", 409)
  controller.abort(); await Promise.resolve(); expect(settled).toBe(false); expect(process.calls[0].signal.aborted).toBe(true)
  release(); await refused(pending, "verification_cancelled", 409)
  expect(publications(f)).toEqual([]); expect(process.calls).toHaveLength(1); expect(service.hasPending()).toBe(false)
}, 30_000)

test("deadline, native errors, dirty stdout/oversized stderr and linked report do not become success records or leak exception paths", async () => {
  const { VerificationService } = await api()
  for (const mode of ["timeout", "native-timeout", "error", "stdout", "stderr", "report-link"] as const) {
    const f = fixture(), process = processFixture(f, (stage, c) => { if (mode === "report-link" && stage === "verify") { renameSync(c.output, c.output + ".kept"); symlinkSync(c.output + ".kept", c.output) } })
    let now = Date.now(), clock: ReturnType<typeof setTimeout> | undefined
    const exec = async (...args: Parameters<typeof process.exec>) => {
      if (mode === "error") throw Error("private /Users/secret/input.csv")
      const result = await process.exec(...args)
      if (mode === "timeout") { const original = Date.now; Date.now = () => now + 300_500; clock = setTimeout(() => { Date.now = original }, 0) }
      return mode === "native-timeout" ? { ...result, timedOut: true } : mode === "stdout" ? { ...result, stdout: "arbitrary output\n" + result.stdout } : mode === "stderr" ? { ...result, stderr: "w".repeat(200_001) } : result
    }
    const originalNow = Date.now
    try { await refused(new VerificationService(f.w, exec).create(f.scope.threadId, f.runId, f.request), mode === "timeout" || mode === "native-timeout" ? "verification_timeout" : mode === "error" ? "verification_failed" : "verification_output_invalid", mode === "timeout" || mode === "native-timeout" ? 504 : 503) }
    finally { if (clock) clearTimeout(clock); Date.now = originalNow }
    expect(publications(f)).toEqual([])
  }
}, 30_000)

test("VerificationService.create completes end-to-end on a managed feols run with a unit step", async () => {
  const { VerificationService } = await api()
  const cache = path.join(paths.harnessRoot, ".cache")
  mkdirSync(cache, { recursive: true })
  const dataRoot = mkdtempSync(path.join(cache, "verify-unit-step-"))
  tempDirs.push(dataRoot)
  process.env.KILLSTATA_DATA_DIR = dataRoot

  const w = workspacePaths(createWorkspace("unit-step-verify").id), threadId = randomUUID()
  bindThreadInstructions(w, threadId, captureThreadInstructions(w))
  writeFileSync(path.join(w.inputs, "panel.csv"), "id,x,y\n1,100,2.1\n2,200,3.9\n3,300,6.2\n4,400,7.8\n5,500,10.3\n6,600,11.9\n")
  const spec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    sample: "单位换算回归",
    inference: "iid",
    identification: "回归测试",
    execution: {
      reads: [{ name: "raw", inputName: "panel.csv" }],
      steps: [{ kind: "unit", input: "raw", output: "scaled", column: "x", factor: 0.01, from: "分", to: "元" }],
      data: "scaled",
      model: { vcov: "iid" },
    },
  })
  const runtime = path.join(w.repro, "unit-test-runtime")
  for (const dir of ["home", "tmp", "mpl", "jit-cache"]) mkdirSync(path.join(runtime, dir), { recursive: true })
  const execReal: ManagedExec = (command, cwd, env, timeoutMs, signal) => new Promise((resolve, reject) => {
    const isolated = { ...env, HOME: path.join(runtime, "home"), TMPDIR: path.join(runtime, "tmp"), TMP: path.join(runtime, "tmp"), TEMP: path.join(runtime, "tmp"), MPLCONFIGDIR: path.join(runtime, "mpl"), NUMBA_CACHE_DIR: path.join(runtime, "jit-cache"), XDG_CACHE_HOME: path.join(runtime, "jit-cache") }
    const child = spawn(command[0]!, command.slice(1), { cwd, env: isolated, stdio: ["ignore", "pipe", "pipe"], signal })
    let stdout = "", stderr = "", timedOut = false
    child.stdout.on("data", chunk => { stdout += chunk })
    child.stderr.on("data", chunk => { stderr += chunk })
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, timeoutMs)
    child.on("error", err => { clearTimeout(timer); reject(err) })
    child.on("close", exitCode => { clearTimeout(timer); resolve({ exitCode, stdout, stderr, timedOut }) })
  })
  const scope: ManagedRunScope = { threadId, turnId: randomUUID(), mode: "default", modeDeveloperInstructionsSHA256: hash("unit-step"), isCurrent: () => true }
  const preview = await prepareDataChangePreview(w, spec, scope, execReal)
  const decision = confirmMainSpec(w, threadId, "approved-unit", spec, preview.binding)
  const run = await runManagedExecution(w, { ...scope, turnId: randomUUID() }, decision.id, execReal)
  const receipt = readCompletedManagedRun(w, run.runId)!
  const record = await new VerificationService(w, execReal).create(threadId, run.runId, { expectedResultSHA256: receipt.result.sha256, checks: ["row_permutation", "irrelevant_column"] })
  expect(record.report.executionOutcome).toBe("completed")
  expect(record.report.items.filter((i: any) => i.scope === "invariant").every((i: any) => i.status === "matched")).toBe(true)
}, 60_000)

test("VerificationService.create accepts >2 MiB expected-preview.json, observed.json, and preview.json up to DATA cap", async () => {
  const { VerificationService } = await api()
  const cache = path.join(paths.harnessRoot, ".cache")
  mkdirSync(cache, { recursive: true })
  const dataRoot = mkdtempSync(path.join(cache, "verify-large-panel-"))
  tempDirs.push(dataRoot)
  process.env.KILLSTATA_DATA_DIR = dataRoot

  const w = workspacePaths(createWorkspace("large-panel-verify").id), threadId = randomUUID()
  bindThreadInstructions(w, threadId, captureThreadInstructions(w))
  const extraCols = Array.from({ length: 32 }, (_, i) => `c${i}`)
  const lines = [["id", "x", "y", ...extraCols].join(",")]
  for (let i = 1; i <= 4800; i++) {
    lines.push([i, i * 10, (i * 0.2 + (i % 7)).toFixed(2), ...extraCols.map((_, j) => (i + j) % 13)].join(","))
  }
  writeFileSync(path.join(w.inputs, "large.csv"), lines.join("\n") + "\n")
  const spec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    sample: "大面板回归",
    inference: "iid",
    identification: "回归测试",
    execution: {
      reads: [{ name: "raw", inputName: "large.csv" }],
      steps: [],
      data: "raw",
      model: { vcov: "iid" },
    },
  })
  const runtime = path.join(w.repro, "large-test-runtime")
  for (const dir of ["home", "tmp", "mpl", "jit-cache"]) mkdirSync(path.join(runtime, dir), { recursive: true })
  const execReal: ManagedExec = (command, cwd, env, timeoutMs, signal) => new Promise((resolve, reject) => {
    const isolated = { ...env, HOME: path.join(runtime, "home"), TMPDIR: path.join(runtime, "tmp"), TMP: path.join(runtime, "tmp"), TEMP: path.join(runtime, "tmp"), MPLCONFIGDIR: path.join(runtime, "mpl"), NUMBA_CACHE_DIR: path.join(runtime, "jit-cache"), XDG_CACHE_HOME: path.join(runtime, "jit-cache") }
    const child = spawn(command[0]!, command.slice(1), { cwd, env: isolated, stdio: ["ignore", "pipe", "pipe"], signal })
    let stdout = "", stderr = "", timedOut = false
    child.stdout.on("data", chunk => { stdout += chunk })
    child.stderr.on("data", chunk => { stderr += chunk })
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, timeoutMs)
    child.on("error", err => { clearTimeout(timer); reject(err) })
    child.on("close", exitCode => { clearTimeout(timer); resolve({ exitCode, stdout, stderr, timedOut }) })
  })
  const scope: ManagedRunScope = { threadId, turnId: randomUUID(), mode: "default", modeDeveloperInstructionsSHA256: hash("large-panel"), isCurrent: () => true }
  const preview = await prepareDataChangePreview(w, spec, scope, execReal)
  const decision = confirmMainSpec(w, threadId, "approved-large", spec, preview.binding)
  const run = await runManagedExecution(w, { ...scope, turnId: randomUUID() }, decision.id, execReal)
  const receipt = readCompletedManagedRun(w, run.runId)!
  expect(receipt.version).toBe(2)
  expect(receipt.preview.expected.bytes).toBeGreaterThan(2 * 1024 * 1024)
  expect(receipt.observed.bytes).toBeGreaterThan(2 * 1024 * 1024)
  expect(receipt.preview.observed.bytes).toBeGreaterThan(2 * 1024 * 1024)
  const record = await new VerificationService(w, execReal).create(threadId, run.runId, { expectedResultSHA256: receipt.result.sha256, checks: ["row_permutation"] })
  expect(record.report.executionOutcome).toBe("completed")
  expect(record.report.items.filter((i: any) => i.scope === "invariant").every((i: any) => i.status === "matched")).toBe(true)
}, 90_000)
