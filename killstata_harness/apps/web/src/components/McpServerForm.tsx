import { X } from "lucide-react"
import { useEffect, useRef, type FormEvent } from "react"
import type {
  McpApprovalMode,
  McpServerUpsertRequest,
  McpServerView,
  McpTransportKind,
} from "../../../../packages/contract/src"
import { useModalFocus } from "../focus"
import { tr } from "../prefs"

export const MASKED_SECRET = "••••••••"

export type KvRow = { key: string; value: string }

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

export type McpServerFormProps = {
  open: boolean
  lang: "zh" | "en"
  editingServer: McpServerView | null
  busy: boolean
  conflict: boolean
  error?: string
  name: string
  onNameChange: (v: string) => void
  transport: McpTransportKind
  onTransportChange: (v: McpTransportKind) => void
  approvalMode: McpApprovalMode
  onApprovalModeChange: (v: McpApprovalMode) => void
  command: string
  onCommandChange: (v: string) => void
  argsText: string
  onArgsTextChange: (v: string) => void
  envRows: KvRow[]
  onEnvRowsChange: (v: KvRow[]) => void
  url: string
  onUrlChange: (v: string) => void
  bearerToken: string
  onBearerTokenChange: (v: string) => void
  headerRows: KvRow[]
  onHeaderRowsChange: (v: KvRow[]) => void
  onSubmit: (e: FormEvent) => void
  onClose: () => void
  onRefreshConflict: () => void
}

function McpServerFormDialog(p: Omit<McpServerFormProps, "open">) {
  const { lang } = p
  const box = useRef<HTMLFormElement>(null)
  useModalFocus(box, p.onClose)
  useEffect(() => {
    box.current?.querySelector<HTMLElement>("input:not([disabled]),select:not([disabled]),textarea:not([disabled]),button:not([disabled])")?.focus()
  }, [])
  const title = p.editingServer
    ? tr(lang, "编辑 MCP 服务", "Edit MCP server")
    : tr(lang, "添加 MCP 服务", "Add MCP server")

  return (
    <div role="dialog" aria-modal="true" aria-label={title} className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button type="button" aria-label={tr(lang, "关闭", "Close")} tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={p.onClose} />
      <form ref={box} onSubmit={p.onSubmit} className="rise thin-scroll relative max-h-[85vh] w-full max-w-lg space-y-3 overflow-y-auto rounded-2xl border border-line bg-card p-5 shadow-pop">
        <div className="flex items-center justify-between">
          <h3 className="text-[15px] font-semibold text-ink">{title}</h3>
          <button type="button" aria-label={tr(lang, "关闭", "Close")} onClick={p.onClose} className="rounded-lg p-1 text-mute hover:bg-hover hover:text-ink">
            <X size={16} aria-hidden />
          </button>
        </div>
        {p.error ? (
          <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-[12px] text-danger break-words">{p.error}</p>
        ) : null}

        <div className="space-y-2.5">
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-soft">{tr(lang, "名称", "Name")}</span>
            <input
              required
              value={p.name}
              onChange={(e) => p.onNameChange(e.target.value)}
              placeholder="filesystem"
              className="h-9 w-full rounded-xl border border-line bg-sunk px-3 text-[13px] text-ink outline-none"
            />
          </label>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="block space-y-1">
              <span className="text-[12px] font-medium text-soft">{tr(lang, "传输方式", "Transport")}</span>
              <select
                value={p.transport}
                onChange={(e) => p.onTransportChange(e.target.value as McpTransportKind)}
                className="h-9 w-full rounded-xl border border-line bg-sunk px-3 text-[13px] text-ink outline-none"
              >
                <option value="stdio">STDIO</option>
                <option value="http">HTTP</option>
              </select>
            </label>
            <label className="block space-y-1">
              <span className="text-[12px] font-medium text-soft">{tr(lang, "审批策略", "Approval")}</span>
              <select
                value={p.approvalMode}
                onChange={(e) => p.onApprovalModeChange(e.target.value as McpApprovalMode)}
                className="h-9 w-full rounded-xl border border-line bg-sunk px-3 text-[13px] text-ink outline-none"
              >
                <option value="writes">{tr(lang, "仅写操作询问", "Prompt on writes")}</option>
                <option value="approve">{tr(lang, "自动允许", "Auto-approve")}</option>
                <option value="prompt">{tr(lang, "每次询问", "Always prompt")}</option>
              </select>
            </label>
          </div>

          {p.transport === "stdio" ? (
            <>
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-soft">{tr(lang, "命令", "Command")}</span>
                <input
                  required
                  value={p.command}
                  onChange={(e) => p.onCommandChange(e.target.value)}
                  placeholder="npx"
                  className="h-9 w-full rounded-xl border border-line bg-sunk px-3 font-mono text-[13px] text-ink outline-none"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-soft">{tr(lang, "参数（空格分隔）", "Args (space separated)")}</span>
                <input
                  value={p.argsText}
                  onChange={(e) => p.onArgsTextChange(e.target.value)}
                  placeholder="-y @modelcontextprotocol/server-filesystem ."
                  className="h-9 w-full rounded-xl border border-line bg-sunk px-3 font-mono text-[13px] text-ink outline-none"
                />
              </label>
              <KvEditor
                title={tr(lang, "环境变量", "Environment")}
                rows={p.envRows}
                onChange={p.onEnvRowsChange}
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
                  value={p.url}
                  onChange={(e) => p.onUrlChange(e.target.value)}
                  placeholder="https://example.com/mcp"
                  className="h-9 w-full rounded-xl border border-line bg-sunk px-3 font-mono text-[13px] text-ink outline-none"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-soft">Bearer Token</span>
                <input
                  type="password"
                  value={p.bearerToken}
                  onChange={(e) => p.onBearerTokenChange(e.target.value)}
                  placeholder={p.editingServer?.hasBearerToken ? MASKED_SECRET : ""}
                  className="h-9 w-full rounded-xl border border-line bg-sunk px-3 font-mono text-[13px] text-ink outline-none"
                />
              </label>
              <KvEditor
                title={tr(lang, "请求头", "Headers")}
                rows={p.headerRows}
                onChange={p.onHeaderRowsChange}
                addLabel={tr(lang, "添加请求头", "Add header")}
                keyPlaceholder="Header-Name"
                valuePlaceholder="Value"
              />
            </>
          )}
        </div>

        {p.conflict ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-warn-soft px-3 py-2 text-[12.5px] text-warn">
            <span>{tr(lang, "内容已在其他窗口更新，请刷新后重试", "Updated in another window. Refresh and try again.")}</span>
            <button
              type="button"
              onClick={p.onRefreshConflict}
              className="shrink-0 rounded-lg border border-warn/40 bg-card px-2.5 py-0.5 text-xs font-medium text-ink hover:bg-hover"
            >
              {tr(lang, "刷新", "Refresh")}
            </button>
          </div>
        ) : null}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={p.onClose} className="h-9 rounded-xl border border-line px-3.5 text-[13px] text-soft hover:bg-hover">
            {tr(lang, "取消", "Cancel")}
          </button>
          <button type="submit" disabled={p.busy} className="h-9 rounded-xl bg-accent px-4 text-[13px] font-medium text-accent-ink hover:opacity-90 disabled:opacity-45">
            {tr(lang, "保存", "Save")}
          </button>
        </div>
      </form>
    </div>
  )
}

export function McpServerForm(p: McpServerFormProps) {
  if (!p.open) return null
  return <McpServerFormDialog {...p} />
}
