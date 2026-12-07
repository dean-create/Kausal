import {
  ChevronDown,
  ChevronRight,
  FileJson,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type {
  BuiltinRMcpView,
  BuiltinRProbeResult,
  BuiltinStataMcpView,
  BuiltinStataProbeResult,
  McpApprovalMode,
  McpConnectionState,
  McpServerUpsertRequest,
  McpServerView,
  McpToolSummary,
  McpTransportKind,
} from "../../../../packages/contract/src"
import { api, type BuiltinRUpdateResponse, type BuiltinStataUpdateResponse, isDemoReadOnly } from "../api"
import { tr, useLang } from "../prefs"
import { useStore } from "../store"

export const MASKED_SECRET = "••••••••"

type KvRow = { key: string; value: string }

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

function extractBuiltinStata(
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

function extractBuiltinR(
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

/** 解析命令行参数字符串：支持双引号、单引号及反斜杠转义空格/引号。 */
export function parseMcpArgs(raw: string): string[] {
  const out: string[] = []
  let cur = ""
  let quote: '"' | "'" | null = null
  let hasToken = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === "\\")) {
        cur += raw[++i]!
      } else if (ch === quote) {
        quote = null
      } else {
        cur += ch
      }
      continue
    }
    if (ch === "\\" && i + 1 < raw.length && /[\s"'\\]/.test(raw[i + 1]!)) {
      cur += raw[++i]!
      hasToken = true
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(cur)
        cur = ""
        hasToken = false
      }
      continue
    }
    cur += ch
    hasToken = true
  }
  if (hasToken) out.push(cur)
  return out
}

/** 格式化参数数组为单行命令行文本：含空白或引号的参数使用双引号包裹。 */
export function formatMcpArgs(args?: string[]): string {
  if (!args?.length) return ""
  return args
    .map((arg) => {
      if (arg === "" || /[\s"'\\]/.test(arg)) {
        return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
      }
      return arg
    })
    .join(" ")
}

export function buildMcpUpsertPayload(input: {
  editingId?: string
  name: string
  transport: McpTransportKind
  enabled: boolean
  approvalMode: McpApprovalMode
  command: string
  argsText: string
  envRows: KvRow[]
  url: string
  bearerToken: string
  hadBearerToken: boolean
  headerRows: KvRow[]
}): McpServerUpsertRequest {
  const base: McpServerUpsertRequest = {
    ...(input.editingId ? { id: input.editingId } : {}),
    name: input.name.trim(),
    transport: input.transport,
    enabled: input.enabled,
    approvalMode: input.approvalMode,
    keepExistingSecrets: Boolean(input.editingId),
  }

  if (input.transport === "stdio") {
    const args = parseMcpArgs(input.argsText)
    const env: Record<string, string> = {}
    for (const row of input.envRows) {
      const k = row.key.trim()
      if (!k) continue
      env[k] = row.value
    }
    return {
      ...base,
      command: input.command.trim(),
      args,
      env,
    }
  }

  const headers: Record<string, string> = {}
  for (const row of input.headerRows) {
    const k = row.key.trim()
    if (!k) continue
    headers[k] = row.value
  }
  const token = input.bearerToken.trim()
  const payload: McpServerUpsertRequest = {
    ...base,
    url: input.url.trim(),
    headers,
  }
  if (token && token !== MASKED_SECRET) {
    payload.bearerToken = token
  } else if (!token && input.hadBearerToken && input.editingId) {
    payload.clearBearerToken = true
  }
  return payload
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

function KvEditor({
  title,
  rows,
  onChange,
  addLabel,
  keyPlaceholder,
  valuePlaceholder,
}: {
  title: string
  rows: KvRow[]
  onChange: (next: KvRow[]) => void
  addLabel: string
  keyPlaceholder: string
  valuePlaceholder: string
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-[12px] font-medium text-soft">{title}</span>
        <button
          type="button"
          onClick={() => onChange([...rows, { key: "", value: "" }])}
          className="text-[12px] text-accent hover:underline"
        >
          + {addLabel}
        </button>
      </div>
      {rows.map((row, idx) => (
        <div key={idx} className="flex items-center gap-1.5">
          <input
            value={row.key}
            onChange={(e) => {
              const next = rows.slice()
              next[idx] = { ...row, key: e.target.value }
              onChange(next)
            }}
            placeholder={keyPlaceholder}
            className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-sunk px-2.5 font-mono text-[12px] text-ink outline-none"
          />
          <input
            value={row.value}
            onChange={(e) => {
              const next = rows.slice()
              next[idx] = { ...row, value: e.target.value }
              onChange(next)
            }}
            placeholder={valuePlaceholder}
            className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-sunk px-2.5 font-mono text-[12px] text-ink outline-none"
          />
          <button
            type="button"
            aria-label="Remove row"
            onClick={() => onChange(rows.filter((_, i) => i !== idx))}
            className="rounded-lg p-1 text-mute hover:bg-hover hover:text-ink"
          >
            <X size={14} aria-hidden />
          </button>
        </div>
      ))}
    </div>
  )
}

export function McpSettings() {
  const lang = useLang()
  const workspaceId = useStore((s) => s.workspaceId)
  const readOnly = useStore((s) => s.readOnlyDemo) || isDemoReadOnly()

  const [servers, setServers] = useState<McpServerView[]>([])
  const [builtinStata, setBuiltinStata] = useState<BuiltinStataMcpView | null>(null)
  const [builtinR, setBuiltinR] = useState<BuiltinRMcpView | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [stataExpanded, setStataExpanded] = useState(false)
  const [stataPathOpen, setStataPathOpen] = useState(false)
  const [stataPathDraft, setStataPathDraft] = useState("")
  const [stataFeedback, setStataFeedback] = useState("")
  const [rExpanded, setRExpanded] = useState(false)
  const [rPathOpen, setRPathOpen] = useState(false)
  const [rPathDraft, setRPathDraft] = useState("")
  const [rFeedback, setRFeedback] = useState("")

  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const addMenuRef = useRef<HTMLDivElement>(null)

  const [formOpen, setFormOpen] = useState(false)
  const [editingServer, setEditingServer] = useState<McpServerView | null>(null)
  const [jsonModalOpen, setJsonModalOpen] = useState(false)

  // Form fields
  const [name, setName] = useState("")
  const [transport, setTransport] = useState<McpTransportKind>("stdio")
  const [enabled, setEnabled] = useState(true)
  const [approvalMode, setApprovalMode] = useState<McpApprovalMode>("writes")
  const [command, setCommand] = useState("")
  const [argsText, setArgsText] = useState("")
  const [envRows, setEnvRows] = useState<KvRow[]>([])
  const [url, setUrl] = useState("")
  const [bearerToken, setBearerToken] = useState("")
  const [headerRows, setHeaderRows] = useState<KvRow[]>([])

  // JSON paste fields
  const [jsonText, setJsonText] = useState("")

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError("")
    void api.mcpServers(workspaceId, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setServers(res.servers)
          setBuiltinStata(res.builtinStata ?? null)
          setStataPathDraft(res.builtinStata?.customStataPath ?? "")
          setBuiltinR(res.builtinR ?? null)
          setRPathDraft(res.builtinR?.customRPath ?? "")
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
  }, [workspaceId])

  useEffect(() => {
    if (!addMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (addMenuRef.current && !addMenuRef.current.contains(e.target as Node)) {
        setAddMenuOpen(false)
      }
    }
    document.addEventListener("mousedown", onDown)
    return () => document.removeEventListener("mousedown", onDown)
  }, [addMenuOpen])

  const openCreateForm = () => {
    setAddMenuOpen(false)
    setEditingServer(null)
    setName("")
    setTransport("stdio")
    setEnabled(true)
    setApprovalMode("writes")
    setCommand("")
    setArgsText("")
    setEnvRows([])
    setUrl("")
    setBearerToken("")
    setHeaderRows([])
    setFormOpen(true)
  }

  const openEditForm = (server: McpServerView) => {
    setEditingServer(server)
    setName(server.name)
    setTransport(server.transport)
    setEnabled(server.enabled)
    setApprovalMode(server.approvalMode)
    setCommand(server.command ?? "")
    setArgsText(formatMcpArgs(server.args))
    const nextEnv: KvRow[] = (server.envKeys ?? Object.keys(server.envMasked ?? {})).map((k) => ({
      key: k,
      value: server.envMasked?.[k] ?? MASKED_SECRET,
    }))
    setEnvRows(nextEnv)
    setUrl(server.url ?? "")
    setBearerToken(server.hasBearerToken ? MASKED_SECRET : "")
    const nextHeaders: KvRow[] = (server.headerKeys ?? Object.keys(server.headersMasked ?? {})).map((k) => ({
      key: k,
      value: server.headersMasked?.[k] ?? MASKED_SECRET,
    }))
    setHeaderRows(nextHeaders)
    setFormOpen(true)
  }

  const handleReload = async () => {
    if (readOnly || busyKey) return
    setBusyKey("reload")
    setError("")
    try {
      const res = await api.reloadMcpServers(workspaceId)
      setServers(res.servers)
      setBuiltinStata(res.builtinStata ?? null)
      setStataFeedback("")
      setBuiltinR(res.builtinR ?? null)
      setRFeedback("")
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleProbeBuiltinStata = async (customPathOverride?: string | null) => {
    if (readOnly || busyKey || !builtinStata) return
    const manualPath = customPathOverride !== undefined
    const targetPath = manualPath
      ? (customPathOverride?.trim() || null)
      : (builtinStata.customStataPath?.trim() || null)
    setBusyKey("stata:probe")
    setStataFeedback("")
    setError("")
    try {
      const res = await api.probeBuiltinStata(
        manualPath
          ? { customStataPath: targetPath }
          : (targetPath !== null ? { customStataPath: targetPath } : {}),
        workspaceId,
      )
      const next = extractBuiltinStata(res, builtinStata)
      if (next) {
        const merged: BuiltinStataMcpView = {
          ...next,
          probe: res.probe,
          ...(manualPath ? { customStataPath: targetPath ?? undefined } : {}),
        }
        setBuiltinStata(merged)
        setStataPathDraft(manualPath ? (targetPath ?? "") : (merged.customStataPath ?? ""))
      }
      if (manualPath && targetPath && !res.probe.available) {
        setStataFeedback(tr(lang, "该目录未检测到可用的 Stata", "No usable Stata found at this path"))
      }
    } catch (e: unknown) {
      setStataFeedback(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleClearStataPath = async () => {
    if (readOnly || busyKey || !builtinStata) return
    setStataPathDraft("")
    if (!builtinStata.customStataPath) {
      setStataFeedback("")
      return
    }
    setBusyKey("stata:clear-path")
    setStataFeedback("")
    setError("")
    try {
      const res = await api.updateBuiltinStata({ customStataPath: null }, workspaceId)
      const next = extractBuiltinStata(res, { ...builtinStata, customStataPath: undefined })
      if (next) setBuiltinStata(next)
    } catch (e: unknown) {
      setStataFeedback(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleToggleBuiltinStata = async () => {
    if (readOnly || busyKey || !builtinStata) return
    const nextEnabled = !builtinStata.enabled
    if (nextEnabled && !builtinStata.probe.available) return
    setBusyKey("stata:toggle")
    setStataFeedback("")
    setError("")
    try {
      const payload = builtinStata.customStataPath
        ? { enabled: nextEnabled, customStataPath: builtinStata.customStataPath }
        : { enabled: nextEnabled }
      const res = await api.updateBuiltinStata(payload, workspaceId)
      const next = extractBuiltinStata(res, { ...builtinStata, enabled: nextEnabled })
      if (next) setBuiltinStata(next)
    } catch (e: unknown) {
      setStataFeedback(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleStataApprovalChange = async (nextMode: McpApprovalMode) => {
    if (readOnly || busyKey || !builtinStata) return
    setBusyKey("stata:approval")
    setStataFeedback("")
    setError("")
    try {
      const payload = builtinStata.customStataPath
        ? { approvalMode: nextMode, customStataPath: builtinStata.customStataPath }
        : { approvalMode: nextMode }
      const res = await api.updateBuiltinStata(payload, workspaceId)
      const next = extractBuiltinStata(res, { ...builtinStata, approvalMode: nextMode })
      if (next) setBuiltinStata(next)
    } catch (e: unknown) {
      setStataFeedback(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleProbeBuiltinR = async (customPathOverride?: string | null) => {
    if (readOnly || busyKey || !builtinR) return
    const manualPath = customPathOverride !== undefined
    const targetPath = manualPath
      ? (customPathOverride?.trim() || null)
      : (builtinR.customRPath?.trim() || null)
    setBusyKey("r:probe")
    setRFeedback("")
    setError("")
    try {
      const res = await api.probeBuiltinR(
        manualPath
          ? { customRPath: targetPath }
          : (targetPath !== null ? { customRPath: targetPath } : {}),
        workspaceId,
      )
      const next = extractBuiltinR(res, builtinR)
      if (next) {
        const merged: BuiltinRMcpView = {
          ...next,
          probe: res.probe,
          ...(manualPath ? { customRPath: targetPath ?? undefined } : {}),
        }
        setBuiltinR(merged)
        setRPathDraft(manualPath ? (targetPath ?? "") : (merged.customRPath ?? ""))
      }
      if (manualPath && targetPath && !res.probe.available) {
        setRFeedback(tr(lang, "该目录未检测到可用的 R", "No usable R found at this path"))
      }
    } catch (e: unknown) {
      setRFeedback(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleClearRPath = async () => {
    if (readOnly || busyKey || !builtinR) return
    setRPathDraft("")
    if (!builtinR.customRPath) {
      setRFeedback("")
      return
    }
    setBusyKey("r:clear-path")
    setRFeedback("")
    setError("")
    try {
      const res = await api.updateBuiltinR({ customRPath: null }, workspaceId)
      const next = extractBuiltinR(res, { ...builtinR, customRPath: undefined })
      if (next) setBuiltinR(next)
    } catch (e: unknown) {
      setRFeedback(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleToggleBuiltinR = async () => {
    if (readOnly || busyKey || !builtinR) return
    const nextEnabled = !builtinR.enabled
    if (nextEnabled && !builtinR.probe.available) return
    setBusyKey("r:toggle")
    setRFeedback("")
    setError("")
    try {
      const payload = builtinR.customRPath
        ? { enabled: nextEnabled, customRPath: builtinR.customRPath }
        : { enabled: nextEnabled }
      const res = await api.updateBuiltinR(payload, workspaceId)
      const next = extractBuiltinR(res, { ...builtinR, enabled: nextEnabled })
      if (next) setBuiltinR(next)
    } catch (e: unknown) {
      setRFeedback(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleRApprovalChange = async (nextMode: McpApprovalMode) => {
    if (readOnly || busyKey || !builtinR) return
    setBusyKey("r:approval")
    setRFeedback("")
    setError("")
    try {
      const payload = builtinR.customRPath
        ? { approvalMode: nextMode, customRPath: builtinR.customRPath }
        : { approvalMode: nextMode }
      const res = await api.updateBuiltinR(payload, workspaceId)
      const next = extractBuiltinR(res, { ...builtinR, approvalMode: nextMode })
      if (next) setBuiltinR(next)
    } catch (e: unknown) {
      setRFeedback(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const renderBuiltinRuntimeCard = (opts: {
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
    feedback: string
    probeBusyKey: string
    onProbe: (override?: string | null) => void
    onClearPath: () => void
    onToggleEnabled: () => void
    onApprovalChange: (mode: McpApprovalMode) => void
  }) => {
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
                  <span
                    title={opts.statusError}
                    className="mt-1 block truncate text-[12px] text-red-600 dark:text-red-400"
                  >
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
                  <div
                    title={opts.statusError}
                    className="mt-1 truncate text-[12px] text-red-600 dark:text-red-400"
                  >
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
          <p role="status" className="mt-2 text-[12px] text-red-600 dark:text-red-400">
            {opts.feedback}
          </p>
        ) : null}

        {opts.expanded && hasTools ? (
          <div className="mt-3 rounded-xl border border-line bg-sunk/60 p-3">
            <ul className="space-y-1.5">
              {opts.tools.map((tool) => (
                <li key={tool.name} className="flex items-start gap-2 rounded-lg bg-card px-2.5 py-2 text-[12px]">
                  <Wrench size={13} aria-hidden className="mt-0.5 shrink-0 text-mute" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code className="font-mono text-[12px] font-medium text-ink">{tool.name}</code>
                      {tool.readOnly ? (
                        <span className="rounded bg-sunk px-1.5 py-0.5 text-[10.5px] text-mute">{tr(lang, "只读", "Read-only")}</span>
                      ) : null}
                      {tool.destructive ? (
                        <span className="rounded bg-red-500/10 px-1.5 py-0.5 text-[10.5px] text-red-600 dark:text-red-400">{tr(lang, "高危", "Destructive")}</span>
                      ) : null}
                    </div>
                    {tool.description ? (
                      <p className="mt-0.5 text-mute">{tool.description}</p>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    )
  }

  const handleToggleEnabled = async (server: McpServerView) => {
    if (readOnly || busyKey) return
    setBusyKey(`toggle:${server.id}`)
    setError("")
    try {
      const res = await api.updateMcpServer(
        server.id,
        {
          id: server.id,
          name: server.name,
          transport: server.transport,
          enabled: !server.enabled,
          approvalMode: server.approvalMode,
          command: server.command,
          args: server.args,
          url: server.url,
          keepExistingSecrets: true,
        },
        workspaceId,
      )
      setServers(res.servers)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleApprovalChange = async (server: McpServerView, nextMode: McpApprovalMode) => {
    if (readOnly || busyKey) return
    setBusyKey(`approval:${server.id}`)
    setError("")
    try {
      const res = await api.updateMcpServer(
        server.id,
        {
          id: server.id,
          name: server.name,
          transport: server.transport,
          enabled: server.enabled,
          approvalMode: nextMode,
          command: server.command,
          args: server.args,
          url: server.url,
          keepExistingSecrets: true,
        },
        workspaceId,
      )
      setServers(res.servers)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleDelete = async (server: McpServerView) => {
    if (readOnly || busyKey) return
    setBusyKey(`delete:${server.id}`)
    setError("")
    try {
      const res = await api.deleteMcpServer(server.id, workspaceId)
      setServers(res.servers)
      if (expandedId === server.id) setExpandedId(null)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault()
    if (readOnly || busyKey || !name.trim()) return
    setBusyKey("save-form")
    setError("")
    try {
      const payload = buildMcpUpsertPayload({
        editingId: editingServer?.id,
        name,
        transport,
        enabled,
        approvalMode,
        command,
        argsText,
        envRows,
        url,
        bearerToken,
        hadBearerToken: Boolean(editingServer?.hasBearerToken),
        headerRows,
      })
      const res = editingServer
        ? await api.updateMcpServer(editingServer.id, payload, workspaceId)
        : await api.saveMcpServer(payload, workspaceId)
      setServers(res.servers)
      setFormOpen(false)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleImportJson = async (e: React.FormEvent) => {
    e.preventDefault()
    if (readOnly || busyKey || !jsonText.trim()) return
    setBusyKey("import-json")
    setError("")
    try {
      const res = await api.importMcpJson({ jsonText: jsonText.trim() }, workspaceId)
      setServers(res.servers)
      setJsonModalOpen(false)
      setJsonText("")
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-ink">MCP</h2>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={readOnly || busyKey === "reload"}
            aria-label={tr(lang, "刷新 MCP 状态", "Reload MCP servers")}
            onClick={() => void handleReload()}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-line bg-card px-2.5 text-[13px] text-soft transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
          >
            <RefreshCw size={14} aria-hidden className={busyKey === "reload" ? "animate-spin" : ""} />
          </button>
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
              <span>{tr(lang, "添加 MCP", "Add MCP")}</span>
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
                  onClick={openCreateForm}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink hover:bg-hover"
                >
                  <Plug size={14} aria-hidden className="text-soft" />
                  <span>{tr(lang, "表单配置", "Configure form")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setAddMenuOpen(false); setJsonModalOpen(true) }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink hover:bg-hover"
                >
                  <FileJson size={14} aria-hidden className="text-soft" />
                  <span>{tr(lang, "粘贴 JSON 导入", "Paste JSON")}</span>
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {error ? (
        <p role="alert" className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-[12.5px] text-red-600 dark:text-red-400">
          {error}
        </p>
      ) : null}

      {!loading && builtinStata ? renderBuiltinRuntimeCard({
        title: "Stata",
        statusInfo: formatBuiltinStataStatus(builtinStata, lang),
        status: builtinStata.status,
        statusError: builtinStata.statusError,
        enabled: builtinStata.enabled,
        available: builtinStata.probe.available,
        approvalMode: builtinStata.approvalMode,
        customPath: builtinStata.customStataPath,
        tools: builtinStata.tools,
        expanded: stataExpanded,
        onToggleExpand: () => setStataExpanded((v) => !v),
        pathOpen: stataPathOpen,
        onTogglePathOpen: () => {
          setStataPathOpen((v) => {
            const next = !v
            if (next) setStataPathDraft(builtinStata.customStataPath ?? "")
            return next
          })
        },
        pathDraft: stataPathDraft,
        onPathDraftChange: setStataPathDraft,
        pathPlaceholder: tr(lang, "如 /Applications/Stata 或 C:\\Program Files\\Stata18", "e.g. /Applications/Stata or C:\\Program Files\\Stata18"),
        feedback: stataFeedback,
        probeBusyKey: "stata:probe",
        onProbe: (override) => void handleProbeBuiltinStata(override),
        onClearPath: () => void handleClearStataPath(),
        onToggleEnabled: () => void handleToggleBuiltinStata(),
        onApprovalChange: (mode) => void handleStataApprovalChange(mode),
      }) : null}

      {!loading && builtinR ? renderBuiltinRuntimeCard({
        title: "R",
        statusInfo: formatBuiltinRStatus(builtinR, lang),
        status: builtinR.status,
        statusError: builtinR.statusError,
        enabled: builtinR.enabled,
        available: builtinR.probe.available,
        approvalMode: builtinR.approvalMode,
        customPath: builtinR.customRPath,
        tools: builtinR.tools,
        expanded: rExpanded,
        onToggleExpand: () => setRExpanded((v) => !v),
        pathOpen: rPathOpen,
        onTogglePathOpen: () => {
          setRPathOpen((v) => {
            const next = !v
            if (next) setRPathDraft(builtinR.customRPath ?? "")
            return next
          })
        },
        pathDraft: rPathDraft,
        onPathDraftChange: setRPathDraft,
        pathPlaceholder: tr(lang, "如 /opt/homebrew/bin/Rscript 或 C:\\Program Files\\R\\R-4.4.2", "e.g. /opt/homebrew/bin/Rscript or C:\\Program Files\\R\\R-4.4.2"),
        feedback: rFeedback,
        probeBusyKey: "r:probe",
        onProbe: (override) => void handleProbeBuiltinR(override),
        onClearPath: () => void handleClearRPath(),
        onToggleEnabled: () => void handleToggleBuiltinR(),
        onApprovalChange: (mode) => void handleRApprovalChange(mode),
      }) : null}

      <div className="rounded-2xl border border-line bg-card">
        {loading ? (
          <p className="px-4 py-8 text-center text-[13px] text-mute">{tr(lang, "正在读取…", "Loading…")}</p>
        ) : !servers.length ? (
          <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center">
            <span className="grid size-10 place-items-center rounded-xl bg-sunk text-mute">
              <Plug size={18} aria-hidden />
            </span>
            <p className="text-[13.5px] font-medium text-ink">{tr(lang, "尚未配置 MCP 服务", "No MCP servers configured")}</p>
          </div>
        ) : (
          <div className="divide-y divide-line/80">
            {servers.map((server) => {
              const expanded = expandedId === server.id
              const st = formatMcpStatus(server.status, server.tools.length, lang)
              return (
                <div key={server.id} className="px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => setExpandedId(expanded ? null : server.id)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                    >
                      {expanded ? (
                        <ChevronDown size={15} aria-hidden className="shrink-0 text-mute" />
                      ) : (
                        <ChevronRight size={15} aria-hidden className="shrink-0 text-mute" />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-[13.5px] font-medium text-ink">{server.name}</span>
                          <span className="rounded-md bg-sunk px-1.5 py-0.5 font-mono text-[10.5px] uppercase text-mute ring-1 ring-line/70">
                            {server.transport === "stdio" ? "STDIO" : "HTTP"}
                          </span>
                        </span>
                        <span className="mt-0.5 flex items-center gap-1.5 text-[12px] text-mute">
                          <span aria-hidden className={`inline-block size-2 rounded-full ${st.dotClass}`} />
                          <span>{st.label}</span>
                        </span>
                        {server.status === "failed" && server.statusError ? (
                          <span
                            title={server.statusError}
                            className="mt-1 block truncate text-[12px] text-red-600 dark:text-red-400"
                          >
                            {server.statusError}
                          </span>
                        ) : null}
                      </span>
                    </button>

                    <select
                      aria-label={tr(lang, `${server.name} 审批策略`, `Approval mode for ${server.name}`)}
                      disabled={readOnly || busyKey === `approval:${server.id}`}
                      value={server.approvalMode}
                      onChange={(e) => void handleApprovalChange(server, e.target.value as McpApprovalMode)}
                      className="h-8 rounded-lg border border-line bg-sunk/80 px-2 text-[12px] text-ink outline-none hover:bg-hover disabled:opacity-45"
                    >
                      <option value="writes">{tr(lang, "仅写操作询问", "Prompt on writes")}</option>
                      <option value="approve">{tr(lang, "自动允许", "Auto-approve")}</option>
                      <option value="prompt">{tr(lang, "每次询问", "Always prompt")}</option>
                    </select>

                    <SwitchButton
                      checked={server.enabled}
                      disabled={readOnly || busyKey === `toggle:${server.id}`}
                      label={tr(lang, `启用 MCP ${server.name}`, `Toggle MCP ${server.name}`)}
                      onToggle={() => void handleToggleEnabled(server)}
                    />

                    <button
                      type="button"
                      disabled={readOnly}
                      aria-label={tr(lang, `编辑 ${server.name}`, `Edit ${server.name}`)}
                      onClick={() => openEditForm(server)}
                      className="rounded-lg p-1.5 text-mute hover:bg-hover hover:text-ink disabled:opacity-45"
                    >
                      <Pencil size={14} aria-hidden />
                    </button>
                    <button
                      type="button"
                      disabled={readOnly || busyKey === `delete:${server.id}`}
                      aria-label={tr(lang, `删除 ${server.name}`, `Delete ${server.name}`)}
                      onClick={() => void handleDelete(server)}
                      className="rounded-lg p-1.5 text-mute hover:bg-hover hover:text-red-600 disabled:opacity-45 dark:hover:text-red-400"
                    >
                      <Trash2 size={14} aria-hidden />
                    </button>
                  </div>

                  {expanded ? (
                    <div className="mt-3 rounded-xl border border-line bg-sunk/60 p-3">
                      {!server.tools.length ? (
                        <p className="text-[12px] text-mute">{tr(lang, "暂无已发现工具", "No discovered tools")}</p>
                      ) : (
                        <ul className="space-y-1.5">
                          {server.tools.map((tool) => (
                            <li key={tool.name} className="flex items-start gap-2 rounded-lg bg-card px-2.5 py-2 text-[12px]">
                              <Wrench size={13} aria-hidden className="mt-0.5 shrink-0 text-mute" />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <code className="font-mono text-[12px] font-medium text-ink">{tool.name}</code>
                                  {tool.readOnly ? (
                                    <span className="rounded bg-sunk px-1.5 py-0.5 text-[10.5px] text-mute">{tr(lang, "只读", "Read-only")}</span>
                                  ) : null}
                                  {tool.destructive ? (
                                    <span className="rounded bg-red-500/10 px-1.5 py-0.5 text-[10.5px] text-red-600 dark:text-red-400">{tr(lang, "高危", "Destructive")}</span>
                                  ) : null}
                                </div>
                                {tool.description ? (
                                  <p className="mt-0.5 text-mute">{tool.description}</p>
                                ) : null}
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Add / Edit MCP form modal */}
      {formOpen ? (
        <div role="dialog" aria-modal="true" aria-label={editingServer ? tr(lang, "编辑 MCP 服务", "Edit MCP server") : tr(lang, "添加 MCP 服务", "Add MCP server")} className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <form onSubmit={(e) => void handleSaveForm(e)} className="thin-scroll max-h-[85vh] w-full max-w-lg space-y-3 overflow-y-auto rounded-2xl border border-line bg-card p-5 shadow-pop">
            <div className="flex items-center justify-between">
              <h3 className="text-[15px] font-semibold text-ink">
                {editingServer ? tr(lang, "编辑 MCP 服务", "Edit MCP server") : tr(lang, "添加 MCP 服务", "Add MCP server")}
              </h3>
              <button type="button" aria-label={tr(lang, "关闭", "Close")} onClick={() => setFormOpen(false)} className="rounded-lg p-1 text-mute hover:bg-hover hover:text-ink">
                <X size={16} aria-hidden />
              </button>
            </div>

            <div className="space-y-2.5">
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-soft">{tr(lang, "名称", "Name")}</span>
                <input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="filesystem"
                  className="h-9 w-full rounded-xl border border-line bg-sunk px-3 text-[13px] text-ink outline-none"
                />
              </label>

              <div className="grid grid-cols-2 gap-2.5">
                <label className="block space-y-1">
                  <span className="text-[12px] font-medium text-soft">{tr(lang, "传输方式", "Transport")}</span>
                  <select
                    value={transport}
                    onChange={(e) => setTransport(e.target.value as McpTransportKind)}
                    className="h-9 w-full rounded-xl border border-line bg-sunk px-3 text-[13px] text-ink outline-none"
                  >
                    <option value="stdio">STDIO</option>
                    <option value="http">HTTP</option>
                  </select>
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] font-medium text-soft">{tr(lang, "审批策略", "Approval")}</span>
                  <select
                    value={approvalMode}
                    onChange={(e) => setApprovalMode(e.target.value as McpApprovalMode)}
                    className="h-9 w-full rounded-xl border border-line bg-sunk px-3 text-[13px] text-ink outline-none"
                  >
                    <option value="writes">{tr(lang, "仅写操作询问", "Prompt on writes")}</option>
                    <option value="approve">{tr(lang, "自动允许", "Auto-approve")}</option>
                    <option value="prompt">{tr(lang, "每次询问", "Always prompt")}</option>
                  </select>
                </label>
              </div>

              {transport === "stdio" ? (
                <>
                  <label className="block space-y-1">
                    <span className="text-[12px] font-medium text-soft">{tr(lang, "命令", "Command")}</span>
                    <input
                      required
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                      placeholder="npx"
                      className="h-9 w-full rounded-xl border border-line bg-sunk px-3 font-mono text-[13px] text-ink outline-none"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[12px] font-medium text-soft">{tr(lang, "参数（空格分隔）", "Args (space separated)")}</span>
                    <input
                      value={argsText}
                      onChange={(e) => setArgsText(e.target.value)}
                      placeholder="-y @modelcontextprotocol/server-filesystem ."
                      className="h-9 w-full rounded-xl border border-line bg-sunk px-3 font-mono text-[13px] text-ink outline-none"
                    />
                  </label>
                  <KvEditor
                    title={tr(lang, "环境变量", "Environment")}
                    rows={envRows}
                    onChange={setEnvRows}
                    addLabel={tr(lang, "添加变量", "Add env")}
                    keyPlaceholder="KEY"
                    valuePlaceholder="VALUE"
                  />
                </>
              ) : (
                <>
                  <label className="block space-y-1">
                    <span className="text-[12px] font-medium text-soft">URL</span>
                    <input
                      required
                      type="url"
                      value={url}
                      onChange={(e) => setUrl(e.target.value)}
                      placeholder="https://example.com/mcp"
                      className="h-9 w-full rounded-xl border border-line bg-sunk px-3 font-mono text-[13px] text-ink outline-none"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[12px] font-medium text-soft">Bearer Token</span>
                    <input
                      type="password"
                      value={bearerToken}
                      onChange={(e) => setBearerToken(e.target.value)}
                      placeholder={editingServer?.hasBearerToken ? MASKED_SECRET : ""}
                      className="h-9 w-full rounded-xl border border-line bg-sunk px-3 font-mono text-[13px] text-ink outline-none"
                    />
                  </label>
                  <KvEditor
                    title={tr(lang, "请求头", "Headers")}
                    rows={headerRows}
                    onChange={setHeaderRows}
                    addLabel={tr(lang, "添加请求头", "Add header")}
                    keyPlaceholder="Header-Name"
                    valuePlaceholder="Value"
                  />
                </>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setFormOpen(false)} className="h-9 rounded-xl border border-line px-3.5 text-[13px] text-soft hover:bg-hover">
                {tr(lang, "取消", "Cancel")}
              </button>
              <button type="submit" disabled={busyKey === "save-form"} className="h-9 rounded-xl bg-accent px-4 text-[13px] font-medium text-white hover:opacity-90 disabled:opacity-45">
                {tr(lang, "保存", "Save")}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* Paste JSON modal */}
      {jsonModalOpen ? (
        <div role="dialog" aria-modal="true" aria-label={tr(lang, "粘贴 JSON 导入 MCP", "Import MCP from JSON")} className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <form onSubmit={(e) => void handleImportJson(e)} className="w-full max-w-lg space-y-3 rounded-2xl border border-line bg-card p-5 shadow-pop">
            <div className="flex items-center justify-between">
              <h3 className="text-[15px] font-semibold text-ink">{tr(lang, "粘贴 JSON 导入", "Import from JSON")}</h3>
              <button type="button" aria-label={tr(lang, "关闭", "Close")} onClick={() => setJsonModalOpen(false)} className="rounded-lg p-1 text-mute hover:bg-hover hover:text-ink">
                <X size={16} aria-hidden />
              </button>
            </div>
            <label className="block space-y-1">
              <span className="text-[12px] font-medium text-soft">JSON</span>
              <textarea
                required
                rows={9}
                value={jsonText}
                onChange={(e) => setJsonText(e.target.value)}
                placeholder={'{\n  "mcpServers": {\n    "demo": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-memory"]\n    }\n  }\n}'}
                className="w-full rounded-xl border border-line bg-sunk p-3 font-mono text-[12.5px] text-ink outline-none"
              />
            </label>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setJsonModalOpen(false)} className="h-9 rounded-xl border border-line px-3.5 text-[13px] text-soft hover:bg-hover">
                {tr(lang, "取消", "Cancel")}
              </button>
              <button type="submit" disabled={busyKey === "import-json" || !jsonText.trim()} className="h-9 rounded-xl bg-accent px-4 text-[13px] font-medium text-white hover:opacity-90 disabled:opacity-45">
                {tr(lang, "导入", "Import")}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  )
}
