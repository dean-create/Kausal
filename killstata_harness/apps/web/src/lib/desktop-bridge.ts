// 桌面端桥接层（Tauri 2 IPC + 原生事件通道）：在浏览器与演示模式下自动优雅降级，零外部依赖。

export type DesktopPlatform = "darwin" | "win32" | "linux"

export type DesktopInfo = {
  platform: DesktopPlatform
  version: string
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
  | "open-folder"
  | "open-settings"
  | "toggle-sidebar"
  | "toggle-canvas"
  | "detach-canvas"
  | "toggle-theme"
  | "check-update"
  | "export-diagnostics"
  | "open-docs"

export type DesktopUpdateProgress = {
  phase: "downloading" | "installing" | "ready" | "error"
  percent?: number
  message?: string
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

function ensureDesktopEventReceiver(): void {
  if (typeof window === "undefined") return
  const w = window as unknown as { __kausalDesktopEvent?: (ev: unknown) => void }
  if (!w.__kausalDesktopEvent) {
    w.__kausalDesktopEvent = (raw: unknown) => {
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
