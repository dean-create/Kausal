// Gateway 与 Web 之间的公共契约。对话内容以 Codex 为准，这里只定义投影。
import type { ExecutionBinding, ExecutionPlan } from "./execution-plan"
export type { DiagnosticsCoverage, DiagnosticsVersions, DiagnosticsCandidateCode, DiagnosticsCandidate, DiagnosticsObservations, DiagnosticsObserved, DiagnosticsCoverageMap, DiagnosticsExport, DiagnosticsView, DiagnosticsExportRequest } from "./diagnostics"
export type { FeolsExecutionModel, ArFExecutionModel, ExecutionCodeRef, ExecutionScalar, ExecutionPredicate, ExecutionStep, ExecutionPlan, ExecutionBinding } from "./execution-plan"
export type { DataDictionaryRole, DataDictionaryBinding, DataDictionaryValues, DataDictionaryColumn, DataDictionaryChange, DataDictionaryRelation, DataDictionarySnapshot, DataDictionaryProposal, DataDictionaryProposalSummary, DataDictionaryProposalsResponse, DataDictionaryConsistencySeverity, DataDictionaryConsistencyIssueCode, DataDictionaryConsistencyIssue, DataDictionaryMemorySuggestion, DataDictionaryResponse } from "./data-dictionary"
export type { DataProfileJSON, DataProfileSection, DataProfileStringSummary, DataProfileValue, DataProfileColumn, DataProfilePrecision, DataProfileKey, DataProfileTime, DataProfileSuspicionCode, DataProfileSuspicion, DataProfile, DataProfileProjection, DataProfileBinding, DataProfileFailureCode, DataProfileResponse } from "./data-profile"
export { isDataProfileInteger, isDataProfileObservedNumber, isDataProfileValue, isDataProfilePrecision } from "./data-profile"
export { AR_F_REPORT_FILE_NAMES, REPORT_FILE_NAMES } from "./report"
export type { ReportFileName, ReportRole, ReportOptions, ReportRequest, ReportRecord } from "./report"
export { PORTABLE_REPRODUCTION_FILES } from "./portable-repro"
export type { PortableReproductionEnvironment, PortableReproductionRun, PortableReportRenderer, PortableReproductionManifest, PortableScriptReproductionManifest } from "./portable-repro"
export { RESEARCH_STATE_SECTIONS, RESEARCH_WORKFLOW_STAGES } from "./research-state"
export type { ResearchStateSection, ResearchStateRequest, ResearchStateRef, ResearchStateFact, DataQualityGateStatus, DataQualityGateCheckCode, DataQualityGateCheck, DataQualityGateSummary, ResearchWorkflowStage, PendingValidatorStatus, PendingValidatorKind, PendingValidator, ResearchStateSnapshot, ResearchStateText } from "./research-state"
export { VERIFICATION_CHECKS } from "./verification"
export type { VerificationCheck, VerificationStatus, VerificationScope, VerificationValue, VerificationItem, VerificationDiagnostic, VerificationSampleProof, VerificationReport, VerificationRequest, VerificationRecord, VerificationSummary, VerificationCandidate, VerificationCandidates } from "./verification"
export type { ResearchBranchRequest, ResearchBranchSource, ResearchBranchBasis, ResearchBranchPreview, ResearchBranchCandidate, ResearchBranchCandidates, ResearchBranchRecord, ResearchBranchHistoryEntry, ResearchBranchHistory, ResearchBranchOrigin, ResearchBranchComparisonData, ResearchBranchComparisonRequest, ResearchBranchComparison } from "./research-branch"
export type { MethodScalar, MethodParameter, MethodPackageDraft, MethodDraftRequest, MethodDraftCandidate, MethodDraftPreview, MethodPackageSaveRequest, MethodPackageVersion, MethodPackageQualification, MethodPackageSummary, MethodPackageSelection, MethodPackageSelectionRequest, MethodMaterialization, ResearchMethodsRequest, ResearchMethodsSearch, ResearchMethodsRead, MethodCheckRequest, MethodCheckRecord, MethodChecksResponse, SharedMethodBundle, MethodPackageSharePreview, MethodPackageShareRequest } from "./method-package"
export type WorkspaceInfo = { id: string; name: string; createdAt: number }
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
/** Excel 输入的读取状态：解析中 → 待确认 → 已确认（解析失败单列）。未确认时后端拒绝开始研究。 */
export type InputReadState = { status: "profiling" | "needs_confirmation" | "confirmed" | "failed"; error?: string; warnings?: number; sheet?: string }
export type FileEntry = { path: string; size: number; modifiedAt: number; read?: InputReadState }
export type WorkspaceFiles = { inputs: FileEntry[]; outputs: FileEntry[] }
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
export type Delivery = {
  id: string; threadId: string; title: string; summary: string; createdAt: number; files: DeliveryFile[]; verification: "unverified" | "verified"
  verificationSummary?: DeliveryVerificationSummary
  provenance?: DeliveryProvenance
  entrypoint?: string; reproduction: Reproduction; ledger?: DeliveryLedger
  inputs: { path: string; size: number; sha256: string }[]; environment: Record<string, string>
}

export type PlanStep = { step: string; status: "pending" | "inProgress" | "completed" }
export type ThreadPlan = { threadId: string; turnId: string; explanation?: string; plan: PlanStep[] }
/** 回合模式：plan 先出方案（Codex 协作模式 Plan，方案在 <proposed_plan> 里），default 直接执行。 */
export type TurnMode = "default" | "plan"
/** 引擎 save_result 写出的模型结果摘要（过程结果，不是交付；只如实转述文件内容，不判断口径对错）。 */
export type ResultTerm = { name: string; estimate: number | null; stdError: number | null; p: number | null }
export type ResultSummary = {
  label: string | null; dependent: string | null; library: string | null; modelClass: string | null; spec: string | null
  vcovType: string | null; nobs: number | null; clusters: { variables: string[]; counts: Record<string, number | null> }
  fixedEffects: string[]; terms: ResultTerm[]; termCount: number
  arF?: import("./arci").ArFResult
}
/** itemId：写出这个结果文件的命令条目（commandExecution）。只有文件修改时间落在该命令的运行时间内才记，对不上就不记（不猜）。 */
export type SavedResult = { id: string; threadId: string; turnId: string; path: string; modifiedAt: number; summary: ResultSummary; itemId?: string }
/** 提问里可附一张只读的“卡片”（如主规格卡）：逐行显示字段与取值，答案仍走选项与自由输入。 */
export type QuestionCard = { title: string; rows: { label: string; value: string }[] }
export type InteractionQuestion = { id: string; header: string; question: string; isOther: boolean; options: { label: string; description: string }[]; card?: QuestionCard }

// ---- 研究决定账本（后端记录；谁做的决定由 Gateway 判定，模型自述不算数）----
export type DecisionKind = "sample_filter" | "variable_construction" | "missing_handling" | "outliers" | "treatment_definition" | "main_spec" | "inference" | "other"
/** user：用户在界面上确认，或模型引用的用户原话经 Gateway 核对确为用户所说；convention：来自研究约定；model_default：模型自己的默认选择。 */
export type DecisionBy = "user" | "convention" | "model_default"
/** 主规格卡：用户确认的“这次要估计什么”。clusterBy 为空表示不聚类，具体口径写在 inference 里（口径由用户定，这里不预设）。 */
export type MainSpec = { dependent: string; explanatory: string[]; controls: string[]; sample: string; fixedEffects: string[]; clusterBy: string[]; inference: string; identification: string; execution?: ExecutionPlan }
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
export type SampleFlowStep = { reason: string; kind: string; before: number; after: number; dropped: number }
export type SampleFlow = { schema: "sample_flow"; version: 1; name: string; startRows: number; finalRows: number; steps: SampleFlowStep[] }
/** 数据构造证据（引擎 data_checks.json 的摘要）：合并匹配情况、变量校验、报告期构成。 */
export type DataChecksSummary = {
  merges: { left: string; right: string; on: string[]; relationship: string; how: string; leftRows: number; rightRows: number; matched: number; leftOnly: number; rightOnly: number; resultRows: number }[]
  variables: { column: string; unit?: string; rows: number; missing: number; belowMin?: number; aboveMax?: number; magnitudeSpread?: number; notAllowed?: number }[]
  periods: { column: string; monthDayCounts: Record<string, number> }[]
}
export type MethodSummary = {
  kind: string; label: string; implementation: "library" | "handwritten"; library?: string
  diagnostics: { name: string; required: boolean; present: boolean; file?: string; note: string; recomputed?: boolean }[]
  validation?: { kind: "recovery" | "crosscheck"; file: string; passed: boolean; summary: string; recomputed?: boolean }[]
  strictness: "flag" | "refuse"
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
  | { kind: "decision"; approve: boolean }
  | { kind: "answers"; answers: Record<string, string[]> }

/** null表示来源不能确定该字段，不能补0；缓存是input的子集，不另加进total。 */
export type TokenCounts = { input: number | null; output: number | null; total: number | null; cachedInput: number | null }
export type UsageTiming = {
  turnId: string; phase: "running" | "waiting" | "ended" | "unknown"
  startedAt: number | null; phaseSince: number | null; activeMs: number | null; waitingMs: number | null; observedAt: number
}
/** 统计投影，不是预算账本；Codex上下文重算与真实上游消耗分开。 */
export type ThreadUsageSnapshot = {
  schema: "killstata_usage_snapshot"; version: 1; threadId: string; revision: number; updatedAt: number
  availability: "available" | "unavailable"; warning?: string
  codexContext: { turnId: string; total: TokenCounts; last: TokenCounts; modelContextWindow: number | null } | null
  consumption: { source: "unknown" | "provider_reported"; turnId: string | null; turn: TokenCounts; cumulative: TokenCounts; complete: boolean }
  timing: UsageTiming | null
}
export type TurnLimits = { schema: "killstata_turn_limits"; version: 1; tokens: number; commands: number; activeMs: number; repeatErrors: number; memoryMB: number }

/** item 为 Codex ThreadItem 原样透传，Web 按 type 渲染。 */
export type GatewayEventBody =
  | { type: "turn.started"; threadId: string; turnId: string }
  | { type: "turn.completed"; threadId: string; turnId: string; status: string; error?: string }
  | { type: "item.started" | "item.completed"; threadId: string; turnId: string; item: any }
  | { type: "item.delta"; threadId: string; turnId: string; itemId: string; kind: "text" | "reasoning" | "output" | "plan"; delta: string }
  | { type: "thread.usage"; threadId: string; turnId?: string; usage: unknown }
  | { type: "thread.usage.snapshot"; snapshot: ThreadUsageSnapshot }
  | { type: "interaction.requested"; interaction: Interaction }
  | { type: "interaction.resolved"; interactionId: string; threadId: string }
  | { type: "delivery.created"; delivery: Delivery }
  | { type: "notice"; threadId?: string; level: "warning" | "error"; message: string; willRetry?: boolean }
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
export type Health = { ok: true; version: string; model: string; modelName?: string; modelConfigured: boolean; contextWindow?: number | null; reasoningEffort?: ReasoningEffort | null; turnLimits?: TurnLimits }

export type { ArFInterval, ArFResult } from "./arci"
export { AR_F_RESULT_MAX_BYTES, parseArFResult, parseArFResultText } from "./arci"
