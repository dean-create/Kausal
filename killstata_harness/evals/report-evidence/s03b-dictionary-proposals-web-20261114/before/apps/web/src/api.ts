import type { DataDictionaryBinding, DataDictionaryChange, DataDictionaryRelation, DataDictionaryResponse, DataProfileResponse, DataProfileSection, LedgerDecision, SavedResult, TurnMode, ThreadPlan, Delivery, GatewayEvent, Health, Interaction, InteractionReply, ModelDeclaration, ThreadSummary, ThreadUsageSnapshot, WorkspaceFiles, WorkspaceInfo } from "../../../packages/contract/src"

let demoReadOnly = false
export const setDemoReadOnly = (value: boolean) => { demoReadOnly = value }
export const isDemoReadOnly = () => demoReadOnly || (typeof window !== "undefined" && new URLSearchParams(window.location.search).has("ks-demo"))
const requireLive = () => { if (isDemoReadOnly()) throw new Error("录制演示只供查看，请退出演示后开始研究。") }
async function req<T>(path: string, init?: RequestInit): Promise<T> {
  requireLive()
  const r = await fetch(path, { ...init, headers: init?.body && typeof init.body === "string" ? { "content-type": "application/json" } : undefined })
  if (!r.ok) {
    const j = (await r.json().catch(() => null)) as { error?: string; code?: string } | null
    throw Object.assign(new Error(j?.error ?? `请求失败（${r.status}）`), { code: j?.code, status: r.status })
  }
  return r.json() as Promise<T>
}
const post = <T,>(p: string, body: unknown = {}) => req<T>(p, { method: "POST", body: JSON.stringify(body) })
const ws = (id: string) => `/api/workspaces/${id}`

export type ProviderView = { id: string; name: string; status: "tested" | "untested"; notes: string; regions: { id: string; label: string; baseURL: string }[]; defaultModel: string; configured: boolean; source: "env" | "file" | null }
export type SettingsView = { provider: string; model: string; region: string; baseURL?: string; modelInfo?: ModelDeclaration; imageInputEnabled?: boolean; providers: ProviderView[] }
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
  saveKey: (provider: string, apiKey: string) => put<SettingsView>("/api/settings/credentials", { provider, apiKey }),
  deleteKey: (provider: string) => req<SettingsView>(`/api/settings/credentials?provider=${encodeURIComponent(provider)}`, { method: "DELETE" }),
  testConnection: (b: unknown) => post<TestResult>("/api/settings/test", b),
  health: () => req<Health>("/api/health"),
  workspaces: () => req<WorkspaceInfo[]>("/api/workspaces"),
  createWorkspace: (name: string) => post<WorkspaceInfo>("/api/workspaces", { name }),
  threads: (id: string) => req<ThreadSummary[]>(`${ws(id)}/threads`),
  createThread: (id: string) => post<{ id: string }>(`${ws(id)}/threads`),
  readThread: (id: string, t: string) => req<{ turns: { id: string; status: string; items: any[] }[] }>(`${ws(id)}/threads/${t}`),
  startTurn: (id: string, t: string, text: string, mode: TurnMode = "default") => post<{ turnId: string }>(`${ws(id)}/threads/${t}/turns`, { text, mode }),
  fork: (id: string, t: string, lastTurnId?: string) => post<{ id: string }>(`${ws(id)}/threads/${t}/fork`, { lastTurnId }),
  steer: (id: string, t: string, b: { text: string; turnId?: string; clientRequestId: string }) => post<{ turnId: string; deduped: boolean }>(`${ws(id)}/threads/${t}/steer`, b),
  interrupt: (id: string, t: string, turnId: string) => post(`${ws(id)}/threads/${t}/interrupt`, { turnId }),
  state: (id: string) => req<{ pending: Interaction[]; deliveries: Delivery[]; undelivered?: { threadId: string; turnId: string }[]; plans?: ThreadPlan[]; results?: SavedResult[]; ledger?: Record<string, LedgerDecision[]>; usage?: ThreadUsageSnapshot[]; active: { threadId: string; turnId: string }[] }>(`${ws(id)}/state`),
  files: (id: string) => req<WorkspaceFiles>(`${ws(id)}/files`),
  reply: (id: string, i: string, r: InteractionReply) => post(`${ws(id)}/interactions/${i}`, r),
  removeInput: (id: string, name: string) => del<{ ok: true }>(`${ws(id)}/files/inputs/${encodeURIComponent(name)}`),
  browseLocal: (dir?: string) => req<LocalListing>(`/api/local/browse${dir ? `?path=${encodeURIComponent(dir)}` : ""}`),
  importLocal: (id: string, paths: string[]) => post<LocalImportResult>(`${ws(id)}/import`, { paths }),
  upload: (id: string, f: File) => req<{ path: string }>(`${ws(id)}/files/inputs?name=${encodeURIComponent(f.name)}`, { method: "POST", body: f }),
  deliveryFileUrl: (id: string, d: string, p: string, inline = false) => `${ws(id)}/deliveries/${d}/files/${p.split("/").map(encodeURIComponent).join("%2F")}${inline ? "?inline=1" : ""}`,
  bundleUrl: (id: string, d: string) => `${ws(id)}/deliveries/${d}/bundle`,
  outputUrl: (id: string, p: string, inline = false) => `${ws(id)}/files/outputs/${encodeURIComponent(p)}${inline ? "?inline=1" : ""}`,
  events: (id: string, on: (e: GatewayEvent) => void, onState: (open: boolean) => void) => {
    requireLive()
    const es = new EventSource(`${ws(id)}/events`)
    es.onopen = () => onState(true); es.onerror = () => onState(false)
    es.onmessage = (m) => on(JSON.parse(m.data) as GatewayEvent)
    return () => es.close()
  },
}
