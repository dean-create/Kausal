// 固定旧样本准备与当前验证器分阶段执行；原运行、结果与研究预算只读。
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { isSecureFileStat, SAFE_READ_OPEN_FLAGS, safeRmSync } from "./lib/file-safety"
import { isSupportedFeolsEngine } from "../../../packages/contract/src"
import { VERIFICATION_CHECKS, type VerificationCandidates, type VerificationCheck, type VerificationRecord, type VerificationRequest, type VerificationSampleProof, type VerificationSummary } from "../../../packages/contract/src/verification"
import { paths } from "./config"
import { copyOutputSnapshot } from "./delivery"
import { inventoryManagedCode } from "./managed-code"
import { readCompletedManagedRun, type ManagedRunReceipt } from "./managed-run"
import type { ExecResult } from "./repro"
import { parseVerificationReport, ORACLE_POLICIES, type RuntimeOracleId, type VerificationReportScope } from "./verification-report"
import { readWorkspaceSourceDir, type WorkspacePaths } from "./workspaces"

export const RUNTIME_ORACLE_METHODS = ["did_static", "did2s", "iv_2sls", "iv_test", "rdd_sharp", "psm_matching", "free_ols"] as const
export type RuntimeOracleMethod = typeof RUNTIME_ORACLE_METHODS[number]
export type OracleVerificationRequest = {
  method: RuntimeOracleMethod
  dataPath: string
  resultPath: string
  expectedResultSHA256: string
  spec: Record<string, any>
  checks: VerificationCheck[]
}
export type OracleVerificationRecord = VerificationRecord & {
  method: RuntimeOracleMethod
  oracleId: RuntimeOracleId
}
export type OracleVerificationSummary = VerificationSummary & {
  method: RuntimeOracleMethod
  oracleId: RuntimeOracleId
}
const ORACLE_METHOD_TO_ID: Readonly<Record<RuntimeOracleMethod, RuntimeOracleId>> = {
  did_static: "builtin-did-static-v1",
  did2s: "builtin-did2s-v1",
  iv_2sls: "builtin-iv-2sls-v1",
  iv_test: "builtin-iv-2sls-v1",
  rdd_sharp: "builtin-rdd-sharp-v1",
  psm_matching: "builtin-psm-matching-v1",
  free_ols: "builtin-free-ols-v1",
}
const DATA_EXTS = new Set([".csv", ".tsv", ".xlsx", ".xls", ".parquet", ".pq", ".dta", ".sav", ".zsav"])

type Code = "verification_invalid" | "verification_missing" | "verification_changed" | "verification_not_applicable" | "verification_running" | "verification_cancelled" | "verification_timeout" | "verification_output_invalid" | "verification_failed"
export class VerificationError extends Error {
  readonly status: number
  constructor(readonly code: Code) {
    super(({ verification_invalid: "独立核验请求无效。", verification_missing: "所选运行或核验记录不存在。", verification_changed: "核验的来源、副本或作用域已变化，未发布。", verification_not_applicable: "所选运行不适用当前固定核验。", verification_running: "该运行已有独立核验正在执行。", verification_cancelled: "独立核验已取消，未发布。", verification_timeout: "独立核验超过固定时限，未发布。", verification_output_invalid: "固定核验输出无效，未发布。", verification_failed: "固定核验未能完成，过程保留。" })[code])
    this.status = ({ verification_invalid: 400, verification_missing: 404, verification_changed: 409, verification_not_applicable: 422, verification_running: 409, verification_cancelled: 409, verification_timeout: 504, verification_output_invalid: 503, verification_failed: 503 })[code]
  }
}
export type VerificationExec = (command: string[], cwd: string, env: Record<string, string>, timeoutMs: number, signal: AbortSignal, isCurrent: () => boolean) => Promise<ExecResult>
type Options = { signal?: AbortSignal; isCurrent?: () => boolean }
type Asset = { sha256: string; bytes: number }
type Inventory = ReturnType<typeof inventoryManagedCode>
type FixedRequest = { schema: "killstata_verification_request"; version: 1; verificationId: string; workspaceId: string; threadId: string; runId: string; specId: string; checks: VerificationCheck[]; source: { codeSHA256: string; executionSHA256: string; result: Asset; observed: Asset; preview: Asset }; verifier: Inventory }
type Descriptor = { schema: "killstata_verification_record"; version: 1; createdAt: number; requestSHA256: string; scope: VerificationReportScope; sample: Asset & { proof: VerificationSampleProof } }
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, SHA = /^[a-f0-9]{64}$/
const META = 2 * 1024 * 1024, DATA = 64 * 1024 * 1024, DEADLINE = 300_000
const POLICY_SHA = "c7ba5ee7a51255b5ee85951b16e810ff33c510783428743a515d5f6e50c38698", PACKAGE = "src/killstata_econometrics_engine/"
function need(value: unknown, code: Code = "verification_changed"): asserts value { if (!value) throw new VerificationError(code) }
const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex")
const object = (value: any): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value)
const count = (value: any, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= 0 && value <= max
const uuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value)
const digest = (value: unknown): value is string => typeof value === "string" && SHA.test(value)
function canonical(value: any): string { return JSON.stringify(Array.isArray(value) ? value.map(normalize) : normalize(value)) }
function normalize(value: any): any { return Array.isArray(value) ? value.map(normalize) : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key])])) : value }
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b)
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
function fields(value: any, keys: string, code: Code = "verification_output_invalid") { need(object(value) && same(Object.keys(value).sort(), keys.split(" ").sort()), code); return value }
function json(raw: Buffer): any {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw), value = JSON.parse(text), stack: (Set<string> | null)[] = []
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      const start = i; for (i++; text[i] !== '"'; i++) if (text[i] === "\\") i++
      let next = i + 1; while (next < text.length && /\s/.test(text[next]!)) next++
      if (text[next] === ":") { const keys = stack.at(-1), key = JSON.parse(text.slice(start, i + 1)); need(keys && !keys.has(key), "verification_output_invalid"); keys.add(key) }
    } else if (c === "{" || c === "[") { stack.push(c === "{" ? new Set() : null); need(stack.length <= 100, "verification_output_invalid") }
    else if (c === "}" || c === "]") stack.pop()
  }
  const finite = (v: any): void => { if (typeof v === "number") need(Number.isFinite(v), "verification_output_invalid"); else if (Array.isArray(v)) v.forEach(finite); else if (object(v)) Object.values(v).forEach(finite) }
  finite(value); return value
}
function request(raw: unknown): VerificationRequest {
  const value = fields(raw, "expectedResultSHA256 checks", "verification_invalid")
  need(digest(value.expectedResultSHA256) && Array.isArray(value.checks) && value.checks.length <= VERIFICATION_CHECKS.length && value.checks.every((item: any) => VERIFICATION_CHECKS.includes(item)) && new Set(value.checks).size === value.checks.length, "verification_invalid")
  return { expectedResultSHA256: value.expectedResultSHA256, checks: VERIFICATION_CHECKS.filter(check => value.checks.includes(check)) }
}
function directories(directory: string) {
  let current = path.parse(directory).root; const identities: string[] = []
  for (const part of ["", ...directory.slice(current.length).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part)
    const s = lstatSync(current); need(s.isDirectory() && !s.isSymbolicLink()); identities.push(current + "\0" + s.dev + ":" + s.ino)
  }
  return JSON.stringify(identities)
}
function optional(file: string) { try { return lstatSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error } }
function stable(file: string, maximum: number, mode?: number, retain = true) {
  const ancestors = directories(path.dirname(file)), before = lstatSync(file)
  need(isSecureFileStat(before, mode, { singleLink: false }) && count(before.size, maximum))
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(before) === stamp(fstatSync(fd)))
    const hash = createHash("sha256"), buffer = Buffer.alloc(64 * 1024), chunks: Buffer[] = []; let bytes = 0, n
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) { bytes += n; need(bytes <= before.size); const part = buffer.subarray(0, n); hash.update(part); if (retain) chunks.push(Buffer.from(part)) }
    need(bytes === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && ancestors === directories(path.dirname(file)))
    return { raw: Buffer.concat(chunks), sha256: hash.digest("hex"), bytes, stamp: stamp(before), ancestors }
  } finally { closeSync(fd) }
}
function workspace(w: WorkspacePaths) {
  need(typeof w.root === "string" && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && uuid(path.basename(w.root)), "verification_invalid")
  for (const key of ["inputs", "outputs", "repro", "deliveries"] as const) need(w[key] === path.join(w.root, key), "verification_invalid")
  need(w.codexHome === path.join(w.root, "codex-home"), "verification_invalid"); directories(w.root)
}
function identifiers(w: WorkspacePaths, threadId: string, runId?: string, id?: string) { workspace(w); need(uuid(threadId) && (runId === undefined || uuid(runId)) && (id === undefined || uuid(id)), "verification_invalid") }
function ensure(directory: string) { directories(path.dirname(directory)); if (!optional(directory)) mkdirSync(directory, { mode: 0o700 }); directories(directory) }
function exclusive(directory: string) { directories(path.dirname(directory)); need(!optional(directory)); mkdirSync(directory, { mode: 0o700 }); return directories(directory) }
function nested(directory: string, relative: string) { let current = directory; for (const name of relative.split("/")) { current = path.join(current, name); ensure(current) }; return current }
function tree(root: string, files: string[], mode?: number) {
  const expected = new Set(files), allowed = new Set([""]), found: string[] = []
  for (const file of expected) { const parts = file.split("/"); for (let i = 1; i < parts.length; i++) allowed.add(parts.slice(0, i).join("/")) }
  const walk = (directory: string, prefix: string) => {
    directories(directory)
    for (const name of readdirSync(directory)) {
      const rel = prefix ? prefix + "/" + name : name, file = path.join(directory, name), s = lstatSync(file)
      need(!s.isSymbolicLink())
      if (s.isDirectory()) { need(allowed.has(rel)); walk(file, rel) }
      else { need(isSecureFileStat(s, mode, { singleLink: false }) && expected.has(rel)); found.push(rel) }
    }
  }
  walk(root, ""); need(same(found.sort(), [...expected].sort()))
}
function applicable(receipt: ManagedRunReceipt): receipt is ManagedRunReceipt & { version: 2 } { return receipt.version === 2 && isSupportedFeolsEngine(receipt.spec.execution?.model.engine) && receipt.spec.execution.model.weights === null && receipt.spec.fixedEffects.length <= 2 && receipt.observations.fit.library === "pyfixest" }
function sampleBinding(raw: Buffer, receipt: ManagedRunReceipt, preview: any) {
  const doc = fields(json(raw), "schema version source spec specDocument fit preparedProof sampleProof components columns")
  need(doc.schema === "killstata_verification_sample" && doc.version === 1, "verification_output_invalid")
  const source = fields(doc.source, "workspaceId threadId turnId runId specId specRevision codeSHA256 resultSHA256 specSHA256")
  const expected = { workspaceId: receipt.workspaceId, threadId: receipt.threadId, turnId: receipt.turnId, runId: receipt.runId, specId: receipt.specId, specRevision: 1, codeSHA256: receipt.code.digest, resultSHA256: receipt.result.sha256 }
  need(typeof doc.specDocument === "string" && Buffer.from(doc.specDocument).toString("utf8") === doc.specDocument && digest(source.specSHA256) && hash(Buffer.from(doc.specDocument)) === source.specSHA256
    && same(source, { ...expected, specSHA256: source.specSHA256 }) && same(json(Buffer.from(doc.specDocument)), receipt.spec) && same(doc.spec, receipt.spec), "verification_output_invalid")
  const fit = fields(doc.fit, "library library_version entrypoint parameters physical_count statistical_nobs term_map dropped_terms has_intercept")
  need(same(fit, Object.fromEntries(Object.keys(fit).map(key => [key, receipt.observations.fit[key]]))), "verification_output_invalid")
  const proof = fields(doc.sampleProof, "schema version rows columns contentHash lineage")
  need(proof.rows === fit.physical_count && digest(proof.contentHash) && same(proof.lineage, receipt.observations.fit.actual) && same(doc.preparedProof, preview.final.proof)
    && same(doc.components, proof.lineage.components.map((c: any) => [c.column, c.source_ref, c.namespace])), "verification_output_invalid")
  const summary: VerificationSampleProof = { physicalCount: fit.physical_count, statisticalNobs: fit.statistical_nobs, orderedHash: proof.lineage.ordered_hash, setHash: proof.lineage.set_hash, matrixHash: proof.contentHash }
  return { specSHA256: source.specSHA256 as string, proof: summary }
}
function summary(record: VerificationRecord): VerificationSummary {
  const counts = { matched: 0, different: 0, not_comparable: 0, not_applicable: 0, unknown: 0 }
  for (const item of record.report.items) counts[item.status]++
  return { verificationId: record.report.verificationId, runId: record.report.runId, resultSHA256: record.report.resultSHA256, createdAt: record.createdAt, checks: record.checks, executionOutcome: record.report.executionOutcome, counts }
}

export class VerificationService {
  private running = new Set<string>()
  constructor(private w: WorkspacePaths, private exec: VerificationExec) {}
  hasPending(): boolean { return this.running.size > 0 }

  candidates(threadId: string, offset = 0): VerificationCandidates {
    try {
      identifiers(this.w, threadId); need(count(offset), "verification_invalid")
      const parent = path.join(this.w.codexHome, "harness-runs"); if (!optional(parent)) return { runs: [], nextOffset: null }
      directories(parent); const runs: VerificationCandidates["runs"] = [], names = readdirSync(parent).filter(uuid).sort(); need(names.length <= 4096)
      for (const runId of names) {
        const file = path.join(parent, runId, "completed.json"); let value: any
        try { if (!optional(file)) continue; value = json(stable(file, DATA, 0o600).raw) } catch { continue }
        if (value.threadId !== threadId) continue
        const receipt = readCompletedManagedRun(this.w, runId); need(receipt)
        const eligible = applicable(receipt)
        runs.push({ runId, turnId: receipt.turnId, specId: receipt.specId, resultSHA256: receipt.result.sha256, dependent: receipt.spec.dependent, explanatory: receipt.spec.explanatory,
          fixedEffects: receipt.spec.fixedEffects, clusterBy: receipt.spec.clusterBy, nobs: receipt.observations.fit.statistical_nobs, eligible, reason: eligible ? null : "当前固定核验需要 v2 受管 OLS/至多两组固定效应且无权重。" })
      }
      return { runs: runs.slice(offset, offset + 20), nextOffset: offset + 20 < runs.length ? offset + 20 : null }
    } catch (error) { if (error instanceof VerificationError) throw error; throw new VerificationError("verification_changed") }
  }

  private ids() {
    const root = path.join(this.w.codexHome, "harness-verifications"); if (!optional(root)) return []
    directories(root); const names = readdirSync(root).filter(uuid); need(names.length <= 4096); return names
  }
  private saved(threadId: string, runId: string, id: string): { record: VerificationRecord; request: FixedRequest } {
    const root = path.join(this.w.codexHome, "harness-verifications", id), file = path.join(root, "record.json")
    need(optional(file), "verification_missing")
    const requestRaw = stable(path.join(root, "request.json"), META, 0o600).raw, stored = fields(json(requestRaw), "schema version verificationId workspaceId threadId runId specId checks source verifier") as FixedRequest
    need(stored.schema === "killstata_verification_request" && stored.version === 1 && [stored.workspaceId, stored.threadId, stored.runId, stored.verificationId].every(uuid), "verification_output_invalid")
    need(stored.workspaceId === path.basename(this.w.root) && stored.threadId === threadId && stored.runId === runId && stored.verificationId === id, "verification_missing")
    const original = stable(file, META, 0o600), record = fields(json(original.raw), "createdAt reportSHA256 bytes checks report")
    const descriptor = fields(json(stable(path.join(root, "descriptor.json"), META, 0o600).raw), "schema version createdAt requestSHA256 scope sample") as Descriptor
    need(descriptor.schema === "killstata_verification_record" && descriptor.version === 1 && descriptor.requestSHA256 === hash(requestRaw)
      && count(record.createdAt) && record.createdAt === descriptor.createdAt && digest(record.reportSHA256) && count(record.bytes, META) && same(record.checks, request({ expectedResultSHA256: stored.source.result.sha256, checks: stored.checks }).checks))
    const code = stored.verifier.files.find(item => item.path === PACKAGE + "verification.py")
    need(code && descriptor.scope.verificationId === id && descriptor.scope.workspaceId === stored.workspaceId && descriptor.scope.threadId === threadId && descriptor.scope.runId === runId && descriptor.scope.resultSHA256 === stored.source.result.sha256
      && descriptor.scope.verifierSHA256 === code.sha256 && descriptor.scope.oracleSHA256 === POLICY_SHA)
    const sample = stable(path.join(root, "sample.json"), DATA, 0o600, false)
    need(sample.sha256 === descriptor.sample.sha256 && sample.bytes === descriptor.sample.bytes)
    const reportRaw = stable(path.join(root, "report.json"), META, 0o600).raw, report = parseVerificationReport(reportRaw, descriptor.scope)
    need(hash(reportRaw) === record.reportSHA256 && reportRaw.length === record.bytes && same(report, record.report) && same(report.sampleProof, descriptor.sample.proof) && stable(file, META, 0o600).raw.equals(original.raw))
    return { record: { createdAt: record.createdAt, reportSHA256: record.reportSHA256, bytes: record.bytes, checks: stored.checks, report }, request: stored }
  }
  read(threadId: string, runId: string, id: string): VerificationRecord {
    try { identifiers(this.w, threadId, runId, id); return this.saved(threadId, runId, id).record }
    catch (error) { if (error instanceof VerificationError) throw error; throw new VerificationError("verification_output_invalid") }
  }
  list(threadId: string, runId: string): VerificationSummary[] {
    try {
      identifiers(this.w, threadId, runId)
      return this.ids().flatMap(id => {
        try { return [summary(this.saved(threadId, runId, id).record)] }
        catch (error) { if (error instanceof VerificationError && error.code === "verification_missing") return []; throw error }
      }).sort((a, b) => b.createdAt - a.createdAt || a.verificationId.localeCompare(b.verificationId)).slice(0, 20)
    } catch (error) { if (error instanceof VerificationError) throw error; throw new VerificationError("verification_output_invalid") }
  }

  async create(threadId: string, runId: string, raw: unknown, options: Options = {}): Promise<VerificationRecord> {
    const desired = request(raw); identifiers(this.w, threadId, runId)
    need(!this.running.has(runId), "verification_running"); this.running.add(runId)
    const controller = new AbortController(), deadline = Date.now() + DEADLINE; let timedOut = false
    const abort = () => controller.abort(), timer = setTimeout(() => { timedOut = true; controller.abort() }, DEADLINE)
    options.signal?.addEventListener("abort", abort, { once: true }); if (options.signal?.aborted) controller.abort()
    const active = () => {
      if (Date.now() >= deadline) { timedOut = true; controller.abort() }
      need(!timedOut, "verification_timeout"); need(!controller.signal.aborted, "verification_cancelled")
      let current = false; try { current = options.isCurrent ? options.isCurrent() === true : true } catch {}
      need(current); return true
    }
    const id = randomUUID()
    let inputRoot: string | undefined, jobRoot: string | undefined, privateRoot: string | undefined, persisted = false
    try {
      active(); let receipt: ManagedRunReceipt | null
      try { receipt = readCompletedManagedRun(this.w, runId) } catch { throw new VerificationError("verification_changed") }
      need(receipt && receipt.threadId === threadId, "verification_missing"); need(receipt.result.sha256 === desired.expectedResultSHA256); need(applicable(receipt), "verification_not_applicable")
      const originalSource: FixedRequest["source"] = { codeSHA256: receipt.code.digest, executionSHA256: receipt.executionSHA256, result: { sha256: receipt.result.sha256, bytes: receipt.result.bytes }, observed: receipt.observed, preview: { sha256: receipt.preview.observed.sha256, bytes: receipt.preview.observed.bytes } }
      const engine = paths.engine, inventory = inventoryManagedCode(engine)
      need(["verification_cli.py", "verification.py", "verification_sample.py"].every(name => inventory.files.some(file => file.path === PACKAGE + name)), "verification_not_applicable")
      for (const item of this.list(threadId, runId)) {
        const prior = this.saved(threadId, runId, item.verificationId)
        if (prior.record.report.executionOutcome === "completed" && prior.request.verifier.digest === inventory.digest && prior.request.specId === receipt.specId && same(prior.request.source, originalSource) && same(prior.record.checks, desired.checks)) { active(); return prior.record }
      }
      const inputParent = path.join(this.w.inputs, ".ks-verifications"), privateParent = path.join(this.w.codexHome, "harness-verifications")
      ensure(inputParent); ensure(privateParent)
      inputRoot = path.join(inputParent, id); jobRoot = path.join(this.w.repro, "verification-" + id); privateRoot = path.join(privateParent, id)
      const roots = [inputRoot, jobRoot, privateRoot].map(root => ({ root, identity: exclusive(root) }))
      const cloneRoot = nested(jobRoot, "workspace/" + receipt.workspaceId), oldSnapshot = nested(cloneRoot, "inputs/.ks-managed/" + runId), input = nested(oldSnapshot, "inputs"), code = nested(oldSnapshot, "code"), verifier = nested(inputRoot, "verifier"), source = nested(inputRoot, "source")
      nested(cloneRoot, "repro")
      const anchors: { file: string; maximum: number; mode?: number; value: ReturnType<typeof stable> }[] = []
      const remember = (file: string, maximum: number, expected?: Asset, mode?: number, retain = false) => {
        const value = stable(file, maximum, mode, retain); if (expected) need(value.sha256 === expected.sha256 && value.bytes === expected.bytes)
        anchors.push({ file, maximum, mode, value: { ...value, raw: Buffer.alloc(0) } }); return value
      }
      const save = (file: string, document: Buffer, mode: number) => { directories(path.dirname(file)); writeFileSync(file, document, { flag: "wx", mode }); chmodSync(file, mode); return remember(file, document.length, { sha256: hash(document), bytes: document.length }, mode) }
      const copy = (root: string, rel: string, destination: string, expected: Asset, maximum: number) => {
        remember(path.join(root, rel), maximum, expected)
        directories(path.dirname(destination)); const copied = copyOutputSnapshot({ ...this.w, outputs: root }, rel, destination)
        need(copied.sha256 === expected.sha256 && copied.size === expected.bytes); chmodSync(destination, 0o444); remember(destination, maximum, expected, 0o444)
      }
      const original = path.join(this.w.inputs, ".ks-managed", runId), privateRun = path.join(this.w.codexHome, "harness-runs", runId), inputNames: string[] = []
      remember(path.join(privateRun, "completed.json"), DATA, undefined, 0o600)
      for (const asset of receipt.prepared.inputs) {
        inputNames.push(asset.inputName); copy(path.join(original, "inputs"), asset.inputName, path.join(input, asset.inputName), asset, asset.bytes)
        if (asset.confirmation) { const rel = ".ks-meta/" + asset.inputName + ".read.json"; nested(input, ".ks-meta"); inputNames.push(rel); copy(path.join(original, "inputs"), rel, path.join(input, rel), asset.confirmation, META) }
      }
      for (const asset of receipt.code.files) { const parent = path.posix.dirname(asset.path); if (parent !== ".") nested(code, parent); copy(path.join(original, "code"), asset.path, path.join(code, asset.path), asset, asset.bytes) }
      const execution = remember(path.join(original, "execution.json"), META, { sha256: receipt.executionSHA256, bytes: lstatSync(path.join(original, "execution.json")).size }, 0o444, true)
      save(path.join(oldSnapshot, "execution.json"), execution.raw, 0o444)
      need(receipt.version === 2); copy(original, "expected-preview.json", path.join(oldSnapshot, "expected-preview.json"), receipt.preview.expected, DATA)
      save(path.join(oldSnapshot, "manifest.json"), Buffer.from(JSON.stringify({ ...receipt.prepared, workspaceRoot: cloneRoot }) + "\n"), 0o444)
      for (const asset of inventory.files) { const parent = path.posix.dirname(asset.path); if (parent !== ".") nested(verifier, parent); copy(engine, asset.path, path.join(verifier, asset.path), asset, asset.bytes) }
      copy(privateRun, "observed.json", path.join(source, "observed.json"), receipt.observed, DATA)
      copy(privateRun, "data.preview.observed.json", path.join(source, "preview.json"), receipt.preview.observed, DATA)
      copy(privateRun, "result.json", path.join(source, "result.json"), receipt.result, DATA)
      const fixed: FixedRequest = { schema: "killstata_verification_request", version: 1, verificationId: id, workspaceId: receipt.workspaceId, threadId, runId, specId: receipt.specId, checks: desired.checks,
        source: originalSource, verifier: inventory }
      const requestRaw = Buffer.from(JSON.stringify(fixed) + "\n"), requestFile = path.join(inputRoot, "request.json")
      need(requestRaw.length <= META); save(requestFile, requestRaw, 0o444); save(path.join(privateRoot, "request.json"), requestRaw, 0o600)
      const check = () => {
        try {
          active(); for (const root of roots) need(directories(root.root) === root.identity)
          need(same(readCompletedManagedRun(this.w, runId), receipt) && paths.engine === engine && same(inventoryManagedCode(engine), inventory))
          for (const anchor of anchors) { const current = stable(anchor.file, anchor.maximum, anchor.mode, false); need(current.sha256 === anchor.value.sha256 && current.bytes === anchor.value.bytes && current.stamp === anchor.value.stamp && current.ancestors === anchor.value.ancestors) }
          tree(input, inputNames, 0o444); tree(code, receipt.code.files.map(file => file.path), 0o444); tree(verifier, inventory.files.map(file => file.path), 0o444)
          need(same(inventoryManagedCode(code), { digest: receipt.code.digest, files: receipt.code.files }) && same(inventoryManagedCode(verifier), inventory))
        } catch (error) { if (error instanceof VerificationError) throw error; throw new VerificationError("verification_changed") }
      }
      const run = async (stage: "prepare" | "verify", sampleSHA?: string) => {
        check(); const command = [paths.python, "-P", path.join(verifier, PACKAGE, "verification_cli.py"), stage, "--request", requestFile]
        if (sampleSHA) command.push("--sample-sha256", sampleSHA)
        const result = await this.exec(command, jobRoot!, { PYTHONPATH: path.join(stage === "prepare" ? code : verifier, "src"), PYTHONDONTWRITEBYTECODE: "1", PYTHONHASHSEED: "0" }, Math.max(1, deadline - Date.now()) + 10_000, controller.signal, active)
        check(); need(!result.timedOut, "verification_timeout")
        need(typeof result.stdout === "string" && result.stdout.length <= 4096 && typeof result.stderr === "string" && Buffer.byteLength(result.stderr) <= 200_000, "verification_output_invalid")
        if (result.stderr) save(path.join(privateRoot!, stage + ".stderr.txt"), Buffer.from(result.stderr), 0o600)
        const lines = result.stdout.split("\n"); need(lines.length === 3 && lines[0] === "KILLSTATA_VERIFICATION_READY" && lines[2] === "", "verification_output_invalid")
        const manifest = json(Buffer.from(lines[1]!))
        if (result.exitCode !== 0) {
          const error = fields(fields(manifest, "error").error, "code")
          throw new VerificationError(error.code === "VERIFICATION_SOURCE_CHANGED" ? "verification_changed" : error.code === "VERIFICATION_NOT_APPLICABLE" ? "verification_not_applicable" : error.code === "VERIFICATION_FAILED" ? "verification_failed" : "verification_output_invalid")
        }
        fields(manifest, "schema version path sha256 bytes")
        const name = stage === "prepare" ? "sample.json" : "report.json", maximum = stage === "prepare" ? DATA : META
        need(manifest.schema === "killstata_verification_file" && manifest.version === 1 && manifest.path === name && digest(manifest.sha256) && count(manifest.bytes, maximum), "verification_output_invalid")
        let output: ReturnType<typeof stable>
        try { output = stable(path.join(jobRoot!, name), maximum) } catch { throw new VerificationError("verification_output_invalid") }
        need(output.sha256 === manifest.sha256 && output.bytes === manifest.bytes, "verification_output_invalid")
        remember(path.join(jobRoot!, name), maximum, output); return output
      }
      const sample = await run("prepare"); check()
      let binding: ReturnType<typeof sampleBinding>
      try { binding = sampleBinding(sample.raw, receipt, json(stable(path.join(source, "preview.json"), DATA).raw)) } catch { throw new VerificationError("verification_output_invalid") }
      save(path.join(privateRoot, "sample.json"), sample.raw, 0o600)
      const scope: VerificationReportScope = { verificationId: id, workspaceId: receipt.workspaceId, threadId, runId, resultSHA256: receipt.result.sha256, specSHA256: binding.specSHA256,
        verifierSHA256: inventory.files.find(file => file.path === PACKAGE + "verification.py")!.sha256, oracleSHA256: POLICY_SHA }
      const reportBytes = await run("verify", sample.sha256); check()
      let report: VerificationRecord["report"]
      try { report = parseVerificationReport(reportBytes.raw, scope); need(same(report.sampleProof, binding.proof), "verification_output_invalid") } catch { throw new VerificationError("verification_output_invalid") }
      const createdAt = Date.now(), descriptor: Descriptor = { schema: "killstata_verification_record", version: 1, createdAt, requestSHA256: hash(requestRaw), scope, sample: { sha256: sample.sha256, bytes: sample.bytes, proof: binding.proof } }
      save(path.join(privateRoot, "report.json"), reportBytes.raw, 0o600); save(path.join(privateRoot, "descriptor.json"), Buffer.from(JSON.stringify(descriptor) + "\n"), 0o600)
      const record: VerificationRecord = { createdAt, reportSHA256: reportBytes.sha256, bytes: reportBytes.bytes, checks: desired.checks, report }
      check(); save(path.join(privateRoot, "record.json"), Buffer.from(JSON.stringify(record) + "\n"), 0o600)
      persisted = true
      return record
    } catch (error: any) {
      if (!persisted && privateRoot) {
        try { safeRmSync(privateRoot, { recursive: true, force: true }) } catch {}
      }
      if (timedOut || Date.now() >= deadline) throw new VerificationError("verification_timeout")
      if (controller.signal.aborted) throw new VerificationError("verification_cancelled")
      if (error instanceof VerificationError) throw error
      if (error?.code === "verification_changed") throw new VerificationError("verification_changed")
      if (["verification_output_invalid", "verification_output_limit"].includes(error?.code)) throw new VerificationError("verification_output_invalid")
      if (error?.code === "verification_cancelled") throw new VerificationError("verification_cancelled")
      throw new VerificationError("verification_failed")
    } finally {
      clearTimeout(timer); options.signal?.removeEventListener("abort", abort); this.running.delete(runId)
      for (const dir of [inputRoot, jobRoot]) {
        if (dir) try { safeRmSync(dir, { recursive: true, force: true }) } catch {}
      }
    }
  }

  private oracleIds() {
    const root = path.join(this.w.codexHome, "harness-oracle-verifications"); if (!optional(root)) return []
    directories(root); const names = readdirSync(root).filter(uuid); need(names.length <= 4096); return names
  }
  private savedOracle(threadId: string, id: string): OracleVerificationRecord {
    const root = path.join(this.w.codexHome, "harness-oracle-verifications", id), file = path.join(root, "record.json")
    need(optional(file), "verification_missing")
    const requestRaw = stable(path.join(root, "request.json"), META, 0o600).raw
    const stored = fields(json(requestRaw), "schema version verificationId workspaceId threadId runId specId method checks source verifier")
    need(stored.schema === "killstata_oracle_verification_request" && stored.version === 1
      && [stored.workspaceId, stored.threadId, stored.runId, stored.verificationId].every(uuid)
      && typeof stored.method === "string" && (RUNTIME_ORACLE_METHODS as readonly string[]).includes(stored.method), "verification_output_invalid")
    need(stored.workspaceId === path.basename(this.w.root) && stored.threadId === threadId && stored.verificationId === id, "verification_missing")
    const method = stored.method as RuntimeOracleMethod, oracleId = ORACLE_METHOD_TO_ID[method], policy = ORACLE_POLICIES[oracleId]
    const original = stable(file, META, 0o600), record = fields(json(original.raw), "createdAt reportSHA256 bytes checks report method oracleId")
    const descriptor = fields(json(stable(path.join(root, "descriptor.json"), META, 0o600).raw), "schema version createdAt requestSHA256 method oracleId scope")
    need(descriptor.schema === "killstata_oracle_verification_record" && descriptor.version === 1 && descriptor.requestSHA256 === hash(requestRaw)
      && descriptor.method === method && descriptor.oracleId === oracleId && record.method === method && record.oracleId === oracleId
      && count(record.createdAt) && record.createdAt === descriptor.createdAt && digest(record.reportSHA256) && count(record.bytes, META), "verification_output_invalid")
    const code = stored.verifier.files.find((item: any) => item.path === PACKAGE + "verification_oracles.py")
    need(code && descriptor.scope.verificationId === id && descriptor.scope.workspaceId === stored.workspaceId && descriptor.scope.threadId === threadId
      && descriptor.scope.runId === stored.runId
      && descriptor.scope.resultSHA256 === stored.source?.result?.sha256
      && descriptor.scope.specSHA256 === stored.source?.spec?.sha256
      && descriptor.scope.verifierSHA256 === code.sha256 && descriptor.scope.oracleSHA256 === policy.sha256, "verification_output_invalid")
    const reportRaw = stable(path.join(root, "report.json"), META, 0o600).raw
    const report = parseVerificationReport(reportRaw, descriptor.scope, { oracleId })
    need(hash(reportRaw) === record.reportSHA256 && reportRaw.length === record.bytes && same(report, record.report) && stable(file, META, 0o600).raw.equals(original.raw), "verification_output_invalid")
    return { createdAt: record.createdAt, reportSHA256: record.reportSHA256, bytes: record.bytes, checks: stored.checks, report, method, oracleId }
  }
  readOracle(threadId: string, id: string): OracleVerificationRecord {
    try { identifiers(this.w, threadId, undefined, id); return this.savedOracle(threadId, id) }
    catch (error) { if (error instanceof VerificationError) throw error; throw new VerificationError("verification_output_invalid") }
  }
  listOracles(threadId: string): OracleVerificationSummary[] {
    try {
      identifiers(this.w, threadId)
      return this.oracleIds().flatMap(id => {
        try { const rec = this.savedOracle(threadId, id); return [{ ...summary(rec), method: rec.method, oracleId: rec.oracleId }] }
        catch (error) { if (error instanceof VerificationError && error.code === "verification_missing") return []; throw error }
      }).sort((a, b) => b.createdAt - a.createdAt || a.verificationId.localeCompare(b.verificationId)).slice(0, 20)
    } catch (error) { if (error instanceof VerificationError) throw error; throw new VerificationError("verification_output_invalid") }
  }
  async verifyOracle(threadId: string, raw: unknown, options: Options = {}): Promise<OracleVerificationRecord> {
    const req = fields(raw, "method dataPath resultPath expectedResultSHA256 spec checks", "verification_invalid")
    need(typeof req.method === "string" && (RUNTIME_ORACLE_METHODS as readonly string[]).includes(req.method), "verification_invalid")
    const method = req.method as RuntimeOracleMethod, oracleId = ORACLE_METHOD_TO_ID[method], policy = ORACLE_POLICIES[oracleId]
    need(digest(req.expectedResultSHA256) && object(req.spec) && Array.isArray(req.checks) && req.checks.length <= VERIFICATION_CHECKS.length
      && req.checks.every((item: any) => VERIFICATION_CHECKS.includes(item)) && new Set(req.checks).size === req.checks.length, "verification_invalid")
    const checks = VERIFICATION_CHECKS.filter(check => req.checks.includes(check))
    const sourceDir = readWorkspaceSourceDir(this.w)
    const parseRel = (rel: unknown, allowedRoots: readonly string[]) => {
      need(typeof rel === "string" && rel.length > 0 && Buffer.byteLength(rel) <= 4096 && !/[\\\x00-\x1f\x7f:]/.test(rel), "verification_invalid")
      const parts = rel.split("/"); need(parts.length >= 2 && parts.every(p => p && p !== "." && p !== "..") && allowedRoots.includes(parts[0]!), "verification_invalid")
      const baseRoot = parts[0] === "inputs" ? this.w.inputs : parts[0] === "workdir" ? sourceDir! : this.w.outputs, subRel = parts.slice(1).join("/")
      return { baseRoot, subRel, absPath: path.join(baseRoot, subRel), ext: path.posix.extname(subRel).toLowerCase() }
    }
    const dataRef = parseRel(req.dataPath, sourceDir ? ["inputs", "outputs", "workdir"] : ["inputs", "outputs"]), resultRef = parseRel(req.resultPath, ["outputs"])
    need(DATA_EXTS.has(dataRef.ext) && resultRef.ext === ".json", "verification_invalid")
    const nonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0
    const nonEmptyStrArr = (v: unknown, minLen = 1): v is string[] => Array.isArray(v) && v.length >= minLen && v.every(nonEmptyStr)
    if (method === "did_static") {
      need(nonEmptyStr(req.spec.dependentVar) && nonEmptyStr(req.spec.groupVar) && nonEmptyStr(req.spec.postVar), "verification_invalid")
      need(req.spec.covariates === undefined || nonEmptyStrArr(req.spec.covariates, 0), "verification_invalid")
    } else if (method === "did2s") {
      need(["dependentVar", "treatmentVar", "entityVar", "timeVar", "relativeTimeVar", "clusterVar"].every(k => nonEmptyStr(req.spec[k])) && typeof req.spec.referencePeriod === "number" && Number.isFinite(req.spec.referencePeriod), "verification_invalid")
      need(req.spec.covariates === undefined || nonEmptyStrArr(req.spec.covariates, 0), "verification_invalid")
    } else if (method === "iv_2sls" || method === "iv_test") {
      need(nonEmptyStr(req.spec.dependentVar) && nonEmptyStr(req.spec.treatmentVar) && nonEmptyStrArr(req.spec.instrumentVars, 1), "verification_invalid")
      need(req.spec.covariates === undefined || nonEmptyStrArr(req.spec.covariates, 0), "verification_invalid")
      need(req.spec.covariance === undefined || req.spec.covariance === "robust" || req.spec.covariance === "unadjusted", "verification_invalid")
    } else if (method === "rdd_sharp") {
      need(nonEmptyStr(req.spec.dependentVar) && nonEmptyStr(req.spec.runningVar) && typeof req.spec.cutoff === "number" && Number.isFinite(req.spec.cutoff), "verification_invalid")
      need(req.spec.covariates === undefined || nonEmptyStrArr(req.spec.covariates, 0), "verification_invalid")
    } else if (method === "psm_matching") {
      need(nonEmptyStr(req.spec.dependentVar) && nonEmptyStr(req.spec.treatmentVar) && nonEmptyStrArr(req.spec.covariates, 1), "verification_invalid")
      need(req.spec.unitVar === undefined, "verification_invalid")
      need(req.spec.analysisUnitVar === undefined || req.spec.analysisUnitVar === null || nonEmptyStr(req.spec.analysisUnitVar), "verification_invalid")
      need(req.spec.preTreatmentAggregation === undefined || req.spec.preTreatmentAggregation === "not_applicable" || req.spec.preTreatmentAggregation === "baseline" || req.spec.preTreatmentAggregation === "pre_treatment_mean", "verification_invalid")
    } else if (method === "free_ols") {
      need(nonEmptyStr(req.spec.dependent) || nonEmptyStr(req.spec.dependentVar), "verification_invalid")
      need(req.spec.dependent === undefined || nonEmptyStr(req.spec.dependent), "verification_invalid")
      need(req.spec.dependentVar === undefined || nonEmptyStr(req.spec.dependentVar), "verification_invalid")
      need(req.spec.dependent === undefined || req.spec.dependentVar === undefined || req.spec.dependent === req.spec.dependentVar, "verification_invalid")
      need(req.spec.unitVar === undefined, "verification_invalid")
      for (const arrKey of ["explanatory", "covariates", "fixedEffects", "clusterBy"] as const) {
        need(req.spec[arrKey] === undefined || nonEmptyStrArr(req.spec[arrKey], 0), "verification_invalid")
      }
    }

    identifiers(this.w, threadId)
    let specBytes: Buffer
    try { specBytes = Buffer.from(canonical(json(Buffer.from(JSON.stringify(req.spec)))) + "\n") } catch { throw new VerificationError("verification_invalid") }
    need(specBytes.length <= META, "verification_invalid")
    const lockKey = `oracle:${threadId}:${req.expectedResultSHA256}`
    need(!this.running.has(lockKey), "verification_running"); this.running.add(lockKey)
    const controller = new AbortController(), deadline = Date.now() + DEADLINE; let timedOut = false
    const abort = () => controller.abort(), timer = setTimeout(() => { timedOut = true; controller.abort() }, DEADLINE)
    options.signal?.addEventListener("abort", abort, { once: true }); if (options.signal?.aborted) controller.abort()
    const active = () => {
      if (Date.now() >= deadline) { timedOut = true; controller.abort() }
      need(!timedOut, "verification_timeout"); need(!controller.signal.aborted, "verification_cancelled")
      let current = false; try { current = options.isCurrent ? options.isCurrent() === true : true } catch {}
      need(current); return true
    }
    let inputRoot: string | undefined, jobRoot: string | undefined, privateRoot: string | undefined, persisted = false
    try {
      active()
      const dataAsset = (() => { try { return stable(dataRef.absPath, DATA, undefined, false) } catch { throw new VerificationError("verification_changed") } })()
      const resultAsset = (() => { try { return stable(resultRef.absPath, META) } catch { throw new VerificationError("verification_changed") } })()
      need(resultAsset.sha256 === req.expectedResultSHA256, "verification_changed")
      try { json(resultAsset.raw) } catch { throw new VerificationError("verification_changed") }

      const engine = paths.engine, inventory = inventoryManagedCode(engine)
      need(["verification_cli.py", "verification_oracles.py", "verification_sample.py"].every(name => inventory.files.some(file => file.path === PACKAGE + name)), "verification_not_applicable")

      const id = randomUUID(), workspaceId = path.basename(this.w.root), runId = randomUUID(), specId = hash(specBytes).slice(0, 16)
      const inputParent = path.join(this.w.inputs, ".ks-verifications"), privateParent = path.join(this.w.codexHome, "harness-oracle-verifications")
      ensure(inputParent); ensure(privateParent)
      inputRoot = path.join(inputParent, id); jobRoot = path.join(this.w.repro, "verification-" + id); privateRoot = path.join(privateParent, id)
      const roots = [inputRoot, jobRoot, privateRoot].map(root => ({ root, identity: exclusive(root) }))
      const verifier = nested(inputRoot, "verifier"), source = nested(inputRoot, "source")
      const anchors: { file: string; maximum: number; mode?: number; value: ReturnType<typeof stable> }[] = []
      const remember = (file: string, maximum: number, expected?: Asset, mode?: number) => {
        const value = stable(file, maximum, mode, false); if (expected) need(value.sha256 === expected.sha256 && value.bytes === expected.bytes)
        anchors.push({ file, maximum, mode, value: { ...value, raw: Buffer.alloc(0) } }); return value
      }
      const save = (file: string, document: Buffer, mode: number) => { directories(path.dirname(file)); writeFileSync(file, document, { flag: "wx", mode }); chmodSync(file, mode); return remember(file, document.length, { sha256: hash(document), bytes: document.length }, mode) }
      const copy = (root: string, rel: string, destination: string, expected: Asset, maximum: number) => {
        remember(path.join(root, rel), maximum, expected)
        directories(path.dirname(destination)); const copied = copyOutputSnapshot({ ...this.w, outputs: root }, rel, destination)
        need(copied.sha256 === expected.sha256 && copied.size === expected.bytes); chmodSync(destination, 0o444); remember(destination, maximum, expected, 0o444)
      }
      const dataFileName = "data" + dataRef.ext
      copy(dataRef.baseRoot, dataRef.subRel, path.join(source, dataFileName), { sha256: dataAsset.sha256, bytes: dataAsset.bytes }, DATA)
      copy(resultRef.baseRoot, resultRef.subRel, path.join(source, "result.json"), { sha256: resultAsset.sha256, bytes: resultAsset.bytes }, META)
      save(path.join(source, "spec.json"), specBytes, 0o444)
      for (const asset of inventory.files) { const parent = path.posix.dirname(asset.path); if (parent !== ".") nested(verifier, parent); copy(engine, asset.path, path.join(verifier, asset.path), asset, asset.bytes) }

      const oracleReq = {
        schema: "killstata_oracle_verification_request", version: 1, verificationId: id, workspaceId, threadId, runId, specId, method, checks,
        source: { data: { path: dataFileName, sha256: dataAsset.sha256, bytes: dataAsset.bytes }, sample: null, result: { path: "result.json", sha256: resultAsset.sha256, bytes: resultAsset.bytes }, spec: { path: "spec.json", sha256: hash(specBytes), bytes: specBytes.length } },
        verifier: inventory,
      }
      const requestRaw = Buffer.from(JSON.stringify(oracleReq) + "\n"), requestFile = path.join(inputRoot, "request.json")
      need(requestRaw.length <= META); save(requestFile, requestRaw, 0o444); save(path.join(privateRoot, "request.json"), requestRaw, 0o600)

      const check = () => {
        try {
          active(); for (const root of roots) need(directories(root.root) === root.identity)
          need(paths.engine === engine && same(inventoryManagedCode(engine), inventory))
          for (const anchor of anchors) { const current = stable(anchor.file, anchor.maximum, anchor.mode, false); need(current.sha256 === anchor.value.sha256 && current.bytes === anchor.value.bytes && current.stamp === anchor.value.stamp && current.ancestors === anchor.value.ancestors) }
          tree(verifier, inventory.files.map(file => file.path), 0o444); need(same(inventoryManagedCode(verifier), inventory))
        } catch (error) { if (error instanceof VerificationError) throw error; throw new VerificationError("verification_changed") }
      }

      check()
      const command = [paths.python, "-P", path.join(verifier, PACKAGE, "verification_cli.py"), "oracle", "--request", requestFile]
      const res = await this.exec(command, jobRoot, { PYTHONPATH: path.join(verifier, "src"), PYTHONDONTWRITEBYTECODE: "1", PYTHONHASHSEED: "0" }, Math.max(1, deadline - Date.now()) + 10_000, controller.signal, active)
      check(); need(!res.timedOut, "verification_timeout")
      need(typeof res.stdout === "string" && res.stdout.length <= 4096 && typeof res.stderr === "string" && Buffer.byteLength(res.stderr) <= 200_000, "verification_output_invalid")
      if (res.stderr) save(path.join(privateRoot, "oracle.stderr.txt"), Buffer.from(res.stderr), 0o600)
      const lines = res.stdout.split("\n"); need(lines.length === 3 && lines[0] === "KILLSTATA_VERIFICATION_READY" && lines[2] === "", "verification_output_invalid")
      const manifest = json(Buffer.from(lines[1]!))
      if (res.exitCode !== 0) {
        const err = fields(fields(manifest, "error").error, "code")
        throw new VerificationError(err.code === "VERIFICATION_SOURCE_CHANGED" ? "verification_changed" : err.code === "VERIFICATION_NOT_APPLICABLE" ? "verification_not_applicable" : err.code === "VERIFICATION_FAILED" ? "verification_failed" : "verification_output_invalid")
      }
      fields(manifest, "schema version path sha256 bytes")
      need(manifest.schema === "killstata_verification_file" && manifest.version === 1 && manifest.path === "report.json" && digest(manifest.sha256) && count(manifest.bytes, META), "verification_output_invalid")
      let reportBytes: ReturnType<typeof stable>
      try { reportBytes = stable(path.join(jobRoot, "report.json"), META) } catch { throw new VerificationError("verification_output_invalid") }
      need(reportBytes.sha256 === manifest.sha256 && reportBytes.bytes === manifest.bytes, "verification_output_invalid")
      const scope: VerificationReportScope = {
        verificationId: id, workspaceId, threadId, runId, resultSHA256: resultAsset.sha256, specSHA256: hash(specBytes),
        verifierSHA256: inventory.files.find(file => file.path === PACKAGE + "verification_oracles.py")!.sha256, oracleSHA256: policy.sha256,
      }
      let report: VerificationRecord["report"]
      try { report = parseVerificationReport(reportBytes.raw, scope, { oracleId }) } catch { throw new VerificationError("verification_output_invalid") }
      const createdAt = Date.now()
      const descriptor = { schema: "killstata_oracle_verification_record", version: 1, createdAt, requestSHA256: hash(requestRaw), method, oracleId, scope }
      save(path.join(privateRoot, "report.json"), reportBytes.raw, 0o600)
      save(path.join(privateRoot, "descriptor.json"), Buffer.from(JSON.stringify(descriptor) + "\n"), 0o600)
      const record: OracleVerificationRecord = { createdAt, reportSHA256: reportBytes.sha256, bytes: reportBytes.bytes, checks, report, method, oracleId }
      check(); save(path.join(privateRoot, "record.json"), Buffer.from(JSON.stringify(record) + "\n"), 0o600)
      persisted = true
      return record
    } catch (error: any) {
      if (!persisted && privateRoot) {
        try { safeRmSync(privateRoot, { recursive: true, force: true }) } catch {}
      }
      if (timedOut || Date.now() >= deadline) throw new VerificationError("verification_timeout")
      if (controller.signal.aborted) throw new VerificationError("verification_cancelled")
      if (error instanceof VerificationError) throw error
      if (error?.code === "verification_changed") throw new VerificationError("verification_changed")
      if (["verification_output_invalid", "verification_output_limit"].includes(error?.code)) throw new VerificationError("verification_output_invalid")
      if (error?.code === "verification_cancelled") throw new VerificationError("verification_cancelled")
      throw new VerificationError("verification_failed")
    } finally {
      clearTimeout(timer); options.signal?.removeEventListener("abort", abort); this.running.delete(lockKey)
      for (const dir of [inputRoot, jobRoot]) {
        if (dir) try { safeRmSync(dir, { recursive: true, force: true }) } catch {}
      }
    }
  }
}
