import { GitBranch, Menu, PanelLeft, PanelRight } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { LazyBoundary, retryableLazy } from "./components/ErrorBoundary"
type CanvasComponent = typeof import("./components/Canvas")["Canvas"]
let resolvedCanvas: CanvasComponent | null = null
let canvasPromise: Promise<{ default: CanvasComponent }> | null = null
const loadCanvas = () => (canvasPromise ??= import("./components/Canvas").then((m) => {
  resolvedCanvas = m.Canvas
  return { default: m.Canvas }
}).catch((err) => {
  canvasPromise = null
  throw err
}))
const LazyCanvas = retryableLazy(loadCanvas)
const CommandPalette = retryableLazy(() => import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette })))
const SettingsDialog = retryableLazy(() => import("./components/Settings").then((m) => ({ default: m.SettingsDialog })))

function CanvasSlot(props: React.ComponentProps<CanvasComponent>) {
  if (resolvedCanvas) {
    const SyncCanvas = resolvedCanvas
    return <SyncCanvas {...props} />
  }
  return (
    <LazyBoundary label="画布" fallback={<div className="grid h-full place-items-center bg-sunk text-xs text-mute">正在加载画布…</div>}>
      <LazyCanvas {...props} />
    </LazyBoundary>
  )
}
import { getPrefs, matchShortcut, usePrefs } from "./prefs"
import type { PythonRuntimeStatusView } from "../../../packages/contract/src"
import { DesktopStatusBar } from "./components/DesktopStatusBar"
import { DesktopTitlebar, DesktopWindowControls, handleDesktopDragMouseDown, useDesktopWindowChrome } from "./components/DesktopTitlebar"
import { EngineRecoveryBanner } from "./components/EngineRecoveryBanner"
import { PythonSetupModal, PythonSetupPill } from "./components/PythonRuntimePanel"
import { Sidebar } from "./components/Sidebar"
import { dispatchQuickOpen, dispatchSidebarTab } from "./components/SidebarFilesPanel"
import { Thread } from "./components/Thread"
import { WorkflowStageBadge } from "./components/WorkflowHealth"
import { isImeComposing, useModalFocus } from "./focus"
import { tidyPaths } from "./hygiene"
import { isTauriDesktop, openExternalUrl, setDesktopWindowTheme, syncDesktopBusyState, updateDesktopTrayStatus } from "./lib/desktop-bridge"
import { pythonRuntimeApi } from "./lib/python-runtime-api"
import { maybeSendDesktopNotify } from "./lib/turn-notify"
import { useDesktopIntegration } from "./lib/use-desktop-integration"
import { attachImages, boot, closeCommandPalette, closeDrawer, closePanel, closeSettings, ensureZeroStateWorkspace, isImageFile, newThread, openSettings, openThread, stemProjectName, toggleCommandPalette, togglePanel, upload, useStore } from "./store"

const SIDEBAR_KEY = "ks.sidebar"
export const CANVAS_WIDTH_KEY = "ks.canvasWidth"
export const CANVAS_WIDTH_MIN = 340
export const CANVAS_WIDTH_MAX = 920

export function clampCanvasWidth(width: number, viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1440): number {
  const max = Math.max(CANVAS_WIDTH_MIN, Math.min(Math.floor(viewportWidth * 0.68), CANVAS_WIDTH_MAX))
  return Math.min(max, Math.max(CANVAS_WIDTH_MIN, Math.round(width)))
}

const readSidebar = () => { try { return localStorage.getItem(SIDEBAR_KEY) !== "0" } catch { return true } }
const readCanvasWidth = (): number | null => {
  try {
    const raw = localStorage.getItem(CANVAS_WIDTH_KEY)
    if (!raw) return null
    const n = Number(raw)
    return Number.isFinite(n) && n >= CANVAS_WIDTH_MIN ? clampCanvasWidth(n) : null
  } catch {
    return null
  }
}
const headerBtn = "grid size-8 shrink-0 place-items-center rounded-md text-soft hover:bg-hover hover:text-ink"

function Drawer({ side, label, wide, onClose, children }: { side: "left" | "right"; label: string; wide?: boolean; onClose: () => void; children: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  useModalFocus(box, onClose)
  useEffect(() => { box.current?.querySelector<HTMLElement>("button,a[href],input")?.focus() }, [])
  return (
    <div className="fixed inset-0 z-30 lg:hidden" role="dialog" aria-modal="true" aria-label={label}>
      <button aria-label="关闭" tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div ref={box} className={`absolute top-0 bottom-0 shadow-pop ${wide ? "w-full" : "w-72 max-w-[86vw]"} ${side === "left" ? "slide-left left-0" : "slide-right right-0"}`}>{children}</div>
    </div>
  )
}

function useWide() {
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 1024px)").matches)
  useEffect(() => { const m = window.matchMedia("(min-width: 1024px)"); const on = () => setWide(m.matches); m.addEventListener("change", on); return () => m.removeEventListener("change", on) }, [])
  return wide
}

function useXl() {
  const [xl, setXl] = useState(() => window.matchMedia("(min-width: 1280px)").matches)
  useEffect(() => { const m = window.matchMedia("(min-width: 1280px)"); const on = () => setXl(m.matches); m.addEventListener("change", on); return () => m.removeEventListener("change", on) }, [])
  return xl
}

/** 画布开关：有结果、交付或输入数据时显示计数。 */
function CanvasButton({ open }: { open: boolean }) {
  const count = useStore((s) => s.threadId ? s.deliveries.filter((d) => d.threadId === s.threadId).length + s.results.filter((r) => r.threadId === s.threadId).length : s.files.inputs.length + (s.files.sourceFiles?.length ?? 0))
  return (
    <button aria-label={open ? "收起交付与文件" : "打开交付与文件"} aria-expanded={open} title="查看数据、结果、产物与审计" onClick={togglePanel} onMouseEnter={() => void loadCanvas()} onFocus={() => void loadCanvas()}
      className={`flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-[13px] ${open ? "bg-hover text-ink" : "text-soft hover:bg-hover hover:text-ink"}`}>
      <PanelRight size={16} />
      {count ? <span className="num rounded-full bg-accent px-1.5 text-[11px] leading-[18px] font-medium text-accent-ink">{count}</span> : null}
    </button>
  )
}

/** 标题旁的研究状态。 */
function StatusChip() {
  const running = useStore((s) => !!s.turnId); const waiting = useStore((s) => s.pending.some((p) => p.threadId === s.threadId)); const has = useStore((s) => !!s.threadId)
  if (!has) return null
  const base = "hidden shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium sm:flex"
  if (waiting) return <span className={`${base} bg-warn-soft text-warn`}><span className="pulse-dot size-1.5 rounded-full bg-warn" />等你决定</span>
  if (running) return <span className={`${base} bg-accent-soft text-accent`}><span className="pulse-dot size-1.5 rounded-full bg-accent" />进行中</span>
  return null
}

function ForkOrigin() {
  const origin = useStore((s) => { const me = s.threads.find((t) => t.id === s.threadId); return me?.forkedFrom ? s.threads.find((t) => t.id === me.forkedFrom) ?? { id: me.forkedFrom, title: "原研究" } : undefined })
  if (!origin) return null
  return <button onClick={() => void openThread(origin.id)} title={`分叉自：${origin.title}`} className="hidden max-w-48 shrink items-center gap-1 truncate rounded-md px-1.5 py-0.5 text-xs text-mute hover:bg-hover hover:text-ink md:flex"><GitBranch size={12} className="shrink-0" /><span className="truncate">{origin.title}</span></button>
}

/** 单一标准工作流下顶栏保持极简，不再展示「严格受管」锁标。 */
export function ModeBadge() {
  return null
}

export function App() {
  const booted = useStore((s) => s.booted)
  const bootError = useStore((s) => s.bootError)
  const workspaceId = useStore((s) => s.workspaceId)
  const workspaceName = useStore((s) => (s.workspaces ?? []).find((w) => w.id === s.workspaceId)?.name)
  const threadId = useStore((s) => s.threadId)
  const title = useStore((s) => s.threads.find((t) => t.id === s.threadId)?.title ?? (s.threadId ? "研究" : undefined))
  const panelOpen = useStore((s) => s.panelOpen)
  const drawerOpen = useStore((s) => s.drawerOpen)
  const previewing = useStore((s) => !!s.preview)
  const wide = useWide()
  const xl = useXl()
  const [left, setLeft] = useState(false)
  const [sidebar, setSidebar] = useState(readSidebar)
  const autoCollapsedSidebarRef = useRef(false)
  const [drag, setDrag] = useState(false)
  const [canvasExpanded, setCanvasExpanded] = useState(false)
  const [canvasWidth, setCanvasWidth] = useState<number | null>(readCanvasWidth)
  const [resizingCanvas, setResizingCanvas] = useState(false)
  const canvasAsideRef = useRef<HTMLElement>(null)
  const resizeDragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null)
  const lastWs = useRef(workspaceId)

  useEffect(() => {
    if (!panelOpen || lastWs.current !== workspaceId) {
      lastWs.current = workspaceId
      setCanvasExpanded(false)
    }
  }, [panelOpen, workspaceId])
  useEffect(() => {
    if (wide && drawerOpen) closeDrawer()
  }, [wide, drawerOpen])
  useEffect(() => {
    if (wide && !xl && panelOpen) {
      setSidebar((open) => {
        if (open) {
          autoCollapsedSidebarRef.current = true
          return false
        }
        return open
      })
    } else if ((!panelOpen || xl) && autoCollapsedSidebarRef.current) {
      autoCollapsedSidebarRef.current = false
      setSidebar(true)
    }
  }, [wide, xl, panelOpen])
  useEffect(() => { void boot() }, [])
  useEffect(() => {
    if (!booted) return
    const timer = setTimeout(() => { void loadCanvas() }, 250)
    return () => clearTimeout(timer)
  }, [booted])

  const settingsOpen = useStore((s) => s.settingsOpen)
  const commandPaletteOpen = useStore((s) => s.commandPaletteOpen)
  const [paletteLoaded, setPaletteLoaded] = useState(false)
  useEffect(() => { if (commandPaletteOpen) setPaletteLoaded(true) }, [commandPaletteOpen])
  const readOnlyDemo = useStore((s) => s.readOnlyDemo)
  const theme = usePrefs((p) => p.theme)
  const [pythonStatus, setPythonStatus] = useState<PythonRuntimeStatusView | null>(null)
  const [pythonModalOpen, setPythonModalOpen] = useState(false)
  const [pendingUploadFiles, setPendingUploadFiles] = useState<File[] | null>(null)
  const pendingUploadFilesRef = useRef<File[] | null>(null)
  pendingUploadFilesRef.current = pendingUploadFiles
  const pythonInstalling = Boolean(
    pythonStatus &&
      ["probing", "downloading_python", "creating_venv", "installing_packages", "verifying"].includes(
        pythonStatus.install.phase,
      ),
  )
  const runningTurnId = useStore((s) => s?.turnId)
  const runningIds = useStore((s) => s?.runningIds)
  const pendingCount = useStore((s) => s?.pending?.length ?? 0)
  const hasRunningWork = !readOnlyDemo && (!!runningTurnId || (runningIds?.length ?? 0) > 0)
  const desktopMode = isTauriDesktop()
  const { platform: desktopPlatform, maximized: desktopMaximized, setMaximized: setDesktopMaximized } = useDesktopWindowChrome()
  const hasRunningWorkRef = useRef(hasRunningWork)
  hasRunningWorkRef.current = hasRunningWork
  useLayoutEffect(() => {
    if (!hasRunningWork) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!hasRunningWorkRef.current) return
      e.preventDefault()
      e.returnValue = ""
    }
    window.addEventListener("beforeunload", onBeforeUnload)
    return () => window.removeEventListener("beforeunload", onBeforeUnload)
  }, [hasRunningWork])

  // 桌面端集成：同步窗口亮/暗主题、托盘运行状态、繁忙关闭守卫与外部链接。
  useEffect(() => {
    if (!desktopMode) return
    void setDesktopWindowTheme(theme === "system" ? null : theme)
  }, [desktopMode, theme])
  useEffect(() => {
    if (!desktopMode) return
    const reason = pythonInstalling ? "正在准备计算环境" : hasRunningWork ? "当前有正在进行的研究任务" : ""
    void syncDesktopBusyState(hasRunningWork || pythonInstalling, reason)
  }, [desktopMode, hasRunningWork, pythonInstalling])
  const runningTaskCount = runningTurnId && threadId && !(runningIds ?? []).includes(threadId)
    ? (runningIds?.length ?? 0) + 1
    : (runningIds?.length ?? 0)
  useEffect(() => {
    if (!desktopMode || readOnlyDemo) return
    void updateDesktopTrayStatus(runningTaskCount, pendingCount)
  }, [desktopMode, readOnlyDemo, runningTaskCount, pendingCount])
  useEffect(() => {
    if (!desktopMode) return
    const onDocClick = (e: MouseEvent) => {
      const a = (e.target as HTMLElement | null)?.closest("a[href]") as HTMLAnchorElement | null
      if (!a) return
      const href = a.getAttribute("href") ?? ""
      if (!/^https?:\/\//i.test(href)) return
      try {
        if (new URL(href, window.location.origin).origin === window.location.origin) return
      } catch {
        return
      }
      e.preventDefault()
      void openExternalUrl(href)
    }
    document.addEventListener("click", onDocClick)
    return () => document.removeEventListener("click", onDocClick)
  }, [desktopMode])

  // 启动后仅做极速只读探测，绝不偷跑下载；同时监听设置页中的运行时变更保持顶栏同步。
  useEffect(() => {
    if (!booted || readOnlyDemo) return
    const ctrl = new AbortController()
    const syncStatus = (ev?: Event) => {
      const detail = (ev as CustomEvent<PythonRuntimeStatusView> | undefined)?.detail
      if (detail && detail.schema === "killstata_python_runtime") {
        setPythonStatus(detail)
        return
      }
      void pythonRuntimeApi.status(false, ctrl.signal).then((s) => {
        if (!ctrl.signal.aborted) setPythonStatus(s)
      }).catch(() => {})
    }
    syncStatus()
    window.addEventListener("ks-python-runtime-changed", syncStatus)
    return () => {
      ctrl.abort()
      window.removeEventListener("ks-python-runtime-changed", syncStatus)
    }
  }, [booted, readOnlyDemo])

  const workspaceIdRef = useRef(workspaceId)
  workspaceIdRef.current = workspaceId
  const flushPendingUploadRef = useRef((files: File[]) => {
    const firstData = files[0]
    if (!firstData) return
    if (!workspaceIdRef.current) {
      void ensureZeroStateWorkspace(stemProjectName(firstData.name)).then((wsId) => {
        if (wsId) void upload(files)
      })
    } else {
      void upload(files)
    }
  })

  useEffect(() => {
    if (!pythonInstalling) return
    return pythonRuntimeApi.subscribeInstall((progress) => {
      setPythonStatus((cur) => (cur ? { ...cur, install: progress } : cur))
      if (progress.phase === "ready") {
        maybeSendDesktopNotify({ enabled: getPrefs().desktopNotify, title: "Kausal", body: "计算环境已准备就绪，可以开始数据分析。", tag: "python-ready" })
        void pythonRuntimeApi.status(true).then((fresh) => {
          setPythonStatus(fresh)
          setPythonModalOpen(false)
          const queued = pendingUploadFilesRef.current
          if (queued?.length) {
            pendingUploadFilesRef.current = null
            setPendingUploadFiles(null)
            flushPendingUploadRef.current(queued)
          }
          const queuedPaths = pendingImportPathsRef.current
          if (queuedPaths?.length) {
            pendingImportPathsRef.current = null
            desktopRef.current.clearPendingImport()
            void desktopRef.current.runPathImportNow(queuedPaths)
          }
        }).catch(() => {})
      }
    })
  }, [pythonInstalling])

  const toggleSidebar = () => {
    autoCollapsedSidebarRef.current = false
    setSidebar((v) => { try { localStorage.setItem(SIDEBAR_KEY, v ? "0" : "1") } catch { /* 无痕模式下不记忆 */ } return !v })
  }
  const desktop = useDesktopIntegration({
    booted,
    readOnlyDemo,
    pythonStatus,
    toggleSidebar,
    onOpenPythonModal: () => setPythonModalOpen(true),
  })
  const desktopRef = useRef(desktop)
  desktopRef.current = desktop
  const pendingImportPathsRef = useRef<string[] | null>(null)
  pendingImportPathsRef.current = desktop.pendingImportPaths
  const keyState = useRef({ toggleSidebar, settingsOpen, readOnlyDemo, sidebar })
  keyState.current = { toggleSidebar, settingsOpen, readOnlyDemo, sidebar }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposing(e)) return
      if (document.querySelector('[data-shortcut-recorder="1"]')) return
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === "1" || e.key === "2")) {
        e.preventDefault()
        const wasCollapsed = !keyState.current.sidebar
        if (wasCollapsed) { setSidebar(true); try { localStorage.setItem(SIDEBAR_KEY, "1") } catch { /* ignore */ } }
        dispatchSidebarTab(e.key === "1" ? "research" : "files", { persistForMount: wasCollapsed })
        return
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "p" && !keyState.current.readOnlyDemo) {
        e.preventDefault(); dispatchQuickOpen("files"); return
      }
      const s = getPrefs().shortcuts
      if (matchShortcut(e, s.toggleSidebar)) { e.preventDefault(); keyState.current.toggleSidebar(); return }
      if (matchShortcut(e, s.searchThreads)) { e.preventDefault(); toggleCommandPalette(); return }
      if (matchShortcut(e, s.toggleCanvas)) { e.preventDefault(); closeSettings(); closeCommandPalette(); togglePanel(); return }
      if (matchShortcut(e, s.newResearch)) { if (!keyState.current.readOnlyDemo) { e.preventDefault(); closeSettings(); closeCommandPalette(); newThread("free") }; return }
      if (matchShortcut(e, s.openSettings)) { e.preventDefault(); if (keyState.current.settingsOpen) closeSettings(); else openSettings() }
    }
    window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey)
  }, [])

  const onResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const measured = canvasAsideRef.current?.getBoundingClientRect().width
    const startWidth = measured && measured > 0 ? measured : (canvasWidth ?? (previewing ? 640 : 460))
    resizeDragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth }
    e.currentTarget.setPointerCapture?.(e.pointerId)
    setResizingCanvas(true)
  }

  const onResizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const dragState = resizeDragRef.current
    if (!dragState || dragState.pointerId !== e.pointerId) return
    const next = clampCanvasWidth(dragState.startWidth + (dragState.startX - e.clientX))
    setCanvasWidth(next)
  }

  const finishResize = (e: React.PointerEvent<HTMLDivElement>) => {
    const dragState = resizeDragRef.current
    if (!dragState || dragState.pointerId !== e.pointerId) return
    const finalWidth = clampCanvasWidth(dragState.startWidth + (dragState.startX - e.clientX))
    resizeDragRef.current = null
    setResizingCanvas(false)
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture?.(e.pointerId)
    }
    setCanvasWidth(finalWidth)
    try { localStorage.setItem(CANVAS_WIDTH_KEY, String(finalWidth)) } catch { /* 无痕模式下不记忆 */ }
  }

  const resetCanvasWidth = () => {
    setCanvasWidth(null)
    try { localStorage.removeItem(CANVAS_WIDTH_KEY) } catch { /* 无痕模式下不记忆 */ }
  }

  if (!booted) return (
    <div className="flex h-full flex-col bg-bg">
      <DesktopTitlebar />
      <div className="grid flex-1 place-items-center text-sm text-mute">
        {desktopMode ? "正在初始化 Kausal 研究引擎…" : "正在连接本地服务…"}
      </div>
    </div>
  )
  if (bootError) return (
    <div className="flex h-full flex-col bg-bg">
      <DesktopTitlebar />
      <div className="grid flex-1 place-items-center px-4">
        <div role="alert" className="flex w-full max-w-sm flex-col items-center rounded-2xl border border-line bg-card p-6 text-center shadow-card">
          <p className="text-sm font-medium text-ink">{desktopMode ? "本地研究引擎连接异常" : "无法连接本地服务"}</p>
          <p className="mt-1.5 break-words text-xs leading-relaxed text-soft">{tidyPaths(bootError)}</p>
          <button
            type="button"
            onClick={() => void boot()}
            className="mt-4 rounded-lg bg-accent px-4 py-1.5 text-sm font-medium text-accent-ink hover:opacity-90"
          >
            重试
          </button>
        </div>
      </div>
    </div>
  )

  const customCanvasStyle = !canvasExpanded && canvasWidth !== null
    ? { width: `${clampCanvasWidth(canvasWidth)}px` }
    : undefined
  const isMacDesktop = desktopMode && desktopPlatform === "darwin"
  const isWinLinuxDesktop = desktopMode && desktopPlatform !== "darwin"
  const headerClass = isMacDesktop
    ? `relative flex h-11 shrink-0 select-none items-center gap-1.5 pr-2.5 ${!sidebar ? "pl-[76px]" : "pl-2.5 max-lg:pl-[76px]"}`
    : isWinLinuxDesktop
      ? `relative flex h-11 shrink-0 select-none items-center gap-1.5 pl-2.5 ${panelOpen ? "pr-2.5 max-lg:pr-[138px]" : "pr-[138px]"}`
      : "relative flex h-11 shrink-0 items-center gap-1.5 px-2.5"

  return (
    <div className={`ks-app-shell flex h-full flex-col overflow-hidden ${resizingCanvas ? "select-none" : ""}`}>
      {isWinLinuxDesktop ? (
        <div className="fixed top-0 right-0 z-[60] flex h-11 items-stretch">
          <DesktopWindowControls maximized={desktopMaximized} onMaximizedChange={setDesktopMaximized} />
        </div>
      ) : null}
      <div className="relative flex min-h-0 flex-1 overflow-hidden"
      onDragOver={(e) => {
        if ([...e.dataTransfer.types].includes("Files")) {
          e.preventDefault()
          if (!desktopMode) setDrag(true)
        }
      }}
      onDragLeave={(e) => { if (!e.relatedTarget) setDrag(false) }}
      onDrop={(e) => {
        e.preventDefault(); setDrag(false)
        if (desktopMode) return
        const files = [...e.dataTransfer.files]
        const imgs = files.filter(isImageFile)
        const dataFiles = files.filter((f) => !isImageFile(f))
        if (imgs.length) void attachImages(imgs)
        if (dataFiles.length) {
          if (pythonStatus && !pythonStatus.ready && !readOnlyDemo) {
            setPendingUploadFiles(dataFiles)
            setPythonModalOpen(true)
          } else {
            flushPendingUploadRef.current(dataFiles)
          }
        }
      }}>
      {sidebar ? <aside aria-label="研究列表" className="hidden w-[256px] shrink-0 border-r border-line lg:block"><Sidebar onToggle={toggleSidebar} desktopPlatform={desktopPlatform} /></aside> : null}
      <div className={`@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-bg ${panelOpen && canvasExpanded ? "lg:hidden" : ""}`}>
        <header
          onMouseDown={desktopMode ? (e) => handleDesktopDragMouseDown(e, setDesktopMaximized) : undefined}
          className={headerClass}
        >
          <button aria-label="打开研究列表" onClick={() => setLeft(true)} className={`${headerBtn} lg:hidden`}><Menu size={18} /></button>
          {!sidebar ? <button aria-label="展开研究列表" title="研究列表（⌘B）" onClick={toggleSidebar} className={`${headerBtn} hidden lg:grid`}><PanelLeft size={16} /></button> : null}
          {threadId ? (
            <div aria-label="当前研究路径" className="flex min-w-0 items-center gap-1.5 px-1 text-[13.5px]">
              {workspaceName ? (
                <>
                  <span className="max-w-36 shrink-0 truncate text-mute" title={workspaceName}>{workspaceName}</span>
                  <span aria-hidden className="shrink-0 text-mute/60">/</span>
                </>
              ) : null}
              <span className="min-w-0 truncate font-medium text-ink" title={title}>{title ?? "研究"}</span>
            </div>
          ) : null}
          <ModeBadge /><ForkOrigin /><StatusChip /><span className="min-w-1 flex-1" />
          {!desktopMode ? <PythonSetupPill status={pythonStatus} onOpen={() => setPythonModalOpen(true)} /> : null}
          <WorkflowStageBadge />
          <CanvasButton open={wide ? panelOpen : drawerOpen} />
        </header>
        <EngineRecoveryBanner
          crash={desktopMode && !readOnlyDemo ? desktop.engineCrash : null}
          restarting={desktop.restartingEngine}
          restartError={desktop.restartEngineError}
          onRestart={desktop.restartEngine}
        />
        <Thread />
      </div>
      {panelOpen ? (
        <aside
          ref={canvasAsideRef}
          aria-label="交付与文件"
          style={customCanvasStyle}
          className={`relative hidden shrink-0 border-l border-line bg-bg lg:block ${resizingCanvas ? "" : "slide-right"} ${canvasExpanded ? "min-w-0 flex-1" : customCanvasStyle ? "" : previewing ? "w-[min(50vw,800px)]" : "w-[min(40vw,460px)]"}`}
        >
          {!canvasExpanded ? (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="调整工作台宽度"
              title="拖动调整宽度，双击恢复默认"
              onPointerDown={onResizePointerDown}
              onPointerMove={onResizePointerMove}
              onPointerUp={finishResize}
              onPointerCancel={finishResize}
              onDoubleClick={resetCanvasWidth}
              className="group absolute top-0 bottom-0 left-0 z-20 -ml-1 flex w-2 cursor-col-resize items-stretch justify-center touch-none"
            >
              <span className={`w-0.5 transition-colors ${resizingCanvas ? "bg-accent" : "bg-transparent group-hover:bg-accent/50"}`} />
            </div>
          ) : null}
          <CanvasSlot
            onClose={closePanel}
            expanded={canvasExpanded}
            onToggleExpand={() => setCanvasExpanded((v) => !v)}
            onDetach={desktop.detachCanvas}
            macTrafficLights={isMacDesktop && !sidebar && canvasExpanded}
            winControlsRight={isWinLinuxDesktop}
          />
        </aside>
      ) : null}
      {commandPaletteOpen || paletteLoaded ? <LazyBoundary label="快捷面板" compact fallback={null}><CommandPalette /></LazyBoundary> : null}
      {settingsOpen ? <LazyBoundary label="设置" fallback={null}><SettingsDialog /></LazyBoundary> : null}
      {left ? <Drawer side="left" label="研究列表" onClose={() => setLeft(false)}><Sidebar onPick={() => setLeft(false)} onClose={() => setLeft(false)} desktopPlatform={desktopPlatform} /></Drawer> : null}
      {!wide && drawerOpen ? (
        <Drawer side="right" label="交付与文件" wide onClose={closePanel}>
          <CanvasSlot onClose={closePanel} macTrafficLights={isMacDesktop} winControlsRight={isWinLinuxDesktop} />
        </Drawer>
      ) : null}
      {pythonModalOpen && pythonStatus ? (
        <PythonSetupModal
          status={pythonStatus}
          onStart={() => {
            void pythonRuntimeApi.startInstall().then((progress) => {
              setPythonStatus((cur) => (cur ? { ...cur, install: progress } : cur))
            }).catch((err) => {
              setPythonStatus((cur) =>
                cur
                  ? {
                      ...cur,
                      install: {
                        phase: "error",
                        percent: 0,
                        message: "无法启动环境准备",
                        error: err instanceof Error ? err.message : String(err),
                      },
                    }
                  : cur,
              )
            })
          }}
          onCancel={() => {
            void pythonRuntimeApi.cancelInstall().then((progress) => {
              setPythonStatus((cur) => (cur ? { ...cur, install: progress } : cur))
            }).catch(() => {})
          }}
          onClose={() => {
            setPythonModalOpen(false)
            setPendingUploadFiles(null)
            desktop.clearPendingImport()
          }}
          onContinueWithoutSetup={
            pendingUploadFiles?.length || desktop.pendingImportPaths?.length
              ? () => {
                  const files = pendingUploadFiles
                  const importPaths = desktop.pendingImportPaths
                  setPendingUploadFiles(null)
                  desktop.clearPendingImport()
                  setPythonModalOpen(false)
                  if (files?.length) flushPendingUploadRef.current(files)
                  if (importPaths?.length) void desktop.runPathImportNow(importPaths)
                }
              : undefined
          }
        />
      ) : null}
      {drag || desktop.nativeDragOverlay ? (
        <div className="pointer-events-none absolute inset-3 z-50 grid place-items-center rounded-2xl border-2 border-dashed border-accent bg-bg/90 text-sm font-medium text-accent">
          {desktop.nativeDragOverlay
            ? desktop.nativeDragOverlay.dirsCount > 0 && desktop.nativeDragOverlay.filesCount === 0
              ? "松开以绑定为只读项目目录（零拷贝）"
              : desktop.nativeDragOverlay.dirsCount > 0
                ? "松开以绑定目录并导入文件"
                : "松开以导入到工作区输入目录（原始数据只读）"
            : "松开以上传到输入目录（原始数据只读）"}
        </div>
      ) : null}
      </div>
      <DesktopStatusBar pythonStatus={pythonStatus} platform={desktopPlatform} readOnlyDemo={readOnlyDemo} />
    </div>
  )
}
