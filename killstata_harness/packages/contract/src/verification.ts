// 固定样本的额外核验；逐项比较不代表研究识别成立，也不改变原结果。
export const VERIFICATION_CHECKS = ["row_permutation", "entity_relabel", "irrelevant_column", "ols_scale"] as const
export type VerificationCheck = typeof VERIFICATION_CHECKS[number]
export type VerificationStatus = "matched" | "different" | "not_comparable" | "not_applicable" | "unknown"
export type VerificationScope = "identity" | "coefficient" | "inference" | "rank" | "invariant"
export type VerificationValue = number | string | boolean | null
export type VerificationItem = {
  name: string; scope: VerificationScope; applicable: boolean | null; status: VerificationStatus
  expected: VerificationValue; observed: VerificationValue
  error: { absolute: number | null; relative: number | null } | null
  tolerance: { atol: number; rtol: number } | null; reason: string | null
}
export type VerificationDiagnostic = {
  modelId: string; runId: string; sampleSetHash: string; name: string
  statistic: number | null; df: number | null; p: number | null
  applicable: boolean | null; status: VerificationStatus; reason: string | null
  details: { rankD: number | null; rankDX: number | null; numericTerms: number; condition: number | null; threshold: number | null }
}
export type VerificationSampleProof = {
  physicalCount: number; statisticalNobs: number; orderedHash: string; setHash: string; matrixHash: string
}
export type VerificationReport = {
  schema: "killstata_verification"; version: 1; verificationId: string
  workspaceId: string; threadId: string; runId: string; resultSHA256: string; specSHA256: string
  sampleProof: VerificationSampleProof | null
  verifier: { name: "statsmodels_explicit_design"; version: 1; codeSHA256: string; libraries: { statsmodels: string; numpy: string; pandas: string; scipy: string } }
  oracle: { id: "builtin-ols-fe-v1"; version: 1; sha256: string }
  items: VerificationItem[]; diagnostics: VerificationDiagnostic[]
  executionOutcome: "completed" | "failed" | "timed_out" | "cancelled" | "resource_limit" | "not_applicable"
}
export type VerificationRequest = { expectedResultSHA256: string; checks: VerificationCheck[] }
export type VerificationRecord = { createdAt: number; reportSHA256: string; bytes: number; checks: VerificationCheck[]; report: VerificationReport }
export type VerificationSummary = {
  verificationId: string; runId: string; resultSHA256: string; createdAt: number; checks: VerificationCheck[]
  executionOutcome: VerificationReport["executionOutcome"]; counts: Record<VerificationStatus, number>
}
export type VerificationCandidate = {
  runId: string; turnId: string; specId: string; resultSHA256: string; dependent: string; explanatory: string[]
  fixedEffects: string[]; clusterBy: string[]; nobs: number; eligible: boolean; reason: string | null
}
export type VerificationCandidates = { runs: VerificationCandidate[]; nextOffset: number | null }
