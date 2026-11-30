import { Archive, ArchiveRestore, ArrowDownAZ, Check, ChevronDown, ChevronRight, CirclePlus, Clock, Folder, FolderInput, FolderOpen, FolderPlus, GitBranch, Layers, List, LoaderCircle, Lock, MoreHorizontal, PanelLeft, Pencil, Plus, ScrollText, Search, Settings, SlidersHorizontal, Trash2, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type { ThreadSummary, WorkspaceInfo } from "../../../../packages/contract/src"
import { tr, useLang } from "../prefs"
import { archiveThread, createWorkspace, deleteWorkspace, newThread, openSettings, openThread, openWorkspace, renameThread, renameWorkspace, setPendingThreadProfile, setPlanMode, unarchiveThread, useStore } from "../store"
import { ConventionsDialog } from "./Conventions"
import { Dialog } from "./Dialog"
import { LocalImportDialog } from "./LocalImport"
import { Logo } from "./Logo"

// 左栏的版式参照 deepseek-harness 的侧栏（MIT）；保留多项目树形列表与三段视图菜单，颜色用我们自己的令牌。
const iconBtn = "grid size-7 shrink-0 place-items-center rounded-md text-mute hover:bg-hover hover:text-ink disabled:opacity-40"
const smallIconBtn = "grid size-6 shrink-0 place-items-center rounded-md text-mute hover:bg-hover hover:text-ink"
const menuItem = "flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-1.5 text-left text-[13px] text-soft hover:bg-hover hover:text-ink disabled:opacity-50"
const row = "flex min-h-8 w-full items-center gap-2 rounded-xl px-3 py-[5px] text-left text-[14px] leading-[22px] text-soft hover:bg-hover hover:text-ink"
type Modal =
  | { kind: "conventions"; wsId: string }
  | { kind: "import" }
  | { kind: "newWs" }
  | { kind: "renameWs"; ws: WorkspaceInfo }
  | { kind: "deleteWs"; ws: WorkspaceInfo }
  | { kind: "renameThread"; id: string; name: string }
  | null
type GroupMode = "project" | "flat"
type SortMode = "updated" | "name"
type Archived = "hide" | "show" | "only"
const GROUPS: { id: GroupMode; label: string; Icon: typeof Folder }[] = [{ id: "project", label: "按项目", Icon: Folder }, { id: "flat", label: "单列表", Icon: List }]
const SORTS: { id: SortMode; label: string; Icon: typeof Clock }[] = [{ id: "updated", label: "最近更新", Icon: Clock }, { id: "name", label: "按名称", Icon: ArrowDownAZ }]
const ARCHIVED: { id: Archived; label: string }[] = [{ id: "hide", label: "隐藏已归档" }, { id: "show", label: "显示已归档" }, { id: "only", label: "只看已归档" }]

/** 点外面或按 Esc 关闭弹出层；Esc 后把焦点还给触发按钮。 */
function useDismiss(open: boolean, close: () => void, root: React.RefObject<HTMLElement | null>, trigger: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) close() }
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); close(); trigger.current?.focus() } }
    window.addEventListener("mousedown", down); window.addEventListener("keydown", key, true)
    return () => { window.removeEventListener("mousedown", down); window.removeEventListener("keydown", key, true) }
  }, [open])
}

/** 视图选项：分组方式、排序方式与归档筛选。 */
function ViewMenu({ group, onGroup, sort, onSort, archived, onArchived }: {
  group: GroupMode; onGroup: (v: GroupMode) => void
  sort: SortMode; onSort: (v: SortMode) => void
  archived: Archived; onArchived: (v: Archived) => void
}) {
  const [open, setOpen] = useState(false); const root = useRef<HTMLDivElement>(null); const trigger = useRef<HTMLButtonElement>(null)
  useDismiss(open, () => setOpen(false), root, trigger)
  const closeAndFocus = () => { setOpen(false); trigger.current?.focus() }
  return (
    <div ref={root} className="relative">
      <button type="button" ref={trigger} aria-label="视图选项" title="视图选项" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} className={iconBtn}><SlidersHorizontal size={16} aria-hidden /></button>
      {open ? (
        <div role="menu" aria-label="视图选项" className="rise absolute top-full right-0 z-20 mt-1 min-w-48 rounded-xl border border-line bg-card p-1 shadow-lg">
          <div role="group" aria-label="分组方式">
            <p role="presentation" className="px-2.5 py-1 text-[11px] text-mute">分组方式</p>
            {GROUPS.map((o) => (
              <button type="button" key={o.id} role="menuitemradio" aria-checked={group === o.id} onClick={() => { onGroup(o.id); closeAndFocus() }} className={menuItem}>
                <o.Icon size={13} aria-hidden className="shrink-0 text-mute" />
                <span className="min-w-0 flex-1">{o.label}</span>
                {group === o.id ? <Check size={14} className="shrink-0 text-accent" /> : null}
              </button>
            ))}
          </div>
          <div role="separator" className="my-1 border-t border-line" />
          <div role="group" aria-label="排序方式">
            <p role="presentation" className="px-2.5 py-1 text-[11px] text-mute">排序方式</p>
            {SORTS.map((o) => (
              <button type="button" key={o.id} role="menuitemradio" aria-checked={sort === o.id} onClick={() => { onSort(o.id); closeAndFocus() }} className={menuItem}>
                <o.Icon size={13} aria-hidden className="shrink-0 text-mute" />
                <span className="min-w-0 flex-1">{o.label}</span>
                {sort === o.id ? <Check size={14} className="shrink-0 text-accent" /> : null}
              </button>
            ))}
          </div>
          <div role="separator" className="my-1 border-t border-line" />
          <div role="group" aria-label="已归档的研究">
            <p role="presentation" className="px-2.5 py-1 text-[11px] text-mute">已归档的研究</p>
            {ARCHIVED.map((o) => (
              <button type="button" key={o.id} role="menuitemradio" aria-checked={archived === o.id} onClick={() => { onArchived(o.id); closeAndFocus() }} className={menuItem}>
                <span className="min-w-0 flex-1">{o.label}</span>
                {archived === o.id ? <Check size={14} className="shrink-0 text-accent" /> : null}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}

function ThreadRow({ t, onPick, onRename }: { t: ThreadSummary; onPick?: () => void; onRename: () => void }) {
  const current = useStore((s) => s.threadId === t.id); const running = useStore((s) => s.runningIds.includes(t.id)); const waiting = useStore((s) => s.pending.some((p) => p.threadId === t.id))
  return (
    <div className={`group flex items-center rounded-lg ${current ? "bg-hover" : "hover:bg-hover"}`}>
      <button type="button" onClick={() => { void openThread(t.id); onPick?.() }} aria-current={current} title={t.title}
        className={`flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg py-1 pr-1 pl-2.5 text-left text-[13.5px] leading-[20px] ${current ? "font-medium text-ink" : "text-soft group-hover:text-ink"}`}>
        {t.forkedFrom ? <span role="img" aria-label="分叉的研究" title="从另一个研究分叉而来" className="shrink-0 text-mute"><GitBranch size={12} /></span> : null}
        {t.profile === "managed" ? <span title="仅使用结构化检查与受管估计工具" className="shrink-0 rounded bg-ok-soft px-1 text-[11px] font-medium text-ok">受管</span> : null}
        <span className="min-w-0 flex-1 truncate">{t.title}</span>
        {waiting ? <span className="shrink-0 rounded bg-warn-soft px-1 text-[11px] text-warn">待决定</span> : running ? <LoaderCircle size={13} aria-label="运行中" className="spin shrink-0 text-accent" /> : null}
      </button>
      <span className="hidden shrink-0 pr-1 group-focus-within:flex group-hover:flex max-lg:flex">
        <button type="button" aria-label={`重命名：${t.title}`} title="重命名" onClick={onRename} className={iconBtn}><Pencil size={13} aria-hidden /></button>
        <button type="button" aria-label={`归档：${t.title}`} title="归档" onClick={() => void archiveThread(t.id)} className={iconBtn}><Archive size={13} aria-hidden /></button>
      </span>
    </div>
  )
}

function ActiveThreadList({ activeThreads, archivedThreads, query, view, emptyNote, onPick, onModal, indented = true }: {
  activeThreads: ThreadSummary[]; archivedThreads: ThreadSummary[]; query: string; view: Archived; emptyNote?: string; onPick?: () => void; onModal: (m: Modal) => void; indented?: boolean
}) {
  const emptyActive = !activeThreads.length && !archivedThreads.length
  return (
    <nav aria-label="研究记录" className={indented ? "ml-3 border-l border-line pl-1.5" : "px-1"}>
      <div className="space-y-0.5">
        {activeThreads.map((t) => <ThreadRow key={t.id} t={t} onPick={onPick} onRename={() => onModal({ kind: "renameThread", id: t.id, name: t.title })} />)}
        {archivedThreads.length ? <p className="px-2.5 pt-2 pb-1 text-[11px] text-mute">已归档 {archivedThreads.length}</p> : null}
        {archivedThreads.map((t) => (
          <div key={t.id} className="flex items-center rounded-lg py-0.5 pr-1 pl-2.5 text-[13.5px] text-mute hover:bg-hover">
            <span className="min-w-0 flex-1 truncate" title={t.title}>{t.title}</span>
            <button type="button" aria-label={`恢复：${t.title}`} title="恢复" onClick={() => void unarchiveThread(t.id)} className={iconBtn}><ArchiveRestore size={13} aria-hidden /></button>
          </div>
        ))}
      </div>
      {emptyActive ? (
        <p className="px-2.5 py-1.5 text-xs text-mute">{emptyNote ?? (query ? "没有匹配的研究" : view === "only" ? "没有已归档的研究" : "暂无研究")}</p>
      ) : null}
    </nav>
  )
}

type ProjectNodeProps = {
  w: WorkspaceInfo
  isActive: boolean
  isExpanded: boolean
  onToggleExpand: () => void
  query: string
  view: Archived
  sort: SortMode
  activeThreads: ThreadSummary[]
  archivedThreads: ThreadSummary[]
  cachedThreads?: ThreadSummary[]
  onPick?: () => void
  onModal: (m: Modal) => void
}

function ProjectNode({ w, isActive, isExpanded, onToggleExpand, query, view, sort, activeThreads, archivedThreads, cachedThreads, onPick, onModal }: ProjectNodeProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRoot = useRef<HTMLDivElement>(null)
  const menuTrigger = useRef<HTMLButtonElement>(null)
  useDismiss(menuOpen, () => setMenuOpen(false), menuRoot, menuTrigger)

  // 先把焦点还给触发按钮，确保从菜单打开的弹窗关闭后 useModalFocus 能回到仍存在的元素。
  const actModal = (m: Modal) => { setMenuOpen(false); menuTrigger.current?.focus(); onModal(m) }
  const startNewInProject = () => {
    setMenuOpen(false)
    if (isActive) { newThread("free"); onPick?.(); return }
    if (!isExpanded) onToggleExpand()
    void openWorkspace(w.id, { freshThread: true })
    onPick?.()
  }
  const startNewManagedInProject = () => {
    setMenuOpen(false)
    setPlanMode(false)
    if (isActive) { newThread("managed"); onPick?.(); return }
    if (!isExpanded) onToggleExpand()
    void openWorkspace(w.id, { freshThread: true })
    setPendingThreadProfile("managed")
    onPick?.()
  }
  const importInProject = () => {
    setMenuOpen(false); menuTrigger.current?.focus()
    if (isActive) { onModal({ kind: "import" }); return }
    if (!isExpanded) onToggleExpand()
    void openWorkspace(w.id).then((ok) => { if (ok) onModal({ kind: "import" }) })
  }

  const q = query.trim().toLowerCase()
  const visibleCached = useMemo(() => {
    const filtered = (cachedThreads ?? []).filter((t) => !q || t.title.toLowerCase().includes(q))
    return [...filtered].sort((a, b) => sort === "name" ? a.title.localeCompare(b.title, "zh") : b.updatedAt - a.updatedAt)
  }, [cachedThreads, q, sort])

  return (
    <div className="space-y-0.5">
      <div className={`group flex min-h-8 items-center rounded-xl pr-1 transition-colors ${isActive ? "bg-hover/80" : "hover:bg-hover"}`}>
        <button type="button" aria-expanded={isExpanded} aria-current={isActive ? "true" : undefined} title={w.name}
          onClick={() => {
            if (!isActive) { if (!isExpanded) onToggleExpand(); void openWorkspace(w.id) }
            else onToggleExpand()
          }}
          className={`flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-xl py-1 pr-1 pl-2 text-left text-[13.5px] leading-[20px] ${isActive ? "font-medium text-ink" : "text-soft group-hover:text-ink"}`}>
          <ChevronRight size={13} aria-hidden className={`shrink-0 text-mute transition-transform ${isExpanded ? "rotate-90" : ""}`} />
          {isExpanded ? <FolderOpen size={15} aria-hidden className={`shrink-0 ${isActive ? "text-accent" : "text-soft"}`} /> : <Folder size={15} aria-hidden className={`shrink-0 ${isActive ? "text-accent" : "text-soft"}`} />}
          <span className="min-w-0 flex-1 truncate">{w.name}</span>
        </button>
        <div ref={menuRoot} className={`relative flex shrink-0 items-center gap-0.5 transition-opacity ${menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 max-lg:opacity-100"}`}>
          <button type="button" ref={menuTrigger} aria-label={`项目操作：${w.name}`} title="项目操作" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)} className={smallIconBtn}><MoreHorizontal size={14} aria-hidden /></button>
          <button type="button" aria-label={`在「${w.name}」中添加研究`} title="新建研究" onClick={startNewInProject} className={smallIconBtn}><Plus size={14} aria-hidden /></button>
          {menuOpen ? (
            <div role="menu" aria-label={`项目操作：${w.name}`} className="rise absolute top-full right-0 z-30 mt-1 min-w-44 rounded-xl border border-line bg-card p-1 shadow-lg">
              <button type="button" role="menuitem" onClick={startNewInProject} className={menuItem}><Plus size={14} aria-hidden />新建研究</button>
              <button type="button" role="menuitem" onClick={startNewManagedInProject} className={menuItem}><Lock size={14} aria-hidden className="text-ok" />新建严格受管研究</button>
              <button type="button" role="menuitem" onClick={() => actModal({ kind: "conventions", wsId: w.id })} className={menuItem}><ScrollText size={14} aria-hidden />研究约定</button>
              <button type="button" role="menuitem" onClick={importInProject} className={menuItem}><FolderInput size={14} aria-hidden />从本机导入数据</button>
              <div role="separator" className="my-1 border-t border-line" />
              <button type="button" role="menuitem" onClick={() => actModal({ kind: "renameWs", ws: w })} className={menuItem}><Pencil size={14} aria-hidden />重命名项目</button>
              <button type="button" role="menuitem" onClick={() => actModal({ kind: "deleteWs", ws: w })} className={`${menuItem} hover:text-danger`}><Trash2 size={14} aria-hidden />删除项目</button>
            </div>
          ) : null}
        </div>
      </div>

      {isExpanded ? (
        isActive ? (
          <ActiveThreadList activeThreads={activeThreads} archivedThreads={archivedThreads} query={q} view={view} onPick={onPick} onModal={onModal} />
        ) : (
          <div aria-label={`${w.name}的研究`} className="ml-3 space-y-0.5 border-l border-line pl-1.5">
            {view === "only" ? (
              <p className="px-2.5 py-1.5 text-xs text-mute">点击项目以查看已归档研究</p>
            ) : (
              <>
                {visibleCached.map((t) => (
                  <button type="button" key={t.id} title={t.title} onClick={() => { void openWorkspace(w.id, { threadId: t.id }); onPick?.() }}
                    className="flex min-h-8 w-full items-center gap-1.5 rounded-lg py-1 pr-2 pl-2.5 text-left text-[13.5px] leading-[20px] text-soft hover:bg-hover hover:text-ink">
                    {t.forkedFrom ? <span role="img" aria-label="分叉的研究" className="shrink-0 text-mute"><GitBranch size={12} /></span> : null}
                    {t.profile === "managed" ? <span title="仅使用结构化检查与受管估计工具" className="shrink-0 rounded bg-ok-soft px-1 text-[11px] font-medium text-ok">受管</span> : null}
                    <span className="min-w-0 flex-1 truncate">{t.title}</span>
                  </button>
                ))}
                {!visibleCached.length ? <p className="px-2.5 py-1.5 text-xs text-mute">{q ? "没有匹配的研究" : "暂无研究"}</p> : null}
              </>
            )}
          </div>
        )
      ) : null}
    </div>
  )
}

function NewResearchButton({ disabled, onPick }: { disabled: boolean; onPick?: () => void }) {
  const lang = useLang()
  const [menuOpen, setMenuOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const open = !disabled && menuOpen
  useDismiss(open, () => setMenuOpen(false), root, trigger)

  const start = (profile: "free" | "managed") => {
    setMenuOpen(false)
    trigger.current?.focus()
    setPlanMode(false)
    newThread(profile)
    onPick?.()
  }

  return (
    <div ref={root} className="relative mx-1 shrink-0">
      <div className="flex h-[38px] w-full items-stretch overflow-hidden rounded-xl border border-line-strong bg-elevated shadow-card">
        <button
          type="button"
          aria-label={tr(lang, "新建研究", "New research")}
          disabled={disabled}
          onClick={() => { setMenuOpen(false); newThread("free"); onPick?.() }}
          className="flex min-w-0 flex-1 items-center justify-center gap-1.5 px-3 text-[14px] font-medium text-ink hover:bg-elevated-hover disabled:opacity-50"
        >
          <CirclePlus size={17} aria-hidden />
          <span className="truncate">{tr(lang, "新建研究", "New research")}</span>
        </button>
        <span aria-hidden className="my-2 w-px shrink-0 bg-line" />
        <button
          type="button"
          ref={trigger}
          aria-label={tr(lang, "选择新研究模式", "Choose new research mode")}
          title={tr(lang, "选择新研究模式", "Choose new research mode")}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => setMenuOpen((v) => !v)}
          className="grid w-9 shrink-0 place-items-center text-soft hover:bg-elevated-hover hover:text-ink disabled:opacity-50"
        >
          <ChevronDown size={15} aria-hidden className={`transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
      </div>
      {open ? (
        <div role="menu" aria-label={tr(lang, "选择新研究模式", "Choose new research mode")} className="rise absolute top-full right-0 left-0 z-30 mt-1 rounded-xl border border-line bg-card p-1 shadow-lg">
          <button type="button" role="menuitem" onClick={() => start("free")} className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-hover">
            <Layers size={14} aria-hidden className="mt-0.5 shrink-0 text-soft" />
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-medium text-ink">{tr(lang, "标准模式", "Standard")}</p>
              <p className="mt-0.5 text-[11.5px] leading-snug text-mute">{tr(lang, "自由探索全谱系计量与脚本分析", "Full-spectrum econometric & script analysis")}</p>
            </div>
          </button>
          <button type="button" role="menuitem" onClick={() => start("managed")} className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-hover">
            <Lock size={14} aria-hidden className="mt-0.5 shrink-0 text-ok" />
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-medium text-ink">{tr(lang, "严格受管", "Managed")}</p>
              <p className="mt-0.5 text-[11.5px] leading-snug text-mute">{tr(lang, "零命令行 · 固定预览 · 审稿级复现", "No shell · Fixed preview · Audit-grade")}</p>
            </div>
          </button>
        </div>
      ) : null}
    </div>
  )
}

export function Sidebar({ onPick, onClose, onToggle }: { onPick?: () => void; onClose?: () => void; onToggle?: () => void }) {
  const lang = useLang()
  const workspaces = useStore((s) => s.workspaces); const workspaceId = useStore((s) => s.workspaceId)
  const threads = useStore((s) => s.threads); const threadsByWorkspace = useStore((s) => s.threadsByWorkspace)
  const archived = useStore((s) => s.archived); const health = useStore((s) => s.health)
  const [modal, setModal] = useState<Modal>(null); const [group, setGroup] = useState<GroupMode>("project"); const [sort, setSort] = useState<SortMode>("updated"); const [view, setView] = useState<Archived>("hide"); const [query, setQuery] = useState(""); const [searching, setSearching] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(() => (workspaceId ? new Set([workspaceId]) : new Set()))
  const search = useRef<HTMLInputElement>(null)
  const ws = workspaces.find((w) => w.id === workspaceId)
  const q = query.trim().toLowerCase()
  const match = (t: ThreadSummary) => !q || t.title.toLowerCase().includes(q)
  const order = (list: ThreadSummary[]) => [...list].sort((a, b) => sort === "name" ? a.title.localeCompare(b.title, "zh") : b.updatedAt - a.updatedAt)
  const active = useMemo(() => (view === "only" ? [] : order(threads.filter(match))), [threads, q, view, sort])
  const gone = useMemo(() => (view === "hide" ? [] : order(archived.filter(match))), [archived, q, view, sort])

  useEffect(() => {
    if (workspaceId) setExpanded((prev) => (prev.has(workspaceId) ? prev : new Set([...prev, workspaceId])))
  }, [workspaceId])
  // ⌘K：展开搜索并聚焦（App 发事件，因为列表可能刚被展开）。
  useEffect(() => {
    const open = () => setSearching(true)
    window.addEventListener("ks-search", open); return () => window.removeEventListener("ks-search", open)
  }, [])
  // 搜索框一出现就聚焦（用状态触发，不靠定时器：⌘K 走的不是 React 事件，渲染晚于定时器，之前聚焦不上）
  useEffect(() => { if (searching) search.current?.focus() }, [searching])
  const closeSearch = () => { setSearching(false); setQuery("") }
  const toggleExpand = (id: string) => setExpanded((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next })

  return (
    <div className="flex h-full flex-col bg-sunk px-2 pt-1.5 pb-1.5 text-[14px]">
      <div className="flex h-[60px] shrink-0 items-center gap-2 py-2 pl-2">
        <div className="flex min-w-0 flex-1 items-center gap-[5px]">
          <Logo size={24} className="shrink-0" />
          <span className="truncate text-[18px] leading-6 font-semibold tracking-[0.04em]">Kausal</span>
        </div>
        {onClose ? <button type="button" aria-label={tr(lang, "关闭面板", "Close panel")} onClick={onClose} className="grid size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-hover hover:text-ink"><X size={18} /></button>
          : onToggle ? <button type="button" aria-label={tr(lang, "收起研究列表", "Collapse sidebar")} title={tr(lang, "研究列表（⌘B）", "Research sidebar (⌘B)")} onClick={onToggle} className="grid size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-hover hover:text-ink"><PanelLeft size={18} /></button> : null}
      </div>
      <NewResearchButton disabled={!ws} onPick={onPick} />
      <div className="mt-2 shrink-0 space-y-0.5">
        <button type="button" disabled={!ws} onClick={() => ws && setModal({ kind: "conventions", wsId: ws.id })} className={`${row} disabled:opacity-50`}><ScrollText size={16} aria-hidden className="shrink-0 text-mute" />{tr(lang, "研究约定", "Conventions")}</button>
        <button type="button" aria-label={tr(lang, "从本机导入数据", "Import local data")} title={tr(lang, "从本机选择数据文件，复制到当前项目", "Select local data files to copy into this project")} disabled={!ws} onClick={() => setModal({ kind: "import" })} className={`${row} disabled:opacity-50`}><FolderInput size={16} aria-hidden className="shrink-0 text-mute" />{tr(lang, "从本机导入数据", "Import local data")}</button>
      </div>
      <section aria-label={tr(lang, "项目", "Projects")} className="mt-2 flex min-h-0 flex-1 flex-col">
        <div className="flex h-9 shrink-0 items-center gap-0.5 pl-3 text-mute">
          {searching ? (
            <label className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg bg-card pr-1 pl-2 ring-1 ring-line focus-within:ring-accent">
              <Search size={14} className="shrink-0" /><span className="sr-only">{tr(lang, "搜索研究", "Search research")}</span>
              <input ref={search} type="search" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeSearch() } }} placeholder={tr(lang, "搜索研究", "Search research")} className="h-7 w-full min-w-0 bg-transparent text-[13px] text-ink outline-none placeholder:text-mute" />
              <button type="button" aria-label={tr(lang, "清除搜索", "Clear search")} onClick={closeSearch} className="grid size-6 shrink-0 place-items-center rounded text-mute hover:text-ink"><X size={13} /></button>
            </label>
          ) : (
            <>
              <h2 className="min-w-0 flex-1 truncate text-[13px] font-normal">{tr(lang, "项目", "Projects")}</h2>
              <button type="button" aria-label={tr(lang, "搜索研究", "Search research")} title={tr(lang, "搜索研究（⌘K）", "Search research (⌘K)")} onClick={() => setSearching(true)} className={iconBtn}><Search size={15} aria-hidden /></button>
              <ViewMenu group={group} onGroup={setGroup} sort={sort} onSort={setSort} archived={view} onArchived={setView} />
              <button type="button" aria-label={tr(lang, "新建项目", "New project")} title={tr(lang, "新建项目", "New project")} onClick={() => setModal({ kind: "newWs" })} className={iconBtn}><FolderPlus size={15} aria-hidden /></button>
            </>
          )}
        </div>
        <div className="thin-scroll mt-0.5 min-h-0 flex-1 space-y-1 overflow-y-auto pb-24">
          {workspaces.length ? (
            group === "flat" ? (
              ws ? (
                <ActiveThreadList activeThreads={active} archivedThreads={gone} query={q} view={view} onPick={onPick} onModal={setModal} indented={false} />
              ) : null
            ) : (
              workspaces.map((w) => (
                <ProjectNode
                  key={w.id}
                  w={w}
                  isActive={w.id === workspaceId}
                  isExpanded={expanded.has(w.id)}
                  onToggleExpand={() => toggleExpand(w.id)}
                  query={query}
                  view={view}
                  sort={sort}
                  activeThreads={active}
                  archivedThreads={gone}
                  cachedThreads={threadsByWorkspace[w.id]}
                  onPick={onPick}
                  onModal={setModal}
                />
              ))
            )
          ) : (
            <div className="flex flex-col items-center gap-2 px-3 pt-12 text-mute">
              <Folder size={24} aria-hidden />
              <p className="text-[14px]">{tr(lang, "暂无项目", "No projects yet")}</p>
              <button type="button" onClick={() => setModal({ kind: "newWs" })} className="mt-1 inline-flex items-center gap-1.5 rounded-lg border border-line bg-card px-3 py-1.5 text-xs font-medium text-ink hover:bg-hover"><Plus size={13} aria-hidden />{tr(lang, "新建项目", "New project")}</button>
            </div>
          )}
        </div>
      </section>
      <div className="shrink-0">
        <button type="button" aria-label={tr(lang, "模型设置", "Settings")} onClick={openSettings} className={`${row} font-normal`}>
          <Settings size={17} aria-hidden className="shrink-0 text-soft" /><span className="min-w-0 flex-1 text-ink">{tr(lang, "设置", "Settings")}</span>
          {health && !health.modelConfigured ? <span className="shrink-0 rounded bg-warn-soft px-1 text-[11px] text-warn">{tr(lang, "未配置模型", "No model")}</span> : null}
        </button>
      </div>
      {modal?.kind === "import" ? <LocalImportDialog onClose={() => setModal(null)} /> : null}
      {modal?.kind === "conventions" ? <ConventionsDialog workspaceId={modal.wsId} onClose={() => setModal(null)} /> : null}
      {modal?.kind === "newWs" ? <Dialog title="新建项目" label="名称" confirm="创建" onSubmit={(v) => createWorkspace(v)} onClose={() => setModal(null)} /> : null}
      {modal?.kind === "renameWs" ? <Dialog title="重命名项目" label="名称" initial={modal.ws.name} confirm="保存" onSubmit={(v) => renameWorkspace(modal.ws.id, v)} onClose={() => setModal(null)} /> : null}
      {modal?.kind === "deleteWs" ? <Dialog title={`删除项目「${modal.ws.name}」？`} message="项目会被移到数据目录的 trash 文件夹，数据与研究记录均会保留，可手动恢复。正在运行的研究需要先停止。" confirm="移到回收站" danger onSubmit={() => deleteWorkspace(modal.ws.id)} onClose={() => setModal(null)} /> : null}
      {modal?.kind === "renameThread" ? <Dialog title="重命名研究" label="名称" initial={modal.name} confirm="保存" onSubmit={(v) => renameThread(modal.id, v)} onClose={() => setModal(null)} /> : null}
    </div>
  )
}
