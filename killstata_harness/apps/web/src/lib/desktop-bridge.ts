// 桌面端桥接层（Tauri 2 IPC + 原生事件通道）：在浏览器与演示模式下自动优雅降级，零外部依赖。

export type DesktopPlatform = "darwin" | "win32" | "linux"

export type DesktopInfo = {
  platform: DesktopPlatform
  version: string
  vibrancy?: boolean
  windowLabel?: string
}

export type DesktopUpdateInfo = {
  hasUpdate: boolean
  currentVersion: string
  latestVersion: string
  releaseUrl: string
  /** "in_app" 表示签名自动更新源已配置，可直接在应用内下载并重启；"external" 回退到发布页。 */
  mode?: "in_app" | "external"
  notes?: string
}

export type DesktopUpdateInstallResult = {
  ok: boolean
  mode: "in_app" | "external"
  error?: string
}

export type DesktopPathEntry = {
  path: string
  kind: "dir" | "file"
}

export type DesktopMenuAction =
  | "new-research"
  | "new-window"
  | "open-folder"
  | "open-settings"
  | "open-environment"
  | "toggle-sidebar"
  | "toggle-canvas"
  | "detach-canvas"
  | "toggle-theme"
  | "check-update"
  | "export-diagnostics"
  | "open-docs"

export type NativeContextMenuItem = {
  id: string
  label: string
  enabled?: boolean
  separator?: boolean
}

export type DesktopUpdateProgress = {
  phase: "downloading" | "installing" | "ready" | "error"
  percent?: number
  message?: string
}

export type DesktopEngineHealth = {
  state: "starting" | "running" | "crashed" | "restarting" | "stopped"
  port: number
  exitCode: number | null
  stderrTail: string
  restartCount: number
  lastError: string | null
}

export type DesktopBridgeEvent =
  | { kind: "drag-enter"; entries: DesktopPathEntry[] }
  | { kind: "drag-leave" }
  | { kind: "drop"; entries: DesktopPathEntry[] }
  | { kind: "open-paths"; entries: DesktopPathEntry[] }
  | { kind: "menu-action"; action: DesktopMenuAction }
  | { kind: "canvas-closed" }
  | { kind: "notification-clicked"; workspaceId?: string; threadId?: string }
  | { kind: "update-progress"; progress: DesktopUpdateProgress }
  | { kind: "quick-entry-submit"; prompt: string; workspaceId?: string | null }
  | { kind: "context-menu-action"; requestId: string; itemId: string }
  | { kind: "gateway-crashed"; message?: string; stderrTail?: string; exitCode?: number | null; restartCount?: number }
  | { kind: "gateway-restarting"; restartCount?: number }
  | { kind: "gateway-recovered"; restartCount?: number }

type TauriInternals = {
  invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>
}

export type DesktopUpdateCheckResult = {
  status: "update" | "up_to_date" | "error"
  update: DesktopUpdateInfo | null
  error?: string
}

const SAFE_SYSTEM_OPEN_EXTS = new Set([
  ".csv",
  ".tsv",
  ".xlsx",
  ".xls",
  ".dta",
  ".sav",
  ".zsav",
  ".parquet",
  ".pq",
  ".pdf",
  ".docx",
  ".doc",
  ".rtf",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".md",
  ".txt",
  ".json",
  ".tex",
  ".zip",
])

const IMAGE_PATH_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i

export function isImageFilePath(filePath: string): boolean {
  return IMAGE_PATH_EXT_RE.test(filePath.trim())
}

/** 与后端 workspace-file-actions.ts 保持一致：仅非可执行的数据、文档、图表与归档支持「用默认软件打开」。 */
export function isSafeSystemOpenExt(filePath: string): boolean {
  const clean = filePath.trim()
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"))
  const base = slash >= 0 ? clean.slice(slash + 1) : clean
  const dot = base.lastIndexOf(".")
  if (dot <= 0) return false
  return SAFE_SYSTEM_OPEN_EXTS.has(base.slice(dot).toLowerCase())
}

function getTauriInternals(): TauriInternals | null {
  if (typeof window === "undefined") return null
  const w = window as unknown as { __TAURI_INTERNALS__?: TauriInternals }
  return w.__TAURI_INTERNALS__ && typeof w.__TAURI_INTERNALS__.invoke === "function"
    ? w.__TAURI_INTERNALS__
    : null
}

export function isTauriDesktop(): boolean {
  return getTauriInternals() !== null
}

async function invokeDesktop<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  const internals = getTauriInternals()
  if (!internals?.invoke) return null
  try {
    return await internals.invoke<T>(cmd, args)
  } catch {
    return null
  }
}

const desktopEventListeners = new Set<(ev: DesktopBridgeEvent) => void>()
const boundCustomEventWindows = new WeakSet<object>()

function dispatchDesktopBridgeEvent(raw: unknown): void {
  if (!raw || typeof raw !== "object" || typeof (raw as { kind?: unknown }).kind !== "string") return
  const ev = raw as DesktopBridgeEvent
  for (const fn of [...desktopEventListeners]) {
    try {
      fn(ev)
    } catch {
      // 单个监听异常不影响其余桌面事件消费
    }
  }
}

function ensureDesktopEventReceiver(): void {
  if (typeof window === "undefined") return
  const w = window as unknown as { __kausalDesktopEvent?: (ev: unknown) => void }
  if (!w.__kausalDesktopEvent) {
    w.__kausalDesktopEvent = dispatchDesktopBridgeEvent
  }
  if (!boundCustomEventWindows.has(window) && typeof window.addEventListener === "function") {
    boundCustomEventWindows.add(window)
    window.addEventListener("kausal-desktop", (ev: Event) => {
      dispatchDesktopBridgeEvent((ev as CustomEvent<unknown>).detail)
    })
  }
}

/** 订阅原生桌面壳派发的事件（原生拖拽真路径、菜单栏动作、Dock/打开方式路径、画布拆窗关闭、更新进度等）。 */
export function onDesktopEvent(listener: (ev: DesktopBridgeEvent) => void): () => void {
  ensureDesktopEventReceiver()
  desktopEventListeners.add(listener)
  return () => {
    desktopEventListeners.delete(listener)
  }
}

export function detectFallbackPlatform(): DesktopPlatform {
  if (typeof navigator === "undefined") return "darwin"
  const ua = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase()
  if (ua.includes("win")) return "win32"
  if (ua.includes("mac")) return "darwin"
  return "linux"
}

export async function getDesktopInfo(): Promise<DesktopInfo | null> {
  if (!isTauriDesktop()) return null
  const info = await invokeDesktop<DesktopInfo>("desktop_info")
  if (info && (info.platform === "darwin" || info.platform === "win32" || info.platform === "linux")) {
    if (typeof document !== "undefined" && document.documentElement) {
      if (info.vibrancy === true) document.documentElement.setAttribute("data-vibrancy", "1")
      else if (info.vibrancy === false) document.documentElement.removeAttribute("data-vibrancy")
    }
    return info
  }
  return { platform: detectFallbackPlatform(), version: "" }
}

export async function minimizeDesktopWindow(): Promise<void> {
  await invokeDesktop("desktop_window_minimize")
}

export async function toggleMaximizeDesktopWindow(): Promise<boolean> {
  const res = await invokeDesktop<boolean>("desktop_window_toggle_maximize")
  return Boolean(res)
}

export async function isDesktopWindowMaximized(): Promise<boolean> {
  const res = await invokeDesktop<boolean>("desktop_window_is_maximized")
  return Boolean(res)
}

export async function closeDesktopWindow(): Promise<void> {
  await invokeDesktop("desktop_window_close")
}

export async function focusDesktopWindow(): Promise<void> {
  await invokeDesktop("desktop_focus_window")
}

export async function startDesktopWindowDragging(): Promise<void> {
  await invokeDesktop("desktop_window_start_dragging")
}

export async function setDesktopWindowTheme(theme: "light" | "dark" | null): Promise<void> {
  await invokeDesktop("desktop_window_set_theme", { theme })
}

export async function pickNativeDirectory(title = "选择项目文件夹"): Promise<string | null> {
  if (!isTauriDesktop()) return null
  const res = await invokeDesktop<string | null>("desktop_pick_directory", { title })
  return typeof res === "string" && res.trim() ? res.trim() : null
}

export async function pickNativeFile(title = "选择文件", extensions?: string[]): Promise<string | null> {
  if (!isTauriDesktop()) return null
  const res = await invokeDesktop<string | null>("desktop_pick_file", {
    title,
    ...(extensions?.length ? { extensions } : {}),
  })
  return typeof res === "string" && res.trim() ? res.trim() : null
}

export async function openExternalUrl(url: string): Promise<boolean> {
  const trimmed = url.trim()
  if (!/^https?:\/\//i.test(trimmed)) return false
  if (isTauriDesktop()) {
    const internals = getTauriInternals()
    if (internals?.invoke) {
      try {
        await internals.invoke("desktop_open_external", { url: trimmed })
        return true
      } catch {
        return false
      }
    }
  }
  if (typeof window !== "undefined") {
    window.open(trimmed, "_blank", "noopener,noreferrer")
    return true
  }
  return false
}

export async function syncDesktopBusyState(busy: boolean, reason?: string): Promise<void> {
  if (!isTauriDesktop()) return
  await invokeDesktop("desktop_set_busy", { busy, reason: reason ?? "" })
}

export async function hasPendingOpenPaths(): Promise<boolean> {
  if (!isTauriDesktop()) return false
  return Boolean(await invokeDesktop<boolean>("desktop_has_pending_open_paths"))
}

export async function takePendingOpenPaths(): Promise<DesktopPathEntry[]> {
  if (!isTauriDesktop()) return []
  const entries = await invokeDesktop<DesktopPathEntry[]>("desktop_take_pending_open_paths")
  return Array.isArray(entries) ? entries.filter((e) => e && typeof e.path === "string" && (e.kind === "dir" || e.kind === "file")) : []
}

export async function requestNativeDesktopNotificationPermission(): Promise<"granted" | "denied" | "default" | "unsupported"> {
  if (!isTauriDesktop()) return "unsupported"
  const res = await invokeDesktop<string>("desktop_request_notify_permission")
  if (res === "granted" || res === "denied" || res === "default") return res
  return "unsupported"
}

export async function sendNativeDesktopNotification(opts: {
  title: string
  body: string
  workspaceId?: string
  threadId?: string
}): Promise<boolean> {
  if (!isTauriDesktop()) return false
  const res = await invokeDesktop<boolean>("desktop_notify", {
    title: opts.title,
    body: opts.body,
    workspaceId: opts.workspaceId ?? null,
    threadId: opts.threadId ?? null,
  })
  return Boolean(res)
}

export async function openDetachedCanvasWindow(opts: {
  workspaceId?: string | null
  threadId?: string | null
  tab?: string
  matrixOpen?: boolean
}): Promise<boolean> {
  if (!isTauriDesktop()) return false
  const res = await invokeDesktop<boolean>("desktop_open_canvas_window", {
    workspaceId: opts.workspaceId ?? null,
    threadId: opts.threadId ?? null,
    tab: opts.tab ?? "delivery",
    matrixOpen: Boolean(opts.matrixOpen),
  })
  return Boolean(res)
}

export async function closeDetachedCanvasWindow(): Promise<void> {
  if (!isTauriDesktop()) return
  await invokeDesktop("desktop_close_canvas_window")
}

export async function isDetachedCanvasWindowOpen(): Promise<boolean> {
  if (!isTauriDesktop()) return false
  return Boolean(await invokeDesktop<boolean>("desktop_is_canvas_window_open"))
}

export async function adjustDesktopZoom(action: "in" | "out" | "reset"): Promise<number | null> {
  if (!isTauriDesktop()) return null
  return invokeDesktop<number>("desktop_set_zoom", { action })
}

export async function readNativeImageFile(filePath: string): Promise<File | null> {
  if (!isTauriDesktop() || !isImageFilePath(filePath)) return null
  const payload = await invokeDesktop<{ name?: string; mime?: string; base64?: string }>("desktop_read_image_bytes", {
    path: filePath,
  })
  if (!payload?.base64 || !payload.mime || !payload.name) return null
  try {
    const bin = atob(payload.base64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new File([bytes], payload.name, { type: payload.mime })
  } catch {
    return null
  }
}

export async function checkDesktopUpdateDetailed(): Promise<DesktopUpdateCheckResult> {
  if (!isTauriDesktop()) return { status: "up_to_date", update: null }
  const raw = await invokeDesktop<
    | { status?: "update" | "up_to_date" | "error"; update?: DesktopUpdateInfo | null; error?: string }
    | DesktopUpdateInfo
    | null
  >("desktop_check_update")
  if (!raw) return { status: "error", update: null, error: "暂时无法检查更新" }
  if ("status" in raw && typeof raw.status === "string") {
    if (raw.status === "update" && raw.update?.hasUpdate && raw.update.latestVersion) {
      return { status: "update", update: raw.update }
    }
    if (raw.status === "error") {
      return { status: "error", update: null, error: raw.error ?? "暂时无法检查更新" }
    }
    return { status: "up_to_date", update: null }
  }
  const legacy = raw as DesktopUpdateInfo
  if (legacy.hasUpdate && legacy.latestVersion && (legacy.releaseUrl || legacy.mode === "in_app")) {
    return { status: "update", update: legacy }
  }
  return { status: "up_to_date", update: null }
}

export async function checkDesktopUpdate(): Promise<DesktopUpdateInfo | null> {
  const res = await checkDesktopUpdateDetailed()
  return res.update
}

export async function installDesktopUpdate(): Promise<DesktopUpdateInstallResult> {
  if (!isTauriDesktop()) return { ok: false, mode: "external", error: "当前不在桌面客户端中" }
  const res = await invokeDesktop<DesktopUpdateInstallResult>("desktop_install_update")
  return res ?? { ok: false, mode: "external", error: "无法启动应用内更新" }
}

export async function openProjectWindow(opts?: {
  workspaceId?: string | null
  threadId?: string | null
}): Promise<string | null> {
  if (!isTauriDesktop()) return null
  const res = await invokeDesktop<string>("desktop_open_project_window", {
    workspaceId: opts?.workspaceId ?? null,
    threadId: opts?.threadId ?? null,
  })
  return typeof res === "string" && res.trim() ? res.trim() : null
}

export async function setDesktopTrayBehavior(closeToTray: boolean): Promise<void> {
  if (!isTauriDesktop()) return
  await invokeDesktop("desktop_set_tray_behavior", { closeToTray: Boolean(closeToTray) })
}

export async function updateDesktopTrayStatus(runningCount: number, waitingCount: number): Promise<void> {
  if (!isTauriDesktop()) return
  const running = Math.max(0, Math.floor(Number.isFinite(runningCount) ? runningCount : 0))
  const waiting = Math.max(0, Math.floor(Number.isFinite(waitingCount) ? waitingCount : 0))
  await invokeDesktop("desktop_update_tray_status", { runningCount: running, waitingCount: waiting })
}

export async function quitDesktopApp(): Promise<void> {
  if (!isTauriDesktop()) return
  await invokeDesktop("desktop_quit_app")
}

export async function getDesktopEngineHealth(): Promise<DesktopEngineHealth | null> {
  if (!isTauriDesktop()) return null
  const res = await invokeDesktop<DesktopEngineHealth>("desktop_get_engine_health")
  return res && typeof res.state === "string" ? res : null
}

export async function restartDesktopGateway(): Promise<{ ok: boolean; error?: string }> {
  if (!isTauriDesktop()) return { ok: false, error: "当前不在桌面客户端中" }
  const internals = getTauriInternals()
  if (!internals?.invoke) return { ok: false, error: "当前不在桌面客户端中" }
  try {
    await internals.invoke("desktop_restart_gateway")
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function toggleQuickEntry(): Promise<boolean> {
  if (!isTauriDesktop()) return false
  return Boolean(await invokeDesktop<boolean>("desktop_toggle_quick_entry"))
}

export async function hideQuickEntry(): Promise<void> {
  if (!isTauriDesktop()) return
  await invokeDesktop("desktop_hide_quick_entry")
}

export async function setQuickEntryShortcut(enabled: boolean, shortcut?: string): Promise<boolean> {
  if (!isTauriDesktop()) return false
  return Boolean(
    await invokeDesktop<boolean>("desktop_set_quick_entry_shortcut", {
      enabled: Boolean(enabled),
      shortcut: shortcut?.trim() ? shortcut.trim() : null,
    }),
  )
}

export async function submitQuickEntry(prompt: string, workspaceId?: string | null): Promise<boolean> {
  const clean = prompt.trim()
  if (!isTauriDesktop() || !clean) return false
  const internals = getTauriInternals()
  if (!internals?.invoke) return false
  try {
    await internals.invoke("desktop_submit_quick_entry", {
      prompt: clean,
      workspaceId: workspaceId?.trim() ? workspaceId.trim() : null,
    })
    return true
  } catch {
    return false
  }
}

const MAX_CONTEXT_MENU_ITEMS = 32
const DEFAULT_CONTEXT_MENU_TIMEOUT_MS = 30_000
let contextMenuSeq = 0
let cancelPendingContextMenu: (() => void) | null = null

/** 弹出系统原生右键菜单并异步等待选择结果；取消、失焦后续交互或超时自动清理监听防泄漏。 */
export async function showNativeContextMenu(
  items: readonly NativeContextMenuItem[],
  opts?: { timeoutMs?: number },
): Promise<string | null> {
  if (!isTauriDesktop() || !items.length) return null
  const sanitized = items
    .slice(0, MAX_CONTEXT_MENU_ITEMS)
    .filter((item) => item && (item.separator || (typeof item.id === "string" && item.id.trim().length > 0)))
    .map((item, idx) => ({
      id: typeof item.id === "string" && item.id.trim() ? item.id.replaceAll(":", "_") : `sep_${idx}`,
      label: typeof item.label === "string" ? item.label : "",
      ...(item.enabled !== undefined ? { enabled: Boolean(item.enabled) } : {}),
      ...(item.separator ? { separator: true } : {}),
    }))
  if (!sanitized.length) return null

  if (cancelPendingContextMenu) {
    cancelPendingContextMenu()
    cancelPendingContextMenu = null
  }

  const requestId = `ctx_${Date.now()}_${++contextMenuSeq}`
  const timeoutMs = Math.max(20, opts?.timeoutMs ?? DEFAULT_CONTEXT_MENU_TIMEOUT_MS)

  return new Promise<string | null>((resolve) => {
    let settled = false
    let dismissTimer: ReturnType<typeof setTimeout> | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let invoked = false

    const cleanup = () => {
      unsub()
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined }
      if (dismissTimer) { clearTimeout(dismissTimer); dismissTimer = undefined }
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("pointerdown", onInteractDismiss, true)
        window.removeEventListener("keydown", onInteractDismiss, true)
      }
      if (cancelPendingContextMenu === cancelSelf) cancelPendingContextMenu = null
    }

    const finish = (itemId: string | null) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(itemId)
    }

    const cancelSelf = () => finish(null)
    cancelPendingContextMenu = cancelSelf

    const onInteractDismiss = () => {
      if (!invoked || settled) return
      if (dismissTimer) clearTimeout(dismissTimer)
      // 留短窗口让菜单点击触发的异步 eval 事件先落地
      dismissTimer = setTimeout(() => finish(null), 120)
    }

    const unsub = onDesktopEvent((ev) => {
      if (ev.kind === "context-menu-action" && ev.requestId === requestId) {
        finish(typeof ev.itemId === "string" && ev.itemId ? ev.itemId : null)
      }
    })

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("pointerdown", onInteractDismiss, true)
      window.addEventListener("keydown", onInteractDismiss, true)
    }
    timeoutTimer = setTimeout(() => finish(null), timeoutMs)

    void invokeDesktop<boolean>("desktop_show_context_menu", {
      requestId,
      items: sanitized,
    }).then((shown) => {
      invoked = true
      if (shown === false || shown === null) finish(null)
    })
  })
}
