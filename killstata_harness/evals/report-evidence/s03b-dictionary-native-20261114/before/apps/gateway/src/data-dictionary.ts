// 数据语义的私有不可变版本；模型提案不成为用户声明，也不授予处理权限。
import { createHash, randomUUID } from "node:crypto"
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, unlinkSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import type { DataDictionaryBinding, DataDictionaryChange, DataDictionaryColumn, DataDictionaryProposal, DataDictionaryRelation, DataDictionaryRole, DataDictionarySnapshot, DataDictionaryValues } from "../../../packages/contract/src/data-dictionary"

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
function read(file: string, privateFile = true): { raw: any; document: string } | null {
  if (!directories(path.dirname(file))) return null
  let expected
  try { expected = lstatSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error }
  if (!expected.isFile() || expected.isSymbolicLink() || privateFile && (expected.mode & 0o777) !== 0o600 || expected.size > MAX_DICTIONARY_FILE_BYTES) unavailable()
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = fstatSync(fd); if (!before.isFile() || stamp(before) !== stamp(expected)) unavailable()
    const buffer = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, length)) > 0) length += n
    if (length !== before.size || stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(lstatSync(file))) unavailable()
    const document = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)); return { raw: JSON.parse(document), document }
  } finally { closeSync(fd) }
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
function unknown(b: DataDictionaryBinding) { return snapshot(b, 0, b.columns.map(name => ({ name, meaning: null, unit: null, observationUnit: null, timeBasis: null, roles: [] })), []) }
function document<T>(file: string, validate: (raw: any) => T): T | null {
  try { const stored = read(file); if (!stored) return null; const value = validate(stored.raw); if (JSON.stringify(value) + "\n" !== stored.document) unavailable(); return value } catch { return unavailable() }
}
function current(directory: string, b: DataDictionaryBinding): DataDictionarySnapshot {
  const history = path.join(directory, "revisions"); if (!directories(history)) return unknown(b)
  const revisions: number[] = []
  for (const name of readdirSync(history)) {
    const stat = lstatSync(path.join(history, name)); if (!stat.isFile() || stat.isSymbolicLink()) unavailable()
    if (/^\.dictionary-[a-f0-9-]{36}\.tmp$/.test(name)) continue
    const n = Number(name.slice(0, -5)); if (!uint(n) || n < 1 || name !== n + ".json") unavailable(); revisions.push(n)
  }
  revisions.sort((a, c) => a - c); if (!revisions.every((n, i) => n === i + 1)) unavailable()
  let result = unknown(b)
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
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); created = true
    writeFileSync(fd, data); fchmodSync(fd, 0o600); fsyncSync(fd); closeSync(fd); fd = undefined; directories(directory)
    try { linkSync(temp, file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new DataDictionaryError("dictionary_conflict"); throw error }
  } finally { if (fd !== undefined) closeSync(fd); if (created) try { unlinkSync(temp) } catch { /* 仅清理本次临时文件，不动已发布版本。 */ } }
}
function guard<T>(run: () => T): T { try { return run() } catch (error) { if (error instanceof DataDictionaryError) throw error; throw new DataDictionaryError("dictionary_unavailable") } }
function revision(value: unknown, actual: number) { if (!uint(value)) invalid(); if (value !== actual) throw new DataDictionaryError("dictionary_conflict") }

export function readDictionary(w: Workspace, source: DataDictionaryBinding): DataDictionarySnapshot {
  return guard(() => { const t = target(w, source); return current(t.directory, t.binding) })
}
export function updateDictionary(w: Workspace, source: DataDictionaryBinding, expectedRevision: number, input: DataDictionaryChange[], related?: DataDictionaryRelation[]): DataDictionarySnapshot {
  return guard(() => {
    const t = target(w, source), delta = changes(input, t.binding), prior = current(t.directory, t.binding); revision(expectedRevision, prior.revision)
    if (!uint(prior.revision + 1)) throw new DataDictionaryError("dictionary_limit")
    const columns = prior.columns.map(c => ({ ...c, ...(delta.find(d => d.column === c.name)?.values ?? {}) })), value = snapshot(t.binding, prior.revision + 1, columns, related === undefined ? prior.relations : relations(related, t.binding))
    publish(path.join(t.directory, "revisions", value.revision + ".json"), value); return value
  })
}
export function proposeDictionary(w: Workspace, source: DataDictionaryBinding, baseRevision: number, input: DataDictionaryChange[], related?: DataDictionaryRelation[]): DataDictionaryProposal {
  return guard(() => {
    const t = target(w, source), delta = changes(input, t.binding); revision(baseRevision, current(t.directory, t.binding).revision)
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
