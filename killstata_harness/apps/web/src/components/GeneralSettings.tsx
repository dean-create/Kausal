import { ArrowLeft, Check, ChevronDown, ChevronRight, Globe, Keyboard, Minus, Monitor, Moon, Plus, RefreshCw, RotateCcw, Sun } from "lucide-react"
import { useEffect, useState } from "react"
import type { DefaultApprovalPolicy } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { isImeComposing } from "../focus"
import {
  checkDesktopUpdateDetailed,
  installDesktopUpdate,
  isTauriDesktop,
  openExternalUrl,
  type DesktopUpdateInfo,
} from "../lib/desktop-bridge"
import { requestDesktopNotifyPermission } from "../lib/turn-notify"
import {
  DEFAULT_SHORTCUTS, FONT_MAX, FONT_MIN, RESERVED_SHORTCUTS, SHORTCUT_ACTIONS,
  eventToShortcut, formatShortcutParts, isMacPlatform, setPrefs, tr, usePrefs,
  type BusySend, type Language, type ShortcutAction, type Steps, type Theme,
} from "../prefs"
import { useStore } from "../store"

const THEMES: { id: Theme; zh: string; en: string; Icon: typeof Sun }[] = [
  { id: "light", zh: "浅色", en: "Light", Icon: Sun },
  { id: "dark", zh: "深色", en: "Dark", Icon: Moon },
  { id: "system", zh: "跟随系统", en: "System", Icon: Monitor },
]

const LANGUAGES: { id: Language; label: string }[] = [
  { id: "zh", label: "简体中文" },
  { id: "en", label: "English" },
]

const STEPS: { id: Steps; zh: string; en: string; descZh: string; descEn: string }[] = [
  { id: "compact", zh: "紧凑", en: "Compact", descZh: "完成后折叠，不显示思考预览", descEn: "Collapse when done; hide thinking preview" },
  { id: "standard", zh: "标准", en: "Standard", descZh: "完成后折叠，显示一行思考预览", descEn: "Collapse when done; show one-line thinking preview" },
  { id: "detailed", zh: "详细", en: "Detailed", descZh: "完成后保持展开", descEn: "Keep expanded when done" },
]

const BUSY_SEND_OPTIONS: { id: BusySend; zh: string; en: string; descZh: string; descEn: string }[] = [
  { id: "queue", zh: "排队发送", en: "Queue", descZh: "运行中按 Enter 加入队列，本轮结束后发出；⌘/Ctrl+Enter 立即补充", descEn: "Enter queues for next turn; ⌘/Ctrl+Enter steers now" },
  { id: "steer", zh: "运行中补充", en: "Steer now", descZh: "运行中按 Enter 立即补充；⌘/Ctrl+Enter 加入队列", descEn: "Enter steers now; ⌘/Ctrl+Enter queues for next turn" },
]

const APPROVAL_POLICY_OPTIONS: { id: DefaultApprovalPolicy; zh: string; en: string; descZh: string; descEn: string }[] = [
  { id: "ask", zh: "请求批准", en: "Ask", descZh: "工作区命令与文件写入均先询问", descEn: "Ask before workspace commands and file writes" },
  { id: "auto", zh: "自动审批", en: "Auto", descZh: "工作区常规离线计算自动放行，联网、装包与外部工具写入操作仍询问", descEn: "Auto-approve offline workspace runs; still ask for network, packages, and write MCP tools" },
  { id: "workspace_auto", zh: "工作区全自动", en: "Workspace auto", descZh: "工作区离线计算与内置 Stata/R 执行免弹窗，仍守原始数据只读与防删保护", descEn: "Skip prompts for offline runs and built-in Stata/R; raw data stays read-only and delete-protected" },
]

const isApprovalPolicy = (v: unknown): v is DefaultApprovalPolicy => v === "ask" || v === "auto" || v === "workspace_auto"

const SHORTCUT_META: Record<ShortcutAction, { zh: string; en: string }> = {
  toggleSidebar: { zh: "收起 / 展开研究栏", en: "Toggle sidebar" },
  searchThreads: { zh: "搜索研究记录", en: "Search studies" },
  toggleCanvas: { zh: "打开 / 收起研究画布", en: "Toggle research canvas" },
  newResearch: { zh: "新建空白研究", en: "New research" },
  openSettings: { zh: "打开 / 关闭设置", en: "Toggle settings" },
}

function Row({ title, desc, error, htmlFor, children, stack }: { title: string; desc?: string; error?: string; htmlFor?: string; children: React.ReactNode; stack?: boolean }) {
  return (
    <div className={`border-b border-line/80 py-3.5 first:pt-1 ${stack ? "" : "flex items-center gap-4 max-sm:flex-wrap"}`}>
      <div className={stack ? "mb-2.5" : "min-w-0 flex-1"}>
        {htmlFor ? (
          <label htmlFor={htmlFor} className="block text-[13.5px] leading-5 font-medium text-ink">{title}</label>
        ) : (
          <p className="text-[13.5px] leading-5 font-medium text-ink">{title}</p>
        )}
        {desc ? <p id={htmlFor ? `${htmlFor}-desc` : undefined} className="mt-0.5 text-xs leading-[18px] text-mute">{desc}</p> : null}
        {error ? <p role="alert" className="mt-1 text-xs leading-[18px] text-danger">{error}</p> : null}
      </div>
      {children}
    </div>
  )
}

function renderToggleSwitch({ checked, label, onClick }: { checked: boolean; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={onClick}
      className={`inline-flex h-7 w-12 shrink-0 items-center rounded-full border p-0.5 transition-colors ${checked ? "border-accent bg-accent" : "border-line bg-sunk"}`}
    >
      <span className={`size-5 rounded-full bg-card shadow-card transition-transform ${checked ? "translate-x-5" : "translate-x-0"}`} />
    </button>
  )
}

function SelectPill<T extends string>({
  id, value, options, onChange, describedBy, prefix, disabled,
}: {
  id: string
  value: T
  options: { value: T; label: string }[]
  onChange: (v: T) => void
  describedBy?: string
  prefix?: React.ReactNode
  disabled?: boolean
}) {
  return (
    <span className="relative inline-flex shrink-0 items-center">
      {prefix ? <span aria-hidden className="pointer-events-none absolute left-3 text-mute">{prefix}</span> : null}
      <select
        id={id}
        disabled={disabled}
        aria-describedby={describedBy}
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
        className={`h-9 min-w-[7.25rem] cursor-pointer appearance-none rounded-xl border border-line bg-sunk/80 ${prefix ? "pl-8" : "pl-3.5"} pr-8 text-[13px] font-medium text-ink transition-colors hover:border-line-strong hover:bg-hover outline-none focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-45`}
      >
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      <ChevronDown size={14} aria-hidden className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-mute" />
    </span>
  )
}

function ThemeBadge({ id, Icon }: { id: Theme; Icon: typeof Sun }) {
  if (id === "light") {
    return (
      <span aria-hidden className="grid size-8 place-items-center rounded-xl border border-black/10 bg-[#f6f7fa] text-[#1f2430] shadow-xs">
        <Icon size={16} />
      </span>
    )
  }
  if (id === "dark") {
    return (
      <span aria-hidden className="grid size-8 place-items-center rounded-xl border border-white/12 bg-[#161922] text-[#e6e9f2] shadow-xs">
        <Icon size={16} />
      </span>
    )
  }
  return (
    <span aria-hidden className="relative grid size-8 place-items-center overflow-hidden rounded-xl border border-line shadow-xs">
      <span className="absolute inset-y-0 left-0 w-1/2 bg-[#f6f7fa]" />
      <span className="absolute inset-y-0 right-0 w-1/2 bg-[#161922]" />
      <span className="relative grid size-5 place-items-center rounded-md bg-card/90 text-ink"><Icon size={13} /></span>
    </span>
  )
}

function KeyCap({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="inline-flex min-w-6 items-center justify-center rounded-md border border-line-strong/80 bg-card px-1.5 py-0.5 font-mono text-[11.5px] leading-4 font-medium text-ink shadow-2xs">
      {children}
    </kbd>
  )
}

function ShortcutsEditor({ lang, onBack }: { lang: Language; onBack: () => void }) {
  const shortcuts = usePrefs((p) => p.shortcuts)
  const [recording, setRecording] = useState<ShortcutAction | null>(null)
  const [error, setError] = useState("")
  const mac = isMacPlatform()
  const isModified = SHORTCUT_ACTIONS.some((a) => shortcuts[a] !== DEFAULT_SHORTCUTS[a])

  useEffect(() => {
    if (!recording) return
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault(); e.stopPropagation()
      if (e.key === "Escape") { setRecording(null); setError(""); return }
      if (["Meta", "Control", "Alt", "Shift"].includes(e.key)) return
      const next = eventToShortcut(e)
      if (!next) { setError(tr(lang, "请使用 ⌘ / Ctrl / Alt 与字母、数字或常用符号组合", "Use ⌘ / Ctrl / Alt combined with a letter, digit, or symbol")); return }
      if (RESERVED_SHORTCUTS.has(next)) { setError(tr(lang, "该组合键为系统或文本编辑保留快捷键，请换一个组合键", "Reserved for system or text editing. Try another chord")); return }
      const conflict = SHORTCUT_ACTIONS.find((a) => a !== recording && shortcuts[a] === next)
      if (conflict) {
        const name = tr(lang, SHORTCUT_META[conflict].zh, SHORTCUT_META[conflict].en)
        setError(tr(lang, `与「${name}」冲突，请换一个组合键`, `Conflicts with "${name}". Try another chord`))
        return
      }
      setPrefs({ shortcuts: { ...shortcuts, [recording]: next } })
      setRecording(null); setError("")
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [recording, shortcuts, lang])

  const builtinRows: { zh: string; en: string; keys: string[] }[] = [
    { zh: "发送消息", en: "Send message", keys: ["Enter"] },
    { zh: "换行", en: "New line", keys: [mac ? "⇧" : "Shift", "Enter"] },
    { zh: "运行中切换发送方式", en: "Alternate busy send", keys: [mac ? "⌘" : "Ctrl", "Enter"] },
    { zh: "确认卡片快速选择", en: "Quick-select option", keys: ["1–9", "Enter"] },
    { zh: "关闭弹窗 / 取消录制", en: "Close / cancel", keys: ["Esc"] },
  ]

  return (
    <div className="min-w-0 flex-1 px-6 pb-5 max-sm:px-4">
      <div className="mb-3 flex items-center justify-between gap-2 border-b border-line/80 pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => { setRecording(null); setError(""); onBack() }}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-line bg-card px-2.5 text-xs font-medium text-soft hover:bg-hover hover:text-ink"
          >
            <ArrowLeft size={13} aria-hidden />{tr(lang, "返回", "Back")}
          </button>
          <h2 className="truncate text-sm font-semibold text-ink">{tr(lang, "快捷键", "Keyboard Shortcuts")}</h2>
        </div>
        <button
          type="button"
          disabled={!isModified}
          onClick={() => { setRecording(null); setError(""); setPrefs({ shortcuts: { ...DEFAULT_SHORTCUTS } }) }}
          className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-line px-2.5 text-xs font-medium text-soft hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RotateCcw size={12} aria-hidden />{tr(lang, "恢复默认", "Reset defaults")}
        </button>
      </div>

      {error ? <p role="alert" className="mb-3 rounded-xl border border-warn/40 bg-warn-soft/70 px-3 py-2 text-xs text-warn">{error}</p> : null}

      <section aria-label={tr(lang, "全局快捷键", "Global shortcuts")}>
        <p className="mb-1.5 text-[11.5px] font-medium tracking-wide text-mute">
          {tr(lang, "全局快捷键（点击录制）", "Global shortcuts (click to rebind)")}
        </p>
        <div className="divide-y divide-line/70 overflow-hidden rounded-xl border border-line bg-sunk/40">
          {SHORTCUT_ACTIONS.map((action) => {
            const meta = SHORTCUT_META[action]
            const active = recording === action
            const parts = formatShortcutParts(shortcuts[action], mac)
            return (
              <div key={action} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <p className="min-w-0 truncate text-[13px] font-medium text-ink">{tr(lang, meta.zh, meta.en)}</p>
                <button
                  type="button"
                  data-shortcut-recorder={active ? "1" : undefined}
                  aria-label={tr(lang, `录制快捷键：${meta.zh}`, `Record shortcut: ${meta.en}`)}
                  aria-pressed={active}
                  onClick={() => { setError(""); setRecording(active ? null : action) }}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1 text-xs transition-colors ${active ? "border-accent bg-accent-soft text-accent" : "border-transparent hover:border-line hover:bg-hover"}`}
                >
                  {active ? <span className="font-medium">{tr(lang, "按下组合键…", "Press keys…")}</span> : parts.map((p, i) => <KeyCap key={i}>{p}</KeyCap>)}
                </button>
              </div>
            )
          })}
        </div>
      </section>

      <section aria-label={tr(lang, "内置输入快捷键", "Built-in composer shortcuts")} className="mt-4">
        <p className="mb-1.5 text-[11.5px] font-medium tracking-wide text-mute">
          {tr(lang, "对话快捷键", "Conversation shortcuts")}
        </p>
        <div className="divide-y divide-line/70 overflow-hidden rounded-xl border border-line bg-sunk/25">
          {builtinRows.map((row) => (
            <div key={row.zh} className="flex items-center justify-between gap-3 px-3.5 py-2">
              <span className="text-[12.5px] text-soft">{tr(lang, row.zh, row.en)}</span>
              <span className="inline-flex shrink-0 items-center gap-1">{row.keys.map((k, i) => <KeyCap key={i}>{k}</KeyCap>)}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}

type UpdateCheckState = {
  kind: "idle" | "checking" | "up_to_date" | "update" | "error"
  update?: DesktopUpdateInfo
  message?: string
  installing?: boolean
}

export function GeneralSettings() {
  const theme = usePrefs((p) => p.theme)
  const lang = usePrefs((p) => p.language)
  const fontSize = usePrefs((p) => p.fontSize)
  const steps = usePrefs((p) => p.steps)
  const busySend = usePrefs((p) => p.busySend)
  const desktopNotify = usePrefs((p) => p.desktopNotify)
  const closeToTray = usePrefs((p) => p.closeToTray)
  const quickEntryEnabled = usePrefs((p) => p.quickEntryEnabled)
  const shortcuts = usePrefs((p) => p.shortcuts)
  const version = useStore((s) => s.health?.version)
  const readOnly = useStore((s) => s.readOnlyDemo) || isDemoReadOnly()
  const desktop = isTauriDesktop()
  const mac = isMacPlatform()

  const [editingShortcuts, setEditingShortcuts] = useState(false)
  const [approvalPolicy, setApprovalPolicy] = useState<DefaultApprovalPolicy>("auto")
  const [approvalSaving, setApprovalSaving] = useState(false)
  const [approvalError, setApprovalError] = useState("")
  const [notifyNotice, setNotifyNotice] = useState("")
  const [fontDraft, setFontDraft] = useState(String(fontSize))
  const [updateState, setUpdateState] = useState<UpdateCheckState>({ kind: "idle" })

  useEffect(() => { setFontDraft(String(fontSize)) }, [fontSize])
  const commitFontDraft = (raw: string) => {
    const trimmed = raw.trim(), parsed = Number(trimmed)
    if (!trimmed || !Number.isFinite(parsed)) { setFontDraft(String(fontSize)); return }
    const clamped = Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(parsed)))
    setPrefs({ fontSize: clamped }); setFontDraft(String(clamped))
  }

  useEffect(() => {
    if (readOnly) return
    let cancelled = false
    void api.settings().then((res) => {
      if (!cancelled && isApprovalPolicy(res.defaultApprovalPolicy)) setApprovalPolicy(res.defaultApprovalPolicy)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [readOnly])

  const handleApprovalChange = async (next: DefaultApprovalPolicy) => {
    if (readOnly || approvalSaving || next === approvalPolicy) return
    const prev = approvalPolicy
    setApprovalPolicy(next); setApprovalSaving(true); setApprovalError("")
    try {
      const res = await api.saveSettings({ defaultApprovalPolicy: next })
      if (isApprovalPolicy(res.defaultApprovalPolicy)) setApprovalPolicy(res.defaultApprovalPolicy)
    } catch (e: unknown) {
      setApprovalPolicy(prev); setApprovalError(e instanceof Error ? e.message : String(e))
    } finally {
      setApprovalSaving(false)
    }
  }

  const updateDesktopPref = (patch: { closeToTray?: boolean; quickEntryEnabled?: boolean }) => {
    setPrefs(patch)
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("ks-desktop-prefs-changed", { detail: patch }))
    }
  }

  const handleCheckUpdate = async () => {
    if (!desktop || updateState.kind === "checking") return
    setUpdateState({ kind: "checking" })
    try {
      const res = await checkDesktopUpdateDetailed()
      if (res.status === "update" && res.update) {
        setUpdateState({ kind: "update", update: res.update })
      } else if (res.status === "error") {
        setUpdateState({ kind: "error", message: res.error || tr(lang, "检查更新失败", "Failed to check for updates") })
      } else {
        setUpdateState({ kind: "up_to_date" })
      }
    } catch (e: unknown) {
      setUpdateState({ kind: "error", message: e instanceof Error ? e.message : tr(lang, "检查更新失败", "Failed to check for updates") })
    }
  }

  const handleInstallUpdate = async () => {
    const upd = updateState.update
    if (!upd) return
    if (upd.mode !== "in_app") {
      if (upd.releaseUrl) await openExternalUrl(upd.releaseUrl)
      return
    }
    setUpdateState((cur) => ({ ...cur, installing: true }))
    try {
      const res = await installDesktopUpdate()
      if (!res.ok) {
        if (res.mode === "external" && upd.releaseUrl) await openExternalUrl(upd.releaseUrl)
        setUpdateState({ kind: "error", message: res.error || tr(lang, "应用内更新未完成", "In-app update did not complete") })
      } else if (res.mode === "external") {
        setUpdateState((cur) => ({ ...cur, installing: false }))
      }
    } catch (e: unknown) {
      setUpdateState({ kind: "error", message: e instanceof Error ? e.message : tr(lang, "应用内更新未完成", "In-app update did not complete") })
    }
  }

  if (editingShortcuts) return <ShortcutsEditor lang={lang} onBack={() => setEditingShortcuts(false)} />

  const currentStep = STEPS.find((s) => s.id === steps)!
  const currentBusy = BUSY_SEND_OPTIONS.find((b) => b.id === busySend)!
  const currentApproval = APPROVAL_POLICY_OPTIONS.find((o) => o.id === approvalPolicy) ?? APPROVAL_POLICY_OPTIONS[1]!
  const customShortcutCount = SHORTCUT_ACTIONS.filter((a) => shortcuts[a] !== DEFAULT_SHORTCUTS[a]).length

  return (
    <div className="min-w-0 flex-1 space-y-4 px-6 pb-5 max-sm:px-4">
      <div className="min-w-0">
        <h2 className="text-base font-semibold text-ink">{tr(lang, "通用", "General")}</h2>
      </div>
      <div>
        <Row title={tr(lang, "语言", "Language")} htmlFor="ui-language">
          <SelectPill id="ui-language" value={lang} prefix={<Globe size={13} />} options={LANGUAGES.map((l) => ({ value: l.id, label: l.label }))} onChange={(v) => setPrefs({ language: v })} />
        </Row>

        <Row title={tr(lang, "外观", "Appearance")} stack>
          <div role="radiogroup" aria-label={tr(lang, "外观", "Appearance")} className="grid grid-cols-3 gap-2.5">
            {THEMES.map(({ id, zh, en, Icon }) => {
              const active = theme === id
              return (
                <label
                  key={id}
                  className={`relative flex cursor-pointer flex-col items-center gap-2 rounded-2xl border px-3 py-3 text-xs transition-all focus-within:outline-2 focus-within:outline-accent sm:text-[13px] ${active ? "border-accent bg-accent-soft/45 text-ink shadow-xs" : "border-line bg-sunk/40 text-soft hover:border-line-strong hover:bg-hover hover:text-ink"}`}
                >
                  <input type="radio" name="theme" className="sr-only" checked={active} onChange={() => setPrefs({ theme: id })} />
                  {active ? (
                    <span aria-hidden className="absolute top-2 right-2 grid size-4 place-items-center rounded-full bg-accent text-accent-ink">
                      <Check size={10} />
                    </span>
                  ) : null}
                  <ThemeBadge id={id} Icon={Icon} />
                  <span className="whitespace-nowrap font-medium">{tr(lang, zh, en)}</span>
                </label>
              )
            })}
          </div>
        </Row>

        <Row title={tr(lang, "字号大小", "Font size")} desc={tr(lang, "仅影响对话字号", "Chat text size")} htmlFor="font-size">
          <span className="flex shrink-0 items-center gap-2 text-mute">
            <span className="inline-flex h-9 items-center overflow-hidden rounded-xl border border-line bg-sunk/80">
              <button type="button" aria-label={tr(lang, "减小字号", "Decrease font size")} disabled={fontSize <= FONT_MIN} onClick={() => setPrefs({ fontSize: Math.max(FONT_MIN, fontSize - 1) })} className="grid h-full w-8 place-items-center text-soft transition-colors hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40">
                <Minus size={14} aria-hidden />
              </button>
              <input
                id="font-size"
                type="number"
                inputMode="numeric"
                min={FONT_MIN}
                max={FONT_MAX}
                step={1}
                aria-describedby="font-size-desc"
                value={fontDraft}
                onChange={(e) => {
                  const v = e.target.value; setFontDraft(v)
                  const n = Number(v)
                  if (v.trim() !== "" && Number.isInteger(n) && n >= FONT_MIN && n <= FONT_MAX) setPrefs({ fontSize: n })
                }}
                onBlur={(e) => commitFontDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !isImeComposing(e)) { commitFontDraft(e.currentTarget.value); e.currentTarget.blur() } }}
                className="num h-full w-11 border-x border-line/70 bg-transparent text-center text-[13.5px] font-medium text-ink outline-none [appearance:textfield] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
              />
              <button type="button" aria-label={tr(lang, "增大字号", "Increase font size")} disabled={fontSize >= FONT_MAX} onClick={() => setPrefs({ fontSize: Math.min(FONT_MAX, fontSize + 1) })} className="grid h-full w-8 place-items-center text-soft transition-colors hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40">
                <Plus size={14} aria-hidden />
              </button>
            </span>
            <span className="text-xs">px</span>
          </span>
        </Row>

        <Row title={tr(lang, "工作步骤展示", "Step display")} desc={tr(lang, currentStep.descZh, currentStep.descEn)} htmlFor="steps">
          <SelectPill id="steps" describedBy="steps-desc" value={steps} options={STEPS.map((s) => ({ value: s.id, label: tr(lang, s.zh, s.en) }))} onChange={(v) => setPrefs({ steps: v })} />
        </Row>

        <Row title={tr(lang, "快捷键", "Keyboard shortcuts")}>
          <div className="flex shrink-0 items-center gap-2">
            {customShortcutCount > 0 ? (
              <span className="rounded-md bg-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-accent">
                {tr(lang, `已自定义 ${customShortcutCount} 项`, `${customShortcutCount} custom`)}
              </span>
            ) : null}
            <button type="button" onClick={() => setEditingShortcuts(true)} className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-line bg-sunk/80 px-3 text-[13px] font-medium text-ink transition-colors hover:border-line-strong hover:bg-hover">
              <Keyboard size={14} aria-hidden className="text-soft" />
              <span>{tr(lang, "编辑快捷键", "Edit shortcuts")}</span>
              <ChevronRight size={13} aria-hidden className="text-mute" />
            </button>
          </div>
        </Row>

        <Row title={tr(lang, "繁忙时的发送行为", "Send behavior when busy")} desc={tr(lang, currentBusy.descZh, currentBusy.descEn)} htmlFor="busy-send">
          <SelectPill id="busy-send" describedBy="busy-send-desc" value={busySend} options={BUSY_SEND_OPTIONS.map((b) => ({ value: b.id, label: tr(lang, b.zh, b.en) }))} onChange={(v) => setPrefs({ busySend: v })} />
        </Row>

        <Row title={tr(lang, "默认审批权限", "Default approval")} desc={tr(lang, currentApproval.descZh, currentApproval.descEn)} error={approvalError} htmlFor="default-approval">
          <SelectPill id="default-approval" describedBy="default-approval-desc" disabled={readOnly || approvalSaving} value={approvalPolicy} options={APPROVAL_POLICY_OPTIONS.map((o) => ({ value: o.id, label: tr(lang, o.zh, o.en) }))} onChange={(v) => void handleApprovalChange(v)} />
        </Row>

        <Row
          title={tr(lang, "桌面提醒", "Desktop notifications")}
          desc={tr(lang, "切离窗口时，在等待确认或研究完成后提醒。", "Notify when awaiting input or finished while away.")}
          error={notifyNotice || undefined}
        >
          {renderToggleSwitch({
            checked: desktopNotify,
            label: tr(lang, "桌面提醒", "Desktop notifications"),
            onClick: () => {
              if (desktopNotify) { setNotifyNotice(""); setPrefs({ desktopNotify: false }); return }
              setNotifyNotice("")
              void requestDesktopNotifyPermission().then((perm) => {
                if (perm === "granted") { setPrefs({ desktopNotify: true }); return }
                setPrefs({ desktopNotify: false })
                setNotifyNotice(
                  perm === "denied"
                    ? desktop
                      ? tr(lang, "请在系统设置 → 通知中允许 Kausal 发送提醒。", "Please allow Kausal notifications in System Settings → Notifications.")
                      : tr(lang, "浏览器已拦截通知权限，请在站点设置中开启后重试。", "Notification permission is blocked in browser settings.")
                    : perm === "unsupported"
                      ? tr(lang, "当前环境不支持桌面提醒。", "Desktop notifications are not supported here.")
                      : tr(lang, "未获得通知授权，桌面提醒未开启。", "Notification permission was not granted."),
                )
              })
            },
          })}
        </Row>

        {desktop ? (
          <>
            <Row title={tr(lang, "关闭窗口时最小化到菜单栏托盘", "Minimize to menu bar tray on close")}>
              {renderToggleSwitch({
                checked: closeToTray,
                label: tr(lang, "关闭窗口时最小化到菜单栏托盘", "Minimize to menu bar tray on close"),
                onClick: () => updateDesktopPref({ closeToTray: !closeToTray }),
              })}
            </Row>
            <Row
              title={tr(
                lang,
                `全局快速提问快捷键（${mac ? "⌥Space" : "Alt+Space"}）`,
                `Global quick entry shortcut (${mac ? "⌥Space" : "Alt+Space"})`,
              )}
            >
              {renderToggleSwitch({
                checked: quickEntryEnabled,
                label: tr(lang, "全局快速提问快捷键", "Global quick entry shortcut"),
                onClick: () => updateDesktopPref({ quickEntryEnabled: !quickEntryEnabled }),
              })}
            </Row>
          </>
        ) : null}

        <div className="flex flex-wrap items-center gap-3 pt-4 text-xs text-mute">
          <span>
            {tr(lang, "当前版本：", "Version: ")}<span className="num">{version ?? tr(lang, "未知", "Unknown")}</span>
          </span>
          {desktop ? (
            <>
              <button
                type="button"
                disabled={updateState.kind === "checking"}
                onClick={() => void handleCheckUpdate()}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-sunk/80 px-2.5 text-xs font-medium text-soft transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
              >
                <RefreshCw size={11} aria-hidden className={updateState.kind === "checking" ? "animate-spin" : ""} />
                <span>{updateState.kind === "checking" ? tr(lang, "检查中…", "Checking…") : tr(lang, "检查更新", "Check for updates")}</span>
              </button>
              {updateState.kind === "up_to_date" ? (
                <span role="status" className="text-ok">{tr(lang, "已是最新版本", "Up to date")}</span>
              ) : updateState.kind === "update" && updateState.update ? (
                <span role="status" className="inline-flex items-center gap-2 text-accent">
                  <span>{tr(lang, `发现 v${updateState.update.latestVersion}`, `v${updateState.update.latestVersion} available`)}</span>
                  <button
                    type="button"
                    disabled={updateState.installing}
                    onClick={() => void handleInstallUpdate()}
                    className="rounded-md border border-accent/40 bg-accent-soft px-2 py-0.5 text-[11.5px] font-medium text-accent hover:opacity-90 disabled:opacity-45"
                  >
                    {updateState.installing
                      ? tr(lang, "更新中…", "Updating…")
                      : updateState.update.mode === "in_app"
                        ? tr(lang, "立即更新", "Install now")
                        : tr(lang, "查看下载", "Download")}
                  </button>
                </span>
              ) : updateState.kind === "error" ? (
                <span role="alert" className="text-danger">{updateState.message}</span>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </div>
  )
}
