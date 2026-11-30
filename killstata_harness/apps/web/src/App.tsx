import { GitBranch, Lock, Menu, PanelLeft, PanelRight } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { Canvas } from "./components/Canvas"
import { SettingsDialog } from "./components/Settings"
import { getPrefs, matchShortcut } from "./prefs"
import { Sidebar } from "./components/Sidebar"
import { Thread } from "./components/Thread"
import { WorkflowStageBadge } from "./components/WorkflowHealth"
import { useModalFocus } from "./focus"
import { tidyPaths } from "./hygiene"
import { attachImages, boot, closePanel, closeSettings, isImageFile, newThread, openSettings, openThread, setPlanMode, togglePanel, upload, useStore } from "./store"

const SIDEBAR_KEY = "ks.sidebar"
const readSidebar = () => { try { return localStorage.getItem(SIDEBAR_KEY) !== "0" } catch { return true } }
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

/** 画布开关：有结果、交付或输入数据时显示计数。 */
function CanvasButton({ open }: { open: boolean }) {
  const count = useStore((s) => s.threadId ? s.deliveries.filter((d) => d.threadId === s.threadId).length + s.results.filter((r) => r.threadId === s.threadId).length : s.files.inputs.length)
  return (
    <button aria-label={open ? "收起交付与文件" : "打开交付与文件"} aria-expanded={open} title="查看数据、结果、产物与审计" onClick={togglePanel}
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

function ModeBadge() {
  const threadId = useStore((s) => s.threadId)
  const managed = useStore((s) => !!s.threadId && s.threads.find((t) => t.id === s.threadId)?.profile === "managed")
  const readOnlyDemo = useStore((s) => s.readOnlyDemo)
  const [openedFor, setOpenedFor] = useState<string>()
  const [align, setAlign] = useState<"left" | "right">("left")
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const open = !!threadId && openedFor === threadId

  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpenedFor(undefined) }
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpenedFor(undefined); trigger.current?.focus() } }
    window.addEventListener("mousedown", down)
    window.addEventListener("keydown", key, true)
    return () => { window.removeEventListener("mousedown", down); window.removeEventListener("keydown", key, true) }
  }, [open])

  if (!threadId) return null

  const toggle = () => {
    if (!open) {
      const rect = trigger.current?.getBoundingClientRect()
      setAlign(rect && rect.left + 264 > window.innerWidth - 16 ? "right" : "left")
      setOpenedFor(threadId)
    } else {
      setOpenedFor(undefined)
    }
  }

  const switchTo = (profile: "free" | "managed") => {
    setOpenedFor(undefined)
    setPlanMode(false)
    newThread(profile)
  }

  return (
    <div ref={root} className="shrink-0 sm:relative">
      <button
        type="button"
        ref={trigger}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={toggle}
        className={managed
          ? "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-ok-soft px-2 py-0.5 text-xs font-medium text-ok transition-colors hover:bg-ok-soft/80"
          : "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-line bg-sunk px-2 py-0.5 text-xs font-medium text-soft transition-colors hover:bg-hover hover:text-ink"}
      >
        {managed ? <Lock size={11} aria-hidden /> : null}
        <span>{managed ? "严格受管" : "标准模式"}</span>
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label={managed ? "严格受管模式" : "标准模式"}
          className={`rise absolute top-full z-30 mt-1 rounded-xl border border-line bg-card p-3 shadow-lg max-sm:right-2.5 max-sm:left-2.5 sm:w-64 ${align === "right" ? "sm:right-0" : "sm:left-0"}`}
        >
          <p className="text-xs leading-relaxed text-soft">
            {managed ? "零命令行 · 仅用确定性算子与固定预览" : "支持全谱系自由分析"}
          </p>
          <button
            type="button"
            disabled={readOnlyDemo}
            onClick={() => switchTo(managed ? "free" : "managed")}
            className="mt-2.5 flex w-full items-center justify-center rounded-lg border border-line bg-sunk px-2.5 py-1.5 text-xs font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
          >
            {managed ? "新建标准模式研究" : "新建严格受管研究"}
          </button>
        </div>
      ) : null}
    </div>
  )
}

export function App() {
  const booted = useStore((s) => s.booted); const bootError = useStore((s) => s.bootError); const workspaceId = useStore((s) => s.workspaceId); const title = useStore((s) => s.threads.find((t) => t.id === s.threadId)?.title ?? (s.threadId ? "研究" : undefined))
  const panelOpen = useStore((s) => s.panelOpen); const drawerOpen = useStore((s) => s.drawerOpen); const previewing = useStore((s) => !!s.preview)
  const wide = useWide()
  const [left, setLeft] = useState(false); const [sidebar, setSidebar] = useState(readSidebar); const [drag, setDrag] = useState(false); const [canvasExpanded, setCanvasExpanded] = useState(false)
  const lastWs = useRef(workspaceId)
  useEffect(() => {
    if (!panelOpen || lastWs.current !== workspaceId) {
      lastWs.current = workspaceId
      setCanvasExpanded(false)
    }
  }, [panelOpen, workspaceId])
  useEffect(() => { void boot() }, [])
  const settingsOpen = useStore((s) => s.settingsOpen)
  const readOnlyDemo = useStore((s) => s.readOnlyDemo)
  const toggleSidebar = () => setSidebar((v) => { try { localStorage.setItem(SIDEBAR_KEY, v ? "0" : "1") } catch { /* 无痕模式下不记忆 */ } return !v })
  const keyState = useRef({ toggleSidebar, settingsOpen, readOnlyDemo })
  keyState.current = { toggleSidebar, settingsOpen, readOnlyDemo }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return
      if (document.querySelector('[data-shortcut-recorder="1"]')) return
      const s = getPrefs().shortcuts
      if (matchShortcut(e, s.toggleSidebar)) { e.preventDefault(); keyState.current.toggleSidebar(); return }
      if (matchShortcut(e, s.searchThreads)) { e.preventDefault(); closeSettings(); setSidebar(true); setTimeout(() => window.dispatchEvent(new Event("ks-search")), 0); return }
      if (matchShortcut(e, s.toggleCanvas)) { e.preventDefault(); closeSettings(); togglePanel(); return }
      if (matchShortcut(e, s.newResearch)) { if (!keyState.current.readOnlyDemo) { e.preventDefault(); closeSettings(); newThread("free") }; return }
      if (matchShortcut(e, s.openSettings)) { e.preventDefault(); if (keyState.current.settingsOpen) closeSettings(); else openSettings() }
    }
    window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey)
  }, [])
  if (!booted) return <div className="grid h-full place-items-center text-sm text-mute">正在连接本地服务…</div>
  if (bootError) return (
    <div className="grid h-full place-items-center bg-bg px-4">
      <div role="alert" className="flex w-full max-w-sm flex-col items-center rounded-2xl border border-line bg-card p-6 text-center shadow-card">
        <p className="text-sm font-medium text-ink">无法连接本地服务</p>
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
  )
  return (
    <div className="relative flex h-full bg-bg"
      onDragOver={(e) => { if ([...e.dataTransfer.types].includes("Files")) { e.preventDefault(); setDrag(true) } }}
      onDragLeave={(e) => { if (!e.relatedTarget) setDrag(false) }}
      onDrop={(e) => {
        e.preventDefault(); setDrag(false)
        const files = [...e.dataTransfer.files]
        const imgs = files.filter(isImageFile)
        const dataFiles = files.filter((f) => !isImageFile(f))
        if (imgs.length) void attachImages(imgs)
        if (dataFiles.length) void upload(dataFiles)
      }}>
      {sidebar ? <aside aria-label="研究列表" className="hidden w-[256px] shrink-0 border-r border-line lg:block"><Sidebar onToggle={toggleSidebar} /></aside> : null}
      <div className={`@container flex min-w-0 flex-1 flex-col ${panelOpen && canvasExpanded ? "lg:hidden" : ""}`}>
        <header className="relative flex h-11 shrink-0 items-center gap-1.5 px-2.5">
          <button aria-label="打开研究列表" onClick={() => setLeft(true)} className={`${headerBtn} lg:hidden`}><Menu size={18} /></button>
          {!sidebar ? <button aria-label="展开研究列表" title="研究列表（⌘B）" onClick={toggleSidebar} className={`${headerBtn} hidden lg:grid`}><PanelLeft size={16} /></button> : null}
          <span className="min-w-0 truncate px-1 text-[13.5px] font-medium" title={title}>{title ?? ""}</span>
          <ModeBadge /><ForkOrigin /><StatusChip /><span className="min-w-1 flex-1" />
          <WorkflowStageBadge />
          <CanvasButton open={wide ? panelOpen : drawerOpen} />
        </header>
        <Thread />
      </div>
      {panelOpen ? <aside aria-label="交付与文件" className={`slide-right hidden shrink-0 border-l border-line lg:block ${canvasExpanded ? "min-w-0 flex-1" : previewing ? "w-[min(50vw,800px)]" : "w-[min(40vw,460px)]"}`}><Canvas onClose={closePanel} expanded={canvasExpanded} onToggleExpand={() => setCanvasExpanded((v) => !v)} /></aside> : null}
      <SettingsDialog />
      {left ? <Drawer side="left" label="研究列表" onClose={() => setLeft(false)}><Sidebar onPick={() => setLeft(false)} onClose={() => setLeft(false)} /></Drawer> : null}
      {drawerOpen ? <Drawer side="right" label="交付与文件" wide onClose={closePanel}><Canvas onClose={closePanel} /></Drawer> : null}
      {drag ? <div className="pointer-events-none absolute inset-3 z-50 grid place-items-center rounded-2xl border-2 border-dashed border-accent bg-bg/90 text-sm font-medium text-accent">松开以上传到输入目录（原始数据只读）</div> : null}
    </div>
  )
}
