import { BookOpenText, CirclePlus, FileSpreadsheet, FileText, FolderPlus, Image as ImageIcon, MessageSquare, Monitor, Moon, PanelRight, Plug, Puzzle, Search, Sun, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import type { FileEntry, ThreadSummary, WorkspaceFiles, WorkspaceSearchHit } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { isImeComposing, useModalFocus } from "../focus"
import { isMacPlatform, setPrefs, tr, useLang, usePrefs, type Theme } from "../prefs"
import { closeCommandPalette, insertFileMention, loadAllWorkspaceThreads, newThread, openCanvas, openCommandPalette, openSettingsTab, openThread, openWorkspace, togglePanel, useStore, type PreviewTarget } from "../store"
import { CreateProjectDialog } from "./LocalImport"
import { previewKind } from "./preview-kind"
import { consumePendingQuickOpenMode } from "./SidebarFilesPanel"

export type QuickOpenMode = "all" | "files"
export type QuickOpenFileScope = "source" | "inputs" | "outputs"
export type QuickOpenFileEntry = { scope: QuickOpenFileScope; path: string; size: number; modifiedAt: number }

const NEXT_THEME: Record<Theme, Theme> = { light: "dark", dark: "system", system: "light" }
const DATA_FILE_RE = /\.(csv|tsv|xlsx?|xlsm|dta|z?sav|parquet|pq)$/i
const SCRIPT_FILE_RE = /\.(py|do|r|rmd|qmd|ipynb|sql|tex|md)$/i
const KBD_CLS = "rounded border border-line bg-card px-1 py-0.5 font-mono text-[10.5px] text-soft"

function isInternalOutputFile(relPath: string): boolean {
  const segs = relPath.replaceAll("\\", "/").replace(/^\/+/, "").split("/").filter(Boolean)
  if (!segs.length || segs[0] === "managed" || segs[0] === "ledger" || segs.some((s) => s.startsWith("."))) return true
  const base = segs[segs.length - 1]!.toLowerCase()
  return base === "sample_flow.json" || base === "data_checks.json" || /^validation_.*\.json$/i.test(base) || /\.meta\.json$/i.test(base)
}

/** 路径模糊匹配：优先支持多词子串匹配，单词时退化为顺序子序列匹配。 */
export function fuzzyMatchPath(path: string, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return false
  const target = path.toLowerCase()
  const tokens = q.split(/\s+/).filter(Boolean)
  if (tokens.every((tok) => target.includes(tok))) return true
  if (tokens.length > 1) return false
  let pos = 0
  for (let i = 0; i < q.length; i++) {
    const idx = target.indexOf(q[i]!, pos)
    if (idx < 0) return false
    pos = idx + 1
  }
  return true
}

function filePriorityTier(entry: QuickOpenFileEntry): number {
  if (entry.scope === "inputs" || entry.scope === "outputs") return 0
  return DATA_FILE_RE.test(entry.path) || SCRIPT_FILE_RE.test(entry.path) ? 0 : 1
}

function matchRank(path: string, tokens: string[]): number {
  const lower = path.toLowerCase()
  const base = lower.slice(lower.lastIndexOf("/") + 1)
  if (tokens.every((tok) => base.includes(tok))) return 0
  if (tokens.every((tok) => lower.includes(tok))) return 1
  return 2
}

/** 收集工作目录、输入数据与研究者产出（过滤内部协议文件），空查询优先核心文件与最新产出。 */
export function collectQuickOpenFiles(files: WorkspaceFiles | null | undefined, query: string, limit = 15): QuickOpenFileEntry[] {
  if (!files || limit <= 0) return []
  const q = query.trim().toLowerCase()
  const tokens = q ? q.split(/\s+/).filter(Boolean) : []
  const seen = new Set<string>()
  const out: QuickOpenFileEntry[] = []

  const push = (scope: QuickOpenFileScope, list: readonly FileEntry[] | undefined, filterInternal: boolean) => {
    for (const f of list ?? []) {
      const p = f?.path?.trim()
      if (!p || (filterInternal && isInternalOutputFile(p)) || (q && !fuzzyMatchPath(p, q))) continue
      const key = `${scope}:${p}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ scope, path: p, size: Number.isFinite(f.size) ? f.size : 0, modifiedAt: Number.isFinite(f.modifiedAt) ? f.modifiedAt : 0 })
    }
  }

  push("source", files.sourceFiles, false)
  push("inputs", files.inputs, false)
  push("outputs", files.outputs, true)

  const scopeRank = (s: QuickOpenFileScope) => (s === "source" ? 0 : s === "inputs" ? 1 : 2)
  out.sort((a, b) => {
    if (q) {
      const rankDiff = matchRank(a.path, tokens) - matchRank(b.path, tokens)
      if (rankDiff !== 0) return rankDiff
    }
    const tierDiff = filePriorityTier(a) - filePriorityTier(b)
    if (tierDiff !== 0) return tierDiff
    if (b.modifiedAt !== a.modifiedAt) return b.modifiedAt - a.modifiedAt
    const scopeDiff = scopeRank(a.scope) - scopeRank(b.scope)
    if (scopeDiff !== 0) return scopeDiff
    if (q && a.path.length !== b.path.length) return a.path.length - b.path.length
    return a.path.localeCompare(b.path)
  })
  return out.slice(0, limit)
}

export function buildFilePreviewTarget(workspaceId: string, path: string, scope: QuickOpenFileScope): PreviewTarget {
  if (scope === "source") {
    return { title: path, url: api.sourceFileUrl(workspaceId, path, true), download: api.sourceFileUrl(workspaceId, path), previewScope: "source", workspaceId }
  }
  const base = `/api/workspaces/${encodeURIComponent(workspaceId)}/files/${scope}/${encodeURIComponent(path)}`
  const kind = previewKind(path)
  const inline = kind === "structured-pdf" || kind === "image"
  return { title: path, url: `${base}${inline ? "?inline=1" : ""}`, download: base, previewScope: scope === "outputs" ? "files" : "inputs", workspaceId }
}

function renderHighlightedPath(path: string, query: string): ReactNode {
  const q = query.trim().toLowerCase()
  const lower = path.toLowerCase()
  if (!q || lower.length !== path.length) return path
  const mask = new Array<boolean>(path.length).fill(false)
  const tokens = q.split(/\s+/).filter(Boolean)
  if (tokens.every((tok) => lower.includes(tok))) {
    for (const tok of tokens) {
      const start = lower.indexOf(tok)
      if (start >= 0) for (let i = start; i < start + tok.length; i++) mask[i] = true
    }
  } else if (tokens.length === 1) {
    let pos = 0
    for (let i = 0; i < q.length; i++) {
      const idx = lower.indexOf(q[i]!, pos)
      if (idx < 0) return path
      mask[idx] = true
      pos = idx + 1
    }
  } else return path
  const parts: ReactNode[] = []
  for (let i = 0; i < path.length;) {
    const hit = mask[i]!
    let j = i + 1
    while (j < path.length && mask[j] === hit) j++
    const seg = path.slice(i, j)
    parts.push(hit ? <mark key={i} className="rounded-sm bg-accent-soft px-0.5 font-semibold text-accent">{seg}</mark> : seg)
    i = j
  }
  return parts
}

type PaletteItem = {
  id: string
  section: "recent" | "hits" | "files" | "commands"
  title: string
  titleNode?: ReactNode
  subtitle?: string
  badge?: string
  icon: ReactNode
  disabled?: boolean
  run: () => void
  mention?: () => void
}

type RecentThreadEntry = { workspaceId: string; workspaceName: string; thread: ThreadSummary }

export function CommandPaletteDialog({
  onOpenCreateProject,
  initialMode = "all",
  mode: controlledMode,
  onModeChange,
}: {
  onOpenCreateProject: () => void
  initialMode?: QuickOpenMode
  mode?: QuickOpenMode
  onModeChange?: (mode: QuickOpenMode) => void
}) {
  const lang = useLang()
  const theme = usePrefs((p) => p.theme)
  const workspaces = useStore((s) => s.workspaces)
  const workspaceId = useStore((s) => s.workspaceId)
  const threads = useStore((s) => s.threads)
  const threadsByWorkspace = useStore((s) => s.threadsByWorkspace)
  const files = useStore((s) => s.files)
  const readOnlyDemo = useStore((s) => s.readOnlyDemo)

  const [localMode, setLocalMode] = useState<QuickOpenMode>(initialMode)
  const mode = controlledMode ?? localMode
  const setMode = (next: QuickOpenMode) => { if (controlledMode === undefined) setLocalMode(next); onModeChange?.(next) }

  const [query, setQuery] = useState("")
  const [hits, setHits] = useState<WorkspaceSearchHit[]>([])
  const [searching, setSearching] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)

  const box = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useModalFocus(box, closeCommandPalette)
  useEffect(() => { void loadAllWorkspaceThreads() }, [])
  useEffect(() => { if (mode) inputRef.current?.focus() }, [mode])

  const trimmed = query.trim()

  useEffect(() => {
    if (mode === "files" || !trimmed || readOnlyDemo || isDemoReadOnly()) {
      setHits([]); setSearching(false); return
    }
    const controller = new AbortController()
    setSearching(true)
    const timer = setTimeout(() => {
      void api.searchWorkspaces(trimmed, 20, controller.signal)
        .then((res) => { if (!controller.signal.aborted) { setHits(res.results ?? []); setSearching(false) } })
        .catch(() => { if (!controller.signal.aborted) { setHits([]); setSearching(false) } })
    }, 250)
    return () => { clearTimeout(timer); controller.abort() }
  }, [mode, trimmed, readOnlyDemo])

  const recentThreads = useMemo<RecentThreadEntry[]>(() => {
    const seen = new Set<string>()
    const list: RecentThreadEntry[] = []
    for (const w of workspaces) {
      const wsThreads = w.id === workspaceId ? threads : (threadsByWorkspace[w.id] ?? [])
      for (const t of wsThreads) {
        const key = `${w.id}:${t.id}`
        if (seen.has(key)) continue
        seen.add(key)
        list.push({ workspaceId: w.id, workspaceName: w.name, thread: t })
      }
    }
    list.sort((a, b) => b.thread.updatedAt - a.thread.updatedAt)
    return list.slice(0, 5)
  }, [workspaces, workspaceId, threads, threadsByWorkspace])

  const themeLabel = theme === "light" ? tr(lang, "浅色", "Light") : theme === "dark" ? tr(lang, "深色", "Dark") : tr(lang, "跟随系统", "System")
  const ThemeIcon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor

  const commands = useMemo<PaletteItem[]>(() => {
    if (mode === "files") return []
    const cls = "shrink-0 text-soft"
    const list: PaletteItem[] = [
      { id: "cmd:new-research", section: "commands", title: tr(lang, "新建研究", "New research"), icon: <CirclePlus size={15} aria-hidden className={cls} />, disabled: !workspaceId || readOnlyDemo, run: () => { closeCommandPalette(); newThread("free") } },
      { id: "cmd:create-project", section: "commands", title: tr(lang, "创建项目", "Create project"), icon: <FolderPlus size={15} aria-hidden className={cls} />, disabled: readOnlyDemo, run: () => { onOpenCreateProject() } },
      { id: "cmd:toggle-canvas", section: "commands", title: tr(lang, "打开交付与文件", "Open deliveries & files"), icon: <PanelRight size={15} aria-hidden className={cls} />, run: () => { closeCommandPalette(); togglePanel() } },
      { id: "cmd:skills", section: "commands", title: tr(lang, "Skill 设置", "Skill settings"), icon: <Puzzle size={15} aria-hidden className={cls} />, run: () => { openSettingsTab("skills") } },
      { id: "cmd:mcp", section: "commands", title: tr(lang, "MCP 设置", "MCP settings"), icon: <Plug size={15} aria-hidden className={cls} />, run: () => { openSettingsTab("mcp") } },
      { id: "cmd:typography", section: "commands", title: tr(lang, "期刊排版设置", "Journal typography settings"), icon: <BookOpenText size={15} aria-hidden className={cls} />, run: () => { openSettingsTab("typography") } },
      { id: "cmd:theme", section: "commands", title: tr(lang, "切换外观主题", "Toggle appearance theme"), badge: themeLabel, icon: <ThemeIcon size={15} aria-hidden className={cls} />, run: () => { setPrefs({ theme: NEXT_THEME[theme] }); closeCommandPalette() } },
    ]
    if (!trimmed) return list
    const q = trimmed.toLowerCase()
    return list.filter((c) => c.title.toLowerCase().includes(q) || (c.badge?.toLowerCase().includes(q) ?? false))
  }, [mode, lang, workspaceId, readOnlyDemo, onOpenCreateProject, theme, themeLabel, ThemeIcon, trimmed])

  const fileItems = useMemo<PaletteItem[]>(() => {
    if (!workspaceId || (mode === "all" && !trimmed)) return []
    return collectQuickOpenFiles(files, trimmed, mode === "files" ? 15 : 12).map((f) => {
      const Icon = previewKind(f.path) === "image" ? ImageIcon : DATA_FILE_RE.test(f.path) ? FileSpreadsheet : FileText
      const badge = f.scope === "source" ? tr(lang, "工作目录", "Source") : f.scope === "inputs" ? tr(lang, "输入数据", "Input") : tr(lang, "研究产出", "Output")
      return {
        id: `file:${f.scope}:${f.path}`,
        section: "files",
        title: f.path,
        titleNode: trimmed ? renderHighlightedPath(f.path, trimmed) : f.path,
        badge,
        icon: <Icon size={15} aria-hidden className="shrink-0 text-soft" />,
        run: () => {
          closeCommandPalette()
          openCanvas(f.scope === "outputs" ? "delivery" : "data", buildFilePreviewTarget(workspaceId, f.path, f.scope))
        },
        mention: readOnlyDemo ? undefined : () => {
          insertFileMention(f.path)
          closeCommandPalette()
        },
      }
    })
  }, [mode, trimmed, workspaceId, files, lang, readOnlyDemo])

  const hitItems = useMemo<PaletteItem[]>(() => {
    if (mode === "files" || !trimmed) return []
    const seen = new Set<string>()
    const out: PaletteItem[] = []
    for (const h of hits) {
      const key = `${h.workspaceId}:${h.threadId ?? "ws"}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        id: `hit:${key}`,
        section: "hits",
        title: h.threadTitle || h.workspaceName,
        subtitle: h.snippet && h.snippet !== (h.threadTitle || h.workspaceName) ? h.snippet : undefined,
        badge: h.workspaceName,
        icon: <MessageSquare size={15} aria-hidden className="shrink-0 text-soft" />,
        run: () => {
          closeCommandPalette()
          if (h.workspaceId === workspaceId && h.threadId) void openThread(h.threadId)
          else void openWorkspace(h.workspaceId, h.threadId ? { threadId: h.threadId } : undefined)
        },
      })
    }
    return out
  }, [mode, trimmed, hits, workspaceId])

  const recentItems = useMemo<PaletteItem[]>(() => {
    if (mode === "files" || trimmed) return []
    return recentThreads.map((entry) => ({
      id: `recent:${entry.workspaceId}:${entry.thread.id}`,
      section: "recent",
      title: entry.thread.title,
      badge: entry.workspaceName,
      icon: <MessageSquare size={15} aria-hidden className="shrink-0 text-soft" />,
      run: () => {
        closeCommandPalette()
        if (entry.workspaceId === workspaceId) void openThread(entry.thread.id)
        else void openWorkspace(entry.workspaceId, { threadId: entry.thread.id })
      },
    }))
  }, [mode, trimmed, recentThreads, workspaceId])

  const items = useMemo<PaletteItem[]>(() => (
    mode === "files" ? fileItems : trimmed ? [...hitItems, ...fileItems, ...commands] : [...recentItems, ...commands]
  ), [mode, trimmed, hitItems, fileItems, commands, recentItems])

  const firstEnabledIdx = useMemo(() => {
    const idx = items.findIndex((item) => !item.disabled)
    return idx >= 0 ? idx : 0
  }, [items])

  const resetKey = `${mode}\0${trimmed}\0${firstEnabledIdx}`
  const [prevResetKey, setPrevResetKey] = useState(resetKey)
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey)
    setActiveIndex(firstEnabledIdx)
  }

  const safeActive = items.length ? Math.min(activeIndex, items.length - 1) : -1

  useEffect(() => {
    if (safeActive < 0) return
    listRef.current?.querySelector<HTMLElement>(`[data-palette-idx="${safeActive}"]`)?.scrollIntoView?.({ block: "nearest" })
  }, [safeActive])

  const moveSelection = (delta: 1 | -1) => {
    if (!items.length) return
    let idx = safeActive < 0 ? 0 : safeActive
    for (let step = 0; step < items.length; step++) {
      idx = (idx + delta + items.length) % items.length
      if (!items[idx]?.disabled) { setActiveIndex(idx); return }
    }
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (isImeComposing(e)) return
    if (e.key === "Tab" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault(); e.stopPropagation?.(); setMode(mode === "all" ? "files" : "all"); inputRef.current?.focus(); return
    }
    if (e.key === "ArrowDown") { e.preventDefault(); moveSelection(1); return }
    if (e.key === "ArrowUp") { e.preventDefault(); moveSelection(-1); return }
    if (e.key === "Enter") {
      const target = safeActive >= 0 ? items[safeActive] : undefined
      if (!target || target.disabled) return
      if (e.shiftKey) { if (target.mention) { e.preventDefault(); target.mention() }; return }
      e.preventDefault(); target.run()
    }
  }

  const modKey = isMacPlatform() ? "⌘" : "Ctrl+"
  const sections: { key: PaletteItem["section"]; label: string; list: PaletteItem[] }[] = mode === "files"
    ? [{ key: "files", label: trimmed ? tr(lang, "匹配文件", "Matching files") : tr(lang, "最近与核心文件", "Recent & core files"), list: fileItems }]
    : trimmed
      ? [
        { key: "hits", label: tr(lang, "研究记录", "Research"), list: hitItems },
        { key: "files", label: tr(lang, "当前项目文件", "Project files"), list: fileItems },
        { key: "commands", label: tr(lang, "快捷指令", "Commands"), list: commands },
      ]
      : [
        { key: "recent", label: tr(lang, "最近研究", "Recent research"), list: recentItems },
        { key: "commands", label: tr(lang, "快捷指令", "Commands"), list: commands },
      ]

  const emptyMessage = mode === "files"
    ? !workspaceId ? tr(lang, "请先选择一个项目", "Select a project first")
      : trimmed ? tr(lang, "没有匹配的文件", "No matching files") : tr(lang, "当前项目暂无文件", "No files in this project yet")
    : searching ? tr(lang, "正在搜索…", "Searching…") : tr(lang, "没有匹配的研究、文件或指令", "No matching research, files, or commands")

  let runningIdx = 0

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[12vh]"
      role="dialog"
      aria-modal="true"
      aria-label={mode === "files" ? tr(lang, "极速跳转文件", "Quick open files") : tr(lang, "全局搜索与快捷指令", "Global search and commands")}
      onKeyDown={onKeyDown}
    >
      <button type="button" aria-label={tr(lang, "关闭", "Close")} tabIndex={-1} className="absolute inset-0 bg-black/35" onClick={closeCommandPalette} />
      <div ref={box} className="rise relative flex max-h-[min(70vh,540px)] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-line bg-card shadow-pop">
        <div className="flex shrink-0 items-center gap-2 border-b border-line px-3.5 py-2.5 transition-colors focus-within:border-accent/45">
          <Search size={16} aria-hidden className="shrink-0 text-mute" />
          <input
            ref={inputRef}
            type="search"
            aria-label={mode === "files" ? tr(lang, "搜索工作区文件", "Search workspace files") : tr(lang, "搜索研究、文件或指令", "Search research, files, or commands")}
            placeholder={mode === "files" ? tr(lang, "跳转工作区文件…", "Jump to workspace file…") : tr(lang, "搜索研究、文件或快捷指令…", "Search research, files, or commands…")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-7 min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none focus-visible:outline-none placeholder:text-mute"
          />
          {query ? (
            <button type="button" aria-label={tr(lang, "清除搜索", "Clear search")} onClick={() => { setQuery(""); inputRef.current?.focus() }} className="grid size-6 shrink-0 place-items-center rounded-md text-mute hover:bg-hover hover:text-ink">
              <X size={14} aria-hidden />
            </button>
          ) : null}
          <div role="tablist" aria-label={tr(lang, "搜索范围", "Search scope")} className="flex shrink-0 items-center gap-0.5 rounded-lg bg-sunk p-0.5 ring-1 ring-line/80">
            {([
              { id: "all", label: tr(lang, "全部", "All"), hint: `${modKey}K` },
              { id: "files", label: tr(lang, "文件", "Files"), hint: `${modKey}P` },
            ] as const).map((tab) => {
              const active = mode === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  onClick={() => { setMode(tab.id); inputRef.current?.focus() }}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] transition-colors ${active ? "bg-card font-medium text-ink shadow-card" : "text-soft hover:text-ink"}`}
                >
                  <span>{tab.label}</span>
                  <span className="hidden font-mono text-[10.5px] text-mute sm:inline">{tab.hint}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div ref={listRef} role="listbox" aria-label={tr(lang, "搜索结果与快捷指令", "Results and commands")} className="thin-scroll min-h-0 flex-1 overflow-y-auto p-1.5">
          {sections.map((sec) => {
            if (!sec.list.length) return null
            return (
              <div key={sec.key} className="py-1">
                <p className="px-2.5 py-1 text-[11px] font-medium text-mute">{sec.label}</p>
                <div className="space-y-0.5">
                  {sec.list.map((item) => {
                    const idx = runningIdx++
                    const selected = idx === safeActive
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        data-palette-idx={idx}
                        data-active={selected ? "true" : undefined}
                        disabled={item.disabled}
                        onMouseEnter={() => { if (!item.disabled) setActiveIndex(idx) }}
                        onClick={() => { if (!item.disabled) item.run() }}
                        className={`flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors disabled:opacity-45 ${selected ? "bg-hover text-ink" : "text-soft hover:bg-hover hover:text-ink"}`}
                      >
                        <span className="mt-0.5 shrink-0">{item.icon}</span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-2">
                            <span title={item.title} className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink">
                              {item.titleNode ?? item.title}
                            </span>
                            {item.badge ? (
                              <span className="max-w-32 shrink-0 truncate rounded-md bg-sunk px-1.5 py-0.5 text-[11px] text-mute ring-1 ring-line/70">{item.badge}</span>
                            ) : null}
                          </span>
                          {item.subtitle ? <span className="mt-0.5 block line-clamp-2 text-[12px] leading-relaxed text-mute">{item.subtitle}</span> : null}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })}

          {!items.length && (mode === "files" || trimmed) ? (
            <p className="px-3 py-8 text-center text-[13px] text-mute">{emptyMessage}</p>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-line bg-sunk/60 px-3.5 py-2 text-[11px] text-mute">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span><kbd className={KBD_CLS}>↑↓</kbd> {tr(lang, "选择", "Move")}</span>
            <span><kbd className={KBD_CLS}>Enter</kbd> {tr(lang, "打开", "Open")}</span>
            <span><kbd className={KBD_CLS}>Shift+Enter</kbd> {tr(lang, "引用到对话", "Mention in chat")}</span>
          </div>
          <span><kbd className={KBD_CLS}>Tab</kbd> {tr(lang, "切换模式", "Switch mode")}</span>
        </div>
      </div>
    </div>
  )
}

export function CommandPalette() {
  const open = useStore((s) => s.commandPaletteOpen)
  const [mode, setMode] = useState<QuickOpenMode>(() => consumePendingQuickOpenMode() ?? "all")
  const [createProjectOpen, setCreateProjectOpen] = useState(false)
  const prevOpen = useRef(open)

  useEffect(() => {
    const onQuickOpen = (ev: Event) => {
      const raw = (ev as CustomEvent<{ mode?: unknown }> | undefined)?.detail?.mode
      consumePendingQuickOpenMode()
      setMode(raw === "all" ? "all" : "files")
      openCommandPalette()
    }
    window.addEventListener("ks-quick-open", onQuickOpen)
    return () => window.removeEventListener("ks-quick-open", onQuickOpen)
  }, [])

  useEffect(() => {
    if (prevOpen.current && !open) setMode("all")
    prevOpen.current = open
  }, [open])

  return (
    <>
      {open ? <CommandPaletteDialog mode={mode} onModeChange={setMode} onOpenCreateProject={() => { closeCommandPalette(); setCreateProjectOpen(true) }} /> : null}
      {createProjectOpen ? <CreateProjectDialog onClose={() => setCreateProjectOpen(false)} /> : null}
    </>
  )
}
