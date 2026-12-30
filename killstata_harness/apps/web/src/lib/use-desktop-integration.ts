// 桌面壳深度集成钩子：原生事件订阅、Dock/打开方式冷启动握手、Windows 快捷键对等与双屏画布双向同步。
import { useEffect, useRef, useState } from "react"
import type { PythonRuntimeStatusView } from "../../../../packages/contract/src"
import { api } from "../api"
import { isImeComposing } from "../focus"
import { isMacPlatform, setPrefs } from "../prefs"
import {
  attachImages, closePanel, ensureZeroStateWorkspace, fail, focusStep, insertFileMention, newThread,
  openLocalFileAsWorkspace, openLocalFolderAsWorkspace, openThread, openWorkspace, refreshFiles, send, setCanvasTab, setDraft,
  setMatrixOpen, setPreview, togglePanel, useStore, type CanvasTab, type PreviewTarget,
} from "../store"
import type { EngineCrashState } from "../components/EngineRecoveryBanner"
import {
  classifyDesktopPaths, downloadThreadDiagnostics, handleDesktopMenuAction, handleDesktopPathDrop,
  handleQuickEntrySubmit, normalizePathKey, readDesktopBehaviorPrefs,
  type DesktopMenuDeps, type DesktopPathDropDeps, type QuickEntrySubmitDeps,
} from "./desktop-actions"
import {
  adjustDesktopZoom, closeDetachedCanvasWindow, type DesktopPathEntry, focusDesktopWindow, getDesktopEngineHealth,
  getDesktopInfo, isTauriDesktop, onDesktopEvent, openDetachedCanvasWindow, openExternalUrl, openProjectWindow,
  pickNativeDirectory, readNativeImageFile, restartDesktopGateway, setDesktopTrayBehavior, setQuickEntryShortcut,
  takePendingOpenPaths,
} from "./desktop-bridge"

export { classifyDesktopPaths, handleDesktopMenuAction, handleDesktopPathDrop, handleQuickEntrySubmit, normalizePathKey }
export type { DesktopMenuDeps, DesktopPathDropDeps, QuickEntrySubmitDeps }

export const CANVAS_SYNC_CHANNEL = "kausal-canvas-sync"
const DESKTOP_NOTIFY_INIT_KEY = "ks.desktopNotifyInit"
const EMPTY_WORKSPACES: readonly import("../../../../packages/contract/src").WorkspaceInfo[] = []

export type CanvasSyncMessage =
  | {
      type: "sync-state"
      ownerWindowLabel?: string
      workspaceId?: string
      threadId?: string
      canvasTab: CanvasTab
      matrixOpen: boolean
      preview?: PreviewTarget | null
    }
  | { type: "dock-back"; ownerWindowLabel?: string; canvasTab?: CanvasTab; matrixOpen?: boolean }
  | { type: "tab-change"; ownerWindowLabel?: string; canvasTab: CanvasTab; matrixOpen: boolean }
  | { type: "fill-draft"; ownerWindowLabel?: string; prompt: string }
  | { type: "insert-mention"; ownerWindowLabel?: string; path: string }
  | { type: "focus-step"; ownerWindowLabel?: string; id: string }
  | { type: "request-state"; ownerWindowLabel?: string }

export type NativeDragOverlayState = {
  dirsCount: number
  filesCount: number
} | null

export function useDesktopIntegration(opts: {
  booted: boolean
  readOnlyDemo: boolean
  pythonStatus: PythonRuntimeStatusView | null
  toggleSidebar: () => void
  onOpenPythonModal: () => void
}) {
  const workspaceId = useStore((s) => s?.workspaceId)
  const workspaces = useStore((s) => s?.workspaces ?? EMPTY_WORKSPACES)
  const threadId = useStore((s) => s?.threadId)
  const turnId = useStore((s) => s?.turnId)
  const itemsCount = useStore((s) => s?.items?.length ?? 0)
  const pendingCount = useStore((s) => s?.pending?.length ?? 0)
  const canvasTab = useStore((s) => s?.canvasTab)
  const matrixOpen = useStore((s) => s?.matrixOpen)
  const preview = useStore((s) => s?.preview)
  const panelOpen = useStore((s) => s?.panelOpen)
  const [nativeDragOverlay, setNativeDragOverlay] = useState<NativeDragOverlayState>(null)
  const [canvasDetached, setCanvasDetached] = useState(false)
  const [pendingImportPaths, setPendingImportPaths] = useState<string[] | null>(null)
  const [engineCrash, setEngineCrash] = useState<EngineCrashState | null>(null)
  const [restartingEngine, setRestartingEngine] = useState(false)
  const [restartEngineError, setRestartEngineError] = useState<string | null>(null)
  const restartingEngineRef = useRef(false)
  restartingEngineRef.current = restartingEngine
  const channelRef = useRef<BroadcastChannel | null>(null)
  const earlyDropQueueRef = useRef<DesktopPathEntry[]>([])
  const earlyQuickEntryRef = useRef<{ prompt: string; workspaceId?: string | null }[]>([])
  const windowLabelRef = useRef("main")
  const lastSyncedBehaviorRef = useRef<{ closeToTray: boolean; quickEntryEnabled: boolean } | null>(null)

  const latestRef = useRef({
    booted: opts.booted,
    readOnlyDemo: opts.readOnlyDemo,
    pythonStatus: opts.pythonStatus,
    toggleSidebar: opts.toggleSidebar,
    onOpenPythonModal: opts.onOpenPythonModal,
    workspaceId,
    workspaces,
    threadId,
    turnId,
    itemsCount,
    pendingCount,
    canvasTab,
    matrixOpen,
    preview,
    panelOpen,
    canvasDetached,
  })
  latestRef.current = {
    booted: opts.booted,
    readOnlyDemo: opts.readOnlyDemo,
    pythonStatus: opts.pythonStatus,
    toggleSidebar: opts.toggleSidebar,
    onOpenPythonModal: opts.onOpenPythonModal,
    workspaceId,
    workspaces,
    threadId,
    turnId,
    itemsCount,
    pendingCount,
    canvasTab,
    matrixOpen,
    preview,
    panelOpen,
    canvasDetached,
  }

  const detachCanvas = () => {
    if (!isTauriDesktop()) return
    const s = latestRef.current
    closePanel()
    void openDetachedCanvasWindow({
      workspaceId: s.workspaceId,
      threadId: s.threadId,
      tab: s.canvasTab,
      matrixOpen: s.matrixOpen,
    }).then((opened) => {
      if (opened) setCanvasDetached(true)
    })
  }
  const detachCanvasRef = useRef(detachCanvas)
  detachCanvasRef.current = detachCanvas

  const dockCanvasBack = () => {
    setCanvasDetached(false)
    void closeDetachedCanvasWindow()
    if (!latestRef.current.panelOpen) togglePanel()
  }

  const makeMenuDeps = (): DesktopMenuDeps => {
    const s = latestRef.current
    return {
      readOnlyDemo: s.readOnlyDemo,
      workspaceId: s.workspaceId,
      threadId: s.threadId,
      workspaces: s.workspaces,
      canvasDetached: s.canvasDetached,
      toggleSidebar: s.toggleSidebar,
      detachCanvas: () => detachCanvasRef.current(),
      openProjectWindow,
      openWorkspace,
      openLocalFolderAsWorkspace,
      pickDirectory: () => pickNativeDirectory("选择项目文件夹"),
      openExternal: openExternalUrl,
      triggerUpdateCheck: () => {
        window.dispatchEvent(new CustomEvent("ks-desktop-check-update"))
      },
      exportDiagnostics: downloadThreadDiagnostics,
      onError: (err) => fail(err),
    }
  }
  const makeMenuDepsRef = useRef(makeMenuDeps)
  makeMenuDepsRef.current = makeMenuDeps

  const dispatchDropEntries = (entries: DesktopPathEntry[]) => {
    const s = latestRef.current
    if (!entries.length || s.readOnlyDemo) return
    if (!s.booted) {
      earlyDropQueueRef.current = [...earlyDropQueueRef.current, ...entries]
      return
    }
    // 桌面端零打断：拖入文件直接导入/绑定，底部状态栏静默展示环境状态，不再弹阻塞弹窗。
    void handleDesktopPathDrop(entries, {
      readOnlyDemo: s.readOnlyDemo,
      workspaceId: s.workspaceId,
      workspaces: s.workspaces,
      pythonNeedsSetup: false,
      openWorkspace,
      openLocalFolderAsWorkspace,
      openLocalFileAsWorkspace,
      ensureZeroStateWorkspace,
      importLocal: (id, ps) => api.importLocal(id, ps),
      readImageFile: readNativeImageFile,
      attachImages,
      refreshFiles,
      openDataTab: () => {
        setMatrixOpen(false)
        setCanvasTab("data")
        if (latestRef.current.canvasDetached) {
          detachCanvasRef.current()
        } else if (!latestRef.current.panelOpen) {
          togglePanel()
        }
      },
      onError: (err) => fail(err),
    })
  }
  const dispatchDropRef = useRef(dispatchDropEntries)
  dispatchDropRef.current = dispatchDropEntries

  const dispatchQuickEntry = (payload: { prompt: string; workspaceId?: string | null }) => {
    const s = latestRef.current
    if (!payload.prompt?.trim() || s.readOnlyDemo) return
    if (!s.booted) {
      earlyQuickEntryRef.current = [...earlyQuickEntryRef.current, payload]
      return
    }
    void handleQuickEntrySubmit(payload, {
      readOnlyDemo: s.readOnlyDemo,
      workspaceId: s.workspaceId,
      threadId: s.threadId,
      hasActiveTurn: Boolean(s.turnId || s.pendingCount > 0),
      hasItems: s.itemsCount > 0,
      workspaces: s.workspaces,
      openWorkspace,
      ensureZeroStateWorkspace,
      startNewThread: () => newThread("free"),
      sendPrompt: (p) => send(p),
      focusWindow: focusDesktopWindow,
      onError: (err) => fail(err),
    })
  }
  const dispatchQuickEntryRef = useRef(dispatchQuickEntry)
  dispatchQuickEntryRef.current = dispatchQuickEntry

  const runPathImportNow = async (filePaths: string[]) => {
    dispatchDropRef.current(filePaths.map((p) => ({ path: p, kind: "file" as const })))
  }

  const restartEngine = async () => {
    if (restartingEngineRef.current) return
    restartingEngineRef.current = true
    setRestartingEngine(true)
    setRestartEngineError(null)
    const res = await restartDesktopGateway()
    if (!res.ok) {
      restartingEngineRef.current = false
      setRestartingEngine(false)
      setRestartEngineError(res.error ?? "重启引擎失败，请稍后重试")
    }
  }

  // 启动与设置页切换时同步托盘关闭行为及 Quick Entry 全局热键开关到 Tauri（按实际变更去重防跨窗抖动）。
  useEffect(() => {
    if (!isTauriDesktop()) return
    void getDesktopInfo().then((info) => {
      if (info?.windowLabel) windowLabelRef.current = info.windowLabel
    })
    const syncBehavior = (ev?: Event) => {
      const detail = (ev as CustomEvent<{ closeToTray?: boolean; quickEntryEnabled?: boolean }> | undefined)?.detail
      const next = readDesktopBehaviorPrefs(detail)
      const prev = lastSyncedBehaviorRef.current
      if (!prev || prev.closeToTray !== next.closeToTray) void setDesktopTrayBehavior(next.closeToTray)
      if (!prev || prev.quickEntryEnabled !== next.quickEntryEnabled) void setQuickEntryShortcut(next.quickEntryEnabled)
      lastSyncedBehaviorRef.current = next
    }
    syncBehavior()
    const onStorage = (e: StorageEvent) => {
      if (e.key === "ks.prefs") syncBehavior()
    }
    window.addEventListener("ks-desktop-prefs-changed", syncBehavior)
    window.addEventListener("storage", onStorage)
    return () => {
      window.removeEventListener("ks-desktop-prefs-changed", syncBehavior)
      window.removeEventListener("storage", onStorage)
    }
  }, [])

  // 桌面端首次启动默认开启失焦原生提醒（尊重用户已显式保存的偏好）。
  useEffect(() => {
    if (!isTauriDesktop()) return
    try {
      if (localStorage.getItem(DESKTOP_NOTIFY_INIT_KEY) === "1") return
      localStorage.setItem(DESKTOP_NOTIFY_INIT_KEY, "1")
      const savedRaw = localStorage.getItem("ks.prefs")
      if (!savedRaw || !savedRaw.includes('"desktopNotify"')) {
        setPrefs({ desktopNotify: true })
      }
    } catch {
      // 无痕或存储不可用时跳过
    }
  }, [])

  // 订阅桌面壳原生事件（拖拽、Dock/打开方式、原生菜单栏、画布拆窗关闭、点击通知回跳）。
  useEffect(() => {
    if (!isTauriDesktop()) return
    return onDesktopEvent((ev) => {
      if (ev.kind === "drag-enter") {
        const { dirs, files } = classifyDesktopPaths(ev.entries)
        setNativeDragOverlay(dirs.length || files.length ? { dirsCount: dirs.length, filesCount: files.length } : null)
        return
      }
      if (ev.kind === "drag-leave") {
        setNativeDragOverlay(null)
        return
      }
      if (ev.kind === "drop") {
        setNativeDragOverlay(null)
        dispatchDropRef.current(ev.entries)
        return
      }
      if (ev.kind === "open-paths") {
        dispatchDropRef.current(ev.entries)
        return
      }
      if (ev.kind === "canvas-closed") {
        setCanvasDetached(false)
        return
      }
      if (ev.kind === "notification-clicked") {
        void focusDesktopWindow()
        if (ev.workspaceId && ev.workspaceId !== latestRef.current.workspaceId) {
          void openWorkspace(ev.workspaceId, ev.threadId ? { threadId: ev.threadId } : {})
        } else if (ev.threadId && ev.threadId !== latestRef.current.threadId) {
          void openThread(ev.threadId)
        }
        return
      }
      if (ev.kind === "quick-entry-submit") {
        dispatchQuickEntryRef.current({ prompt: ev.prompt, workspaceId: ev.workspaceId })
        return
      }
      if (ev.kind === "gateway-crashed") {
        restartingEngineRef.current = false
        setRestartingEngine(false); setRestartEngineError(null)
        setEngineCrash({ message: ev.message, stderrTail: ev.stderrTail, exitCode: ev.exitCode, restartCount: ev.restartCount })
        return
      }
      if (ev.kind === "gateway-restarting") { restartingEngineRef.current = true; setRestartingEngine(true); setRestartEngineError(null); return }
      if (ev.kind === "gateway-recovered") { restartingEngineRef.current = false; setRestartingEngine(false); setRestartEngineError(null); setEngineCrash(null); return }
      if (ev.kind === "menu-action") {
        void handleDesktopMenuAction(ev.action, makeMenuDepsRef.current())
      }
    })
  }, [])

  // 桌面端启动后查询一次引擎健康状态，确保重启前已崩溃的状态也能露出自愈横幅。
  useEffect(() => {
    if (!isTauriDesktop() || opts.readOnlyDemo) return
    void getDesktopEngineHealth().then((health) => {
      if (!health) return
      if (health.state === "crashed") {
        setEngineCrash({
          message: health.lastError ?? undefined,
          stderrTail: health.stderrTail || undefined,
          exitCode: health.exitCode,
          restartCount: health.restartCount,
        })
      } else if (health.state === "restarting") {
        setRestartingEngine(true)
      }
    })
  }, [opts.readOnlyDemo])

  // Windows / Linux 桌面快捷键对等（macOS 由原生菜单栏承接）。
  useEffect(() => {
    if (!isTauriDesktop() || isMacPlatform()) return
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposing(e) || !e.ctrlKey || e.altKey || e.metaKey) return
      if (document.querySelector('[data-shortcut-recorder="1"]')) return
      const key = e.key.toLowerCase()
      if (!e.shiftKey && key === "n") {
        e.preventDefault()
        void handleDesktopMenuAction("new-window", makeMenuDepsRef.current())
        return
      }
      if (!e.shiftKey && key === "o") {
        e.preventDefault()
        void handleDesktopMenuAction("open-folder", makeMenuDepsRef.current())
        return
      }
      if (e.shiftKey && key === "j") {
        e.preventDefault()
        detachCanvasRef.current()
        return
      }
      if (!e.shiftKey && (e.key === "=" || e.key === "+")) {
        e.preventDefault()
        void adjustDesktopZoom("in")
        return
      }
      if (!e.shiftKey && e.key === "-") {
        e.preventDefault()
        void adjustDesktopZoom("out")
        return
      }
      if (!e.shiftKey && e.key === "0") {
        e.preventDefault()
        void adjustDesktopZoom("reset")
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  // 冷启动在 App booted 且非演示态后显式握手并拉取全部待处理路径（含冷启动前到达的缓冲队列及欢迎页交接动作）。
  useEffect(() => {
    if (!opts.booted || opts.readOnlyDemo || !isTauriDesktop()) return
    const queuedEarly = earlyDropQueueRef.current.splice(0)
    try {
      const handoffRaw = sessionStorage.getItem("ks.desktopWelcomePaths")
      if (handoffRaw) {
        sessionStorage.removeItem("ks.desktopWelcomePaths")
        const parsed = JSON.parse(handoffRaw) as DesktopPathEntry[]
        if (Array.isArray(parsed)) queuedEarly.push(...parsed.filter((e) => e && typeof e.path === "string" && (e.kind === "dir" || e.kind === "file")))
      }
      const handoffAction = sessionStorage.getItem("ks.desktopWelcomeAction")
      if (handoffAction) {
        sessionStorage.removeItem("ks.desktopWelcomeAction")
        if (
          handoffAction === "new-research" ||
          handoffAction === "new-window" ||
          handoffAction === "open-folder" ||
          handoffAction === "open-settings" ||
          handoffAction === "open-environment"
        ) {
          void handleDesktopMenuAction(handoffAction, makeMenuDepsRef.current())
        }
      }
    } catch {
      // ignore sessionStorage errors
    }
    if (queuedEarly.length) dispatchDropRef.current(queuedEarly)
    const queuedPrompts = earlyQuickEntryRef.current.splice(0)
    if (queuedPrompts.length) dispatchQuickEntryRef.current(queuedPrompts.at(-1)!)
    void takePendingOpenPaths().then((entries) => {
      if (entries.length) dispatchDropRef.current(entries)
    })
  }, [opts.booted, opts.readOnlyDemo])

  // 双屏画布拆窗 BroadcastChannel 双向同步（按 ownerWindowLabel 隔离，避免多项目窗互相串扰）。
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined" || !isTauriDesktop()) return
    const ch = new BroadcastChannel(CANVAS_SYNC_CHANNEL)
    channelRef.current = ch
    ch.onmessage = (ev: MessageEvent<CanvasSyncMessage>) => {
      const msg = ev.data
      if (!msg || typeof msg !== "object") return
      const myLabel = windowLabelRef.current
      if (msg.ownerWindowLabel && msg.ownerWindowLabel !== myLabel) return
      if (!msg.ownerWindowLabel && !latestRef.current.canvasDetached && myLabel !== "main") return
      if (msg.type === "request-state") {
        const s = latestRef.current
        ch.postMessage({
          type: "sync-state",
          ownerWindowLabel: myLabel,
          workspaceId: s.workspaceId,
          threadId: s.threadId,
          canvasTab: s.canvasTab,
          matrixOpen: s.matrixOpen,
          ...(s.preview ? { preview: s.preview } : {}),
        } satisfies CanvasSyncMessage)
        return
      }
      if (msg.type === "tab-change") {
        setMatrixOpen(Boolean(msg.matrixOpen))
        setCanvasTab(msg.canvasTab)
        return
      }
      if (msg.type === "dock-back") {
        setCanvasDetached(false)
        if (msg.canvasTab) setCanvasTab(msg.canvasTab)
        if (typeof msg.matrixOpen === "boolean") setMatrixOpen(msg.matrixOpen)
        if (!latestRef.current.panelOpen) togglePanel()
        void focusDesktopWindow()
        return
      }
      if (msg.type === "fill-draft" && typeof msg.prompt === "string") {
        setDraft(msg.prompt)
        void focusDesktopWindow()
        return
      }
      if (msg.type === "insert-mention" && typeof msg.path === "string") {
        insertFileMention(msg.path)
        void focusDesktopWindow()
        return
      }
      if (msg.type === "focus-step" && typeof msg.id === "string") {
        focusStep(msg.id)
        void focusDesktopWindow()
      }
    }
    return () => {
      channelRef.current = null
      try { ch.close() } catch { /* ignore */ }
    }
  }, [])

  // 独立画布已打开时，主窗口任何打开画布/预览/三线表动作不再弹出重复内嵌画布，而是同步到独立画布并前置聚焦。
  useEffect(() => {
    if (!canvasDetached || !panelOpen) return
    closePanel()
    void openDetachedCanvasWindow({
      workspaceId,
      threadId,
      tab: canvasTab,
      matrixOpen,
    })
  }, [canvasDetached, panelOpen, workspaceId, threadId, canvasTab, matrixOpen])

  // 主窗口工作区/线程/标签/预览变化时主动推送给独立画布窗口（转发 preview 后清零本身不补发空消息，避免作废副窗在途异步落地）。
  const lastForwardedRef = useRef<{ workspaceId?: string; threadId?: string; canvasTab: CanvasTab; matrixOpen: boolean; hadPreview: boolean } | null>(null)
  useEffect(() => {
    if (!canvasDetached || !channelRef.current) { lastForwardedRef.current = null; return }
    const prev = lastForwardedRef.current
    if (!preview && prev?.hadPreview && prev.workspaceId === workspaceId && prev.threadId === threadId && prev.canvasTab === canvasTab && prev.matrixOpen === matrixOpen) {
      lastForwardedRef.current = { workspaceId, threadId, canvasTab, matrixOpen, hadPreview: false }
      return
    }
    lastForwardedRef.current = { workspaceId, threadId, canvasTab, matrixOpen, hadPreview: Boolean(preview) }
    try {
      channelRef.current.postMessage({
        type: "sync-state",
        ownerWindowLabel: windowLabelRef.current,
        workspaceId,
        threadId,
        canvasTab,
        matrixOpen,
        ...(preview ? { preview } : {}),
      } satisfies CanvasSyncMessage)
      if (preview) setPreview(undefined)
    } catch {
      // 忽略关闭瞬间的 channel 报错
    }
  }, [canvasDetached, workspaceId, threadId, canvasTab, matrixOpen, preview])

  return {
    nativeDragOverlay,
    canvasDetached,
    detachCanvas,
    dockCanvasBack,
    pendingImportPaths,
    runPathImportNow,
    clearPendingImport: () => setPendingImportPaths(null),
    engineCrash,
    restartingEngine,
    restartEngineError,
    restartEngine,
  }
}
