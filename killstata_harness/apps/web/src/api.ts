import type { DataDictionaryProposal, DataDictionaryProposalsResponse, DataDictionaryBinding, DataDictionaryChange, DataDictionaryRelation, DataDictionaryResponse, DataProfileResponse, DataProfileSection, LedgerDecision, SavedResult, TurnMode, ThreadPlan, Delivery, GatewayEvent, Health, Interaction, InteractionReply, ModelDeclaration, ModelProtocol, ProviderCategory, ReasoningDialect, ReasoningEffort, ThreadProfile, ThreadSummary, ThreadUsageSnapshot, WorkspaceFiles, WorkspaceInfo } from "../../../packages/contract/src"
import type { ReportRecord, ReportRequest } from "../../../packages/contract/src"
import type { VerificationCandidates, VerificationRecord, VerificationRequest, VerificationSummary } from "../../../packages/contract/src"
import type { DataQualityGateSummary, PendingValidator, ResearchStateSnapshot, ResearchStateText, ResearchWorkflowStage } from "../../../packages/contract/src"
import type { ResearchBranchCandidates, ResearchBranchHistory, ResearchBranchOrigin, ResearchBranchPreview, ResearchBranchRecord, ResearchBranchRequest, ResearchBranchComparison, ResearchBranchComparisonRequest } from "../../../packages/contract/src"
import type { MethodCheckRequest, MethodCheckRecord, MethodChecksResponse, MethodDraftCandidate, MethodDraftPreview, MethodDraftRequest, MethodPackageDraft, MethodPackageSummary, MethodPackageVersion, MethodPackageSaveRequest, MethodPackageSelection, MethodPackageSelectionRequest, MethodPackageSharePreview, MethodPackageShareRequest, SharedMethodBundle } from "../../../packages/contract/src"
import type { CapabilityProbeView, CapabilityProbeStart, CapabilityProbeCancel } from "../../../packages/contract/src"
import type { DiagnosticsExport, DiagnosticsExportRequest, DiagnosticsView } from "../../../packages/contract/src"
import type { DecisionReferenceAction, DecisionReferenceIndex, DecisionReferenceSuggestion } from "../../../packages/contract/src"

let demoReadOnly = false
export const setDemoReadOnly = (value: boolean) => { demoReadOnly = value }
export const isDemoReadOnly = () => {
  if (demoReadOnly || typeof window === "undefined") return demoReadOnly
  const q = new URLSearchParams(window.location.search)
  return q.has("ks-demo") || q.has("demo")
}
const requireLive = () => { if (isDemoReadOnly()) throw new Error("录制演示只供查看，请退出演示后开始研究。") }
async function response(path: string, init?: RequestInit): Promise<Response> {
  requireLive()
  const r = await fetch(path, { ...init, headers: init?.body && typeof init.body === "string" ? { "content-type": "application/json" } : undefined })
  if (!r.ok) {
    const j = (await r.json().catch(() => null)) as { error?: string; code?: string } | null
    throw Object.assign(new Error(j?.error ?? `请求失败（${r.status}）`), { code: j?.code, status: r.status })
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
  regions: { id: string; label: string; baseURL: string }[]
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
  modelInfo?: ModelDeclaration
  imageInputEnabled?: boolean
  credentialsError?: string
  providers: ProviderView[]
}
export type LocalListing = { path: string; parent: string | null; entries: { name: string; kind: "dir" | "file"; size?: number }[]; truncated: boolean }
export type LocalImportResult = { imported: { path: string; size: number }[]; failed: { path: string; error: string }[] }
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
export const api = {
  decisionReferences: (id: string, signal?: AbortSignal) => req<DecisionReferenceIndex>(`${ws(encodeURIComponent(id))}/decision-references`, { signal }),
  actOnDecisionReference: (id: string, body: DecisionReferenceAction, signal?: AbortSignal) => req<DecisionReferenceIndex | DecisionReferenceSuggestion>(`${ws(encodeURIComponent(id))}/decision-references`, { method: "POST", body: JSON.stringify(body), signal }),
  diagnostics: (id: string, threadId: string, turnId?: string | null, signal?: AbortSignal) => req<DiagnosticsView>(diagnosticsPath(id, threadId, turnId), { signal }),
  exportDiagnostics: (id: string, threadId: string, body: DiagnosticsExportRequest, turnId?: string | null, signal?: AbortSignal) => req<DiagnosticsExport>(diagnosticsPath(id, threadId, turnId, true), { method: "POST", body: JSON.stringify(body), signal }),
  methodChecks: (id: string, packageId: string, hash: string, signal?: AbortSignal) => req<MethodChecksResponse>(`${ws(encodeURIComponent(id))}/method-packages/${encodeURIComponent(packageId)}/versions/${encodeURIComponent(hash)}/checks`, { signal }),
  createMethodCheck: (id: string, packageId: string, hash: string, body: MethodCheckRequest, signal?: AbortSignal) => req<MethodCheckRecord>(`${ws(encodeURIComponent(id))}/method-packages/${encodeURIComponent(packageId)}/versions/${encodeURIComponent(hash)}/checks`, { method: "POST", body: JSON.stringify(body), signal }),
  methodDrafts: (id: string, signal?: AbortSignal) => req<MethodDraftCandidate[]>(`${ws(encodeURIComponent(id))}/method-packages/drafts`, { signal }),
  methodPackages: (signal?: AbortSignal) => req<MethodPackageSummary[]>("/api/method-packages", { signal }),
  methodVersions: (id: string, signal?: AbortSignal) => req<MethodPackageVersion[]>(`/api/method-packages/${encodeURIComponent(id)}/versions`, { signal }),
  methodVersion: (id: string, hash: string, signal?: AbortSignal) => req<MethodPackageVersion>(`/api/method-packages/${encodeURIComponent(id)}/versions/${encodeURIComponent(hash)}`, { signal }),
  previewMethodPackageShare: (id: string, packageId: string, hash: string, signal?: AbortSignal) => req<MethodPackageSharePreview>(`${ws(encodeURIComponent(id))}/method-packages/${encodeURIComponent(packageId)}/versions/${encodeURIComponent(hash)}/share/preview`, { method: "POST", body: "{}", signal }),
  exportMethodPackageShare: (id: string, packageId: string, hash: string, body: MethodPackageShareRequest, signal?: AbortSignal) => req<SharedMethodBundle>(`${ws(encodeURIComponent(id))}/method-packages/${encodeURIComponent(packageId)}/versions/${encodeURIComponent(hash)}/share/export`, { method: "POST", body: JSON.stringify(body), signal }),
  previewMethodDraft: (id: string, body: MethodDraftRequest, signal?: AbortSignal) => req<MethodDraftPreview>(`${ws(encodeURIComponent(id))}/method-packages/preview`, { method: "POST", body: JSON.stringify(body), signal }),
  scaffoldMethodDraft: (id: string, body: { deliveryId: string }, signal?: AbortSignal) => req<{ schema: "killstata_method_draft_scaffold"; version: 1; workspaceId: string; deliveryId: string; draftPath: string; sha256: string; bytes: number; draft: MethodPackageDraft }>(`${ws(encodeURIComponent(id))}/method-packages/scaffold`, { method: "POST", body: JSON.stringify(body), signal }),
  saveMethodVersion: (id: string, body: MethodPackageSaveRequest, signal?: AbortSignal) => req<MethodPackageVersion>(`${ws(encodeURIComponent(id))}/method-packages/save`, { method: "POST", body: JSON.stringify(body), signal }),
  methodSelection: (id: string, signal?: AbortSignal) => req<MethodPackageSelection>(`${ws(encodeURIComponent(id))}/method-packages/selection`, { signal }),
  selectMethodVersions: (id: string, body: MethodPackageSelectionRequest, signal?: AbortSignal) => req<MethodPackageSelection>(`${ws(encodeURIComponent(id))}/method-packages/selection`, { method: "PUT", body: JSON.stringify(body), signal }),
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
  archivedThreads: (id: string) => req<ThreadSummary[]>(`${ws(id)}/threads?archived=1`),
  conventions: (id: string) => req<{ text: string; maxBytes: number }>(`${ws(id)}/conventions`),
  saveConventions: (id: string, text: string) => put<{ ok: true }>(`${ws(id)}/conventions`, { text }),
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
  workspaces: () => req<WorkspaceInfo[]>("/api/workspaces"),
  createWorkspace: (name: string) => post<WorkspaceInfo>("/api/workspaces", { name }),
  threads: (id: string) => req<ThreadSummary[]>(`${ws(id)}/threads`),
  createThread: (id: string, profile?: ThreadProfile) => post<{ id: string; profile?: ThreadProfile }>(`${ws(id)}/threads`, profile ? { profile } : {}),
  readThread: (id: string, t: string) => req<{ turns: { id: string; status: string; items: any[] }[] }>(`${ws(id)}/threads/${t}`),
  startTurn: (id: string, t: string, text: string, mode: TurnMode = "default", images?: string[]) => post<{ turnId: string }>(`${ws(id)}/threads/${t}/turns`, images?.length ? { text, mode, images } : { text, mode }),
  autoTitleThread: (id: string, t: string, text: string) => isDemoReadOnly() ? Promise.resolve({ title: null as string | null }) : post<{ title: string | null }>(`${ws(id)}/threads/${encodeURIComponent(t)}/auto-title`, { text }),
  fork: (id: string, t: string, lastTurnId?: string) => post<{ id: string }>(`${ws(id)}/threads/${t}/fork`, { lastTurnId }),
  steer: (id: string, t: string, b: { text: string; turnId?: string; clientRequestId: string; images?: string[] }) => post<{ turnId: string; deduped: boolean }>(`${ws(id)}/threads/${t}/steer`, b),
  interrupt: (id: string, t: string, turnId: string) => post(`${ws(id)}/threads/${t}/interrupt`, { turnId }),
  state: (id: string, threadId?: string) => req<{ pending: Interaction[]; deliveries: Delivery[]; undelivered?: { threadId: string; turnId: string }[]; plans?: ThreadPlan[]; results?: SavedResult[]; ledger?: Record<string, LedgerDecision[]>; usage?: ThreadUsageSnapshot[]; active: { threadId: string; turnId: string }[]; workflowStage?: ResearchWorkflowStage; dataQualityGate?: DataQualityGateSummary | null; pendingValidators?: PendingValidator[]; qualityGate?: DataQualityGateSummary | null }>(`${ws(id)}/state${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ""}`),
  files: (id: string) => req<WorkspaceFiles>(`${ws(id)}/files`),
  reply: (id: string, i: string, r: InteractionReply) => post(`${ws(id)}/interactions/${i}`, r),
  removeInput: (id: string, name: string) => del<{ ok: true }>(`${ws(id)}/files/inputs/${encodeURIComponent(name)}`),
  revealWorkspaceDir: (id: string, body: { target: "inputs" | "outputs" | "deliveries"; deliveryId?: string }) => post<{ ok: true }>(`${ws(encodeURIComponent(id))}/reveal`, body),
  browseLocal: (dir?: string) => req<LocalListing>(`/api/local/browse${dir ? `?path=${encodeURIComponent(dir)}` : ""}`),
  importLocal: (id: string, paths: string[]) => post<LocalImportResult>(`${ws(id)}/import`, { paths }),
  upload: (id: string, f: File) => req<{ path: string }>(`${ws(id)}/files/inputs?name=${encodeURIComponent(f.name)}`, { method: "POST", body: f }),
  deliveryFileUrl: (id: string, d: string, p: string, inline = false) => `${ws(id)}/deliveries/${d}/files/${p.split("/").map(encodeURIComponent).join("%2F")}${inline ? "?inline=1" : ""}`,
  bundleUrl: (id: string, d: string) => `${ws(id)}/deliveries/${d}/bundle`,
  stataDoUrl: (wsId: string, deliveryId: string) => `${ws(encodeURIComponent(wsId))}/deliveries/${encodeURIComponent(deliveryId)}/stata.do`,
  outputUrl: (id: string, p: string, inline = false) => `${ws(id)}/files/outputs/${encodeURIComponent(p)}${inline ? "?inline=1" : ""}`,
  events: (id: string, on: (e: GatewayEvent) => void, onState: (open: boolean) => void) => {
    requireLive()
    let closed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let es: EventSource | undefined
    const connect = () => {
      if (closed) return
      const cur = new EventSource(`${ws(id)}/events`)
      es = cur
      cur.onopen = () => { if (!closed && es === cur) onState(true) }
      cur.onmessage = (m) => { if (!closed && es === cur) on(JSON.parse(m.data) as GatewayEvent) }
      cur.onerror = () => {
        if (closed || es !== cur) return
        onState(false)
        if (cur.readyState === EventSource.CLOSED && !timer) {
          cur.close()
          timer = setTimeout(() => { timer = undefined; connect() }, 1500)
        }
      }
    }
    connect()
    return () => { closed = true; if (timer) clearTimeout(timer); es?.close() }
  },
}
