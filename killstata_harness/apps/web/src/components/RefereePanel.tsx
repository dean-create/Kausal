import { CornerDownLeft, FileText, Play, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"

export type RefereeJournal = "economic_research" | "aer" | "qje"
export type RefereeBlindMode = "heterogeneous" | "same_model_isolated"
export type RefereeSeverity = "major" | "minor"

export type RefereeCandidate = {
  providerId: string
  providerName: string
  model: string
  label?: string
  isCurrent?: boolean
}

export type RefereeComment = {
  id: string
  severity: RefereeSeverity
  title: string
  critique: string
  evidenceRef: string
  actionPrompt: string
}

export type RefereeReviewRecord = {
  id: string
  deliveryId?: string
  createdAt?: string
  blindMode: RefereeBlindMode
  providerId?: string
  providerName: string
  model: string
  journal: RefereeJournal
  overallDecision?: string
  summary?: string
  comments: RefereeComment[]
}

export type RefereeFollowupOption = {
  id: string
  label: string
}

export type RefereePanelProps = {
  deliveryId: string
  candidates: RefereeCandidate[]
  loadingCandidates?: boolean
  initialReview?: RefereeReviewRecord | null
  followupOptions?: RefereeFollowupOption[]
  onSimulate: (opts: { journal: RefereeJournal; providerId?: string; model?: string }) => Promise<RefereeReviewRecord>
  onFillPrompt: (prompt: string) => void
  onExportResponse?: (reviewId: string, followupIds: string[]) => Promise<void>
  onClose?: () => void
}

const JOURNALS: ReadonlyArray<{ id: RefereeJournal; label: string }> = [
  { id: "economic_research", label: "《经济研究》" },
  { id: "aer", label: "AER" },
  { id: "qje", label: "QJE" },
]

function candidateKey(c: Pick<RefereeCandidate, "providerId" | "model">): string {
  return JSON.stringify([c.providerId, c.model])
}

const DECISION_LABELS: Record<string, { label: string; cls: string }> = {
  accept: { label: "建议接收", cls: "bg-ok-soft text-ok" },
  minor_revision: { label: "小修", cls: "bg-accent-soft text-accent" },
  major_revision: { label: "大修", cls: "bg-warn-soft text-warn" },
  reject: { label: "拒稿", cls: "bg-danger-soft text-danger" },
}

function journalLabel(id: RefereeJournal): string {
  return JOURNALS.find((j) => j.id === id)?.label ?? id
}

function pickDefaultCandidate(candidates: RefereeCandidate[], review?: RefereeReviewRecord | null): string {
  if (review?.providerId && review.model) {
    const exact = candidates.find((c) => c.providerId === review.providerId && c.model === review.model)
    if (exact) return candidateKey(exact)
  }
  const preferred = candidates.find((c) => !c.isCurrent) ?? candidates[0]
  return preferred ? candidateKey(preferred) : ""
}

export function RefereePanel({
  deliveryId,
  candidates,
  loadingCandidates = false,
  initialReview,
  followupOptions = [],
  onSimulate,
  onFillPrompt,
  onExportResponse,
  onClose,
}: RefereePanelProps) {
  const [journal, setJournal] = useState<RefereeJournal>(initialReview?.journal ?? "economic_research")
  const [selectedKey, setSelectedKey] = useState<string>(() => pickDefaultCandidate(candidates, initialReview))
  const [review, setReview] = useState<RefereeReviewRecord | null>(initialReview ?? null)
  const [selectedFollowups, setSelectedFollowups] = useState<string[]>([])
  const [filledId, setFilledId] = useState<string | null>(null)
  const [running, setRunning] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState("")
  const activeDeliveryRef = useRef(deliveryId)

  useEffect(() => {
    activeDeliveryRef.current = deliveryId
    setRunning(false)
    setExporting(false)
    setError("")
    setFilledId(null)
    setSelectedFollowups([])
    setReview(initialReview ?? null)
    if (initialReview?.journal) setJournal(initialReview.journal)
  }, [deliveryId, initialReview])

  useEffect(() => {
    if (!candidates.length) {
      if (selectedKey !== "") setSelectedKey("")
      return
    }
    if (!candidates.some((c) => candidateKey(c) === selectedKey)) {
      setSelectedKey(pickDefaultCandidate(candidates, review))
    }
  }, [candidates, selectedKey, review])

  const selectedCandidate = candidates.find((c) => candidateKey(c) === selectedKey)
  const showSameModelTag = review?.blindMode === "same_model_isolated" || (!loadingCandidates && candidates.length === 1)

  const handleSimulate = async () => {
    if (running || exporting || loadingCandidates) return
    const reqDelivery = deliveryId
    setError("")
    setFilledId(null)
    setRunning(true)
    try {
      const next = await onSimulate({
        journal,
        ...(selectedCandidate ? { providerId: selectedCandidate.providerId, model: selectedCandidate.model } : {}),
      })
      if (activeDeliveryRef.current === reqDelivery) {
        setReview(next)
        setSelectedFollowups([])
      }
    } catch (e: unknown) {
      if (activeDeliveryRef.current === reqDelivery) {
        setError(e instanceof Error ? e.message : "生成盲审意见失败")
      }
    } finally {
      if (activeDeliveryRef.current === reqDelivery) setRunning(false)
    }
  }

  const toggleFollowup = (id: string) => {
    setSelectedFollowups((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]))
  }

  const handleExportResponse = async () => {
    if (!review || !onExportResponse || exporting || running) return
    const reqDelivery = deliveryId
    setError("")
    setExporting(true)
    try {
      await onExportResponse(review.id, selectedFollowups)
    } catch (e: unknown) {
      if (activeDeliveryRef.current === reqDelivery) {
        setError(e instanceof Error ? e.message : "导出回复信失败")
      }
    } finally {
      if (activeDeliveryRef.current === reqDelivery) setExporting(false)
    }
  }

  const majorCount = review ? review.comments.filter((c) => c.severity === "major").length : 0
  const minorCount = review ? review.comments.length - majorCount : 0

  return (
    <section aria-label="匿名盲审" data-delivery-id={deliveryId} className="min-w-0 max-w-full rounded-xl border border-line bg-card p-3 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-semibold text-ink">匿名盲审</h3>
          {showSameModelTag ? (
            <span className="rounded-md border border-line bg-sunk px-1.5 py-0.5 text-[11px] font-medium text-soft">
              同模型盲审
            </span>
          ) : null}
        </div>
        {onClose ? (
          <button
            type="button"
            aria-label="关闭匿名盲审"
            onClick={onClose}
            className="rounded-md p-1 text-mute hover:bg-hover hover:text-ink"
          >
            <X size={14} aria-hidden />
          </button>
        ) : null}
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <select
          aria-label="审稿期刊体例"
          value={journal}
          onChange={(e) => setJournal(e.target.value as RefereeJournal)}
          className="h-8 min-w-0 rounded-lg border border-line bg-card px-2 text-xs text-ink"
        >
          {JOURNALS.map((j) => (
            <option key={j.id} value={j.id}>{j.label}</option>
          ))}
        </select>

        {candidates.length > 0 ? (
          <select
            aria-label="审稿模型"
            value={selectedKey}
            onChange={(e) => setSelectedKey(e.target.value)}
            className="h-8 max-w-full min-w-0 flex-1 rounded-lg border border-line bg-card px-2 text-xs text-ink sm:flex-initial"
          >
            {candidates.map((c) => {
              const key = candidateKey(c)
              return (
                <option key={key} value={key}>
                  {c.label || `${c.providerName} · ${c.model}`}
                </option>
              )
            })}
          </select>
        ) : null}

        <button
          type="button"
          disabled={running || exporting || loadingCandidates}
          onClick={() => void handleSimulate()}
          className="inline-flex h-8 items-center gap-1 rounded-lg bg-accent px-3 text-xs font-medium text-accent-ink hover:opacity-90 disabled:opacity-45"
        >
          <Play size={11} aria-hidden />
          <span>{running ? "审稿中…" : loadingCandidates ? "加载中…" : "开始盲审"}</span>
        </button>
      </div>

      {!loadingCandidates && candidates.length === 0 && !review ? (
        <p className="mt-2 text-xs text-mute">请先在设置中配置模型。</p>
      ) : null}

      {error ? <p role="alert" className="mt-2 text-xs text-danger">{error}</p> : null}

      {review ? (
        <div className="mt-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-mute">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {review.overallDecision ? (() => {
                const dec = DECISION_LABELS[review.overallDecision] ?? { label: review.overallDecision, cls: "bg-sunk text-soft" }
                return <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-medium ${dec.cls}`}>{dec.label}</span>
              })() : null}
              <span className="truncate font-mono">
                {journalLabel(review.journal)} · {review.providerName} · {review.model}
              </span>
            </div>
            <span className="num shrink-0">主要 {majorCount} · 次要 {minorCount}</span>
          </div>

          {review.summary ? (
            <p className="rounded-lg border border-line bg-sunk/50 px-2.5 py-2 text-xs leading-relaxed text-soft">
              {review.summary}
            </p>
          ) : null}

          {review.comments.length === 0 ? (
            <p className="py-3 text-center text-xs text-mute">暂无审稿意见。</p>
          ) : (
            <ol className="space-y-2">
              {review.comments.map((comment) => {
                const isMajor = comment.severity === "major"
                const isFilled = filledId === comment.id
                return (
                  <li key={comment.id} className="rounded-lg border border-line bg-sunk/40 p-2.5">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-medium ${isMajor ? "bg-danger-soft text-danger" : "bg-warn-soft text-warn"}`}>
                          {isMajor ? "主要意见" : "次要意见"}
                        </span>
                        <h4 className="min-w-0 break-words text-xs font-semibold text-ink">{comment.title}</h4>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          onFillPrompt(comment.actionPrompt)
                          setFilledId(comment.id)
                        }}
                        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-card px-2 py-1 text-[11px] font-medium text-ink hover:bg-hover"
                      >
                        <CornerDownLeft size={11} aria-hidden />
                        <span>{isFilled ? "已填入" : "填入检验"}</span>
                      </button>
                    </div>
                    <p className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-relaxed text-soft">
                      {comment.critique}
                    </p>
                    {comment.evidenceRef ? (
                      <div className="mt-1.5 break-all font-mono text-[11px] text-mute">
                        依据：{comment.evidenceRef}
                      </div>
                    ) : null}
                  </li>
                )
              })}
            </ol>
          )}

          {onExportResponse ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {followupOptions.map((opt) => {
                  const checked = selectedFollowups.includes(opt.id)
                  return (
                    <label
                      key={opt.id}
                      className={`inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] ${checked ? "border-accent bg-accent-soft text-accent" : "border-line bg-card text-soft hover:bg-hover"}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleFollowup(opt.id)}
                        className="h-3 w-3 accent-accent"
                      />
                      <span className="truncate">{opt.label}</span>
                    </label>
                  )
                })}
              </div>
              <button
                type="button"
                disabled={exporting || running}
                onClick={() => void handleExportResponse()}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-line bg-card px-3 text-xs font-medium text-ink hover:bg-hover disabled:opacity-45"
              >
                <FileText size={12} aria-hidden />
                <span>{exporting ? "导出中…" : "导出回复信"}</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
