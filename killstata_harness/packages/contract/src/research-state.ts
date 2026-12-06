// 可重建的只读事实投影；字段与引用不授予执行或确认权限。
export const RESEARCH_STATE_SECTIONS = ["thread", "specs", "inputs", "results", "deliveries", "answers", "versions", "pending", "usage"] as const
export type ResearchStateSection = typeof RESEARCH_STATE_SECTIONS[number]
export type ResearchStateRequest = { action: "summary" } | { action: "read"; snapshotId: string; refId: string; expectedSHA256: string; offset?: number; limit?: number }
export type ResearchStateRef = {
  id: string; kind: ResearchStateSection; sourceId: string; threadId: string; turnId: string | null; itemId: string | null
  sha256: string; bytes: number; format: "json" | "text" | "binary"; availability: "available" | "download_only" | "unknown"
  trust: "gateway_record" | "codex_record" | "data"
}
export type ResearchStateFact = { kind: ResearchStateSection; id: string; label: string; detail: string; status: "current" | "historical" | "observed" | "unknown"; refs: string[] }
export type DataQualityGateStatus = "passed" | "warning" | "blocked"
export type DataQualityGateCheckCode = "non_zero_sample" | "model_columns_valid" | "key_uniqueness" | "excessive_sample_loss"
export type DataQualityGateCheck = {
  code: DataQualityGateCheckCode; status: DataQualityGateStatus; message: string
  details: Record<string, string | number | boolean | null | string[]>
}
export type DataQualityGateSummary = {
  schema: "killstata_data_quality_gate"; version: 1; status: DataQualityGateStatus; blocked: boolean; acknowledged: boolean
  sourceRows: number; finalRows: number; effectiveRows: number; lossFraction: number; threshold: number
  declaredKeys: string[]; checks: DataQualityGateCheck[]; warnings: string[]; blockers: string[]
}
export const RESEARCH_WORKFLOW_STAGES = ["data_audit", "spec_design", "estimation", "robustness", "delivery"] as const
export type ResearchWorkflowStage = typeof RESEARCH_WORKFLOW_STAGES[number]
export type PendingValidatorStatus = "pending" | "failed" | "warning"
export type PendingValidatorKind =
  | "read_confirmation"
  | "data_quality_gate"
  | "main_spec"
  | "method_diagnostic"
  | "handwritten_validation"
  | "oracle_verification"
  | "reproduction"
export type PendingValidator = {
  id: string
  kind: PendingValidatorKind
  label: string
  status: PendingValidatorStatus
  detail: string
  trigger?: string
  severity?: "info" | "warning" | "blocker"
}
export type DynamicHarnessContextStage = "exploration_cleaning" | "modeling_diagnostics" | "writing_tabulation"
export type DynamicHarnessTokenBudget = {
  targetMinTokens: number
  targetMaxTokens: number
  estimatedContextTokens: number
  prunedBytes: number
  totalPromptChars: number
  withinHealthyWindow: boolean
  cumulativeTokens?: number | null
}
export type DynamicHarnessActiveRecipe = {
  packageId: string
  contentHash: string
  name: string
  tags: string[]
  parameterOverrides?: Record<string, string | number | boolean>
  grantsExecution: false
}
export type DynamicHarnessSnapshot = {
  schema: "killstata_dynamic_harness"
  version: 1
  workspaceId: string
  threadId: string | null
  workflowStage: ResearchWorkflowStage
  contextStage: DynamicHarnessContextStage
  profile: "free" | "managed"
  shellAllowed: boolean
  grantsExecution: false
  skills: string[]
  basis: string[]
  rationale: string
  prunedSections: string[]
  injectedSections: string[]
  tokenBudget: DynamicHarnessTokenBudget
  pendingValidators: PendingValidator[]
  activeRecipes: DynamicHarnessActiveRecipe[]
  triggeredSignals: string[]
}
export type ResearchStateSnapshot = {
  schema: "killstata_research_state"; version: 1; workspaceId: string; threadId: string; observedTurnId: string | null
  capturedAt: number; cutoff: { sourceHash: string; historyHash: string; volatileHash: string }; snapshotId: string
  facts: ResearchStateFact[]; refs: ResearchStateRef[]
  coverage: Record<ResearchStateSection, "available" | "partial" | "unknown">; omitted: Record<ResearchStateSection, number | null>; warnings: string[]
  qualityGate?: DataQualityGateSummary | null
  workflowStage?: ResearchWorkflowStage
  dataQualityGate?: DataQualityGateSummary | null
  pendingValidators?: PendingValidator[]
}
export type ResearchStateText = {
  schema: "killstata_research_state_text"; version: 1; workspaceId: string; threadId: string; snapshotId: string; refId: string
  sha256: string; format: "json" | "text"; trust: ResearchStateRef["trust"]; text: string; offset: number; nextOffset: number | null; totalChars: number
}
