// 已发布交付的排版派生物；不估计、不授新研究身份，不把当前代码摘要称作环境快照。
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { readGlobalTypography } from "./typography"
import { safeRmSync } from "./lib/file-safety"
import {
  AR_F_REPORT_FILE_NAMES,
  EVIDENCE_MATRIX_SECTION_KEYS,
  REPORT_FILE_NAMES,
  REPORT_PRESETS,
  type EvidenceMatrixReportRecord,
  type EvidenceMatrixSectionKey,
  type MainSpec,
  type ReportFileName,
  type ReportOptions,
  type ReportPreset,
  type ReportRecord,
  type ReportRequest,
} from "../../../packages/contract/src"
import { parseArFResultText } from "../../../packages/contract/src/arci"
import { reproEnv } from "./codex-home"
import { paths } from "./config"
import { copyOutputSnapshot, listDeliveries } from "./delivery"
import { readSpec } from "./inputs-read"
import { currentMainSpec, inferMethodKind } from "./ledger"
import { buildPythonSubprocessEnv, hasExpectedFileMode, SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"
import { redact } from "./redact"
import { captureReportRenderer, readReportRenderer } from "./report-renderer"
import { readCompletedManagedRun, type ManagedExec } from "./managed-run"
import { summarize } from "./results"
import type { WorkspacePaths } from "./workspaces"

export const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
export const SHA = /^[a-f0-9]{64}$/
export const MODEL_LIMIT = 64 * 1024 * 1024
export const FILE_LIMIT = 16 * 1024 * 1024
export const TOTAL_LIMIT = 64 * 1024 * 1024
export const META_LIMIT = 1024 * 1024
export const REPORT_NOTICE = "表图派生包仅引用所选交付字节；标签与角色是排版选择，不认证来源、主结果身份或研究结论。"
const NOTICE = REPORT_NOTICE
type Code = "report_invalid" | "report_missing" | "report_spec_missing" | "report_changed" | "report_cancelled" | "report_failed" | "report_io"
export class ReportsError extends Error {
  readonly status: number
  constructor(readonly code: Code, detail?: string) {
    const base = ({ report_invalid: "报告请求或记录格式无效。", report_missing: "所选交付、报告或文件不存在。", report_spec_missing: "尚未确认主规格，无法生成参考 Stata 脚本。", report_changed: "报告来源、实现或文件已变化，无法确认本次导出。", report_cancelled: "报告导出已取消，未发布新记录。", report_failed: "固定报告导出未完成，未发布新记录。", report_io: "报告文件无法稳定读取或保存。" })[code]
    const cleanDetail = detail ? redact(detail).replace(/\s+/g, " ").trim().slice(0, 200) : ""
    super(cleanDetail ? `${base.replace(/。$/, "")}：${cleanDetail}` : base)
    this.status = ({ report_invalid: 400, report_missing: 404, report_spec_missing: 409, report_changed: 409, report_cancelled: 409, report_failed: 422, report_io: 500 })[code]
  }
}
function sanitizeReportText(raw: string): string {
  const pathRedacted = raw
    .replace(/(^|[\s"'`(=:,：（）「」『』【】、；，。])\/(?!\/)(?:[^\s"'`),;:\]：（）「」『』【】、；，。/]+\/)+[^\s"'`),;:\]：（）「」『』【】、；，。/]+/g, "$1[路径]")
    .replace(/(^|[\s"'`(=:,：（）「」『』【】、；，。])[A-Za-z]:\\[^\s"'`),;:\]：（）「」『』【】、；，。]+/g, "$1[路径]")
  return redact(pathRedacted).replace(/\s+/g, " ").trim()
}
function parseStructuredReportError(stdout: string): string | undefined {
  const trimmed = stdout.trim()
  if (!trimmed) return undefined
  const candidates = [trimmed]
  const lastLine = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1)
  if (lastLine && lastLine !== trimmed) candidates.push(lastLine)
  for (const text of candidates) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue
      const msgZh = typeof parsed.message_zh === "string" ? parsed.message_zh.trim() : ""
      const msgEn = typeof parsed.message === "string" ? parsed.message.trim() : ""
      const code = typeof parsed.code === "string" ? parsed.code.trim() : (typeof parsed.error === "string" ? parsed.error.trim() : "")
      const field = typeof parsed.field === "string" ? parsed.field.trim() : ""
      const msg = msgZh || (code ? msgEn : "")
      if (!msg) continue
      const tag = code ? (field ? `[${code.slice(0, 40)}:${field.slice(0, 40)}] ` : `[${code.slice(0, 40)}] `) : ""
      return `${tag}${msg}`
    } catch {}
  }
  return undefined
}
export function extractReportFailureDetail(result: { timedOut?: boolean; exitCode?: number | null; stdout?: unknown; stderr?: unknown }): string | undefined {
  let raw: string | undefined
  if (result.timedOut) raw = "导出超时"
  else if (typeof result.stdout === "string" && result.stdout.trim()) {
    raw = parseStructuredReportError(result.stdout)
  }
  if (!raw && typeof result.stderr === "string" && result.stderr.trim()) {
    const lines = result.stderr.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0 && !/^[-=^~]+$/.test(l))
    const tail = lines.at(-1)
    if (tail) raw = tail
  }
  if (!raw && typeof result.exitCode === "number" && result.exitCode !== 0) raw = `退出码 ${result.exitCode}`
  if (!raw) return undefined
  return sanitizeReportText(raw).slice(0, 200) || undefined
}
export function need(value: unknown, code: Code = "report_invalid"): asserts value { if (!value) throw new ReportsError(code) }
export function guard<T>(run: () => T): T { try { return run() } catch (error) { if (error instanceof ReportsError) throw error; throw new ReportsError("report_io") } }
export const hash = (raw: Buffer) => createHash("sha256").update(raw).digest("hex")
export const object = (v: any): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
export const fields = (v: any, keys: string) => { need(object(v) && Object.keys(v).sort().join(" ") === keys.split(" ").sort().join(" ")); return v }
export const fieldsWithOptional = (v: any, requiredKeys: string, optionalKeys: string[]) => {
  need(object(v))
  const req = requiredKeys.split(" ").filter(Boolean)
  const allowed = new Set([...req, ...optionalKeys])
  const actual = Object.keys(v)
  need(req.every((k) => Object.hasOwn(v, k)) && actual.every((k) => allowed.has(k)))
  return v
}
export const count = (v: any, maximum: number) => Number.isSafeInteger(v) && v >= 0 && v <= maximum
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
export function directories(directory: string) {
  let current = path.parse(directory).root
  for (const part of directory.slice(current.length).split(path.sep).filter(Boolean)) { current = path.join(current, part); const stat = lstatSync(current); need(stat.isDirectory() && !stat.isSymbolicLink(), "report_changed") }
}
export function optional(file: string) { try { return lstatSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error } }
export function directory(directory: string) {
  directories(path.dirname(directory))
  if (!optional(directory)) mkdirSync(directory, { mode: 0o700 })
  directories(directory)
}
export function stable(file: string, maximum: number) {
  directories(path.dirname(file)); const before = lstatSync(file)
  need(before.isFile() && !before.isSymbolicLink() && count(before.size, maximum), "report_changed")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(before) === stamp(fstatSync(fd)), "report_changed")
    const raw = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < raw.length && (n = readSync(fd, raw, length, raw.length - length, length)) > 0) length += n
    directories(path.dirname(file))
    need(length === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)), "report_changed")
    return { raw: raw.subarray(0, length), stamp: stamp(before), mode: before.mode & 0o777 }
  } finally { closeSync(fd) }
}
export function json(raw: Buffer) { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) }
export function workspace(w: WorkspacePaths) {
  need(typeof w.root === "string" && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && UUID.test(path.basename(w.root)))
  for (const key of ["inputs", "outputs", "deliveries", "repro"] as const) need(w[key] === path.join(w.root, key))
  need(w.codexHome === path.join(w.root, "codex-home")); directories(w.root)
}
export function text(value: any, maximum: number, nonempty = false) {
  need(typeof value === "string" && [...value].length <= maximum && (!nonempty || !!value.trim()) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]/u.test(value))
  return value as string
}
export function relative(value: any) {
  need(typeof value === "string" && !!value && Buffer.byteLength(value) <= 4096 && Buffer.from(value).toString("utf8") === value && !/[\\:\x00-\x1f\x7f]/.test(value) && !path.isAbsolute(value) && value.split("/").every((part: string) => !!part && part !== "." && part !== ".."))
  return value as string
}
export function validateReportOptions(raw: unknown): ReportOptions {
  const r = fieldsWithOptional(raw, "title interpretation limitations precision uncertainty stars", ["preset"])
  text(r.title, 500, true); text(r.interpretation, 100000); text(r.limitations, 100000)
  need(Number.isInteger(r.precision) && r.precision >= 0 && r.precision <= 12 && ["se", "ci", "t"].includes(r.uncertainty) && typeof r.stars === "boolean")
  let preset: ReportPreset | undefined
  if (Object.hasOwn(r, "preset") && r.preset !== undefined) {
    need(typeof r.preset === "string" && (REPORT_PRESETS as readonly string[]).includes(r.preset))
    preset = r.preset as ReportPreset
  } else {
    const saved = readGlobalTypography()
    if (saved && saved.preset !== "default") preset = saved.preset
  }
  return {
    title: r.title,
    interpretation: r.interpretation,
    limitations: r.limitations,
    precision: r.precision,
    uncertainty: r.uncertainty,
    stars: r.stars,
    ...(preset !== undefined ? { preset } : {}),
  }
}
function request(raw: unknown): ReportRequest {
  const r = fieldsWithOptional(raw, "title interpretation limitations precision uncertainty stars models", ["preset"])
  const { models: rawModels, ...rawOptions } = r
  const options = validateReportOptions(rawOptions)
  need(Array.isArray(rawModels) && rawModels.length >= 1 && rawModels.length <= 8)
  const seen = new Set<string>()
  const models = rawModels.map((value: any) => {
    const m = fields(value, "path label role"), rel = relative(m.path)
    text(m.label, 500, true)
    need(["main", "robustness", "exploratory"].includes(m.role) && !seen.has(rel))
    seen.add(rel)
    return { path: rel, label: m.label as string, role: m.role as ReportRequest["models"][number]["role"] }
  })
  return { ...options, models }
}
function published(w: WorkspacePaths, id: string) {
  workspace(w); need(typeof id === "string" && UUID.test(id)); directories(w.deliveries)
  const file = path.join(w.deliveries, id + ".json"); need(optional(file), "report_missing")
  const before = stable(file, META_LIMIT), value = json(before.raw)
  need(object(value) && value.id === id && typeof value.threadId === "string" && UUID.test(value.threadId) && Array.isArray(value.files) && value.files.length > 0 && value.files.length <= 100, "report_changed")
  const seen = new Set<string>()
  for (const file of value.files) { need(object(file) && typeof file.sha256 === "string" && SHA.test(file.sha256) && count(file.size, Number.MAX_SAFE_INTEGER), "report_changed"); const rel = relative(file.path); need(!seen.has(rel), "report_changed"); seen.add(rel) }
  return { value, before, file, root: path.join(w.deliveries, id, "files") }
}
function checkedArF(w: WorkspacePaths, source: ReturnType<typeof published>, r: ReportRequest) {
  const ledger = source.value.ledger, model = r.models[0]
  need(r.models.length === 1 && model!.role === "main" && r.uncertainty === "ci" && r.stars === false && (r.preset === undefined || r.preset === "default"), "report_invalid")
  need(typeof ledger?.managed?.runId === "string" && UUID.test(ledger.managed.runId) && model?.path === ledger.mainResult && ledger.managed.mainResult === model.path, "report_invalid")
  const selected = source.value.files.find((file: any) => file.path === model!.path)
  const receipt = readCompletedManagedRun(w, ledger.managed.runId)
  need(receipt?.version === 3 && receipt.resultKind === "arci" && receipt.threadId === source.value.threadId && receipt.specId === ledger.mainSpecId
    && selected && (selected.role === "result" || selected.role === undefined) && selected.sha256 === receipt.result.sha256 && selected.size === receipt.result.bytes, "report_changed")
  const before = stable(path.join(source.root, model!.path), MODEL_LIMIT)
  need(before.raw.length === selected.size && hash(before.raw) === selected.sha256, "report_changed")
  try { parseArFResultText(new TextDecoder("utf-8", { fatal: true }).decode(before.raw)) } catch { throw new ReportsError("report_changed") }
  const expected = JSON.stringify(receipt)
  return () => {
    try { need(JSON.stringify(readCompletedManagedRun(w, receipt.runId)) === expected, "report_changed") }
    catch { throw new ReportsError("report_changed") }
  }
}
export function copied(w: WorkspacePaths, root: string, rel: string, destination: string, maximum: number, expected: { sha256: string; bytes: number }) {
  const before = stable(path.join(root, rel), maximum)
  need(before.raw.length === expected.bytes && hash(before.raw) === expected.sha256, "report_changed")
  directories(path.dirname(destination))
  const result = copyOutputSnapshot({ ...w, outputs: root }, rel, destination)
  const after = stable(path.join(root, rel), maximum)
  need(result.size === expected.bytes && result.sha256 === expected.sha256 && before.stamp === after.stamp, "report_changed")
  chmodSync(destination, 0o444)
  const saved = stable(destination, maximum); need(saved.raw.length === expected.bytes && hash(saved.raw) === expected.sha256 && hasExpectedFileMode(saved.mode, 0o444), "report_changed")
  return { sourceStamp: before.stamp, savedStamp: saved.stamp }
}
export function fileManifest(value: any, id: string, names: readonly ReportFileName[]): ReportRecord["files"] {
  fields(value, "schema version exportId files"); need(value.schema === "killstata_report_files" && value.version === 1 && value.exportId === id && Array.isArray(value.files) && value.files.length === names.length, "report_failed")
  let total = 0
  return value.files.map((raw: any, index: number) => { const item = fields(raw, "path sha256 bytes"); need(item.path === names[index] && typeof item.sha256 === "string" && SHA.test(item.sha256) && count(item.bytes, FILE_LIMIT) && (total += item.bytes) <= TOTAL_LIMIT, "report_failed"); return { path: item.path as ReportFileName, sha256: item.sha256 as string, bytes: item.bytes as number } })
}
function validRecord(w: WorkspacePaths, id: string, value: any): ReportRecord {
  const arF = value?.resultKind === "arci"
  fields(value, "schema version id workspaceId deliveryId threadId createdAt rendererFingerprint options models files notice" + (arF ? " resultKind" : ""))
  need(value.schema === "killstata_report" && value.version === 1 && value.id === id && value.workspaceId === path.basename(w.root) && typeof value.deliveryId === "string" && UUID.test(value.deliveryId) && typeof value.threadId === "string" && UUID.test(value.threadId) && count(value.createdAt, Number.MAX_SAFE_INTEGER) && typeof value.rendererFingerprint === "string" && SHA.test(value.rendererFingerprint) && value.notice === NOTICE && Array.isArray(value.models), "report_changed")
  fieldsWithOptional(value.options, "title interpretation limitations precision uncertainty stars", ["preset"])
  request({ ...value.options, models: value.models.map((m: any, i: number) => { fields(m, "id path label role sha256 bytes"); need(m.id === "model-" + i && typeof m.sha256 === "string" && SHA.test(m.sha256) && count(m.bytes, MODEL_LIMIT), "report_changed"); return { path: m.path, label: m.label, role: m.role } }) })
  if (arF) need(value.options.uncertainty === "ci" && value.options.stars === false && (value.options.preset === undefined || value.options.preset === "default") && value.models.length === 1 && value.models[0].role === "main", "report_changed")
  fileManifest({ schema: "killstata_report_files", version: 1, exportId: id, files: value.files }, id, arF ? AR_F_REPORT_FILE_NAMES : REPORT_FILE_NAMES)
  return value as ReportRecord
}

export function validMatrixRecord(w: WorkspacePaths, id: string, value: any): EvidenceMatrixReportRecord {
  fields(value, "schema version kind id workspaceId deliveryId threadId createdAt rendererFingerprint options sections models files notice")
  need(
    value.schema === "killstata_report" &&
    value.version === 1 &&
    value.kind === "evidence_matrix" &&
    value.id === id &&
    value.workspaceId === path.basename(w.root) &&
    value.deliveryId === null &&
    value.threadId === null &&
    count(value.createdAt, Number.MAX_SAFE_INTEGER) &&
    typeof value.rendererFingerprint === "string" &&
    SHA.test(value.rendererFingerprint) &&
    value.notice === NOTICE &&
    Array.isArray(value.sections) &&
    value.sections.length >= 1 &&
    value.sections.length <= 20 &&
    Array.isArray(value.models) &&
    value.models.length >= 1 &&
    value.models.length <= 100,
    "report_changed",
  )
  validateReportOptions(value.options)
  const modelIds = new Set<string>()
  value.models.forEach((m: any, i: number) => {
    fieldsWithOptional(m, "id deliveryId threadId sectionKey sectionTitle path label role sha256 bytes verification", ["provenance", "credibilityTier", "credibilityLabel"])
    need(
      m.id === "model-" + i &&
      typeof m.deliveryId === "string" && UUID.test(m.deliveryId) &&
      typeof m.threadId === "string" && UUID.test(m.threadId) &&
      typeof m.sectionKey === "string" && (EVIDENCE_MATRIX_SECTION_KEYS as readonly string[]).includes(m.sectionKey) &&
      ["main", "robustness", "exploratory"].includes(m.role) &&
      typeof m.sha256 === "string" && SHA.test(m.sha256) &&
      count(m.bytes, MODEL_LIMIT) &&
      ["unverified", "verified"].includes(m.verification),
      "report_changed",
    )
    text(m.sectionTitle, 200, true)
    relative(m.path)
    text(m.label, 500, true)
    if (m.provenance !== undefined) need(m.provenance === "managed" || m.provenance === "script_reproduced", "report_changed")
    if (m.credibilityTier !== undefined) need(["L1", "L2", "L3"].includes(m.credibilityTier), "report_changed")
    if (m.credibilityLabel !== undefined) text(m.credibilityLabel, 500)
    modelIds.add(m.id)
  })
  const seenSections = new Set<string>()
  for (const s of value.sections) {
    fields(s, "key title modelIds")
    need(
      typeof s.key === "string" &&
      (EVIDENCE_MATRIX_SECTION_KEYS as readonly string[]).includes(s.key as EvidenceMatrixSectionKey) &&
      !seenSections.has(s.key) &&
      Array.isArray(s.modelIds) &&
      s.modelIds.length >= 1 &&
      s.modelIds.every((mid: unknown) => typeof mid === "string" && modelIds.has(mid)),
      "report_changed",
    )
    seenSections.add(s.key)
    text(s.title, 200, true)
  }
  fileManifest({ schema: "killstata_report_files", version: 1, exportId: id, files: value.files }, id, REPORT_FILE_NAMES)
  return value as EvidenceMatrixReportRecord
}

export async function createReport(w: WorkspacePaths, deliveryId: string, raw: unknown, exec: ManagedExec, isCurrent: () => boolean = () => true, expectedThreadId?: string): Promise<ReportRecord> {
  let runtimeDir = ""
  try {
    const checkScope = () => need(isCurrent() === true, "report_cancelled")
    checkScope(); const r = request(raw), source = published(w, deliveryId), engine = paths.engine, python = paths.python
    if (expectedThreadId !== undefined) need(source.value.threadId === expectedThreadId, "report_missing")
    const arF = source.value.environment?.ar_f != null, names = arF ? AR_F_REPORT_FILE_NAMES : REPORT_FILE_NAMES
    const checkArF = arF ? checkedArF(w, source, r) : undefined
    need(path.isAbsolute(python)); const id = randomUUID(), inputs = path.join(w.inputs, ".ks-reports"), snapshot = path.join(inputs, id), runtime = path.join(w.repro, "report-" + id), output = path.join(runtime, "files"), root = path.join(w.root, "reports")
    runtimeDir = runtime
    directory(root); directory(inputs); mkdirSync(snapshot, { mode: 0o700 }); directory(snapshot); directory(w.repro); mkdirSync(runtime, { mode: 0o700 }); directory(runtime)
    const models: ReportRecord["models"] = [], snapshots: { file: string; source: string; sourceStamp: string; savedStamp: string; sha256: string; bytes: number }[] = []
    for (const [index, model] of r.models.entries()) {
      const file = source.value.files.find((item: any) => item.path === model.path); need(file && (file.role === undefined || file.role === "result"))
      const saved = path.join(snapshot, "model-" + index + ".json"), expected = { sha256: file.sha256 as string, bytes: file.size as number }
      const stamps = copied(w, source.root, model.path, saved, MODEL_LIMIT, expected)
      if (!arF) {
        let parsed: unknown
        try { parsed = json(stable(saved, MODEL_LIMIT).raw) } catch { throw new ReportsError("report_invalid") }
        need(object(parsed) && typeof parsed.schema_version === "number", "report_invalid")
      }
      snapshots.push({ file: saved, source: path.join(source.root, model.path), ...stamps, ...expected })
      models.push({ id: "model-" + index, ...model, ...expected })
    }
    const { models: _, ...options } = r
    checkScope(); const renderer = captureReportRenderer(w, id, engine), rendererFingerprint = renderer.digest
    const manifest = path.join(snapshot, "request.json"), requestRaw = Buffer.from(JSON.stringify({ schema: "killstata_report_request", version: 1, workspaceId: path.basename(w.root), deliveryId, exportId: id, models: models.map((model, i) => ({ id: model.id, label: model.label, role: model.role, file: "model-" + i + ".json", sha256: model.sha256, bytes: model.bytes })), options }) + "\n")
    need(requestRaw.length <= META_LIMIT); writeFileSync(manifest, requestRaw, { flag: "wx", mode: 0o444 }); chmodSync(manifest, 0o444); const requestStamp = stable(manifest, META_LIMIT).stamp
    const check = () => {
      checkScope(); checkArF?.(); const fixed = readReportRenderer(w, id)
      need(paths.python === python && fixed?.digest === rendererFingerprint && fixed.origin === renderer.origin && fixed.codeRoot === renderer.codeRoot, "report_changed")
      const d = stable(source.file, META_LIMIT), manifestNow = stable(manifest, META_LIMIT)
      need(d.stamp === source.before.stamp && d.raw.equals(source.before.raw) && manifestNow.stamp === requestStamp && manifestNow.raw.equals(requestRaw) && hasExpectedFileMode(manifestNow.mode, 0o444), "report_changed")
      for (const item of snapshots) for (const [file, expectedStamp] of [[item.source, item.sourceStamp], [item.file, item.savedStamp]]) { const value = stable(file!, MODEL_LIMIT); need(value.stamp === expectedStamp && value.raw.length === item.bytes && hash(value.raw) === item.sha256, "report_changed") }
    }
    check()
    const cacheEnv = reproEnv()
    const result = await exec([python, "-P", "-m", "killstata_econometrics_engine.report_export", "--manifest", manifest, "--output", output], runtime, buildPythonSubprocessEnv(python, { PYTHONPATH: path.join(renderer.codeRoot, "src"), PYTHONDONTWRITEBYTECODE: "1", PYTHONHASHSEED: "0", MPLBACKEND: "Agg", MPLCONFIGDIR: cacheEnv.MPLCONFIGDIR!, XDG_CACHE_HOME: cacheEnv.XDG_CACHE_HOME!, NUMBA_CACHE_DIR: cacheEnv.NUMBA_CACHE_DIR! }), 600_000)
    checkScope()
    if (result.timedOut || result.exitCode !== 0 || typeof result.stdout !== "string" || Buffer.byteLength(result.stdout) > 65536) {
      throw new ReportsError("report_failed", extractReportFailureDetail(result))
    }
    check(); const files = fileManifest(json(Buffer.from(result.stdout)), id, names)
    directories(output); need(readdirSync(output).sort().join("\0") === [...names].sort().join("\0"), "report_failed")
    const privateRoot = path.join(root, id), privateFiles = path.join(privateRoot, "files")
    directories(root); mkdirSync(privateRoot, { mode: 0o700 }); directory(privateRoot); mkdirSync(privateFiles, { mode: 0o700 }); directory(privateFiles)
    for (const file of files) copied(w, output, file.path, path.join(privateFiles, file.path), FILE_LIMIT, file)
    check()
    for (const file of files) { const value = stable(path.join(privateFiles, file.path), FILE_LIMIT); need(hasExpectedFileMode(value.mode, 0o444) && value.raw.length === file.bytes && hash(value.raw) === file.sha256, "report_changed") }
    const record: ReportRecord = { schema: "killstata_report", version: 1, id, workspaceId: path.basename(w.root), deliveryId, threadId: source.value.threadId, createdAt: Date.now(), rendererFingerprint, options, models, files, notice: NOTICE, ...(arF ? { resultKind: "arci" } : {}) }
    validRecord(w, id, record); const recordRaw = Buffer.from(JSON.stringify(record) + "\n"); need(recordRaw.length <= META_LIMIT)
    const recordPath = path.join(privateRoot, "manifest.json"); directories(privateRoot); writeFileSync(recordPath, recordRaw, { flag: "wx", mode: 0o600 }); need(stable(recordPath, META_LIMIT).raw.equals(recordRaw), "report_changed")
    check(); directories(root); linkSync(recordPath, path.join(root, id + ".json"))
    if (runtimeDir) try { safeRmSync(runtimeDir, { recursive: true, force: true }) } catch {}
    return record
  } catch (error) { if (error instanceof ReportsError) throw error; throw new ReportsError("report_io") }
}

export function readReport(w: WorkspacePaths, id: string): ReportRecord | EvidenceMatrixReportRecord | null {
  return guard(() => {
    workspace(w)
    need(typeof id === "string" && UUID.test(id))
    const root = path.join(w.root, "reports")
    if (optional(root)) {
      directories(root)
      const file = path.join(root, id + ".json")
      if (optional(file)) return validRecord(w, id, json(stable(file, META_LIMIT).raw))
    }
    const matrixRoot = path.join(w.root, "evidence-matrix-reports")
    if (optional(matrixRoot)) {
      directories(matrixRoot)
      const file = path.join(matrixRoot, id + ".json")
      if (optional(file)) return validMatrixRecord(w, id, json(stable(file, META_LIMIT).raw))
    }
    return null
  })
}
export function listReports(w: WorkspacePaths, deliveryId: string): ReportRecord[] {
  return guard(() => { workspace(w); need(typeof deliveryId === "string" && UUID.test(deliveryId)); const root = path.join(w.root, "reports"); if (!optional(root)) return []; directories(root); return readdirSync(root).filter(name => name.endsWith(".json") && UUID.test(name.slice(0, -5))).map(name => readReport(w, name.slice(0, -5))!).filter((record): record is ReportRecord => !("kind" in record) && record.deliveryId === deliveryId).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)) })
}
export function readReportFile(w: WorkspacePaths, id: string, name: string): { record: ReportRecord | EvidenceMatrixReportRecord; raw: Buffer } {
  return guard(() => {
    need((REPORT_FILE_NAMES as readonly string[]).includes(name) || name === "confidence-set.svg")
    const record = readReport(w, id); need(record, "report_missing")
    const file = record.files.find(file => file.path === name); need(file, "report_missing")
    const baseDir = "kind" in record && record.kind === "evidence_matrix" ? "evidence-matrix-reports" : "reports"
    const value = stable(path.join(w.root, baseDir, id, "files", name), FILE_LIMIT)
    need(value.raw.length === file.bytes && hash(value.raw) === file.sha256, "report_changed")
    return { record, raw: value.raw }
  })
}
/** 仅UI选择摘要；不会替代导出入口的严格结果reader或授予来源认证。 */
export function listReportCandidates(w: WorkspacePaths, deliveryId: string): ReportRequest["models"] {
  return guard(() => {
    const source = published(w, deliveryId), models: ReportRequest["models"] = [], arF = source.value.environment?.ar_f != null
    for (const file of source.value.files) {
      if (file.role !== undefined && file.role !== "result" || !file.path.toLowerCase().endsWith(".json")) continue
      const value = stable(path.join(source.root, file.path), MODEL_LIMIT); need(value.raw.length === file.size && hash(value.raw) === file.sha256, "report_changed")
      let summary; try { summary = summarize(null, new TextDecoder("utf-8", { fatal: true }).decode(value.raw)) } catch { continue }
      if (!summary || Boolean(summary.arF) !== arF || arF && (source.value.ledger?.mainResult !== file.path || source.value.ledger?.managed?.mainResult !== file.path)) continue
      models.push({ path: file.path, label: summary.label ?? (arF ? "AR-F 主置信集" : path.basename(file.path)), role: source.value.ledger?.mainResult === file.path ? "main" : "exploratory" })
    }
    need(stable(source.file, META_LIMIT).stamp === source.before.stamp, "report_changed")
    return models
  })
}

const STATA_DATA_EXTS = new Set([".xlsx", ".xls", ".xlsm", ".csv", ".tsv", ".dta", ".sav", ".zsav", ".parquet", ".pq"])
const cleanStataComment = (raw: string): string =>
  raw
    .replace(/(?:\/Users|\/home|\/tmp|\/var|\/private|[A-Za-z]:\\)[^\s"'`]+/g, "<path>")
    .replace(/[\r\n\0\x01-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
const cleanStataToken = (raw: string): string => {
  const scrubbed = raw.replace(/(?:\/Users|\/home|\/tmp|\/var|\/private|[A-Za-z]:[\\/])[^\s"'`;$]*/g, "var_path")
  const s = scrubbed.replace(/[\x00-\x1f\x7f"'`;$\\]/g, "").trim()
  return s.replace(/\s+/g, "_")
}
const cleanStataFileName = (raw: string): string =>
  path.posix.basename(raw.replaceAll("\\", "/")).replace(/[\x00-\x1f\x7f"'`;$\\]/g, "").trim()

function pickPrimaryDataInput(inputs: Array<{ path?: string }>, entrypointCode?: string): string | null {
  const candidates = inputs
    .map((x) => (typeof x.path === "string" ? x.path : ""))
    .filter((p) => p && !p.startsWith(".ks-meta/") && STATA_DATA_EXTS.has(path.posix.extname(p).toLowerCase()))
  if (candidates.length === 0) return null
  if (candidates.length === 1) return candidates[0]!
  if (entrypointCode) {
    const mentioned = candidates.filter((name) => entrypointCode.includes(path.posix.basename(name)) || entrypointCode.includes(name))
    if (mentioned.length === 1) return mentioned[0]!
    if (mentioned.length > 1) return mentioned[0]!
  }
  return candidates[0]!
}

function buildStataDoContent(
  w: WorkspacePaths,
  spec: MainSpec,
  opts: {
    title?: string
    methodKind?: string | null
    inputs?: Array<{ path?: string }>
    mainResultDoc?: Record<string, any> | null
    entrypointCode?: string
  },
): string {
  const methodKind = opts.methodKind ?? inferMethodKind(spec) ?? (spec.fixedEffects.length > 0 ? "panel_fe" : "ols")
  const dep = cleanStataToken(spec.dependent) || "y"
  const exps = spec.explanatory.map(cleanStataToken).filter(Boolean)
  const ctrls = spec.controls.map(cleanStataToken).filter(Boolean)
  const fes = spec.fixedEffects.map(cleanStataToken).filter(Boolean)
  const clusters = spec.clusterBy.map(cleanStataToken).filter(Boolean)
  const vce = clusters.length ? `vce(cluster ${clusters.join(" ")})` : "vce(robust)"
  const rhs = [...exps, ...ctrls].join(" ")
  const doc = opts.mainResultDoc ?? null

  const lines: string[] = [
    "* ============================================================================",
    "* 随附参考脚本，未在 Stata 中运行",
    "* 生成工具：Kausal",
    ...(opts.title ? [`* 研究标题：${cleanStataComment(opts.title)}`] : []),
    `* 估计方法：${cleanStataComment(methodKind)}`,
    `* 因变量：${cleanStataComment(dep)} | 核心解释变量：${cleanStataComment(exps.join(", ") || "（无）")}`,
    `* 控制变量：${cleanStataComment(ctrls.join(", ") || "（无）")} | 固定效应：${cleanStataComment(fes.join(", ") || "（无）")}`,
    `* 推断口径：${cleanStataComment(spec.inference)}${clusters.length ? `（聚类：${cleanStataComment(clusters.join(", "))}）` : ""}`,
    `* 样本范围：${cleanStataComment(spec.sample)}`,
    "* ============================================================================",
    "",
    "clear all",
    "set more off",
    "",
    "* 1. 加载原始输入数据（仅使用相对路径）",
  ]

  const primaryInput = pickPrimaryDataInput(opts.inputs ?? [], opts.entrypointCode)
  if (primaryInput) {
    const safeRel = !path.isAbsolute(primaryInput) && !primaryInput.split(/[\\/]/).includes("..") ? primaryInput : null
    const baseName = cleanStataFileName(primaryInput)
    const ext = path.posix.extname(baseName).toLowerCase()
    const relInput = `inputs/${baseName}`
    if (ext === ".xlsx" || ext === ".xls" || ext === ".xlsm") {
      const readMeta = (safeRel ? readSpec(w, safeRel) : undefined) ?? (baseName !== safeRel ? readSpec(w, baseName) : undefined)
      const sheetName = typeof readMeta?.sheet === "string" ? readMeta.sheet.replace(/[\x00-\x1f\x7f"`;$\\]/g, "").trim() : ""
      const sheetOpt = sheetName ? `sheet("${sheetName}") ` : ""
      lines.push(`import excel using "${relInput}", ${sheetOpt}firstrow clear`)
    } else if (ext === ".csv") {
      lines.push(`import delimited using "${relInput}", clear`)
    } else if (ext === ".tsv") {
      lines.push(`import delimited using "${relInput}", delimiter(tab) clear`)
    } else if (ext === ".dta") {
      lines.push(`use "${relInput}", clear`)
    } else {
      lines.push(`* 输入文件 ${relInput}（${ext}）请先转换为 .dta 或 .csv 后加载：`)
      lines.push(`* import delimited using "${relInput}", clear`)
    }
  } else {
    lines.push('* 请先将输入文件置于当前工作目录 inputs/ 下并加载，例如：')
    lines.push('* import delimited using "inputs/data.csv", clear')
  }

  lines.push("", "* 2. 主规格估计参考命令（请按实际数据预处理与变量命名核对）")
  if (methodKind === "staggered_did" || methodKind === "event_study") {
    const treat = cleanStataToken(typeof doc?.treatmentVar === "string" && doc.treatmentVar.trim() ? doc.treatmentVar : (exps[0] ?? "treat"))
    const entity = cleanStataToken(typeof doc?.entityVar === "string" && doc.entityVar.trim() ? doc.entityVar : (fes[0] ?? "id"))
    const time = cleanStataToken(typeof doc?.timeVar === "string" && doc.timeVar.trim() ? doc.timeVar : (fes[1] ?? "year"))
    const rel = cleanStataToken(typeof doc?.relativeTimeVar === "string" && doc.relativeTimeVar.trim() ? doc.relativeTimeVar : (exps[0] ?? "event_time"))
    const ref = typeof doc?.referencePeriod === "number" && Number.isFinite(doc.referencePeriod) ? doc.referencePeriod : -1
    const cl = cleanStataToken(typeof doc?.clusterVar === "string" && doc.clusterVar.trim() ? doc.clusterVar : (clusters[0] ?? entity))
    const covs = Array.isArray(doc?.covariates)
      ? doc.covariates.map((x: unknown) => cleanStataToken(String(x))).filter(Boolean)
      : ctrls
    const fsCovs = covs.length ? `${covs.join(" ")} ` : ""
    lines.push("* 若使用 Gardner (2022) 两阶段交错 DID，需先安装：ssc install did2s")
    lines.push(`did2s ${dep}, first_stage(${fsCovs}i.${entity} i.${time}) second_stage(ib(${ref}).${rel}) treatment(${treat}) cluster(${cl})`)
  } else if (methodKind === "iv") {
    const treat = cleanStataToken(typeof doc?.treatmentVar === "string" && doc.treatmentVar.trim() ? doc.treatmentVar : (exps[0] ?? "treat"))
    let inst: string[] = Array.isArray(doc?.instrumentVars)
      ? doc.instrumentVars.map((x: unknown) => cleanStataToken(String(x))).filter(Boolean)
      : Array.isArray(doc?.instruments)
        ? doc.instruments.map((x: unknown) => cleanStataToken(String(x))).filter(Boolean)
        : []
    if (!inst.length && typeof doc?.spec === "string") {
      const m = /\[[^~]+~\s*([^\]]+)\]/.exec(doc.spec)
      if (m) inst = m[1]!.split("+").map((s) => cleanStataToken(s)).filter(Boolean)
    }
    const instStr = inst.join(" ") || "iv_instrument"
    const exogParts = [ctrls.join(" "), fes.length ? fes.map((f) => `i.${f}`).join(" ") : ""].filter(Boolean).join(" ")
    lines.push(`ivregress 2sls ${dep}${exogParts ? ` ${exogParts}` : ""} (${treat} = ${instStr}), ${vce}`)
  } else if (methodKind === "rdd") {
    const running = cleanStataToken(typeof doc?.runningVar === "string" && doc.runningVar.trim() ? doc.runningVar : (exps[0] ?? "running_var"))
    const cutoff = typeof doc?.cutoff === "number" && Number.isFinite(doc.cutoff)
      ? doc.cutoff
      : (typeof doc?.spec?.cutoff === "number" && Number.isFinite(doc.spec.cutoff) ? doc.spec.cutoff : 0)
    lines.push("* 若使用非参数断点回归，需先安装：ssc install rdrobust")
    lines.push(`rdrobust ${dep} ${running}, c(${cutoff})${ctrls.length ? ` covs(${ctrls.join(" ")})` : ""}`)
  } else if (methodKind === "psm") {
    const treat = cleanStataToken(typeof doc?.treatmentVar === "string" && doc.treatmentVar.trim() ? doc.treatmentVar : (exps[0] ?? "treat"))
    const covs = Array.isArray(doc?.covariates) && doc.covariates.length
      ? doc.covariates.map((x: unknown) => cleanStataToken(String(x))).filter(Boolean)
      : ctrls
    lines.push("* 若使用倾向得分匹配，需先安装：ssc install psmatch2")
    lines.push(`psmatch2 ${treat}${covs.length ? ` ${covs.join(" ")}` : ""}, outcome(${dep})`)
  } else if (methodKind === "did" && typeof doc?.groupVar === "string" && doc.groupVar.trim() && typeof doc?.postVar === "string" && doc.postVar.trim()) {
    const g = cleanStataToken(doc.groupVar)
    const p = cleanStataToken(doc.postVar)
    const absorb = fes.length ? fes.join(" ") : `${g} ${p}`
    lines.push(`reghdfe ${dep} c.${g}#c.${p}${ctrls.length ? ` ${ctrls.join(" ")}` : ""}, absorb(${absorb}) ${vce}`)
  } else if (fes.length > 0) {
    lines.push("* 若未安装 reghdfe，请先执行：ssc install reghdfe && ssc install ftools")
    lines.push(`reghdfe ${dep} ${rhs}, absorb(${fes.join(" ")}) ${vce}`)
  } else {
    lines.push(`reg ${dep} ${rhs}, ${vce}`)
  }

  lines.push("")
  return lines.join("\n")
}

export function buildStataDoScript(w: WorkspacePaths, deliveryId: string): { filename: string; content: string } {
  return guard(() => {
    const source = published(w, deliveryId)
    const mainSpec = currentMainSpec(w, source.value.threadId)?.spec
    need(mainSpec, "report_spec_missing")

    let mainResultDoc: Record<string, any> | null = null
    const mainResultPath = typeof source.value.ledger?.mainResult === "string" ? source.value.ledger.mainResult : undefined
    if (mainResultPath && mainResultPath.toLowerCase().endsWith(".json")) {
      const entry = source.value.files.find((f: any) => f.path === mainResultPath)
      if (entry && (entry.role === undefined || entry.role === "result")) {
        try {
          const val = stable(path.join(source.root, mainResultPath), MODEL_LIMIT)
          if (val.raw.length === entry.size && hash(val.raw) === entry.sha256) {
            const parsed = json(val.raw)
            if (object(parsed)) mainResultDoc = parsed
          }
        } catch {}
      }
    }

    let entrypointCode: string | undefined
    const entrypointPath = typeof source.value.entrypoint === "string" ? source.value.entrypoint : undefined
    if (entrypointPath) {
      const entry = source.value.files.find((f: any) => f.path === entrypointPath)
      if (entry) {
        try {
          const val = stable(path.join(source.root, entrypointPath), FILE_LIMIT)
          if (val.raw.length === entry.size && hash(val.raw) === entry.sha256) {
            entrypointCode = new TextDecoder("utf-8", { fatal: true }).decode(val.raw)
          }
        } catch {}
      }
    }

    const inputs = Array.isArray(source.value.inputs) ? source.value.inputs : []
    const methodKind = typeof source.value.ledger?.method?.kind === "string" ? source.value.ledger.method.kind : null
    const content = buildStataDoContent(w, mainSpec, {
      title: typeof source.value.title === "string" ? source.value.title : undefined,
      methodKind,
      inputs,
      mainResultDoc,
      entrypointCode,
    })
    return { filename: `repro-${deliveryId.slice(0, 8)}.do`, content }
  })
}

export function buildStataDoForThread(w: WorkspacePaths, threadId: string): { filename: string; content: string } {
  return guard(() => {
    workspace(w)
    need(typeof threadId === "string" && UUID.test(threadId))
    const mainSpec = currentMainSpec(w, threadId)?.spec
    need(mainSpec, "report_spec_missing")
    const latest = listDeliveries(w).find((d) => d.threadId === threadId)
    if (latest) return buildStataDoScript(w, latest.id)

    let workspaceInputs: Array<{ path: string }> = []
    try {
      directories(w.inputs)
      workspaceInputs = readdirSync(w.inputs, { withFileTypes: true })
        .filter((e) => !e.name.startsWith(".") && !e.isSymbolicLink() && e.isFile())
        .map((e) => ({ path: e.name }))
    } catch {}
    const content = buildStataDoContent(w, mainSpec, {
      inputs: workspaceInputs,
    })
    return { filename: `repro-${threadId.slice(0, 8)}.do`, content }
  })
}
