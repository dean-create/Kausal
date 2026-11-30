// 仅解析数据请求与投影语义；owned来源、请求归属和提案发布由调用方负责。
import type { DataDictionaryChange, DataDictionaryColumn, DataDictionaryConsistencyIssue, DataDictionaryMemorySuggestion, DataDictionaryRelation, DataDictionaryRole, DataDictionarySnapshot, DataDictionaryValues } from "../../../packages/contract/src/data-dictionary"
import type { DataProfileProjection } from "../../../packages/contract/src/data-profile"
import { checkDictionaryProfileConsistency, DataDictionaryError, MAX_DICTIONARY_RELATIONS, MAX_DICTIONARY_TEXT_BYTES } from "./data-dictionary"

export const MAX_DICTIONARY_TOOL_COLUMNS = 20, MAX_DICTIONARY_MODEL_BYTES = 32 * 1024, MAX_DICTIONARY_MODEL_TEXT = 160
const freeFields = ["meaning", "unit", "observationUnit", "timeBasis"] as const
const roles: DataDictionaryRole[] = ["entity_key", "time", "outcome", "treatment", "control", "fixed_effect", "cluster"]
export type DictionaryToolRelation = { otherInputName: string; expectedInputSHA256: string; expectedReadSpecHash: string; columns: string[]; otherColumns: string[]; meaning: DataDictionaryRelation["meaning"]; note: string | null }
export type DictionaryToolRequest = { action: "read"; inputName: string; columns?: string[] } | { action: "propose"; inputName: string; expectedInputSHA256: string; expectedReadSpecHash: string; baseRevision: number; expectedDictionaryDigest: string; changes: DataDictionaryChange[]; relations?: DictionaryToolRelation[] }
type Coverage = { total: number; requested: number; included: number; omitted: number; requestedOmitted: number }
export type DictionaryModelProjection = {
  schema: "killstata_data_dictionary_projection"; version: 1; workspaceId: string; inputName: string; inputSHA256: string; readSpecHash: string; revision: number; dictionaryDigest: string; source: DataDictionarySnapshot["source"]
  columns: (DataDictionaryColumn & { sourceIndex: number })[]
  relations: { sourceIndex: number; other: { inputName: string; inputSHA256: string; readSpecHash: string }; columns: string[]; otherColumns: string[]; meaning: DataDictionaryRelation["meaning"]; note: string | null; currentness: "historical_reference" }[]
  coverage: { columns: Coverage; relations: Coverage; budgetOmitted: { columns: number; relations: number } }
  truncatedFields: { section: "columns" | "relations"; sourceIndex: number; field: string }[]; note: string
  consistencyIssues?: DataDictionaryConsistencyIssue[]
  suggestions?: DataDictionaryMemorySuggestion[]
}
const nameSchema = { type: "string", minLength: 1, maxLength: 1024 }, textSchema = { type: ["string", "null"], maxLength: 1024 }
const keysSchema = { type: "array", minItems: 1, maxItems: 3, items: nameSchema }
export const dictionaryToolSpec = {
  name: "research_dictionary", description: "读取当前数据字典或提交独立模型建议，不执行数据处理、不确认用户语义。read用inputName和可选精确columns，默认前10列；返回内容可有明确截断或省略。propose必须带读回得到的文件/读法SHA、字典revision和digest，建议仍需用户选择并保存；关系只用另一文件名与版本预期，不填写整表列名。",
  inputSchema: { type: "object", additionalProperties: false, required: ["action", "inputName"], properties: {
    action: { type: "string", enum: ["read", "propose"] }, inputName: nameSchema, columns: { type: "array", maxItems: 20, items: nameSchema },
    expectedInputSHA256: { type: "string" }, expectedReadSpecHash: { type: "string" }, baseRevision: { type: "integer", minimum: 0 }, expectedDictionaryDigest: { type: "string" },
    changes: { type: "array", maxItems: 20, items: { type: "object", additionalProperties: false, required: ["column", "values"], properties: { column: nameSchema, values: { type: "object", additionalProperties: false, properties: { ...Object.fromEntries(freeFields.map(k => [k, textSchema])), roles: { type: "array", maxItems: 7, items: { type: "string", enum: roles } } } } } } },
    relations: { type: "array", maxItems: 12, items: { type: "object", additionalProperties: false, required: ["otherInputName", "expectedInputSHA256", "expectedReadSpecHash", "columns", "otherColumns", "meaning", "note"], properties: { otherInputName: nameSchema, expectedInputSHA256: { type: "string" }, expectedReadSpecHash: { type: "string" }, columns: keysSchema, otherColumns: keysSchema, meaning: { type: "string", enum: ["same_observation_unit", "different_observation_unit", "unknown"] }, note: textSchema } } },
  } },
}
function invalid(): never { throw new DataDictionaryError("dictionary_invalid") }
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
function text(v: unknown, name = false): string { if (typeof v !== "string" || name && !v || v.includes("\0") || Buffer.from(v).toString("utf8") !== v) invalid(); if (Buffer.byteLength(v) > MAX_DICTIONARY_TEXT_BYTES) throw new DataDictionaryError("dictionary_limit"); return v }
function inputName(v: unknown): string { const s = text(v, true); if (/[\\/]/.test(s) || s === "." || s === "..") invalid(); return s }
function fields(v: unknown, required: string[], optional: string[] = []): asserts v is Record<string, any> { if (!object(v) || required.some(k => !Object.hasOwn(v, k)) || Object.keys(v).some(k => !required.includes(k) && !optional.includes(k))) invalid() }
function names(v: unknown, maximum = 20, minimum = 0): string[] { if (!Array.isArray(v) || v.length < minimum || v.length > maximum) invalid(); const result = v.map(s => text(s, true)); if (new Set(result).size !== result.length) invalid(); return result }
function values(v: unknown): Partial<DataDictionaryValues> {
  fields(v, [], [...freeFields, "roles"]); const result: Partial<DataDictionaryValues> = {}
  for (const key of freeFields) if (Object.hasOwn(v, key)) result[key] = v[key] === null ? null : text(v[key])
  if (Object.hasOwn(v, "roles")) { if (!Array.isArray(v.roles) || v.roles.length > 7 || new Set(v.roles).size !== v.roles.length || !v.roles.every((r: any) => typeof r === "string" && roles.includes(r as DataDictionaryRole))) invalid(); result.roles = [...v.roles] }
  return result
}
export function parseDictionaryToolRequest(raw: unknown): DictionaryToolRequest {
  if (!object(raw)) invalid()
  if (raw.action === "read") { fields(raw, ["action", "inputName"], ["columns"]); return { action: "read", inputName: inputName(raw.inputName), ...(Object.hasOwn(raw, "columns") ? { columns: names(raw.columns) } : {}) } }
  fields(raw, ["action", "inputName", "expectedInputSHA256", "expectedReadSpecHash", "baseRevision", "expectedDictionaryDigest", "changes"], ["relations"])
  if (raw.action !== "propose" || !sha(raw.expectedInputSHA256) || !sha(raw.expectedReadSpecHash) || !sha(raw.expectedDictionaryDigest) || !Number.isSafeInteger(raw.baseRevision) || raw.baseRevision < 0 || !Array.isArray(raw.changes) || raw.changes.length > 20) invalid()
  const seen = new Set<string>(), changes = raw.changes.map((c: unknown) => { fields(c, ["column", "values"]); const column = text(c.column, true); if (seen.has(column)) invalid(); seen.add(column); return { column, values: values(c.values) } })
  let relations: DictionaryToolRelation[] | undefined
  if (Object.hasOwn(raw, "relations")) {
    if (!Array.isArray(raw.relations) || raw.relations.length > MAX_DICTIONARY_RELATIONS) invalid()
    relations = raw.relations.map((r: unknown) => { fields(r, ["otherInputName", "expectedInputSHA256", "expectedReadSpecHash", "columns", "otherColumns", "meaning", "note"]); const columns = names(r.columns, 3, 1), otherColumns = names(r.otherColumns, 3, 1), otherInputName = inputName(r.otherInputName)
      if (!sha(r.expectedInputSHA256) || !sha(r.expectedReadSpecHash) || columns.length !== otherColumns.length || otherInputName === raw.inputName || !["same_observation_unit", "different_observation_unit", "unknown"].includes(r.meaning)) invalid()
      return { otherInputName, expectedInputSHA256: r.expectedInputSHA256, expectedReadSpecHash: r.expectedReadSpecHash, columns, otherColumns, meaning: r.meaning as DataDictionaryRelation["meaning"], note: r.note === null ? null : text(r.note) }
    })
  }
  return { action: "propose", inputName: inputName(raw.inputName), expectedInputSHA256: raw.expectedInputSHA256, expectedReadSpecHash: raw.expectedReadSpecHash, baseRevision: raw.baseRevision, expectedDictionaryDigest: raw.expectedDictionaryDigest, changes, ...(relations === undefined ? {} : { relations }) }
}
export function projectDictionaryForModel(
  snapshot: DataDictionarySnapshot,
  requested?: string[],
  context?: DataProfileProjection | { profile?: DataProfileProjection; suggestions?: DataDictionaryMemorySuggestion[] },
): DictionaryModelProjection {
  if (snapshot.schema !== "killstata_data_dictionary" || snapshot.version !== 1 || !["user", "unconfirmed"].includes(snapshot.source) || !sha(snapshot.digest) || !sha(snapshot.binding.inputSHA256) || !sha(snapshot.binding.readSpecHash)) invalid()
  const selected = requested === undefined ? snapshot.columns.slice(0, 10).map(c => c.name) : names(requested), set = new Set(selected)
  if (selected.some(n => !snapshot.binding.columns.includes(n))) invalid()
  const eligible = snapshot.relations.map((r, sourceIndex) => ({ r, sourceIndex })).filter(({ r }) => r.columns.every(n => set.has(n)))
  const coverage = (total: number, count: number, included: number): Coverage => ({ total, requested: count, included, omitted: total - included, requestedOmitted: count - included })
  const result: DictionaryModelProjection = { schema: "killstata_data_dictionary_projection", version: 1, workspaceId: snapshot.binding.workspaceId, inputName: snapshot.binding.inputName, inputSHA256: snapshot.binding.inputSHA256, readSpecHash: snapshot.binding.readSpecHash, revision: snapshot.revision, dictionaryDigest: snapshot.digest, source: snapshot.source, columns: [], relations: [], coverage: { columns: coverage(snapshot.columns.length, selected.length, 0), relations: coverage(snapshot.relations.length, eligible.length, 0), budgetOmitted: { columns: 0, relations: 0 } }, truncatedFields: [], note: "语义声明；null、空角色和unknown仍未知。关系仅历史版本引用，未经当前双方核对不得作合并依据；不授予处理权限或科学认证。" }
  const clip = (value: string | null, section: "columns" | "relations", sourceIndex: number, field: string) => { if (value === null) return null; const characters = Array.from(value); if (characters.length > 160) result.truncatedFields.push({ section, sourceIndex, field }); return characters.slice(0, 160).join("") }
  for (const name of selected) { const sourceIndex = snapshot.columns.findIndex(c => c.name === name), c = snapshot.columns[sourceIndex]; if (!c) invalid(); result.columns.push({ sourceIndex, name: c.name, meaning: clip(c.meaning, "columns", sourceIndex, "meaning"), unit: clip(c.unit, "columns", sourceIndex, "unit"), observationUnit: clip(c.observationUnit, "columns", sourceIndex, "observationUnit"), timeBasis: clip(c.timeBasis, "columns", sourceIndex, "timeBasis"), roles: [...c.roles] }) }
  for (const { r, sourceIndex } of eligible) result.relations.push({ sourceIndex, other: { inputName: r.other.inputName, inputSHA256: r.other.inputSHA256, readSpecHash: r.other.readSpecHash }, columns: [...r.columns], otherColumns: [...r.otherColumns], meaning: r.meaning, note: clip(r.note, "relations", sourceIndex, "note"), currentness: "historical_reference" })
  const profile = context && "schema" in context ? context : context?.profile
  const suggestions = context && !("schema" in context) ? context.suggestions : undefined
  if (profile) {
    const issues = checkDictionaryProfileConsistency(snapshot, profile).filter(issue => set.has(issue.column))
    if (issues.length > 0) result.consistencyIssues = issues
  }
  if (suggestions) {
    const filtered = suggestions.filter(s => s.source === "suggested" && set.has(s.column))
    if (filtered.length > 0) result.suggestions = filtered
  }
  const recount = () => { result.coverage.columns = coverage(snapshot.columns.length, selected.length, result.columns.length); result.coverage.relations = coverage(snapshot.relations.length, eligible.length, result.relations.length) }; recount()
  while (Buffer.byteLength(JSON.stringify(result)) > MAX_DICTIONARY_MODEL_BYTES) {
    if (result.suggestions?.length) {
      result.suggestions.pop()
      if (result.suggestions.length === 0) delete result.suggestions
      continue
    }
    if (result.consistencyIssues?.length) {
      result.consistencyIssues.pop()
      if (result.consistencyIssues.length === 0) delete result.consistencyIssues
      continue
    }
    const section = result.relations.length ? "relations" : "columns", removed = result[section].pop(); if (!removed) throw new DataDictionaryError("dictionary_limit")
    result.coverage.budgetOmitted[section]++; result.truncatedFields = result.truncatedFields.filter(f => f.section !== section || f.sourceIndex !== removed.sourceIndex); recount()
  }
  return result
}
