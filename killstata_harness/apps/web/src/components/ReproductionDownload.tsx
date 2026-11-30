import { PackageOpen } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type { Delivery } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"

/** 判断交付是否支持下载离线复现包：受管交付或通过强重放校验的脚本交付。 */
export function canDownloadReproductionBundle(delivery?: Delivery): boolean {
  if (!delivery) return false
  const hasManagedRun = !!delivery.ledger?.managed?.runId
  const isScriptReproduced = delivery.provenance === "script_reproduced"
  if (!hasManagedRun && !isScriptReproduced) return false
  if (delivery.reproduction) return delivery.reproduction.status === "reproduced"
  return hasManagedRun
}

/** 下载固定输入和代码，不开始新的研究回合或复现执行。 */
export function ReproductionDownload({ workspaceId, delivery, reportId, compact = false }: { workspaceId: string; delivery: Delivery; reportId?: string; compact?: boolean }) {
  const effectiveReportId = delivery.ledger?.managed?.runId ? reportId : undefined
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>()
  const request = useRef<AbortController | null>(null), objectURL = useRef<string | null>(null)
  useEffect(() => {
    setBusy(false); setError(undefined)
    return () => { request.current?.abort(); if (objectURL.current) URL.revokeObjectURL(objectURL.current) }
  }, [workspaceId, delivery.id, effectiveReportId])
  const download = async () => {
    const controller = new AbortController(); request.current?.abort(); request.current = controller
    setBusy(true); setError(undefined)
    try {
      const blob = await api.reproductionBundle(workspaceId, delivery.id, controller.signal, effectiveReportId)
      if (controller.signal.aborted) return
      if (objectURL.current) URL.revokeObjectURL(objectURL.current)
      objectURL.current = URL.createObjectURL(blob)
      const link = document.createElement("a"); link.href = objectURL.current; link.download = "研究复现包-" + delivery.id.slice(0, 8) + (effectiveReportId ? "-报告-" + effectiveReportId.slice(0, 8) : "") + ".zip"; link.hidden = true
      document.body.appendChild(link)
      try { link.click() } finally { link.remove() }
    } catch (failure) { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "完整研究包下载失败。") }
    finally { if (!controller.signal.aborted) setBusy(false) }
  }
  if (isDemoReadOnly() || !canDownloadReproductionBundle(delivery)) return null
  const fullLabel = busy ? "正在打包…" : effectiveReportId ? "完整复现包（含此报告与原始输入）" : "完整研究复现包（含原始输入）"
  const note = effectiveReportId ? "包含这份报告、原始输入和对应的分析、排版程序。" : "包含固定原始输入、读取设定和当时代码。"
  if (compact) {
    return (
      <div className="min-w-0 flex-1">
        <button type="button" disabled={busy} aria-busy={busy} title={`${note}下载本身不会运行分析。`} onClick={() => void download()}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-line bg-card px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50">
          <PackageOpen size={13} /><span>{busy ? "打包中…" : "下载复现包"}</span>
        </button>
        {error ? <p role="alert" className="mt-1 text-xs text-danger">{error}</p> : null}
      </div>
    )
  }
  return <div className="mt-2 space-y-1.5">
    <button type="button" disabled={busy} aria-busy={busy} onClick={() => void download()} className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-line bg-card px-2.5 py-1.5 text-[13px] font-medium hover:bg-hover disabled:opacity-50"><PackageOpen size={14} />{fullLabel}</button>
    <p className="px-1 text-[11px] leading-relaxed text-mute">{note}下载本身不会运行分析。</p>
    {error ? <p role="alert" className="px-1 text-xs text-danger">{error}</p> : null}
  </div>
}
