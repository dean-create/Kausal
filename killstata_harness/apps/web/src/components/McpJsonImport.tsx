import { X } from "lucide-react"
import { useEffect, useRef, type FormEvent } from "react"
import { useModalFocus } from "../focus"
import { tr } from "../prefs"

export type McpJsonImportProps = {
  open: boolean
  lang: "zh" | "en"
  busy: boolean
  conflict: boolean
  error?: string
  jsonText: string
  onJsonTextChange: (v: string) => void
  onSubmit: (e: FormEvent) => void
  onClose: () => void
  onRefreshConflict: () => void
}

function McpJsonImportDialog(p: Omit<McpJsonImportProps, "open">) {
  const { lang } = p
  const box = useRef<HTMLFormElement>(null)
  useModalFocus(box, p.onClose)
  useEffect(() => {
    box.current?.querySelector<HTMLElement>("textarea:not([disabled]),input:not([disabled]),button:not([disabled])")?.focus()
  }, [])
  return (
    <div role="dialog" aria-modal="true" aria-label={tr(lang, "粘贴 JSON 导入 MCP", "Import MCP from JSON")} className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button type="button" aria-label={tr(lang, "关闭", "Close")} tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={p.onClose} />
      <form ref={box} onSubmit={p.onSubmit} className="rise relative w-full max-w-lg space-y-3 rounded-2xl border border-line bg-card p-5 shadow-pop">
        <div className="flex items-center justify-between">
          <h3 className="text-[15px] font-semibold text-ink">{tr(lang, "粘贴 JSON 导入", "Import from JSON")}</h3>
          <button type="button" aria-label={tr(lang, "关闭", "Close")} onClick={p.onClose} className="rounded-lg p-1 text-mute hover:bg-hover hover:text-ink">
            <X size={16} aria-hidden />
          </button>
        </div>
        {p.error ? (
          <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-[12px] text-danger break-words">{p.error}</p>
        ) : null}
        {p.conflict && (
          <div role="alert" className="flex items-center justify-between gap-2 rounded-xl border border-warn/40 bg-warn/10 px-3 py-2 text-[12px] text-warn">
            <span>{tr(lang, "内容已被其他窗口更新，请先刷新再保存。", "Updated in another tab. Refresh before saving.")}</span>
            <button type="button" onClick={p.onRefreshConflict} className="shrink-0 rounded-lg border border-warn/40 px-2.5 py-1 text-[12px] font-medium text-warn hover:bg-warn/15">
              {tr(lang, "刷新", "Refresh")}
            </button>
          </div>
        )}
        <label className="block space-y-1">
          <span className="text-[12px] font-medium text-soft">JSON</span>
          <textarea
            required
            rows={9}
            value={p.jsonText}
            onChange={(e) => p.onJsonTextChange(e.target.value)}
            placeholder={'{\n  "mcpServers": {\n    "demo": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-memory"]\n    }\n  }\n}'}
            className="w-full rounded-xl border border-line bg-sunk p-3 font-mono text-[12.5px] text-ink outline-none"
          />
        </label>
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={p.onClose} className="h-9 rounded-xl border border-line px-3.5 text-[13px] text-soft hover:bg-hover">
            {tr(lang, "取消", "Cancel")}
          </button>
          <button type="submit" disabled={p.busy || !p.jsonText.trim()} className="h-9 rounded-xl bg-accent px-4 text-[13px] font-medium text-accent-ink hover:opacity-90 disabled:opacity-45">
            {tr(lang, "导入", "Import")}
          </button>
        </div>
      </form>
    </div>
  )
}

export function McpJsonImport(p: McpJsonImportProps) {
  if (!p.open) return null
  return <McpJsonImportDialog {...p} />
}
