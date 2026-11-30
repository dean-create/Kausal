// Finite trusted-boundary fixtures and real filesystem staging; no Python, Native or fit acceptance.
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { parseArFResultText } from "../../../packages/contract/src/arci"
import { compareArFResults, AR_F_COMPARISON_TOLERANCE } from "../src/arci-comparison"

const source = path.join(import.meta.dir, "../src/candidate-run.ts")
const realNow = Date.now
afterEach(() => { Date.now = realNow })
const cache = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), "ks-candidate-run-")), hash = (v: Buffer | string) => createHash("sha256").update(v).digest("hex"), doc = (v: unknown) => Buffer.from(JSON.stringify(v) + "\n")
afterAll(() => fs.rmSync(cache, { recursive: true, force: true }))
const json = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"))
const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : v !== null && typeof v === "object" ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
const pin = (file: string) => { const raw = fs.readFileSync(file); return { path: path.basename(file), sha256: hash(raw), bytes: raw.length } }
function save(file: string, value: unknown, mode = 0o600) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.isBuffer(value) ? value : doc(value)); fs.chmodSync(file, mode) }
function fixture(kind: "workspace_python" | "method_package" = "workspace_python", incompatible = false) {
  const data = fs.mkdtempSync(path.join(cache, "run-")), root = path.join(data, "workspaces", randomUUID()), harness = path.join(data, "harness"), engine = path.join(harness, "engine")
  const w = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), repro: path.join(root, "repro"), deliveries: path.join(root, "deliveries"), codexHome: path.join(root, "codex-home") }
  for (const dir of Object.values(w)) fs.mkdirSync(dir, { recursive: true })
  const paths = { data, harnessRoot: harness, engine, python: path.join(data, "python") }; save(paths.python, Buffer.from("FINITE_BINARY_NEVER_RUN"))
  for (const name of ["method-run.py", "method-self-check.py"]) save(path.join(harness, "config", name), Buffer.from("# fixed synthetic driver, never run\n"))
  const engineNames = ["__init__.py", "managed_execution.py", "candidate_input.py", "ar_f_result.py", "errors.py"]
  for (const name of engineNames) save(path.join(engine, "src/killstata_econometrics_engine", name), Buffer.from("# finite fixed code\n"))
  const body = Buffer.from("raise RuntimeError('POISON_IMPORT')\ndef run(frame, parameters): return {}\n"), live = path.join(w.outputs, "method.py"); save(live, body)
  const ref = kind === "workspace_python" ? { kind, path: "method.py", sha256: hash(body), bytes: body.length } : { kind, packageId: randomUUID(), contentHash: hash("fixed package"), selectionRevision: 1 }
  const roles = { dependent: "y", endogenous: "x", instrument: "z", control: "w" }, specId = "1".repeat(16), threadId = randomUUID(), turnId = randomUUID()
  const spec = { dependent: "y", explanatory: ["x"], controls: ["w"], sample: "四行合成", fixedEffects: [], clusterBy: [], inference: "经典AR-F", identification: "工程演示", execution: { version: 1, reads: [{ name: "a", inputName: "data.csv" }], steps: [], data: "a", model: { engine: "killstata.ar_f@1", intercept: true, alpha: .05, instrument: "z", missing: "error" }, codeRef: ref } }
  const columns = Object.values(roles).map((name, i) => ({ name, dtype: "int64", values: [1, 2, 3, 4].map(v => ["int64", String(v + i)]) })), mapping = [2, 3, 4, 5].map(v => [`row:v2:${"a".repeat(64)}:${v}`])
  const components = [{ column: "__ks_managed_row_a", source_ref: "a", namespace: "a".repeat(64) }], lineage = { schema: "killstata_lineage_fingerprint", version: 1, components, physical_count: 4, missing_counts: [0], ordered_hash: hash("ordered"), set_hash: hash("set"), row_ids: mapping.map(v => "lineage:v1:" + hash(v[0]!)) }
  const preview = { plan: spec.execution, final: { proof: { rows: 4, lineage }, mapping }, reads: [], steps: [] }, env = { python: "3.12.13", numpy: "2.0.0", pandas: "3.0.0", scipy: "1.18.0" }
  const frame = { schema: "killstata_candidate_frame", version: 1, rows: 4, roles, columns }, referenceFrame = { schema: "killstata_materialized_frame", version: 1, rows: 4, proof: { schema: "killstata_frame_proof", version: 1, rows: 4, columns: [...columns.map(({ name, dtype }) => ({ name, dtype })), { name: components[0]!.column, dtype: "string" }], contentHash: hash("four role content"), lineage }, components: components.map(v => [v.column, v.source_ref, v.namespace]), columns: [...columns, { name: components[0]!.column, dtype: "string", values: mapping.map(v => ["str", v[0]]) }] }
  const header = Buffer.from(canonical({ roles, rows: 4, columns: Object.values(roles), dtype: "float64-le" })), length = Buffer.alloc(8); length.writeBigUInt64BE(BigInt(header.length)); const values = Buffer.alloc(4 * 4 * 8)
  for (let row = 0; row < 4; row++) for (let col = 0; col < 4; col++) values.writeDoubleLE(row + col + 1, (row * 4 + col) * 8)
  const matrixSHA256 = hash(Buffer.concat([Buffer.from("KillStata.ar-f-matrix.v1\0"), length, header, values]))
  const numeric = { schema: "killstata_ar_f_result", version: 1, nobs: 4, alpha: .05, dfn: 1, dfd: 1, confidenceSet: { intervals: [{ lower: -1, upper: 1, lowerClosed: true, upperClosed: true }] } }
  const state = { current: true, sourceChanged: false, envChanged: false, candidateValue: structuredClone(numeric), referenceValue: structuredClone(numeric), events: [] as string[], handles: [] as any[], inspect: undefined as undefined | ((phase: string, call: any) => void | Promise<void>), cleanupError: false, modelRequest: false, referenceFail: false }
  const inputs = new Map<string, any>(), codes = new Map<string, any>(), candidates = new Map<string, any>(), scope = { threadId, turnId, mode: "default" as const, modeDeveloperInstructionsSHA256: hash("mode"), isCurrent: () => state.current }
  save(path.join(w.inputs, "data.csv"), Buffer.from("y,x,z,w\n1,2,3,4\n2,3,4,5\n3,4,5,6\n4,5,6,7\n"))
  const captureManagedInputs = (_w: any, id: string, reads: any) => { const dir = path.join(w.inputs, ".ks-managed", id); fs.mkdirSync(path.join(w.codexHome, "harness-runs", id), { recursive: true }); const raw = fs.readFileSync(path.join(w.inputs, "data.csv")); save(path.join(dir, "inputs/data.csv"), raw, 0o444); const value = { workspaceId: path.basename(root), workspaceRoot: root, runId: id, reads, inputs: [{ inputName: "data.csv", sha256: hash(raw), bytes: raw.length, confirmation: null, effectiveReadSHA256: null }] }; inputs.set(id, value); return value }
  const captureManagedCode = (_w: any, id: string) => { const files = engineNames.map(name => { const rel = "src/killstata_econometrics_engine/" + name, raw = fs.readFileSync(path.join(engine, rel)); save(path.join(w.inputs, ".ks-managed", id, "code", rel), raw, 0o444); return { path: rel, sha256: hash(raw), bytes: raw.length } }); const value = { workspaceId: path.basename(root), workspaceRoot: root, runId: id, digest: hash(canonical(files)), files }; codes.set(id, value); return value }
  const captureCandidateCode = (_w: any, id: string) => { const dir = path.join(w.inputs, ".ks-managed", id, "candidate-code"), files = [{ path: "assets/method.py", sha256: hash(body), bytes: body.length }]; save(path.join(dir, files[0]!.path), body, 0o444); if (kind === "method_package") { const raw = doc({ draft: { dependencies: {}, parameters: {}, inputContract: { requiredColumns: [], uniqueKeys: [] }, resultAdapter: { kind: incompatible ? "killstata_result_v2" : "json", path: null } } }); save(path.join(dir, "package-manifest.json"), raw, 0o444); files.push({ path: "package-manifest.json", sha256: hash(raw), bytes: raw.length }) }; const value = { workspaceId: path.basename(root), preparedRunId: id, codeRef: ref, entrypoint: "assets/method.py", files, digest: hash(id) }; save(path.join(dir, "manifest.json"), value, 0o444); candidates.set(id, value); return value }
  const approvedId = randomUUID(), prepared = captureManagedInputs(w, approvedId, spec.execution.reads), code = captureManagedCode(w, approvedId), candidate = captureCandidateCode(w, approvedId), binding = { preparedRunId: approvedId }
  const oldWrapper = { schema: "killstata_managed_preview_observations", version: 1, workspaceId: path.basename(root), threadId, turnId, preparedRunId: approvedId, codeSHA256: code.digest, preview }; save(path.join(w.codexHome, "harness-runs", approvedId, "preview.observed.json"), oldWrapper)
  const receipt = { preparedRunId: approvedId, spec, binding, code, prepared, preview, observed: pin(path.join(w.codexHome, "harness-runs", approvedId, "preview.observed.json")), previewDigest: hash(canonical(preview)), python: { executable: paths.python, realpath: paths.python, sha256: pin(paths.python).sha256 } }, approved = { decision: { id: specId, spec, executionBinding: binding }, prepared }
  const outcome = (stdout = "", exitCode = 0) => ({ exitCode, stdout, stderr: "PRIVATE_CANARY_log", timedOut: false })
  const factory = async (id: string, denied: readonly string[]) => {
    const r = path.join(data, "probes", id), pw = { root: r, inputs: path.join(r, "inputs"), repro: path.join(r, "repro") }; for (const dir of Object.values(pw)) fs.mkdirSync(dir, { recursive: true })
    const index = state.handles.length, handle = { closed: false, worker: { paths: pw, async runVerificationCommand(command: string[], cwd: string, runtimeEnv: any, timeout: number, signal: AbortSignal, current: () => boolean) {
      const phase = index === 0 ? command[3]! : "reference", call = { command, cwd, runtimeEnv, timeout, signal, current, paths: pw }; state.events.push(phase); await state.inspect?.(phase, call); if (signal.aborted) throw Object.assign(Error("cancelled"), { code: "verification_cancelled" })
      if (phase === "environment") return outcome(JSON.stringify({ phase: "finite environment" }))
      if (phase === "run") { save(path.join(cwd, "candidate.result.json"), state.candidateValue); return outcome("untrusted candidate prose") }
      expect(state.handles[0].closed).toBe(true); if (state.referenceFail) return outcome("", 7)
      save(path.join(cwd, "reference.result.json"), state.referenceValue)
      const request = json(command[command.indexOf("--manifest") + 1]!), fit = { schema: "killstata_managed_ar_f_observations", version: 1, entrypoint: "fit_managed_ar_f", roles, parameters: { alpha: .05, intercept: true, homoskedastic: true, missing: "error" }, input: lineage, expected: lineage, actual: lineage, input_mapping: mapping, used_mapping: mapping, used_positions: [0, 1, 2, 3], dropped_positions: [], physical_count: 4, matrix_sha256: matrixSHA256, result: state.referenceValue }
      save(path.join(cwd, "reference.observed.json"), { schema: "killstata_candidate_reference_observations", version: 1, roles, frame: request.frame, fit, result: pin(path.join(cwd, "reference.result.json")), environment: env }); return outcome(JSON.stringify(pin(path.join(cwd, "reference.observed.json"))))
    } }, assertNoModelRequests() { if (state.modelRequest && index === 0) throw Object.assign(Error("PRIVATE_CANARY_model"), { code: "method_check_model_request" }) }, async close() { state.events.push(index === 0 ? "candidate-close" : "reference-close"); handle.closed = true; if (state.cleanupError && index === 0) throw Error("PRIVATE_CANARY_cleanup") } }
    expect(denied).toContain(w.root); state.handles.push(handle); return handle
  }
  const execTrusted = async (command: string[], cwd: string, runtimeEnv: any, timeout: number, signal: AbortSignal, current: () => boolean) => {
    const call = { command, cwd, runtimeEnv, timeout, signal, current }; state.events.push("prepare"); await state.inspect?.("prepare", call); if (signal.aborted) throw Object.assign(Error("cancel"), { code: "verification_cancelled" })
    const manifest = json(command[command.indexOf("--manifest") + 1]!), output = command[command.indexOf("--output") + 1]!
    save(path.join(output, "frame.json"), frame); save(path.join(output, "reference-frame.json"), referenceFrame)
    save(path.join(output, "prepared.json"), { schema: "killstata_candidate_prepared", version: 1, ...Object.fromEntries(["workspaceId", "threadId", "turnId", "runId", "specId", "codeSHA256"].map(k => [k, manifest[k]])), preview: { ...oldWrapper, preparedRunId: manifest.runId }, frame: pin(path.join(output, "frame.json")), referenceFrame: pin(path.join(output, "reference-frame.json")), matrixSHA256, environment: env }); return outcome(JSON.stringify(pin(path.join(output, "prepared.json"))))
  }
  const ports = { fs, path, createHash, randomUUID, paths, parseArFResultText, compareArFResults, AR_F_COMPARISON_TOLERANCE, parseMainSpec: (v: any) => structuredClone(v), readApprovedManagedSpec: () => { if (state.sourceChanged) throw Error("PRIVATE_CANARY_source"); return approved }, assertDataChangePreviewCurrent: () => receipt, readDataChangePreview: () => receipt, verifyDataChangePreview: (observed: any, manifest: any) => { expect(observed.preparedRunId).toBe(manifest.preparedRunId); return observed.preview }, captureManagedInputs, assertManagedInputsCurrent: (_w: any, id: string) => inputs.get(id), readManagedInputs: (_w: any, id: string) => inputs.get(id), captureManagedCode, readManagedCode: (_w: any, id: string) => codes.get(id), captureCandidateCode, assertCandidateCodeCurrent: (_w: any, id: string) => { if (state.sourceChanged) throw Error("PRIVATE_CANARY_changed"); return candidates.get(id) ?? candidate }, preparePrefixCache: () => ({ assertCurrent() {} }), captureMethodEnvironment: (_raw: string, dependencies: Record<string, string>) => ({ environment: { pythonVersion: env.python, dependencies: Object.entries(dependencies).map(([name, declared]) => ({ name, declared, actual: declared })), fingerprint: hash("environment") }, environmentPins: [pin(paths.python)], assertCurrent() { if (state.envChanged) throw Error("PRIVATE_CANARY_environment") } }), startMethodCheckWorker: () => { throw Error("use finite factory") } }
  return { w, paths, specId, scope, state, factory, execTrusted, ports }
}
function api(f: ReturnType<typeof fixture>) {
  expect(fs.existsSync(source), "candidate run service is missing").toBe(true)
  const raw = fs.readFileSync(source, "utf8"), js = new Bun.Transpiler({ loader: "ts" }).transformSync(raw.replace(/^import .*\n/gm, "").replaceAll("export ", ""))
  return new Function(...Object.keys(f.ports), js + "\nreturn {CandidateRunService,CandidateRunError};")(...Object.values(f.ports)) as { CandidateRunService: new(w: any, factory: any) => { create: (...args: any[]) => Promise<any>; close(): Promise<void> }; CandidateRunError: new(...args: any[]) => Error }
}
test("实验候选服务提供独占create/close，不能退回参考completed路径", () => {
  expect(fs.existsSync(source), "candidate run service is missing").toBe(true)
  const raw = fs.readFileSync(source, "utf8")
  expect(raw).toContain("export class CandidateRunService")
})

test("同ABI原输出经候选退出后独立参考比较，过程私有记录不写completed", async () => {
  const f = fixture(), s = api(f), service = new s.CandidateRunService(f.w, f.factory), result = await service.create(f.specId, f.scope, f.execTrusted)
  expect(result).toMatchObject({ kind: "candidate_run", status: "experimental", comparison: { status: "matched" }, internalSample: "unknown", independent: "unverified" })
  expect(f.state.events.indexOf("candidate-close")).toBeLessThan(f.state.events.indexOf("reference"))
  expect(json(path.join(f.w.root, "outputs", result.result.path))).toEqual(f.state.candidateValue)
  const dir = path.join(f.w.codexHome, "harness-runs", result.runId)
  expect(json(path.join(dir, "candidate-evidence.json"))).toMatchObject({ schema: "killstata_candidate_run", outcome: "success", internalSample: "unknown", independent: "unverified" })
  expect(fs.existsSync(path.join(dir, "completed.json"))).toBe(false)
  await service.close()
}, 15_000)

const records = (f: ReturnType<typeof fixture>) => fs.readdirSync(path.join(f.w.codexHome, "harness-runs")).flatMap(id => { const file = path.join(f.w.codexHome, "harness-runs", id, "candidate-evidence.json"); return fs.existsSync(file) ? [json(file)] : [] })
async function refuses(run: Promise<unknown>, code: string) { let failure: unknown; try { await run } catch (e) { failure = e }; expect(failure).toHaveProperty("code", code); expect(String(failure)).not.toContain("PRIVATE_CANARY"); expect(String(failure)).not.toContain("/Users/") }

test("同步close失败仍是cleanup未确认，reference零调用且service.close持续拒绝", async () => {
  const f = fixture(), s = api(f), factory = async (...args: Parameters<typeof f.factory>) => { const h = await f.factory(...args); h.close = () => { throw Error("PRIVATE_CANARY synchronous cleanup") }; return h }, service = new s.CandidateRunService(f.w, factory)
  await refuses(service.create(f.specId, f.scope, f.execTrusted), "candidate_run_cleanup_unconfirmed")
  expect(f.state.events).not.toContain("reference"); expect(records(f)[0]).toMatchObject({ outcome: "unavailable", cleanup: { candidate: "unconfirmed" } })
  await refuses(service.close(), "candidate_run_cleanup_unconfirmed")
}, 15_000)

test("reference工厂构造清理不明只标reference，不篡改candidate关闭事实", async () => {
  const f = fixture(), s = api(f); let calls = 0
  const factory = async (...args: Parameters<typeof f.factory>) => { if (calls++ === 1) throw Object.assign(new AggregateError([Error("constructor"), Error("cleanup")]), { code: "method_check_cleanup_unconfirmed" }); return f.factory(...args) }, service = new s.CandidateRunService(f.w, factory)
  await refuses(service.create(f.specId, f.scope, f.execTrusted), "candidate_run_cleanup_unconfirmed")
  expect(records(f)[0].cleanup).toEqual({ candidate: "confirmed", reference: "unconfirmed" })
  await refuses(service.close(), "candidate_run_cleanup_unconfirmed")
}, 15_000)

test("候选错误alpha按严格输出拒绝，不能启动reference或记execution成功", async () => {
  const f = fixture(), s = api(f); f.state.candidateValue.alpha = .1; const service = new s.CandidateRunService(f.w, f.factory)
  await refuses(service.create(f.specId, f.scope, f.execTrusted), "candidate_run_output_invalid")
  expect(f.state.events).not.toContain("reference"); expect(records(f)[0]).toMatchObject({ reasonCode: "output_invalid" }); await service.close()
}, 15_000)

test("包的v2适配器不适用于AR-F候选ABI，必须在candidate import前拒绝", async () => {
  const f = fixture("method_package", true), s = api(f), service = new s.CandidateRunService(f.w, f.factory)
  let caught: unknown; try { await service.create(f.specId, f.scope, f.execTrusted) } catch (error) { caught = error }
  expect(caught).toBeInstanceOf(s.CandidateRunError)
  expect(f.state.events).not.toContain("run")
  expect(f.state.events).not.toContain("reference")
  await service.close()
}, 15_000)

test("已启用package与workspace使用同参数/readonly完整code树，candidate看不到参考帧", async () => {
  const f = fixture("method_package"), s = api(f), service = new s.CandidateRunService(f.w, f.factory)
  f.state.inspect = (phase, c) => {
    if (phase === "run" || phase === "environment") { const request = json(path.join(c.paths.inputs, "request.json")); expect(request.parameters).toEqual({ dependent: "y", endogenous: "x", instrument: "z", control: "w", alpha: .05, intercept: true, homoskedastic: true, missing: "error" }); expect(request.code.files.map((x: any) => x.path).sort()).toEqual(["assets/method.py", "manifest.json", "package-manifest.json"]); expect(fs.existsSync(path.join(c.paths.inputs, "reference-frame.json"))).toBe(false); for (const file of request.code.files) expect(fs.statSync(path.join(c.paths.inputs, "code", file.path)).mode & 0o777).toBe(0o444) }
    if (phase === "reference") { expect(fs.existsSync(path.join(c.paths.inputs, "code"))).toBe(false); expect(fs.existsSync(path.join(c.paths.inputs, "method-run.py"))).toBe(false) }
  }
  expect((await service.create(f.specId, f.scope, f.execTrusted)).comparison.status).toBe("matched"); await service.close()
}, 15_000)

test("常量CI保持mismatched并保留候选原值；参考失败只unknown", async () => {
  for (const failed of [false, true]) { const f = fixture(), s = api(f); f.state.candidateValue.confidenceSet.intervals[0]!.lower = 10; f.state.candidateValue.confidenceSet.intervals[0]!.upper = 11; f.state.referenceFail = failed; const service = new s.CandidateRunService(f.w, f.factory), result = await service.create(f.specId, f.scope, f.execTrusted)
    expect(result.comparison.status).toBe(failed ? "unknown" : "mismatched"); expect(json(path.join(f.w.outputs, result.result.path))).toEqual(f.state.candidateValue); expect(result.independent).toBe("unverified"); await service.close()
  }
}, 20_000)

test("Plan/缺批准/异步current在执行与记录前真拒", async () => {
  const f = fixture(), s = api(f), service = new s.CandidateRunService(f.w, f.factory)
  await refuses(service.create(f.specId, { ...f.scope, mode: "plan" }, f.execTrusted), "candidate_run_invalid")
  await refuses(service.create(f.specId, { ...f.scope, isCurrent: () => Promise.resolve(true) }, f.execTrusted), "candidate_run_changed")
  f.state.sourceChanged = true; await refuses(service.create(f.specId, f.scope, f.execTrusted), "candidate_run_changed")
  expect(f.state.events).toEqual([]); expect(records(f)).toEqual([]); await service.close()
})

for (const change of ["source", "stage", "environment", "model"] as const) test(`${change}在await期间变化不得继续candidate/reference`, async () => {
  const f = fixture(), s = api(f), service = new s.CandidateRunService(f.w, f.factory)
  f.state.inspect = (phase, call) => { if (change === "source" && phase === "prepare") f.state.sourceChanged = true; if (change === "stage" && phase === "environment") save(path.join(call.paths.inputs, "unexpected.py"), Buffer.from("# bad\n")); if (change === "environment" && phase === "run") f.state.envChanged = true; if (change === "model" && phase === "run") f.state.modelRequest = true }
  await refuses(service.create(f.specId, f.scope, f.execTrusted), change === "model" ? "candidate_run_failed" : "candidate_run_changed")
  expect(f.state.events).not.toContain("reference"); expect(records(f)[0].outcome).not.toBe("success"); await service.close()
}, 15_000)

test("半写prepare报告即使stdout pin同步更新仍拒，工厂调用零", async () => {
  const f = fixture(), s = api(f), service = new s.CandidateRunService(f.w, f.factory), exec = async (...args: Parameters<typeof f.execTrusted>) => { const outcome = await f.execTrusted(...args), output = args[0][args[0].indexOf("--output") + 1]!; save(path.join(output, "prepared.json"), Buffer.from('{"schema":')); return { ...outcome, stdout: JSON.stringify(pin(path.join(output, "prepared.json"))) } }
  await refuses(service.create(f.specId, f.scope, exec), "candidate_run_output_invalid"); expect(f.state.handles).toHaveLength(0); expect(records(f)[0].outcome).toBe("failed"); await service.close()
}, 15_000)

test("close只取消本service静默命令，等待自有cleanup且拒新create", async () => {
  const f = fixture(), s = api(f), service = new s.CandidateRunService(f.w, f.factory), other = new s.CandidateRunService(f.w, f.factory); let entered!: () => void
  const ready = new Promise<void>(resolve => { entered = resolve }); f.state.inspect = async (phase, call) => { if (phase === "run") { entered(); await new Promise<void>((_resolve, reject) => call.signal.addEventListener("abort", () => reject(Object.assign(Error("finite cancel"), { code: "verification_cancelled" })), { once: true })) } }
  const pending = service.create(f.specId, f.scope, f.execTrusted); await ready; await other.close(); expect(f.state.handles[0].closed).toBe(false)
  await refuses(service.create(f.specId, f.scope, f.execTrusted), "candidate_run_running"); const closing = service.close(); await refuses(pending, "candidate_run_cancelled"); await closing
  expect(f.state.handles[0].closed).toBe(true); expect(f.state.events).not.toContain("reference"); expect(records(f)[0]).toMatchObject({ outcome: "cancelled", candidate: { exitCode: null } }); await refuses(service.create(f.specId, f.scope, f.execTrusted), "candidate_run_failed")
}, 15_000)

test("120秒统一deadline超时不启动reference且记录真实unknown exit", async () => {
  const f = fixture(), s = api(f), service = new s.CandidateRunService(f.w, f.factory), start = Date.now()
  f.state.inspect = phase => { if (phase === "run") Date.now = () => start + 120001 }
  await refuses(service.create(f.specId, f.scope, f.execTrusted), "candidate_run_timeout"); expect(f.state.events).not.toContain("reference"); expect(records(f)[0]).toMatchObject({ outcome: "timed_out" }); await service.close()
}, 15_000)

test("最后登记窗口原scope失效撤回public结果与成功记录，保失败记录", async () => {
  const f = fixture(), s = api(f), service = new s.CandidateRunService(f.w, f.factory), originalOpen = fs.openSync; let changed = false
  const intercept = spyOn(fs, "openSync").mockImplementation(((file: any, ...args: any[]) => { const fd = (originalOpen as any)(file, ...args); if (typeof file === "string" && file.endsWith("/candidate-evidence.json") && !changed) { changed = true; f.state.current = false }; return fd }) as any)
  try { await refuses(service.create(f.specId, f.scope, f.execTrusted), "candidate_run_changed") } finally { intercept.mockRestore() }
  expect(changed).toBe(true); const record = records(f)[0]; expect(record.outcome).toBe("failed"); expect(fs.existsSync(path.join(f.w.outputs, "candidate", record.runId, "candidate.result.json"))).toBe(false); await service.close()
}, 15_000)
