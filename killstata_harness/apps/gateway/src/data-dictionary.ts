// 数据语义的私有不可变版本；模型提案不成为用户声明，也不授予处理权限。
import { createHash, randomUUID } from "node:crypto"
import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, unlinkSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { isSecureFileStat, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_FLAGS, safeFchmodSync } from "./lib/file-safety"
import type {
  DataDictionaryBinding,
  DataDictionaryChange,
  DataDictionaryColumn,
  DataDictionaryConsistencyIssue,
  DataDictionaryMemorySuggestion,
  DataDictionaryProposal,
  DataDictionaryProposalSummary,
  DataDictionaryRelation,
  DataDictionaryRole,
  DataDictionarySnapshot,
  DataDictionaryValues,
} from "../../../packages/contract/src/data-dictionary"
import type { DataProfileColumn, DataProfileProjection } from "../../../packages/contract/src/data-profile"

type Workspace = { root: string }
export const MAX_DICTIONARY_COLUMNS = 1000, MAX_DICTIONARY_TEXT_BYTES = 1024, MAX_DICTIONARY_FILE_BYTES = 1024 * 1024, MAX_DICTIONARY_RELATIONS = 12
const fields = ["meaning", "unit", "observationUnit", "timeBasis", "roles"] as const
const roles: DataDictionaryRole[] = ["entity_key", "time", "outcome", "treatment", "control", "fixed_effect", "cluster"]
export class DataDictionaryError extends Error {
  constructor(readonly code: "dictionary_invalid" | "dictionary_conflict" | "dictionary_unavailable" | "dictionary_limit") {
    super(({ dictionary_invalid: "数据字典参数或来源绑定无效。", dictionary_conflict: "数据字典版本已变化，请刷新后保存。", dictionary_unavailable: "数据字典记录不可用，未回退旧版本。", dictionary_limit: "数据字典超过列、文本或文件大小限制。" })[code])
  }
}
function invalid(): never { throw new DataDictionaryError("dictionary_invalid") }
function unavailable(): never { throw new DataDictionaryError("dictionary_unavailable") }
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const keys = (v: Record<string, unknown>, wanted: readonly string[]) => Object.keys(v).length === wanted.length && wanted.every(k => Object.hasOwn(v, k))
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v)
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const uint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function text(value: unknown, nonempty = false): string {
  if (typeof value !== "string" || nonempty && !value || value.includes("\0") || Buffer.from(value).toString("utf8") !== value) invalid()
  if (Buffer.byteLength(value) > MAX_DICTIONARY_TEXT_BYTES) throw new DataDictionaryError("dictionary_limit")
  return value
}
function names(value: unknown, maximum = MAX_DICTIONARY_COLUMNS): string[] {
  if (!Array.isArray(value)) invalid()
  if (value.length > maximum) throw new DataDictionaryError("dictionary_limit")
  const result = value.map(v => text(v, true)); if (new Set(result).size !== result.length) invalid(); return result
}
function directories(directory: string, create = false): boolean {
  let current = path.parse(directory).root
  for (const segment of directory.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment); let stat
    try { stat = lstatSync(current) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; if (!create) return false; mkdirSync(current, { mode: 0o700 }); stat = lstatSync(current) }
    if (!stat.isDirectory() || stat.isSymbolicLink()) unavailable()
  }
  return true
}
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
function readBytes(file: string, privateFile = true, maximum = MAX_DICTIONARY_FILE_BYTES): Buffer | null {
  if (!directories(path.dirname(file))) return null
  let expected
  try { expected = lstatSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error }
  if (!isSecureFileStat(expected, privateFile ? 0o600 : null, { singleLink: false }) || expected.size > maximum) unavailable()
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    const before = fstatSync(fd); if (!before.isFile() || stamp(before) !== stamp(expected)) unavailable()
    const buffer = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, length)) > 0) length += n
    if (length !== before.size || stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(lstatSync(file))) unavailable()
    return buffer.subarray(0, length)
  } finally { closeSync(fd) }
}
function read(file: string, privateFile = true, maximum = MAX_DICTIONARY_FILE_BYTES): { raw: any; document: string } | null {
  const bytes = readBytes(file, privateFile, maximum); if (!bytes) return null
  const document = new TextDecoder("utf-8", { fatal: true }).decode(bytes); return { raw: JSON.parse(document), document }
}
function binding(value: unknown, workspaceId: string): DataDictionaryBinding {
  if (!object(value) || !keys(value, ["workspaceId", "inputName", "inputSHA256", "readSpecHash", "columns"]) || value.workspaceId !== workspaceId || !sha(value.inputSHA256) || !sha(value.readSpecHash)) invalid()
  const inputName = text(value.inputName, true); if (/[\\/]/.test(inputName) || inputName === "." || inputName === "..") invalid()
  return { workspaceId, inputName, inputSHA256: value.inputSHA256, readSpecHash: value.readSpecHash, columns: names(value.columns) }
}
function target(w: Workspace, raw: DataDictionaryBinding) {
  if (!object(w) || typeof w.root !== "string" || !path.isAbsolute(w.root) || path.resolve(w.root) !== w.root || /[\0\r\n]/.test(w.root)) invalid()
  const id = path.basename(w.root); if (!uuid(id)) invalid()
  const value = binding(raw, id), workspace = read(path.join(w.root, "workspace.json"), false)
  if (!workspace || !object(workspace.raw) || workspace.raw.id !== id) unavailable()
  return { binding: value, directory: path.join(w.root, "data-dictionaries", hash("KillStata.data-dictionary-binding.v1\0" + JSON.stringify(value))) }
}
function values(raw: unknown, full = false): Partial<DataDictionaryValues> {
  if (!object(raw) || Object.keys(raw).some(k => !(fields as readonly string[]).includes(k)) || full && !keys(raw, fields)) invalid()
  const result: Partial<DataDictionaryValues> = {}
  for (const key of fields) if (Object.hasOwn(raw, key)) {
    if (key === "roles") { if (!Array.isArray(raw.roles) || raw.roles.length > roles.length || new Set(raw.roles).size !== raw.roles.length || !raw.roles.every((r: any) => typeof r === "string" && roles.includes(r as DataDictionaryRole))) invalid(); result.roles = [...raw.roles] }
    else result[key] = raw[key] === null ? null : text(raw[key])
  }
  return result
}
function changes(raw: unknown, b: DataDictionaryBinding): DataDictionaryChange[] {
  if (!Array.isArray(raw)) invalid()
  if (raw.length > MAX_DICTIONARY_COLUMNS) throw new DataDictionaryError("dictionary_limit")
  const seen = new Set<string>()
  return raw.map(item => { if (!object(item) || !keys(item, ["column", "values"]) || typeof item.column !== "string" || !b.columns.includes(item.column) || seen.has(item.column)) invalid(); seen.add(item.column); return { column: item.column, values: values(item.values) } })
}
function relations(raw: unknown, b: DataDictionaryBinding): DataDictionaryRelation[] {
  if (!Array.isArray(raw)) invalid()
  if (raw.length > MAX_DICTIONARY_RELATIONS) throw new DataDictionaryError("dictionary_limit")
  return raw.map(item => {
    if (!object(item) || !keys(item, ["other", "columns", "otherColumns", "meaning", "note"]) || !["same_observation_unit", "different_observation_unit", "unknown"].includes(item.meaning) || typeof item.meaning !== "string") invalid()
    const other = binding(item.other, b.workspaceId), columns = names(item.columns, 3), otherColumns = names(item.otherColumns, 3)
    if (other.inputName === b.inputName || !columns.length || columns.length !== otherColumns.length || !columns.every(c => b.columns.includes(c)) || !otherColumns.every(c => other.columns.includes(c))) invalid()
    return { other, columns, otherColumns, meaning: item.meaning as DataDictionaryRelation["meaning"], note: item.note === null ? null : text(item.note) }
  })
}
function snapshot(b: DataDictionaryBinding, revision: number, columns: DataDictionaryColumn[], related: DataDictionaryRelation[]): DataDictionarySnapshot {
  const body = { schema: "killstata_data_dictionary" as const, version: 1 as const, binding: b, revision, source: revision === 0 ? "unconfirmed" as const : "user" as const, columns, relations: related }
  const value = { ...body, digest: hash("KillStata.data-dictionary.v1\0" + JSON.stringify(body)) }
  if (Buffer.byteLength(JSON.stringify(value)) + 1 > MAX_DICTIONARY_FILE_BYTES) throw new DataDictionaryError("dictionary_limit")
  return value
}
export type DataDictionaryReadOptions = { variableLabels?: Record<string, string> }
function sanitizeVariableLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const cleaned = raw.replace(/[\0\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").trim()
  if (!cleaned) return null
  if (Buffer.byteLength(cleaned, "utf8") <= MAX_DICTIONARY_TEXT_BYTES) return cleaned
  let out = ""
  for (const ch of cleaned) {
    if (Buffer.byteLength(out + ch, "utf8") > MAX_DICTIONARY_TEXT_BYTES) break
    out += ch
  }
  return out.trim() || null
}
function unknown(b: DataDictionaryBinding, options?: DataDictionaryReadOptions) {
  const labels = options?.variableLabels
  return snapshot(b, 0, b.columns.map(name => ({
    name,
    meaning: labels ? sanitizeVariableLabel(labels[name]) : null,
    unit: null,
    observationUnit: null,
    timeBasis: null,
    roles: [],
  })), [])
}
function document<T>(file: string, validate: (raw: any) => T): T | null {
  try { const stored = read(file); if (!stored) return null; const value = validate(stored.raw); if (JSON.stringify(value) + "\n" !== stored.document) unavailable(); return value } catch { return unavailable() }
}
function current(directory: string, b: DataDictionaryBinding, options?: DataDictionaryReadOptions): DataDictionarySnapshot {
  const history = path.join(directory, "revisions"); if (!directories(history)) return unknown(b, options)
  const revisions: number[] = []
  for (const name of readdirSync(history)) {
    const stat = lstatSync(path.join(history, name)); if (!stat.isFile() || stat.isSymbolicLink()) unavailable()
    if (/^\.dictionary-[a-f0-9-]{36}\.tmp$/.test(name)) continue
    const n = Number(name.slice(0, -5)); if (!uint(n) || n < 1 || name !== n + ".json") unavailable(); revisions.push(n)
  }
  revisions.sort((a, c) => a - c); if (!revisions.every((n, i) => n === i + 1)) unavailable()
  let result = unknown(b, options)
  for (const revision of revisions) result = document(path.join(history, revision + ".json"), raw => {
    if (!object(raw) || !keys(raw, ["schema", "version", "binding", "revision", "source", "columns", "relations", "digest"]) || raw.schema !== "killstata_data_dictionary" || raw.version !== 1 || raw.revision !== revision || raw.source !== "user" || !same(binding(raw.binding, b.workspaceId), b) || !Array.isArray(raw.columns) || raw.columns.length !== b.columns.length) unavailable()
    const columns = raw.columns.map((c: any, i: number) => { if (!object(c) || !keys(c, ["name", ...fields]) || c.name !== b.columns[i]) unavailable(); return { name: c.name, ...values(Object.fromEntries(fields.map(k => [k, c[k]])), true) } as DataDictionaryColumn })
    const value = snapshot(b, revision, columns, relations(raw.relations, b)); if (raw.digest !== value.digest) unavailable(); return value
  }) ?? unavailable()
  return result
}
function publish(file: string, value: unknown) {
  const data = JSON.stringify(value) + "\n"; if (Buffer.byteLength(data) > MAX_DICTIONARY_FILE_BYTES) throw new DataDictionaryError("dictionary_limit")
  const directory = path.dirname(file); directories(directory, true)
  const temp = path.join(directory, `.dictionary-${randomUUID()}.tmp`); let fd: number | undefined, created = false
  try {
    fd = openSync(temp, SAFE_WRITE_EXCL_FLAGS, 0o600); created = true
    writeFileSync(fd, data); safeFchmodSync(fd, 0o600); fsyncSync(fd); closeSync(fd); fd = undefined; directories(directory)
    try { linkSync(temp, file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new DataDictionaryError("dictionary_conflict"); throw error }
  } finally { if (fd !== undefined) closeSync(fd); if (created) try { unlinkSync(temp) } catch { /* 仅清理本次临时文件，不动已发布版本。 */ } }
}
function guard<T>(run: () => T): T { try { return run() } catch (error) { if (error instanceof DataDictionaryError) throw error; throw new DataDictionaryError("dictionary_unavailable") } }
function revision(value: unknown, actual: number) { if (!uint(value)) invalid(); if (value !== actual) throw new DataDictionaryError("dictionary_conflict") }

export function readDictionary(w: Workspace, source: DataDictionaryBinding, options?: DataDictionaryReadOptions): DataDictionarySnapshot {
  return readDictionaryWithSource(w, source, options).dictionary
}
/** 内部只读来源定位；不把磁盘路径投影给模型或Web。 */
export function readDictionaryWithSource(w: Workspace, source: DataDictionaryBinding, options?: DataDictionaryReadOptions) {
  return guard(() => { const t = target(w, source); return { dictionary: current(t.directory, t.binding, options), revisionsDirectory: path.join(t.directory, "revisions") } })
}
export function updateDictionary(w: Workspace, source: DataDictionaryBinding, expectedRevision: number, input: DataDictionaryChange[], related?: DataDictionaryRelation[], options?: DataDictionaryReadOptions): DataDictionarySnapshot {
  return guard(() => {
    const t = target(w, source), delta = changes(input, t.binding), prior = current(t.directory, t.binding, options); revision(expectedRevision, prior.revision)
    if (!uint(prior.revision + 1)) throw new DataDictionaryError("dictionary_limit")
    const columns = prior.columns.map(c => ({ ...c, ...(delta.find(d => d.column === c.name)?.values ?? {}) })), value = snapshot(t.binding, prior.revision + 1, columns, related === undefined ? prior.relations : relations(related, t.binding))
    publish(path.join(t.directory, "revisions", value.revision + ".json"), value); return value
  })
}
export function proposeDictionary(w: Workspace, source: DataDictionaryBinding, baseRevision: number, input: DataDictionaryChange[], related?: DataDictionaryRelation[], options?: DataDictionaryReadOptions): DataDictionaryProposal {
  return guard(() => {
    const t = target(w, source), delta = changes(input, t.binding); revision(baseRevision, current(t.directory, t.binding, options).revision)
    const body = { schema: "killstata_data_dictionary_proposal" as const, version: 1 as const, id: randomUUID(), binding: t.binding, baseRevision, source: "model" as const, changes: delta, ...(related === undefined ? {} : { relations: relations(related, t.binding) }) }
    const value = { ...body, digest: hash("KillStata.data-dictionary-proposal.v1\0" + JSON.stringify(body)) }; publish(path.join(t.directory, "proposals", value.id + ".json"), value); return value
  })
}
export function readDictionaryProposal(w: Workspace, source: DataDictionaryBinding, id: string): DataDictionaryProposal | null {
  return guard(() => {
    if (!uuid(id)) invalid(); const t = target(w, source)
    return document(path.join(t.directory, "proposals", id + ".json"), raw => {
      if (!object(raw) || !keys(raw, ["schema", "version", "id", "binding", "baseRevision", "source", "changes", ...(Object.hasOwn(raw, "relations") ? ["relations"] : []), "digest"]) || raw.schema !== "killstata_data_dictionary_proposal" || raw.version !== 1 || raw.id !== id || raw.source !== "model" || !uint(raw.baseRevision) || !same(binding(raw.binding, t.binding.workspaceId), t.binding)) unavailable()
      const body = { schema: "killstata_data_dictionary_proposal" as const, version: 1 as const, id, binding: t.binding, baseRevision: raw.baseRevision, source: "model" as const, changes: changes(raw.changes, t.binding), ...(Object.hasOwn(raw, "relations") ? { relations: relations(raw.relations, t.binding) } : {}) }
      const value = { ...body, digest: hash("KillStata.data-dictionary-proposal.v1\0" + JSON.stringify(body)) }; if (raw.digest !== value.digest) unavailable(); return value
    })
  })
}


/** UUID字典顺序，不冒称创建时间或最新；只返回本binding已完整校验的提案摘要。 */
export function listDictionaryProposals(w: Workspace, source: DataDictionaryBinding, limit = 20): { proposals: DataDictionaryProposalSummary[]; hasMore: boolean } {
  return guard(() => {
    if (!uint(limit) || limit < 1 || limit > 20) invalid()
    const t = target(w, source), directory = path.join(t.directory, "proposals"); if (!directories(directory)) return { proposals: [], hasMore: false }
    const ids: string[] = []
    for (const name of readdirSync(directory)) {
      const stat = lstatSync(path.join(directory, name)); if (!stat.isFile() || stat.isSymbolicLink()) unavailable()
      if (/^\.dictionary-[a-f0-9-]{36}\.tmp$/.test(name)) continue
      const id = name.slice(0, -5); if (!uuid(id) || name !== id + ".json") unavailable(); ids.push(id)
    }
    const proposals = ids.sort().map(id => {
      const p = readDictionaryProposal(w, t.binding, id); if (!p) unavailable()
      return { id, baseRevision: p.baseRevision, digest: p.digest, columns: p.changes.map(c => c.column), relationCount: p.relations?.length ?? 0 }
    })
    return { proposals: proposals.slice(0, limit), hasMore: proposals.length > limit }
  })
}

const MAX_MEMORY_PROFILE_BYTES = 2 * 1024 * 1024
const LOGICAL_TYPES = new Set<DataProfileColumn["logicalType"]>(["numeric", "text", "date", "bool", "other"])

export function checkDictionaryProfileConsistency(
  dictionary: DataDictionarySnapshot,
  profile: DataProfileProjection,
): DataDictionaryConsistencyIssue[] {
  const issues: DataDictionaryConsistencyIssue[] = []
  const colMap = new Map((profile.columns ?? []).map(c => [c.name, c]))
  const timeByCol = new Map((profile.timeCoverage ?? []).map(t => [t.column, t]))
  const suspicionsByCol = new Map<string, NonNullable<DataProfileProjection["suspicions"]>>()
  for (const s of profile.suspicions ?? []) {
    const list = suspicionsByCol.get(s.column) ?? []
    list.push(s)
    suspicionsByCol.set(s.column, list)
  }

  for (const col of dictionary.columns) {
    const prof = colMap.get(col.name)
    const colSuspicions = suspicionsByCol.get(col.name) ?? []
    const timeCov = timeByCol.get(col.name)

    if (col.unit) {
      if (colSuspicions.some(s => s.code === "possible_mixed_scale")) {
        issues.push({
          code: "unit_possible_mixed_scale",
          severity: "warn",
          column: col.name,
          message: `已声明单位“${col.unit}”，但数值跨越多个数量级，请核对是否存在混合量纲。`,
          evidence: "dictionary.unit+profile.suspicions:possible_mixed_scale",
        })
      }
      if (prof?.numeric && prof.numeric.n >= 20 && typeof prof.numeric.min === "number" && typeof prof.numeric.max === "number") {
        const u = col.unit.trim().toLowerCase()
        const isRatio = /^(?:比例|比重|份额|ratio|proportion|share|0[-~]1)$/i.test(u)
        const isPercent = /^(?:%|％|百分比|百分率|percent|percentage|pct)$/i.test(u)
        if (isRatio && prof.numeric.min >= 0 && prof.numeric.max > 1.5 && prof.numeric.max <= 100) {
          issues.push({
            code: "unit_scale_mismatch",
            severity: "warn",
            column: col.name,
            message: `声明单位为比例（${col.unit}），但观测最大值 ${prof.numeric.max} 超过 1，疑似百分数口径。`,
            evidence: `dictionary.unit+profile.numeric:[${prof.numeric.min},${prof.numeric.max}]`,
          })
        } else if (isPercent && prof.numeric.min >= 0 && prof.numeric.max <= 1.0) {
          issues.push({
            code: "unit_scale_mismatch",
            severity: "warn",
            column: col.name,
            message: `声明单位为百分比（${col.unit}），但全部观测值处于 [0, 1] 区间，疑似小数比例口径。`,
            evidence: `dictionary.unit+profile.numeric:[${prof.numeric.min},${prof.numeric.max}]`,
          })
        }
      }
    }

    if (col.roles.length > 0 && prof) {
      const present = prof.observed - prof.missing
      if (prof.observed > 0 && (prof.constant === true || present === 0)) {
        const critical = col.roles.some(r => ["outcome", "treatment", "entity_key", "time"].includes(r))
        issues.push({
          code: "role_constant_column",
          severity: critical ? "error" : "warn",
          column: col.name,
          message: present === 0
            ? `已声明角色（${col.roles.join("、")}），但观测样本中全部缺失。`
            : `已声明角色（${col.roles.join("、")}），但观测样本中为常量列。`,
          evidence: `dictionary.roles+profile.constant:${String(prof.constant)}`,
        })
      }
      if (prof.observed > 0 && prof.missing / prof.observed >= 0.5 && col.roles.some(r => ["entity_key", "time", "outcome", "treatment"].includes(r))) {
        issues.push({
          code: "role_high_missingness",
          severity: "warn",
          column: col.name,
          message: `核心角色列（${col.roles.join("、")}）缺失比例达 ${((prof.missing / prof.observed) * 100).toFixed(1)}%。`,
          evidence: `dictionary.roles+profile.missing:${prof.missing}/${prof.observed}`,
        })
      }
      if (col.roles.some(r => ["outcome", "treatment", "control"].includes(r)) && !["numeric", "bool"].includes(prof.logicalType)) {
        issues.push({
          code: "role_non_numeric",
          severity: "warn",
          column: col.name,
          message: `声明为建模数值角色（${col.roles.join("、")}），但画像逻辑类型为 ${prof.logicalType}。`,
          evidence: `dictionary.roles+profile.logicalType:${prof.logicalType}`,
        })
      }
      if (col.roles.includes("entity_key")) {
        const keyCandidate = (profile.keyCandidates ?? []).find(k => k.columns.length === 1 && k.columns[0] === col.name)
        if ((keyCandidate && (keyCandidate.nullKeyRows > 0 || keyCandidate.duplicateRows > 0)) || prof.missing > 0) {
          issues.push({
            code: "role_key_invalid",
            severity: "warn",
            column: col.name,
            message: "声明为 entity_key，但观测到缺失键或单列重复值（如为面板键请同时核对时间列组合唯一性）。",
            evidence: keyCandidate
              ? `dictionary.roles+profile.keyCandidates:null=${keyCandidate.nullKeyRows},dup=${keyCandidate.duplicateRows}`
              : `dictionary.roles+profile.missing:${prof.missing}`,
          })
        }
      }
    }

    if (col.roles.includes("time") && timeCov && (timeCov.encoding === "unparsed" || timeCov.unparsed > 0)) {
      issues.push({
        code: "time_unparsed_values",
        severity: "warn",
        column: col.name,
        message: `声明为时间列，但存在 ${timeCov.unparsed} 条未解析时间值（encoding=${timeCov.encoding}）。`,
        evidence: `dictionary.roles+profile.timeCoverage:${timeCov.encoding}`,
      })
    }
    if ((col.timeBasis || col.roles.includes("time")) && colSuspicions.some(s => s.code === "mixed_reporting_dates")) {
      issues.push({
        code: "time_mixed_reporting_dates",
        severity: "warn",
        column: col.name,
        message: "时间列观测到多个报告月日，请核对是否混有不同报告期。",
        evidence: "dictionary.timeBasis+profile.suspicions:mixed_reporting_dates",
      })
    }
    if (col.timeBasis && timeCov && timeCov.parsed > 0) {
      const tb = col.timeBasis.trim().toLowerCase()
      const isAnnual = /^(?:year|yearly|annual|年度|按年|年)$/i.test(tb) || (tb.includes("年") && !/(?:季|月|周|日|天|quarter|month|week|day)/i.test(tb))
      const isSubAnnual = /(?:quarter|month|week|day|daily|monthly|quarterly|季度|按季|月度|按月|周|日度|按日|高频)/i.test(tb)
      if (isAnnual && ["iso_date", "datetime"].includes(timeCov.encoding) && Object.keys(timeCov.monthDayCounts).length > 1) {
        issues.push({
          code: "time_basis_mismatch",
          severity: "warn",
          column: col.name,
          message: `声明时间口径为年度（${col.timeBasis}），但日期观测到多个不同月日。`,
          evidence: `dictionary.timeBasis+profile.timeCoverage:${timeCov.encoding}`,
        })
      } else if (isSubAnnual && timeCov.encoding === "year_integer") {
        issues.push({
          code: "time_basis_mismatch",
          severity: "warn",
          column: col.name,
          message: `声明时间口径为亚年度（${col.timeBasis}），但列观测仅为整年编码（year_integer）。`,
          evidence: "dictionary.timeBasis+profile.timeCoverage:year_integer",
        })
      }
    }
  }

  return issues
}

function loadProfileLogicalTypes(wsRoot: string, wsId: string): Map<string, DataProfileColumn["logicalType"]> {
  const index = new Map<string, DataProfileColumn["logicalType"]>()
  try {
    const receiptsDir = path.join(wsRoot, "codex-home", "harness-data-profiles")
    if (!directories(receiptsDir)) return index
    for (const name of readdirSync(receiptsDir)) {
      if (!name.endsWith(".json")) continue
      try {
        const receipt = read(path.join(receiptsDir, name), true, 65536)
        if (!receipt || JSON.stringify(receipt.raw) + "\n" !== receipt.document) continue
        const r = receipt.raw
        if (!object(r) || r.schema !== "killstata_data_profile_receipt" || r.version !== 1 || !uuid(r.jobId) || !sha(r.sha256) || !uint(r.bytes) || r.bytes > MAX_MEMORY_PROFILE_BYTES) continue
        if (!object(r.binding) || r.binding.workspaceId !== wsId || !sha(r.binding.inputSHA256) || !sha(r.binding.readSpecHash)) continue
        const profileBytes = readBytes(path.join(wsRoot, "repro", "data-profiles", r.jobId, "profile.json"), false, MAX_MEMORY_PROFILE_BYTES)
        if (!profileBytes || profileBytes.length !== r.bytes || createHash("sha256").update(profileBytes).digest("hex") !== r.sha256) continue
        const profile = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(profileBytes))
        if (!object(profile) || profile.schema !== "killstata_data_profile" || profile.version !== 2 || profile.inputSHA256 !== r.binding.inputSHA256 || profile.readSpecHash !== r.binding.readSpecHash || !Array.isArray(profile.columns)) continue
        for (const col of profile.columns) {
          if (object(col) && typeof col.name === "string" && LOGICAL_TYPES.has(col.logicalType)) {
            index.set(JSON.stringify([r.binding.inputSHA256, r.binding.readSpecHash, col.name]), col.logicalType)
          }
        }
      } catch { /* 跳过损坏或越界历史画像记录 */ }
    }
  } catch { /* 跳过不可读画像目录 */ }
  return index
}

function readVerifiedHighestUserRevision(dictDir: string, wsId: string): DataDictionarySnapshot | null {
  try {
    const history = path.join(dictDir, "revisions")
    if (!directories(history)) return null
    const revisions: number[] = []
    for (const name of readdirSync(history)) {
      const stat = lstatSync(path.join(history, name))
      if (!stat.isFile() || stat.isSymbolicLink()) return null
      if (/^\.dictionary-[a-f0-9-]{36}\.tmp$/.test(name)) continue
      const n = Number(name.slice(0, -5))
      if (!uint(n) || n < 1 || name !== n + ".json") return null
      revisions.push(n)
    }
    if (!revisions.length) return null
    revisions.sort((a, c) => a - c)
    if (!revisions.every((n, i) => n === i + 1)) return null
    let result: DataDictionarySnapshot | null = null
    let bound: DataDictionaryBinding | null = null
    for (const rev of revisions) {
      const value = document(path.join(history, rev + ".json"), raw => {
        if (!object(raw) || !keys(raw, ["schema", "version", "binding", "revision", "source", "columns", "relations", "digest"]) || raw.schema !== "killstata_data_dictionary" || raw.version !== 1 || raw.revision !== rev || raw.source !== "user") unavailable()
        const b = binding(raw.binding, wsId)
        if (!bound) bound = b
        else if (!same(bound, b)) unavailable()
        if (!Array.isArray(raw.columns) || raw.columns.length !== b.columns.length) unavailable()
        const cols = raw.columns.map((c: any, i: number) => {
          if (!object(c) || !keys(c, ["name", ...fields]) || c.name !== b.columns[i]) unavailable()
          return { name: c.name, ...values(Object.fromEntries(fields.map(k => [k, c[k]])), true) } as DataDictionaryColumn
        })
        const snap = snapshot(b, rev, cols, relations(raw.relations, b))
        if (raw.digest !== snap.digest) unavailable()
        return snap
      })
      if (!value) return null
      result = value
    }
    return result
  } catch {
    return null
  }
}

export function suggestDictionaryFromMemory(
  w: Workspace,
  source: DataDictionaryBinding,
  columns: Pick<DataProfileColumn, "name" | "logicalType">[],
  options?: { workspaces?: { id: string; name?: string; root: string; createdAt?: number }[]; maxWorkspaces?: number; maxSuggestions?: number },
): DataDictionaryMemorySuggestion[] {
  const checked = target(w, source)
  const active = readDictionary(w, checked.binding)
  const activeColMap = new Map(active.columns.map(c => [c.name, c]))
  const targetCols = new Map(columns.map(c => [c.name, c.logicalType]))
  const currentWsId = checked.binding.workspaceId
  const maxWorkspaces = options?.maxWorkspaces ?? 50
  const maxSuggestions = options?.maxSuggestions ?? 50

  type WsCandidate = { id: string; name: string; root: string; createdAt: number; isCurrent: boolean }
  const wsList: WsCandidate[] = []
  const seenWs = new Set<string>()
  const addWs = (wsRoot: string, expectedId: string, fallbackName?: string, fallbackCreatedAt?: number) => {
    if (seenWs.has(expectedId) || !uuid(expectedId)) return
    try {
      const wsMeta = read(path.join(wsRoot, "workspace.json"), false)
      if (!wsMeta || !object(wsMeta.raw) || wsMeta.raw.id !== expectedId) return
      seenWs.add(expectedId)
      wsList.push({
        id: expectedId,
        name: typeof wsMeta.raw.name === "string" && wsMeta.raw.name ? wsMeta.raw.name : (fallbackName ?? expectedId),
        root: wsRoot,
        createdAt: typeof wsMeta.raw.createdAt === "number" && Number.isFinite(wsMeta.raw.createdAt) ? wsMeta.raw.createdAt : (fallbackCreatedAt ?? 0),
        isCurrent: expectedId === currentWsId,
      })
    } catch { /* 跳过无效历史工作区 */ }
  }

  addWs(w.root, currentWsId)
  if (options?.workspaces) {
    for (const ws of options.workspaces) addWs(ws.root, ws.id, ws.name, ws.createdAt)
  } else {
    const parent = path.dirname(w.root)
    if (path.basename(parent) === "workspaces" && directories(parent)) {
      for (const entry of readdirSync(parent)) {
        if (!uuid(entry)) continue
        const wsRoot = path.join(parent, entry)
        try {
          const st = lstatSync(wsRoot)
          if (st.isDirectory() && !st.isSymbolicLink()) addWs(wsRoot, entry)
        } catch { /* skip */ }
      }
    }
  }

  wsList.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt
    return a.id.localeCompare(b.id)
  })

  type RankedSuggestion = DataDictionaryMemorySuggestion & {
    _rank: { sameWs: number; sameInput: number; createdAt: number; revision: number }
  }
  const candidates: RankedSuggestion[] = []

  for (const ws of wsList.slice(0, maxWorkspaces)) {
    const dictParent = path.join(ws.root, "data-dictionaries")
    try { if (!directories(dictParent)) continue } catch { continue }
    const logicalTypes = loadProfileLogicalTypes(ws.root, ws.id)
    if (logicalTypes.size === 0) continue

    let dictDirs: string[] = []
    try { dictDirs = readdirSync(dictParent) } catch { continue }
    for (const dirName of dictDirs) {
      const fullDir = path.join(dictParent, dirName)
      try {
        const st = lstatSync(fullDir)
        if (!st.isDirectory() || st.isSymbolicLink()) continue
      } catch { continue }

      const rev = readVerifiedHighestUserRevision(fullDir, ws.id)
      if (!rev) continue
      if (ws.isCurrent && same(rev.binding, checked.binding)) continue

      for (const priorCol of rev.columns) {
        const targetLogical = targetCols.get(priorCol.name)
        const activeCol = activeColMap.get(priorCol.name)
        if (!targetLogical || !activeCol) continue
        const priorLogical = logicalTypes.get(JSON.stringify([rev.binding.inputSHA256, rev.binding.readSpecHash, priorCol.name]))
        if (!priorLogical || priorLogical !== targetLogical) continue

        const suggestedValues: Partial<DataDictionaryValues> = {}
        if (activeCol.meaning === null && priorCol.meaning !== null && priorCol.meaning !== "") suggestedValues.meaning = priorCol.meaning
        if (activeCol.unit === null && priorCol.unit !== null && priorCol.unit !== "") suggestedValues.unit = priorCol.unit
        if (activeCol.observationUnit === null && priorCol.observationUnit !== null && priorCol.observationUnit !== "") suggestedValues.observationUnit = priorCol.observationUnit
        if (activeCol.timeBasis === null && priorCol.timeBasis !== null && priorCol.timeBasis !== "") suggestedValues.timeBasis = priorCol.timeBasis
        if (activeCol.roles.length === 0 && priorCol.roles.length > 0) suggestedValues.roles = [...priorCol.roles]

        if (Object.keys(suggestedValues).length === 0) continue

        candidates.push({
          source: "suggested",
          column: priorCol.name,
          logicalType: targetLogical,
          values: suggestedValues,
          origin: {
            workspaceId: ws.id,
            workspaceName: ws.name,
            inputName: rev.binding.inputName,
            revision: rev.revision,
            digest: rev.digest,
          },
          _rank: {
            sameWs: ws.isCurrent ? 1 : 0,
            sameInput: rev.binding.inputName === checked.binding.inputName ? 1 : 0,
            createdAt: ws.createdAt,
            revision: rev.revision,
          },
        })
      }
    }
  }

  candidates.sort((a, b) => {
    if (b._rank.sameWs !== a._rank.sameWs) return b._rank.sameWs - a._rank.sameWs
    if (b._rank.sameInput !== a._rank.sameInput) return b._rank.sameInput - a._rank.sameInput
    if (b._rank.createdAt !== a._rank.createdAt) return b._rank.createdAt - a._rank.createdAt
    if (b._rank.revision !== a._rank.revision) return b._rank.revision - a._rank.revision
    const d = a.origin.digest.localeCompare(b.origin.digest)
    return d !== 0 ? d : a.column.localeCompare(b.column)
  })

  const bestByColumn = new Map<string, DataDictionaryMemorySuggestion>()
  for (const { _rank: _, ...suggestion } of candidates) {
    if (!bestByColumn.has(suggestion.column)) {
      bestByColumn.set(suggestion.column, suggestion)
      if (bestByColumn.size >= maxSuggestions) break
    }
  }
  return [...bestByColumn.values()]
}
