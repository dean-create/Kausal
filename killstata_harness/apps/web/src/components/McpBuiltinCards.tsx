import { ChevronDown, ChevronRight, FileCode, FolderOpen, RefreshCw, Terminal, Wrench, X } from "lucide-react"
import type {
  BuiltinRMcpView,
  BuiltinRProbeResult,
  BuiltinStataMcpView,
  BuiltinStataProbeResult,
  McpApprovalMode,
  McpConnectionState,
  McpToolSummary,
} from "../../../../packages/contract/src"
import type { BuiltinRUpdateResponse, BuiltinStataUpdateResponse } from "../api"
import { isTauriDesktop, pickNativeDirectory, pickNativeFile } from "../lib/desktop-bridge"
import { tr } from "../prefs"

export function formatMcpStatus(
  status: McpConnectionState,
  toolCount: number,
  lang: "zh" | "en",
): { label: string; dotClass: string } {
  switch (status) {
    case "connected":
      return {
        label: tr(lang, `已连接 · ${toolCount} 个工具`, `Connected · ${toolCount} tools`),
        dotClass: "bg-emerald-500",
      }
    case "connecting":
      return {
        label: tr(lang, "连接中…", "Connecting…"),
        dotClass: "bg-amber-500",
      }
    case "failed":
      return {
        label: tr(lang, "连接失败", "Connection failed"),
        dotClass: "bg-red-500",
      }
    case "disabled":
      return {
        label: tr(lang, "已停用", "Disabled"),
        dotClass: "bg-mute/50",
      }
    case "idle":
    default:
      return {
        label: tr(lang, "未连接", "Disconnected"),
        dotClass: "bg-mute/50",
      }
  }
}

export function formatStataProbeLabel(
  probe: BuiltinStataProbeResult,
  lang: "zh" | "en",
): string {
  if (!probe.available) {
    return tr(lang, "未检测到本机 Stata", "Local Stata not detected")
  }
  const parts = ["Stata"]
  if (probe.version?.trim()) parts.push(probe.version.trim())
  if (probe.edition?.trim()) parts.push(probe.edition.trim())
  const head = parts.join(" ")
  if (probe.backend && probe.backend !== "none") {
    return `${head} · ${probe.backend}`
  }
  return head
}

export function formatBuiltinStataStatus(
  stata: BuiltinStataMcpView,
  lang: "zh" | "en",
): { label: string; dotClass: string } {
  if (stata.enabled && (stata.status === "connected" || stata.status === "connecting" || stata.status === "failed")) {
    return formatMcpStatus(stata.status, stata.tools.length, lang)
  }
  if (stata.probe.available) {
    return {
      label: formatStataProbeLabel(stata.probe, lang),
      dotClass: stata.enabled ? "bg-emerald-500" : "bg-mute/60",
    }
  }
  return {
    label: tr(lang, "未检测到本机 Stata", "Local Stata not detected"),
    dotClass: "bg-mute/40",
  }
}

export function extractBuiltinStata(
  res: BuiltinStataUpdateResponse | { probe?: BuiltinStataProbeResult; builtinStata?: BuiltinStataMcpView },
  fallback: BuiltinStataMcpView | null,
): BuiltinStataMcpView | null {
  if ("builtinStata" in res && res.builtinStata) {
    return "probe" in res && res.probe ? { ...res.builtinStata, probe: res.probe } : res.builtinStata
  }
  if ("id" in res && res.id === "kausal_stata" && "probe" in res && res.probe) {
    return res as BuiltinStataMcpView
  }
  if ("probe" in res && res.probe && fallback) {
    return { ...fallback, probe: res.probe }
  }
  return fallback
}

export function formatRProbeLabel(
  probe: BuiltinRProbeResult,
  lang: "zh" | "en",
): string {
  if (!probe.available) {
    return tr(lang, "未检测到本机 R", "Local R not detected")
  }
  return probe.version?.trim() ? `R ${probe.version.trim()}` : "R"
}

export function formatBuiltinRStatus(
  r: BuiltinRMcpView,
  lang: "zh" | "en",
): { label: string; dotClass: string } {
  if (r.enabled && (r.status === "connected" || r.status === "connecting" || r.status === "failed")) {
    return formatMcpStatus(r.status, r.tools.length, lang)
  }
  if (r.probe.available) {
    return {
      label: formatRProbeLabel(r.probe, lang),
      dotClass: r.enabled ? "bg-emerald-500" : "bg-mute/60",
    }
  }
  return {
    label: tr(lang, "未检测到本机 R", "Local R not detected"),
    dotClass: "bg-mute/40",
  }
}

export function extractBuiltinR(
  res: BuiltinRUpdateResponse | { probe?: BuiltinRProbeResult; builtinR?: BuiltinRMcpView },
  fallback: BuiltinRMcpView | null,
): BuiltinRMcpView | null {
  if ("builtinR" in res && res.builtinR) {
    return "probe" in res && res.probe ? { ...res.builtinR, probe: res.probe } : res.builtinR
  }
  if ("id" in res && res.id === "kausal_r" && "probe" in res && res.probe) {
    return res as BuiltinRMcpView
  }
  if ("probe" in res && res.probe && fallback) {
    return { ...fallback, probe: res.probe }
  }
  return fallback
}

export function SwitchButton({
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
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-55 ${
        checked
          ? "border-accent bg-accent"
          : "border-line-strong bg-hover/90 hover:border-soft/50"
      }`}
    >
      <span
        className={`pointer-events-none inline-block size-3.5 rounded-full bg-white shadow-xs ring-1 ring-black/10 transition-transform ${
          checked ? "translate-x-[18px]" : "translate-x-[2px]"
        }`}
      />
    </button>
  )
}

type RuntimeCardOpts = {
  lang: "zh" | "en"
  readOnly: boolean
  busyKey: string | null
  title: string
  statusInfo: { label: string; dotClass: string }
  status: McpConnectionState
  statusError?: string
  enabled: boolean
  available: boolean
  approvalMode: McpApprovalMode
  customPath?: string
  tools: McpToolSummary[]
  expanded: boolean
  onToggleExpand: () => void
  pathOpen: boolean
  onTogglePathOpen: () => void
  pathDraft: string
  onPathDraftChange: (v: string) => void
  pathPlaceholder: string
  pickDirTitle: string
  pickFileTitle: string
  feedback: string
  probeBusyKey: string
  onProbe: (override?: string | null) => void
  onClearPath: () => void
  onToggleEnabled: () => void
  onApprovalChange: (mode: McpApprovalMode) => void
}

export function McpToolList({ tools, lang }: { tools: McpToolSummary[]; lang: "zh" | "en" }) {
  return (
    <ul className="space-y-1.5">
      {tools.map((tool) => (
        <li key={tool.name} className="flex items-start gap-2 rounded-lg bg-card px-2.5 py-2 text-[12px]">
          <Wrench size={13} aria-hidden className="mt-0.5 shrink-0 text-mute" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <code className="font-mono text-[12px] font-medium text-ink">{tool.name}</code>
              {tool.readOnly ? (
                <span className="rounded bg-sunk px-1.5 py-0.5 text-[10.5px] text-mute">{tr(lang, "只读", "Read-only")}</span>
              ) : null}
              {tool.destructive ? (
                <span className="rounded bg-danger-soft px-1.5 py-0.5 text-[10.5px] text-danger">{tr(lang, "高危", "Destructive")}</span>
              ) : null}
            </div>
            {tool.description ? <p className="mt-0.5 text-mute">{tool.description}</p> : null}
          </div>
        </li>
      ))}
    </ul>
  )
}

function renderBuiltinRuntimeCard(opts: RuntimeCardOpts) {
  const { lang, readOnly, busyKey } = opts
  const hasTools = opts.tools.length > 0
  const switchDisabled = readOnly || Boolean(busyKey) || (!opts.available && !opts.enabled)
  return (
    <div className="rounded-2xl border border-line bg-card px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        {hasTools ? (
          <button
            type="button"
            aria-expanded={opts.expanded}
            onClick={opts.onToggleExpand}
            className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
          >
            {opts.expanded ? (
              <ChevronDown size={15} aria-hidden className="shrink-0 text-mute" />
            ) : (
              <ChevronRight size={15} aria-hidden className="shrink-0 text-mute" />
            )}
            <Terminal size={15} aria-hidden className="shrink-0 text-soft" />
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-[13.5px] font-medium text-ink">{opts.title}</span>
                <span className="rounded-md bg-sunk px-1.5 py-0.5 text-[10.5px] text-mute ring-1 ring-line/70">
                  {tr(lang, "内置", "Built-in")}
                </span>
              </span>
              <span className="mt-0.5 flex items-center gap-1.5 text-[12px] text-mute">
                <span aria-hidden className={`inline-block size-2 shrink-0 rounded-full ${opts.statusInfo.dotClass}`} />
                <span className="truncate">{opts.statusInfo.label}</span>
              </span>
              {opts.status === "failed" && opts.statusError ? (
                <span title={opts.statusError} className="mt-1 block truncate text-[12px] text-danger">
                  {opts.statusError}
                </span>
              ) : null}
            </span>
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <Terminal size={15} aria-hidden className="shrink-0 text-soft" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-[13.5px] font-medium text-ink">{opts.title}</span>
                <span className="rounded-md bg-sunk px-1.5 py-0.5 text-[10.5px] text-mute ring-1 ring-line/70">
                  {tr(lang, "内置", "Built-in")}
                </span>
              </div>
              <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-mute">
                <span aria-hidden className={`inline-block size-2 shrink-0 rounded-full ${opts.statusInfo.dotClass}`} />
                <span className="truncate">{opts.statusInfo.label}</span>
              </div>
              {opts.status === "failed" && opts.statusError ? (
                <div title={opts.statusError} className="mt-1 truncate text-[12px] text-danger">
                  {opts.statusError}
                </div>
              ) : null}
            </div>
          </div>
        )}

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={readOnly || Boolean(busyKey)}
            onClick={() => opts.onProbe()}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-sunk/80 px-2.5 text-[12px] text-soft transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
          >
            <RefreshCw size={12} aria-hidden className={busyKey === opts.probeBusyKey ? "animate-spin" : ""} />
            <span>{tr(lang, "重新检测", "Re-detect")}</span>
          </button>
          <SwitchButton
            checked={opts.enabled}
            disabled={switchDisabled}
            label={tr(lang, `启用内置 ${opts.title}`, `Toggle built-in ${opts.title}`)}
            onToggle={opts.onToggleEnabled}
          />
        </div>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {(opts.available || opts.enabled) ? (
          <select
            aria-label={tr(lang, `${opts.title} 审批策略`, `Approval mode for ${opts.title}`)}
            disabled={readOnly || Boolean(busyKey)}
            value={opts.approvalMode}
            onChange={(e) => opts.onApprovalChange(e.target.value as McpApprovalMode)}
            className="h-8 rounded-lg border border-line bg-sunk/80 px-2 text-[12px] text-ink outline-none hover:bg-hover disabled:opacity-45"
          >
            <option value="writes">{tr(lang, "仅写操作询问", "Prompt on writes")}</option>
            <option value="approve">{tr(lang, "自动允许", "Auto-approve")}</option>
            <option value="prompt">{tr(lang, "每次询问", "Always prompt")}</option>
          </select>
        ) : null}

        <button
          type="button"
          disabled={readOnly}
          aria-expanded={opts.pathOpen}
          onClick={opts.onTogglePathOpen}
          className="inline-flex h-8 items-center gap-1 rounded-lg border border-line bg-sunk/80 px-2.5 text-[12px] text-soft transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
        >
          <span>{tr(lang, "指定目录", "Set path")}</span>
          {opts.pathOpen ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
        </button>
      </div>

      {opts.pathOpen ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <input
            value={opts.pathDraft}
            disabled={readOnly || Boolean(busyKey)}
            aria-label={tr(lang, `${opts.title} 安装目录`, `${opts.title} installation path`)}
            onChange={(e) => opts.onPathDraftChange(e.target.value)}
            placeholder={opts.pathPlaceholder}
            className="h-8 min-w-0 flex-1 basis-48 rounded-lg border border-line bg-sunk px-2.5 font-mono text-[12px] text-ink outline-none disabled:opacity-45"
          />
          {isTauriDesktop() ? (
            <>
              <button
                type="button"
                disabled={readOnly || Boolean(busyKey)}
                aria-label={tr(lang, `选择 ${opts.title} 安装目录`, `Browse ${opts.title} folder`)}
                onClick={async () => {
                  const picked = await pickNativeDirectory(opts.pickDirTitle)
                  if (picked) {
                    opts.onPathDraftChange(picked)
                    opts.onProbe(picked)
                  }
                }}
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-line bg-card px-2.5 text-[12px] text-soft transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
              >
                <FolderOpen size={12} aria-hidden />
                <span>{tr(lang, "选择目录", "Folder")}</span>
              </button>
              <button
                type="button"
                disabled={readOnly || Boolean(busyKey)}
                aria-label={tr(lang, `选择 ${opts.title} 可执行文件`, `Browse ${opts.title} executable`)}
                onClick={async () => {
                  const picked = await pickNativeFile(opts.pickFileTitle)
                  if (picked) {
                    opts.onPathDraftChange(picked)
                    opts.onProbe(picked)
                  }
                }}
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-line bg-card px-2.5 text-[12px] text-soft transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
              >
                <FileCode size={12} aria-hidden />
                <span>{tr(lang, "选择程序", "File")}</span>
              </button>
            </>
          ) : null}
          <button
            type="button"
            disabled={readOnly || Boolean(busyKey)}
            onClick={() => opts.onProbe(opts.pathDraft)}
            className="inline-flex h-8 shrink-0 items-center rounded-lg border border-line bg-sunk/80 px-3 text-[12px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45"
          >
            {tr(lang, "检测", "Detect")}
          </button>
          {(opts.pathDraft.trim() || opts.customPath) ? (
            <button
              type="button"
              disabled={readOnly || Boolean(busyKey)}
              aria-label={tr(lang, "清除目录", "Clear path")}
              onClick={opts.onClearPath}
              className="inline-flex h-8 shrink-0 items-center rounded-lg p-1.5 text-mute transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
            >
              <X size={14} aria-hidden />
            </button>
          ) : null}
        </div>
      ) : null}

      {opts.feedback ? (
        <p role="status" className="mt-2 text-[12px] text-danger">
          {opts.feedback}
        </p>
      ) : null}

      {opts.expanded && hasTools ? (
        <div className="mt-3 rounded-xl border border-line bg-sunk/60 p-3">
          {McpToolList({ tools: opts.tools, lang })}
        </div>
      ) : null}
    </div>
  )
}

export type McpBuiltinCardsProps = {
  lang: "zh" | "en"
  readOnly: boolean
  busyKey: string | null
  builtinStata: BuiltinStataMcpView | null
  stataExpanded: boolean
  onToggleStataExpand: () => void
  stataPathOpen: boolean
  onToggleStataPathOpen: () => void
  stataPathDraft: string
  onStataPathDraftChange: (v: string) => void
  stataFeedback: string
  onProbeStata: (override?: string | null) => void
  onClearStataPath: () => void
  onToggleStataEnabled: () => void
  onStataApprovalChange: (mode: McpApprovalMode) => void
  builtinR: BuiltinRMcpView | null
  rExpanded: boolean
  onToggleRExpand: () => void
  rPathOpen: boolean
  onToggleRPathOpen: () => void
  rPathDraft: string
  onRPathDraftChange: (v: string) => void
  rFeedback: string
  onProbeR: (override?: string | null) => void
  onClearRPath: () => void
  onToggleREnabled: () => void
  onRApprovalChange: (mode: McpApprovalMode) => void
}

export function McpBuiltinCards(p: McpBuiltinCardsProps) {
  return (
    <>
      {p.builtinStata ? renderBuiltinRuntimeCard({
        lang: p.lang,
        readOnly: p.readOnly,
        busyKey: p.busyKey,
        title: "Stata",
        statusInfo: formatBuiltinStataStatus(p.builtinStata, p.lang),
        status: p.builtinStata.status,
        statusError: p.builtinStata.statusError,
        enabled: p.builtinStata.enabled,
        available: p.builtinStata.probe.available,
        approvalMode: p.builtinStata.approvalMode,
        customPath: p.builtinStata.customStataPath,
        tools: p.builtinStata.tools,
        expanded: p.stataExpanded,
        onToggleExpand: p.onToggleStataExpand,
        pathOpen: p.stataPathOpen,
        onTogglePathOpen: p.onToggleStataPathOpen,
        pathDraft: p.stataPathDraft,
        onPathDraftChange: p.onStataPathDraftChange,
        pathPlaceholder: tr(p.lang, "如 /Applications/Stata 或 C:\\Program Files\\Stata18", "e.g. /Applications/Stata or C:\\Program Files\\Stata18"),
        pickDirTitle: tr(p.lang, "选择 Stata 安装目录", "Choose Stata installation folder"),
        pickFileTitle: tr(p.lang, "选择 Stata 可执行文件", "Choose Stata executable"),
        feedback: p.stataFeedback,
        probeBusyKey: "stata:probe",
        onProbe: p.onProbeStata,
        onClearPath: p.onClearStataPath,
        onToggleEnabled: p.onToggleStataEnabled,
        onApprovalChange: p.onStataApprovalChange,
      }) : null}
      {p.builtinR ? renderBuiltinRuntimeCard({
        lang: p.lang,
        readOnly: p.readOnly,
        busyKey: p.busyKey,
        title: "R",
        statusInfo: formatBuiltinRStatus(p.builtinR, p.lang),
        status: p.builtinR.status,
        statusError: p.builtinR.statusError,
        enabled: p.builtinR.enabled,
        available: p.builtinR.probe.available,
        approvalMode: p.builtinR.approvalMode,
        customPath: p.builtinR.customRPath,
        tools: p.builtinR.tools,
        expanded: p.rExpanded,
        onToggleExpand: p.onToggleRExpand,
        pathOpen: p.rPathOpen,
        onTogglePathOpen: p.onToggleRPathOpen,
        pathDraft: p.rPathDraft,
        onPathDraftChange: p.onRPathDraftChange,
        pathPlaceholder: tr(p.lang, "如 /opt/homebrew/bin/Rscript 或 C:\\Program Files\\R\\R-4.4.2", "e.g. /opt/homebrew/bin/Rscript or C:\\Program Files\\R\\R-4.4.2"),
        pickDirTitle: tr(p.lang, "选择 R 安装目录", "Choose R installation folder"),
        pickFileTitle: tr(p.lang, "选择 Rscript 可执行文件", "Choose Rscript executable"),
        feedback: p.rFeedback,
        probeBusyKey: "r:probe",
        onProbe: p.onProbeR,
        onClearPath: p.onClearRPath,
        onToggleEnabled: p.onToggleREnabled,
        onApprovalChange: p.onRApprovalChange,
      }) : null}
    </>
  )
}
