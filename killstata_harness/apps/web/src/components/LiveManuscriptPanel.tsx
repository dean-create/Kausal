import { ChevronDown, ChevronRight, Download, RefreshCw } from "lucide-react"
import { useEffect, useRef, useState, type ChangeEvent } from "react"

export type ManuscriptFormat = "md" | "tex" | "docx"

export type ManuscriptChangeKind =
  | "numeric"
  | "significance_flip"
  | "sign_flip"
  | "direction"
  | "table"
  | "meta"

export type ManuscriptAuditChange = {
  key: string
  label: string
  oldValue: string
  newValue: string
  kind: ManuscriptChangeKind
  occurrences: number
}

export type ManuscriptRefreshAudit = {
  totalUpdated: number
  unchangedCount: number
  missingKeys: string[]
  oldPackageSha256?: string | null
  newPackageSha256?: string | null
  hasSignFlip: boolean
  hasSignificanceFlip: boolean
  changes: ManuscriptAuditChange[]
}

export type LiveManuscriptPanelProps = {
  deliveryId: string
  packageSha256?: string
  initialAudit?: ManuscriptRefreshAudit | null
  defaultOpen?: boolean
  onExport: (fmt: ManuscriptFormat) => Promise<void>
  onRefresh: (file: File, fmt: ManuscriptFormat) => Promise<ManuscriptRefreshAudit>
}

const FORMAT_BUTTONS: ReadonlyArray<{ fmt: ManuscriptFormat; label: string }> = [
  { fmt: "md", label: "Markdown" },
  { fmt: "tex", label: "LaTeX" },
  { fmt: "docx", label: "Word" },
]

function detectFormat(filename: string): ManuscriptFormat | null {
  const lower = filename.trim().toLowerCase()
  if (lower.endsWith(".md")) return "md"
  if (lower.endsWith(".tex")) return "tex"
  if (lower.endsWith(".docx")) return "docx"
  return null
}

function shortHash(value: string | null | undefined): string {
  if (!value) return ""
  return value.trim().slice(0, 8)
}

const HEX_HASH_RE = /^[0-9a-f]{24,64}$/i
function formatAuditValue(c: ManuscriptAuditChange, side: "old" | "new"): string {
  const raw = (side === "old" ? c.oldValue : c.newValue) ?? ""
  if (c.kind === "table" || c.key.startsWith("table.")) {
    return raw ? (side === "old" ? "原回归表" : "已更新") : "—"
  }
  const trimmed = raw.trim()
  if (HEX_HASH_RE.test(trimmed)) return `${trimmed.slice(0, 10)}…`
  return raw || "—"
}

function splitAuditLabel(raw: string): { prefix: string | null; tail: string } {
  const idx = raw.indexOf(" · ")
  if (idx <= 0 || idx + 3 >= raw.length) return { prefix: null, tail: raw }
  return { prefix: raw.slice(0, idx), tail: raw.slice(idx + 3) }
}

function findSharedAuditPrefix(changes: ManuscriptAuditChange[]): string | null {
  let shared: string | null = null
  let count = 0
  for (const c of changes) {
    const { prefix } = splitAuditLabel(c.label || c.key)
    if (!prefix) continue
    if (shared === null) shared = prefix
    else if (shared !== prefix) return null
    count += 1
  }
  return count >= 2 ? shared : null
}

export function LiveManuscriptPanel({
  deliveryId,
  packageSha256,
  initialAudit,
  defaultOpen = true,
  onExport,
  onRefresh,
}: LiveManuscriptPanelProps) {
  const [open, setOpen] = useState(defaultOpen)
  const [audit, setAudit] = useState<ManuscriptRefreshAudit | null>(initialAudit ?? null)
  const [exporting, setExporting] = useState<ManuscriptFormat | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState("")
  const fileInputRef = useRef<HTMLInputElement>(null)
  const activeDeliveryRef = useRef(deliveryId)

  useEffect(() => {
    activeDeliveryRef.current = deliveryId
    setExporting(null)
    setRefreshing(false)
    setError("")
    setAudit(initialAudit ?? null)
  }, [deliveryId, initialAudit])

  const handleExport = async (fmt: ManuscriptFormat) => {
    if (exporting !== null || refreshing) return
    const reqDelivery = deliveryId
    setError("")
    setExporting(fmt)
    try {
      await onExport(fmt)
    } catch (e: unknown) {
      if (activeDeliveryRef.current === reqDelivery) {
        setError(e instanceof Error ? e.message : "导出草稿失败")
      }
    } finally {
      if (activeDeliveryRef.current === reqDelivery) setExporting(null)
    }
  }

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ""
    if (!file || refreshing) return
    const fmt = detectFormat(file.name)
    if (!fmt) {
      setError("仅支持 .md、.tex 或 .docx 草稿文件。")
      return
    }
    const reqDelivery = deliveryId
    setError("")
    setRefreshing(true)
    try {
      const next = await onRefresh(file, fmt)
      if (activeDeliveryRef.current === reqDelivery) {
        setAudit(next)
        setOpen(true)
      }
    } catch (err: unknown) {
      if (activeDeliveryRef.current === reqDelivery) {
        setError(err instanceof Error ? err.message : "刷新草稿失败")
      }
    } finally {
      if (activeDeliveryRef.current === reqDelivery) setRefreshing(false)
    }
  }

  const hasSignFlip = Boolean(audit?.hasSignFlip || audit?.changes.some((c) => c.kind === "sign_flip"))
  const hasSigFlip = Boolean(audit?.hasSignificanceFlip || audit?.changes.some((c) => c.kind === "significance_flip"))
  const busy = exporting !== null || refreshing
  const pkgShort = shortHash(packageSha256)

  return (
    <section aria-label="活论文草稿" data-delivery-id={deliveryId} className="min-w-0 max-w-full rounded-xl border border-line bg-card p-3 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="inline-flex min-w-0 items-center gap-1.5 text-left text-xs font-semibold text-ink hover:text-accent"
        >
          {open ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
          <span>活论文草稿</span>
          {pkgShort ? <span className="num font-mono text-[11px] font-normal text-mute">{pkgShort}</span> : null}
        </button>
        {audit && !open ? (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="num rounded bg-ok-soft px-1.5 py-px font-medium text-ok">已更新 {audit.totalUpdated}</span>
            {hasSignFlip ? <span className="rounded bg-danger-soft px-1.5 py-px font-medium text-danger">符号反转</span> : null}
            {hasSigFlip ? <span className="rounded bg-warn-soft px-1.5 py-px font-medium text-warn">显著性变化</span> : null}
          </div>
        ) : null}
      </div>

      {open ? (
        <div className="mt-2.5 space-y-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {FORMAT_BUTTONS.map(({ fmt, label }) => (
              <button
                key={fmt}
                type="button"
                disabled={busy}
                onClick={() => void handleExport(fmt)}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-sunk px-2.5 text-[11px] font-medium text-ink hover:bg-hover disabled:opacity-45"
              >
                <Download size={11} aria-hidden />
                <span>{exporting === fmt ? "导出中…" : label}</span>
              </button>
            ))}

            <input
              ref={fileInputRef}
              type="file"
              accept=".md,.tex,.docx"
              aria-label="选择旧草稿文件"
              onChange={(e) => void handleFileChange(e)}
              className="hidden"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2.5 text-[11px] font-medium text-accent-ink hover:opacity-90 disabled:opacity-45"
            >
              <RefreshCw size={11} aria-hidden className={refreshing ? "spin" : undefined} />
              <span>{refreshing ? "刷新中…" : "上传旧草稿刷新"}</span>
            </button>
          </div>

          {error ? <p role="alert" className="text-xs text-danger">{error}</p> : null}

          {audit ? (
            <div data-testid="manuscript-audit" className="space-y-2 rounded-lg border border-line bg-sunk/40 p-2.5">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="font-semibold text-ink">变动审计单</span>
                  <span className="num rounded bg-ok-soft px-1.5 py-0.5 font-medium text-ok">
                    已更新 {audit.totalUpdated} 处
                  </span>
                  <span className="num rounded border border-line bg-card px-1.5 py-0.5 text-soft">
                    未变 {audit.unchangedCount} 处
                  </span>
                  {hasSignFlip ? (
                    <span className="rounded bg-danger-soft px-1.5 py-0.5 font-medium text-danger">符号反转</span>
                  ) : null}
                  {hasSigFlip ? (
                    <span className="rounded bg-warn-soft px-1.5 py-0.5 font-medium text-warn">显著性变化</span>
                  ) : null}
                </div>
                {shortHash(audit.oldPackageSha256) && shortHash(audit.newPackageSha256) && audit.oldPackageSha256 !== audit.newPackageSha256 ? (
                  <span className="num font-mono text-[10.5px] text-mute">
                    {shortHash(audit.oldPackageSha256)} → {shortHash(audit.newPackageSha256)}
                  </span>
                ) : null}
              </div>

              {audit.changes.length > 0 ? (() => {
                const sharedPrefix = findSharedAuditPrefix(audit.changes)
                return (
                <div className="thin-scroll space-y-1 overflow-x-auto">
                  {sharedPrefix ? (
                    <p className="truncate px-0.5 text-[10.5px] text-mute" title={sharedPrefix}>{sharedPrefix}</p>
                  ) : null}
                  <table className="ks-three-line w-full table-fixed bg-card">
                    <thead>
                      <tr>
                        <th className="w-[38%] text-left">字段</th>
                        <th className="w-[24%] text-right">旧值</th>
                        <th className="w-[24%] text-right">新值</th>
                        <th className="w-[14%] text-right">处数</th>
                      </tr>
                    </thead>
                    <tbody>
                      {audit.changes.map((c) => {
                        const oldDisp = formatAuditValue(c, "old")
                        const newDisp = formatAuditValue(c, "new")
                        const fullLabel = c.label || c.key
                        const { prefix, tail } = splitAuditLabel(fullLabel)
                        const subPrefix = prefix && prefix !== sharedPrefix ? prefix : null
                        return (
                          <tr key={c.key}>
                            <td className="text-ink">
                              <div className="flex min-w-0 flex-wrap items-center gap-1" title={fullLabel}>
                                <span className="max-w-full truncate">{tail}</span>
                                {c.kind === "sign_flip" ? (
                                  <span className="shrink-0 rounded bg-danger-soft px-1 py-px text-[10px] font-medium text-danger">符号反转</span>
                                ) : c.kind === "significance_flip" ? (
                                  <span className="shrink-0 rounded bg-warn-soft px-1 py-px text-[10px] font-medium text-warn">显著性</span>
                                ) : null}
                              </div>
                              {subPrefix ? <div className="truncate text-[10px] text-mute" title={subPrefix}>{subPrefix}</div> : null}
                            </td>
                            <td className="num truncate text-right font-mono text-danger" title={c.oldValue.slice(0, 400)}>{oldDisp}</td>
                            <td className="num truncate text-right font-mono text-ok" title={c.newValue.slice(0, 400)}>{newDisp}</td>
                            <td className="num whitespace-nowrap text-right font-mono text-soft">{c.occurrences}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
                )
              })() : (
                <p className="text-xs text-mute">未检测到数值变动。</p>
              )}

              {audit.missingKeys.length > 0 ? (
                <details className="rounded-md border border-line bg-card px-2.5 py-1.5 text-[11px]">
                  <summary className="font-medium text-soft">未匹配槽位（{audit.missingKeys.length}）</summary>
                  <ul className="mt-1.5 flex flex-wrap gap-1.5 font-mono text-[10.5px] text-mute">
                    {audit.missingKeys.map((k) => (
                      <li key={k} className="rounded bg-sunk px-1.5 py-0.5 break-all">{k}</li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
