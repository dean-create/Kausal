import { Lock, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import type { McpImportLocalSummary, McpLocalSourceId, McpLocalSourceSummary } from "../../../../packages/contract/src"
import { api } from "../api"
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

export function formatLocalImportResult(summary: McpImportLocalSummary, lang: "zh" | "en"): string {
  const imported = summary.importedIds.length
  const existsSkipped = summary.skipped.filter((s) => s.reason === "already_exists").length
  const reservedSkipped = summary.skipped.filter((s) => s.reason === "reserved").length
  const invalidSkipped = summary.skipped.filter((s) => s.reason === "invalid").length
  const skipPartsZh: string[] = []
  const skipPartsEn: string[] = []
  if (existsSkipped > 0) {
    skipPartsZh.push(`${existsSkipped} 项同名`)
    skipPartsEn.push(`${existsSkipped} existing`)
  }
  if (reservedSkipped > 0) {
    skipPartsZh.push(`${reservedSkipped} 项保留`)
    skipPartsEn.push(`${reservedSkipped} reserved`)
  }
  if (invalidSkipped > 0) {
    skipPartsZh.push(`${invalidSkipped} 项无效`)
    skipPartsEn.push(`${invalidSkipped} invalid`)
  }
  if (imported > 0) {
    if (!skipPartsZh.length) return tr(lang, `已导入 ${imported} 项`, `Imported ${imported}`)
    return tr(lang, `已导入 ${imported} 项，跳过 ${skipPartsZh.join("、")}`, `Imported ${imported}, skipped ${skipPartsEn.join(", ")}`)
  }
  if (!skipPartsZh.length) return tr(lang, "未导入新项", "No new servers imported")
  return tr(lang, `未导入新项，跳过 ${skipPartsZh.join("、")}`, `No new servers imported, skipped ${skipPartsEn.join(", ")}`)
}

function importableIdsOf(src: McpLocalSourceSummary | undefined): string[] {
  if (!src) return []
  return src.servers.filter((s) => !s.alreadyExists && !s.reserved).map((s) => s.id)
}

function pickInitialSourceId(sources: McpLocalSourceSummary[]): McpLocalSourceId {
  const withImportable = sources.find((s) => importableIdsOf(s).length > 0)
  if (withImportable) return withImportable.sourceId
  const withAny = sources.find((s) => s.servers.length > 0)
  if (withAny) return withAny.sourceId
  return sources[0]?.sourceId ?? "claude_desktop"
}

export type McpLocalImportProps = {
  open: boolean
  lang: "zh" | "en"
  busy: boolean
  conflict: boolean
  error?: string
  /** 可选外部预填来源（供单测控制）；省略时弹窗打开才按需触发 GET /api/mcp/local-sources。 */
  sources?: McpLocalSourceSummary[]
  loading?: boolean
  onRevisionSync?: (rev: number) => void
  onImport: (sourceId: McpLocalSourceId, serverIds: string[]) => void
  onClose: () => void
  onRefreshConflict: () => void
}

function McpLocalImportDialog(p: Omit<McpLocalImportProps, "open">) {
  const { lang } = p
  const controlled = p.sources !== undefined
  const overlayRef = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const onRevisionSyncRef = useRef(p.onRevisionSync)
  onRevisionSyncRef.current = p.onRevisionSync
  const [fetchedSources, setFetchedSources] = useState<McpLocalSourceSummary[]>([])
  const [fetching, setFetching] = useState(!controlled)
  const [fetchError, setFetchError] = useState("")
  const sources = p.sources ?? fetchedSources
  const loading = p.loading ?? fetching
  const displayError = p.error || fetchError

  const [activeSourceId, setActiveSourceId] = useState<McpLocalSourceId>(() => pickInitialSourceId(sources))
  const [selectedIds, setSelectedIds] = useState<string[]>(() => importableIdsOf(sources.find((s) => s.sourceId === pickInitialSourceId(sources))))

  useModalFocus(box, p.onClose)

  useEffect(() => {
    box.current?.querySelector<HTMLElement>("button:not([disabled]),input:not([disabled])")?.focus()
  }, [])

  useEffect(() => {
    if (controlled) return
    const ctrl = new AbortController()
    setFetching(true)
    setFetchError("")
    void api.mcpLocalSources(ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted) {
          setFetchedSources(res.sources)
          if (res.revision !== undefined) onRevisionSyncRef.current?.(res.revision)
          setFetching(false)
        }
      })
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) {
          setFetchError(e instanceof Error ? e.message : String(e))
          setFetching(false)
        }
      })
    return () => ctrl.abort()
  }, [controlled])

  // 打开弹窗时将同级背景节点标为 inert，避免键盘或读屏焦点落到遮罩背后。
  useEffect(() => {
    const dialog = overlayRef.current
    const parent = dialog?.parentElement
    if (!dialog || !parent) return
    const prev: Array<{ el: HTMLElement; inert: boolean }> = []
    for (const child of Array.from(parent.children)) {
      if (child === dialog || !(child instanceof HTMLElement)) continue
      prev.push({ el: child, inert: child.inert })
      child.inert = true
    }
    return () => {
      for (const item of prev) item.el.inert = item.inert
    }
  }, [])

  useEffect(() => {
    if (loading || !sources.length) return
    const nextId = pickInitialSourceId(sources)
    setActiveSourceId(nextId)
    setSelectedIds(importableIdsOf(sources.find((s) => s.sourceId === nextId)))
  }, [loading, sources])

  const activeSource = useMemo(
    () => sources.find((s) => s.sourceId === activeSourceId) ?? sources[0],
    [sources, activeSourceId],
  )
  const importableIds = useMemo(() => importableIdsOf(activeSource), [activeSource])
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const hasAnyServer = useMemo(() => sources.some((s) => s.servers.length > 0), [sources])

  const selectSource = (id: McpLocalSourceId) => {
    setActiveSourceId(id)
    setSelectedIds(importableIdsOf(sources.find((s) => s.sourceId === id)))
  }

  const toggleId = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const allSelected = importableIds.length > 0 && importableIds.every((id) => selectedSet.has(id))
  const toggleAll = () => setSelectedIds(allSelected ? [] : importableIds)

  return (
    <div
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label={tr(lang, "从本机导入 MCP", "Import MCP from local clients")}
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4"
    >
      <button type="button" aria-label={tr(lang, "关闭", "Close")} tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={p.onClose} />
      <div ref={box} className="rise relative flex max-h-[85vh] w-full max-w-lg flex-col gap-3 overflow-hidden rounded-2xl border border-line bg-card p-4 shadow-pop sm:p-5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[15px] font-semibold text-ink">{tr(lang, "从本机导入", "Import from local")}</h3>
          <button type="button" aria-label={tr(lang, "关闭", "Close")} onClick={p.onClose} className="rounded-lg p-1 text-mute hover:bg-hover hover:text-ink">
            <X size={16} aria-hidden />
          </button>
        </div>

        {displayError ? (
          <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-[12px] text-danger break-words">{displayError}</p>
        ) : null}

        {p.conflict ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-warn-soft px-3 py-2 text-[12px] text-warn">
            <span>{tr(lang, "内容已被其他窗口更新，请刷新后重试", "Updated in another window. Refresh and try again.")}</span>
            <button type="button" onClick={p.onRefreshConflict} className="shrink-0 rounded-lg border border-warn/40 bg-card px-2.5 py-0.5 text-[12px] font-medium text-ink hover:bg-hover">
              {tr(lang, "刷新", "Refresh")}
            </button>
          </div>
        ) : null}

        {loading ? (
          <p className="py-8 text-center text-[13px] text-mute">{tr(lang, "正在检测本机配置…", "Detecting local configs…")}</p>
        ) : (
          <>
            {sources.length > 0 ? (
              <div role="tablist" aria-label={tr(lang, "本机来源", "Local sources")} className="flex flex-wrap gap-1.5">
                {sources.map((src) => {
                  const count = importableIdsOf(src).length
                  const active = activeSource?.sourceId === src.sourceId
                  return (
                    <button
                      key={src.sourceId}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => selectSource(src.sourceId)}
                      className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[12.5px] transition-colors ${
                        active
                          ? "border-accent/50 bg-sunk font-medium text-ink"
                          : count > 0
                            ? "border-line bg-card text-ink hover:bg-hover"
                            : "border-line/70 bg-card text-mute hover:bg-hover hover:text-soft"
                      }`}
                    >
                      <span>{src.label}</span>
                      {count > 0 ? (
                        <span className="rounded-md bg-accent/15 px-1.5 py-0.25 font-mono text-[11px] font-medium text-ink">
                          {count}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            ) : null}

            {!hasAnyServer ? (
              <p className="py-7 text-center text-[13px] text-mute">
                {tr(lang, "未检测到可导入的本机配置", "No importable local configs found")}
              </p>
            ) : !activeSource?.servers.length ? (
              <p className="py-7 text-center text-[13px] text-mute">
                {tr(lang, "未检测到配置项", "No servers found")}
              </p>
            ) : (
              <div role="tabpanel" className="min-h-0 flex-1 space-y-2">
                {importableIds.length > 1 ? (
                  <div className="flex items-center justify-between px-1 text-[12px] text-soft">
                    <label className="inline-flex cursor-pointer items-center gap-2">
                      <input type="checkbox" checked={allSelected} onChange={toggleAll} className="size-3.5 rounded accent-accent" />
                      <span>{tr(lang, "全选", "Select all")}</span>
                    </label>
                    <span className="font-mono text-mute">{selectedIds.length}/{importableIds.length}</span>
                  </div>
                ) : null}
                <div className="thin-scroll max-h-64 space-y-1.5 overflow-y-auto pr-0.5">
                  {activeSource.servers.map((srv) => {
                    const disabled = srv.alreadyExists || srv.reserved
                    const checked = !disabled && selectedSet.has(srv.id)
                    return (
                      <label
                        key={srv.id}
                        className={`flex items-start gap-2.5 rounded-xl border border-line px-3 py-2.5 transition-colors ${
                          disabled ? "bg-sunk/50 opacity-75" : "cursor-pointer bg-card hover:bg-hover/60"
                        }`}
                      >
                        <input
                          type="checkbox"
                          disabled={disabled}
                          checked={checked}
                          onChange={() => toggleId(srv.id)}
                          aria-label={srv.id}
                          className="mt-0.5 size-4 shrink-0 rounded accent-accent disabled:opacity-40"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-1.5">
                            <span className={`truncate font-mono text-[13px] font-medium ${disabled ? "text-mute" : "text-ink"}`}>{srv.id}</span>
                            <span className="rounded-md bg-sunk px-1.5 py-0.5 font-mono text-[10.5px] uppercase text-mute ring-1 ring-line/70">
                              {srv.transport === "stdio" ? "STDIO" : "HTTP"}
                            </span>
                            {srv.alreadyExists ? (
                              <span className="rounded-md bg-sunk px-1.5 py-0.5 text-[10.5px] text-mute">{tr(lang, "已存在", "Exists")}</span>
                            ) : srv.reserved ? (
                              <span className="rounded-md bg-sunk px-1.5 py-0.5 text-[10.5px] text-mute">{tr(lang, "内置保留", "Reserved")}</span>
                            ) : null}
                            {srv.hasSecretEnvOrHeaders ? (
                              <Lock size={11} aria-hidden className="shrink-0 text-mute" />
                            ) : null}
                          </span>
                          {srv.summary ? (
                            <span className="mt-0.5 block truncate font-mono text-[12px] text-mute">{srv.summary}</span>
                          ) : null}
                        </span>
                      </label>
                    )
                  })}
                </div>
              </div>
            )}
          </>
        )}

        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <button type="button" onClick={p.onClose} className="h-9 rounded-xl border border-line px-3.5 text-[13px] text-soft hover:bg-hover">
            {tr(lang, "取消", "Cancel")}
          </button>
          <button
            type="button"
            disabled={p.busy || loading || !activeSource || selectedIds.length === 0}
            onClick={() => activeSource && p.onImport(activeSource.sourceId, selectedIds)}
            className="h-9 rounded-xl bg-accent px-4 text-[13px] font-medium text-accent-ink hover:opacity-90 disabled:opacity-45"
          >
            {selectedIds.length > 0
              ? tr(lang, `导入（${selectedIds.length}）`, `Import (${selectedIds.length})`)
              : tr(lang, "导入", "Import")}
          </button>
        </div>
      </div>
    </div>
  )
}

export function McpLocalImport(p: McpLocalImportProps) {
  if (!p.open) return null
  return <McpLocalImportDialog {...p} />
}

