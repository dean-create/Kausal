// 多窗口 URL 参数解析与研究现场恢复（上次打开的项目、各项目上次停留的研究、桌面端画布展开状态）。
import type { ThreadSummary, WorkspaceInfo } from "../../../../packages/contract/src"
import { isTauriDesktop } from "./desktop-bridge"

export const LAST_WORKSPACE_KEY = "ks.lastWorkspaceId"
export const LAST_THREAD_BY_WS_KEY = "ks.lastThreadByWs"
export const PANEL_OPEN_KEY = "ks.panelOpen"

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"])
const MAX_SAVED_WS_THREADS = 64

export type WindowLaunchTarget = {
  ws?: string
  thread?: string
  isProjectWindow: boolean
  isAuxiliaryWindow: boolean
}

function safeId(raw: string | null): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  return SAFE_ID_RE.test(trimmed) ? trimmed : undefined
}

/** 解析当前窗口 URL 的多窗定位参数（?ws=...&thread=...&ks-win=project）。 */
export function parseWindowLaunchTarget(
  search = typeof window !== "undefined" ? window.location.search : "",
): WindowLaunchTarget {
  const q = new URLSearchParams(search)
  const isAuxiliaryWindow = q.has("ks-canvas") || q.has("ks-quick-entry") || q.has("ks-gallery")
  return {
    ws: safeId(q.get("ws")),
    thread: safeId(q.get("thread")),
    isProjectWindow: q.get("ks-win") === "project",
    isAuxiliaryWindow,
  }
}

export function loadLastWorkspaceId(): string | null {
  try {
    return safeId(localStorage.getItem(LAST_WORKSPACE_KEY)) ?? null
  } catch {
    return null
  }
}

export function saveLastWorkspaceId(id: string | null): void {
  try {
    if (id && SAFE_ID_RE.test(id)) localStorage.setItem(LAST_WORKSPACE_KEY, id)
    else localStorage.removeItem(LAST_WORKSPACE_KEY)
  } catch {
    // 无痕模式下不记忆
  }
}

export function loadLastThreadMap(): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(LAST_THREAD_BY_WS_KEY) ?? "{}")
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!SAFE_ID_RE.test(k) || RESERVED_KEYS.has(k) || typeof v !== "string" || !SAFE_ID_RE.test(v)) continue
      out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function loadLastThreadForWorkspace(workspaceId: string): string | null {
  if (!SAFE_ID_RE.test(workspaceId) || RESERVED_KEYS.has(workspaceId)) return null
  const map = loadLastThreadMap()
  return map[workspaceId] ?? null
}

export function saveLastThreadForWorkspace(workspaceId: string, threadId: string | null): void {
  if (!SAFE_ID_RE.test(workspaceId) || RESERVED_KEYS.has(workspaceId)) return
  try {
    const cur = loadLastThreadMap()
    const entries = Object.entries(cur).filter(([k]) => k !== workspaceId)
    if (threadId && SAFE_ID_RE.test(threadId)) entries.push([workspaceId, threadId])
    const trimmed = entries.slice(-MAX_SAVED_WS_THREADS)
    localStorage.setItem(LAST_THREAD_BY_WS_KEY, JSON.stringify(Object.fromEntries(trimmed)))
  } catch {
    // 无痕模式下不记忆
  }
}

export function removeLastThreadForWorkspace(workspaceId: string): void {
  saveLastThreadForWorkspace(workspaceId, null)
}

export function loadSavedPanelOpen(): boolean {
  try {
    return localStorage.getItem(PANEL_OPEN_KEY) === "1"
  } catch {
    return false
  }
}

/** 仅在桌面主工作台窗口下持久化画布展开状态（不影响 Web 与拆窗副窗）。 */
export function persistDesktopPanelOpen(open: boolean, readOnlyDemo = false): void {
  if (readOnlyDemo || !isTauriDesktop()) return
  const launch = parseWindowLaunchTarget()
  if (launch.isAuxiliaryWindow) return
  try {
    localStorage.setItem(PANEL_OPEN_KEY, open ? "1" : "0")
  } catch {
    // 无痕模式下不记忆
  }
}

/** 桌面宽屏主窗口启动时是否恢复上次展开的画布（Web 与辅助副窗始终返回 false）。 */
export function shouldRestoreDesktopPanel(
  opts?: { search?: string; viewportWidth?: number; readOnlyDemo?: boolean },
): boolean {
  if (opts?.readOnlyDemo || !isTauriDesktop()) return false
  const launch = parseWindowLaunchTarget(opts?.search)
  if (launch.isAuxiliaryWindow) return false
  const width = opts?.viewportWidth ?? (typeof window !== "undefined" ? window.innerWidth : 1440)
  return width >= 1024 && loadSavedPanelOpen()
}

/** 决定启动时打开的目标项目与可选显式研究 ID：URL 参数优先，其次上次项目，最后首个项目。 */
export function resolveBootTarget(
  workspaces: readonly WorkspaceInfo[],
  search?: string,
): { workspaceId?: string; threadId?: string; fromUrl: boolean } {
  if (!workspaces.length) return { fromUrl: false }
  const launch = parseWindowLaunchTarget(search)
  if (launch.ws && workspaces.some((w) => w.id === launch.ws)) {
    return { workspaceId: launch.ws, threadId: launch.thread, fromUrl: true }
  }
  const savedWs = loadLastWorkspaceId()
  const targetWs = (savedWs && workspaces.find((w) => w.id === savedWs)?.id) || workspaces[0]!.id
  return { workspaceId: targetWs, fromUrl: false }
}

/** 为工作区选择默认研究：显式指定优先，其次恢复该项目上次停留的未归档研究，最后取最新研究。 */
export function pickWorkspaceThreadTarget(
  workspaceId: string,
  visibleThreads: readonly ThreadSummary[],
  explicitThreadId?: string,
): string | undefined {
  if (explicitThreadId) return explicitThreadId
  const saved = loadLastThreadForWorkspace(workspaceId)
  if (saved && visibleThreads.some((t) => t.id === saved)) return saved
  return visibleThreads[0]?.id
}
