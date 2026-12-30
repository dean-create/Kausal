// 桌面端纯动作与路径分发逻辑（零 React 耦合，便于独立单测）：真路径拖拽分类、图片附件读取、本地导入与原生菜单动作。
import type { WorkspaceInfo } from "../../../../packages/contract/src"
import { api } from "../api"
import { getPrefs, setPrefs, type SettingsTab } from "../prefs"
import { closeCommandPalette, closeSettings, newThread, openSettings, openSettingsTab, stemProjectName, togglePanel } from "../store"
import { type DesktopMenuAction, type DesktopPathEntry, isImageFilePath } from "./desktop-bridge"

const DOCS_URL = "https://github.com/dean-create/Kausal#readme"
export const ENVIRONMENT_SETTINGS_TAB = "environment" as SettingsTab

/** 读取桌面端托盘与快速提问偏好（向后兼容 prefs.ts 合并前后的存储形态）。 */
export function readDesktopBehaviorPrefs(detail?: {
  closeToTray?: boolean
  quickEntryEnabled?: boolean
}): { closeToTray: boolean; quickEntryEnabled: boolean } {
  const cur = getPrefs() as Record<string, unknown>
  let raw: Record<string, unknown> | null = null
  const needRaw =
    (typeof detail?.closeToTray !== "boolean" && typeof cur.closeToTray !== "boolean") ||
    (typeof detail?.quickEntryEnabled !== "boolean" && typeof cur.quickEntryEnabled !== "boolean")
  if (needRaw) {
    try {
      const parsed = JSON.parse(localStorage.getItem("ks.prefs") ?? "null")
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>
    } catch {
      // 无痕模式或存储不可用
    }
  }
  const closeToTray = typeof detail?.closeToTray === "boolean"
    ? detail.closeToTray
    : typeof cur.closeToTray === "boolean"
      ? cur.closeToTray
      : typeof raw?.closeToTray === "boolean"
        ? raw.closeToTray
        : true
  const quickEntryEnabled = typeof detail?.quickEntryEnabled === "boolean"
    ? detail.quickEntryEnabled
    : typeof cur.quickEntryEnabled === "boolean"
      ? cur.quickEntryEnabled
      : typeof raw?.quickEntryEnabled === "boolean"
        ? raw.quickEntryEnabled
        : true
  return { closeToTray, quickEntryEnabled }
}

/** 规范化路径（用于匹配已绑定相同 sourceDir 的既有项目，去掉末尾斜杠）。 */
export function normalizePathKey(p: string): string {
  const trimmed = p.trim()
  if (trimmed === "/" || /^[a-zA-Z]:[\\/]?$/.test(trimmed)) return trimmed.replaceAll("\\", "/")
  return trimmed.replaceAll("\\", "/").replace(/\/+$/, "")
}

/** 将原生拖拽或打开方式传入的路径分成文件夹与普通文件两类（去重、去空）。 */
export function classifyDesktopPaths(entries: readonly DesktopPathEntry[]): { dirs: string[]; files: string[] } {
  const seen = new Set<string>()
  const dirs: string[] = []
  const files: string[] = []
  for (const entry of entries) {
    const clean = entry?.path?.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    if (entry.kind === "dir") dirs.push(clean)
    else if (entry.kind === "file") files.push(clean)
  }
  return { dirs, files }
}

function baseNameOf(p: string): string {
  const norm = p.replaceAll("\\", "/").replace(/\/+$/, "")
  const idx = norm.lastIndexOf("/")
  return idx >= 0 ? norm.slice(idx + 1) : norm
}

export type DesktopPathDropDeps = {
  readOnlyDemo: boolean
  workspaceId?: string
  workspaces: readonly WorkspaceInfo[]
  pythonNeedsSetup: boolean
  openWorkspace: (id: string) => Promise<unknown>
  openLocalFolderAsWorkspace: (dir: string) => Promise<{ workspace?: WorkspaceInfo } | unknown>
  openLocalFileAsWorkspace?: (
    filePath: string,
  ) => Promise<{ workspace?: WorkspaceInfo; initialFile?: string; reused?: boolean } | unknown>
  ensureZeroStateWorkspace: (name: string) => Promise<string | undefined>
  importLocal: (workspaceId: string, paths: string[]) => Promise<{ imported: { path: string; size: number }[]; failed: { path: string; error: string }[] }>
  readImageFile?: (filePath: string) => Promise<File | null>
  attachImages?: (files: File[]) => Promise<unknown>
  refreshFiles: () => Promise<unknown>
  openDataTab: () => void
  onRequirePythonSetup?: (filePaths: string[]) => void
  onError?: (err: unknown) => void
}

function isParentDirRestrictedFallback(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  const e = err as { code?: unknown; status?: unknown }
  return e.code === "parent_dir_restricted" || e.status === 404 || e.status === 405
}

/**
 * 桌面端真路径分发策略：
 * - 拖入/打开文件夹：零拷贝绑定为只读 sourceDir（若已有项目绑定同一路径则直接切换）；
 * - 拖入图片（.png/.jpg/.webp/.gif）：读取字节走 attachImages 附带到输入框；
 * - 零状态拖入/打开单个数据文件：优先零拷贝绑定父目录为只读项目，若父目录受限则优雅回退到本地导入；
 * - 拖入/打开其余数据/文档文件：走本地磁盘直接导入 inputs/（混拖目录+文件时导入到刚绑定的目录工作区，失败项明示错误绝不静默吞掉）。
 */
export async function handleDesktopPathDrop(
  entries: readonly DesktopPathEntry[],
  deps: DesktopPathDropDeps,
): Promise<{ boundDir?: string; boundFile?: string; importedCount: number; attachedImagesCount: number }> {
  if (deps.readOnlyDemo) return { importedCount: 0, attachedImagesCount: 0 }
  const { dirs, files } = classifyDesktopPaths(entries)
  let boundDir: string | undefined
  let activeWsId = deps.workspaceId

  if (dirs.length > 0) {
    const dir = dirs[0]!
    const targetKey = normalizePathKey(dir)
    const existing = deps.workspaces.find((w) => w.sourceDir && normalizePathKey(w.sourceDir) === targetKey)
    try {
      if (existing) {
        await deps.openWorkspace(existing.id)
        activeWsId = existing.id
      } else {
        const res = (await deps.openLocalFolderAsWorkspace(dir)) as { workspace?: WorkspaceInfo } | undefined
        if (res?.workspace?.id) activeWsId = res.workspace.id
      }
      boundDir = dir
    } catch (err) {
      deps.onError?.(err)
      return { importedCount: 0, attachedImagesCount: 0 }
    }
  }

  const imagePaths = files.filter(isImageFilePath)
  const dataPaths = files.filter((p) => !isImageFilePath(p))
  let attachedImagesCount = 0

  if (imagePaths.length > 0 && deps.readImageFile && deps.attachImages) {
    const loaded: File[] = []
    for (const p of imagePaths) {
      const f = await deps.readImageFile(p)
      if (f) loaded.push(f)
    }
    if (loaded.length > 0) {
      await deps.attachImages(loaded)
      attachedImagesCount = loaded.length
    } else {
      deps.onError?.(new Error("无法读取拖入的图片（支持 8 MB 以内的 PNG/JPG/WebP/GIF）。"))
    }
  }

  let importedCount = 0
  if (dataPaths.length > 0) {
    if (deps.pythonNeedsSetup && deps.onRequirePythonSetup) {
      deps.onRequirePythonSetup(dataPaths)
      return { boundDir, importedCount: 0, attachedImagesCount }
    }
    if (dirs.length === 0 && !activeWsId && dataPaths.length === 1 && deps.openLocalFileAsWorkspace) {
      try {
        const bound = (await deps.openLocalFileAsWorkspace(dataPaths[0]!)) as
          | { workspace?: WorkspaceInfo; initialFile?: string; reused?: boolean }
          | undefined
        if (bound?.workspace?.id) {
          return {
            boundDir: bound.workspace.sourceDir ?? boundDir,
            boundFile: bound.initialFile,
            importedCount: 0,
            attachedImagesCount,
          }
        }
      } catch (err) {
        if (!isParentDirRestrictedFallback(err)) {
          deps.onError?.(err)
          return { boundDir, importedCount: 0, attachedImagesCount }
        }
      }
    }
    try {
      const targetWs = activeWsId || (await deps.ensureZeroStateWorkspace(stemProjectName(baseNameOf(dataPaths[0]!))))
      if (targetWs) {
        const res = await deps.importLocal(targetWs, dataPaths)
        importedCount = res.imported.length
        if (importedCount > 0) {
          await deps.refreshFiles()
          deps.openDataTab()
        }
        if (res.failed.length > 0) {
          const detail = res.failed
            .slice(0, 3)
            .map((f) => `${baseNameOf(f.path)}：${f.error}`)
            .join("；")
          deps.onError?.(new Error(`部分文件未能导入：${detail}`))
        }
      }
    } catch (err) {
      deps.onError?.(err)
    }
  }
  return { boundDir, importedCount, attachedImagesCount }
}

export type DesktopMenuDeps = {
  readOnlyDemo: boolean
  workspaceId?: string
  threadId?: string
  workspaces: readonly WorkspaceInfo[]
  canvasDetached?: boolean
  toggleSidebar: () => void
  detachCanvas: () => void
  openProjectWindow?: (opts?: { workspaceId?: string | null; threadId?: string | null }) => Promise<unknown>
  openWorkspace: (id: string) => Promise<unknown>
  openLocalFolderAsWorkspace: (dir: string) => Promise<unknown>
  pickDirectory: () => Promise<string | null>
  openExternal: (url: string) => Promise<boolean>
  triggerUpdateCheck: () => void
  exportDiagnostics: (wsId: string, threadId: string) => Promise<void>
  onError?: (err: unknown) => void
}

export async function handleDesktopMenuAction(action: DesktopMenuAction, deps: DesktopMenuDeps): Promise<void> {
  switch (action) {
    case "new-research":
      if (deps.readOnlyDemo) return
      closeSettings()
      closeCommandPalette()
      void newThread("free")
      return
    case "new-window":
      if (deps.readOnlyDemo) return
      await deps.openProjectWindow?.({ workspaceId: deps.workspaceId ?? null })
      return
    case "open-folder": {
      if (deps.readOnlyDemo) return
      const picked = await deps.pickDirectory()
      if (!picked) return
      const key = normalizePathKey(picked)
      const existing = deps.workspaces.find((w) => w.sourceDir && normalizePathKey(w.sourceDir) === key)
      try {
        if (existing) await deps.openWorkspace(existing.id)
        else await deps.openLocalFolderAsWorkspace(picked)
      } catch (err) {
        deps.onError?.(err)
      }
      return
    }
    case "open-settings":
      openSettings()
      return
    case "open-environment":
      openSettingsTab(ENVIRONMENT_SETTINGS_TAB)
      return
    case "toggle-sidebar":
      deps.toggleSidebar()
      return
    case "toggle-canvas":
      closeSettings()
      closeCommandPalette()
      if (deps.canvasDetached) deps.detachCanvas()
      else togglePanel()
      return
    case "detach-canvas":
      deps.detachCanvas()
      return
    case "toggle-theme": {
      const cur = getPrefs().theme
      const prefersDark =
        typeof window !== "undefined" && typeof window.matchMedia === "function"
          ? window.matchMedia("(prefers-color-scheme: dark)").matches
          : false
      const next = cur === "dark" ? "light" : cur === "light" ? "dark" : prefersDark ? "light" : "dark"
      setPrefs({ theme: next })
      return
    }
    case "check-update":
      deps.triggerUpdateCheck()
      return
    case "export-diagnostics":
      if (deps.workspaceId && deps.threadId && !deps.readOnlyDemo) {
        await deps.exportDiagnostics(deps.workspaceId, deps.threadId)
      } else {
        setPrefs({ settingsTab: ENVIRONMENT_SETTINGS_TAB })
        openSettings()
      }
      return
    case "open-docs":
      await deps.openExternal(DOCS_URL)
      return
  }
}

export type QuickEntrySubmitDeps = {
  readOnlyDemo: boolean
  workspaceId?: string
  threadId?: string
  hasActiveTurn: boolean
  hasItems: boolean
  workspaces: readonly WorkspaceInfo[]
  openWorkspace: (id: string, opts?: { threadId?: string; freshThread?: boolean }) => Promise<unknown>
  ensureZeroStateWorkspace: (name: string) => Promise<string | undefined>
  startNewThread: () => void
  sendPrompt: (prompt: string) => Promise<unknown>
  focusWindow?: () => Promise<unknown>
  onError?: (err: unknown) => void
}

/** 处理 Quick Entry 浮窗提交：切换到目标项目并在新/空闲研究中自动发起研究。 */
export async function handleQuickEntrySubmit(
  payload: { prompt: string; workspaceId?: string | null },
  deps: QuickEntrySubmitDeps,
): Promise<boolean> {
  const prompt = payload.prompt?.trim()
  if (deps.readOnlyDemo || !prompt) return false
  closeSettings()
  closeCommandPalette()
  void deps.focusWindow?.()

  const requestedWs = payload.workspaceId?.trim() || undefined
  const knownRequested = requestedWs && deps.workspaces.some((w) => w.id === requestedWs) ? requestedWs : undefined
  try {
    if (requestedWs && requestedWs !== deps.workspaceId) {
      const opened = await deps.openWorkspace(requestedWs, { freshThread: true })
      if (opened === false) {
        if (knownRequested) return false
        if (!deps.workspaceId) {
          if (deps.workspaces.length > 0) {
            await deps.openWorkspace(deps.workspaces[0]!.id, { freshThread: true })
          } else {
            const created = await deps.ensureZeroStateWorkspace(stemProjectName(prompt))
            if (!created) return false
          }
        }
      }
    } else if (!deps.workspaceId) {
      if (deps.workspaces.length > 0) {
        await deps.openWorkspace(knownRequested ?? deps.workspaces[0]!.id, { freshThread: true })
      } else {
        const created = await deps.ensureZeroStateWorkspace(stemProjectName(prompt))
        if (!created) return false
      }
    } else if (deps.threadId && (deps.hasActiveTurn || deps.hasItems)) {
      deps.startNewThread()
    }
    await deps.sendPrompt(prompt)
    return true
  } catch (err) {
    deps.onError?.(err)
    return false
  }
}

export async function downloadThreadDiagnostics(wsId: string, threadId: string): Promise<void> {
  try {
    const view = await api.diagnostics(wsId, threadId)
    const exported = await api.exportDiagnostics(wsId, threadId, { snapshotId: view.snapshotId })
    const blob = new Blob([JSON.stringify(exported, null, 2)], { type: "application/json;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `kausal-diagnostics-${threadId.slice(0, 8)}.json`
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch {
    setPrefs({ settingsTab: ENVIRONMENT_SETTINGS_TAB })
    openSettings()
  }
}
