import { BookOpenText, CirclePlus, FileSpreadsheet, FileText, FolderPlus, MessageSquare, Monitor, Moon, PanelRight, Plug, Puzzle, Search, Sun, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import type { ThreadSummary, WorkspaceSearchHit } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { isImeComposing, useModalFocus } from "../focus"
import { setPrefs, tr, useLang, usePrefs, type Theme } from "../prefs"
import { closeCommandPalette, loadAllWorkspaceThreads, newThread, openCanvas, openSettingsTab, openThread, openWorkspace, togglePanel, useStore, type PreviewTarget } from "../store"
import { CreateProjectDialog } from "./LocalImport"
import { previewKind } from "./preview-kind"

const NEXT_THEME: Record<Theme, Theme> = { light: "dark", dark: "system", system: "light" }
const DATA_FILE_RE = /\.(csv|tsv|xlsx?|xlsm|dta|z?sav|parquet|pq)$/i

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

export function buildFilePreviewTarget(workspaceId: string, path: string, scope: "source" | "inputs"): PreviewTarget {
  if (scope === "source") {
    return {
      title: path,
      url: api.sourceFileUrl(workspaceId, path, true),
      download: api.sourceFileUrl(workspaceId, path),
      previewScope: "source",
      workspaceId,
    }
  }
  const inputUrl = `/api/workspaces/${encodeURIComponent(workspaceId)}/files/inputs/${encodeURIComponent(path)}`
  const kind = previewKind(path)
  return {
    title: path,
    url: `${inputUrl}${kind === "structured-pdf" ? "?inline=1" : ""}`,
    download: inputUrl,
    previewScope: "inputs",
    workspaceId,
  }
}

type PaletteItem = {
  id: string
  section: "recent" | "hits" | "files" | "commands"
  title: string
  subtitle?: string
  badge?: string
  icon: ReactNode
  disabled?: boolean
  run: () => void
}

type RecentThreadEntry = {
  workspaceId: string
  workspaceName: string
  thread: ThreadSummary
}

export function CommandPaletteDialog({ onOpenCreateProject }: { onOpenCreateProject: () => void }) {
  const lang = useLang()
  const theme = usePrefs((p) => p.theme)
  const workspaces = useStore((s) => s.workspaces)
  const workspaceId = useStore((s) => s.workspaceId)
  const threads = useStore((s) => s.threads)
  const threadsByWorkspace = useStore((s) => s.threadsByWorkspace)
  const files = useStore((s) => s.files)
  const readOnlyDemo = useStore((s) => s.readOnlyDemo)

  const [query, setQuery] = useState("")
  const [hits, setHits] = useState<WorkspaceSearchHit[]>([])
  const [searching, setSearching] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)

  const box = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useModalFocus(box, closeCommandPalette)

  useEffect(() => {
    inputRef.current?.focus()
    void loadAllWorkspaceThreads()
  }, [])

  const trimmed = query.trim()

  useEffect(() => {
    if (!trimmed || readOnlyDemo || isDemoReadOnly()) {
      setHits([])
      setSearching(false)
      return
    }
    const controller = new AbortController()
    setSearching(true)
    const timer = setTimeout(() => {
      void api.searchWorkspaces(trimmed, 20, controller.signal)
        .then((res) => {
          if (!controller.signal.aborted) {
            setHits(res.results ?? [])
            setSearching(false)
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setHits([])
            setSearching(false)
          }
        })
    }, 250)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [trimmed, readOnlyDemo])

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

  const themeLabel = theme === "light"
    ? tr(lang, "浅色", "Light")
    : theme === "dark"
      ? tr(lang, "深色", "Dark")
      : tr(lang, "跟随系统", "System")
  const ThemeIcon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor

  const commands = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [
      {
        id: "cmd:new-research",
        section: "commands",
        title: tr(lang, "新建研究", "New research"),
        icon: <CirclePlus size={15} aria-hidden className="shrink-0 text-soft" />,
        disabled: !workspaceId || readOnlyDemo,
        run: () => {
          closeCommandPalette()
          newThread("free")
        },
      },
      {
        id: "cmd:create-project",
        section: "commands",
        title: tr(lang, "创建项目", "Create project"),
        icon: <FolderPlus size={15} aria-hidden className="shrink-0 text-soft" />,
        disabled: readOnlyDemo,
        run: () => {
          onOpenCreateProject()
        },
      },
      {
        id: "cmd:toggle-canvas",
        section: "commands",
        title: tr(lang, "打开交付与文件", "Open deliveries & files"),
        icon: <PanelRight size={15} aria-hidden className="shrink-0 text-soft" />,
        run: () => {
          closeCommandPalette()
          togglePanel()
        },
      },
      {
        id: "cmd:skills",
        section: "commands",
        title: tr(lang, "Skill 设置", "Skill settings"),
        icon: <Puzzle size={15} aria-hidden className="shrink-0 text-soft" />,
        run: () => {
          openSettingsTab("skills")
        },
      },
      {
        id: "cmd:mcp",
        section: "commands",
        title: tr(lang, "MCP 设置", "MCP settings"),
        icon: <Plug size={15} aria-hidden className="shrink-0 text-soft" />,
        run: () => {
          openSettingsTab("mcp")
        },
      },
      {
        id: "cmd:typography",
        section: "commands",
        title: tr(lang, "期刊排版设置", "Journal typography settings"),
        icon: <BookOpenText size={15} aria-hidden className="shrink-0 text-soft" />,
        run: () => {
          openSettingsTab("typography")
        },
      },
      {
        id: "cmd:theme",
        section: "commands",
        title: tr(lang, "切换外观主题", "Toggle appearance theme"),
        badge: themeLabel,
        icon: <ThemeIcon size={15} aria-hidden className="shrink-0 text-soft" />,
        run: () => {
          setPrefs({ theme: NEXT_THEME[theme] })
          closeCommandPalette()
        },
      },
    ]
    if (!trimmed) return list
    const q = trimmed.toLowerCase()
    return list.filter((c) => c.title.toLowerCase().includes(q) || (c.badge?.toLowerCase().includes(q) ?? false))
  }, [lang, workspaceId, readOnlyDemo, onOpenCreateProject, theme, themeLabel, ThemeIcon, trimmed])

  const fileItems = useMemo<PaletteItem[]>(() => {
    if (!trimmed || !workspaceId) return []
    const out: PaletteItem[] = []
    for (const f of files.sourceFiles ?? []) {
      if (!fuzzyMatchPath(f.path, trimmed)) continue
      const Icon = DATA_FILE_RE.test(f.path) ? FileSpreadsheet : FileText
      out.push({
        id: `file:source:${f.path}`,
        section: "files",
        title: f.path,
        badge: tr(lang, "工作目录", "Source"),
        icon: <Icon size={15} aria-hidden className="shrink-0 text-soft" />,
        run: () => {
          closeCommandPalette()
          openCanvas("data", buildFilePreviewTarget(workspaceId, f.path, "source"))
        },
      })
    }
    for (const f of files.inputs ?? []) {
      if (!fuzzyMatchPath(f.path, trimmed)) continue
      const Icon = DATA_FILE_RE.test(f.path) ? FileSpreadsheet : FileText
      out.push({
        id: `file:input:${f.path}`,
        section: "files",
        title: f.path,
        badge: tr(lang, "输入数据", "Input"),
        icon: <Icon size={15} aria-hidden className="shrink-0 text-soft" />,
        run: () => {
          closeCommandPalette()
          openCanvas("data", buildFilePreviewTarget(workspaceId, f.path, "inputs"))
        },
      })
    }
    return out.slice(0, 12)
  }, [trimmed, workspaceId, files.sourceFiles, files.inputs, lang])

  const hitItems = useMemo<PaletteItem[]>(() => {
    if (!trimmed) return []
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
          if (h.workspaceId === workspaceId && h.threadId) {
            void openThread(h.threadId)
          } else {
            void openWorkspace(h.workspaceId, h.threadId ? { threadId: h.threadId } : undefined)
          }
        },
      })
    }
    return out
  }, [trimmed, hits, workspaceId])

  const recentItems = useMemo<PaletteItem[]>(() => {
    if (trimmed) return []
    return recentThreads.map((entry) => ({
      id: `recent:${entry.workspaceId}:${entry.thread.id}`,
      section: "recent",
      title: entry.thread.title,
      badge: entry.workspaceName,
      icon: <MessageSquare size={15} aria-hidden className="shrink-0 text-soft" />,
      run: () => {
        closeCommandPalette()
        if (entry.workspaceId === workspaceId) {
          void openThread(entry.thread.id)
        } else {
          void openWorkspace(entry.workspaceId, { threadId: entry.thread.id })
        }
      },
    }))
  }, [trimmed, recentThreads, workspaceId])

  const items = useMemo<PaletteItem[]>(() => (
    trimmed
      ? [...hitItems, ...fileItems, ...commands]
      : [...recentItems, ...commands]
  ), [trimmed, hitItems, fileItems, commands, recentItems])

  const firstEnabledIdx = useMemo(() => {
    const idx = items.findIndex((item) => !item.disabled)
    return idx >= 0 ? idx : 0
  }, [items])

  useEffect(() => {
    setActiveIndex(firstEnabledIdx)
  }, [firstEnabledIdx])

  const safeActive = items.length ? Math.min(activeIndex, items.length - 1) : -1

  useEffect(() => {
    if (safeActive < 0) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-palette-idx="${safeActive}"]`)
    el?.scrollIntoView?.({ block: "nearest" })
  }, [safeActive])

  const moveSelection = (delta: 1 | -1) => {
    if (!items.length) return
    let idx = safeActive < 0 ? 0 : safeActive
    for (let step = 0; step < items.length; step++) {
      idx = (idx + delta + items.length) % items.length
      if (!items[idx]?.disabled) {
        setActiveIndex(idx)
        return
      }
    }
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (isImeComposing(e)) return
    if (e.key === "ArrowDown") {
      e.preventDefault()
      moveSelection(1)
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      moveSelection(-1)
    } else if (e.key === "Enter") {
      const target = safeActive >= 0 ? items[safeActive] : undefined
      if (target && !target.disabled) {
        e.preventDefault()
        target.run()
      }
    }
  }

  const sections: { key: PaletteItem["section"]; label: string; list: PaletteItem[] }[] = trimmed
    ? [
      { key: "hits", label: tr(lang, "研究记录", "Research"), list: hitItems },
      { key: "files", label: tr(lang, "当前项目文件", "Project files"), list: fileItems },
      { key: "commands", label: tr(lang, "快捷指令", "Commands"), list: commands },
    ]
    : [
      { key: "recent", label: tr(lang, "最近研究", "Recent research"), list: recentItems },
      { key: "commands", label: tr(lang, "快捷指令", "Commands"), list: commands },
    ]

  let runningIdx = 0

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[12vh]"
      role="dialog"
      aria-modal="true"
      aria-label={tr(lang, "全局搜索与快捷指令", "Global search and commands")}
      onKeyDown={onKeyDown}
    >
      <button
        type="button"
        aria-label={tr(lang, "关闭", "Close")}
        tabIndex={-1}
        className="absolute inset-0 bg-black/35"
        onClick={closeCommandPalette}
      />
      <div
        ref={box}
        className="rise relative flex max-h-[min(70vh,540px)] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-line bg-card shadow-pop"
      >
        <div className="flex shrink-0 items-center gap-2.5 border-b border-line px-3.5 py-2.5 transition-colors focus-within:border-accent/45">
          <Search size={16} aria-hidden className="shrink-0 text-mute" />
          <input
            ref={inputRef}
            type="search"
            aria-label={tr(lang, "搜索研究、文件或指令", "Search research, files, or commands")}
            placeholder={tr(lang, "搜索研究、文件或快捷指令…", "Search research, files, or commands…")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-7 min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none focus-visible:outline-none placeholder:text-mute"
          />
          {query ? (
            <button
              type="button"
              aria-label={tr(lang, "清除搜索", "Clear search")}
              onClick={() => { setQuery(""); inputRef.current?.focus() }}
              className="grid size-6 shrink-0 place-items-center rounded-md text-mute hover:bg-hover hover:text-ink"
            >
              <X size={14} aria-hidden />
            </button>
          ) : null}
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
                            <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink">{item.title}</span>
                            {item.badge ? (
                              <span className="max-w-32 shrink-0 truncate rounded-md bg-sunk px-1.5 py-0.5 text-[11px] text-mute ring-1 ring-line/70">
                                {item.badge}
                              </span>
                            ) : null}
                          </span>
                          {item.subtitle ? (
                            <span className="mt-0.5 block line-clamp-2 text-[12px] leading-relaxed text-mute">
                              {item.subtitle}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })}

          {trimmed && !items.length ? (
            <p className="px-3 py-8 text-center text-[13px] text-mute">
              {searching ? tr(lang, "正在搜索…", "Searching…") : tr(lang, "没有匹配的研究、文件或指令", "No matching research, files, or commands")}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  )
}

export function CommandPalette() {
  const open = useStore((s) => s.commandPaletteOpen)
  const [createProjectOpen, setCreateProjectOpen] = useState(false)
  return (
    <>
      {open ? <CommandPaletteDialog onOpenCreateProject={() => { closeCommandPalette(); setCreateProjectOpen(true) }} /> : null}
      {createProjectOpen ? <CreateProjectDialog onClose={() => setCreateProjectOpen(false)} /> : null}
    </>
  )
}
