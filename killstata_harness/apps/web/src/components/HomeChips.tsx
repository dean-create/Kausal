import { Check, ChevronDown, CircleX, Folder, FolderPlus, Layers, ListChecks, Pin } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { tr, useLang } from "../prefs"
import { clearSelectedWorkspace, openWorkspace, setPendingThreadProfile, setPlanMode, useStore } from "../store"
import { CreateProjectDialog } from "./LocalImport"

/** 首页输入框上方的“在哪个项目研究”：未选项目时显示“选择项目”与引导气泡，已选项目时可悬停关闭（取消选择）、切换或直接新建项目。 */
export function WorkspaceChip() {
  const lang = useLang()
  const workspaces = useStore((s) => s.workspaces)
  const workspaceId = useStore((s) => s.workspaceId)
  const pinnedWorkspaces = useStore((s) => s.pinnedWorkspaces)
  const promptSeq = useStore((s) => s.projectPromptSeq)
  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [clearHovered, setClearHovered] = useState(false)
  const [promptTip, setPromptTip] = useState(false)
  const lastSeq = useRef(promptSeq)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const ws = workspaces.find((w) => w.id === workspaceId)
  const pinnedWsSet = useMemo(() => new Set(pinnedWorkspaces ?? []), [pinnedWorkspaces])
  const orderedWorkspaces = useMemo(() => {
    if (!pinnedWsSet.size) return workspaces
    return [...workspaces].sort((a, b) => (pinnedWsSet.has(b.id) ? 1 : 0) - (pinnedWsSet.has(a.id) ? 1 : 0))
  }, [workspaces, pinnedWsSet])
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); trigger.current?.focus() } }
    window.addEventListener("mousedown", down)
    window.addEventListener("keydown", key, true)
    return () => { window.removeEventListener("mousedown", down); window.removeEventListener("keydown", key, true) }
  }, [open])
  useEffect(() => {
    if (promptSeq === lastSeq.current) return
    lastSeq.current = promptSeq
    if (ws) return
    setPromptTip(true)
    if (workspaces.length > 0) setOpen(true)
    else setCreating(true)
    const timer = setTimeout(() => setPromptTip(false), 3200)
    return () => clearTimeout(timer)
  }, [promptSeq, ws, workspaces.length])
  useEffect(() => {
    if (ws) setPromptTip(false)
    else setClearHovered(false)
  }, [ws])
  const showSelectTip = !ws && !open && !creating && (hovered || promptTip)
  const showClearTip = !!ws && !open && !creating && clearHovered
  const onTriggerClick = () => {
    setPromptTip(false)
    if (!ws && workspaces.length === 0) {
      setCreating(true)
      return
    }
    setOpen((v) => !v)
  }
  return (
    <>
      <div ref={root} className="relative inline-block">
        {showSelectTip || showClearTip ? (
          <div
            role="tooltip"
            className="rise pointer-events-none absolute bottom-full left-0 z-30 mb-2 whitespace-nowrap rounded-xl bg-tip px-3 py-1.5 text-xs font-medium text-tip-ink shadow-pop"
          >
            {showClearTip
              ? tr(lang, "取消选择项目", "Clear selected project")
              : tr(lang, "选择一个项目开始研究", "Select a project to start")}
          </div>
        ) : null}
        {ws ? (
          <div className="group inline-flex h-8 items-center rounded-full border border-line bg-card pl-1 pr-1.5 text-[13px] text-soft transition-colors hover:bg-hover hover:text-ink">
            <button
              type="button"
              aria-label={tr(lang, `取消选择项目：${ws.name}`, `Unselect project: ${ws.name}`)}
              title={tr(lang, "取消选择项目", "Clear selected project")}
              onMouseEnter={() => setClearHovered(true)}
              onMouseLeave={() => setClearHovered(false)}
              onFocus={() => setClearHovered(true)}
              onBlur={() => setClearHovered(false)}
              onClick={() => { setOpen(false); setClearHovered(false); clearSelectedWorkspace() }}
              className="grid size-6 shrink-0 place-items-center rounded-full text-soft transition-colors hover:bg-hover hover:text-ink max-lg:min-h-9 max-lg:min-w-9"
            >
              <Folder size={14} aria-hidden className="group-hover:hidden group-focus-within:hidden" />
              <CircleX size={14} aria-hidden className="hidden text-mute hover:text-ink group-hover:block group-focus-within:block" />
            </button>
            <button
              type="button"
              ref={trigger}
              aria-haspopup="listbox"
              aria-expanded={open}
              aria-label={tr(lang, `研究所在的项目：${ws.name}`, `Project: ${ws.name}`)}
              onClick={onTriggerClick}
              className="flex h-8 items-center gap-1 rounded-full px-1.5 text-[13px]"
            >
              <span className="max-w-56 truncate">{ws.name}</span>
              <ChevronDown size={13} aria-hidden className="text-mute" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            ref={trigger}
            aria-haspopup={workspaces.length > 0 ? "listbox" : "dialog"}
            aria-expanded={open}
            aria-label={tr(lang, "选择项目", "Select project")}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onClick={onTriggerClick}
            className="flex h-8 items-center gap-1.5 rounded-full border border-line bg-card px-3 text-[13px] font-medium text-ink transition-colors hover:bg-hover"
          >
            <Folder size={14} aria-hidden className="text-mute" />
            <span className="max-w-56 truncate">{tr(lang, "选择项目", "Select project")}</span>
            {workspaces.length > 0 ? <ChevronDown size={13} aria-hidden className="text-mute" /> : null}
          </button>
        )}
        {open ? (
          <div className="rise absolute top-full left-0 z-20 mt-1 min-w-52 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-card p-1 shadow-lg">
            {orderedWorkspaces.length ? (
              <div role="listbox" aria-label="选择项目" className="thin-scroll max-h-60 overflow-y-auto">
                {orderedWorkspaces.map((w) => (
                  <button type="button" key={w.id} role="option" aria-selected={w.id === workspaceId} onClick={() => { setOpen(false); trigger.current?.focus(); if (w.id !== workspaceId) void openWorkspace(w.id, { freshThread: true }) }}
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] text-soft hover:bg-hover hover:text-ink">
                    {pinnedWsSet.has(w.id) ? <Pin size={12} aria-hidden className="shrink-0 text-mute" /> : null}
                    <span className="min-w-0 flex-1 truncate">{w.name}</span>
                    {w.id === workspaceId ? <Check size={14} className="shrink-0 text-accent" /> : null}
                  </button>
                ))}
              </div>
            ) : null}
            <div className={orderedWorkspaces.length ? "mt-1 border-t border-line pt-1" : ""}>
              <button type="button" onClick={() => { setOpen(false); trigger.current?.focus(); setCreating(true) }}
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] text-soft hover:bg-hover hover:text-ink">
                <FolderPlus size={14} aria-hidden /><span>{tr(lang, "新建项目…", "New project…")}</span>
              </button>
            </div>
          </div>
        ) : null}
      </div>
      {creating ? <CreateProjectDialog onClose={() => setCreating(false)} /> : null}
    </>
  )
}

type ResearchModeId = "standard" | "plan"

const RESEARCH_MODES: { id: ResearchModeId; label: string; labelEn: string; desc: string; descEn: string; Icon: typeof Layers }[] = [
  { id: "standard", label: "标准模式", labelEn: "Standard", desc: "全谱系计量分析、主规格确认与无网干净重放", descEn: "Full-spectrum econometric analysis & clean-room replay", Icon: Layers },
  { id: "plan", label: "方案模式", labelEn: "Plan mode", desc: "先出识别方案，确认后再执行", descEn: "Draft identification plan before running", Icon: ListChecks },
]

/** 首页输入框上方的研究模式选择器：点击展示带中文场景说明的下拉菜单。 */
export function ResearchModeChip() {
  const lang = useLang()
  const planMode = useStore((s) => s.planMode)
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); trigger.current?.focus() } }
    window.addEventListener("mousedown", down)
    window.addEventListener("keydown", key, true)
    return () => { window.removeEventListener("mousedown", down); window.removeEventListener("keydown", key, true) }
  }, [open])

  const activeId: ResearchModeId = planMode ? "plan" : "standard"
  const active = RESEARCH_MODES.find((m) => m.id === activeId)!
  const activeLabel = tr(lang, active.label, active.labelEn)

  const choose = (id: ResearchModeId) => {
    setPendingThreadProfile("free")
    setPlanMode(id === "plan")
    setOpen(false)
    trigger.current?.focus()
  }

  return (
    <div ref={root} className="inline-block sm:relative">
      <button type="button" ref={trigger} aria-haspopup="menu" aria-expanded={open} aria-label={tr(lang, `研究模式：${active.label}`, `Research mode: ${active.labelEn}`)}
        onClick={() => setOpen(!open)}
        className={`flex h-8 items-center gap-1.5 rounded-full border px-3 text-[13px] transition-colors ${activeId === "plan" ? "border-accent/35 bg-accent-soft font-medium text-accent hover:bg-accent-soft/80" : "border-line bg-sunk/70 text-soft hover:bg-hover hover:text-ink"}`}>
        <active.Icon size={14} aria-hidden />
        <span>{activeLabel}</span>
        <ChevronDown size={13} aria-hidden className={activeId === "standard" ? "text-mute" : "opacity-80"} />
      </button>
      {open ? (
        <div role="menu" aria-label={tr(lang, "选择研究模式", "Choose research mode")} className="rise absolute top-full left-0 z-20 mt-1 w-68 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-card p-1 shadow-lg">
          {RESEARCH_MODES.map((m) => {
            const selected = m.id === activeId
            return (
              <button type="button" key={m.id} role="menuitemradio" aria-checked={selected} onClick={() => choose(m.id)}
                className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-hover">
                <m.Icon size={14} aria-hidden className={`mt-0.5 shrink-0 ${m.id === "plan" ? "text-accent" : "text-soft"}`} />
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-medium text-ink">{tr(lang, m.label, m.labelEn)}</p>
                  <p className="mt-0.5 text-[11.5px] leading-snug text-mute">{tr(lang, m.desc, m.descEn)}</p>
                </div>
                {selected ? <Check size={14} className="mt-0.5 shrink-0 text-accent" /> : null}
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
