import { ChevronDown, ChevronRight, ExternalLink } from "lucide-react"
import { useEffect, useState } from "react"
import type { DataEditorAuditReport, DataEditorAuditStatus } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { useStore } from "../store"

export type DataEditorAuditCardProps = {
  workspaceId?: string
  deliveryId?: string
  initialReport?: DataEditorAuditReport | null
  staticView?: boolean
  defaultOpen?: boolean
}

function statusMeta(status: DataEditorAuditStatus): { dotClass: string; textClass: string; label: string } {
  switch (status) {
    case "pass":
      return { dotClass: "bg-ok", textClass: "text-ok", label: "通过" }
    case "warn":
      return { dotClass: "bg-warn", textClass: "text-warn", label: "提醒" }
    case "fail":
      return { dotClass: "bg-danger", textClass: "text-danger", label: "未通过" }
  }
}

export function DataEditorAuditCard({
  workspaceId,
  deliveryId,
  initialReport,
  staticView = false,
  defaultOpen = false,
}: DataEditorAuditCardProps) {
  const storeWsId = useStore((s) => s.workspaceId)
  const readOnly = useStore((s) => s.readOnlyDemo) || isDemoReadOnly()
  const wsId = workspaceId ?? storeWsId

  const [report, setReport] = useState<DataEditorAuditReport | null>(initialReport ?? null)
  const [open, setOpen] = useState(defaultOpen)

  useEffect(() => {
    if (initialReport !== undefined) {
      setReport(initialReport)
      return
    }
    if (staticView || readOnly || !wsId || !deliveryId) {
      setReport(null)
      return
    }
    const controller = new AbortController()
    void api.dataEditorAudit(wsId, deliveryId, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setReport(res)
      })
      .catch(() => {
        if (!controller.signal.aborted) setReport(null)
      })
    return () => controller.abort()
  }, [wsId, deliveryId, initialReport, staticView, readOnly])

  if (!report) return null

  const overall = statusMeta(report.overallStatus)
  const effectiveDeliveryId = deliveryId ?? report.deliveryId
  const reviewHref = wsId && effectiveDeliveryId && !staticView && !readOnly
    ? api.reviewHtmlUrl(wsId, effectiveDeliveryId)
    : undefined

  return (
    <section aria-label="数据编辑预审" className="rounded-xl border border-line bg-card shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs font-medium text-ink hover:text-accent"
        >
          {open ? <ChevronDown size={13} aria-hidden className="shrink-0 text-mute" /> : <ChevronRight size={13} aria-hidden className="shrink-0 text-mute" />}
          <span aria-hidden className={`inline-block size-2 shrink-0 rounded-full ${overall.dotClass}`} />
          <span className="truncate">
            数据编辑预审 · 通过 {report.passedCount}/{report.totalCount} 项
          </span>
        </button>

        {reviewHref ? (
          <a
            href={reviewHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-sunk px-2 py-0.5 text-[11px] font-medium text-soft transition-colors hover:bg-hover hover:text-ink"
          >
            <span>审稿人核验页</span>
            <ExternalLink size={11} aria-hidden />
          </a>
        ) : (
          <button
            type="button"
            disabled
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-sunk px-2 py-0.5 text-[11px] font-medium text-mute opacity-60"
          >
            <span>审稿人核验页</span>
            <ExternalLink size={11} aria-hidden />
          </button>
        )}
      </div>

      {open ? (
        <ul className="divide-y divide-line/80 border-t border-line px-3 py-1">
          {report.checks.map((item) => {
            const meta = statusMeta(item.status)
            return (
              <li key={item.id} className="flex items-start gap-2 py-2 text-xs">
                <span aria-hidden className={`mt-1.5 inline-block size-2 shrink-0 rounded-full ${meta.dotClass}`} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="font-medium text-ink">{item.title}</span>
                    <span className={`text-[11px] font-medium ${meta.textClass}`}>{meta.label}</span>
                  </div>
                  <p className="mt-0.5 text-[11.5px] leading-relaxed text-soft">{item.detail}</p>
                </div>
              </li>
            )
          })}
        </ul>
      ) : null}
    </section>
  )
}
