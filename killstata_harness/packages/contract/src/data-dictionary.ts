// 数据语义是有来源的声明；未知值不构成确认，不授予数据处理权限。
import type { DataProfileColumn, DataProfileFailureCode } from "./data-profile"
export type DataDictionaryRole = "entity_key" | "time" | "outcome" | "treatment" | "control" | "fixed_effect" | "cluster"
export type DataDictionaryBinding = { workspaceId: string; inputName: string; inputSHA256: string; readSpecHash: string; columns: string[] }
export type DataDictionaryValues = { meaning: string | null; unit: string | null; observationUnit: string | null; timeBasis: string | null; roles: DataDictionaryRole[] }
export type DataDictionaryColumn = DataDictionaryValues & { name: string }
export type DataDictionaryChange = { column: string; values: Partial<DataDictionaryValues> }
export type DataDictionaryRelation = {
  other: DataDictionaryBinding; columns: string[]; otherColumns: string[]
  meaning: "same_observation_unit" | "different_observation_unit" | "unknown"; note: string | null
}
/** 非空值仅表明用户声明；null、空roles和unknown关系始终保留未知。 */
export type DataDictionarySnapshot = {
  schema: "killstata_data_dictionary"; version: 1; binding: DataDictionaryBinding; revision: number
  source: "unconfirmed" | "user"; columns: DataDictionaryColumn[]; relations: DataDictionaryRelation[]; digest: string
}
/** 提案独立保存，不改变当前用户字典；只有明确接受的字段才能进入用户快照。 */
export type DataDictionaryProposal = {
  schema: "killstata_data_dictionary_proposal"; version: 1; id: string; binding: DataDictionaryBinding
  baseRevision: number; source: "model"; changes: DataDictionaryChange[]; relations?: DataDictionaryRelation[]; digest: string
}
export type DataDictionaryProposalSummary = { id: string; baseRevision: number; digest: string; columns: string[]; relationCount: number }
export type DataDictionaryProposalsResponse = {
  schema: "killstata_data_dictionary_proposals"; version: 1; binding: DataDictionaryBinding
  revision: number; dictionaryDigest: string; proposals: DataDictionaryProposalSummary[]; hasMore: boolean
}
export type DataDictionaryConsistencySeverity = "warn" | "error"
export type DataDictionaryConsistencyIssueCode =
  | "unit_possible_mixed_scale"
  | "unit_scale_mismatch"
  | "role_constant_column"
  | "role_high_missingness"
  | "role_non_numeric"
  | "role_key_invalid"
  | "time_unparsed_values"
  | "time_mixed_reporting_dates"
  | "time_basis_mismatch"
export type DataDictionaryConsistencyIssue = {
  code: DataDictionaryConsistencyIssueCode; severity: DataDictionaryConsistencySeverity
  column: string; message: string; evidence: string
}
export type DataDictionaryMemorySuggestion = {
  source: "suggested"; column: string; logicalType: DataProfileColumn["logicalType"]
  values: Partial<DataDictionaryValues>
  origin: { workspaceId: string; workspaceName: string; inputName: string; revision: number; digest: string }
}
export type DataDictionaryResponse = {
  schema: "killstata_data_dictionary_response"; version: 1; workspaceId: string; inputName: string; jobId: string
} & (
  | { status: "pending" }
  | { status: "failed"; code: DataProfileFailureCode; message: string }
  | { status: "ready"; binding: DataDictionaryBinding; dictionary: DataDictionarySnapshot; consistencyIssues?: DataDictionaryConsistencyIssue[]; suggestions?: DataDictionaryMemorySuggestion[] }
)
