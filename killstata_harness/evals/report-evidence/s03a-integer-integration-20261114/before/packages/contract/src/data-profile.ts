// 确定性数据画像的只读投影；不确认变量语义、来源真实性或研究处理权限。
export type DataProfileJSON = null | boolean | number | string | DataProfileJSON[] | { [key: string]: DataProfileJSON }
export type DataProfileSection = "columns" | "keyCandidates" | "timeCoverage" | "suspicions"
export type DataProfileStringSummary = { total: number; included: number; omitted: number; truncated: number }
export type DataProfileValue = { type: "missing" | "number" | "bool" | "text" | "date" | "nonfinite"; value: string | number | boolean | null; truncated: boolean }
export type DataProfileColumn = {
  index: number; name: string; pandasDtype: string; logicalType: "numeric" | "text" | "date" | "bool" | "other"
  observed: number; missing: number; nonFinite: number; uniqueNonMissing: number; constant: boolean | null; leadingZeroRetainedCount: number
  readDiagnostics: {
    scope: "full_read"; naMarkers: number | null; textNumbers: number | null; trimmedWhitespace: number | null; numericCellsAsText: number | null
    unparsed: { count: number; examples: string[]; exampleSummary: DataProfileStringSummary } | null; labels: string[] | null
  }
  numeric: { n: number; min: number | null; q25: number | null; median: number | null; q75: number | null; max: number | null; mean: number | null; std: number | null } | null
  topValues: (DataProfileValue & { count: number })[]
}
export type DataProfileKey = {
  columns: string[]; origin: "explicit" | "name_candidate"; nullKeyRows: number; duplicateRows: number; duplicateExcessRows: number; distinctNonNullKeys: number
  observedUnique: boolean; fullTableUnique: boolean | null; examples: { values: DataProfileValue[]; sourcePosition: number }[]
}
export type DataProfileTime = {
  column: string; encoding: "year_integer" | "iso_date" | "datetime" | "unparsed"; parsed: number; missing: number; unparsed: number
  min: number | string | null; max: number | string | null; uniquePeriods: number; yearCounts: Record<string, number>; monthDayCounts: Record<string, number>
  entityCoverage: { column: string; entitiesObserved: number; periodsObserved: number; minEntitiesPerPeriod: number | null; maxEntitiesPerPeriod: number | null; entitiesInEveryObservedPeriod: number }[]
}
export type DataProfileSuspicion = {
  code: "mixed_reporting_dates" | "possible_mixed_scale"; column: string; evidence: string; observed: Record<string, DataProfileJSON>; ruleVersion: string
}
export type DataProfile = {
  schema: "killstata_data_profile"; version: 1; inputSHA256: string; readSpecHash: string; effectiveReadSpec: Record<string, DataProfileJSON>
  calculator: { version: string; engineVersion: string; pythonVersion: string; libraries: Record<string, string>; policy: Record<string, DataProfileJSON> }
  evidence: { computation: "owned_reader_call"; sourceAuthentication: "unverified" }
  table: { rows: number; columns: number; droppedEmptyRows: number }
  scope: { kind: "full" | "sample"; populationRows: number; observedRows: number; strategy: "all" | "evenly_spaced_v1"; positionsSha256: string }
  columns: DataProfileColumn[]; keyCandidates: DataProfileKey[]; timeCoverage: DataProfileTime[]; suspicions: DataProfileSuspicion[]
  readDiagnostics: { scope: "full_read"; confirmedByUser: boolean; fullReadRows: number; warnings: string[]; warningSummary: DataProfileStringSummary; warningOmissionReason: null | "column_selection" }
}
export type DataProfileProjection = Omit<DataProfile, DataProfileSection> & Partial<Pick<DataProfile, DataProfileSection>>
/** 文件与确认文件按实际字节绑定；readSpecHash仅ready时来自本次实际读取。 */
export type DataProfileBinding = { workspaceId: string; inputName: string; inputSHA256: string; confirmationSHA256: string | null; calculatorFingerprint: string; readSpecHash: string | null }
export type DataProfileFailureCode = "profile_failed" | "profile_timeout" | "profile_invalid" | "profile_too_large" | "profile_stale"
export type DataProfileResponse = {
  schema: "killstata_data_profile_response"; version: 1; jobId: string; binding: DataProfileBinding
} & (
  | { status: "pending" }
  | { status: "ready"; profile: DataProfileProjection }
  | { status: "failed"; code: DataProfileFailureCode; message: string }
)
