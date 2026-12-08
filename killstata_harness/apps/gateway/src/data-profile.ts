// 只缓存当前派生体检任务；研究、线程和权限仍由原 Worker/Codex 负责。
import { createHash, randomUUID } from "node:crypto"
import { closeSync, createReadStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { isSecureFileStat, SAFE_READ_OPEN_FLAGS, safeRmSync } from "./lib/file-safety"
import type { DataProfile, DataProfileBinding, DataProfileFailureCode, DataProfileProjection, DataProfileResponse, DataProfileSection } from "../../../packages/contract/src"
import type { DataProfileSuspicionCode } from "../../../packages/contract/src/data-profile"
import { isDataProfileObservedNumber, isDataProfileValue, isDataProfilePrecision } from "../../../packages/contract/src"
import { paths } from "./config"
import { needsConfirmation, readState, specPath, waitForProfile } from "./inputs-read"
import type { ExecResult } from "./repro"
import type { WorkspacePaths } from "./workspaces"

export const MAX_DATA_PROFILE_BYTES = 2 * 1024 * 1024
const SECTIONS: DataProfileSection[] = ["columns", "keyCandidates", "timeCoverage", "suspicions"]
const SUSPICION_CODES: DataProfileSuspicionCode[] = [
  "mixed_reporting_dates",
  "possible_mixed_scale",
  "numeric_sentinel_codes",
  "extreme_outliers",
  "panel_time_gap",
  "constant_or_near_constant",
  "entity_id_drift",
]
const SHA = /^[a-f0-9]{64}$/, UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex")
const obj = (value: any): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value)
const integer = (value: any, maximum = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= 0 && value <= maximum
const strings = (value: any, count = Number.MAX_SAFE_INTEGER, characters = Number.MAX_SAFE_INTEGER) => Array.isArray(value) && value.length <= count && value.every(v => typeof v === "string" && v.length <= characters)
export class DataProfileRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}
type Selection = { refresh: boolean; jobId?: string; columns?: string[]; sections: DataProfileSection[] }
type Executor = (file: string, output: string) => Promise<ExecResult>
type Job = { id: string; key: string; workspaceId: string; binding: DataProfileBinding; inputStamp: string; status: "pending" | "ready" | "failed"; profile?: DataProfile; code?: DataProfileFailureCode }
const invalid = () => new DataProfileRequestError(400, "invalid_request", "数据体检请求格式无效。")
const stale = () => new DataProfileRequestError(409, "profile_stale", "文件或读取方式已变化，请重新打开数据体检。")
function nameOf(name: string) {
  if (typeof name !== "string" || !name || name !== name.trim() || name.startsWith(".") || name.length > 200 || /[\\/\x00-\x1f\x7f]/.test(name)) throw invalid()
  return name
}
function selection(query: URLSearchParams): Selection {
  for (const key of query.keys()) if (!["refresh", "jobId", "column", "section"].includes(key)) throw invalid()
  const refresh = query.getAll("refresh"), job = query.getAll("jobId"), columns = query.getAll("column"), sections = query.getAll("section")
  if (refresh.length > 1 || refresh.length && refresh[0] !== "1" || job.length > 1 || job.length && !UUID.test(job[0]!) || refresh.length && job.length || columns.length > 20 || new Set(columns).size !== columns.length || columns.some(c => !c || c.includes("\0") || Buffer.byteLength(c) > 256) || sections.length > 4 || new Set(sections).size !== sections.length || sections.some(s => !SECTIONS.includes(s as DataProfileSection))) throw invalid()
  return { refresh: refresh.length > 0, ...(job.length ? { jobId: job[0] } : {}), ...(columns.length ? { columns } : {}), sections: sections.length ? sections as DataProfileSection[] : SECTIONS }
}
function directory(file: string) {
  const stat = lstatSync(file)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new DataProfileRequestError(409, "profile_invalid", "体检目录不可用。")
}
const stamp = (stat: Stats) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":")
function bytes(file: string, maximum: number) {
  const before = lstatSync(file)
  if (!before.isFile() || before.isSymbolicLink() || before.size > maximum) throw Error("invalid profile file")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    if (stamp(before) !== stamp(fstatSync(fd))) throw stale()
    const value = readFileSync(fd)
    if (value.length > maximum || stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(lstatSync(file))) throw stale()
    return value
  } finally { closeSync(fd) }
}
async function fileHash(file: string) {
  let fd: number | undefined
  try {
    const before = lstatSync(file)
    if (!before.isFile() || before.isSymbolicLink()) throw Error("not a regular input")
    fd = openSync(file, SAFE_READ_OPEN_FLAGS)
    if (stamp(before) !== stamp(fstatSync(fd))) throw stale()
    const hasher = createHash("sha256")
    for await (const chunk of createReadStream(file, { fd, autoClose: false })) hasher.update(chunk)
    if (stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(lstatSync(file))) throw stale()
    return hasher.digest("hex")
  } catch (error) {
    if (error instanceof DataProfileRequestError) throw error
    throw new DataProfileRequestError(404, "input_missing", "输入文件不存在或不是普通文件。")
  } finally { if (fd !== undefined) closeSync(fd) }
}
function calculatorFingerprint() {
  const files = [
    "src/killstata_econometrics_engine/data_profile.py",
    "src/killstata_econometrics_engine/tables.py",
    "src/killstata_econometrics_engine/research_identity.py",
    "src/killstata_econometrics_engine/protocol.py",
    "requirements.lock",
    "pyproject.toml",
  ]
  const optionalFiles = [
    "src/killstata_econometrics_engine/duckdb_layer.py",
    "src/killstata_econometrics_engine/reference_anchors.py",
  ]
  const hasher = createHash("sha256").update("KillStata.data-profile-calculator.v1\0").update(realpathSync(paths.python))
  for (const file of files) hasher.update(file).update("\0").update(readFileSync(path.join(paths.engine, file)))
  for (const file of optionalFiles) {
    const full = path.join(paths.engine, file)
    hasher.update(file).update("\0").update(existsSync(full) ? readFileSync(full) : "absent")
  }
  return hasher.digest("hex")
}
function finiteJSON(value: any, depth = 0): boolean {
  if (depth > 40) return false
  if (value === null || typeof value === "string" || typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(v => finiteJSON(v, depth + 1))
  return obj(value) && Object.values(value).every(v => finiteJSON(v, depth + 1))
}
function stringSummary(values: any, summary: any, limit: number) {
  return strings(values, limit, 160) && obj(summary) && ["total", "included", "omitted", "truncated"].every(k => integer(summary[k])) && summary.included === values.length && summary.total === summary.included + summary.omitted && summary.truncated <= summary.included
}
const value = isDataProfileValue

const OPTIONAL_PROFILE_FIELDS = ["format", "encoding", "hasValueLabels", "variableLabels", "valueLabels", "duckdbBacked", "dynamicTraits"]
function validDynamicTraits(d: any): boolean {
  if (!obj(d)) return false
  const topKeys = ["staggeredTreatment", "clusterCandidates", "dependentCandidates", "collinearPairs"]
  if (Object.keys(d).some(k => !topKeys.includes(k))) return false
  if (d.staggeredTreatment !== undefined && d.staggeredTreatment !== null) {
    const s = d.staggeredTreatment
    const sKeys = ["treatmentColumn", "entityColumn", "timeColumn", "cohortCount", "treatedUnits", "neverTreatedUnits", "cohorts"]
    if (!obj(s) || sKeys.some(k => !Object.hasOwn(s, k)) || Object.keys(s).length !== sKeys.length) return false
    if (typeof s.treatmentColumn !== "string" || !s.treatmentColumn || typeof s.entityColumn !== "string" || !s.entityColumn || typeof s.timeColumn !== "string" || !s.timeColumn) return false
    if (!integer(s.cohortCount) || s.cohortCount < 2 || !integer(s.treatedUnits) || !integer(s.neverTreatedUnits)) return false
    if (!Array.isArray(s.cohorts) || s.cohorts.length > 20 || !s.cohorts.every((c: any) => (typeof c === "number" && Number.isFinite(c)) || (typeof c === "string" && c.length <= 64))) return false
  }
  if (d.clusterCandidates !== undefined) {
    if (!Array.isArray(d.clusterCandidates) || d.clusterCandidates.length > 20 || !d.clusterCandidates.every((c: any) => obj(c) && Object.keys(c).length === 2 && typeof c.column === "string" && c.column.length > 0 && integer(c.distinctCount) && c.distinctCount >= 2)) return false
  }
  if (d.dependentCandidates !== undefined) {
    const depKeys = ["column", "isBinary", "nonNegative", "zeroShare", "zeroInflated", "leftCensoredAtZero"]
    if (!Array.isArray(d.dependentCandidates) || d.dependentCandidates.length > 40 || !d.dependentCandidates.every((c: any) => obj(c) && depKeys.every(k => Object.hasOwn(c, k)) && Object.keys(c).length === depKeys.length && typeof c.column === "string" && c.column.length > 0 && typeof c.isBinary === "boolean" && typeof c.nonNegative === "boolean" && typeof c.zeroShare === "number" && Number.isFinite(c.zeroShare) && c.zeroShare >= 0 && c.zeroShare <= 1 && typeof c.zeroInflated === "boolean" && typeof c.leftCensoredAtZero === "boolean")) return false
  }
  if (d.collinearPairs !== undefined) {
    const colKeys = ["colA", "colB", "r"]
    if (!Array.isArray(d.collinearPairs) || d.collinearPairs.length > 20 || !d.collinearPairs.every((c: any) => obj(c) && colKeys.every(k => Object.hasOwn(c, k)) && Object.keys(c).length === colKeys.length && typeof c.colA === "string" && c.colA.length > 0 && typeof c.colB === "string" && c.colB.length > 0 && typeof c.r === "number" && Number.isFinite(c.r) && c.r >= -1 && c.r <= 1)) return false
  }
  return true
}
function validProfile(p: any, binding: DataProfileBinding) {
  const required = ["schema", "version", "inputSHA256", "readSpecHash", "effectiveReadSpec", "calculator", "evidence", "table", "scope", ...SECTIONS, "readDiagnostics"]
  const allowed = [...required, ...OPTIONAL_PROFILE_FIELDS]
  if (!obj(p) || !required.every(k => Object.hasOwn(p, k)) || Object.keys(p).some(k => !allowed.includes(k))) return false
  if (p.format !== undefined && (typeof p.format !== "string" || !p.format)) return false
  if (p.encoding !== undefined && p.encoding !== null && (typeof p.encoding !== "string" || !p.encoding)) return false
  if (p.hasValueLabels !== undefined && typeof p.hasValueLabels !== "boolean") return false
  if (p.variableLabels !== undefined && (!obj(p.variableLabels) || !Object.values(p.variableLabels).every(v => typeof v === "string"))) return false
  if (p.valueLabels !== undefined && (!obj(p.valueLabels) || !Object.values(p.valueLabels).every(v => obj(v) && Object.values(v).every(lbl => typeof lbl === "string")))) return false
  if (p.duckdbBacked !== undefined && typeof p.duckdbBacked !== "boolean") return false
  if (p.dynamicTraits !== undefined && !validDynamicTraits(p.dynamicTraits)) return false
  if (!obj(p) || !finiteJSON(p) || p.schema !== "killstata_data_profile" || p.version !== 2 || p.inputSHA256 !== binding.inputSHA256 || typeof p.readSpecHash !== "string" || !SHA.test(p.readSpecHash) || !obj(p.effectiveReadSpec) || !obj(p.calculator) || !["version", "engineVersion", "pythonVersion"].every(k => typeof p.calculator[k] === "string" && p.calculator[k]) || !obj(p.calculator.libraries) || !Object.values(p.calculator.libraries).every(v => typeof v === "string") || !obj(p.calculator.policy) || !integer(p.calculator.policy.maxRows) || p.calculator.policy.maxRows < 1) return false
  if (!obj(p.evidence) || p.evidence.computation !== "owned_reader_call" || p.evidence.sourceAuthentication !== "unverified" || !obj(p.table) || !["rows", "columns", "droppedEmptyRows"].every(k => integer(p.table[k])) || !obj(p.scope)) return false
  const n = p.scope.observedRows, total = p.table.rows
  if (!integer(n, total) || p.scope.populationRows !== total || n !== Math.min(total, p.calculator.policy.maxRows) || typeof p.scope.positionsSha256 !== "string" || !SHA.test(p.scope.positionsSha256) || p.scope.kind !== (n === total ? "full" : "sample") || p.scope.strategy !== (n === total ? "all" : "evenly_spaced_v1") || !Array.isArray(p.columns) || p.columns.length !== p.table.columns) return false
  const names = new Set<string>()
  for (const [i, c] of p.columns.entries()) {
    if (!obj(c) || c.index !== i || typeof c.name !== "string" || !c.name || names.has(c.name) || typeof c.pandasDtype !== "string" || !["numeric", "text", "date", "bool", "other"].includes(c.logicalType) || c.observed !== n || !["missing", "nonFinite", "uniqueNonMissing", "leadingZeroRetainedCount"].every(k => integer(c[k], n))) return false
    names.add(c.name)
    const present = n - c.missing, d = c.readDiagnostics
    if (c.nonFinite > present || c.uniqueNonMissing > present || c.leadingZeroRetainedCount > present || c.constant !== (present ? c.uniqueNonMissing === 1 : null) || !obj(d) || d.scope !== "full_read" || !["naMarkers", "textNumbers", "trimmedWhitespace", "numericCellsAsText"].every(k => d[k] === null || integer(d[k], total)) || d.labels !== null && !strings(d.labels)) return false
    if (!isDataProfilePrecision(d.precisionPreservedAsText, total) || d.precisionPreservedAsText !== null && c.logicalType !== "text") return false
    if (d.unparsed !== null && (!obj(d.unparsed) || !integer(d.unparsed.count, total) || !stringSummary(d.unparsed.examples, d.unparsed.exampleSummary, 5))) return false
    if (c.numeric !== null && (!obj(c.numeric) || c.logicalType !== "numeric" || !integer(c.numeric.n, present) || c.numeric.n !== present - c.nonFinite || c.numeric.n < 1 || c.numeric.arithmetic !== "float64" || !["min", "max"].every(k => isDataProfileObservedNumber(c.numeric[k])) || !["q25", "median", "q75", "mean", "std"].every(k => c.numeric[k] === null || typeof c.numeric[k] === "number" && Number.isFinite(c.numeric[k])))) return false
    if (!Array.isArray(c.topValues) || c.topValues.length !== Math.min(5, c.uniqueNonMissing) || !c.topValues.every((v: any) => integer(v.count, present) && v.count > 0 && value(v) && v.type !== "missing")) return false
  }
  if (!Array.isArray(p.keyCandidates) || p.keyCandidates.length > 12 || !Array.isArray(p.timeCoverage) || p.timeCoverage.length > 4 || !Array.isArray(p.suspicions) || p.suspicions.length > Math.min(p.table.columns * 6 + 4, 256)) return false
  for (const k of p.keyCandidates) {
    if (!obj(k) || !strings(k.columns, 3) || !k.columns.length || new Set(k.columns).size !== k.columns.length || !k.columns.every((c: string) => names.has(c)) || !["explicit", "name_candidate"].includes(k.origin) || !["nullKeyRows", "duplicateRows", "duplicateExcessRows", "distinctNonNullKeys"].every(f => integer(k[f], n))) return false
    const unique = k.nullKeyRows === 0 && k.duplicateRows === 0
    if (k.observedUnique !== unique || k.fullTableUnique !== (p.scope.kind === "full" ? unique : unique ? null : false) || !Array.isArray(k.examples) || k.examples.length > 5 || !k.examples.every((e: any) => obj(e) && integer(e.sourcePosition) && e.sourcePosition > 0 && Array.isArray(e.values) && e.values.length === k.columns.length && e.values.every(value))) return false
  }
  for (const t of p.timeCoverage) {
    if (!obj(t) || !names.has(t.column) || !["year_integer", "iso_date", "datetime", "unparsed"].includes(t.encoding) || !["parsed", "missing", "unparsed", "uniquePeriods"].every(k => integer(t[k], n)) || t.parsed + t.missing + t.unparsed !== n || t.uniquePeriods > t.parsed || !obj(t.yearCounts) || !obj(t.monthDayCounts) || ![...Object.values(t.yearCounts), ...Object.values(t.monthDayCounts)].every(v => integer(v, n)) || !Array.isArray(t.entityCoverage) || t.entityCoverage.length > 8) return false
    if (![t.min, t.max].every(v => v === null || typeof v === "string" || typeof v === "number" && Number.isFinite(v)) || !t.entityCoverage.every((c: any) => obj(c) && names.has(c.column) && integer(c.entitiesObserved, n) && c.periodsObserved === t.uniquePeriods && integer(c.entitiesInEveryObservedPeriod, c.entitiesObserved) && [c.minEntitiesPerPeriod, c.maxEntitiesPerPeriod].every(v => v === null || integer(v, n)))) return false
  }
  if (!p.suspicions.every((s: any) => obj(s) && names.has(s.column) && SUSPICION_CODES.includes(s.code) && typeof s.evidence === "string" && typeof s.ruleVersion === "string" && obj(s.observed))) return false
  const d = p.readDiagnostics
  return obj(d) && d.scope === "full_read" && d.fullReadRows === total && d.confirmedByUser === (binding.confirmationSHA256 !== null) && stringSummary(d.warnings, d.warningSummary, 20) && [null, "column_selection"].includes(d.warningOmissionReason)
}
function project(profile: DataProfile, request: Selection): DataProfileProjection {
  const selected = request.columns ?? profile.columns.map(c => c.name)
  if (selected.some(c => !profile.columns.some(v => v.name === c))) throw new DataProfileRequestError(400, "invalid_request", "请求的数据列不存在。")
  const result: any = structuredClone(Object.fromEntries(Object.entries(profile).filter(([key]) => !SECTIONS.includes(key as DataProfileSection))))
  for (const section of request.sections) result[section] = structuredClone(profile[section].filter(v => section === "columns" ? selected.includes((v as any).name) : section === "keyCandidates" ? (v as any).columns.every((c: string) => selected.includes(c)) : selected.includes((v as any).column)))
  if (selected.length !== profile.columns.length) {
    const total = result.readDiagnostics.warningSummary.total
    Object.assign(result.readDiagnostics, { warnings: [], warningSummary: { total, included: 0, omitted: total, truncated: 0 }, warningOmissionReason: "column_selection" })
  }
  return result
}
const signature = (binding: DataProfileBinding) => JSON.stringify({ ...binding, readSpecHash: null })
const messages: Record<DataProfileFailureCode, string> = { profile_failed: "数据体检失败，请检查文件和读取方式后重试。", profile_timeout: "数据体检超时，请稍后重试。", profile_invalid: "数据体检结果不可用，请重新体检。", profile_too_large: "数据体检结果过大，暂时无法展示。", profile_stale: "文件或读取方式已变化，请重新体检。" }

type ProfileReceipt = { schema: "killstata_data_profile_receipt"; version: 1; jobId: string; binding: DataProfileBinding; sha256: string; bytes: number }
export type ExistingDataProfile = {
  response: Extract<DataProfileResponse, { status: "ready" }>
  files: { file: string; sha256: string; bytes: number }[]
  assertCurrent(): Promise<void>
  assertCalculatorCurrent(): void
}
function optionalStat(file: string) {
  try { return lstatSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error }
}
const unavailable = () => new DataProfileRequestError(409, "profile_invalid", "已有数据体检的来源记录不可用；未读取未认证的结果。")
function receiptPath(w: WorkspacePaths, workspaceId: string, name: string) {
  if (!UUID.test(workspaceId) || !path.isAbsolute(w.root) || path.resolve(w.root) !== w.root || ["inputs", "repro"].some(key => w[key as "inputs" | "repro"] !== path.join(w.root, key)) || w.codexHome !== path.join(w.root, "codex-home")) throw unavailable()
  directory(w.root); directory(w.codexHome)
  const workspace = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes(path.join(w.root, "workspace.json"), 65536)))
  if (!obj(workspace) || workspace.id !== workspaceId) throw unavailable()
  return path.join(w.codexHome, "harness-data-profiles", digest(name) + ".json")
}
function publishReceipt(w: WorkspacePaths, workspaceId: string, name: string, value: ProfileReceipt) {
  const target = receiptPath(w, workspaceId, name), parent = path.dirname(target)
  try { mkdirSync(parent, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
  directory(parent)
  if (existsSync(target)) { const previous = lstatSync(target); if (!isSecureFileStat(previous, 0o600, { singleLink: false })) throw unavailable() }
  const temporary = path.join(parent, `.profile-${randomUUID()}.tmp`)
  let primaryError: unknown
  let failed = false
  try { writeFileSync(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 }); directory(parent); renameSync(temporary, target) }
  catch (error) { failed = true; primaryError = error }
  try { unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !failed) throw error }
  if (failed) throw primaryError
}

const SUPPORTED_PROFILE_EXTS = new Set([".csv", ".tsv", ".xlsx", ".xlsm", ".xls", ".dta", ".sav", ".zsav", ".parquet", ".pq"])
function hasExcelMagicBytes(filePath: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(filePath, SAFE_READ_OPEN_FLAGS)
    const info = fstatSync(fd)
    if (!info.isFile()) return false
    const buf = Buffer.alloc(64)
    const n = readSync(fd, buf, 0, buf.length, 0)
    if (n < 4) return false
    if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return true
    if (n >= 8 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0 && buf[4] === 0xa1 && buf[5] === 0xb1 && buf[6] === 0x1a && buf[7] === 0xe1) return true
    const head = buf.subarray(0, n).toString("utf8").replace(/^\uFEFF/, "").trimStart().toLowerCase()
    return head.startsWith("<?xml")
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export class DataProfileManager {
  private jobs = new Map<string, Job>()
  private active = new Set<Job>()
  private preparing = new Map<string, number>()
  constructor(private options: { calculatorFingerprint?: () => string } = {}) {}
  hasPending(workspaceId: string) { return (this.preparing.get(workspaceId) ?? 0) > 0 || [...this.active].some(j => j.workspaceId === workspaceId) }
  invalidate(workspaceId: string, name?: string) { for (const [key, job] of this.jobs) if (job.workspaceId === workspaceId && (name === undefined || job.binding.inputName === name)) this.jobs.delete(key) }
  private inputStamp(w: WorkspacePaths, name: string) {
    try { directory(w.root); directory(w.inputs); if (!existsSync(path.join(w.root, "workspace.json"))) throw stale() }
    catch (error) { if (error instanceof DataProfileRequestError) throw error; throw new DataProfileRequestError(404, "input_missing", "工作区不存在。") }
    const stat = (file: string, required: boolean, maximum = Number.MAX_SAFE_INTEGER) => {
      try {
        const s = lstatSync(file, { bigint: true })
        if (!s.isFile() || s.isSymbolicLink() || s.size > BigInt(maximum)) throw Error("invalid file")
        return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String).join(":")
      } catch (error) {
        if (!required && (error as NodeJS.ErrnoException).code === "ENOENT") return null
        throw new DataProfileRequestError(required ? 404 : 409, required ? "input_missing" : "inputs_unconfirmed", required ? "输入文件不存在或不是普通文件。" : "请先确认当前文件的读取方式。")
      }
    }
    const source = stat(path.join(w.inputs, name), true), meta = path.dirname(specPath(w, name))
    if (existsSync(meta)) directory(meta)
    return JSON.stringify([source, stat(specPath(w, name), false, 65536), needsConfirmation(name) ? stat(path.join(meta, name + ".profile.json"), false, MAX_DATA_PROFILE_BYTES) : null])
  }
  private async capture(workspaceId: string, w: WorkspacePaths, name: string, calculator = (this.options.calculatorFingerprint ?? calculatorFingerprint)()) {
    const before = this.inputStamp(w, name)
    const inputSHA256 = await fileHash(path.join(w.inputs, name))
    let confirmationSHA256: string | null = null
    const spec = specPath(w, name)
    try {
      const meta = path.dirname(spec)
      if (existsSync(meta)) directory(meta)
      if (existsSync(spec)) {
        const raw = bytes(spec, 65536), saved = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))
        if (!obj(saved) || saved.sha256 !== inputSHA256) throw Error("confirmation changed")
        confirmationSHA256 = digest(raw)
      }
      if (needsConfirmation(name)) {
        bytes(path.join(meta, name + ".profile.json"), MAX_DATA_PROFILE_BYTES)
        if (confirmationSHA256 === null || readState(w, name)?.status !== "confirmed") throw Error("confirmation required")
      }
    } catch { throw new DataProfileRequestError(409, "inputs_unconfirmed", "请先确认当前文件的读取方式。") }
    if (!SHA.test(calculator)) throw new DataProfileRequestError(409, "profile_invalid", "体检计算器不可用。")
    const current = this.inputStamp(w, name)
    if (before !== current) throw stale()
    const binding: DataProfileBinding = { workspaceId, inputName: name, inputSHA256, confirmationSHA256, calculatorFingerprint: calculator, readSpecHash: null }
    return { binding, inputStamp: current }
  }
  async get(workspaceId: string, w: WorkspacePaths, rawName: string, query: URLSearchParams, execute: Executor): Promise<DataProfileResponse> {
    const request = selection(query), name = nameOf(rawName)
    if (!SUPPORTED_PROFILE_EXTS.has(path.extname(name).toLowerCase())) throw new DataProfileRequestError(415, "unsupported_input", "该格式暂不支持数据体检。")
    const key = JSON.stringify([workspaceId, name])
    let job = this.jobs.get(key)
    if (request.jobId && (!job || job.id !== request.jobId)) throw stale()
    this.preparing.set(workspaceId, (this.preparing.get(workspaceId) ?? 0) + 1)
    try {
      const calculator = (this.options.calculatorFingerprint ?? calculatorFingerprint)()
      if (needsConfirmation(name)) {
        const inputPath = path.join(w.inputs, name)
        const initialState = readState(w, name)
        if ((!initialState || initialState.status === "profiling") && !hasExcelMagicBytes(inputPath)) {
          await waitForProfile(w, name)
        }
        if (readState(w, name)?.status === "failed") {
          const inputSHA256 = await fileHash(inputPath)
          return {
            schema: "killstata_data_profile_response",
            version: 1,
            jobId: randomUUID(),
            binding: { workspaceId, inputName: name, inputSHA256, confirmationSHA256: null, calculatorFingerprint: calculator, readSpecHash: null },
            status: "failed",
            code: "profile_failed",
            message: messages.profile_failed,
          }
        }
      }
      let captured
      try {
        const currentStamp = this.inputStamp(w, name)
        captured = request.jobId && job && job.inputStamp === currentStamp && job.binding.calculatorFingerprint === calculator
          ? { binding: job.binding, inputStamp: currentStamp } : await this.capture(workspaceId, w, name, calculator)
      } catch (error) { if (request.jobId && error instanceof DataProfileRequestError && error.status === 404) throw stale(); throw error }
      const { binding, inputStamp } = captured
      // 捕获输入hash期间其它HTTP请求可能已经创建了同一在途job。
      job = this.jobs.get(key)
      if (request.jobId && (!job || job.id !== request.jobId || signature(job.binding) !== signature(binding))) throw stale()
      if (!job || signature(job.binding) !== signature(binding) || request.refresh && job.status !== "pending") {
        const previousJobId = job?.id
        directory(w.repro)
        const parent = path.join(w.repro, "data-profiles")
        try { mkdirSync(parent, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
        directory(parent)
        job = { id: randomUUID(), key, workspaceId, binding, inputStamp, status: "pending" }
        const folder = path.join(parent, job.id); mkdirSync(folder, { mode: 0o700 })
        this.jobs.set(key, job); this.active.add(job)
        if (previousJobId && previousJobId !== job.id) {
          try { safeRmSync(path.join(parent, previousJobId), { recursive: true, force: true }) } catch {}
        }
        void this.compute(job, w, folder, execute)
      }
      const base = { schema: "killstata_data_profile_response" as const, version: 1 as const, jobId: job.id, binding: structuredClone(job.binding) }
      if (job.status === "ready") return { ...base, status: "ready", profile: project(job.profile!, request) }
      if (job.status === "failed") return { ...base, status: "failed", code: job.code!, message: messages[job.code!] }
      return { ...base, status: "pending" }
    } finally {
      const remaining = (this.preparing.get(workspaceId) ?? 1) - 1
      if (remaining > 0) this.preparing.set(workspaceId, remaining); else this.preparing.delete(workspaceId)
    }
  }
  /** 仅读取已成功验证的私有回执；缺旧回执不补签，也不创建计算任务。 */
  async existing(workspaceId: string, w: WorkspacePaths, rawName: string): Promise<ExistingDataProfile | null> {
    const name = nameOf(rawName)
    try {
      const receipt = receiptPath(w, workspaceId, name), parent = path.dirname(receipt)
      if (!optionalStat(parent)) return null
      directory(parent)
      const receiptStat = optionalStat(receipt); if (!receiptStat) return null
      if (!isSecureFileStat(receiptStat, 0o600, { singleLink: false })) throw unavailable()
      const saved = bytes(receipt, 65536), raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(saved))
      const fields = ["schema", "version", "jobId", "binding", "sha256", "bytes"], bindingFields = ["workspaceId", "inputName", "inputSHA256", "confirmationSHA256", "calculatorFingerprint", "readSpecHash"]
      if (!obj(raw) || Object.keys(raw).length !== fields.length || fields.some(k => !Object.hasOwn(raw, k)) || raw.schema !== "killstata_data_profile_receipt" || raw.version !== 1 || typeof raw.jobId !== "string" || !UUID.test(raw.jobId) || typeof raw.sha256 !== "string" || !SHA.test(raw.sha256) || !integer(raw.bytes, MAX_DATA_PROFILE_BYTES) || JSON.stringify(raw) + "\n" !== saved.toString("utf8")) throw unavailable()
      const binding = raw.binding
      if (!obj(binding) || Object.keys(binding).length !== bindingFields.length || bindingFields.some(k => !Object.hasOwn(binding, k)) || binding.workspaceId !== workspaceId || binding.inputName !== name || ![binding.inputSHA256, binding.calculatorFingerprint, binding.readSpecHash].every(v => typeof v === "string" && SHA.test(v)) || binding.confirmationSHA256 !== null && !(typeof binding.confirmationSHA256 === "string" && SHA.test(binding.confirmationSHA256))) throw unavailable()
      let current
      try { current = await this.capture(workspaceId, w, name) } catch { throw stale() }
      if (signature(current.binding) !== signature(binding as DataProfileBinding) || current.binding.calculatorFingerprint !== (this.options.calculatorFingerprint ?? calculatorFingerprint)()) throw stale()
      directory(w.repro); directory(path.join(w.repro, "data-profiles"))
      const folder = path.join(w.repro, "data-profiles", raw.jobId); directory(folder)
      const file = path.join(folder, "profile.json"), profileBytes = bytes(file, MAX_DATA_PROFILE_BYTES)
      if (profileBytes.length !== raw.bytes || digest(profileBytes) !== raw.sha256) throw unavailable()
      const profile = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(profileBytes))
      if (!validProfile(profile, binding as DataProfileBinding) || profile.readSpecHash !== binding.readSpecHash) throw unavailable()
      if (!saved.equals(bytes(receipt, 65536)) || current.inputStamp !== this.inputStamp(w, name)) throw stale()
      const response = { schema: "killstata_data_profile_response" as const, version: 1 as const, jobId: raw.jobId as string, binding: binding as DataProfileBinding, status: "ready" as const, profile: profile as DataProfile }
      const files = [{ file: receipt, sha256: digest(saved), bytes: saved.length }, { file, sha256: raw.sha256 as string, bytes: raw.bytes as number }]
      const identity = JSON.stringify({ response, files })
      return { response, files, assertCalculatorCurrent: () => { if ((this.options.calculatorFingerprint ?? calculatorFingerprint)() !== current.binding.calculatorFingerprint) throw stale() }, assertCurrent: async () => { const now = await this.existing(workspaceId, w, name); if (!now || JSON.stringify({ response: now.response, files: now.files }) !== identity) throw stale() } }
    } catch (error) { if (error instanceof DataProfileRequestError && error.code === "profile_stale") throw error; throw unavailable() }
  }
  private async compute(job: Job, w: WorkspacePaths, folder: string, execute: Executor) {
    try {
      const output = path.join(folder, "profile.json"), run = await execute(path.join(w.inputs, job.binding.inputName), output)
      if (run.timedOut) { job.code = "profile_timeout"; return }
      if (run.exitCode !== 0) {
        let error: any
        try { if (Buffer.byteLength(run.stdout) <= 4096) error = JSON.parse(run.stdout) } catch { /* 非结构化stderr不进入Web响应。 */ }
        job.code = error?.error === "PROFILE_TOO_LARGE" ? "profile_too_large" : "profile_failed"; return
      }
      if (Buffer.byteLength(run.stdout) > 4096) throw Error("manifest too large")
      const manifest = JSON.parse(run.stdout)
      if (!obj(manifest) || manifest.schema !== "killstata_data_profile_file" || manifest.version !== 1 || manifest.path !== "profile.json" || !SHA.test(manifest.sha256) || !integer(manifest.bytes)) throw Error("bad manifest")
      if (manifest.bytes > MAX_DATA_PROFILE_BYTES) { job.code = "profile_too_large"; return }
      directory(folder)
      const raw = bytes(output, MAX_DATA_PROFILE_BYTES)
      if (raw.length !== manifest.bytes || digest(raw) !== manifest.sha256) throw Error("output changed")
      const profile = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))
      if (!validProfile(profile, job.binding)) throw Error("invalid profile")
      const current = await this.capture(job.workspaceId, w, job.binding.inputName)
      if (this.jobs.get(job.key) !== job || signature(current.binding) !== signature(job.binding)) { job.code = "profile_stale"; return }
      const binding = { ...job.binding, readSpecHash: profile.readSpecHash }
      publishReceipt(w, job.workspaceId, job.binding.inputName, { schema: "killstata_data_profile_receipt", version: 1, jobId: job.id, binding, sha256: manifest.sha256, bytes: manifest.bytes })
      job.inputStamp = current.inputStamp; job.binding = binding; job.profile = profile; job.status = "ready"
    } catch (error) { job.code = error instanceof DataProfileRequestError && [404, 409].includes(error.status) ? "profile_stale" : "profile_invalid" }
    finally { if (job.status !== "ready") job.status = "failed"; this.active.delete(job) }
  }
}

/** 无进程内job也能读既存回执；构造只读实例不会调用get或execute。 */
export const readExistingDataProfile = (workspaceId: string, w: WorkspacePaths, name: string, options: { calculatorFingerprint?: () => string } = {}) => new DataProfileManager(options).existing(workspaceId, w, name)

/** 同步读取当前工作区内已通过 SHA-256 与格式校验的就绪 DataProfile（供动态验证器与技能路由只读消费；绝不读取原始数据行）。 */
export function readReadyDataProfileSnapshots(w: WorkspacePaths): Array<{ inputName: string; profile: DataProfile }> {
  try {
    directory(w.root); directory(w.codexHome); directory(w.repro); directory(w.inputs)
    const wsRaw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes(path.join(w.root, "workspace.json"), 65536)))
    if (!obj(wsRaw) || typeof wsRaw.id !== "string" || !UUID.test(wsRaw.id)) return []
    const workspaceId = wsRaw.id
    const receiptDir = path.join(w.codexHome, "harness-data-profiles")
    if (!optionalStat(receiptDir)) return []
    directory(receiptDir)
    const out: Array<{ inputName: string; profile: DataProfile }> = []
    for (const entry of readdirSync(receiptDir).sort()) {
      if (!entry.endsWith(".json")) continue
      try {
        const receipt = path.join(receiptDir, entry)
        const rStat = optionalStat(receipt)
        if (!rStat || !isSecureFileStat(rStat, 0o600, { singleLink: false })) continue
        const saved = bytes(receipt, 65536)
        const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(saved))
        const fields = ["schema", "version", "jobId", "binding", "sha256", "bytes"]
        const bindingFields = ["workspaceId", "inputName", "inputSHA256", "confirmationSHA256", "calculatorFingerprint", "readSpecHash"]
        if (!obj(raw) || Object.keys(raw).length !== fields.length || fields.some(k => !Object.hasOwn(raw, k)) || raw.schema !== "killstata_data_profile_receipt" || raw.version !== 1 || typeof raw.jobId !== "string" || !UUID.test(raw.jobId) || typeof raw.sha256 !== "string" || !SHA.test(raw.sha256) || !integer(raw.bytes, MAX_DATA_PROFILE_BYTES)) continue
        const binding = raw.binding
        if (!obj(binding) || Object.keys(binding).length !== bindingFields.length || bindingFields.some(k => !Object.hasOwn(binding, k)) || binding.workspaceId !== workspaceId || typeof binding.inputName !== "string" || !binding.inputName || binding.inputName.includes("/") || binding.inputName.includes("\\") || ![binding.inputSHA256, binding.calculatorFingerprint, binding.readSpecHash].every((v: any) => typeof v === "string" && SHA.test(v)) || (binding.confirmationSHA256 !== null && !(typeof binding.confirmationSHA256 === "string" && SHA.test(binding.confirmationSHA256)))) continue
        const inputStat = optionalStat(path.join(w.inputs, binding.inputName))
        if (!inputStat || !inputStat.isFile() || inputStat.isSymbolicLink()) continue
        const folder = path.join(w.repro, "data-profiles", raw.jobId)
        if (!optionalStat(folder)) continue
        directory(folder)
        const file = path.join(folder, "profile.json")
        const profileBytes = bytes(file, MAX_DATA_PROFILE_BYTES)
        if (profileBytes.length !== raw.bytes || digest(profileBytes) !== raw.sha256) continue
        const profile = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(profileBytes))
        if (!validProfile(profile, binding as DataProfileBinding) || profile.readSpecHash !== binding.readSpecHash) continue
        out.push({ inputName: binding.inputName, profile: profile as DataProfile })
      } catch {
        // 单个损坏或失效回执跳过，避免阻断其他输入或状态查询
      }
    }
    return out
  } catch {
    return []
  }
}
