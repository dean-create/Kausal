// Gateway 与 Web 之间的公共契约。对话内容以 Codex 为准，这里只定义投影。
import type { ExecutionBinding, ExecutionPlan } from "./execution-plan"
export type { DiagnosticsCoverage, DiagnosticsVersions, DiagnosticsCandidateCode, DiagnosticsCandidate, DiagnosticsObservations, DiagnosticsObserved, DiagnosticsCoverageMap, DiagnosticsExport, DiagnosticsView, DiagnosticsExportRequest } from "./diagnostics"
export { FEOLS_ENGINE_FAMILY, isMinPackageVersion, isSupportedFeolsEngine } from "./execution-plan"
export type { FeolsEngineId, FeolsExecutionModel, ArFExecutionModel, ExecutionCodeRef, ExecutionScalar, ExecutionPredicate, ExecutionStep, ExecutionPlan, ExecutionBinding } from "./execution-plan"
export type { DataDictionaryRole, DataDictionaryBinding, DataDictionaryValues, DataDictionaryColumn, DataDictionaryChange, DataDictionaryRelation, DataDictionarySnapshot, DataDictionaryProposal, DataDictionaryProposalSummary, DataDictionaryProposalsResponse, DataDictionaryConsistencySeverity, DataDictionaryConsistencyIssueCode, DataDictionaryConsistencyIssue, DataDictionaryMemorySuggestion, DataDictionaryResponse } from "./data-dictionary"
export type { DataProfileJSON, DataProfileSection, DataProfileStringSummary, DataProfileValue, DataProfileColumn, DataProfilePrecision, DataProfileKey, DataProfileTime, DataProfileSuspicionCode, DataProfileSuspicion, DataProfileStaggeredTreatment, DataProfileClusterCandidate, DataProfileDependentCandidate, DataProfileCollinearPair, DataProfileDynamicTraits, DataProfile, DataProfileProjection, DataProfileBinding, DataProfileFailureCode, DataProfileResponse } from "./data-profile"
export { isDataProfileInteger, isDataProfileObservedNumber, isDataProfileValue, isDataProfilePrecision } from "./data-profile"
export { AR_F_REPORT_FILE_NAMES, EVIDENCE_MATRIX_SECTION_KEYS, REPORT_FILE_NAMES, REPORT_PRESETS } from "./report"
export type { EvidenceMatrix, EvidenceMatrixEntry, EvidenceMatrixEntryInput, EvidenceMatrixExportRequest, EvidenceMatrixPutRequest, EvidenceMatrixReportRecord, EvidenceMatrixSection, EvidenceMatrixSectionKey, ReportFileName, ReportOptions, ReportPreset, ReportRecord, ReportRequest, ReportRole } from "./report"
export { PORTABLE_REPRODUCTION_FILES } from "./portable-repro"
export type { PortableReproductionEnvironment, PortableReproductionRun, PortableReportRenderer, PortableReproductionManifest, PortableScriptReproductionManifest } from "./portable-repro"
export { RESEARCH_STATE_SECTIONS, RESEARCH_WORKFLOW_STAGES } from "./research-state"
export type { ResearchStateSection, ResearchStateRequest, ResearchStateRef, ResearchStateFact, DataQualityGateStatus, DataQualityGateCheckCode, DataQualityGateCheck, DataQualityGateSummary, ResearchWorkflowStage, PendingValidatorStatus, PendingValidatorKind, PendingValidator, DynamicHarnessContextStage, DynamicHarnessTokenBudget, DynamicHarnessActiveRecipe, DynamicHarnessSnapshot, ResearchStateSnapshot, ResearchStateText } from "./research-state"
export { VERIFICATION_CHECKS } from "./verification"
export type { VerificationCheck, VerificationStatus, VerificationScope, VerificationValue, VerificationItem, VerificationDiagnostic, VerificationSampleProof, VerificationReport, VerificationRequest, VerificationRecord, VerificationSummary, VerificationCandidate, VerificationCandidates } from "./verification"
export type { ResearchBranchRequest, ResearchBranchSource, ResearchBranchBasis, ResearchBranchPreview, ResearchBranchCandidate, ResearchBranchCandidates, ResearchBranchRecord, ResearchBranchHistoryEntry, ResearchBranchHistory, ResearchBranchOrigin, ResearchBranchComparisonData, ResearchBranchComparisonRequest, ResearchBranchComparison } from "./research-branch"
export type { MethodScalar, MethodParameter, MethodPackageDraft, MethodDraftRequest, MethodDraftCandidate, MethodDraftPreview, MethodScaffoldRequest, MethodDraftScaffoldResult, MethodPackageSaveRequest, MethodPackageVersion, MethodPackageQualification, MethodPackageSummary, MethodPackageSelection, MethodPackageSelectionRequest, MethodMaterialization, ResearchMethodsRequest, ResearchMethodsSearch, ResearchMethodsRead, MethodCheckRequest, MethodCheckRecord, MethodChecksResponse, SharedMethodBundle, MethodPackageSharePreview, MethodPackageShareRequest } from "./method-package"
export type WorkspaceInfo = { id: string; name: string; createdAt: number; sourceDir?: string }
/** 上游模型协议：OpenAI Chat Completions 或 Anthropic Messages。 */
export type ModelProtocol = "openai-completions" | "anthropic-messages"
/** 内置厂商分类：官方直连或算力与聚合。 */
export type ProviderCategory = "official" | "aggregator"
/** 推理强度档位；未声明或未启用时在设置与上游配置中为 null。 */
export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "max"
/** 推理参数序列化方言。 */
export type ReasoningDialect = "none" | "deepseek" | "openai-effort" | "anthropic-adaptive" | "dashscope" | "thinking-toggle"
/** 前端提供的三档上下文窗口预设（tokens）。 */
export type ContextWindowPreset = 262144 | 524288 | 1048576
export const CONTEXT_WINDOW_PRESETS: readonly ContextWindowPreset[] = [262144, 524288, 1048576] as const
export const DEFAULT_CONTEXT_WINDOW_PRESET: ContextWindowPreset = 524288
/** 端点或配置的声明，未提供时为null；不代表已独立验证的模型能力。 */
export type ModelDeclaration = {
  contextWindow: number | null
  images: boolean | null
  maxOutputTokens?: number | null
  supportedEfforts?: ReasoningEffort[] | null
  defaultEffort?: ReasoningEffort | null
}
/** 有限合成探针的链路结果；不代表科研正确性、最大容量或远端停止计费。 */
export type CapabilityName = "text_reply" | "tool_readback" | "tool_chain" | "turn_cancel"
export type CapabilityReason = "not_checked" | "pending" | "probe_passed" | "provider_feature_unsupported" | "probe_failed" | "cancelled" | "binding_changed" | "provider_error" | "permission_denied" | "usage_unknown"
export type CapabilityCheck = { status: "verified" | "unsupported" | "unknown"; reasonCode: CapabilityReason; checkedAt: number | null; evidence: { modelRequests: number; toolReceipts: number } }
export type CapabilitySnapshot = { schema: "killstata_capability_snapshot"; version: 1; bindingId: string; revision: number; runId: string | null; updatedAt: number | null; availability: "available" | "unavailable"; checks: Record<CapabilityName, CapabilityCheck> }
export type CapabilityProbeStart = { bindingId: string; expectedRevision: number }
export type CapabilityProbeCancel = { bindingId: string; runId: string }
export type CapabilityProbeTarget = { availability: "available"; bindingId: string; providerId: string; modelId: string } | { availability: "unavailable"; reasonCode: string }
export type CapabilityProbeView = { target: CapabilityProbeTarget; snapshot: CapabilitySnapshot | null; running: boolean; activeCheck: CapabilityName | null; usage: { knownTokens: number; unknownRequests: number } | null }
export type ThreadProfile = "free" | "managed"
export type ThreadSummary = { id: string; title: string; updatedAt: number; forkedFrom?: string; profile?: ThreadProfile }
export type ForkThreadRequest = {
  lastTurnId?: string | null
  beforeTurnId?: string
  editPrompt?: string
  images?: string[]
}
export type ForkThreadResponse = {
  id: string
  editPrompt?: string
  images?: string[]
  truncatedBeforeTurn1?: boolean
}
export type WorkspaceSearchMatchKind = "workspace_name" | "thread_title" | "user_message" | "agent_message"
export type WorkspaceSearchHit = {
  workspaceId: string
  workspaceName: string
  threadId: string | null
  threadTitle: string | null
  matchKind: WorkspaceSearchMatchKind
  snippet: string
  updatedAt: number
}
export type WorkspaceSearchResponse = {
  schema: "killstata_workspace_search"
  version: 1
  query: string
  total: number
  truncated: boolean
  results: WorkspaceSearchHit[]
}
export type StructuredPreviewMergedRange = {
  ref: string
  startRow: number
  endRow: number
  startCol: number
  endCol: number
}
export type StructuredPreviewExcel = {
  schema: "killstata_structured_preview"
  version: 1
  format: "xlsx" | "xlsm" | "xls"
  untrusted: true
  readOnly: true
  sheets: string[]
  activeSheet: string
  merges: string[]
  mergedRanges: StructuredPreviewMergedRange[]
  totalRows: number
  totalCols: number
  truncated: boolean
  rows: Array<Array<string | number | boolean | null>>
}
export type StructuredPreviewDocxBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | {
      type: "table"
      threeLine: boolean
      borders: Record<string, string | null>
      totalRows: number
      totalCols: number
      truncated: boolean
      rows: string[][]
    }
export type StructuredPreviewDocx = {
  schema: "killstata_structured_preview"
  version: 1
  format: "docx"
  untrusted: true
  readOnly: true
  blocks: StructuredPreviewDocxBlock[]
  truncated: boolean
}
export type StructuredPreviewPdf = {
  schema: "killstata_structured_preview"
  version: 1
  format: "pdf"
  untrusted: true
  readOnly: true
  pageCount: number
  metadata: { title?: string; author?: string; subject?: string }
  pages: Array<{ page: number; text: string }>
  truncated: boolean
  inlineUrl: string
}
export type StructuredPreviewResponse = StructuredPreviewExcel | StructuredPreviewDocx | StructuredPreviewPdf
/** 输入文件的读取状态与编码/值标签偏好。Excel 未确认时后端拒绝开始研究。 */
export type InputReadState = { status: "profiling" | "needs_confirmation" | "confirmed" | "failed"; error?: string; warnings?: number; sheet?: string; encoding?: string; useValueLabels?: boolean }
export type InputPreviewResponse = {
  schema: "killstata_input_preview"
  version: 1
  path: string
  format: string
  encoding: string | null
  labels: "raw" | "labels"
  hasValueLabels: boolean
  duckdbBacked: boolean
  totalRows: number
  offset: number
  limit: number
  colOffset?: number
  colLimit?: number
  totalCols?: number
  sheet?: string | null
  sheets?: string[]
  columns: string[]
  variableLabels?: Record<string, string>
  rows: Record<string, unknown>[]
}
export type InputReadConfirmRequest = {
  path: string
  encoding?: string | null
  useValueLabels?: boolean
  sheet?: string
  headerRow?: number
  headerRows?: number
  nameRow?: number
  namesMode?: "row" | "combine"
  footerRows?: number
  textColumns?: string[]
  textColumnIndexes?: number[]
}
export type InputReadConfirmResponse = {
  ok: true
  path: string
  encoding?: string
  useValueLabels?: boolean
  read?: InputReadState
}
export type ReferenceAnchorItem = {
  id: string
  kind: "title" | "heading" | "paragraph" | "table" | "equation" | "definition" | "page"
  page?: number | null
  paragraphIndex?: number
  tableIndex?: number
  section?: string | null
  text: string
  rows?: string[][]
}
export type ReferenceAnchorFile = {
  path: string
  format: "pdf" | "docx"
  size: number
  sha256: string
  pageCount?: number
  paragraphCount?: number
  status: "ready" | "failed"
  error?: string
  injectionIndicatorsDetected?: boolean
  anchors: ReferenceAnchorItem[]
}
export type ReferenceAnchorsResponse = {
  schema: "killstata_reference_anchors"
  version: 1
  untrusted: true
  readOnly: true
  trust: "untrusted_reference_data"
  trustLevel?: "untrusted_reference_data"
  warning: string
  note: string
  files: ReferenceAnchorFile[]
  anchors: (ReferenceAnchorItem & { path: string; format: "pdf" | "docx" })[]
  truncated?: boolean
}
export type FileEntry = { path: string; size: number; modifiedAt: number; read?: InputReadState }
export type WorkspaceFiles = { inputs: FileEntry[]; outputs: FileEntry[]; sourceDir?: string; sourceFiles?: FileEntry[]; sourceDirs?: string[] }
export type DeliveryFile = { path: string; size: number; sha256: string; role: "result" | "code" }
export type ReproStatus = "reproduced" | "mismatch" | "failed" | "not_comparable" | "not_requested"
export type Reproduction = {
  status: ReproStatus; reason: string; entrypoint?: string; exitCode?: number | null; durationMs?: number; stderrTail?: string
  files: { path: string; result: "match" | "mismatch" | "missing" | "unchecked"; note?: string }[]
  /** 复现只说明程序能在干净目录重跑得到相同文件，不说明研究结论成立。 */
  note: string
}
export type DeliveryVerificationSummary = {
  oracleId: string
  status: "matched" | "mismatched" | "inconclusive" | "error"
  checkedAt: number
  note: string
}
export type DeliveryProvenance = "managed" | "script_reproduced"
export type CredibilityTier = "L1" | "L2" | "L3"
export type CredibilityDetails = {
  oracleId?: string
  library?: string
  libraryVersion?: string
  converged?: boolean
  rowPermutationPassed?: boolean
  smokeCheckPassed?: boolean
  mcStatus?: "not_run" | "running" | "passed" | "failed"
  mcReps?: number
  mcSummary?: string
  checks?: Record<string, boolean>
}
export type DeliveryStatspaiInfo = {
  maxTier: 0 | 1 | 2 | 3
  functions: string[]
  unverifiedConfirmed?: boolean
  notes?: string[]
}
export type Delivery = {
  id: string; threadId: string; title: string; summary: string; createdAt: number; files: DeliveryFile[]; verification: "unverified" | "verified"
  verificationSummary?: DeliveryVerificationSummary
  credibilityTier?: CredibilityTier
  credibilityLabel?: string
  credibilityDetails?: CredibilityDetails
  statspai?: DeliveryStatspaiInfo
  provenance?: DeliveryProvenance
  entrypoint?: string; reproduction: Reproduction; ledger?: DeliveryLedger
  inputs: { path: string; size: number; sha256: string }[]; environment: Record<string, string>
}

export type PlanStep = { step: string; status: "pending" | "inProgress" | "completed" }
export type ThreadPlan = { threadId: string; turnId: string; explanation?: string; plan: PlanStep[] }
/** 回合模式：plan 先出方案（Codex 协作模式 Plan，方案在 <proposed_plan> 里），default 直接执行。 */
export type TurnMode = "default" | "plan"
/** 引擎 save_result 写出的模型结果摘要（过程结果，不是交付；只如实转述文件内容，不判断口径对错）。 */
export type PlotSpecKind = "event_study" | "placebo_density" | "rdd_binscatter" | "scm_trajectory"
export type PlotSpecV1 = {
  schema: "kausal_plot_spec"
  version: 1
  kind: PlotSpecKind
  title?: string
  subtitle?: string
  xLabel?: string
  yLabel?: string
  note?: string
  points?: { label: string; estimate: number; se: number; isRef?: boolean; period?: number }[]
  actualEffect?: number
  pValue?: number
  draws?: number[]
  bins?: { x0: number; x1: number; density: number; count: number }[]
  kde?: { x: number; y: number }[]
  cutoff?: number
  rdBins?: { x: number; y: number; se?: number; n?: number; side: "left" | "right" }[]
  fitLeft?: { x: number; y: number; ciLow?: number; ciHigh?: number }[]
  fitRight?: { x: number; y: number; ciLow?: number; ciHigh?: number }[]
  bandwidth?: number
  tau?: number
  tauSe?: number
  periods?: number[]
  treated?: number[]
  synthetic?: number[]
  treatPeriod?: number
  treatedLabel?: string
  syntheticLabel?: string
  preRmspe?: number
  postGapMean?: number
}
export type Table1SummaryRow = {
  variable: string; label: string; n: number
  mean: number | null; sd: number | null; min: number | null
  p25?: number | null; p50: number | null; p75?: number | null; max: number | null
}
export type Table1BalanceRow = {
  variable: string; label: string
  nTreated: number; meanTreated: number | null; sdTreated: number | null
  nControl: number; meanControl: number | null; sdControl: number | null
  diff: number | null; se: number | null; tStat: number | null; pValue: number | null; smd: number | null
}
export type Table1Document = {
  schema: "kausal_table1"; version: 1; kind: "summary" | "balance"; title: string
  groupVar?: string | null; treatedLabel?: string; controlLabel?: string
  nobs: number; nTreated?: number; nControl?: number; omnibusF?: number | null; omnibusP?: number | null
  summaryRows: Table1SummaryRow[]; balanceRows?: Table1BalanceRow[]; note?: string
}
export type ResultTerm = { name: string; estimate: number | null; stdError: number | null; p: number | null }
export type ResultSummary = {
  label: string | null; dependent: string | null; library: string | null; modelClass: string | null; spec: string | null
  vcovType: string | null; nobs: number | null; clusters: { variables: string[]; counts: Record<string, number | null> }
  fixedEffects: string[]; terms: ResultTerm[]; termCount: number
  arF?: import("./arci").ArFResult
  keyStats?: { label: string; value: string }[]
  plotSpec?: PlotSpecV1
}
/** itemId：写出这个结果文件的命令条目（commandExecution）。只有文件修改时间落在该命令的运行时间内才记，对不上就不记（不猜）。 */
export type SavedResult = { id: string; threadId: string; turnId: string; path: string; modifiedAt: number; summary: ResultSummary; itemId?: string }
/** 提问里可附一张只读的“卡片”（如主规格卡）：逐行显示字段与取值，答案仍走选项与自由输入。 */
export type QuestionCard = { title: string; rows: { label: string; value: string }[] }
export type InteractionQuestion = { id: string; header: string; question: string; isOther: boolean; options: { label: string; description: string }[]; card?: QuestionCard }

// ---- 研究决定账本（后端记录；谁做的决定由 Gateway 判定，模型自述不算数）----
export type DecisionKind = "sample_filter" | "variable_construction" | "missing_handling" | "outliers" | "treatment_definition" | "main_spec" | "inference" | "estimation" | "other"
/** user：用户在界面上确认，或模型引用的用户原话经 Gateway 核对确为用户所说；convention：来自研究约定；model_default：模型自己的默认选择。 */
export type DecisionBy = "user" | "convention" | "model_default"
/** 主规格卡：用户确认的“这次要估计什么”。clusterBy 为空表示不聚类，具体口径写在 inference 里（口径由用户定，这里不预设）。 */
export type MainSpec = { dependent: string; explanatory: string[]; controls: string[]; sample: string; fixedEffects: string[]; clusterBy: string[]; inference: string; identification: string; estimand?: string; execution?: ExecutionPlan }
export type LedgerDecision = {
  id: string; threadId: string; turnId?: string; kind: DecisionKind; content: string; basis: string; decidedBy: DecisionBy; impact?: string; at: number
  /** 模型引用的用户原话及核对结果；核对不通过时 decidedBy 降为 model_default。 */
  claimed?: { quote: string; verified: boolean }
  spec?: MainSpec
  executionBinding?: ExecutionBinding
  decisionReferenceSHA256?: string
}
export type DecisionReference = {
  id: string; sourceThreadId: string; sourceDecisionId: string; savedAt: number; label: string
  inputs: { inputName: string; inputSHA256: string; readSpecHash: string }[]
}
export type DecisionReferenceIndex = { workspaceId: string; revision: number; references: DecisionReference[] }
export type DecisionReferenceAction =
  | { action: "save"; expectedRevision: number; sourceThreadId: string; sourceDecisionId: string }
  | { action: "forget" | "suggest"; expectedRevision: number; id: string }
export type DecisionReferenceSuggestion = { status: "suggestion"; workspaceId: string; revision: number; reference: DecisionReference; spec: MainSpec }
export type SampleFlowMetricValue = number | string | boolean | null
export type SampleFlowRightFlowSummary = {
  startRows: number
  finalRows: number
  sourceRawRows?: number
  name?: string
  stepsCount?: number
}
export type SampleFlowMergeLineage = {
  rightName: string; on: string[]; how: "inner" | "left" | "right" | "outer"
  relationship: "one_to_one" | "many_to_one" | "one_to_many" | "many_to_many"
  leftRows: number; rightRows: number; matched: number; leftOnly: number; rightOnly: number
  nullKeyRows?: Record<string, number>
  rightFlow?: SampleFlowRightFlowSummary
}
export type SampleFlowStep = {
  reason: string; kind: string; before: number; after: number; dropped: number
  merge?: SampleFlowMergeLineage
  metrics?: Record<string, SampleFlowMetricValue>
}
export type SampleFlow = {
  schema: "sample_flow"; version: 1; name: string; startRows: number; finalRows: number
  sourceRawRows?: number
  steps: SampleFlowStep[]
}
/** 数据构造证据（引擎 data_checks.json 的摘要）：合并匹配情况、变量校验、报告期构成。 */
export type DataChecksSummary = {
  merges: { left: string; right: string; on: string[]; relationship: string; how: string; leftRows: number; rightRows: number; matched: number; leftOnly: number; rightOnly: number; resultRows: number }[]
  variables: { column: string; unit?: string; rows: number; missing: number; belowMin?: number; aboveMax?: number; magnitudeSpread?: number; notAllowed?: number }[]
  periods: { column: string; monthDayCounts: Record<string, number> }[]
}
export type MethodDiagnosticSummary = { name: string; required: boolean; present: boolean; file?: string; note: string; recomputed?: boolean }
export type MethodSummary = {
  kind: string; label: string; implementation: "library" | "handwritten"; library?: string
  diagnostics: MethodDiagnosticSummary[]
  validation?: { kind: "recovery" | "crosscheck" | "smoke"; file: string; passed: boolean; summary: string; recomputed?: boolean }[]
  strictness: "flag" | "refuse"
}
export type IdentificationCaveat = {
  code:
    | "pretrend_rejected"
    | "weak_iv"
    | "overid_rejected"
    | "rdd_manipulation"
    | "dynamic_panel_ar2"
    | "dynamic_panel_overfit"
    | "psm_imbalance"
  severity: "high" | "warn"
  diagnostic: string
  file?: string
  metric: string
  value: number
  threshold: string
  message: string
}
/** 证据清单的一行：present=有，absent=没有，not_applicable=这种情形不适用。后端只能检查“有没有”，检查不了“做得对不对”。 */
export type EvidenceItem = { name: string; label: string; status: "present" | "absent" | "not_applicable"; note: string }
/** 规格搜索记录：只统计用 save_result 保存的模型；没保存的规格无法统计。 */
export type SearchLog = { saved: number; reported: number; unreported: { path: string; label: string | null; dependent: string | null; spec: string | null }[] }
/** 交付时冻结的账本快照与检查结果。 */
export type ManagedDeliveryEvidence = {
  version: 1; runId: string | null; mainResult: string | null
  checks: { name: string; status: "matched" | "mismatched" | "unknown"; note: string }[]
}
export type DeliveryLedger = {
  estimation: boolean
  managed?: ManagedDeliveryEvidence
  decisions: LedgerDecision[]
  sampleFlow?: SampleFlow
  mainSpecId?: string
  dataChecks?: DataChecksSummary
  /** 模型声明的方法与后端核对结果：必做诊断是否在交付里、手写估计量的验证文件是否自洽并通过。 */
  method?: MethodSummary
  /** 确定性解析诊断 JSON 得到的识别假设警报（可复现不等于因果成立；无警报时省略）。 */
  identificationCaveats?: IdentificationCaveat[]
  search?: SearchLog
  evidence?: EvidenceItem[]
  /** 与已确认主规格对上的结果文件。 */
  mainResult?: string
  checks: { name: string; ok: boolean; note: string }[]
}
export type Interaction =
  | { id: string; threadId: string; turnId: string; kind: "command"; command: string; cwd?: string; reason?: string; network: boolean }
  | { id: string; threadId: string; turnId: string; kind: "fileChange"; reason?: string }
  | { id: string; threadId: string; turnId: string; kind: "permissions"; reason?: string; detail: string }
  | { id: string; threadId: string; turnId: string; kind: "question"; questions: InteractionQuestion[] }
export type InteractionReply =
  | { kind: "decision"; approve: boolean; scope?: "once" | "session" }
  | { kind: "answers"; answers: Record<string, string[]> }

/** null表示来源不能确定该字段，不能补0；缓存是input的子集，不另加进total。 */
export type TokenCounts = { input: number | null; output: number | null; total: number | null; cachedInput: number | null }
export type UsageTiming = {
  turnId: string; phase: "running" | "waiting" | "ended" | "unknown"
  startedAt: number | null; phaseSince: number | null; activeMs: number | null; waitingMs: number | null; observedAt: number
}
export type TurnTelemetry = {
  turnId: string
  phase: "running" | "waiting" | "ended" | "unknown"
  elapsedMs: number | null
  activeMs: number | null
  waitingMs: number | null
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  cachedInputTokens: number | null
  reasoningTokens?: number | null
  /** true 表示该回合含中断/未结算请求，当前数值为已结算请求的确认下界，不替代严格计费账本。 */
  partial?: boolean
  source: "provider_reported" | "unknown"
}
/** 统计投影，不是预算账本；Codex上下文重算与真实上游消耗分开。 */
export type ThreadUsageSnapshot = {
  schema: "killstata_usage_snapshot"; version: 1; threadId: string; revision: number; updatedAt: number
  availability: "available" | "unavailable"; warning?: string
  codexContext: { turnId: string; total: TokenCounts; last: TokenCounts; modelContextWindow: number | null } | null
  consumption: { source: "unknown" | "provider_reported"; turnId: string | null; turn: TokenCounts; cumulative: TokenCounts; complete: boolean }
  timing: UsageTiming | null
  turns?: TurnTelemetry[]
}
export type TurnLimits = { schema: "killstata_turn_limits"; version: 1; tokens: number; commands: number; activeMs: number; repeatErrors: number; memoryMB: number }

export type NoticeCategory =
  | "insufficient_balance"
  | "auth_failed"
  | "rate_limited"
  | "model_unavailable"
  | "context_overflow"
  | "unsupported_image"
  | "invalid_request"
  | "network_unreachable"
  | "upstream_server_error"
  | "circuit_halted"
  | "general"
export type NoticeMeta = {
  category: NoticeCategory
  title: string
  detail?: string
  providerId?: string
  providerName?: string
  model?: string
  retryable: boolean
}

/** item 为 Codex ThreadItem 原样透传，Web 按 type 渲染。 */
export type GatewayEventBody =
  | { type: "turn.started"; threadId: string; turnId: string }
  | { type: "turn.completed"; threadId: string; turnId: string; status: string; error?: string; errorMeta?: NoticeMeta }
  | { type: "item.started" | "item.completed"; threadId: string; turnId: string; item: any }
  | { type: "item.delta"; threadId: string; turnId: string; itemId: string; kind: "text" | "reasoning" | "output" | "plan"; delta: string }
  | { type: "thread.usage"; threadId: string; turnId?: string; usage: unknown }
  | { type: "thread.usage.snapshot"; snapshot: ThreadUsageSnapshot }
  | { type: "interaction.requested"; interaction: Interaction }
  | { type: "interaction.resolved"; interactionId: string; threadId: string }
  | { type: "delivery.created"; delivery: Delivery }
  | { type: "notice"; threadId?: string; level: "warning" | "error"; message: string; willRetry?: boolean; meta?: NoticeMeta }
  /** 模型用 update_plan 给出或更新的研究计划（每个线程只保留最新一份）。 */
  | { type: "plan.updated"; threadId: string; turnId: string; explanation?: string; plan: PlanStep[] }
  | { type: "result.saved"; result: SavedResult }
  /** 研究决定账本里新增（或核对状态变化）的一条。 */
  | { type: "decision.recorded"; threadId: string; decision: LedgerDecision }
  /** 这一轮的最终回答像在报告估计结果，却没有成功交付（没有复现检查）。 */
  | { type: "delivery.missing"; threadId: string; turnId: string }
  /** 回合因预算、命令条数、墙钟、内存或重复错误被后端停止（已有产物保留）。 */
  | { type: "turn.halted"; threadId: string; turnId: string; kind: "tokens" | "commands" | "wallclock" | "repeat_error" | "memory"; message: string }
  | { type: "worker.status"; status: "starting" | "ready" | "exited" }
  /** 输入文件状态变化（如读取说明生成完成），客户端重新拉取文件列表。 */
  | { type: "files.changed" }
  | { type: "dictionary.changed"; inputName: string; revision: number; digest: string }
  | { type: "dictionary.proposed"; inputName: string; proposalId: string; baseRevision: number; digest: string }
  /** 事件缓冲已不足以补齐：客户端须重新读取线程。 */
  | { type: "resync" }
export type GatewayEvent = GatewayEventBody & { seq: number }
export type FallbackConfiguredProvider = { id: string; name: string; defaultModel: string }
export type Health = { ok: true; version: string; provider?: string; model: string; modelName?: string; modelConfigured: boolean; fallbackConfiguredProvider?: FallbackConfiguredProvider | null; contextWindow?: number | null; reasoningEffort?: ReasoningEffort | null; turnLimits?: TurnLimits }

export type RuntimePackageGroup = "econometrics" | "data" | "document"
export type RuntimePackageEntry = { name: string; version: string; group: RuntimePackageGroup }
export type WorkspacePydepsEntry = { name: string; version: string; requestedSpec: string; installedAt: string }
export type MethodCatalogItem = {
  id: string
  label: string
  required: string[]
  recommended: string[]
  source: string
  family?: string
  familyLabel?: string
  tier?: 1 | 2 | 3
  assumptions?: string[]
  fn?: string
}
export type PythonCandidateSource = "env_override" | "selected" | "kausal_venv" | "conda" | "pyenv" | "system"
export type PythonCandidateStatus = "ready" | "missing_packages" | "incompatible_version" | "unusable"
export type PythonIncompatiblePackage = { name: string; installed: string; minRequired: string }
export type PythonCandidateInfo = {
  path: string
  version: string | null
  source: PythonCandidateSource
  label: string
  status: PythonCandidateStatus
  compatible: boolean
  installedCoreCount: number
  requiredCoreCount: number
  missingPackages: string[]
  incompatiblePackages: PythonIncompatiblePackage[]
  installedVersions?: Record<string, string>
}
export type PythonInstallPhase =
  | "idle"
  | "probing"
  | "downloading_python"
  | "creating_venv"
  | "installing_packages"
  | "verifying"
  | "ready"
  | "error"
  | "cancelled"
export type PythonInstallProgress = {
  phase: PythonInstallPhase
  percent: number
  message: string
  detail?: string
  startedAt?: number
  finishedAt?: number
  error?: string
  targetPython?: string
}
export type PythonRuntimeMode = "reused_local" | "isolated_venv" | "env_override" | "missing"
export type PythonIsolationPolicy = "isolated_venv_first" | "custom_override"
export type PythonBaseInterpreterInfo = {
  path: string
  version: string | null
  source: PythonCandidateSource
  label: string
}
export type PythonIsolatedVenvInfo = {
  exists: boolean
  path: string
  ready: boolean
  version: string | null
  installedCoreCount: number
  requiredCoreCount: number
  missingPackages: string[]
  incompatiblePackages: PythonIncompatiblePackage[]
  installedVersions?: Record<string, string>
}
export type PythonRuntimeStatusView = {
  schema: "killstata_python_runtime"
  version: 1
  platform: string
  arch: string
  ready: boolean
  mode: PythonRuntimeMode
  isolationPolicy?: PythonIsolationPolicy
  activePython: string | null
  activeVersion: string | null
  activeSource: PythonCandidateSource | null
  activeLabel: string | null
  selectedPython: string | null
  isolatedVenvPath: string
  basePython?: PythonBaseInterpreterInfo | null
  isolatedVenv?: PythonIsolatedVenvInfo
  cacheSizeBytes?: number
  uvAvailable: boolean
  requiredCoreCount: number
  missingPackages: string[]
  incompatiblePackages: PythonIncompatiblePackage[]
  candidates: PythonCandidateInfo[]
  install: PythonInstallProgress
  probedAt: number
}
export type PythonClearCacheResponse = { ok: true; freedBytes: number; cacheSizeBytes: number }
export type PythonSelectRequest = { pythonPath: string | null }
export type PythonInstallRequest = { basePythonPath?: string | null; forceReinstall?: boolean }

export type RuntimeEnvironmentView = {
  schema: "killstata_runtime_environment"
  version: 1
  platform: string
  arch: string
  pythonVersion: string | null
  pythonReady: boolean
  pythonRuntime?: PythonRuntimeStatusView
  corePackages: RuntimePackageEntry[]
  workspaceId: string | null
  workspacePydeps: WorkspacePydepsEntry[]
  methodCatalog: MethodCatalogItem[]
}

export type { ArFInterval, ArFResult } from "./arci"
export { AR_F_RESULT_MAX_BYTES, parseArFResult, parseArFResultText } from "./arci"

// ---- 技能管理、MCP 接入与对话框斜杠/引用契约 ----
export type SkillSourceKind = "builtin" | "curated" | "custom" | "github" | "claude" | "codex"
export type SkillScope = "global" | "workspace"
export type SkillSummary = {
  name: string
  title?: string
  description: string
  source: SkillSourceKind
  scope: SkillScope
  globalEnabled: boolean
  workspaceOverride?: boolean | null
  effectiveEnabled: boolean
  managedCompatible: boolean
  originRepo?: string
  originUrl?: string
  editable: boolean
  deletable: boolean
}
export type SkillsCatalogView = {
  schema: "killstata_skills_catalog"
  version: 1
  syncExternalDirs: boolean
  workspaceId: string | null
  skills: SkillSummary[]
}
export type SkillDetailView = SkillSummary & { body: string; files: string[] }
export type SkillUpsertRequest = {
  name: string
  description: string
  body: string
  scope?: SkillScope
  workspaceId?: string
  expectedRevision?: number
}
export type SkillToggleRequest = {
  enabled: boolean | null
  scope: SkillScope
  workspaceId?: string
  expectedRevision?: number
}
export type SkillImportLocalRequest = {
  scope?: SkillScope
  workspaceId?: string
  localPath?: string
  files?: Array<{ path: string; contentBase64: string }>
}
export type SkillImportGithubRequest = {
  url: string
  scope?: SkillScope
  workspaceId?: string
}

export type McpTransportKind = "stdio" | "http"
export type McpApprovalMode = "writes" | "approve" | "prompt"
export type McpConnectionState = "connected" | "connecting" | "failed" | "disabled" | "idle"
export type McpToolSummary = {
  name: string
  title?: string
  description?: string
  readOnly?: boolean
  destructive?: boolean
}
export type McpServerView = {
  id: string
  name: string
  transport: McpTransportKind
  enabled: boolean
  approvalMode: McpApprovalMode
  command?: string
  args?: string[]
  cwd?: string
  envKeys?: string[]
  envMasked?: Record<string, string>
  url?: string
  hasBearerToken?: boolean
  headerKeys?: string[]
  headersMasked?: Record<string, string>
  status: McpConnectionState
  statusError?: string
  tools: McpToolSummary[]
  updatedAt: number
}
export type BuiltinStataBackend = "pystata" | "console" | "none"
export type BuiltinStataProbeResult = {
  available: boolean
  stataPath?: string
  version?: string
  edition?: string
  backend: BuiltinStataBackend
  pystataAvailable: boolean
  consoleAvailable: boolean
  reason?: string
  checkedAt: number
}
export type BuiltinStataMcpView = {
  id: "kausal_stata"
  enabled: boolean
  approvalMode: McpApprovalMode
  customStataPath?: string
  probe: BuiltinStataProbeResult
  status: McpConnectionState
  statusError?: string
  tools: McpToolSummary[]
  updatedAt: number
}
export type BuiltinStataMcpUpdateRequest = {
  enabled?: boolean
  approvalMode?: McpApprovalMode
  customStataPath?: string | null
}
export type BuiltinStataProbeRequest = {
  customStataPath?: string | null
}
export type DefaultApprovalPolicy = "ask" | "auto" | "workspace_auto"
export type BuiltinRProbeResult = {
  available: boolean
  rscriptPath?: string
  version?: string
  keyPackages?: string[]
  reason?: string
  checkedAt: number
}
export type BuiltinRMcpView = {
  id: "kausal_r"
  enabled: boolean
  approvalMode: McpApprovalMode
  customRPath?: string
  probe: BuiltinRProbeResult
  status: McpConnectionState
  statusError?: string
  tools: McpToolSummary[]
  updatedAt: number
}
export type BuiltinRMcpUpdateRequest = {
  enabled?: boolean
  approvalMode?: McpApprovalMode
  customRPath?: string | null
}
export type BuiltinRProbeRequest = {
  customRPath?: string | null
}
export type McpServersResponse = {
  schema: "killstata_mcp_servers"
  version: 1
  revision?: number
  servers: McpServerView[]
  builtinStata?: BuiltinStataMcpView
  builtinR?: BuiltinRMcpView
}
export type McpServerUpsertRequest = {
  id?: string
  name: string
  transport: McpTransportKind
  enabled?: boolean
  approvalMode?: McpApprovalMode
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  url?: string
  bearerToken?: string
  clearBearerToken?: boolean
  headers?: Record<string, string>
  keepExistingSecrets?: boolean
  expectedRevision?: number
}
export type McpImportJsonRequest = {
  jsonText: string
  approvalMode?: McpApprovalMode
  expectedRevision?: number
}
export type McpLocalSourceId = "claude_desktop" | "claude_code" | "codex" | "antigravity"
export type McpLocalServerPreview = {
  id: string
  transport: McpTransportKind
  summary: string
  alreadyExists: boolean
  reserved: boolean
  hasSecretEnvOrHeaders: boolean
}
export type McpLocalSourceSummary = {
  sourceId: McpLocalSourceId
  label: string
  detected: boolean
  servers: McpLocalServerPreview[]
}
export type McpLocalSourcesResponse = {
  schema: "killstata_mcp_local_sources"
  version: 1
  revision: number
  sources: McpLocalSourceSummary[]
}
export type McpImportLocalRequest = {
  sourceId: McpLocalSourceId
  serverIds?: string[]
  approvalMode?: McpApprovalMode
  expectedRevision?: number
}
export type McpImportLocalSkippedReason = "already_exists" | "reserved" | "invalid"
export type McpImportLocalSummary = {
  sourceId: McpLocalSourceId
  importedIds: string[]
  skipped: Array<{ id: string; reason: McpImportLocalSkippedReason }>
}
export type McpImportLocalResponse = McpServersResponse & {
  importSummary: McpImportLocalSummary
}

export type TurnSkillRef = { name: string }
export type TurnMentionRef = {
  name: string
  path: string
  kind: "file" | "dir"
  scope: "inputs" | "source"
}
export type ThreadCompactResponse = { ok: true; threadId: string }
/** 轻量辅助模型配置：空/null 表示跟随主模型，"auto" 表示自动匹配同厂商内置快模，其余为显式模型 ID。 */
export type FastModelSetting = string | null
/** 可选跨厂商共享辅助模型槽位（null 表示沿用主模型），用于匿名盲审等轻量非核心任务。 */
export type AuxiliaryModelSetting = {
  providerId: string
  model: string
}
export type AuxiliaryModelPatch = {
  auxiliaryModel?: AuxiliaryModelSetting | null
}
export type WorkspaceThreadsSummaryItem = {
  workspaceId: string
  threads: ThreadSummary[]
}
export type WorkspaceThreadsSummaryResponse = {
  schema: "killstata_workspace_threads_summary"
  version: 1
  workspaces: WorkspaceThreadsSummaryItem[]
}

export type ScriptPreflightIssue = {
  kind: "syntax" | "ast" | "runtime" | "result"
  severity: "error" | "warning"
  message: string
  line?: number
  hint?: string
}
export type ScriptPreflightResult = {
  schema: "killstata_script_preflight"
  version: 1
  ok: boolean
  scriptPath: string
  sampleRows: number
  elapsedMs: number
  syntaxErrors: ScriptPreflightIssue[]
  astFindings: ScriptPreflightIssue[]
  runtimeError: ScriptPreflightIssue | null
  savedResults: string[]
}

export type SpecCurveDimension = {
  fe: string[]
  cluster: string | null
  winsor: number
  subsample: string | null
  estimator: "feols" | "ols"
}
export type SpecCurveSubsampleRule = {
  label: string
  column: string
  op: "==" | "!=" | ">" | ">=" | "<" | "<=" | "in" | "notin"
  value: string | number | Array<string | number>
}
export type SpecCurveRequest = {
  inputName: string
  sheet?: string
  y: string
  treatment: string
  controls?: string[]
  feSets?: string[][]
  clusterVars?: Array<string | null>
  winsorLevels?: number[]
  subsamples?: Array<SpecCurveSubsampleRule | null>
  estimators?: Array<"feols" | "ols">
  maxSpecs?: number
}
export type SpecCurvePoint = {
  id: string
  label: string
  estimate: number | null
  stdError: number | null
  ciLow: number | null
  ciHigh: number | null
  pValue: number | null
  nobs: number | null
  r2: number | null
  isBaseline: boolean
  dimensions: SpecCurveDimension
  status: "ok" | "failed"
  error?: string
}
export type SpecCurveSummary = {
  totalSpecs: number
  convergedSpecs: number
  medianEstimate: number | null
  minEstimate: number | null
  maxEstimate: number | null
  shareSameSign: number | null
  shareSignificant05: number | null
  baselineEstimate: number | null
}
export type SpecCurveResult = {
  schema: "killstata_spec_curve"
  version: 1
  inputName: string
  y: string
  treatment: string
  specSha256: string
  generatedAt: number
  summary: SpecCurveSummary
  points: SpecCurvePoint[]
}

export type DataEditorAuditStatus = "pass" | "warn" | "fail"
export type DataEditorAuditCheck = {
  id:
    | "numeric_provenance"
    | "sample_flow_conservation"
    | "reproducibility_ast"
    | "credibility_verification"
    | "method_diagnostics"
    | "environment_and_clusters"
  title: string
  status: DataEditorAuditStatus
  detail: string
  evidence?: Record<string, string | number | boolean | null>
}
export type DataEditorAuditReport = {
  schema: "killstata_data_editor_audit"
  version: 1
  deliveryId: string
  overallStatus: DataEditorAuditStatus
  passedCount: number
  warnCount: number
  failCount: number
  totalCount: number
  checks: DataEditorAuditCheck[]
  generatedAt: number
}

// ---- M2 网络代理 / PyPI 镜像、磁盘占用治理与全局脱敏诊断包契约 ----
export type ProxyMode = "system" | "custom" | "direct"
export type PypiMirrorPreset = "auto" | "tuna" | "aliyun" | "pypi" | "custom"
export type NetworkConfigView = {
  schema: "killstata_network_config"
  version: 1
  proxyMode: ProxyMode
  httpProxy: string | null
  hasProxyAuth: boolean
  noProxy: string
  pypiMirror: PypiMirrorPreset
  customPypiIndexUrl: string | null
  effectivePypiUrls: string[]
}
export type NetworkConfigPatch = {
  proxyMode?: ProxyMode
  httpProxy?: string | null
  noProxy?: string | null
  pypiMirror?: PypiMirrorPreset
  customPypiIndexUrl?: string | null
}
export type StorageCleanTarget = "download_cache" | "workspace_cache" | "trash"
export type StorageBreakdownView = {
  schema: "killstata_storage_breakdown"
  version: 1
  dataDir: string
  runtimeDir: string
  totalBytes: number
  reclaimableBytes: number
  pythonVenvBytes: number
  downloadCacheBytes: number
  workspaceCacheBytes: number
  workspacesDataBytes: number
  trashBytes: number
  measuredAt: number
}
export type StorageCleanRequest = {
  targets: StorageCleanTarget[]
}
export type StorageCleanResponse = {
  ok: true
  freedBytes: number
  cleanedTargets: StorageCleanTarget[]
  storage: StorageBreakdownView
}
export type DesktopDiagnosticsBundle = {
  schema: "killstata_desktop_diagnostics"
  version: 1
  generatedAt: string
  appVersion: string
  platform: string
  arch: string
  bunVersion: string
  uptimeSeconds: number
  python: {
    ready: boolean
    mode: PythonRuntimeMode
    isolationPolicy: PythonIsolationPolicy | null
    activePython: string | null
    activeVersion: string | null
    activeSource: PythonCandidateSource | null
    isolatedVenvExists: boolean
    isolatedVenvReady: boolean
    isolatedVenvPath: string
    basePythonVersion: string | null
    basePythonSource: PythonCandidateSource | null
    uvAvailable: boolean
    requiredCoreCount: number
    installedCoreCount: number
    missingPackages: string[]
    incompatiblePackages: PythonIncompatiblePackage[]
    installPhase: PythonInstallPhase
  } | null
  network: NetworkConfigView
  storage: {
    totalBytes: number
    reclaimableBytes: number
    pythonVenvBytes: number
    downloadCacheBytes: number
    workspaceCacheBytes: number
    workspacesDataBytes: number
    trashBytes: number
    measuredAt: number
  }
  workspaces: {
    totalCount: number
    activeWorkerCount: number
    activeTurnCount: number
  }
}
