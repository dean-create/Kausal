import {
  ChevronDown,
  ChevronRight,
  FolderInput,
  Github,
  Pencil,
  Plus,
  Puzzle,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import type {
  SkillDetailView,
  SkillScope,
  SkillSourceKind,
  SkillSummary,
} from "../../../../packages/contract/src"
import { api, isDemoReadOnly, isRevisionConflictError, type SkillsCatalogResponse } from "../api"
import { useModalFocus } from "../focus"
import { tr, useLang } from "../prefs"
import { useStore } from "../store"

function SkillSubModal({
  label,
  maxWidth = "max-w-lg",
  onClose,
  children,
}: {
  label: string
  maxWidth?: "max-w-md" | "max-w-lg"
  onClose: () => void
  children: ReactNode
}) {
  const box = useRef<HTMLDivElement>(null)
  useModalFocus(box, onClose)
  useEffect(() => {
    box.current?.querySelector<HTMLElement>("input:not([disabled]),textarea:not([disabled]),select:not([disabled]),button:not([disabled])")?.focus()
  }, [])
  return (
    <div role="dialog" aria-modal="true" aria-label={label} className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button type="button" aria-label="关闭" tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div ref={box} className={`rise relative w-full ${maxWidth}`}>{children}</div>
    </div>
  )
}

type SourceFilter = "all" | "builtin" | "curated" | "custom" | "github" | "external"
type ScopeFilter = "all" | "global" | "workspace"

export function sourceBadgeLabel(source: SkillSourceKind, lang: "zh" | "en"): string {
  switch (source) {
    case "builtin":
      return tr(lang, "内置技能", "Built-in")
    case "curated":
      return tr(lang, "精选开源", "Curated")
    case "custom":
      return tr(lang, "自定义", "Custom")
    case "github":
      return "GitHub"
    case "claude":
      return "Claude"
    case "codex":
      return "Codex"
  }
}

export function filterSkills(
  skills: SkillSummary[],
  query: string,
  sourceFilter: SourceFilter,
  scopeFilter: ScopeFilter,
): SkillSummary[] {
  const q = query.trim().toLowerCase()
  return skills.filter((s) => {
    if (sourceFilter === "external") {
      if (s.source !== "claude" && s.source !== "codex") return false
    } else if (sourceFilter !== "all" && s.source !== sourceFilter) {
      return false
    }
    if (scopeFilter === "global" && s.scope !== "global") return false
    if (scopeFilter === "workspace" && s.scope !== "workspace" && s.workspaceOverride == null) return false
    if (!q) return true
    return (
      s.name.toLowerCase().includes(q)
      || (s.title?.toLowerCase().includes(q) ?? false)
      || s.description.toLowerCase().includes(q)
      || (s.originRepo?.toLowerCase().includes(q) ?? false)
    )
  })
}

function SwitchButton({
  checked,
  disabled,
  label,
  onToggle,
}: {
  checked: boolean
  disabled?: boolean
  label: string
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-45 ${
        checked
          ? "border-accent bg-accent"
          : "border-line bg-sunk hover:border-line-strong"
      }`}
    >
      <span
        className={`pointer-events-none inline-block size-3.5 rounded-full bg-white shadow-xs transition-transform ${
          checked ? "translate-x-[18px]" : "translate-x-[2px]"
        }`}
      />
    </button>
  )
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error("读取文件失败"))
    reader.onload = () => {
      const raw = typeof reader.result === "string" ? reader.result : ""
      const idx = raw.indexOf(",")
      resolve(idx >= 0 ? raw.slice(idx + 1) : raw)
    }
    reader.readAsDataURL(file)
  })
}

export function SkillsSettings() {
  const lang = useLang()
  const workspaceId = useStore((s) => s.workspaceId)
  const readOnly = useStore((s) => s.readOnlyDemo) || isDemoReadOnly()

  const [catalog, setCatalog] = useState<SkillsCatalogResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [conflict, setConflict] = useState(false)
  const [reloadSeq, setReloadSeq] = useState(0)
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const [query, setQuery] = useState("")
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all")
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all")

  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const addMenuRef = useRef<HTMLDivElement>(null)

  const [expandedName, setExpandedName] = useState<string | null>(null)
  const [details, setDetails] = useState<Record<string, SkillDetailView>>({})
  const [detailLoading, setDetailLoading] = useState<string | null>(null)

  const [editorMode, setEditorMode] = useState<null | { kind: "create" } | { kind: "edit"; skill: SkillDetailView }>(null)
  const [localModalOpen, setLocalModalOpen] = useState(false)
  const [githubModalOpen, setGithubModalOpen] = useState(false)

  // Create/Edit form state
  const [formName, setFormName] = useState("")
  const [formDesc, setFormDesc] = useState("")
  const [formScope, setFormScope] = useState<SkillScope>("global")
  const [formBody, setFormBody] = useState("")

  // Local import state
  const [localPath, setLocalPath] = useState("")
  const [localScope, setLocalScope] = useState<SkillScope>("global")
  const [localFiles, setLocalFiles] = useState<File[]>([])

  // GitHub import state
  const [githubUrl, setGithubUrl] = useState("")
  const [githubScope, setGithubScope] = useState<SkillScope>("global")

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError("")
    setConflict(false)
    void api.skills(workspaceId, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setCatalog(res)
          setLoading(false)
        }
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) {
          setError(e instanceof Error ? e.message : String(e))
          setLoading(false)
        }
      })
    return () => controller.abort()
  }, [workspaceId, reloadSeq])

  useEffect(() => {
    if (!addMenuOpen) return
    const onDown = (e: MouseEvent) => { if (addMenuRef.current && !addMenuRef.current.contains(e.target as Node)) setAddMenuOpen(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setAddMenuOpen(false) } }
    document.addEventListener("mousedown", onDown)
    document.addEventListener("keydown", onKey, true)
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey, true) }
  }, [addMenuOpen])

  const filtered = useMemo(
    () => filterSkills(catalog?.skills ?? [], query, sourceFilter, scopeFilter),
    [catalog?.skills, query, sourceFilter, scopeFilter],
  )

  const handleToggleSkill = async (skill: SkillSummary) => {
    if (readOnly || busyKey) return
    const useWorkspaceScope = scopeFilter === "workspace" && Boolean(workspaceId)
    const targetScope: SkillScope = useWorkspaceScope ? "workspace" : "global"
    const currentVal = useWorkspaceScope ? skill.effectiveEnabled : skill.globalEnabled
    setBusyKey(`toggle:${skill.name}`)
    setError("")
    setConflict(false)
    try {
      const next = await api.toggleSkill(skill.name, {
        enabled: !currentVal,
        scope: targetScope,
        ...(targetScope === "workspace" && workspaceId ? { workspaceId } : {}),
        ...(catalog?.revision !== undefined ? { expectedRevision: catalog.revision } : {}),
      })
      setCatalog(next)
    } catch (e: unknown) {
      if (isRevisionConflictError(e)) setConflict(true)
      else setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleToggleExternalSync = async () => {
    if (readOnly || busyKey || !catalog) return
    setBusyKey("sync-external")
    setError("")
    setConflict(false)
    try {
      const next = await api.setExternalSkillsSync(!catalog.syncExternalDirs, workspaceId, catalog.revision)
      setCatalog(next)
    } catch (e: unknown) {
      if (isRevisionConflictError(e)) setConflict(true)
      else setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleExpand = async (skill: SkillSummary) => {
    if (expandedName === skill.name) {
      setExpandedName(null)
      return
    }
    setExpandedName(skill.name)
    if (details[skill.name]) return
    setDetailLoading(skill.name)
    try {
      const detail = await api.skillDetail(skill.name, workspaceId)
      setDetails((prev) => ({ ...prev, [skill.name]: detail }))
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setDetailLoading(null)
    }
  }

  const openCreateModal = () => {
    setAddMenuOpen(false)
    setError("")
    setFormName("")
    setFormDesc("")
    setFormScope(scopeFilter === "workspace" && workspaceId ? "workspace" : "global")
    setFormBody("")
    setEditorMode({ kind: "create" })
  }

  const openEditModal = async (skill: SkillSummary) => {
    setError("")
    let detail = details[skill.name]
    if (!detail) {
      try {
        detail = await api.skillDetail(skill.name, workspaceId)
        setDetails((prev) => ({ ...prev, [skill.name]: detail! }))
      } catch (e: unknown) {
        setError(e instanceof Error ? e.message : String(e))
        return
      }
    }
    setFormName(detail.name)
    setFormDesc(detail.description)
    setFormScope(detail.scope)
    setFormBody(detail.body)
    setEditorMode({ kind: "edit", skill: detail })
  }

  const handleSaveSkill = async (e: React.FormEvent) => {
    e.preventDefault()
    if (readOnly || !editorMode) return
    const name = formName.trim()
    if (!name) return
    setBusyKey("save-skill")
    setError("")
    setConflict(false)
    try {
      const payload = {
        name,
        description: formDesc.trim(),
        body: formBody,
        scope: formScope,
        ...(formScope === "workspace" && workspaceId ? { workspaceId } : {}),
        ...(catalog?.revision !== undefined ? { expectedRevision: catalog.revision } : {}),
      }
      const next = editorMode.kind === "create"
        ? await api.createCustomSkill(payload)
        : await api.updateCustomSkill(editorMode.skill.name, payload)
      setCatalog(next)
      setDetails((prev) => {
        const copy = { ...prev }
        delete copy[name]
        if (editorMode.kind === "edit") delete copy[editorMode.skill.name]
        return copy
      })
      setEditorMode(null)
    } catch (err: unknown) {
      if (isRevisionConflictError(err)) setConflict(true)
      else setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleDeleteSkill = async (skill: SkillSummary) => {
    if (readOnly || busyKey) return
    setBusyKey(`delete:${skill.name}`)
    setError("")
    setConflict(false)
    try {
      const next = await api.deleteCustomSkill(skill.name, skill.scope === "workspace" ? workspaceId : undefined, catalog?.revision)
      setCatalog(next)
      if (expandedName === skill.name) setExpandedName(null)
    } catch (e: unknown) {
      if (isRevisionConflictError(e)) setConflict(true)
      else setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleImportLocal = async (e: React.FormEvent) => {
    e.preventDefault()
    if (readOnly || busyKey) return
    setBusyKey("import-local")
    setError("")
    try {
      const encodedFiles = localFiles.length
        ? await Promise.all(localFiles.map(async (f) => ({ path: f.name, contentBase64: await fileToBase64(f) })))
        : undefined
      const next = await api.importLocalSkill({
        scope: localScope,
        ...(localScope === "workspace" && workspaceId ? { workspaceId } : {}),
        ...(localPath.trim() ? { localPath: localPath.trim() } : {}),
        ...(encodedFiles ? { files: encodedFiles } : {}),
      })
      setCatalog(next)
      setLocalModalOpen(false)
      setLocalPath("")
      setLocalFiles([])
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleImportGithub = async (e: React.FormEvent) => {
    e.preventDefault()
    if (readOnly || busyKey || !githubUrl.trim()) return
    setBusyKey("import-github")
    setError("")
    try {
      const next = await api.importGithubSkill({
        url: githubUrl.trim(),
        scope: githubScope,
        ...(githubScope === "workspace" && workspaceId ? { workspaceId } : {}),
      })
      setCatalog(next)
      setGithubModalOpen(false)
      setGithubUrl("")
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-ink">Skill</h2>
        <div ref={addMenuRef} className="relative">
          <button
            type="button"
            disabled={readOnly}
            aria-haspopup="menu"
            aria-expanded={addMenuOpen}
            onClick={() => setAddMenuOpen((v) => !v)}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-line bg-card px-3 text-[13px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45"
          >
            <Plus size={15} aria-hidden />
            <span>{tr(lang, "添加技能", "Add skill")}</span>
            <ChevronDown size={14} aria-hidden className="text-mute" />
          </button>
          {addMenuOpen ? (
            <div
              role="menu"
              className="absolute right-0 z-20 mt-1.5 w-44 rounded-xl border border-line bg-card p-1 shadow-pop"
            >
              <button
                type="button"
                role="menuitem"
                onClick={openCreateModal}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink hover:bg-hover"
              >
                <Sparkles size={14} aria-hidden className="text-soft" />
                <span>{tr(lang, "新建自定义技能", "New custom skill")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => { setAddMenuOpen(false); setLocalModalOpen(true) }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink hover:bg-hover"
              >
                <FolderInput size={14} aria-hidden className="text-soft" />
                <span>{tr(lang, "从本地导入", "Import local")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => { setAddMenuOpen(false); setGithubModalOpen(true) }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink hover:bg-hover"
              >
                <Github size={14} aria-hidden className="text-soft" />
                <span>{tr(lang, "从 GitHub 导入", "Import from GitHub")}</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {/* Filter bar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[180px] flex-1">
          <Search size={14} aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-mute" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={tr(lang, "搜索技能", "Search skills")}
            placeholder={tr(lang, "搜索技能", "Search skills")}
            className="h-9 w-full rounded-xl border border-line bg-sunk/70 pl-8 pr-3 text-[13px] text-ink outline-none placeholder:text-mute focus:border-accent/60"
          />
        </div>
        <select
          aria-label={tr(lang, "按来源筛选", "Filter by source")}
          value={sourceFilter}
          onChange={(e) => setSourceFilter(e.target.value as SourceFilter)}
          className="h-9 rounded-xl border border-line bg-sunk/70 px-3 text-[13px] text-ink outline-none hover:bg-hover"
        >
          <option value="all">{tr(lang, "全部来源", "All sources")}</option>
          <option value="builtin">{tr(lang, "内置核心", "Built-in")}</option>
          <option value="curated">{tr(lang, "精选开源", "Curated")}</option>
          <option value="custom">{tr(lang, "自定义", "Custom")}</option>
          <option value="github">GitHub</option>
          <option value="external">Claude·Codex</option>
        </select>
        <select
          aria-label={tr(lang, "按范围筛选", "Filter by scope")}
          value={scopeFilter}
          onChange={(e) => setScopeFilter(e.target.value as ScopeFilter)}
          className="h-9 rounded-xl border border-line bg-sunk/70 px-3 text-[13px] text-ink outline-none hover:bg-hover"
        >
          <option value="all">{tr(lang, "全部范围", "All scopes")}</option>
          <option value="global">{tr(lang, "全局", "Global")}</option>
          <option value="workspace" disabled={!workspaceId}>{tr(lang, "当前项目", "Current project")}</option>
        </select>
      </div>

      {/* Compact opt-in switch row */}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-sunk/50 px-3.5 py-2.5">
        <span className="text-[13px] font-medium text-ink">
          {tr(lang, "同步本机 Claude 等外部技能目录", "Sync local external skill directories")}
        </span>
        <SwitchButton
          checked={Boolean(catalog?.syncExternalDirs)}
          disabled={readOnly || busyKey === "sync-external" || !catalog}
          label={tr(lang, "同步本机 Claude 等外部技能目录", "Sync local external skill directories")}
          onToggle={() => void handleToggleExternalSync()}
        />
      </div>

      {conflict ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-warn-soft px-3 py-2 text-[12.5px] text-warn">
          <span>{tr(lang, "内容已在其他窗口更新，请刷新后重试", "Updated in another window. Refresh and try again.")}</span>
          <button
            type="button"
            onClick={() => { setConflict(false); setError(""); setReloadSeq((n) => n + 1) }}
            className="shrink-0 rounded-lg border border-warn/40 bg-card px-2.5 py-0.5 text-xs font-medium text-ink hover:bg-hover"
          >
            {tr(lang, "刷新", "Refresh")}
          </button>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-[12.5px] text-danger">
          {error}
        </p>
      ) : null}

      {/* Skill list */}
      <div className="rounded-2xl border border-line bg-card">
        <div className="flex items-center justify-between border-b border-line px-4 py-2.5 text-[12px] text-mute">
          <span>{tr(lang, `共 ${filtered.length} 项技能`, `${filtered.length} skills`)}</span>
          {scopeFilter === "workspace" && workspaceId ? (
            <span>{tr(lang, "当前项目开关", "Project override")}</span>
          ) : null}
        </div>
        {loading ? (
          <p className="px-4 py-6 text-center text-[13px] text-mute">{tr(lang, "正在读取…", "Loading…")}</p>
        ) : !filtered.length ? (
          <p className="px-4 py-8 text-center text-[13px] text-mute">{tr(lang, "没有匹配的技能", "No matching skills")}</p>
        ) : (
          <div className="divide-y divide-line/80">
            {filtered.map((skill) => {
              const expanded = expandedName === skill.name
              const detail = details[skill.name]
              const checked = scopeFilter === "workspace" && workspaceId
                ? skill.effectiveEnabled
                : skill.globalEnabled
              return (
                <div key={skill.name} className="px-4 py-3">
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => void handleExpand(skill)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                    >
                      <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-sunk text-soft">
                        <Puzzle size={15} aria-hidden />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-[13.5px] font-medium text-ink">
                            {skill.title || skill.name}
                          </span>
                          <span className="rounded-md bg-sunk px-1.5 py-0.5 text-[11px] text-mute ring-1 ring-line/70">
                            {sourceBadgeLabel(skill.source, lang)}
                          </span>
                          {skill.workspaceOverride !== null && skill.workspaceOverride !== undefined ? (
                            <span className="rounded-md bg-accent/10 px-1.5 py-0.5 text-[11px] text-accent">
                              {tr(lang, "项目覆盖", "Project override")}
                            </span>
                          ) : null}
                        </span>
                        <span className="mt-0.5 block truncate text-[12px] text-mute">
                          {skill.description}
                        </span>
                      </span>
                      {expanded ? (
                        <ChevronDown size={15} aria-hidden className="shrink-0 text-mute" />
                      ) : (
                        <ChevronRight size={15} aria-hidden className="shrink-0 text-mute" />
                      )}
                    </button>
                    <SwitchButton
                      checked={checked}
                      disabled={readOnly || busyKey === `toggle:${skill.name}`}
                      label={tr(lang, `启用技能 ${skill.name}`, `Toggle skill ${skill.name}`)}
                      onToggle={() => void handleToggleSkill(skill)}
                    />
                  </div>

                  {expanded ? (
                    <div className="mt-3 space-y-2.5 rounded-xl border border-line bg-sunk/60 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-mute">
                        <div className="flex flex-wrap items-center gap-2">
                          <code className="rounded bg-card px-1.5 py-0.5 text-[11.5px] text-soft">{skill.name}</code>
                          {skill.originRepo ? (
                            <span>{skill.originRepo}</span>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-1.5">
                          {skill.editable ? (
                            <button
                              type="button"
                              disabled={readOnly}
                              onClick={() => void openEditModal(skill)}
                              className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2 py-1 text-[12px] text-ink hover:bg-hover disabled:opacity-45"
                            >
                              <Pencil size={12} aria-hidden />
                              <span>{tr(lang, "编辑", "Edit")}</span>
                            </button>
                          ) : null}
                          {skill.deletable ? (
                            <button
                              type="button"
                              disabled={readOnly || busyKey === `delete:${skill.name}`}
                              onClick={() => void handleDeleteSkill(skill)}
                              className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2 py-1 text-[12px] text-danger hover:bg-hover disabled:opacity-45"
                            >
                              <Trash2 size={12} aria-hidden />
                              <span>{tr(lang, "删除", "Delete")}</span>
                            </button>
                          ) : null}
                        </div>
                      </div>
                      {detailLoading === skill.name ? (
                        <p className="text-[12px] text-mute">{tr(lang, "正在读取 SKILL.md…", "Loading SKILL.md…")}</p>
                      ) : detail ? (
                        <pre className="thin-scroll max-h-60 overflow-auto whitespace-pre-wrap rounded-lg bg-card p-2.5 font-mono text-[12px] leading-relaxed text-soft">
                          {detail.body}
                        </pre>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Create / Edit custom skill modal */}
      {editorMode ? (
        <SkillSubModal
          label={editorMode.kind === "create" ? tr(lang, "新建自定义技能", "New custom skill") : tr(lang, "编辑自定义技能", "Edit custom skill")}
          onClose={() => { setError(""); setEditorMode(null) }}
        >
          <form onSubmit={(e) => void handleSaveSkill(e)} className="w-full space-y-3 rounded-2xl border border-line bg-card p-5 shadow-pop">
            <div className="flex items-center justify-between">
              <h3 className="text-[15px] font-semibold text-ink">
                {editorMode.kind === "create" ? tr(lang, "新建自定义技能", "New custom skill") : tr(lang, "编辑自定义技能", "Edit custom skill")}
              </h3>
              <button type="button" aria-label={tr(lang, "关闭", "Close")} onClick={() => { setError(""); setEditorMode(null) }} className="rounded-lg p-1 text-mute hover:bg-hover hover:text-ink">
                <X size={16} aria-hidden />
              </button>
            </div>
            {error ? <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-[12px] text-danger break-words">{error}</p> : null}
            <div className="space-y-2.5">
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-soft">{tr(lang, "名称", "Name")}</span>
                <input
                  required
                  disabled={editorMode.kind === "edit"}
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  placeholder="my-skill"
                  className="h-9 w-full rounded-xl border border-line bg-sunk px-3 text-[13px] text-ink outline-none disabled:opacity-60"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-soft">{tr(lang, "简介", "Description")}</span>
                <input
                  required
                  value={formDesc}
                  onChange={(e) => setFormDesc(e.target.value)}
                  className="h-9 w-full rounded-xl border border-line bg-sunk px-3 text-[13px] text-ink outline-none"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-soft">{tr(lang, "范围", "Scope")}</span>
                <select
                  value={formScope}
                  onChange={(e) => setFormScope(e.target.value as SkillScope)}
                  className="h-9 w-full rounded-xl border border-line bg-sunk px-3 text-[13px] text-ink outline-none"
                >
                  <option value="global">{tr(lang, "全局", "Global")}</option>
                  <option value="workspace" disabled={!workspaceId}>{tr(lang, "当前项目", "Current project")}</option>
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-soft">SKILL.md</span>
                <textarea
                  required
                  rows={8}
                  value={formBody}
                  onChange={(e) => setFormBody(e.target.value)}
                  className="w-full rounded-xl border border-line bg-sunk p-3 font-mono text-[12.5px] text-ink outline-none"
                />
              </label>
            </div>
            {conflict ? (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-warn-soft px-3 py-2 text-[12.5px] text-warn">
                <span>{tr(lang, "内容已在其他窗口更新，请刷新后重试", "Updated in another window. Refresh and try again.")}</span>
                <button
                  type="button"
                  onClick={() => { setConflict(false); setError(""); setEditorMode(null); setReloadSeq((n) => n + 1) }}
                  className="shrink-0 rounded-lg border border-warn/40 bg-card px-2.5 py-0.5 text-xs font-medium text-ink hover:bg-hover"
                >
                  {tr(lang, "刷新", "Refresh")}
                </button>
              </div>
            ) : null}
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setEditorMode(null)} className="h-9 rounded-xl border border-line px-3.5 text-[13px] text-soft hover:bg-hover">
                {tr(lang, "取消", "Cancel")}
              </button>
              <button type="submit" disabled={busyKey === "save-skill"} className="h-9 rounded-xl bg-accent px-4 text-[13px] font-medium text-accent-ink hover:opacity-90 disabled:opacity-45">
                {tr(lang, "保存", "Save")}
              </button>
            </div>
          </form>
        </SkillSubModal>
      ) : null}

      {/* Import local modal */}
      {localModalOpen ? (
        <SkillSubModal label={tr(lang, "从本地导入技能", "Import local skill")} maxWidth="max-w-md" onClose={() => { setError(""); setLocalModalOpen(false) }}>
          <form onSubmit={(e) => void handleImportLocal(e)} className="w-full space-y-3 rounded-2xl border border-line bg-card p-5 shadow-pop">
            <div className="flex items-center justify-between">
              <h3 className="text-[15px] font-semibold text-ink">{tr(lang, "从本地导入", "Import local")}</h3>
              <button type="button" aria-label={tr(lang, "关闭", "Close")} onClick={() => { setError(""); setLocalModalOpen(false) }} className="rounded-lg p-1 text-mute hover:bg-hover hover:text-ink">
                <X size={16} aria-hidden />
              </button>
            </div>
            {error ? <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-[12px] text-danger break-words">{error}</p> : null}
            <div className="space-y-2.5">
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-soft">{tr(lang, "选择文件 (.md / .zip)", "Select files (.md / .zip)")}</span>
                <div className="flex items-center gap-2">
                  <Upload size={14} aria-hidden className="text-mute" />
                  <input
                    type="file"
                    accept=".md,.zip"
                    multiple
                    onChange={(e) => setLocalFiles(Array.from(e.target.files ?? []))}
                    className="w-full text-[12.5px] text-soft"
                  />
                </div>
              </label>
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-soft">{tr(lang, "本地目录路径（可选）", "Local directory path (optional)")}</span>
                <input
                  value={localPath}
                  onChange={(e) => setLocalPath(e.target.value)}
                  placeholder="/path/to/skill"
                  className="h-9 w-full rounded-xl border border-line bg-sunk px-3 text-[13px] text-ink outline-none"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-soft">{tr(lang, "范围", "Scope")}</span>
                <select
                  value={localScope}
                  onChange={(e) => setLocalScope(e.target.value as SkillScope)}
                  className="h-9 w-full rounded-xl border border-line bg-sunk px-3 text-[13px] text-ink outline-none"
                >
                  <option value="global">{tr(lang, "全局", "Global")}</option>
                  <option value="workspace" disabled={!workspaceId}>{tr(lang, "当前项目", "Current project")}</option>
                </select>
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setLocalModalOpen(false)} className="h-9 rounded-xl border border-line px-3.5 text-[13px] text-soft hover:bg-hover">
                {tr(lang, "取消", "Cancel")}
              </button>
              <button
                type="submit"
                disabled={busyKey === "import-local" || (!localFiles.length && !localPath.trim())}
                className="h-9 rounded-xl bg-accent px-4 text-[13px] font-medium text-accent-ink hover:opacity-90 disabled:opacity-45"
              >
                {tr(lang, "导入", "Import")}
              </button>
            </div>
          </form>
        </SkillSubModal>
      ) : null}

      {/* Import GitHub modal */}
      {githubModalOpen ? (
        <SkillSubModal label={tr(lang, "从 GitHub 导入技能", "Import skill from GitHub")} maxWidth="max-w-md" onClose={() => { setError(""); setGithubModalOpen(false) }}>
          <form onSubmit={(e) => void handleImportGithub(e)} className="w-full space-y-3 rounded-2xl border border-line bg-card p-5 shadow-pop">
            <div className="flex items-center justify-between">
              <h3 className="text-[15px] font-semibold text-ink">{tr(lang, "从 GitHub 导入", "Import from GitHub")}</h3>
              <button type="button" aria-label={tr(lang, "关闭", "Close")} onClick={() => { setError(""); setGithubModalOpen(false) }} className="rounded-lg p-1 text-mute hover:bg-hover hover:text-ink">
                <X size={16} aria-hidden />
              </button>
            </div>
            {error ? <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-[12px] text-danger break-words">{error}</p> : null}
            <div className="space-y-2.5">
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-soft">GitHub URL</span>
                <input
                  required
                  type="url"
                  value={githubUrl}
                  onChange={(e) => setGithubUrl(e.target.value)}
                  placeholder="https://github.com/owner/repo/tree/main/skills/..."
                  className="h-9 w-full rounded-xl border border-line bg-sunk px-3 text-[13px] text-ink outline-none"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-soft">{tr(lang, "范围", "Scope")}</span>
                <select
                  value={githubScope}
                  onChange={(e) => setGithubScope(e.target.value as SkillScope)}
                  className="h-9 w-full rounded-xl border border-line bg-sunk px-3 text-[13px] text-ink outline-none"
                >
                  <option value="global">{tr(lang, "全局", "Global")}</option>
                  <option value="workspace" disabled={!workspaceId}>{tr(lang, "当前项目", "Current project")}</option>
                </select>
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setGithubModalOpen(false)} className="h-9 rounded-xl border border-line px-3.5 text-[13px] text-soft hover:bg-hover">
                {tr(lang, "取消", "Cancel")}
              </button>
              <button
                type="submit"
                disabled={busyKey === "import-github" || !githubUrl.trim()}
                className="h-9 rounded-xl bg-accent px-4 text-[13px] font-medium text-accent-ink hover:opacity-90 disabled:opacity-45"
              >
                {tr(lang, "导入", "Import")}
              </button>
            </div>
          </form>
        </SkillSubModal>
      ) : null}
    </div>
  )
}
