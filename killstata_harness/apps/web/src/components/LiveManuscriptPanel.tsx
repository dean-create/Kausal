import { Braces, Check, ChevronDown, ChevronRight, Download, RefreshCw } from "lucide-react"
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react"
import type { ManuscriptSlotItem } from "../lib/table1-api"

export type { ManuscriptSlotItem }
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
  disabledFormats?: Partial<Record<ManuscriptFormat, string>>
  disableRefreshReason?: string
  slots?: ManuscriptSlotItem[]
  onLoadSlots?: () => Promise<ManuscriptSlotItem[]>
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
  disabledFormats,
  disableRefreshReason,
  slots,
  onLoadSlots,
  onExport,
  onRefresh,
}: LiveManuscriptPanelProps) {
  const [open, setOpen] = useState(defaultOpen)
  const [audit, setAudit] = useState<ManuscriptRefreshAudit | null>(initialAudit ?? null)
  const [exporting, setExporting] = useState<ManuscriptFormat | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState("")
  const [slotsOpen, setSlotsOpen] = useState(false)
  const [slotSyntax, setSlotSyntax] = useState<"md" | "tex">("md")
  const [slotQuery, setSlotQuery] = useState("")
  const [loadedSlots, setLoadedSlots] = useState<ManuscriptSlotItem[] | null>(null)
  const [loadingSlots, setLoadingSlots] = useState(false)
  const [slotsError, setSlotsError] = useState("")
  const [copyState, setCopyState] = useState<{ key: string; ok: boolean } | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const activeDeliveryRef = useRef(deliveryId)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    activeDeliveryRef.current = deliveryId
    setExporting(null)
    setRefreshing(false)
    setError("")
    setAudit(initialAudit ?? null)
    setSlotsOpen(false)
    setLoadedSlots(null)
    setLoadingSlots(false)
    setSlotsError("")
    setSlotQuery("")
    setCopyState(null)
  }, [deliveryId, initialAudit])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const hasSlotLookup = slots !== undefined || onLoadSlots !== undefined
  const activeSlots = slots ?? loadedSlots ?? []

  const groupedSlots = useMemo(() => {
    const q = slotQuery.trim().toLowerCase()
    const filtered = q
      ? activeSlots.filter(
          (s) =>
            s.key.toLowerCase().includes(q) ||
            s.label.toLowerCase().includes(q) ||
            s.group.toLowerCase().includes(q) ||
            s.value.toLowerCase().includes(q),
        )
      : activeSlots
    const order: string[] = []
    const byGroup = new Map<string, ManuscriptSlotItem[]>()
    for (const item of filtered) {
      let bucket = byGroup.get(item.group)
      if (!bucket) {
        bucket = []
        byGroup.set(item.group, bucket)
        order.push(item.group)
      }
      bucket.push(item)
    }
    return order.map((group) => ({ group, items: byGroup.get(group)! }))
  }, [activeSlots, slotQuery])

  const toggleSlots = async () => {
    const nextOpen = !slotsOpen
    setSlotsOpen(nextOpen)
    if (!nextOpen || slots !== undefined || !onLoadSlots || loadedSlots !== null || loadingSlots) return
    const reqDelivery = deliveryId
    setSlotsError("")
    setLoadingSlots(true)
    try {
      const next = await onLoadSlots()
      if (activeDeliveryRef.current === reqDelivery) setLoadedSlots(next)
    } catch (err: unknown) {
      if (activeDeliveryRef.current === reqDelivery) {
        setSlotsError(err instanceof Error ? err.message : "加载槽位列表失败")
      }
    } finally {
      if (activeDeliveryRef.current === reqDelivery) setLoadingSlots(false)
    }
  }

  const handleCopySlot = async (item: ManuscriptSlotItem) => {
    const snippet = slotSyntax === "md" ? item.mustache : item.latex
    let ok = false
    try {
      if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
        await navigator.clipboard.writeText(snippet)
        ok = true
      }
    } catch {
      ok = false
    }
    setCopyState({ key: item.key, ok })
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopyState(null), 1800)
  }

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
  const pkgShort = shortHash(audit?.newPackageSha256 || packageSha256)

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
            {FORMAT_BUTTONS.map(({ fmt, label }) => {
              const disabledReason = disabledFormats?.[fmt]
              return (
                <button
                  key={fmt}
                  type="button"
                  disabled={busy || Boolean(disabledReason)}
                  title={disabledReason}
                  onClick={() => void handleExport(fmt)}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-sunk px-2.5 text-[11px] font-medium text-ink hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <Download size={11} aria-hidden />
                  <span>{exporting === fmt ? "导出中…" : label}</span>
                </button>
              )
            })}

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
              disabled={busy || Boolean(disableRefreshReason)}
              title={disableRefreshReason}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2.5 text-[11px] font-medium text-accent-ink hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <RefreshCw size={11} aria-hidden className={refreshing ? "spin" : undefined} />
              <span>{refreshing ? "刷新中…" : "上传旧草稿刷新"}</span>
            </button>

            {hasSlotLookup ? (
              <button
                type="button"
                aria-expanded={slotsOpen}
                onClick={() => void toggleSlots()}
                className={
                  slotsOpen
                    ? "inline-flex h-7 items-center gap-1 rounded-md border border-accent/35 bg-accent-soft px-2.5 text-[11px] font-medium text-accent"
                    : "inline-flex h-7 items-center gap-1 rounded-md border border-line bg-sunk px-2.5 text-[11px] font-medium text-ink hover:bg-hover"
                }
              >
                <Braces size={11} aria-hidden />
                <span>槽位速查</span>
              </button>
            ) : null}
          </div>

          {hasSlotLookup && slotsOpen ? (
            <div data-testid="manuscript-slots" className="min-w-0 max-w-full space-y-2 rounded-lg border border-line bg-sunk/40 p-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  type="search"
                  aria-label="筛选槽位"
                  placeholder="筛选变量或槽位…"
                  value={slotQuery}
                  onChange={(e) => setSlotQuery(e.target.value)}
                  className="h-7 min-w-0 flex-1 rounded-md border border-line bg-card px-2 text-[11px] text-ink outline-none focus:border-accent"
                />
                <div role="group" aria-label="槽位复制格式" className="inline-flex shrink-0 rounded-md border border-line bg-card p-0.5 text-[11px]">
                  <button
                    type="button"
                    aria-pressed={slotSyntax === "md"}
                    onClick={() => setSlotSyntax("md")}
                    className={
                      slotSyntax === "md"
                        ? "rounded px-2 py-0.5 font-medium bg-accent-soft text-accent"
                        : "rounded px-2 py-0.5 text-soft hover:text-ink"
                    }
                  >
                    Markdown
                  </button>
                  <button
                    type="button"
                    aria-pressed={slotSyntax === "tex"}
                    onClick={() => setSlotSyntax("tex")}
                    className={
                      slotSyntax === "tex"
                        ? "rounded px-2 py-0.5 font-medium bg-accent-soft text-accent"
                        : "rounded px-2 py-0.5 text-soft hover:text-ink"
                    }
                  >
                    LaTeX
                  </button>
                </div>
              </div>

              {loadingSlots ? <p role="status" className="text-[11px] text-mute">正在读取槽位…</p> : null}
              {slotsError ? <p role="alert" className="text-[11px] text-danger">{slotsError}</p> : null}

              {!loadingSlots && !slotsError ? (
                groupedSlots.length > 0 ? (
                  <div className="max-h-60 space-y-2 overflow-y-auto pr-0.5 thin-scroll">
                    {groupedSlots.map(({ group, items }) => (
                      <div key={group} className="space-y-1">
                        <p className="truncate text-[10.5px] font-medium text-soft">{group}</p>
                        <div className="flex flex-wrap gap-1.5">
                          {items.map((item) => {
                            const copied = copyState?.key === item.key && copyState.ok
                            const copyFailed = copyState?.key === item.key && !copyState.ok
                            const snippet = slotSyntax === "md" ? item.mustache : item.latex
                            const { prefix, tail } = splitAuditLabel(item.label || item.key)
                            const shortLabel = prefix === group ? tail : (item.label || item.key)
                            const dispVal = item.key.startsWith("table.") ? "三线表" : item.value
                            return (
                              <button
                                key={item.key}
                                type="button"
                                data-slot-key={item.key}
                                title={snippet}
                                onClick={() => void handleCopySlot(item)}
                                className={
                                  copied
                                    ? "inline-flex max-w-full items-center gap-1 rounded-md border border-ok/40 bg-ok-soft px-2 py-1 text-[11px] text-ok"
                                    : copyFailed
                                      ? "inline-flex max-w-full items-center gap-1 rounded-md border border-danger/35 bg-danger-soft px-2 py-1 text-[11px] text-danger"
                                      : "inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-card px-2 py-1 text-[11px] text-ink hover:border-accent/40 hover:bg-hover"
                                }
                              >
                                <span className="truncate">{shortLabel}</span>
                                <span className="num shrink-0 font-mono text-[10.5px] text-soft">{dispVal}</span>
                                {copied ? (
                                  <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-ok">
                                    <Check size={10} aria-hidden />
                                    已复制
                                  </span>
                                ) : copyFailed ? (
                                  <span className="inline-flex shrink-0 items-center font-medium text-danger">
                                    复制失败
                                  </span>
                                ) : null}
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-[11px] text-mute">未找到匹配槽位。</p>
                )
              ) : null}
            </div>
          ) : null}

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
