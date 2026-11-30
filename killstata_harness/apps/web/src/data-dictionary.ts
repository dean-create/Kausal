import type { DataDictionaryBinding, DataDictionaryChange, DataDictionaryColumn, DataDictionaryConsistencyIssue, DataDictionaryConsistencyIssueCode, DataDictionaryMemorySuggestion, DataDictionaryProposal, DataDictionaryProposalsResponse, DataDictionaryRelation, DataDictionaryResponse, DataDictionaryRole, DataDictionaryValues, DataProfileColumn } from "../../../packages/contract/src"
import { api } from "./api"

export const dictionaryRoles: [DataDictionaryRole, string][] = [["entity_key", "实体键"], ["time", "时间"], ["outcome", "结果变量"], ["treatment", "处理变量"], ["control", "控制变量"], ["fixed_effect", "固定效应"], ["cluster", "聚类"]]
export const consistencyIssueCodes: readonly DataDictionaryConsistencyIssueCode[] = [
  "unit_possible_mixed_scale",
  "unit_scale_mismatch",
  "role_constant_column",
  "role_high_missingness",
  "role_non_numeric",
  "role_key_invalid",
  "time_unparsed_values",
  "time_mixed_reporting_dates",
  "time_basis_mismatch",
]
const logicalTypes: readonly DataProfileColumn["logicalType"][] = ["numeric", "text", "date", "bool", "other"]
const textFields = ["meaning", "unit", "observationUnit", "timeBasis"] as const
export const sameDictionaryBinding = (a: DataDictionaryBinding, b: DataDictionaryBinding) => a.workspaceId === b.workspaceId && a.inputName === b.inputName && a.inputSHA256 === b.inputSHA256 && a.readSpecHash === b.readSpecHash && a.columns.length === b.columns.length && a.columns.every((v, i) => v === b.columns[i])
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === "string")
const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const validBinding = (b: DataDictionaryBinding) => b && typeof b.workspaceId === "string" && typeof b.inputName === "string" && hash(b.inputSHA256) && hash(b.readSpecHash) && strings(b.columns) && new Set(b.columns).size === b.columns.length
const nullable = (v: unknown) => v === null || typeof v === "string"
const revision = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const validDictionaryPartialValues = (values: unknown): values is Partial<DataDictionaryValues> =>
  !!values && typeof values === "object" && !Array.isArray(values) &&
  Object.entries(values).every(([key, v]) =>
    key === "roles"
      ? Array.isArray(v) && new Set(v).size === v.length && v.every(role => dictionaryRoles.some(([r]) => r === role))
      : ["meaning", "unit", "observationUnit", "timeBasis"].includes(key) && nullable(v),
  )
const validConsistencyIssues = (issues: unknown, columns: string[]): boolean => {
  if (issues === undefined) return true
  if (!Array.isArray(issues)) return false
  return issues.every(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false
    const issue = item as DataDictionaryConsistencyIssue
    return consistencyIssueCodes.includes(issue.code) &&
      (issue.severity === "warn" || issue.severity === "error") &&
      typeof issue.column === "string" &&
      columns.includes(issue.column) &&
      typeof issue.message === "string" &&
      typeof issue.evidence === "string"
  })
}
const validSuggestions = (suggestions: unknown, columns: string[]): boolean => {
  if (suggestions === undefined) return true
  if (!Array.isArray(suggestions)) return false
  return suggestions.every(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false
    const s = item as DataDictionaryMemorySuggestion
    return s.source === "suggested" &&
      typeof s.column === "string" &&
      columns.includes(s.column) &&
      logicalTypes.includes(s.logicalType) &&
      validDictionaryPartialValues(s.values) &&
      !!s.origin && typeof s.origin === "object" && !Array.isArray(s.origin) &&
      typeof s.origin.workspaceId === "string" && s.origin.workspaceId.length > 0 &&
      typeof s.origin.workspaceName === "string" &&
      typeof s.origin.inputName === "string" && s.origin.inputName.length > 0 &&
      revision(s.origin.revision) &&
      hash(s.origin.digest)
  })
}
const validRelations = (relations: DataDictionaryRelation[], b: DataDictionaryBinding) => Array.isArray(relations) && relations.length <= 12 && relations.every(x => x && validBinding(x.other) && x.other.workspaceId === b.workspaceId && x.other.inputName !== b.inputName && strings(x.columns) && strings(x.otherColumns) && x.columns.length >= 1 && x.columns.length <= 3 && x.columns.length === x.otherColumns.length && new Set(x.columns).size === x.columns.length && new Set(x.otherColumns).size === x.otherColumns.length && x.columns.every(c => b.columns.includes(c)) && x.otherColumns.every(c => x.other.columns.includes(c)) && ["same_observation_unit", "different_observation_unit", "unknown"].includes(x.meaning) && nullable(x.note))
export function validDictionaryResponse(r: DataDictionaryResponse, workspaceId: string, inputName: string): boolean {
  if (!r || r.schema !== "killstata_data_dictionary_response" || r.version !== 1 || r.workspaceId !== workspaceId || r.inputName !== inputName || typeof r.jobId !== "string" || !r.jobId) return false
  if (r.status === "pending") return true
  if (r.status === "failed") return typeof r.message === "string" && ["profile_failed", "profile_timeout", "profile_invalid", "profile_too_large", "profile_stale"].includes(r.code)
  if (r.status !== "ready" || !validBinding(r.binding) || r.binding.workspaceId !== workspaceId || r.binding.inputName !== inputName) return false
  const d = r.dictionary
  return !!d && d.schema === "killstata_data_dictionary" && d.version === 1 && validBinding(d.binding) && sameDictionaryBinding(r.binding, d.binding) && Number.isSafeInteger(d.revision) && d.revision >= 0 && hash(d.digest) && ["unconfirmed", "user"].includes(d.source) &&
    Array.isArray(d.columns) && d.columns.length === r.binding.columns.length && d.columns.every((c, i) => c && c.name === r.binding.columns[i] && [c.meaning, c.unit, c.observationUnit, c.timeBasis].every(nullable) && Array.isArray(c.roles) && c.roles.every(role => dictionaryRoles.some(([v]) => v === role)) && new Set(c.roles).size === c.roles.length) &&
    validRelations(d.relations, r.binding) &&
    validConsistencyIssues(r.consistencyIssues, r.binding.columns) &&
    validSuggestions(r.suggestions, r.binding.columns)
}

/** 当前卡与另一表共用的有界轮询；客户端取消不代表取消后端画像。 */
export function watchDataDictionary(o: {
  workspaceId: string; inputName: string; isCurrent(): boolean
  onResponse(response: DataDictionaryResponse): void; onError(error: unknown): void
}) {
  const controller = new AbortController()
  let active = true, timer: ReturnType<typeof setTimeout> | undefined, jobId: string | undefined
  const current = () => active && o.isCurrent()
  const run = async () => {
    if (!current()) return
    try {
      const r = await api.dataDictionary(o.workspaceId, o.inputName, { jobId, signal: controller.signal })
      if (!current()) return
      if (!validDictionaryResponse(r, o.workspaceId, o.inputName) || jobId && r.jobId !== jobId) throw Error("变量说明版本已变化，请重新载入。")
      jobId = r.jobId; o.onResponse(r)
      if (r.status === "pending" && current()) timer = setTimeout(() => { timer = undefined; void run() }, 1000)
    } catch (error) { if (current()) o.onError(error) }
  }
  void run()
  return () => { active = false; controller.abort(); if (timer !== undefined) clearTimeout(timer) }
}

const uuid = (v: unknown) => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v)
export function validDictionaryProposals(r: DataDictionaryProposalsResponse, binding: DataDictionaryBinding): boolean {
  return !!r && r.schema === "killstata_data_dictionary_proposals" && r.version === 1 && validBinding(r.binding) && sameDictionaryBinding(binding, r.binding) && revision(r.revision) && hash(r.dictionaryDigest) && typeof r.hasMore === "boolean" && Array.isArray(r.proposals) && r.proposals.length <= 20 && new Set(r.proposals.map(p => p.id)).size === r.proposals.length && r.proposals.every(p => p && uuid(p.id) && revision(p.baseRevision) && hash(p.digest) && strings(p.columns) && p.columns.every(c => binding.columns.includes(c)) && revision(p.relationCount) && p.relationCount <= 12)
}
export function validDictionaryProposal(p: DataDictionaryProposal, binding: DataDictionaryBinding): boolean {
  if (!p || p.schema !== "killstata_data_dictionary_proposal" || p.version !== 1 || p.source !== "model" || !uuid(p.id) || !hash(p.digest) || !revision(p.baseRevision) || !validBinding(p.binding) || !sameDictionaryBinding(binding, p.binding) || !Array.isArray(p.changes) || p.changes.length > 20 || new Set(p.changes.map(c => c.column)).size !== p.changes.length) return false
  if (!p.changes.every(c => c && binding.columns.includes(c.column) && validDictionaryPartialValues(c.values))) return false
  if (p.relations === undefined) return true
  return validRelations(p.relations, binding)
}
/** 空选不接受；null和空roles只有明确选中才撤回对应字段。 */
export function selectedDictionaryChanges(changes: DataDictionaryChange[], selected: string[]): DataDictionaryChange[] {
  return changes.flatMap((c, i) => {
    const values = Object.fromEntries(Object.entries(c.values).filter(([key]) => selected.includes(`${i}:${key}`))) as Partial<DataDictionaryValues>
    return Object.keys(values).length ? [{ column: c.column, values }] : []
  })
}

const isEmptyText = (v: unknown): boolean => v === null || v === undefined || (typeof v === "string" && v.trim() === "")

/** 仅向“当前字典 + 当前草稿合并后仍为空”的字段填充跨研究历史建议，绝不覆盖已有填写或自动保存。 */
export function applyMemorySuggestionsToDraft(
  columns: DataDictionaryColumn[],
  draft: Record<string, Partial<DataDictionaryValues>>,
  suggestions: DataDictionaryMemorySuggestion[],
  onlyColumn?: string,
): { nextDraft: Record<string, Partial<DataDictionaryValues>>; filledFields: number; filledColumns: number } {
  const colMap = new Map(columns.map(c => [c.name, c]))
  const nextDraft: Record<string, Partial<DataDictionaryValues>> = { ...draft }
  let filledFields = 0
  const filledColSet = new Set<string>()

  for (const s of suggestions) {
    if (onlyColumn !== undefined && s.column !== onlyColumn) continue
    const base = colMap.get(s.column)
    if (!base) continue
    const existingDraft = nextDraft[s.column]
    const merged: DataDictionaryValues = {
      meaning: existingDraft?.meaning !== undefined ? existingDraft.meaning : base.meaning,
      unit: existingDraft?.unit !== undefined ? existingDraft.unit : base.unit,
      observationUnit: existingDraft?.observationUnit !== undefined ? existingDraft.observationUnit : base.observationUnit,
      timeBasis: existingDraft?.timeBasis !== undefined ? existingDraft.timeBasis : base.timeBasis,
      roles: existingDraft?.roles !== undefined ? existingDraft.roles : base.roles,
    }
    let colPatch: Partial<DataDictionaryValues> | undefined

    for (const key of textFields) {
      const suggested = s.values[key]
      if (typeof suggested !== "string" || isEmptyText(suggested)) continue
      if (!isEmptyText(merged[key])) continue
      colPatch ??= { ...(existingDraft ?? {}) }
      colPatch[key] = suggested
      merged[key] = suggested
      filledFields++
    }

    if (Array.isArray(s.values.roles) && s.values.roles.length > 0 && (!Array.isArray(merged.roles) || merged.roles.length === 0)) {
      colPatch ??= { ...(existingDraft ?? {}) }
      colPatch.roles = [...s.values.roles]
      merged.roles = [...s.values.roles]
      filledFields++
    }

    if (colPatch) {
      nextDraft[s.column] = colPatch
      filledColSet.add(s.column)
    }
  }

  return { nextDraft, filledFields, filledColumns: filledColSet.size }
}

/** 返回当前字典 + 草稿合并后仍可通过历史建议填充的列数。 */
export function countActionableMemorySuggestions(
  columns: DataDictionaryColumn[],
  draft: Record<string, Partial<DataDictionaryValues>>,
  suggestions: DataDictionaryMemorySuggestion[],
): number {
  return applyMemorySuggestionsToDraft(columns, draft, suggestions).filledColumns
}
