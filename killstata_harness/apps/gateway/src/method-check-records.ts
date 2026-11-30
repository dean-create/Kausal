// Gateway-owned check receipts. No package loader or Python execution belongs in this module.
import { createHash, randomUUID } from "node:crypto"
import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import type { MethodCheckRecord, MethodPackageQualification } from "../../../packages/contract/src/method-package"
import { parseArFResultText, type ArFResult } from "../../../packages/contract/src/arci"
import { paths } from "./config"
import { isSecureFileStat, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_FLAGS, safeFchmodSync } from "./lib/file-safety"
import { compareArFResults } from "./arci-comparison"
import { arFOracleImplementationSHA256, arFQualificationCase, arFQualificationReference } from "./method-ar-f-oracle"

type Code = "method_check_invalid" | "method_check_missing" | "method_check_running" | "method_check_changed" | "method_check_cancelled" | "method_check_timeout" | "method_check_unavailable" | "method_check_output_invalid" | "method_check_cleanup_unconfirmed"
export class MethodCheckError extends Error {
  readonly status: number
  constructor(readonly code: Code) {
    super(({ method_check_invalid: "方法自检参数无效。", method_check_missing: "指定的方法包或自检记录不存在。", method_check_running: "该方法版本已有自检正在执行。", method_check_changed: "自检来源、环境或作用域已变化。", method_check_cancelled: "方法自检已取消。", method_check_timeout: "方法自检超过固定时限。", method_check_unavailable: "方法自检当前不可用。", method_check_output_invalid: "方法自检输出或私有记录无效。", method_check_cleanup_unconfirmed: "方法自检进程尚未确认清理，未发布通过。" })[code])
    this.status = ({ method_check_invalid: 400, method_check_missing: 404, method_check_running: 409, method_check_changed: 409, method_check_cancelled: 409, method_check_timeout: 504, method_check_unavailable: 503, method_check_output_invalid: 503, method_check_cleanup_unconfirmed: 503 })[code]
  }
}
export type MethodEnvironmentPin = { path: string; sha256: string; bytes: number }
// 历史收据的 v1 形状固定，当前验证器升级只影响资格投影。
const HISTORICAL_AR_F_CASES = ["bounded", "two_rays", "all_real"] as const
export type MethodCheckEvidence = { environmentPins: MethodEnvironmentPin[]; stdout: string; stderr: string; independent?: {
  seed: string
  results: { id: typeof HISTORICAL_AR_F_CASES[number]; frameSHA256: string; reference: ArFResult; output: string }[]
} }
const META = 2 * 1024 * 1024, BINARY = 256 * 1024 * 1024, MAX_RECORDS = 200
const object = (v: any): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
const uuid = (v: any): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const digest = (v: any): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const count = (v: any): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const hash = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : object(v) ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
const document = (v: unknown) => Buffer.from(JSON.stringify(v) + "\n")
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b)
function need(v: unknown, code: Code = "method_check_invalid"): asserts v { if (!v) throw new MethodCheckError(code) }
function guard<T>(run: () => T, code: Code = "method_check_unavailable"): T { try { return run() } catch (error) { if (error instanceof MethodCheckError) throw error; throw new MethodCheckError(code) } }
function fields(v: any, names: string) { const keys = names.split(" "); need(object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k))); return v }
function text(v: any, max = 256, empty = false): string { need(typeof v === "string" && (empty || v.length > 0) && Buffer.byteLength(v) <= max && Buffer.from(v).toString("utf8") === v); return v }
const normalizedName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-")
function json(raw: Buffer): any {
  const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw), value = JSON.parse(source), stack: (Set<string> | null)[] = []
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '"') { const start = i; for (i++; i < source.length && source[i] !== '"'; i++) if (source[i] === "\\") i++; let next = i + 1; while (/\s/.test(source[next] ?? "")) next++; if (source[next] === ":") { const keys = stack.at(-1), key = JSON.parse(source.slice(start, i + 1)); need(keys && !keys.has(key)); keys.add(key) } }
    else if (source[i] === "{" || source[i] === "[") { stack.push(source[i] === "{" ? new Set() : null); need(stack.length <= 64) } else if (source[i] === "}" || source[i] === "]") stack.pop()
  }
  const finite = (v: any): void => { if (typeof v === "number") need(Number.isFinite(v)); else if (typeof v === "string") need(Buffer.from(v).toString("utf8") === v); else if (Array.isArray(v)) v.forEach(finite); else if (object(v)) Object.entries(v).forEach(([k, item]) => { finite(k); finite(item) }) }; finite(value); return value
}
function dependencies(raw: any): NonNullable<MethodCheckRecord["environment"]>["dependencies"] {
  need(Array.isArray(raw) && raw.length <= 100); const seen = new Set<string>()
  return raw.map(v => { fields(v, "name declared actual"); const name = text(v.name, 128), declared = text(v.declared, 128), actual = v.actual === null ? null : text(v.actual, 128); need(/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !seen.has(normalizedName(name)) && /^[A-Za-z0-9][A-Za-z0-9.!+_-]*$/.test(declared) && (actual === null || !/[\x00-\x20\x7f]/.test(actual))); seen.add(normalizedName(name)); return { name, declared, actual } }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
}
function pins(raw: any): MethodEnvironmentPin[] {
  need(Array.isArray(raw) && raw.length <= 201); const seen = new Set<string>()
  return raw.map(v => { fields(v, "path sha256 bytes"); const file = text(v.path, 4096); need(path.isAbsolute(file) && path.resolve(file) === file && !/[\x00-\x1f\x7f]/.test(file) && !seen.has(file) && digest(v.sha256) && count(v.bytes) && v.bytes <= BINARY); seen.add(file); return { path: file, sha256: v.sha256, bytes: v.bytes } }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}
export function methodEnvironmentFingerprint(value: Pick<NonNullable<MethodCheckRecord["environment"]>, "pythonVersion" | "dependencies">, environmentPins: MethodEnvironmentPin[]): string {
  return guard(() => hash("KillStata.method-check-environment.v1\0" + canonical({ pythonVersion: text(value.pythonVersion, 256), dependencies: dependencies(value.dependencies), environmentPins: pins(environmentPins) })))
}
function record(raw: any): MethodCheckRecord {
  const independent = raw?.kind === "independent"
  fields(raw, "schema version checkId workspaceId packageId contentHash kind outcome reasonCode exitCode startedAt completedAt checkerSHA256 environment" + (independent ? " suite" : ""))
  need(raw.schema === "killstata_method_check" && raw.version === 1 && [raw.checkId, raw.workspaceId, raw.packageId].every(uuid) && digest(raw.contentHash) && (independent || raw.kind === "self_check") && digest(raw.checkerSHA256) && count(raw.startedAt) && count(raw.completedAt) && raw.completedAt >= raw.startedAt)
  need(["passed", "failed", "cancelled", "timed_out", "unavailable"].includes(raw.outcome) && (raw.exitCode === null || count(raw.exitCode) && raw.exitCode <= 255))
  const reasons = { passed: [independent ? "comparison_matched" : "script_completed"], failed: [independent ? "comparison_mismatched" : "script_failed"], cancelled: ["cancelled"], timed_out: ["timed_out"], unavailable: ["dependencies_unavailable", "source_changed", "execution_unavailable", "cleanup_unconfirmed"] }
  need((reasons[raw.outcome as keyof typeof reasons] as string[]).includes(raw.reasonCode))
  let environment: MethodCheckRecord["environment"] = null
  if (raw.environment !== null) { fields(raw.environment, "fingerprint pythonVersion dependencies"); need(digest(raw.environment.fingerprint)); const pythonVersion = text(raw.environment.pythonVersion, 256); need(!/[\x00-\x1f\x7f]/.test(pythonVersion)); environment = { fingerprint: raw.environment.fingerprint, pythonVersion, dependencies: dependencies(raw.environment.dependencies) } }
  if (raw.outcome === "passed") need(raw.exitCode === 0 && environment !== null && environment.dependencies.every(d => d.actual === d.declared))
  if (raw.outcome === "failed") need(independent ? raw.exitCode === 0 && environment !== null && environment.dependencies.every(d => d.actual === d.declared) : raw.exitCode !== null && raw.exitCode > 0)
  const base = { schema: "killstata_method_check" as const, version: 1 as const, checkId: raw.checkId, workspaceId: raw.workspaceId, packageId: raw.packageId, contentHash: raw.contentHash, kind: raw.kind, outcome: raw.outcome, reasonCode: raw.reasonCode, exitCode: raw.exitCode, startedAt: raw.startedAt, completedAt: raw.completedAt, checkerSHA256: raw.checkerSHA256, environment }
  if (!independent) return { ...base, kind: "self_check" }
  const suite = fields(raw.suite, "id version cases"); need(suite.id === "ar-f-synthetic" && suite.version === "1" && Array.isArray(suite.cases) && suite.cases.length <= HISTORICAL_AR_F_CASES.length)
  const cases = suite.cases.map((entry: any, i: number) => {
    fields(entry, "id status"); need(entry.id === HISTORICAL_AR_F_CASES[i] && ["matched", "mismatched"].includes(entry.status)); return { id: entry.id, status: entry.status }
  })
  if (raw.outcome === "passed" || raw.outcome === "failed") need(cases.length === HISTORICAL_AR_F_CASES.length && (raw.outcome === "passed") === cases.every((entry: any) => entry.status === "matched"))
  return { ...base, kind: "independent", suite: { id: "ar-f-synthetic", version: "1", cases } }
}
function evidence(raw: any, value: MethodCheckRecord): MethodCheckEvidence {
  fields(raw, "environmentPins stdout stderr" + (value.kind === "independent" ? " independent" : "")); const environmentPins = pins(raw.environmentPins), stdout = text(raw.stdout, 200000, true), stderr = text(raw.stderr, 200000, true)
  need(value.environment ? environmentPins.length > 0 && value.environment.fingerprint === methodEnvironmentFingerprint(value.environment, environmentPins) : environmentPins.length === 0)
  if (value.kind === "self_check") return { environmentPins, stdout, stderr }
  const proof = fields(raw.independent, "seed results")
  need(digest(proof.seed) && Array.isArray(proof.results) && proof.results.length === value.suite.cases.length)
  const results = proof.results.map((entry: any, i: number) => {
    fields(entry, "id frameSHA256 reference output"); need(entry.id === value.suite.cases[i]!.id && digest(entry.frameSHA256))
    need(object(entry.reference) && document(entry.reference).length <= 8192)
    return { id: entry.id, frameSHA256: entry.frameSHA256, reference: entry.reference as ArFResult, output: text(entry.output, 8192) }
  })
  return { environmentPins, stdout, stderr, independent: { seed: proof.seed, results } }
}
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mode, s.mtimeMs, s.ctimeMs, s.nlink].join(":")
function optional(file: string) { try { return lstatSync(file) } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e } }
function directories(directory: string, create = false): string {
  need(path.isAbsolute(directory) && path.resolve(directory) === directory); let current = path.parse(directory).root; const identities: string[] = []
  for (const name of ["", ...directory.slice(current.length).split(path.sep).filter(Boolean)]) {
    if (name) { const aliases = readdirSync(current).filter(item => item.normalize("NFKC").toLowerCase() === name.normalize("NFKC").toLowerCase()); need(aliases.length === 0 && create || aliases.length === 1 && aliases[0] === name); current = path.join(current, name) }
    let s = optional(current); if (!s && create) { try { mkdirSync(current, { mode: 0o700 }) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e }; s = lstatSync(current) }
    need(s !== null && s.isDirectory() && !s.isSymbolicLink()); identities.push(current + "\0" + s.dev + ":" + s.ino)
  }
  return JSON.stringify(identities)
}
function stable(file: string, maximum: number, mode: number | null = null) {
  const parents = directories(path.dirname(file)), before = lstatSync(file); need(isSecureFileStat(before, mode) && before.size <= maximum)
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try { need(stamp(before) === stamp(fstatSync(fd)), "method_check_changed"); const raw = Buffer.alloc(before.size + 1); let length = 0, n; while (length < raw.length && (n = readSync(fd, raw, length, raw.length - length, length)) > 0) length += n; need(length === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && parents === directories(path.dirname(file)), "method_check_changed"); const bytes = raw.subarray(0, length); return { raw: bytes, sha256: hash(bytes), bytes: length, stamp: stamp(before), parents } } finally { closeSync(fd) }
}
const checker = () => path.join(paths.harnessRoot, "config/method-self-check.py")
export function readIndependentMethodControls() {
  const driverPaths = { "method-run.py": path.join(paths.harnessRoot, "config/method-run.py"), "environment-helper.py": checker(),
    "validation/ar_f_result.py": path.join(paths.engine, "src/killstata_econometrics_engine/ar_f_result.py"),
    "validation/errors.py": path.join(paths.engine, "src/killstata_econometrics_engine/errors.py") }
  const files = Object.entries(driverPaths).map(([name, file]) => ({ name, ...stable(file, 512 * 1024) }))
  const codexLock = stable(path.join(paths.harnessRoot, "codex.lock"), 16384).sha256
  return { files, sha256: hash(canonical([arFOracleImplementationSHA256(), codexLock, files.map(item => [item.name, item.sha256])])) }
}
function trustedIndependent(value: Extract<MethodCheckRecord, { kind: "independent" }>, proof: MethodCheckEvidence) {
  const source = proof.independent!
  for (const [i, result] of source.results.entries()) {
    need(arFQualificationCase(source.seed, result.id).sha256 === result.frameSHA256 && same(arFQualificationReference(source.seed, result.id), result.reference))
    need(compareArFResults(parseArFResultText(result.output), result.reference).status === value.suite.cases[i]!.status)
  }
}
const inside = (file: string, root: string) => file.startsWith(root + path.sep)
const runtimeRoot = (file: string) => ["bin", "Scripts"].includes(path.basename(path.dirname(file))) ? path.dirname(path.dirname(file)) : path.dirname(file)
function approvedPins(proof: MethodCheckEvidence) {
  const binary = realpathSync(paths.python), roots = [runtimeRoot(path.resolve(paths.python)), runtimeRoot(binary)]
  need(proof.environmentPins.some(p => p.path === binary))
  for (const pin of proof.environmentPins) need(pin.path === binary || roots.some(root => inside(pin.path, root)) && ["METADATA", "RECORD"].includes(path.basename(pin.path)) && path.basename(path.dirname(pin.path)).endsWith(".dist-info"))
  return binary
}
function trustedPins(value: MethodCheckRecord, proof: MethodCheckEvidence) {
  const binary = approvedPins(proof)
  const observed = new Map<string, string>(), metadataDirectories = new Set<string>()
  for (const pin of proof.environmentPins) {
    need(realpathSync(pin.path) === pin.path); const actual = stable(pin.path, pin.path === binary ? BINARY : META); need(actual.sha256 === pin.sha256 && actual.bytes === pin.bytes, "method_check_changed")
    if (path.basename(pin.path) === "METADATA") { const source = new TextDecoder("utf-8", { fatal: true }).decode(actual.raw).split(/\r?\n\r?\n/)[0]!, name = [...source.matchAll(/^Name: (.+)$/gm)], version = [...source.matchAll(/^Version: (.+)$/gm)]; need(name.length === 1 && version.length === 1 && !observed.has(normalizedName(name[0]![1]!))); observed.set(normalizedName(name[0]![1]!.trim()), version[0]![1]!.trim()); metadataDirectories.add(path.dirname(pin.path)) }
  }
  need(observed.size === value.environment!.dependencies.length && value.environment!.dependencies.every(d => observed.get(normalizedName(d.name)) === d.actual))
  for (const pin of proof.environmentPins) if (path.basename(pin.path) === "RECORD") need(metadataDirectories.has(path.dirname(pin.path)))
}
function write(file: string, raw: Buffer) {
  need(raw.length <= META); const parents = directories(path.dirname(file)), fd = openSync(file, SAFE_WRITE_EXCL_FLAGS, 0o600)
  try { writeFileSync(fd, raw); safeFchmodSync(fd, 0o600); fsyncSync(fd); need(stamp(fstatSync(fd)) === stamp(lstatSync(file)) && directories(path.dirname(file)) === parents, "method_check_changed") } finally { closeSync(fd) }
  const saved = stable(file, META, 0o600); need(saved.sha256 === hash(raw), "method_check_changed"); return saved
}
const rootFor = (id: string) => path.join(paths.data, "method-packages", id, "checks")
export function saveMethodCheckRecord(raw: MethodCheckRecord, privateEvidence: MethodCheckEvidence, assertCurrent: () => void = () => {}): MethodCheckRecord {
  return guard(() => {
    const value = record(raw), proof = evidence(privateEvidence, value), directory = path.join(rootFor(value.packageId), value.checkId), file = path.join(directory, "record.json")
    const check = () => {
      assertCurrent()
      if (value.outcome === "passed" || value.kind === "independent" && value.outcome === "failed") {
        const actualChecker = value.kind === "independent" ? readIndependentMethodControls().sha256 : stable(checker(), META).sha256
        need(actualChecker === value.checkerSHA256, "method_check_changed"); trustedPins(value, proof)
        if (value.kind === "independent") trustedIndependent(value, proof)
      }
    }
    check(); need(!optional(file), "method_check_changed"); directories(directory, true)
    const evidenceFile = path.join(directory, "evidence.json"), evidenceBytes = document(proof)
    if (optional(evidenceFile)) need(stable(evidenceFile, META, 0o600).raw.equals(evidenceBytes), "method_check_changed"); else write(evidenceFile, evidenceBytes)
    const temporary = path.join(directory, `.method-check-${randomUUID()}.tmp`), saved = write(temporary, document(value)); let registered = false
    try {
      check(); try { linkSync(temporary, file); registered = true } catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new MethodCheckError("method_check_changed"); throw e }
      unlinkSync(temporary); check(); need(stable(file, META, 0o600).sha256 === saved.sha256 && stable(evidenceFile, META, 0o600).raw.equals(evidenceBytes), "method_check_changed"); return value
    } catch (error) { if (registered) { const actual = optional(file); if (actual && [actual.dev, actual.ino].join(":") === saved.stamp.split(":").slice(0, 2).join(":")) unlinkSync(file) }; throw error } finally { if (optional(temporary)) unlinkSync(temporary) }
  })
}
function allRecords(packageId: string) {
  need(uuid(packageId)); const parent = rootFor(packageId); if (!optional(parent)) return []; directories(parent); const names = readdirSync(parent); need(names.length <= 4096, "method_check_unavailable")
  const result: { record: MethodCheckRecord; evidence: MethodCheckEvidence }[] = []
  for (const id of names.sort()) {
    need(uuid(id), "method_check_output_invalid"); const directory = path.join(parent, id); directories(directory); const file = path.join(directory, "record.json"); if (!optional(file)) continue
    try { const original = stable(file, META, 0o600), value = record(json(original.raw)); need(value.packageId === packageId && value.checkId === id && original.raw.equals(document(value))); const rawProof = stable(path.join(directory, "evidence.json"), META, 0o600).raw, proof = evidence(json(rawProof), value); need(rawProof.equals(document(proof)) && stable(file, META, 0o600).raw.equals(original.raw)); result.push({ record: value, evidence: proof }); need(result.length <= MAX_RECORDS) } catch { throw new MethodCheckError("method_check_output_invalid") }
  }
  return result.sort((a, b) => b.record.completedAt - a.record.completedAt || b.record.checkId.localeCompare(a.record.checkId))
}
export function readMethodCheckRecords(workspaceId: string, packageId: string, contentHash: string): MethodCheckRecord[] {
  return guard(() => { need(uuid(workspaceId) && uuid(packageId) && digest(contentHash)); return allRecords(packageId).filter(item => item.record.workspaceId === workspaceId && item.record.contentHash === contentHash).map(item => item.record) })
}
function currentStatus(item: ReturnType<typeof allRecords>[number]): "passed" | "failed" | "stale" | "unavailable" {
  try {
    const { record, evidence } = item
    const actualChecker = record.kind === "independent" ? readIndependentMethodControls().sha256 : stable(checker(), META).sha256
    if (actualChecker !== record.checkerSHA256 || !evidence.environmentPins.some(pin => pin.path === realpathSync(paths.python))) return "stale"
    approvedPins(evidence)
    if (evidence.environmentPins.some(pin => { const actual = stable(pin.path, BINARY); return actual.sha256 !== pin.sha256 || actual.bytes !== pin.bytes })) return "stale"
    trustedPins(record, evidence)
    if (record.kind === "independent") trustedIndependent(record, evidence)
    return record.outcome === "failed" ? "failed" : "passed"
  } catch { return "unavailable" }
}
export function methodQualification(packageId: string, contentHash: string): MethodPackageQualification {
  need(uuid(packageId) && digest(contentHash))
  try {
    const records = allRecords(packageId)
    const self = records.filter(item => item.record.kind === "self_check"), current = self.filter(item => item.record.contentHash === contentHash)
    const successful = current.filter(item => item.record.outcome === "passed")
    const statuses = successful.map(currentStatus)
    const selfCheck = !current.length ? self.some(item => item.record.outcome === "passed") ? "stale" : "not_run"
      : !statuses.length ? current[0]!.record.outcome === "failed" ? "failed" : "unavailable"
      : statuses.includes("passed") ? "passed" : statuses.includes("stale") ? "stale" : "unavailable"
    const independentHistory = records.filter(item => item.record.kind === "independent"), latest = independentHistory.find(item => item.record.contentHash === contentHash)
    const independent = !latest ? independentHistory.some(item => item.record.outcome === "passed") ? "stale" : "unverified"
      : latest.record.outcome === "passed" || latest.record.outcome === "failed" ? currentStatus(latest) : "unavailable"
    return { candidate: true, selfCheck, independent }
  } catch { return { candidate: true, selfCheck: "unavailable", independent: "unavailable" } }
}
