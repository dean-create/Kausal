// 确定性数据画像的只读投影；不确认变量语义、来源真实性或研究处理权限。
export type DataProfileJSON = null | boolean | number | string | DataProfileJSON[] | { [key: string]: DataProfileJSON }
export type DataProfileSection = "columns" | "keyCandidates" | "timeCoverage" | "suspicions"
export type DataProfileStringSummary = { total: number; included: number; omitted: number; truncated: number }
export type DataProfileValue = { type: "missing" | "number" | "integer" | "bool" | "text" | "date" | "nonfinite"; value: string | number | boolean | null; truncated: boolean }
export type DataProfilePrecision = { count: number; reasons: ("integer_out_of_int64" | "float64_precision_loss" | "float64_underflow")[] }
export type DataProfileColumn = {
  index: number; name: string; pandasDtype: string; logicalType: "numeric" | "text" | "date" | "bool" | "other"
  observed: number; missing: number; nonFinite: number; uniqueNonMissing: number; constant: boolean | null; leadingZeroRetainedCount: number
  readDiagnostics: {
    scope: "full_read"; precisionPreservedAsText: DataProfilePrecision | null; naMarkers: number | null; textNumbers: number | null; trimmedWhitespace: number | null; numericCellsAsText: number | null
    unparsed: { count: number; examples: string[]; exampleSummary: DataProfileStringSummary } | null; labels: string[] | null
  }
  numeric: { arithmetic: "float64"; n: number; min: number | string | null; q25: number | null; median: number | null; q75: number | null; max: number | string | null; mean: number | null; std: number | null } | null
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
export type DataProfileSuspicionCode =
  | "mixed_reporting_dates"
  | "possible_mixed_scale"
  | "numeric_sentinel_codes"
  | "extreme_outliers"
  | "panel_time_gap"
  | "constant_or_near_constant"
  | "entity_id_drift"
export type DataProfileSuspicion = {
  code: DataProfileSuspicionCode; column: string; evidence: string; observed: Record<string, DataProfileJSON>; ruleVersion: string
}
export type DataProfileStaggeredTreatment = {
  treatmentColumn: string
  entityColumn: string
  timeColumn: string
  cohortCount: number
  treatedUnits: number
  neverTreatedUnits: number
  cohorts: (string | number)[]
}
export type DataProfileClusterCandidate = {
  column: string
  distinctCount: number
}
export type DataProfileDependentCandidate = {
  column: string
  isBinary: boolean
  nonNegative: boolean
  zeroShare: number
  zeroInflated: boolean
  leftCensoredAtZero: boolean
}
export type DataProfileCollinearPair = {
  colA: string
  colB: string
  r: number
}
export type DataProfileDynamicTraits = {
  staggeredTreatment?: DataProfileStaggeredTreatment | null
  clusterCandidates?: DataProfileClusterCandidate[]
  dependentCandidates?: DataProfileDependentCandidate[]
  collinearPairs?: DataProfileCollinearPair[]
}
export type DataProfile = {
  schema: "killstata_data_profile"; version: 2; inputSHA256: string; readSpecHash: string; effectiveReadSpec: Record<string, DataProfileJSON>
  calculator: { version: string; engineVersion: string; pythonVersion: string; libraries: Record<string, string>; policy: Record<string, DataProfileJSON> }
  evidence: { computation: "owned_reader_call"; sourceAuthentication: "unverified" }
  table: { rows: number; columns: number; droppedEmptyRows: number }
  scope: { kind: "full" | "sample"; populationRows: number; observedRows: number; strategy: "all" | "evenly_spaced_v1"; positionsSha256: string }
  columns: DataProfileColumn[]; keyCandidates: DataProfileKey[]; timeCoverage: DataProfileTime[]; suspicions: DataProfileSuspicion[]
  format?: string
  encoding?: string | null
  hasValueLabels?: boolean
  variableLabels?: Record<string, string>
  valueLabels?: Record<string, Record<string, string>>
  duckdbBacked?: boolean
  dynamicTraits?: DataProfileDynamicTraits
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

/** 仅接受Int64范围内、超过JS安全整数且无另一种拼写的十进制整数。 */
export function isDataProfileInteger(value: unknown): value is string {
  if (typeof value !== "string" || !/^-?[1-9]\d{0,18}$/.test(value)) return false
  const n = BigInt(value), safe = BigInt(Number.MAX_SAFE_INTEGER)
  return n >= -9223372036854775808n && n <= 9223372036854775807n && (n < -safe || n > safe)
}
export function isDataProfileObservedNumber(value: unknown): boolean {
  return value === null || isDataProfileInteger(value) || typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value) || value < -9223372036854775808 || value >= 9223372036854775808)
}
export function isDataProfileValue(value: unknown): value is DataProfileValue {
  if (!value || typeof value !== "object") return false
  const v = value as DataProfileValue
  if (typeof v.truncated !== "boolean") return false
  if (v.type === "integer") return !v.truncated && isDataProfileInteger(v.value)
  if (v.type === "number") return !v.truncated && typeof v.value === "number" && isDataProfileObservedNumber(v.value)
  if (v.type === "missing") return !v.truncated && v.value === null
  if (v.type === "bool") return !v.truncated && typeof v.value === "boolean"
  return ["text", "date", "nonfinite"].includes(v.type) && typeof v.value === "string" && v.value.length <= 160 && (v.type !== "nonfinite" || !v.truncated && ["+Infinity", "-Infinity", "NaN"].includes(v.value))
}
export function isDataProfilePrecision(value: unknown, rows: number): value is DataProfilePrecision | null {
  if (value === null) return true
  if (!value || typeof value !== "object") return false
  const v = value as DataProfilePrecision
  return Number.isSafeInteger(v.count) && v.count > 0 && v.count <= rows && Array.isArray(v.reasons) && v.reasons.length > 0 && v.reasons.length <= 3 && new Set(v.reasons).size === v.reasons.length && v.reasons.every(r => ["integer_out_of_int64", "float64_precision_loss", "float64_underflow"].includes(r))
}
