import { Archive, ArchiveRestore, ArrowDownAZ, Check, ChevronRight, Clock, Folder, FolderOpen, GitBranch, LoaderCircle, Monitor, Moon, MoreHorizontal, PanelLeft, Pencil, Pin, PinOff, Plus, Search, Settings, SlidersHorizontal, SquarePen, Sun, Trash2, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type { ThreadSummary, WorkspaceInfo, WorkspaceSearchHit } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { isImeComposing } from "../focus"
import { detectFallbackPlatform, type DesktopPlatform, isTauriDesktop } from "../lib/desktop-bridge"
import { openProjectContextMenu, openRemoteThreadContextMenu, openThreadContextMenu } from "../lib/native-context-menus"
import { setPrefs, tr, useLang, usePrefs, type Theme } from "../prefs"
import { archiveThread, deleteThread, deleteWorkspace, loadAllWorkspaceThreads, newThread, openSettings, openThread, openWorkspace, renameThread, renameWorkspace, togglePinThread, togglePinWorkspace, unarchiveThread, useStore } from "../store"
import { handleDesktopDragMouseDown } from "./DesktopTitlebar"
import { Dialog } from "./Dialog"
import { CreateProjectDialog } from "./LocalImport"
import { Logo } from "./Logo"
import { SidebarFilesPanel, SidebarModeTabs, useSidebarMode } from "./SidebarFilesPanel"

// 左栏的版式参照 deepseek-harness 的侧栏（MIT）；保留多项目树形列表与三段视图菜单，颜色用我们自己的令牌。
const iconBtn = "grid size-7 shrink-0 place-items-center rounded-md text-mute hover:bg-hover hover:text-ink disabled:opacity-40 max-lg:min-h-9 max-lg:min-w-9"
const smallIconBtn = "grid size-7 shrink-0 place-items-center rounded-md text-mute hover:bg-hover hover:text-ink max-lg:min-h-9 max-lg:min-w-9"
const menuItem = "flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-1.5 text-left text-[13px] text-soft hover:bg-hover hover:text-ink disabled:opacity-50"
const row = "flex min-h-8 w-full items-center gap-2 rounded-xl px-3 py-[5px] text-left text-[14px] leading-[22px] text-soft hover:bg-hover hover:text-ink"
const NEXT_THEME: Record<Theme, Theme> = { light: "dark", dark: "system", system: "light" }
type Modal =
  | { kind: "newWs" }
  | { kind: "renameWs"; ws: WorkspaceInfo }
  | { kind: "deleteWs"; ws: WorkspaceInfo }
  | { kind: "renameThread"; id: string; name: string }
  | { kind: "deleteThread"; id: string; name: string }
  | null
type SortMode = "updated" | "name"
type Archived = "hide" | "show" | "only"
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

/** 视图选项：排序方式与归档筛选。 */
function ViewMenu({ sort, onSort, archived, onArchived }: {
  sort: SortMode; onSort: (v: SortMode) => void
  archived: Archived; onArchived: (v: Archived) => void
}) {
  const [open, setOpen] = useState(false); const root = useRef<HTMLDivElement>(null); const trigger = useRef<HTMLButtonElement>(null)
  useDismiss(open, () => setOpen(false), root, trigger)
  const closeAndFocus = () => { setOpen(false); trigger.current?.focus() }
  return (
    <div ref={root} className="relative">
      <button type="button" ref={trigger} aria-label="视图选项" title="视图选项" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} className={iconBtn}><SlidersHorizontal size={15} aria-hidden /></button>
      {open ? (
        <div role="menu" aria-label="视图选项" className="rise absolute top-full right-0 z-20 mt-1 min-w-44 rounded-xl border border-line bg-card p-1 shadow-lg">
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

function ThreadRow({ t, pinned, onPick, onRename, onDelete }: { t: ThreadSummary; pinned: boolean; onPick?: () => void; onRename: () => void; onDelete: () => void }) {
  const workspaceId = useStore((s) => s.workspaceId)
  const readOnlyDemo = useStore((s) => s.readOnlyDemo)
  const current = useStore((s) => s.threadId === t.id)
  const running = useStore((s) => s.runningIds.includes(t.id))
  const waiting = useStore((s) => s.pending.some((p) => p.threadId === t.id))
  const busy = running || waiting
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRoot = useRef<HTMLDivElement>(null)
  const menuTrigger = useRef<HTMLButtonElement>(null)
  useDismiss(menuOpen, () => setMenuOpen(false), menuRoot, menuTrigger)
  const openModalAfterMenu = (fn: () => void) => { setMenuOpen(false); menuTrigger.current?.focus(); fn() }
  return (
    <div
      onContextMenu={(e) => {
        if (!isTauriDesktop() || readOnlyDemo) return
        e.preventDefault()
        void openThreadContextMenu({ workspaceId, threadId: t.id, isPinned: pinned, busy, onRename, onTogglePin: () => togglePinThread(t.id), onArchive: () => { void archiveThread(t.id) }, onDelete })
      }}
      className={`group relative flex items-center rounded-lg ${current || menuOpen ? "bg-hover" : "hover:bg-hover"}`}
    >
      <button type="button" onClick={() => { void openThread(t.id); onPick?.() }} aria-current={current} title={t.title}
        className={`flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg py-1 pr-1 pl-2.5 text-left text-[13.5px] leading-[20px] ${current ? "font-medium text-ink" : "text-soft group-hover:text-ink"}`}>
        {pinned ? <span role="img" aria-label="已置顶" title="已置顶" className="shrink-0 text-mute"><Pin size={11} /></span> : null}
        {t.forkedFrom ? <span role="img" aria-label="分叉的研究" title="从另一个研究分叉而来" className="shrink-0 text-mute"><GitBranch size={12} /></span> : null}
        {t.profile === "managed" ? <span title="仅使用结构化检查与受管估计工具" className="shrink-0 rounded bg-ok-soft px-1 text-[11px] font-medium text-ok">受管</span> : null}
        <span className="min-w-0 flex-1 truncate">{t.title}</span>
        {waiting ? <span className="shrink-0 rounded bg-warn-soft px-1 text-[11px] text-warn">待决定</span> : running ? <LoaderCircle size={13} aria-label="运行中" className="spin shrink-0 text-accent" /> : null}
      </button>
      <div ref={menuRoot} className={`relative shrink-0 pr-1 ${menuOpen ? "flex" : "hidden group-focus-within:flex group-hover:flex max-lg:flex"}`}>
        <button
          ref={menuTrigger}
          type="button"
          aria-label={`更多操作：${t.title}`}
          title="更多操作"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((v) => !v)}
          className={smallIconBtn}
        >
          <MoreHorizontal size={14} aria-hidden />
        </button>
        {menuOpen ? (
          <div role="menu" aria-label={`研究操作：${t.title}`} className="rise absolute top-full right-0 z-30 mt-1 min-w-36 rounded-xl border border-line bg-card p-1 shadow-lg">
            <button type="button" role="menuitem" onClick={() => openModalAfterMenu(onRename)} className={menuItem}>
              <Pencil size={13} aria-hidden className="shrink-0 text-mute" /><span>重命名</span>
            </button>
            <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); togglePinThread(t.id) }} className={menuItem}>
              {pinned ? <PinOff size={13} aria-hidden className="shrink-0 text-mute" /> : <Pin size={13} aria-hidden className="shrink-0 text-mute" />}
              <span>{pinned ? "取消置顶" : "置顶"}</span>
            </button>
            <div role="separator" className="my-1 border-t border-line" />
            <button type="button" role="menuitem" disabled={busy} title={busy ? "运行或待确认期间不可归档" : undefined} onClick={() => { setMenuOpen(false); void archiveThread(t.id) }} className={menuItem}>
              <Archive size={13} aria-hidden className="shrink-0 text-mute" /><span>归档</span>
            </button>
            <button type="button" role="menuitem" disabled={busy} title={busy ? "运行或待确认期间不可删除" : undefined} onClick={() => openModalAfterMenu(onDelete)} className={`${menuItem} text-danger hover:text-danger`}>
              <Trash2 size={13} aria-hidden className="shrink-0" /><span>永久删除</span>
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}

function ArchivedThreadRow({ t, onDelete }: { t: ThreadSummary; onDelete: () => void }) {
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRoot = useRef<HTMLDivElement>(null)
  const menuTrigger = useRef<HTMLButtonElement>(null)
  useDismiss(menuOpen, () => setMenuOpen(false), menuRoot, menuTrigger)
  return (
    <div className={`group relative flex items-center rounded-lg py-0.5 pr-1 pl-2.5 text-[13.5px] text-mute ${menuOpen ? "bg-hover" : "hover:bg-hover"}`}>
      <span className="min-w-0 flex-1 truncate" title={t.title}>{t.title}</span>
      <div ref={menuRoot} className="relative shrink-0">
        <button
          ref={menuTrigger}
          type="button"
          aria-label={`更多操作：${t.title}`}
          title="更多操作"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((v) => !v)}
          className={smallIconBtn}
        >
          <MoreHorizontal size={14} aria-hidden />
        </button>
        {menuOpen ? (
          <div role="menu" aria-label={`已归档操作：${t.title}`} className="rise absolute top-full right-0 z-30 mt-1 min-w-32 rounded-xl border border-line bg-card p-1 shadow-lg">
            <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); void unarchiveThread(t.id) }} className={menuItem}>
              <ArchiveRestore size={13} aria-hidden className="shrink-0 text-mute" /><span>恢复</span>
            </button>
            <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); menuTrigger.current?.focus(); onDelete() }} className={`${menuItem} text-danger hover:text-danger`}>
              <Trash2 size={13} aria-hidden className="shrink-0" /><span>永久删除</span>
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}

function ActiveThreadList({ activeThreads, archivedThreads, pinnedSet, query, view, emptyNote, onPick, onModal, indented = true }: {
  activeThreads: ThreadSummary[]; archivedThreads: ThreadSummary[]; pinnedSet: Set<string>; query: string; view: Archived; emptyNote?: string; onPick?: () => void; onModal: (m: Modal) => void; indented?: boolean
}) {
  const emptyActive = !activeThreads.length && !archivedThreads.length
  return (
    <nav aria-label="研究记录" className={indented ? "ml-3 border-l border-line pl-1.5" : "px-1"}>
      <div className="space-y-0.5">
        {activeThreads.map((t) => (
          <ThreadRow
            key={t.id}
            t={t}
            pinned={pinnedSet.has(t.id)}
            onPick={onPick}
            onRename={() => onModal({ kind: "renameThread", id: t.id, name: t.title })}
            onDelete={() => onModal({ kind: "deleteThread", id: t.id, name: t.title })}
          />
        ))}
        {archivedThreads.length ? <p className="px-2.5 pt-2 pb-1 text-[11px] text-mute">已归档 {archivedThreads.length}</p> : null}
        {archivedThreads.map((t) => (
          <ArchivedThreadRow key={t.id} t={t} onDelete={() => onModal({ kind: "deleteThread", id: t.id, name: t.title })} />
        ))}
      </div>
      {emptyActive && emptyNote !== "" ? (
        <p className="px-2.5 py-1.5 text-xs text-mute">{emptyNote ?? (query ? "没有匹配的研究" : view === "only" ? "没有已归档的研究" : "暂无研究")}</p>
      ) : null}
    </nav>
  )
}

export function groupSearchHitsByWorkspace(hits: WorkspaceSearchHit[]): Record<string, WorkspaceSearchHit[]> {
  const grouped: Record<string, WorkspaceSearchHit[]> = {}
  for (const hit of hits) {
    const list = grouped[hit.workspaceId] ?? []
    if (hit.threadId && list.some((x) => x.threadId === hit.threadId)) continue
    if (!hit.threadId && list.some((x) => x.threadId === null)) continue
    list.push(hit)
    grouped[hit.workspaceId] = list
  }
  return grouped
}

type ProjectNodeProps = {
  w: WorkspaceInfo
  isActive: boolean
  isPinned: boolean
  isExpanded: boolean
  onToggleExpand: () => void
  query: string
  view: Archived
  sort: SortMode
  activeThreads: ThreadSummary[]
  archivedThreads: ThreadSummary[]
  pinnedSet: Set<string>
  cachedThreads?: ThreadSummary[]
  remoteHits?: WorkspaceSearchHit[]
  suppressNoMatch?: boolean
  desktopPlatform?: DesktopPlatform
  onPick?: () => void
  onModal: (m: Modal) => void
}

function ProjectNode({ w, isActive, isPinned, isExpanded, onToggleExpand, query, view, sort, activeThreads, archivedThreads, pinnedSet, cachedThreads, remoteHits, suppressNoMatch, desktopPlatform, onPick, onModal }: ProjectNodeProps) {
  const readOnlyDemo = useStore((s) => s.readOnlyDemo)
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

  const q = query.trim().toLowerCase()
  const visibleCached = useMemo(() => {
    const filtered = (cachedThreads ?? []).filter((t) => !q || t.title.toLowerCase().includes(q))
    return [...filtered].sort((a, b) => sort === "name" ? a.title.localeCompare(b.title, "zh") : b.updatedAt - a.updatedAt)
  }, [cachedThreads, q, sort])
  const extraRemoteHits = useMemo(() => {
    if (!q || !remoteHits?.length) return []
    const localIds = new Set(isActive ? activeThreads.map((t) => t.id) : visibleCached.map((t) => t.id))
    return remoteHits.filter((h) => !!h.threadId && !localIds.has(h.threadId))
  }, [q, remoteHits, isActive, activeThreads, visibleCached])

  const projectTitle = w.sourceDir ? `${w.name}（${w.sourceDir}）` : w.name

  return (
    <div className="space-y-0.5">
      <div
        onContextMenu={(e) => {
          if (!isTauriDesktop() || readOnlyDemo) return
          e.preventDefault()
          void openProjectContextMenu({ workspace: w, isPinned, platform: desktopPlatform, onNewResearch: startNewInProject, onTogglePin: () => togglePinWorkspace(w.id), onRename: () => onModal({ kind: "renameWs", ws: w }), onDelete: () => onModal({ kind: "deleteWs", ws: w }) })
        }}
        className={`group flex min-h-8 items-center rounded-xl pr-1 transition-colors ${isActive ? "bg-hover/80" : "hover:bg-hover"}`}
      >
        <button type="button" aria-expanded={isExpanded} aria-current={isActive ? "true" : undefined} title={projectTitle}
          onClick={() => {
            if (!isActive) { if (!isExpanded) onToggleExpand(); void openWorkspace(w.id) }
            else onToggleExpand()
          }}
          className={`flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-xl py-1 pr-1 pl-2 text-left text-[13.5px] leading-[20px] ${isActive ? "font-medium text-ink" : "text-soft group-hover:text-ink"}`}>
          <ChevronRight size={13} aria-hidden className={`shrink-0 text-mute transition-transform ${isExpanded ? "rotate-90" : ""}`} />
          {isExpanded ? <FolderOpen size={15} aria-hidden className={`shrink-0 ${isActive ? "text-accent" : "text-soft"}`} /> : <Folder size={15} aria-hidden className={`shrink-0 ${isActive ? "text-accent" : "text-soft"}`} />}
          <span className="min-w-0 flex-1 truncate">{w.name}</span>
          {isPinned ? (
            <span role="img" aria-label="已置顶项目" title="已置顶" className="inline-flex shrink-0 items-center text-mute">
              <Pin size={11} aria-hidden />
            </span>
          ) : null}
        </button>
        <div ref={menuRoot} className={`relative flex shrink-0 items-center gap-0.5 transition-opacity ${menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 max-lg:opacity-100"}`}>
          <button type="button" ref={menuTrigger} aria-label={`项目操作：${w.name}`} title="项目操作" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)} className={smallIconBtn}><MoreHorizontal size={14} aria-hidden /></button>
          <button type="button" aria-label={`在「${w.name}」中添加研究`} title="新建研究" onClick={startNewInProject} className={smallIconBtn}><Plus size={14} aria-hidden /></button>
          {menuOpen ? (
            <div role="menu" aria-label={`项目操作：${w.name}`} className="rise absolute top-full right-0 z-30 mt-1 min-w-44 rounded-xl border border-line bg-card p-1 shadow-lg">
              <button type="button" role="menuitem" onClick={startNewInProject} className={menuItem}><Plus size={14} aria-hidden />新建研究</button>
              <div role="separator" className="my-1 border-t border-line" />
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); togglePinWorkspace(w.id) }} className={menuItem}>
                {isPinned ? <PinOff size={14} aria-hidden /> : <Pin size={14} aria-hidden />}
                <span>{isPinned ? "取消置顶" : "置顶项目"}</span>
              </button>
              <button type="button" role="menuitem" onClick={() => actModal({ kind: "renameWs", ws: w })} className={menuItem}><Pencil size={14} aria-hidden />重命名项目</button>
              <button type="button" role="menuitem" onClick={() => actModal({ kind: "deleteWs", ws: w })} className={`${menuItem} hover:text-danger`}><Trash2 size={14} aria-hidden />{w.sourceDir ? "移除文件夹" : "删除项目"}</button>
            </div>
          ) : null}
        </div>
      </div>

      {isExpanded ? (
        isActive ? (
          <div className="space-y-0.5">
            <ActiveThreadList
              activeThreads={activeThreads}
              archivedThreads={archivedThreads}
              pinnedSet={pinnedSet}
              query={q}
              view={view}
              emptyNote={extraRemoteHits.length || suppressNoMatch ? "" : undefined}
              onPick={onPick}
              onModal={onModal}
            />
            {extraRemoteHits.length ? (
              <div className="ml-3 space-y-0.5 border-l border-line pl-1.5">
                {extraRemoteHits.map((h, idx) => (
                  <button
                    type="button"
                    key={`${h.workspaceId}:${h.threadId ?? "ws"}:${idx}`}
                    title={h.snippet || h.threadTitle || h.workspaceName}
                    onClick={() => { if (h.threadId) void openThread(h.threadId); onPick?.() }}
                    className="flex min-h-8 w-full flex-col items-start rounded-lg py-1 pr-2 pl-2.5 text-left hover:bg-hover"
                  >
                    <span className="w-full truncate text-[13px] font-medium text-ink">{h.threadTitle || h.workspaceName}</span>
                    {h.snippet && h.matchKind !== "thread_title" ? <span className="w-full truncate text-[11px] text-mute">{h.snippet}</span> : null}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          <div aria-label={`${w.name}的研究`} className="ml-3 space-y-0.5 border-l border-line pl-1.5">
            {view === "only" && !extraRemoteHits.length ? (
              <p className="px-2.5 py-1.5 text-xs text-mute">点击项目以查看已归档研究</p>
            ) : (
              <>
                {visibleCached.map((t) => (
                  <button type="button" key={t.id} title={t.title} onClick={() => { void openWorkspace(w.id, { threadId: t.id }); onPick?.() }}
                    onContextMenu={(e) => { if (!isTauriDesktop() || readOnlyDemo) return; e.preventDefault(); void openRemoteThreadContextMenu({ workspaceId: w.id, threadId: t.id, onOpenHere: () => { void openWorkspace(w.id, { threadId: t.id }); onPick?.() } }) }}
                    className="flex min-h-8 w-full items-center gap-1.5 rounded-lg py-1 pr-2 pl-2.5 text-left text-[13.5px] leading-[20px] text-soft hover:bg-hover hover:text-ink">
                    {t.forkedFrom ? <span role="img" aria-label="分叉的研究" className="shrink-0 text-mute"><GitBranch size={12} /></span> : null}
                    {t.profile === "managed" ? <span title="仅使用结构化检查与受管估计工具" className="shrink-0 rounded bg-ok-soft px-1 text-[11px] font-medium text-ok">受管</span> : null}
                    <span className="min-w-0 flex-1 truncate">{t.title}</span>
                  </button>
                ))}
                {extraRemoteHits.map((h, idx) => (
                  <button
                    type="button"
                    key={`${h.workspaceId}:${h.threadId ?? "ws"}:${idx}`}
                    title={h.snippet || h.threadTitle || h.workspaceName}
                    onClick={() => { void openWorkspace(w.id, h.threadId ? { threadId: h.threadId } : undefined); onPick?.() }}
                    className="flex min-h-8 w-full flex-col items-start rounded-lg py-1 pr-2 pl-2.5 text-left hover:bg-hover"
                  >
                    <span className="w-full truncate text-[13.5px] leading-[20px] text-soft hover:text-ink">{h.threadTitle || h.workspaceName}</span>
                    {h.snippet && h.matchKind !== "thread_title" ? <span className="w-full truncate text-[11px] text-mute">{h.snippet}</span> : null}
                  </button>
                ))}
                {!visibleCached.length && !extraRemoteHits.length && !suppressNoMatch ? <p className="px-2.5 py-1.5 text-xs text-mute">{q ? "没有匹配的研究" : "暂无研究"}</p> : null}
              </>
            )}
          </div>
        )
      ) : null}
    </div>
  )
}

function NewResearchButton({ hasWorkspace, onCreateProject, onPick }: { hasWorkspace: boolean; onCreateProject: () => void; onPick?: () => void }) {
  const lang = useLang()
  return (
    <div className="shrink-0 px-0.5">
      <button
        type="button"
        aria-label={tr(lang, "新建研究", "New research")}
        onClick={() => {
          if (!hasWorkspace) { onCreateProject(); return }
          newThread("free")
          onPick?.()
        }}
        className="flex h-9 w-full items-center gap-2 rounded-xl px-2.5 text-left text-[13.5px] font-medium text-ink transition-colors hover:bg-hover"
      >
        <SquarePen size={16} aria-hidden className="shrink-0 text-soft" />
        <span className="truncate">{tr(lang, "新建研究", "New research")}</span>
      </button>
    </div>
  )
}

export function Sidebar({ onPick, onClose, onToggle, desktopPlatform }: { onPick?: () => void; onClose?: () => void; onToggle?: () => void; desktopPlatform?: DesktopPlatform }) {
  const lang = useLang()
  const theme = usePrefs((p) => p.theme)
  const workspaces = useStore((s) => s.workspaces); const workspaceId = useStore((s) => s.workspaceId)
  const threads = useStore((s) => s.threads); const threadsByWorkspace = useStore((s) => s.threadsByWorkspace)
  const archived = useStore((s) => s.archived); const health = useStore((s) => s.health)
  const pinnedThreadsMap = useStore((s) => s.pinnedThreads)
  const pinnedWorkspaces = useStore((s) => s.pinnedWorkspaces)
  const [modal, setModal] = useState<Modal>(null)
  const [sidebarMode, setSidebarMode] = useSidebarMode()
  const [projectsOpen, setProjectsOpen] = useState(true)
  const [recentOpen, setRecentOpen] = useState(false)
  const [sort, setSort] = useState<SortMode>("updated"); const [view, setView] = useState<Archived>("hide"); const [query, setQuery] = useState(""); const [searching, setSearching] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(() => (workspaceId ? new Set([workspaceId]) : new Set()))
  const [remoteHits, setRemoteHits] = useState<Record<string, WorkspaceSearchHit[]>>({})
  const readOnlyDemo = useStore((s) => s.readOnlyDemo)
  const search = useRef<HTMLInputElement>(null)
  const ws = workspaces.find((w) => w.id === workspaceId)
  const pinnedSet = useMemo(() => new Set(workspaceId ? (pinnedThreadsMap?.[workspaceId] ?? []) : []), [pinnedThreadsMap, workspaceId])
  const pinnedWsSet = useMemo(() => new Set(pinnedWorkspaces ?? []), [pinnedWorkspaces])
  const orderedWorkspaces = useMemo(() => {
    if (!pinnedWsSet.size) return workspaces
    return [...workspaces].sort((a, b) => (pinnedWsSet.has(b.id) ? 1 : 0) - (pinnedWsSet.has(a.id) ? 1 : 0))
  }, [workspaces, pinnedWsSet])
  const q = query.trim().toLowerCase()
  const match = (t: ThreadSummary) => !q || t.title.toLowerCase().includes(q)
  const order = (list: ThreadSummary[], pinFirst = false) => [...list].sort((a, b) => {
    if (pinFirst) {
      const pa = pinnedSet.has(a.id) ? 1 : 0
      const pb = pinnedSet.has(b.id) ? 1 : 0
      if (pa !== pb) return pb - pa
    }
    return sort === "name" ? a.title.localeCompare(b.title, "zh") : b.updatedAt - a.updatedAt
  })
  const active = useMemo(() => (view === "only" ? [] : order(threads.filter(match), true)), [threads, q, view, sort, pinnedSet])
  const gone = useMemo(() => (view === "hide" ? [] : order(archived.filter(match), false)), [archived, q, view, sort])

  const toggleRecentSection = () => {
    setRecentOpen((prev) => {
      const next = !prev
      if (next) void loadAllWorkspaceThreads()
      return next
    })
  }

  /** 最近视图：汇总全部项目的未归档研究，按 updatedAt 倒序（或按名称）平铺展示。 */
  const recentFlat = useMemo(() => {
    if (!recentOpen || view === "only") return []
    const seen = new Set<string>()
    const list: { workspaceId: string; workspaceName: string; thread: ThreadSummary }[] = []
    for (const w of workspaces) {
      const wsThreads = w.id === workspaceId ? threads : (threadsByWorkspace[w.id] ?? [])
      for (const t of wsThreads) {
        if (q && !t.title.toLowerCase().includes(q)) continue
        const key = `${w.id}:${t.id}`
        if (seen.has(key)) continue
        seen.add(key)
        list.push({ workspaceId: w.id, workspaceName: w.name, thread: t })
      }
    }
    list.sort((a, b) => sort === "name"
      ? a.thread.title.localeCompare(b.thread.title, "zh")
      : b.thread.updatedAt - a.thread.updatedAt)
    return list
  }, [recentOpen, view, workspaces, workspaceId, threads, threadsByWorkspace, q, sort])

  const flatRemoteHits = useMemo(() => {
    if (!recentOpen || !q) return []
    const localKeys = new Set([
      ...recentFlat.map((item) => `${item.workspaceId}:${item.thread.id}`),
      ...(workspaceId ? gone.map((t) => `${workspaceId}:${t.id}`) : []),
    ])
    const seen = new Set<string>()
    const list: WorkspaceSearchHit[] = []
    for (const hits of Object.values(remoteHits)) {
      for (const h of hits) {
        if (!h.threadId) continue
        const key = `${h.workspaceId}:${h.threadId}`
        if (localKeys.has(key) || seen.has(key)) continue
        seen.add(key)
        list.push(h)
      }
    }
    list.sort((a, b) => sort === "name"
      ? (a.threadTitle || a.workspaceName).localeCompare(b.threadTitle || b.workspaceName, "zh")
      : b.updatedAt - a.updatedAt)
    return list
  }, [recentOpen, q, recentFlat, gone, remoteHits, workspaceId, sort])

  useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed || readOnlyDemo || isDemoReadOnly()) {
      setRemoteHits({})
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void api.searchWorkspaces(trimmed, 40, controller.signal)
        .then((res) => {
          if (!controller.signal.aborted) {
            setRemoteHits(groupSearchHitsByWorkspace(res.results ?? []))
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setRemoteHits({})
        })
    }, 250)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [query, readOnlyDemo])

  useEffect(() => {
    if (workspaceId) setExpanded((prev) => (prev.has(workspaceId) ? prev : new Set([...prev, workspaceId])))
  }, [workspaceId])
  useEffect(() => {
    const open = () => { setSidebarMode("research"); setSearching(true) }
    window.addEventListener("ks-search", open); return () => window.removeEventListener("ks-search", open)
  }, [setSidebarMode])
  useEffect(() => { if (searching) search.current?.focus() }, [searching])
  const closeSearch = () => { setSearching(false); setQuery("") }
  const toggleExpand = (id: string) => setExpanded((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next })

  const ThemeIcon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor
  const themeTitle = theme === "light"
    ? tr(lang, "外观：浅色", "Theme: Light")
    : theme === "dark"
      ? tr(lang, "外观：深色", "Theme: Dark")
      : tr(lang, "外观：跟随系统", "Theme: System")

  const desktopDocked = isTauriDesktop() && !onClose
  const resolvedPlatform = desktopPlatform ?? detectFallbackPlatform()
  const macFullHeight = desktopDocked && resolvedPlatform === "darwin"
  const macDrawerInset = Boolean(onClose) && isTauriDesktop() && resolvedPlatform === "darwin"

  return (
    <div className={`flex h-full flex-col px-2 pb-1.5 text-[14px] ${onClose ? `bg-sunk ${macDrawerInset ? "pt-[38px]" : "pt-1.5"}` : `ks-sidebar-surface ${macFullHeight ? "pt-0" : "pt-1.5"}`}`}>
      {macFullHeight ? (
        <div
          data-testid="sidebar-macos-drag-strip"
          onMouseDown={(e) => handleDesktopDragMouseDown(e)}
          className="h-[38px] shrink-0 select-none"
        />
      ) : null}
      <div
        onMouseDown={desktopDocked ? (e) => handleDesktopDragMouseDown(e) : undefined}
        className={`flex shrink-0 items-center gap-1 pl-2 ${macFullHeight ? "h-[44px] py-1.5" : "h-[52px] py-2"}`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-[5px]">
          <Logo size={22} className="shrink-0" />
          <span className="truncate text-[17px] leading-6 font-semibold tracking-[0.03em]">Kausal</span>
        </div>
        <button type="button" aria-label={tr(lang, "搜索研究", "Search research")} title={tr(lang, "搜索研究", "Search research")} onClick={() => { setSidebarMode("research"); setSearching((v) => !v) }} className={iconBtn}><Search size={15} aria-hidden /></button>
        {onClose ? <button type="button" aria-label={tr(lang, "关闭面板", "Close panel")} onClick={onClose} className="grid size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-hover hover:text-ink"><X size={17} /></button>
          : onToggle ? <button type="button" aria-label={tr(lang, "收起研究列表", "Collapse sidebar")} title={tr(lang, "研究列表（⌘B）", "Research sidebar (⌘B)")} onClick={onToggle} className="grid size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-hover hover:text-ink"><PanelLeft size={17} /></button> : null}
      </div>
      <SidebarModeTabs mode={sidebarMode} onChange={setSidebarMode} />
      {sidebarMode === "files" ? <SidebarFilesPanel onOpenFolder={() => setModal({ kind: "newWs" })} onPick={onPick} /> : (<>
      <NewResearchButton hasWorkspace={!!ws} onCreateProject={() => setModal({ kind: "newWs" })} onPick={onPick} />
      {searching ? (
        <div className="mt-2 px-1">
          <label className="flex min-w-0 items-center gap-1.5 rounded-lg bg-card pr-1 pl-2 ring-1 ring-line focus-within:ring-accent">
            <Search size={14} className="shrink-0 text-mute" /><span className="sr-only">{tr(lang, "搜索研究", "Search research")}</span>
            <input ref={search} type="search" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape" && !isImeComposing(e)) { e.preventDefault(); e.stopPropagation(); closeSearch() } }} placeholder={tr(lang, "搜索研究", "Search research")} className="h-7 w-full min-w-0 bg-transparent text-[13px] text-ink outline-none placeholder:text-mute" />
            <button type="button" aria-label={tr(lang, "清除搜索", "Clear search")} onClick={closeSearch} className="grid size-6 shrink-0 place-items-center rounded text-mute hover:text-ink"><X size={13} /></button>
          </label>
        </div>
      ) : null}
      <div className="thin-scroll mt-2 min-h-0 flex-1 space-y-3 overflow-y-auto pb-20">
        <section aria-label={tr(lang, "项目", "Projects")} className="space-y-1">
          <div className="flex h-8 items-center gap-1 pr-0.5 pl-1.5 text-mute">
            <button
              type="button"
              aria-expanded={projectsOpen}
              onClick={() => setProjectsOpen((v) => !v)}
              className="flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 text-[12.5px] font-medium text-mute transition-colors hover:bg-hover hover:text-ink"
            >
              <span>{tr(lang, "项目", "Projects")}</span>
              <ChevronRight size={13} aria-hidden className={`transition-transform ${projectsOpen ? "rotate-90" : ""}`} />
            </button>
            <span className="min-w-0 flex-1" />
            <ViewMenu sort={sort} onSort={setSort} archived={view} onArchived={setView} />
            <button type="button" aria-label={tr(lang, "新建项目", "New project")} title={tr(lang, "新建项目", "New project")} onClick={() => setModal({ kind: "newWs" })} className={iconBtn}><Plus size={15} aria-hidden /></button>
          </div>
          {projectsOpen ? (
            workspaces.length ? (
              <div className="space-y-1">
                {(() => {
                  const hasAnySearchMatch = !!q && (
                    active.length > 0 ||
                    gone.length > 0 ||
                    Object.values(remoteHits).some((hits) => hits.length > 0) ||
                    workspaces.some((w) => w.id !== workspaceId && (threadsByWorkspace[w.id] ?? []).some((t) => t.title.toLowerCase().includes(q)))
                  )
                  return orderedWorkspaces.map((w) => {
                    const wsHits = remoteHits[w.id]
                    const localMatch = w.id !== workspaceId && !!q && (threadsByWorkspace[w.id] ?? []).some((t) => t.title.toLowerCase().includes(q))
                    const autoExpand = !!q && (!!wsHits?.length || localMatch)
                    return (
                      <ProjectNode
                        key={w.id}
                        w={w}
                        isActive={w.id === workspaceId}
                        isPinned={pinnedWsSet.has(w.id)}
                        isExpanded={expanded.has(w.id) || autoExpand}
                        onToggleExpand={() => toggleExpand(w.id)}
                        query={query}
                        view={view}
                        sort={sort}
                        activeThreads={active}
                        archivedThreads={gone}
                        pinnedSet={pinnedSet}
                        cachedThreads={threadsByWorkspace[w.id]}
                        remoteHits={wsHits}
                        suppressNoMatch={hasAnySearchMatch}
                        desktopPlatform={resolvedPlatform}
                        onPick={onPick}
                        onModal={setModal}
                      />
                    )
                  })
                })()}
              </div>
            ) : (
              <p className="px-3 py-1 text-xs text-mute">{tr(lang, "暂无项目", "No projects yet")}</p>
            )
          ) : null}
        </section>

        <section aria-label={tr(lang, "最近研究", "Recent research")} className="space-y-1">
          <div className="flex h-8 items-center gap-1 pr-0.5 pl-1.5 text-mute">
            <button
              type="button"
              aria-expanded={recentOpen}
              onClick={toggleRecentSection}
              className="flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 text-[12.5px] font-medium text-mute transition-colors hover:bg-hover hover:text-ink"
            >
              <span>{tr(lang, "最近", "Recent")}</span>
              <ChevronRight size={13} aria-hidden className={`transition-transform ${recentOpen ? "rotate-90" : ""}`} />
            </button>
          </div>
          {recentOpen ? (
            <div className="space-y-0.5">
              <nav aria-label={tr(lang, "最近研究记录", "Recent threads")} className="px-1">
                <div className="space-y-0.5">
                  {recentFlat.map(({ workspaceId: itemWsId, workspaceName, thread: t }) => (
                    itemWsId === workspaceId ? (
                      <ThreadRow
                        key={`${itemWsId}:${t.id}`}
                        t={t}
                        pinned={pinnedSet.has(t.id)}
                        onPick={onPick}
                        onRename={() => setModal({ kind: "renameThread", id: t.id, name: t.title })}
                        onDelete={() => setModal({ kind: "deleteThread", id: t.id, name: t.title })}
                      />
                    ) : (
                      <button
                        type="button"
                        key={`${itemWsId}:${t.id}`}
                        title={`${t.title} · ${workspaceName}`}
                        onClick={() => { void openWorkspace(itemWsId, { threadId: t.id }); onPick?.() }}
                        onContextMenu={(e) => { if (!isTauriDesktop() || readOnlyDemo) return; e.preventDefault(); void openRemoteThreadContextMenu({ workspaceId: itemWsId, threadId: t.id, onOpenHere: () => { void openWorkspace(itemWsId, { threadId: t.id }); onPick?.() } }) }}
                        className="flex min-h-8 w-full items-center gap-1.5 rounded-lg py-1 pr-2 pl-2.5 text-left text-[13.5px] leading-[20px] text-soft hover:bg-hover hover:text-ink"
                      >
                        {t.forkedFrom ? <span role="img" aria-label="分叉的研究" className="shrink-0 text-mute"><GitBranch size={12} /></span> : null}
                        {t.profile === "managed" ? <span title="仅使用结构化检查与受管估计工具" className="shrink-0 rounded bg-ok-soft px-1 text-[11px] font-medium text-ok">受管</span> : null}
                        <span className="min-w-0 flex-1 truncate">{t.title}</span>
                        <span className="max-w-20 shrink-0 truncate rounded bg-card/80 px-1.5 py-px text-[10.5px] text-mute ring-1 ring-line/60">{workspaceName}</span>
                      </button>
                    )
                  ))}
                  {gone.length ? <p className="px-2.5 pt-2 pb-1 text-[11px] text-mute">已归档 {gone.length}</p> : null}
                  {gone.map((t) => (
                    <ArchivedThreadRow key={t.id} t={t} onDelete={() => setModal({ kind: "deleteThread", id: t.id, name: t.title })} />
                  ))}
                </div>
                {!recentFlat.length && !gone.length && !flatRemoteHits.length ? (
                  <p className="px-2.5 py-1.5 text-xs text-mute">{q ? "没有匹配的研究" : view === "only" ? "没有已归档的研究" : "暂无研究"}</p>
                ) : null}
              </nav>
              {flatRemoteHits.length ? (
                <div className="space-y-0.5 px-1">
                  {flatRemoteHits.map((h) => (
                    <button
                      type="button"
                      key={`${h.workspaceId}:${h.threadId}`}
                      title={h.snippet || h.threadTitle || h.workspaceName}
                      onClick={() => {
                        if (!h.threadId) return
                        if (h.workspaceId === workspaceId) void openThread(h.threadId)
                        else void openWorkspace(h.workspaceId, { threadId: h.threadId })
                        onPick?.()
                      }}
                      className="flex min-h-8 w-full flex-col items-start rounded-lg py-1 pr-2 pl-2.5 text-left hover:bg-hover"
                    >
                      <span className="flex w-full items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{h.threadTitle || h.workspaceName}</span>
                        {h.workspaceId !== workspaceId ? <span className="max-w-20 shrink-0 truncate rounded bg-card/80 px-1.5 py-px text-[10.5px] text-mute ring-1 ring-line/60">{h.workspaceName}</span> : null}
                      </span>
                      {h.snippet && h.matchKind !== "thread_title" ? <span className="w-full truncate text-[11px] text-mute">{h.snippet}</span> : null}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>
      </>)}
      <div className="flex shrink-0 items-center gap-1">
        <button type="button" aria-label={tr(lang, "模型设置", "Settings")} onClick={openSettings} className={`${row} min-w-0 flex-1 font-normal`}>
          <Settings size={17} aria-hidden className="shrink-0 text-soft" /><span className="min-w-0 flex-1 truncate text-ink">{tr(lang, "设置", "Settings")}</span>
          {health && !health.modelConfigured ? <span className="shrink-0 rounded bg-warn-soft px-1 text-[11px] text-warn">{tr(lang, "未配置模型", "No model")}</span> : null}
        </button>
        <button
          type="button"
          aria-label={tr(lang, "切换外观主题", "Toggle appearance theme")}
          title={themeTitle}
          onClick={() => setPrefs({ theme: NEXT_THEME[theme] })}
          className="grid size-8 shrink-0 place-items-center rounded-xl text-soft transition-colors hover:bg-hover hover:text-ink"
        >
          <ThemeIcon size={16} aria-hidden />
        </button>
      </div>
      {modal?.kind === "newWs" ? <CreateProjectDialog onClose={() => setModal(null)} /> : null}
      {modal?.kind === "renameWs" ? <Dialog title="重命名项目" label="名称" initial={modal.ws.name} confirm="保存" onSubmit={(v) => renameWorkspace(modal.ws.id, v)} onClose={() => setModal(null)} /> : null}
      {modal?.kind === "deleteWs" ? (
        <Dialog
          title={modal.ws.sourceDir ? `移除文件夹「${modal.ws.name}」？` : `删除项目「${modal.ws.name}」？`}
          message={modal.ws.sourceDir ? "仅从 Kausal 列表移除，电脑上的原文件夹不会受任何影响。正在运行的研究需要先停止。" : "项目及研究记录会移入系统回收站（尚未放入数据的空项目将直接清理）。正在运行的研究需要先停止。"}
          confirm={modal.ws.sourceDir ? "移除" : "移到回收站"}
          danger
          onSubmit={() => deleteWorkspace(modal.ws.id)}
          onClose={() => setModal(null)}
        />
      ) : null}
      {modal?.kind === "renameThread" ? <Dialog title="重命名研究" label="名称" initial={modal.name} confirm="保存" onSubmit={(v) => renameThread(modal.id, v)} onClose={() => setModal(null)} /> : null}
      {modal?.kind === "deleteThread" ? <Dialog title="永久删除研究" message={`确定永久删除「${modal.name}」吗？删除后对话记录无法恢复。`} confirm="永久删除" danger onSubmit={() => deleteThread(modal.id)} onClose={() => setModal(null)} /> : null}
    </div>
  )
}
