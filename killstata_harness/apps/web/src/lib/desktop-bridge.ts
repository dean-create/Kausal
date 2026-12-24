// 桌面端桥接层（Tauri 2 IPC）：在浏览器与演示模式下自动优雅降级，零外部依赖。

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
}

type TauriInternals = {
  invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>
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

export async function checkDesktopUpdate(): Promise<DesktopUpdateInfo | null> {
  if (!isTauriDesktop()) return null
  const info = await invokeDesktop<DesktopUpdateInfo | null>("desktop_check_update")
  if (!info || !info.hasUpdate || !info.latestVersion || !info.releaseUrl) return null
  return info
}
