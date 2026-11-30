// 本地工程诊断；观察记录不等于因果复现、实际消费结算或科学验收。
import type { TokenCounts } from "./index"

export type DiagnosticsCoverage = {
  status: "complete" | "partial" | "missing" | "invalid" | "limit"
  records: number | null
  invalidRows: number
  omitted: number | null
}
export type DiagnosticsVersions = {
  productDigest: string | null
  instructionSource: "new_thread" | "fork" | "unknown"
  modelBinding: "recorded" | "unknown"
  historicalRuntime: "unknown"
}
export type DiagnosticsCandidateCode = "delivery_rework" | "waiting_for_decision" | "limit_reached" | "incomplete_records"
export type DiagnosticsCandidate = { code: DiagnosticsCandidateCode; evidenceLevel: "candidate" }
export type DiagnosticsObservations = {
  coverage: "complete" | "partial" | "missing" | "invalid" | "limit"
  counting: "unique_observed_events"
  uniqueEvents: number | null; duplicateRows: number; conflicts: number; invalidRows: number
  counts: { questions: number | null; answersReceived: number | null; localApprovals: number | null; localRefusals: number | null; gatewayTools: number | null; gatewayToolFailures: number | null; commands: number | null; failedCommands: number | null; cancelRequested: number | null; cancelAcknowledged: number | null; cancelCompleted: number | null; upstreamObserved: number | null; upstreamAttempts: number | null; upstreamKnown: number | null; upstreamUnknown: number | null; apiParameterRejects?: number | null; trustedStateReads?: number | null; repeatedTrustedStateReads?: number | null; upstreamOutputLimits?: number | null }
  commandDurationMs: number | null; upstreamElapsedMs: number | null; reportedTokens: number | null
  versions: { instructions: "recorded" | "mixed" | "unknown"; runtime: "server_reported" | "mixed" | "unknown"; routing: "recorded" | "mixed" | "unknown" }
}
export type DiagnosticsObserved = {
  observations?: DiagnosticsObservations
  outcomeRecords: { turn_completed: number; turn_halted: number; delivery_created: number; delivery_refused: number } | null
  /** 无eventId的legacy行不能伪装成已去重的动作次数。 */
  outcomeCounting: "record_rows"
  turn: { status: "completed" | "failed" | "interrupted" | null; commands: number | null; activeMs: number | null; waitingMs: number | null; contextTokens: number | null } | null
  usage: {
    source: "provider_snapshot" | "unknown"
    turn: TokenCounts
    cumulative: TokenCounts
    recordedComplete: boolean | null
    rawRequestsVerified: false
    knownRequests: null; unknownRequests: null; pendingRequests: null
  }
  answers: { received: number; dispatched: number; confirmedSpecs: number; nativeAcknowledgement: "unknown" } | null
  cpuMs: null; modelMs: null; networkMs: null; repeatedReads: null; apiUsageErrors: null; repairs: null
}
export type DiagnosticsCoverageMap = Record<"outcomes" | "usage" | "instructions" | "answers" | "modelBinding", DiagnosticsCoverage>
/** 只包含允许分享的工程元数据，无私有scope、时间、原文或原事实摘要。 */
export type DiagnosticsExport = {
  schema: "killstata_diagnostics_export"; version: 1; ruleVersion: "s11-a@1"
  selection: "thread" | "turn"
  modelAlias: "model-1" | null
  versions: DiagnosticsVersions
  coverage: DiagnosticsCoverageMap
  observed: DiagnosticsObserved
  candidateCauses: DiagnosticsCandidate[]
  reproducedEvidence: never[]
  environment: { context: "current_gateway"; platform: "darwin" | "linux" | "win32" | "other"; arch: "arm64" | "x64" | "other"; bunVersion: string | null }
}
export type DiagnosticsView = {
  schema: "killstata_diagnostics"; version: 1; ruleVersion: "s11-a@1"
  scope: { workspaceId: string; threadId: string; turnId: string | null }
  snapshotId: string
  versions: DiagnosticsVersions
  coverage: DiagnosticsCoverageMap
  observed: DiagnosticsObserved
  candidateCauses: DiagnosticsCandidate[]
  reproducedEvidence: never[]
  exportPreview: DiagnosticsExport
}
export type DiagnosticsExportRequest = { snapshotId: string }
