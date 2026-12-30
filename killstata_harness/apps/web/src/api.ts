import type { DataDictionaryProposal, DataDictionaryProposalsResponse, DataDictionaryBinding, DataDictionaryChange, DataDictionaryRelation, DataDictionaryResponse, DataProfileResponse, DataProfileSection, ForkThreadRequest, ForkThreadResponse, InputPreviewResponse, InputReadConfirmRequest, InputReadConfirmResponse, LedgerDecision, ReferenceAnchorsResponse, RuntimeEnvironmentView, SavedResult, StructuredPreviewResponse, TurnMode, ThreadPlan, Delivery, GatewayEvent, Health, Interaction, InteractionReply, ModelDeclaration, ModelProtocol, ProviderCategory, ReasoningDialect, ReasoningEffort, ThreadProfile, ThreadSummary, ThreadUsageSnapshot, TurnTelemetry, WorkspaceFiles, WorkspaceInfo, WorkspaceSearchResponse } from "../../../packages/contract/src"
import type { EvidenceMatrix, EvidenceMatrixExportRequest, EvidenceMatrixPutRequest, EvidenceMatrixReportRecord, ReportPreset, ReportRecord, ReportRequest } from "../../../packages/contract/src"
import type { VerificationCandidates, VerificationRecord, VerificationRequest, VerificationSummary } from "../../../packages/contract/src"
import type { DataQualityGateSummary, DynamicHarnessSnapshot, PendingValidator, ResearchStateSnapshot, ResearchStateText, ResearchWorkflowStage } from "../../../packages/contract/src"
import type { ResearchBranchCandidates, ResearchBranchHistory, ResearchBranchOrigin, ResearchBranchPreview, ResearchBranchRecord, ResearchBranchRequest, ResearchBranchComparison, ResearchBranchComparisonRequest } from "../../../packages/contract/src"
import type { MethodCheckRequest, MethodCheckRecord, MethodChecksResponse, MethodDraftCandidate, MethodDraftPreview, MethodDraftRequest, MethodDraftScaffoldResult, MethodPackageSummary, MethodPackageVersion, MethodPackageSaveRequest, MethodPackageSelection, MethodPackageSelectionRequest, MethodPackageSharePreview, MethodPackageShareRequest, MethodScaffoldRequest, SharedMethodBundle } from "../../../packages/contract/src"
import type { CapabilityProbeView, CapabilityProbeStart, CapabilityProbeCancel } from "../../../packages/contract/src"
import type { DiagnosticsExport, DiagnosticsExportRequest, DiagnosticsView } from "../../../packages/contract/src"
import type { DecisionReferenceAction, DecisionReferenceIndex, DecisionReferenceSuggestion } from "../../../packages/contract/src"
import type { BuiltinRMcpUpdateRequest, BuiltinRMcpView, BuiltinRProbeRequest, BuiltinRProbeResult, BuiltinStataMcpUpdateRequest, BuiltinStataMcpView, BuiltinStataProbeRequest, BuiltinStataProbeResult, DataEditorAuditReport, DefaultApprovalPolicy, FastModelSetting, McpImportJsonRequest, McpImportLocalRequest, McpImportLocalResponse, McpLocalSourcesResponse, McpServerUpsertRequest, McpServersResponse, SkillDetailView, SkillImportGithubRequest, SkillImportLocalRequest, SkillToggleRequest, SkillUpsertRequest, SkillsCatalogView, SpecCurveRequest, SpecCurveResult, ThreadCompactResponse, TurnMentionRef, WorkspaceThreadsSummaryResponse } from "../../../packages/contract/src"

let demoReadOnly = false
export const setDemoReadOnly = (value: boolean) => { demoReadOnly = value }
export const isDemoReadOnly = () => {
  if (demoReadOnly || typeof window === "undefined" || !window.location) return demoReadOnly
  const q = new URLSearchParams(window.location.search)
  return q.has("ks-demo") || q.has("demo")
}
const requireLive = () => { if (isDemoReadOnly()) throw new Error("录制演示只供查看，请退出演示后开始研究。") }
export type ApiError = Error & {
  code?: string
  status?: number
  currentRevision?: number
}
export function isRevisionConflictError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  const e = err as { status?: unknown; code?: unknown }
  return e.status === 409 || e.code === "revision_conflict"
}
export type SkillsCatalogResponse = SkillsCatalogView & { revision?: number }
async function response(path: string, init?: RequestInit): Promise<Response> {
  requireLive()
  const r = await fetch(path, { ...init, headers: init?.body && typeof init.body === "string" ? { "content-type": "application/json" } : undefined })
  if (!r.ok) {
    const j = (await r.json().catch(() => null)) as { error?: string; code?: string; currentRevision?: number } | null
    const err: ApiError = Object.assign(new Error(j?.error ?? `请求失败（${r.status}）`), {
      code: j?.code,
      status: r.status,
      ...(typeof j?.currentRevision === "number" ? { currentRevision: j.currentRevision } : {}),
    })
    throw err
  }
  return r
}
async function req<T>(path: string, init?: RequestInit): Promise<T> { return (await response(path, init)).json() as Promise<T> }
const post = <T,>(p: string, body: unknown = {}) => req<T>(p, { method: "POST", body: JSON.stringify(body) })
const ws = (id: string) => `/api/workspaces/${id}`
const diagnosticsPath = (id: string, threadId: string, turnId?: string | null, download = false) => `${ws(encodeURIComponent(id))}/threads/${encodeURIComponent(threadId)}/diagnostics${download ? "/export" : ""}${turnId == null ? "" : "?" + new URLSearchParams({ turnId })}`

export type ProviderView = {
  id: string
  name: string
  category?: ProviderCategory
  status: "tested" | "untested"
  builtin?: boolean
  aliases?: string[]
  notes: string
  apiKeyURL?: string
  regions: { id: string; label: string; baseURL: string; apiKeyURL?: string }[]
  defaultModel: string
  protocols?: ModelProtocol[]
  defaultProtocol?: ModelProtocol
  protocolBaseURLs?: Partial<Record<ModelProtocol, Record<string, string>>>
  reasoningDialect?: ReasoningDialect
  configured: boolean
  requiresApiKey?: boolean
  source: "env" | "file" | null
  writable?: boolean
}
export type CustomProviderPayload = {
  id?: string
  name: string
  protocol: ModelProtocol
  baseURL: string
  defaultModel?: string
  reasoningDialect?: ReasoningDialect
  notes?: string
}
export type SettingsView = {
  provider: string
  model: string
  modelName?: string
  region: string
  baseURL?: string
  protocol?: ModelProtocol
  reasoningEffort?: ReasoningEffort | null
  contextWindowLimit?: number | null
  maxOutputTokens?: number | null
  modelInfo?: ModelDeclaration
  imageInputEnabled?: boolean
  fastModel?: FastModelSetting
  resolvedFastModel?: string | null
  defaultApprovalPolicy?: DefaultApprovalPolicy
  credentialsError?: string
  providers: ProviderView[]
}
export type ThreadModelSwitchPayload = {
  provider?: string
  model?: string
  modelName?: string
  region?: string
  baseURL?: string
  protocol?: ModelProtocol
  reasoningEffort?: ReasoningEffort | null
  maxOutputTokens?: number | null
  modelInfo?: ModelDeclaration
  imageInputEnabled?: boolean
}
const THREAD_MODEL_KEYS = ["provider", "model", "modelName", "region", "baseURL", "protocol", "reasoningEffort", "maxOutputTokens", "modelInfo", "imageInputEnabled"] as const
function pickThreadModelPayload(body: ThreadModelSwitchPayload): ThreadModelSwitchPayload {
  const out: Record<string, unknown> = {}
  for (const k of THREAD_MODEL_KEYS) {
    if (Object.hasOwn(body, k) && body[k] !== undefined) out[k] = body[k]
  }
  return out as ThreadModelSwitchPayload
}
export type LocalListing = { path: string; parent: string | null; entries: { name: string; kind: "dir" | "file"; size?: number }[]; truncated: boolean }
export type LocalImportResult = { imported: { path: string; size: number }[]; failed: { path: string; error: string }[] }
export type LocalFolderWorkspaceResult = { workspace: WorkspaceInfo }
export type LocalFileWorkspaceResult = { workspace: WorkspaceInfo; initialFile: string; reused: boolean }
export type TestResult = { ok: boolean; error?: string; models?: ({ id: string; name: string } & ModelDeclaration)[] }
const put = <T,>(p: string, body: unknown) => req<T>(p, { method: "PUT", body: JSON.stringify(body) })

const patch = <T,>(p: string, body: unknown) => req<T>(p, { method: "PATCH", body: JSON.stringify(body) })
const del = <T,>(p: string) => req<T>(p, { method: "DELETE" })

export type ProfileColumn = { index: number; name: string; numbers: number; texts: number; textNumbers: number; leadingZero: number; naMarkers: number; formulas: number; examples: string[] }
export type ProfileSheet = { name: string; hidden: boolean; rows: number; cols: number; sampled: boolean; merged: string[] | null; warnings: string[]; preview: string[][]; columns: ProfileColumn[]
  guess: { headerRows: number; nameRow: number; namesMode: "row" | "combine"; footerRows: number; reason: string; confidence: "high" | "medium" | "low" } }
export type InputProfile = { file: string; format: string; sha256: string; error?: string; warnings: string[]; sheets: ProfileSheet[] }
export type DataProfileOptions = { refresh?: boolean; jobId?: string; columns?: string[]; sections?: DataProfileSection[]; signal?: AbortSignal }
export type DataDictionaryUpdate = { expectedBinding: DataDictionaryBinding; expectedRevision: number; changes: DataDictionaryChange[]; relations?: DataDictionaryRelation[] }
export type BuiltinStataProbeResponse = {
  schema?: string
  version?: number
  probe: BuiltinStataProbeResult
  builtinStata?: BuiltinStataMcpView
}
export type BuiltinStataUpdateResponse = {
  schema?: string
  version?: number
  builtinStata?: BuiltinStataMcpView
} & Partial<BuiltinStataMcpView>
export type BuiltinRProbeResponse = {
  schema?: string
  version?: number
  probe: BuiltinRProbeResult
  builtinR?: BuiltinRMcpView
}
export type BuiltinRUpdateResponse = {
  schema?: string
  version?: number
  builtinR?: BuiltinRMcpView
} & Partial<BuiltinRMcpView>
export const api = {
  decisionReferences: (id: string, signal?: AbortSignal) => req<DecisionReferenceIndex>(`${ws(encodeURIComponent(id))}/decision-references`, { signal }),
  actOnDecisionReference: (id: string, body: DecisionReferenceAction, signal?: AbortSignal) => req<DecisionReferenceIndex | DecisionReferenceSuggestion>(`${ws(encodeURIComponent(id))}/decision-references`, { method: "POST", body: JSON.stringify(body), signal }),
  diagnostics: (id: string, threadId: string, turnId?: string | null, signal?: AbortSignal) => req<DiagnosticsView>(diagnosticsPath(id, threadId, turnId), { signal }),
  exportDiagnostics: (id: string, threadId: string, body: DiagnosticsExportRequest, turnId?: string | null, signal?: AbortSignal) => req<DiagnosticsExport>(diagnosticsPath(id, threadId, turnId, true), { method: "POST", body: JSON.stringify(body), signal }),
  methodChecks: (id: string, packageId: string, hash: string, signal?: AbortSignal) => req<MethodChecksResponse>(`${ws(encodeURIComponent(id))}/method-packages/${encodeURIComponent(packageId)}/versions/${encodeURIComponent(hash)}/checks`, { signal }),
  createMethodCheck: (id: string, packageId: string, hash: string, body: MethodCheckRequest, signal?: AbortSignal) => req<MethodCheckRecord>(`${ws(encodeURIComponent(id))}/method-packages/${encodeURIComponent(packageId)}/versions/${encodeURIComponent(hash)}/checks`, { method: "POST", body: JSON.stringify(body), signal }),
  methodDrafts: (id: string, signal?: AbortSignal) => req<MethodDraftCandidate[]>(`${ws(encodeURIComponent(id))}/method-packages/drafts`, { signal }),
  methodPackages: (signal?: AbortSignal) => req<MethodPackageSummary[]>("/api/method-packages", { signal }),
  deleteMethodPackage: (id: string) => req<{ ok: true; packageId: string }>(`/api/method-packages/items/${encodeURIComponent(id)}`, { method: "DELETE" }),
  methodVersions: (id: string, signal?: AbortSignal) => req<MethodPackageVersion[]>(`/api/method-packages/${encodeURIComponent(id)}/versions`, { signal }),
  methodVersion: (id: string, hash: string, signal?: AbortSignal) => req<MethodPackageVersion>(`/api/method-packages/${encodeURIComponent(id)}/versions/${encodeURIComponent(hash)}`, { signal }),
  previewMethodPackageShare: (id: string, packageId: string, hash: string, signal?: AbortSignal) => req<MethodPackageSharePreview>(`${ws(encodeURIComponent(id))}/method-packages/${encodeURIComponent(packageId)}/versions/${encodeURIComponent(hash)}/share/preview`, { method: "POST", body: "{}", signal }),
  exportMethodPackageShare: (id: string, packageId: string, hash: string, body: MethodPackageShareRequest, signal?: AbortSignal) => req<SharedMethodBundle>(`${ws(encodeURIComponent(id))}/method-packages/${encodeURIComponent(packageId)}/versions/${encodeURIComponent(hash)}/share/export`, { method: "POST", body: JSON.stringify(body), signal }),
  previewMethodDraft: (id: string, body: MethodDraftRequest, signal?: AbortSignal) => req<MethodDraftPreview>(`${ws(encodeURIComponent(id))}/method-packages/preview`, { method: "POST", body: JSON.stringify(body), signal }),
  scaffoldMethodDraft: (id: string, body: MethodScaffoldRequest, signal?: AbortSignal) => req<MethodDraftScaffoldResult>(`${ws(encodeURIComponent(id))}/method-packages/scaffold`, { method: "POST", body: JSON.stringify(body), signal }),
  saveMethodVersion: (id: string, body: MethodPackageSaveRequest, signal?: AbortSignal) => req<MethodPackageVersion>(`${ws(encodeURIComponent(id))}/method-packages/save`, { method: "POST", body: JSON.stringify(body), signal }),
  methodSelection: (id: string, signal?: AbortSignal) => req<MethodPackageSelection>(`${ws(encodeURIComponent(id))}/method-packages/selection`, { signal }),
  selectMethodVersions: (id: string, body: MethodPackageSelectionRequest, signal?: AbortSignal) => req<MethodPackageSelection>(`${ws(encodeURIComponent(id))}/method-packages/selection`, { method: "PUT", body: JSON.stringify(body), signal }),
  dynamicHarness: (id: string, threadId?: string, query?: string, signal?: AbortSignal) => {
    const q = new URLSearchParams()
    if (threadId) q.set("threadId", threadId)
    if (query) q.set("query", query)
    return req<DynamicHarnessSnapshot>(`${ws(encodeURIComponent(id))}/dynamic-harness${q.size ? "?" + q.toString() : ""}`, { signal })
  },
  evidenceMatrix: (id: string, signal?: AbortSignal) => req<EvidenceMatrix>(`${ws(encodeURIComponent(id))}/evidence-matrix`, { signal }),
  saveEvidenceMatrix: (id: string, body: EvidenceMatrixPutRequest, signal?: AbortSignal) => req<EvidenceMatrix>(`${ws(encodeURIComponent(id))}/evidence-matrix`, { method: "PUT", body: JSON.stringify(body), signal }),
  exportEvidenceMatrix: (id: string, body: EvidenceMatrixExportRequest = {}, signal?: AbortSignal) => req<EvidenceMatrixReportRecord>(`${ws(encodeURIComponent(id))}/evidence-matrix/export`, { method: "POST", body: JSON.stringify(body), signal }),
  runDeliveryMonteCarlo: (id: string, deliveryId: string, reps = 50, signal?: AbortSignal) =>
    req<{ ok: true; deliveryId: string; mcStatus: "passed" | "failed"; status: "passed" | "failed"; mcReps: number; mcSummary: string; meanEstimate: number | null; sd: number | null; bias: number | null; convergedRate: number | null; delivery: Delivery }>(
      `${ws(encodeURIComponent(id))}/deliveries/${encodeURIComponent(deliveryId)}/monte-carlo`,
      { method: "POST", body: JSON.stringify({ reps }), signal },
    ),
  previewInput: (id: string, opts: { path: string; scope?: "inputs" | "source"; offset?: number; limit?: number; colOffset?: number; colLimit?: number; encoding?: string; labels?: "raw" | "labels"; sheet?: string; signal?: AbortSignal }) => {
    const q = new URLSearchParams({ path: opts.path })
    if (opts.scope) q.set("scope", opts.scope)
    if (opts.offset !== undefined) q.set("offset", String(opts.offset))
    if (opts.limit !== undefined) q.set("limit", String(opts.limit))
    if (opts.colOffset !== undefined) q.set("colOffset", String(opts.colOffset))
    if (opts.colLimit !== undefined) q.set("colLimit", String(opts.colLimit))
    if (opts.encoding) q.set("encoding", opts.encoding)
    if (opts.labels) q.set("labels", opts.labels)
    if (opts.sheet) q.set("sheet", opts.sheet)
    return req<InputPreviewResponse>(`${ws(encodeURIComponent(id))}/inputs/preview?${q.toString()}`, { signal: opts.signal })
  },
  confirmInputRead: (id: string, body: InputReadConfirmRequest, signal?: AbortSignal) =>
    req<InputReadConfirmResponse>(`${ws(encodeURIComponent(id))}/inputs/read`, { method: "POST", body: JSON.stringify(body), signal }),
  referenceAnchors: (id: string, path?: string, signal?: AbortSignal) =>
    req<ReferenceAnchorsResponse>(`${ws(encodeURIComponent(id))}/references/anchors${path ? `?path=${encodeURIComponent(path)}` : ""}`, { signal }),
  structuredPreview: (id: string, opts: { path: string; scope?: "files" | "inputs" | "source"; sheet?: string; maxRows?: number; signal?: AbortSignal }) => {
    const q = new URLSearchParams({ path: opts.path })
    if (opts.scope) q.set("scope", opts.scope)
    if (opts.sheet) q.set("sheet", opts.sheet)
    if (opts.maxRows !== undefined) q.set("maxRows", String(opts.maxRows))
    return req<StructuredPreviewResponse>(`${ws(encodeURIComponent(id))}/preview/structured?${q.toString()}`, { signal: opts.signal })
  },
  branchRuns: (id: string, threadId: string, offset = 0, signal?: AbortSignal) => req<ResearchBranchCandidates>(`${ws(encodeURIComponent(id))}/threads/${encodeURIComponent(threadId)}/branch-runs?offset=${offset}`, { signal }),
  branchBasis: (id: string, threadId: string, runId: string, resultSHA256: string, signal?: AbortSignal) => req<ResearchBranchPreview>(`${ws(encodeURIComponent(id))}/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}/branch-basis?${new URLSearchParams({ expectedResultSHA256: resultSHA256 })}`, { signal }),
  branchHistory: (id: string, threadId: string, runId: string, offset = 0, signal?: AbortSignal) => req<ResearchBranchHistory>(`${ws(encodeURIComponent(id))}/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}/branches?offset=${offset}`, { signal }),
  createResearchBranch: (id: string, threadId: string, runId: string, body: ResearchBranchRequest, signal?: AbortSignal) => req<ResearchBranchRecord>(`${ws(encodeURIComponent(id))}/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}/branches`, { method: "POST", body: JSON.stringify(body), signal }),
  branchOrigin: (id: string, signal?: AbortSignal) => req<ResearchBranchOrigin>(`${ws(encodeURIComponent(id))}/branch-origin/details`, { signal }),
  branchComparison: (id: string, threadId: string, query: ResearchBranchComparisonRequest, signal?: AbortSignal) => req<ResearchBranchComparison>(`${ws(encodeURIComponent(id))}/threads/${encodeURIComponent(threadId)}/branch-comparison?${new URLSearchParams(query)}`, { signal }),
  verificationRuns: (id: string, threadId: string, offset = 0, signal?: AbortSignal) => req<VerificationCandidates>(`${ws(encodeURIComponent(id))}/threads/${encodeURIComponent(threadId)}/verification-runs?offset=${offset}`, { signal }),
  verifications: (id: string, threadId: string, runId: string, signal?: AbortSignal) => req<VerificationSummary[]>(`${ws(encodeURIComponent(id))}/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}/verifications`, { signal }),
  verification: (id: string, threadId: string, runId: string, verificationId: string, signal?: AbortSignal) => req<VerificationRecord>(`${ws(encodeURIComponent(id))}/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}/verifications/${encodeURIComponent(verificationId)}`, { signal }),
  createVerification: (id: string, threadId: string, runId: string, body: VerificationRequest, signal?: AbortSignal) => req<VerificationRecord>(`${ws(encodeURIComponent(id))}/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}/verifications`, { method: "POST", body: JSON.stringify(body), signal }),
  researchState: (id: string, threadId: string, signal?: AbortSignal) => req<ResearchStateSnapshot>(`${ws(id)}/threads/${encodeURIComponent(threadId)}/research-state`, { signal }),
  researchStateText: (id: string, threadId: string, snapshotId: string, refId: string, expectedSHA256: string, offset = 0, limit = 4000, signal?: AbortSignal) => {
    const query = new URLSearchParams({ snapshotId, expectedSHA256, offset: String(offset), limit: String(limit) })
    return req<ResearchStateText>(`${ws(id)}/threads/${encodeURIComponent(threadId)}/research-state/refs/${encodeURIComponent(refId)}?${query}`, { signal })
  },
  reproductionBundle: async (id: string, deliveryId: string, signal?: AbortSignal, reportId?: string) => {
    const base = `${ws(id)}/deliveries/${encodeURIComponent(deliveryId)}`
    const r = reportId ? await response(`${base}/report-reproduction-bundle`, { method: "POST", body: JSON.stringify({ reportId, recoverExactRenderer: true }), signal }) : await response(`${base}/reproduction-bundle`, { signal })
    if (!r.headers.get("content-type")?.toLowerCase().startsWith("application/zip")) throw new Error("完整研究包没有返回有效ZIP。")
    return r.blob()
  },
  reportModelCandidates: (id: string, deliveryId: string, signal?: AbortSignal) => req<ReportRequest["models"]>(`${ws(id)}/deliveries/${encodeURIComponent(deliveryId)}/report-models`, { signal }),
  reports: (id: string, deliveryId: string, signal?: AbortSignal) => req<ReportRecord[]>(`${ws(id)}/deliveries/${encodeURIComponent(deliveryId)}/reports`, { signal }),
  createReport: (id: string, deliveryId: string, body: ReportRequest, signal?: AbortSignal) => req<ReportRecord>(`${ws(id)}/deliveries/${encodeURIComponent(deliveryId)}/reports`, { method: "POST", body: JSON.stringify(body), signal }),
  reportFileUrl: (id: string, reportId: string, name: string, inline = false) => `${ws(id)}/reports/${encodeURIComponent(reportId)}/files/${encodeURIComponent(name)}${inline ? "?inline=1" : ""}`,
  reportBundleUrl: (id: string, reportId: string) => `${ws(id)}/reports/${encodeURIComponent(reportId)}/bundle`,
  dictionaryProposals: (id: string, name: string, signal?: AbortSignal) => req<DataDictionaryProposalsResponse>(`${ws(id)}/files/inputs/${encodeURIComponent(name)}/dictionary/proposals`, { signal }),
  dictionaryProposal: (id: string, name: string, proposalId: string, signal?: AbortSignal) => req<DataDictionaryProposal>(`${ws(id)}/files/inputs/${encodeURIComponent(name)}/dictionary/proposals/${encodeURIComponent(proposalId)}`, { signal }),
  dataDictionary: (id: string, name: string, options: { jobId?: string; signal?: AbortSignal } = {}) =>
    req<DataDictionaryResponse>(`${ws(id)}/files/inputs/${encodeURIComponent(name)}/dictionary${options.jobId ? `?jobId=${encodeURIComponent(options.jobId)}` : ""}`, { signal: options.signal }),
  saveDataDictionary: (id: string, name: string, body: DataDictionaryUpdate, signal?: AbortSignal) =>
    req<DataDictionaryResponse>(`${ws(id)}/files/inputs/${encodeURIComponent(name)}/dictionary`, { method: "PUT", body: JSON.stringify(body), signal }),
  dataProfile: (id: string, name: string, options: DataProfileOptions = {}) => {
    const query = new URLSearchParams()
    if (options.refresh) query.set("refresh", "1")
    if (options.jobId) query.set("jobId", options.jobId)
    for (const column of options.columns ?? []) query.append("column", column)
    for (const section of options.sections ?? []) query.append("section", section)
    return req<DataProfileResponse>(`${ws(id)}/files/inputs/${encodeURIComponent(name)}/data-profile${query.size ? "?" + query : ""}`, { signal: options.signal })
  },
  inputProfile: (id: string, name: string) => req<{ profile: InputProfile; spec: any | null }>(`${ws(id)}/files/inputs/${encodeURIComponent(name)}/profile`),
  saveReadSpec: (id: string, name: string, spec: unknown) => put<{ spec: unknown }>(`${ws(id)}/files/inputs/${encodeURIComponent(name)}/read-spec`, spec),
  renameWorkspace: (id: string, name: string) => patch<WorkspaceInfo>(`${ws(id)}`, { name }),
  deleteWorkspace: (id: string) => del<{ ok: true }>(`${ws(id)}`),
  renameThread: (id: string, t: string, name: string) => patch(`${ws(id)}/threads/${t}`, { name }),
  archiveThread: (id: string, t: string) => post(`${ws(id)}/threads/${t}/archive`),
  unarchiveThread: (id: string, t: string) => post(`${ws(id)}/threads/${t}/unarchive`),
  deleteThread: (id: string, t: string) => del<{ ok: true }>(`${ws(encodeURIComponent(id))}/threads/${encodeURIComponent(t)}`),
  archivedThreads: (id: string) => req<ThreadSummary[]>(`${ws(id)}/threads?archived=1`),
  globalConventions: () => req<{ text: string; maxBytes: number; revision?: number; corruptError?: string }>("/api/conventions"),
  saveGlobalConventions: (text: string, expectedRevision?: number) =>
    put<{ ok: true; revision?: number }>("/api/conventions", expectedRevision !== undefined ? { text, expectedRevision } : { text }),
  typography: () => req<{ configured: boolean; typography: { preset: ReportPreset; uncertainty: "se" | "t" | "ci"; precision: number; stars: boolean } }>("/api/typography"),
  saveTypography: (typography: { preset: ReportPreset; uncertainty: "se" | "t" | "ci"; precision: number; stars: boolean }) =>
    put<{ ok: true; typography: { preset: ReportPreset; uncertainty: "se" | "t" | "ci"; precision: number; stars: boolean } }>("/api/typography", typography),
  conventions: (id: string) => req<{ text: string; maxBytes: number; revision?: number }>(`${ws(id)}/conventions`),
  saveConventions: (id: string, text: string, expectedRevision?: number) =>
    put<{ ok: true; revision?: number }>(`${ws(id)}/conventions`, expectedRevision !== undefined ? { text, expectedRevision } : { text }),
  settings: () => req<SettingsView>("/api/settings"),
  saveSettings: (b: unknown) => put<SettingsView>("/api/settings", b),
  createProvider: (b: CustomProviderPayload) => post<SettingsView & { customProvider?: ProviderView }>("/api/settings/providers", b),
  updateProvider: (id: string, b: CustomProviderPayload) => put<SettingsView & { customProvider?: ProviderView }>(`/api/settings/providers/${encodeURIComponent(id)}`, b),
  deleteProvider: (id: string) => del<SettingsView>(`/api/settings/providers/${encodeURIComponent(id)}`),
  saveKey: (provider: string, apiKey: string) => put<SettingsView>("/api/settings/credentials", { provider, apiKey }),
  deleteKey: (provider: string) => req<SettingsView>(`/api/settings/credentials?provider=${encodeURIComponent(provider)}`, { method: "DELETE" }),
  testConnection: (b: unknown) => post<TestResult>("/api/settings/test", b),
  models: (provider?: string, protocol?: ModelProtocol) => {
    const q = new URLSearchParams()
    if (provider) q.set("provider", provider)
    if (protocol) q.set("protocol", protocol)
    return req<TestResult>(`/api/settings/models${q.size ? "?" + q.toString() : ""}`)
  },
  capabilities: () => req<CapabilityProbeView>("/api/settings/capabilities"),
  startCapabilities: (b: CapabilityProbeStart) => post<CapabilityProbeView>("/api/settings/capabilities/check", b),
  cancelCapabilities: (b: CapabilityProbeCancel) => post<CapabilityProbeView>("/api/settings/capabilities/cancel", b),
  health: () => req<Health>("/api/health"),
  runtimeEnvironment: (workspaceId?: string, signal?: AbortSignal) =>
    req<RuntimeEnvironmentView>(`/api/runtime/environment${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`, { signal }),
  revealStorageRoot: () => post<{ ok: true }>("/api/settings/reveal-storage"),
  workspaces: () => req<WorkspaceInfo[]>("/api/workspaces"),
  workspaceThreadsSummary: (signal?: AbortSignal) => req<WorkspaceThreadsSummaryResponse>("/api/workspaces/threads-summary", { signal }),
  copySampleData: (id: string) => post<{ ok: true; path: string; size?: number; alreadyExisted?: boolean }>(`${ws(encodeURIComponent(id))}/sample-data`),
  searchWorkspaces: (q: string, limit?: number, signal?: AbortSignal) => {
    const params = new URLSearchParams({ q })
    if (limit !== undefined) params.set("limit", String(limit))
    return req<WorkspaceSearchResponse>(`/api/workspaces/search?${params.toString()}`, { signal })
  },
  createWorkspace: (name: string) => post<WorkspaceInfo>("/api/workspaces", { name }),
  createWorkspaceFromLocalDir: (dir: string, name?: string) => post<LocalFolderWorkspaceResult>("/api/workspaces/from-local-dir", name !== undefined ? { path: dir, name } : { path: dir }),
  openLocalFileAsWorkspace: (filePath: string, name?: string) => post<LocalFileWorkspaceResult>("/api/workspaces/from-local-file", name !== undefined ? { path: filePath, name } : { path: filePath }),
  threads: (id: string) => req<ThreadSummary[]>(`${ws(id)}/threads`),
  createThread: (id: string, profile?: ThreadProfile) => post<{ id: string; profile?: ThreadProfile }>(`${ws(id)}/threads`, profile ? { profile } : {}),
  readThread: (id: string, t: string) => req<{ turns: { id: string; status: string; items: any[]; telemetry?: TurnTelemetry }[] }>(`${ws(id)}/threads/${t}`),
  startTurn: (
    id: string,
    t: string,
    text: string,
    mode: TurnMode = "default",
    images?: string[],
    opts?: { skills?: string[]; mentions?: TurnMentionRef[] },
  ) => {
    const body: Record<string, unknown> = { text, mode }
    if (images?.length) body.images = images
    if (opts?.skills?.length) body.skills = opts.skills
    if (opts?.mentions?.length) body.mentions = opts.mentions
    return post<{ turnId: string }>(`${ws(id)}/threads/${t}/turns`, body)
  },
  compactThread: (id: string, t: string) => post<ThreadCompactResponse>(`${ws(encodeURIComponent(id))}/threads/${encodeURIComponent(t)}/compact`),
  skills: (workspaceId?: string, signal?: AbortSignal) =>
    req<SkillsCatalogResponse>(`/api/skills${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`, { signal }),
  skillDetail: (name: string, workspaceId?: string, signal?: AbortSignal) =>
    req<SkillDetailView>(`/api/skills/items/${encodeURIComponent(name)}${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`, { signal }),
  toggleSkill: (name: string, body: SkillToggleRequest) =>
    put<SkillsCatalogResponse>(`/api/skills/items/${encodeURIComponent(name)}/toggle`, body),
  setExternalSkillsSync: (syncExternalDirs: boolean, workspaceId?: string, expectedRevision?: number) =>
    put<SkillsCatalogResponse>(
      `/api/skills/sync-external${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`,
      expectedRevision !== undefined ? { syncExternalDirs, expectedRevision } : { syncExternalDirs },
    ),
  createCustomSkill: (body: SkillUpsertRequest) => post<SkillsCatalogResponse>("/api/skills/custom", body),
  updateCustomSkill: (name: string, body: SkillUpsertRequest) => put<SkillsCatalogResponse>(`/api/skills/custom/${encodeURIComponent(name)}`, body),
  deleteCustomSkill: (name: string, workspaceId?: string, expectedRevision?: number) => {
    const q = new URLSearchParams()
    if (workspaceId) q.set("workspaceId", workspaceId)
    if (expectedRevision !== undefined) q.set("expectedRevision", String(expectedRevision))
    return del<SkillsCatalogResponse>(`/api/skills/custom/${encodeURIComponent(name)}${q.size ? `?${q.toString()}` : ""}`)
  },
  importLocalSkill: (body: SkillImportLocalRequest) => post<SkillsCatalogResponse>("/api/skills/import-local", body),
  importGithubSkill: (body: SkillImportGithubRequest) => post<SkillsCatalogResponse>("/api/skills/import-github", body),
  mcpServers: (workspaceId?: string, signal?: AbortSignal) =>
    req<McpServersResponse>(`/api/mcp${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`, { signal }),
  saveMcpServer: (body: McpServerUpsertRequest, workspaceId?: string) =>
    post<McpServersResponse>(`/api/mcp${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`, body),
  updateMcpServer: (id: string, body: McpServerUpsertRequest, workspaceId?: string) =>
    put<McpServersResponse>(`/api/mcp/${encodeURIComponent(id)}${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`, body),
  deleteMcpServer: (id: string, workspaceId?: string, expectedRevision?: number) => {
    const q = new URLSearchParams()
    if (workspaceId) q.set("workspaceId", workspaceId)
    if (expectedRevision !== undefined) q.set("expectedRevision", String(expectedRevision))
    return del<McpServersResponse>(`/api/mcp/${encodeURIComponent(id)}${q.size ? `?${q.toString()}` : ""}`)
  },
  importMcpJson: (body: McpImportJsonRequest & { expectedRevision?: number }, workspaceId?: string) =>
    post<McpServersResponse>(`/api/mcp/import-json${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`, body),
  mcpLocalSources: (signal?: AbortSignal) => req<McpLocalSourcesResponse>("/api/mcp/local-sources", { signal }),
  importLocalMcp: (body: McpImportLocalRequest, workspaceId?: string) =>
    post<McpImportLocalResponse>(`/api/mcp/import-local${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`, body),
  reloadMcpServers: (workspaceId?: string) =>
    post<McpServersResponse>(`/api/mcp/reload${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`),
  probeBuiltinStata: (body: BuiltinStataProbeRequest = {}, workspaceId?: string | null) =>
    post<BuiltinStataProbeResponse>(
      `/api/mcp/builtin/stata/probe${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`,
      body,
    ),
  updateBuiltinStata: (body: BuiltinStataMcpUpdateRequest, workspaceId?: string | null) =>
    put<BuiltinStataUpdateResponse>(
      `/api/mcp/builtin/stata${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`,
      body,
    ),
  probeBuiltinR: (body: BuiltinRProbeRequest = {}, workspaceId?: string | null) =>
    post<BuiltinRProbeResponse>(
      `/api/mcp/builtin/r/probe${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`,
      body,
    ),
  updateBuiltinR: (body: BuiltinRMcpUpdateRequest, workspaceId?: string | null) =>
    put<BuiltinRUpdateResponse>(
      `/api/mcp/builtin/r${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`,
      body,
    ),
  autoTitleThread: (id: string, t: string, text: string) => isDemoReadOnly() ? Promise.resolve({ title: null as string | null }) : post<{ title: string | null }>(`${ws(id)}/threads/${encodeURIComponent(t)}/auto-title`, { text }),
  fork: (id: string, t: string, body?: string | ForkThreadRequest) => post<ForkThreadResponse>(`${ws(id)}/threads/${t}/fork`, typeof body === "string" ? { lastTurnId: body } : (body ?? {})),
  updateThreadModel: (id: string, tid: string, body: ThreadModelSwitchPayload) =>
    put<{ ok: true; provider: string; model: string; reasoningEffort: ReasoningEffort | null; maxOutputTokens: number | null }>(
      `${ws(encodeURIComponent(id))}/threads/${encodeURIComponent(tid)}/model`,
      pickThreadModelPayload(body),
    ),
  steer: (id: string, t: string, b: { text: string; turnId?: string; clientRequestId: string; images?: string[] }) => post<{ turnId: string; deduped: boolean }>(`${ws(id)}/threads/${t}/steer`, b),
  interrupt: (id: string, t: string, turnId: string) => post(`${ws(id)}/threads/${t}/interrupt`, { turnId }),
  state: (id: string, threadId?: string) => req<{ pending: Interaction[]; deliveries: Delivery[]; undelivered?: { threadId: string; turnId: string }[]; plans?: ThreadPlan[]; results?: SavedResult[]; ledger?: Record<string, LedgerDecision[]>; usage?: ThreadUsageSnapshot[]; active: { threadId: string; turnId: string }[]; workflowStage?: ResearchWorkflowStage; dataQualityGate?: DataQualityGateSummary | null; pendingValidators?: PendingValidator[]; qualityGate?: DataQualityGateSummary | null; dynamicHarness?: DynamicHarnessSnapshot | null }>(`${ws(id)}/state${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ""}`),
  files: (id: string) => req<WorkspaceFiles>(`${ws(id)}/files`),
  reply: (id: string, i: string, r: InteractionReply) => post(`${ws(id)}/interactions/${i}`, r),
  removeInput: (id: string, name: string) => del<{ ok: true }>(`${ws(id)}/files/inputs/${encodeURIComponent(name)}`),
  revealWorkspaceDir: (id: string, body: { target: "inputs" | "outputs" | "deliveries" | "source"; deliveryId?: string }) => post<{ ok: true }>(`${ws(encodeURIComponent(id))}/reveal`, body),
  workspaceFileAction: (id: string, body: { scope: "outputs" | "deliveries" | "inputs" | "source"; path: string; action: "open" | "reveal"; deliveryId?: string }) =>
    post<{ ok: true; action: "open" | "reveal" }>(`${ws(encodeURIComponent(id))}/file-action`, body),
  browseLocal: (dir?: string) => req<LocalListing>(`/api/local/browse${dir ? `?path=${encodeURIComponent(dir)}` : ""}`),
  importLocal: (id: string, paths: string[]) => post<LocalImportResult>(`${ws(id)}/import`, { paths }),
  stageSourceFile: (id: string, relPath: string) => post<{ path: string; size: number }>(`${ws(encodeURIComponent(id))}/source/stage`, { path: relPath }),
  upload: (id: string, f: File) => req<{ path: string }>(`${ws(id)}/files/inputs?name=${encodeURIComponent(f.name)}`, { method: "POST", body: f }),
  deliveryFileUrl: (id: string, d: string, p: string, inline = false) => `${ws(id)}/deliveries/${d}/files/${p.split("/").map(encodeURIComponent).join("%2F")}${inline ? "?inline=1" : ""}`,
  bundleUrl: (id: string, d: string) => `${ws(id)}/deliveries/${d}/bundle`,
  stataDoUrl: (wsId: string, deliveryId: string) => `${ws(encodeURIComponent(wsId))}/deliveries/${encodeURIComponent(deliveryId)}/stata.do`,
  appendixA1Url: (workspaceId: string, deliveryId: string, format: "md" | "tex" | "docx", preset?: ReportPreset) => {
    const q = new URLSearchParams({ format })
    if (preset) q.set("preset", preset)
    return `${ws(encodeURIComponent(workspaceId))}/deliveries/${encodeURIComponent(deliveryId)}/appendix-a1?${q.toString()}`
  },
  runSpecCurve: (workspaceId: string, body: SpecCurveRequest, signal?: AbortSignal) => req<SpecCurveResult>(`${ws(encodeURIComponent(workspaceId))}/spec-curve`, { method: "POST", body: JSON.stringify(body), signal }),
  latestSpecCurve: async (workspaceId: string, signal?: AbortSignal): Promise<SpecCurveResult | null> => {
    try {
      return await req<SpecCurveResult | null>(`${ws(encodeURIComponent(workspaceId))}/spec-curve/latest`, { signal })
    } catch (err) {
      const e = err as ApiError
      if (e?.status === 404 || e?.code === "spec_curve_not_found") return null
      throw err
    }
  },
  dataEditorAudit: (workspaceId: string, deliveryId: string, signal?: AbortSignal) => req<DataEditorAuditReport>(`${ws(encodeURIComponent(workspaceId))}/deliveries/${encodeURIComponent(deliveryId)}/data-editor-audit`, { signal }),
  reviewHtmlUrl: (workspaceId: string, deliveryId: string) => `${ws(encodeURIComponent(workspaceId))}/deliveries/${encodeURIComponent(deliveryId)}/review.html`,
  outputUrl: (id: string, p: string, inline = false) => `${ws(id)}/files/outputs/${encodeURIComponent(p)}${inline ? "?inline=1" : ""}`,
  sourceFileUrl: (id: string, p: string, inline = false) => `${ws(encodeURIComponent(id))}/files/source/${p.split("/").map(encodeURIComponent).join("/")}${inline ? "?inline=1" : ""}`,
  events: (id: string, on: (e: GatewayEvent) => void, onState: (open: boolean) => void, onResume?: () => void, opts?: { hideDelayMs?: number }) => {
    requireLive()
    const HIDE_DELAY_MS = opts?.hideDelayMs ?? 45_000
    const MAX_VISIBLE_SSE = 4
    const BACKOFF_MS = [1500, 3000, 6000, 15000, 30000] as const
    const tabId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    let startedAt = Date.now()
    let closed = false
    let paused = false
    let needsResume = false
    let lastEventId: string | undefined
    let lastSeq: number | undefined
    let reconnectAttempt = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let hideTimer: ReturnType<typeof setTimeout> | undefined
    let es: EventSource | undefined
    const peers = new Map<string, { startedAt: number; focused: boolean }>()
    const isHidden = () => typeof document !== "undefined" && document.hidden === true
    const isFocused = () => typeof document !== "undefined" && typeof document.hasFocus === "function" && document.hasFocus()
    let channel: BroadcastChannel | undefined
    if (typeof BroadcastChannel !== "undefined") {
      try { channel = new BroadcastChannel("ks.sse-pool") } catch { channel = undefined }
    }
    const postPool = (msg: { type: "claim" | "ack" | "release"; tabId: string; startedAt?: number; focused?: boolean }) => {
      try { channel?.postMessage(msg) } catch { /* ignore */ }
    }
    const clearReconnect = () => { if (timer) { clearTimeout(timer); timer = undefined } }
    const clearHideTimer = () => { if (hideTimer) { clearTimeout(hideTimer); hideTimer = undefined } }
    const pauseStream = () => {
      if (closed || paused) return
      paused = true
      clearReconnect()
      if (es) { es.close(); es = undefined }
      postPool({ type: "release", tabId })
    }
    const maybeYield = () => {
      if (closed || paused || isHidden() || !es) return
      const entries: { tabId: string; startedAt: number; focused: boolean }[] = [
        { tabId, startedAt, focused: isFocused() },
        ...[...peers.entries()].map(([peerId, info]) => ({ tabId: peerId, ...info })),
      ]
      if (entries.length <= MAX_VISIBLE_SSE) return
      entries.sort((a, b) => (Number(a.focused) - Number(b.focused)) || (a.startedAt - b.startedAt) || a.tabId.localeCompare(b.tabId))
      const yieldCount = entries.length - MAX_VISIBLE_SSE
      if (entries.slice(0, yieldCount).some((e) => e.tabId === tabId)) pauseStream()
    }
    if (channel) {
      channel.onmessage = (ev: MessageEvent) => {
        if (closed) return
        const msg = ev.data as { type?: string; tabId?: string; startedAt?: number; focused?: boolean } | null
        if (!msg || typeof msg.tabId !== "string" || msg.tabId === tabId) return
        if (msg.type === "release") {
          peers.delete(msg.tabId)
          return
        }
        if (msg.type === "claim" || msg.type === "ack") {
          peers.set(msg.tabId, { startedAt: typeof msg.startedAt === "number" ? msg.startedAt : Date.now(), focused: !!msg.focused })
          if (msg.type === "claim" && !paused && !isHidden() && es) {
            postPool({ type: "ack", tabId, startedAt, focused: isFocused() })
          }
          maybeYield()
        }
      }
    }
    const connect = () => {
      if (closed || paused) return
      const eventsUrl = lastEventId
        ? `${ws(id)}/events?last=${encodeURIComponent(lastEventId)}`
        : lastSeq !== undefined
          ? `${ws(id)}/events?since=${encodeURIComponent(String(lastSeq))}`
          : `${ws(id)}/events`
      const cur = new EventSource(eventsUrl)
      es = cur
      startedAt = Date.now()
      postPool({ type: "claim", tabId, startedAt, focused: isFocused() })
      cur.onopen = () => {
        if (closed || paused || es !== cur) return
        reconnectAttempt = 0
        onState(true)
        if (needsResume) {
          needsResume = false
          onResume?.()
        }
      }
      cur.onmessage = (m) => {
        if (closed || paused || es !== cur) return
        const ev = JSON.parse(m.data) as GatewayEvent
        if (ev?.type === "resync") {
          lastEventId = undefined
          lastSeq = undefined
        } else {
          if (typeof m.lastEventId === "string" && m.lastEventId.trim()) {
            lastEventId = m.lastEventId.trim()
          }
          if (typeof ev?.seq === "number" && Number.isFinite(ev.seq)) {
            lastSeq = lastSeq === undefined ? ev.seq : Math.max(lastSeq, ev.seq)
          }
        }
        on(ev)
      }
      cur.onerror = () => {
        if (closed || paused || es !== cur) return
        onState(false)
        if (cur.readyState === EventSource.CLOSED && !timer) {
          cur.close()
          const baseDelay = BACKOFF_MS[Math.min(reconnectAttempt, BACKOFF_MS.length - 1)]!
          reconnectAttempt++
          const jitter = Math.round(baseDelay * (0.8 + Math.random() * 0.4))
          timer = setTimeout(() => { timer = undefined; connect() }, jitter)
        }
      }
    }
    const resumeIfPaused = () => {
      if (closed || isHidden()) return
      clearHideTimer()
      if (paused) {
        paused = false
        needsResume = true
        connect()
      }
    }
    const onVisibilityChange = () => {
      if (closed) return
      if (isHidden()) {
        clearHideTimer()
        hideTimer = setTimeout(() => {
          hideTimer = undefined
          if (!closed && isHidden()) pauseStream()
        }, HIDE_DELAY_MS)
      } else {
        resumeIfPaused()
      }
    }
    const onFocus = () => { resumeIfPaused() }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onVisibilityChange)
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("focus", onFocus)
    }
    connect()
    if (isHidden()) onVisibilityChange()
    return () => {
      closed = true
      clearReconnect()
      clearHideTimer()
      if (es) { es.close(); es = undefined }
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibilityChange)
      }
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("focus", onFocus)
      }
      postPool({ type: "release", tabId })
      try { channel?.close() } catch { /* ignore */ }
    }
  },
}
