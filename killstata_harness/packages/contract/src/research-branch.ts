import type { ExecutionBinding, MainSpec, QuestionCard, WorkspaceInfo } from "./index"

/** 创建动作只复制研究事实；不把父决定改成child批准。 */
export type ResearchBranchRequest = {
  clientActionId: string
  expectedResultSHA256: string
  expectedBasisSHA256: string
  name: string
}
export type ResearchBranchSource = {
  workspaceId: string; threadId: string; turnId: string; runId: string
  specId: string; specRevision: 1; resultSHA256: string
}
/** 原运行的事实摘要；未知环境保留unknown，不代表child已获批准或缓存有效。 */
export type ResearchBranchBasis = {
  schema: "killstata_branch_basis"; version: 1; source: ResearchBranchSource; spec: MainSpec
  decision: { id: string; at: number; sha256: string; binding: ExecutionBinding; answers: { interactionId: string; receivedSHA256: string; outcome: string }[]; answerEvidence: "recorded" | "unknown" }
  inputs: { name: string; inputName: string; sha256: string; bytes: number; confirmation: { sha256: string; bytes: number } | null; effectiveReadSHA256: string }[]
  processing: { planHash: string; previewDigest: string; previewSHA256: string; prefixHashes: string[]; finalProof: Record<string, unknown> }
  code: { digest: string; files: { path: string; sha256: string; bytes: number }[] }
  product: { digest: string; contextDigest: string; baseInstructionsSHA256: string; developerInstructionsSHA256: string; conventionsSHA256: string }
  environment: { declared: Record<string, string>; previewPythonSHA256: string; platform: null; effectiveEnv: null; cacheReusable: false }
  artifacts: { path: string; sha256: string; bytes: number }[]
  sourceFiles: { path: string; sha256: string; bytes: number; mode: number }[]
}
export type ResearchBranchPreview = { basis: ResearchBranchBasis; basisSHA256: string; card: QuestionCard }
export type ResearchBranchCandidate = {
  runId: string; turnId: string; specId: string; resultSHA256: string
  dependent: string; explanatory: string[]; controls: string[]; fixedEffects: string[]; clusterBy: string[]
  nobs: number; eligible: boolean; reason: string | null
}
export type ResearchBranchCandidates = { runs: ResearchBranchCandidate[]; nextOffset: number | null; unavailable: number }
export type ResearchBranchRecord = {
  schema: "killstata_research_branch"; version: 1
  branchId: string; clientActionId: string; createdAt: number
  source: ResearchBranchSource
  child: { workspace: WorkspaceInfo; threadId: string }
  basisSHA256: string; copySHA256: string; templateEquivalent: boolean
  creationGrantsExecution: false
}
export type ResearchBranchHistoryEntry = {
  clientActionId: string; at: number; name: string; expectedResultSHA256: string; expectedBasisSHA256: string
  status: "created" | "creating" | "failed" | "incomplete" | "unavailable"
  record: ResearchBranchRecord | null
  error: { code: string; message: string } | null
}
export type ResearchBranchHistory = { entries: ResearchBranchHistoryEntry[]; nextOffset: number | null }
export type ResearchBranchOrigin = { record: ResearchBranchRecord; preview: ResearchBranchPreview }

/** 只比较明确选择的固定运行；不选择“最新结果”，不签发批准或科学认证。 */
export type ResearchBranchComparisonData = {
  changes: { field: string; parent: string; child: string }[]
  sample: {
    status: "matched" | "changed" | "not_comparable"
    parentPhysical: number; childPhysical: number; parentNobs: number; childNobs: number
    intersection: number | null; parentOnly: number | null; childOnly: number | null
    sameOrder: boolean | null; reason: string | null
  }
  coefficients: {
    name: string
    parent: { estimate: number; standardError: number | null; ciLow: number | null; ciHigh: number | null } | null
    child: { estimate: number; standardError: number | null; ciLow: number | null; ciHigh: number | null } | null
    estimateDelta: number | null
  }[]
  inference: { comparable: boolean; reasons: string[] }
}
export type ResearchBranchComparisonRequest = { expectedBasisSHA256: string; runId: string; expectedResultSHA256: string }
export type ResearchBranchComparison = {
  schema: "killstata_branch_comparison"; version: 1; branchId: string; basisSHA256: string
  parent: ResearchBranchSource
  childScope: { workspaceId: string; threadId: string }
  selection: { runId: string; expectedResultSHA256: string }
  status: "completed" | "incomplete"
  child: ResearchBranchSource | null
  comparison: ResearchBranchComparisonData | null
  message: string | null
}
