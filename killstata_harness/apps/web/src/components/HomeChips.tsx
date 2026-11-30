import { Check, ChevronDown, Folder, FolderPlus, Layers, ListChecks, ShieldCheck } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { tr, useLang } from "../prefs"
import { createWorkspace, openWorkspace, setPendingThreadProfile, setPlanMode, useStore } from "../store"
import { Dialog } from "./Dialog"

/** 首页输入框上方的“在哪个项目研究”：显示当前项目，点开可切换或直接新建项目。 */
export function WorkspaceChip() {
  const lang = useLang()
  const workspaces = useStore((s) => s.workspaces)
  const workspaceId = useStore((s) => s.workspaceId)
  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const ws = workspaces.find((w) => w.id === workspaceId)
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); trigger.current?.focus() } }
    window.addEventListener("mousedown", down)
    window.addEventListener("keydown", key, true)
    return () => { window.removeEventListener("mousedown", down); window.removeEventListener("keydown", key, true) }
  }, [open])
  if (!ws) return null
  return (
    <>
      <div ref={root} className="inline-block sm:relative">
        <button type="button" ref={trigger} aria-haspopup="listbox" aria-expanded={open} aria-label={`研究所在的项目：${ws.name}`} onClick={() => setOpen(!open)}
          className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] text-soft hover:bg-hover hover:text-ink">
          <Folder size={15} aria-hidden />
          <span className="max-w-56 truncate">{ws.name}</span>
          <ChevronDown size={13} aria-hidden className="text-mute" />
        </button>
        {open ? (
          <div className="rise absolute top-full left-0 z-20 mt-1 min-w-52 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-card p-1 shadow-lg">
            <div role="listbox" aria-label="选择项目" className="thin-scroll max-h-60 overflow-y-auto">
              {workspaces.map((w) => (
                <button type="button" key={w.id} role="option" aria-selected={w.id === workspaceId} onClick={() => { setOpen(false); trigger.current?.focus(); if (w.id !== workspaceId) void openWorkspace(w.id) }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] text-soft hover:bg-hover hover:text-ink">
                  <span className="min-w-0 flex-1 truncate">{w.name}</span>
                  {w.id === workspaceId ? <Check size={14} className="shrink-0 text-accent" /> : null}
                </button>
              ))}
            </div>
            <div className="mt-1 border-t border-line pt-1">
              <button type="button" onClick={() => { setOpen(false); trigger.current?.focus(); setCreating(true) }}
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] text-soft hover:bg-hover hover:text-ink">
                <FolderPlus size={14} aria-hidden /><span>{tr(lang, "新建项目…", "New project…")}</span>
              </button>
            </div>
          </div>
        ) : null}
      </div>
      {creating ? <Dialog title={tr(lang, "新建项目", "New project")} label={tr(lang, "名称", "Name")} confirm={tr(lang, "创建", "Create")} onSubmit={(v) => createWorkspace(v)} onClose={() => setCreating(false)} /> : null}
    </>
  )
}

type ResearchModeId = "standard" | "plan" | "managed"

const RESEARCH_MODES: { id: ResearchModeId; label: string; labelEn: string; desc: string; descEn: string; Icon: typeof Layers }[] = [
  { id: "standard", label: "标准模式", labelEn: "Standard", desc: "自由探索全谱系计量与脚本分析", descEn: "Full-spectrum econometric & script analysis", Icon: Layers },
  { id: "plan", label: "方案模式", labelEn: "Plan mode", desc: "先出识别方案，确认后再执行", descEn: "Draft identification plan before running", Icon: ListChecks },
  { id: "managed", label: "严格受管", labelEn: "Managed", desc: "零命令行 · 固定预览 · 审稿级复现", descEn: "No shell · Fixed preview · Audit-grade", Icon: ShieldCheck },
]

/** 首页输入框上方的研究模式选择器：点击展示带中文场景说明的下拉菜单。 */
export function ResearchModeChip() {
  const lang = useLang()
  const planMode = useStore((s) => s.planMode)
  const pendingThreadProfile = useStore((s) => s.pendingThreadProfile)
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

  const activeId: ResearchModeId = pendingThreadProfile === "managed" ? "managed" : planMode ? "plan" : "standard"
  const active = RESEARCH_MODES.find((m) => m.id === activeId)!
  const activeLabel = tr(lang, active.label, active.labelEn)

  const choose = (id: ResearchModeId) => {
    if (id === "managed") {
      setPlanMode(false)
      setPendingThreadProfile("managed")
    } else if (id === "plan") {
      setPendingThreadProfile("free")
      setPlanMode(true)
    } else {
      setPendingThreadProfile("free")
      setPlanMode(false)
    }
    setOpen(false)
    trigger.current?.focus()
  }

  return (
    <div ref={root} className="inline-block sm:relative">
      <button type="button" ref={trigger} aria-haspopup="menu" aria-expanded={open} aria-label={tr(lang, `研究模式：${active.label}`, `Research mode: ${active.labelEn}`)}
        onClick={() => setOpen(!open)}
        className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] transition-colors ${activeId === "managed" ? "bg-ok-soft font-medium text-ok hover:bg-ok-soft/80" : activeId === "plan" ? "bg-accent-soft font-medium text-accent hover:bg-accent-soft/80" : "text-soft hover:bg-hover hover:text-ink"}`}>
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
                <m.Icon size={14} aria-hidden className={`mt-0.5 shrink-0 ${m.id === "managed" ? "text-ok" : m.id === "plan" ? "text-accent" : "text-soft"}`} />
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-medium text-ink">{tr(lang, m.label, m.labelEn)}</p>
                  <p className="mt-0.5 text-[11.5px] leading-snug text-mute">{tr(lang, m.desc, m.descEn)}</p>
                </div>
                {selected ? <Check size={14} className={`mt-0.5 shrink-0 ${m.id === "managed" ? "text-ok" : "text-accent"}`} /> : null}
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
