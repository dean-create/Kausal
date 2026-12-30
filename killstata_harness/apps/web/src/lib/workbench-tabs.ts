// 工作区级 IDE 多标签状态源（React 19 useSyncExternalStore + localStorage 持久化 + 跨窗同步）。
import { useSyncExternalStore } from "react"
import { isDemoReadOnly } from "../api"
import { setPreview, type PreviewTarget } from "../store"

export type WorkbenchTab = { id: string; title: string; target: PreviewTarget; pinned?: boolean; openedAt: number }
export type WorkspaceWorkbenchState = { tabs: readonly WorkbenchTab[]; activeTabId: string | null }

export const MAX_WORKBENCH_TABS = 12
export const MAX_WORKBENCH_WORKSPACES = 30
export const WORKBENCH_TABS_STORAGE_KEY = "ks.workbenchTabs.v1"
export const EMPTY_WORKBENCH_STATE: WorkspaceWorkbenchState = Object.freeze({ tabs: Object.freeze([] as WorkbenchTab[]), activeTabId: null })

const VALID_SCOPES = new Set<NonNullable<PreviewTarget["previewScope"]>>(["files", "inputs", "source"])
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"])
const CREDENTIAL_PARAM_RE = /(?:[?&#])(?:token|api[_-]?key|secret|credential)=/i
const CTRL_CHAR_RE = /[\u0000-\u001f\u007f]/
const states = new Map<string, WorkspaceWorkbenchState>()
const listeners = new Set<() => void>()
let workspaceOrder: string[] = [], hydrated = false, clock = 0

const nextClock = () => (clock = Math.max(Date.now(), clock + 1))
const isValidWsId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 128 && !RESERVED_KEYS.has(id)
const isPlainObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v))
const isSafePersistedUrl = (raw: unknown): raw is string => {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return false
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\") || CTRL_CHAR_RE.test(raw) || CREDENTIAL_PARAM_RE.test(raw) || /(?:^|\/)\.\.(?:\/|$|%2f)|%2e%2e/i.test(raw)) return false
  try {
    const u = new URL(raw, "http://127.0.0.1")
    return u.origin === "http://127.0.0.1" && u.pathname.startsWith("/api/")
  } catch {
    return false
  }
}

function normalizeTarget(raw: unknown, strictUrl: boolean): PreviewTarget | null {
  if (!isPlainObj(raw) || typeof raw.title !== "string" || !raw.title.length || (strictUrl && raw.title.length > 512)) return null
  const urlOk = strictUrl ? isSafePersistedUrl(raw.url) && isSafePersistedUrl(raw.download) : typeof raw.url === "string" && typeof raw.download === "string"
  if (!urlOk) return null
  const out: PreviewTarget = { title: raw.title, url: raw.url as string, download: raw.download as string }
  if (typeof raw.previewScope === "string" && VALID_SCOPES.has(raw.previewScope as NonNullable<PreviewTarget["previewScope"]>)) {
    out.previewScope = raw.previewScope as NonNullable<PreviewTarget["previewScope"]>
  }
  if (isValidWsId(raw.workspaceId)) out.workspaceId = raw.workspaceId
  if (typeof raw.imageWidth === "number" && Number.isFinite(raw.imageWidth) && raw.imageWidth > 0) out.imageWidth = raw.imageWidth
  if (isPlainObj(raw.resources)) {
    const res: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw.resources)) {
      if (!RESERVED_KEYS.has(k) && (strictUrl ? isSafePersistedUrl(v) : typeof v === "string")) res[k] = v as string
    }
    if (Object.keys(res).length > 0) out.resources = res
  }
  return out
}

const sameResources = (a?: Record<string, string>, b?: Record<string, string>) =>
  a === b || (Boolean(a && b) && Object.keys(a!).length === Object.keys(b!).length && Object.keys(a!).every((k) => Object.hasOwn(b!, k) && a![k] === b![k]))

const samePreviewTarget = (a: PreviewTarget, b: PreviewTarget) =>
  a.title === b.title && a.url === b.url && a.download === b.download && a.previewScope === b.previewScope && a.workspaceId === b.workspaceId && a.imageWidth === b.imageWidth && sameResources(a.resources, b.resources)

const sameWorkspaceState = (a: WorkspaceWorkbenchState | undefined, b: WorkspaceWorkbenchState) =>
  !a ? b.tabs.length === 0 && b.activeTabId === null
    : a === b || (a.activeTabId === b.activeTabId && a.tabs.length === b.tabs.length && a.tabs.every((t, i) => {
      const o = b.tabs[i]!
      return t.id === o.id && t.title === o.title && Boolean(t.pinned) === Boolean(o.pinned) && t.openedAt === o.openedAt && samePreviewTarget(t.target, o.target)
    }))

function freezeState(tabs: WorkbenchTab[], activeTabId: string | null): WorkspaceWorkbenchState {
  if (tabs.length === 0) return EMPTY_WORKBENCH_STATE
  const validActive = activeTabId && tabs.some((t) => t.id === activeTabId) ? activeTabId : null
  return Object.freeze({ tabs: Object.freeze(tabs.map((t) => Object.freeze(t))), activeTabId: validActive })
}
const sortTabs = (tabs: readonly WorkbenchTab[]) => [...tabs.filter((t) => t.pinned), ...tabs.filter((t) => !t.pinned)]
/** 生成稳定唯一的标签键，避免同一文件重复开多个 Tab。 */
export const workbenchTabId = (target: PreviewTarget): string => `${target.previewScope ?? "files"}:${target.workspaceId ?? ""}:${target.title}`

function parsePersistedStorage(rawText: string | null): { map: Map<string, WorkspaceWorkbenchState>; order: string[] } {
  const map = new Map<string, WorkspaceWorkbenchState>(), order: string[] = []
  if (!rawText) return { map, order }
  try {
    const root = JSON.parse(rawText) as unknown
    if (!isPlainObj(root)) return { map, order }
    const wsObj = isPlainObj(root.workspaces) ? root.workspaces : root
    const rawOrder = Array.isArray(root.order) ? root.order.filter(isValidWsId) : []
    const keys = [...new Set([...rawOrder, ...Object.keys(wsObj).filter(isValidWsId)])].slice(-MAX_WORKBENCH_WORKSPACES)
    for (const wsId of keys) {
      const rec = wsObj[wsId]
      if (!isPlainObj(rec) || !Array.isArray(rec.tabs)) continue
      const seen = new Set<string>(), tabs: WorkbenchTab[] = []
      for (const item of rec.tabs) {
        if (!isPlainObj(item)) continue
        const target = normalizeTarget(item.target, true)
        if (!target) continue
        const id = workbenchTabId(target)
        if (seen.has(id)) continue
        seen.add(id)
        const openedAt = typeof item.openedAt === "number" && Number.isFinite(item.openedAt) && item.openedAt > 0 ? item.openedAt : nextClock()
        if (openedAt > clock) clock = openedAt
        const title = typeof item.title === "string" && item.title.length > 0 && item.title.length <= 512 ? item.title : target.title
        tabs.push({ id, title, target, ...(item.pinned === true ? { pinned: true } : {}), openedAt })
        if (tabs.length >= MAX_WORKBENCH_TABS) break
      }
      if (tabs.length === 0) continue
      const activeTabId = typeof rec.activeTabId === "string" && seen.has(rec.activeTabId) ? rec.activeTabId : null
      map.set(wsId, freezeState(sortTabs(tabs), activeTabId))
      order.push(wsId)
    }
  } catch { return { map: new Map(), order: [] } }
  return { map, order }
}

function hydrateIfNeeded(): void {
  if (hydrated || isDemoReadOnly() || typeof localStorage === "undefined") return
  hydrated = true
  try {
    const { map, order } = parsePersistedStorage(localStorage.getItem(WORKBENCH_TABS_STORAGE_KEY))
    for (const [wsId, st] of map) states.set(wsId, st)
    workspaceOrder = order
  } catch { /* 无痕模式或存储不可用时静默降级 */ }
}

function persistToStorage(): void {
  if (isDemoReadOnly() || typeof localStorage === "undefined") return
  try {
    workspaceOrder = workspaceOrder.filter((id) => (states.get(id)?.tabs.length ?? 0) > 0).slice(-MAX_WORKBENCH_WORKSPACES)
    const workspaces: Record<string, { tabs: WorkbenchTab[]; activeTabId: string | null }> = {}
    for (const wsId of workspaceOrder) {
      const st = states.get(wsId)
      const safeTabs = st ? st.tabs.filter((t) => normalizeTarget(t.target, true) !== null) : []
      if (!st || safeTabs.length === 0) continue
      workspaces[wsId] = { tabs: safeTabs, activeTabId: st.activeTabId && safeTabs.some((t) => t.id === st.activeTabId) ? st.activeTabId : null }
    }
    localStorage.setItem(WORKBENCH_TABS_STORAGE_KEY, JSON.stringify({ version: 1, order: Object.keys(workspaces), workspaces }))
  } catch { /* 存储配额或无痕模式异常时静默忽略 */ }
}

const emit = () => { for (const l of listeners) l() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

function readExisting(workspaceId: string): WorkspaceWorkbenchState | undefined {
  hydrateIfNeeded()
  return isValidWsId(workspaceId) ? states.get(workspaceId) : undefined
}

function commitWorkspace(workspaceId: string, next: WorkspaceWorkbenchState): void {
  if (next.tabs.length === 0) { states.delete(workspaceId); workspaceOrder = workspaceOrder.filter((id) => id !== workspaceId) }
  else { states.set(workspaceId, next); workspaceOrder = [...workspaceOrder.filter((id) => id !== workspaceId), workspaceId].slice(-MAX_WORKBENCH_WORKSPACES) }
  persistToStorage(); emit()
}

function pickEvictionIndex(tabs: readonly WorkbenchTab[]): number {
  let bestUnpinned = -1, bestAny = 0
  for (let i = 0; i < tabs.length; i++) {
    const t = tabs[i]!
    if (t.openedAt < tabs[bestAny]!.openedAt) bestAny = i
    if (!t.pinned && (bestUnpinned < 0 || t.openedAt < tabs[bestUnpinned]!.openedAt)) bestUnpinned = i
  }
  return bestUnpinned >= 0 ? bestUnpinned : bestAny
}

function upsertTabState(cur: WorkspaceWorkbenchState, target: PreviewTarget): { next: WorkspaceWorkbenchState; tab: WorkbenchTab; changed: boolean } {
  const clean = normalizeTarget(target, false) ?? { title: target.title, url: target.url, download: target.download }
  const id = workbenchTabId(clean), existingIdx = cur.tabs.findIndex((t) => t.id === id)
  if (existingIdx >= 0) {
    const existing = cur.tabs[existingIdx]!
    if (cur.activeTabId === id && existing.title === clean.title && samePreviewTarget(existing.target, clean)) return { next: cur, tab: existing, changed: false }
    const updated: WorkbenchTab = { ...existing, title: clean.title, target: clean }, nextTabs = cur.tabs.slice()
    nextTabs[existingIdx] = updated
    return { next: freezeState(nextTabs, id), tab: updated, changed: true }
  }
  const tab: WorkbenchTab = { id, title: clean.title, target: clean, openedAt: nextClock() }, nextTabs = cur.tabs.slice()
  while (nextTabs.length >= MAX_WORKBENCH_TABS) nextTabs.splice(pickEvictionIndex(nextTabs), 1)
  return { next: freezeState(sortTabs([...nextTabs, tab]), id), tab, changed: true }
}

export function getWorkspaceWorkbenchTabs(workspaceId: string | undefined): WorkspaceWorkbenchState {
  return workspaceId ? (readExisting(workspaceId) ?? EMPTY_WORKBENCH_STATE) : EMPTY_WORKBENCH_STATE
}
export function useWorkspaceWorkbenchTabs(workspaceId: string | undefined): WorkspaceWorkbenchState {
  return useSyncExternalStore(subscribe, () => getWorkspaceWorkbenchTabs(workspaceId), () => EMPTY_WORKBENCH_STATE)
}

export function openWorkbenchTab(workspaceId: string, target: PreviewTarget): WorkbenchTab {
  hydrateIfNeeded()
  const clean = normalizeTarget(target, false) ?? target
  if (!isValidWsId(workspaceId)) { setPreview(clean); return { id: workbenchTabId(clean), title: clean.title, target: clean, openedAt: nextClock() } }
  const { next, tab, changed } = upsertTabState(states.get(workspaceId) ?? EMPTY_WORKBENCH_STATE, clean)
  if (changed) commitWorkspace(workspaceId, next)
  setPreview(tab.target)
  return tab
}

export function syncPreviewIntoWorkbenchTabs(workspaceId: string | undefined, preview: PreviewTarget | undefined): void {
  hydrateIfNeeded()
  if (!isValidWsId(workspaceId)) return
  const cur = states.get(workspaceId) ?? EMPTY_WORKBENCH_STATE
  if (!preview) { if (cur.activeTabId !== null) commitWorkspace(workspaceId, freezeState(cur.tabs.slice(), null)); return }
  const { next, changed } = upsertTabState(cur, preview)
  if (changed) commitWorkspace(workspaceId, next)
}

export function activateWorkbenchTab(workspaceId: string, tabId: string): void {
  const cur = readExisting(workspaceId), tab = cur?.tabs.find((t) => t.id === tabId)
  if (!cur || !tab) return
  if (cur.activeTabId !== tab.id) commitWorkspace(workspaceId, freezeState(cur.tabs.slice(), tab.id))
  setPreview(tab.target)
}

export function showWorkbenchHome(workspaceId: string): void {
  const cur = readExisting(workspaceId)
  if (cur && cur.activeTabId !== null) commitWorkspace(workspaceId, freezeState(cur.tabs.slice(), null))
  setPreview(undefined)
}

export function closeWorkbenchTab(workspaceId: string, tabId: string): void {
  const cur = readExisting(workspaceId), idx = cur ? cur.tabs.findIndex((t) => t.id === tabId) : -1
  if (!cur || idx < 0) return
  const nextTabs = cur.tabs.filter((t) => t.id !== tabId)
  if (cur.activeTabId !== tabId) { commitWorkspace(workspaceId, freezeState(nextTabs, cur.activeTabId)); return }
  const nextActive = nextTabs.length > 0 ? nextTabs[Math.min(idx, nextTabs.length - 1)]! : null
  commitWorkspace(workspaceId, freezeState(nextTabs, nextActive?.id ?? null))
  setPreview(nextActive?.target)
}

export function closeOtherWorkbenchTabs(workspaceId: string, keepTabId: string): void {
  const cur = readExisting(workspaceId)
  if (!cur || !cur.tabs.some((t) => t.id === keepTabId)) return
  const nextTabs = cur.tabs.filter((t) => t.id === keepTabId || Boolean(t.pinned))
  if (nextTabs.length === cur.tabs.length) return
  if (cur.activeTabId === null || nextTabs.some((t) => t.id === cur.activeTabId)) { commitWorkspace(workspaceId, freezeState(nextTabs, cur.activeTabId)); return }
  const fallback = nextTabs.find((t) => t.id === keepTabId) ?? nextTabs[0] ?? null
  commitWorkspace(workspaceId, freezeState(nextTabs, fallback?.id ?? null))
  setPreview(fallback?.target)
}

export function togglePinWorkbenchTab(workspaceId: string, tabId: string): void {
  const cur = readExisting(workspaceId)
  if (!cur || !cur.tabs.some((t) => t.id === tabId)) return
  const mapped = cur.tabs.map((t) => (t.id !== tabId ? t : t.pinned ? { id: t.id, title: t.title, target: t.target, openedAt: t.openedAt } : { ...t, pinned: true }))
  commitWorkspace(workspaceId, freezeState(sortTabs(mapped), cur.activeTabId))
}

export function cycleWorkbenchTab(workspaceId: string, delta: 1 | -1): void {
  const cur = readExisting(workspaceId)
  if (!cur || cur.tabs.length === 0) return
  const curIdx = cur.activeTabId ? cur.tabs.findIndex((t) => t.id === cur.activeTabId) : -1
  const nextIdx = curIdx >= 0 ? (curIdx + delta + cur.tabs.length) % cur.tabs.length : delta > 0 ? 0 : cur.tabs.length - 1
  activateWorkbenchTab(workspaceId, cur.tabs[nextIdx]!.id)
}

export function resetWorkbenchTabsForTest(): void { states.clear(); workspaceOrder = []; hydrated = false; clock = 0; emit() }

/** 应用来自另一窗口（如独立拆窗）的 storage 变更：仅同步标签集合，保留本窗自有 activeTabId 防止与本地 store.preview 错位。 */
export function applyWorkbenchTabsStorageValue(raw: string | null): void {
  if (isDemoReadOnly()) return
  const { map, order } = parsePersistedStorage(raw)
  let changed = false
  for (const key of [...states.keys()]) { if (!map.has(key)) { states.delete(key); changed = true } }
  for (const [wsId, incoming] of map) {
    const cur = states.get(wsId)
    const keptActive = cur
      ? (cur.activeTabId && incoming.tabs.some((t) => t.id === cur.activeTabId) ? cur.activeTabId : null)
      : incoming.activeTabId
    const merged = freezeState([...incoming.tabs], keptActive)
    if (!sameWorkspaceState(cur, merged)) { states.set(wsId, merged); changed = true }
  }
  workspaceOrder = order; hydrated = true
  if (changed) emit()
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (e: StorageEvent) => { if (e.key === WORKBENCH_TABS_STORAGE_KEY) applyWorkbenchTabsStorageValue(e.newValue) })
}
