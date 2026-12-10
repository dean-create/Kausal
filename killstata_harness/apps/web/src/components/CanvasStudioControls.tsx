// 画布内高阶研究工作流按需挂载壳：默认零噪音折叠/收起，全部组件懒加载避免膨胀首屏。
import { FileCode2, FileSearch, FileText, GitCompareArrows, PackagePlus, Scale } from "lucide-react"
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react"
import type { Delivery } from "../../../../packages/contract/src"
import { studioApi } from "../lib/studio-api"
import { clearPendingRefereeDelivery, setDraft, useStore } from "../store"
import type { DeliveryDiffData } from "./DeliveryDiffModal"
import type { RefereeCandidate, RefereeReviewRecord } from "./RefereePanel"

const LiveManuscriptPanel = lazy(() => import("./LiveManuscriptPanel").then((m) => ({ default: m.LiveManuscriptPanel })))
const RefereePanel = lazy(() => import("./RefereePanel").then((m) => ({ default: m.RefereePanel })))
const DeliveryDiffModal = lazy(() => import("./DeliveryDiffModal").then((m) => ({ default: m.DeliveryDiffModal })))
const StataMigratePanel = lazy(() => import("./StataMigratePanel").then((m) => ({ default: m.StataMigratePanel })))
const PdfReplicationPanel = lazy(() => import("./PdfReplicationPanel").then((m) => ({ default: m.PdfReplicationPanel })))
const RecipeCapsuleModal = lazy(() => import("./RecipeCapsuleModal").then((m) => ({ default: m.RecipeCapsuleModal })))

const pillBtn = "inline-flex items-center gap-1 rounded-md border border-line bg-sunk/60 px-2 py-1 text-[11px] font-medium text-soft transition-colors hover:bg-hover hover:text-ink"
const activePillBtn = "inline-flex items-center gap-1 rounded-md border border-accent/35 bg-accent-soft px-2 py-1 text-[11px] font-medium text-accent"

export function DeliveryStudioExtras({ ws, delivery, allDeliveries }: { ws: string; delivery: Delivery; allDeliveries: Delivery[] }) {
  const pendingRefereeId = useStore((s) => s.pendingRefereeDeliveryId)
  const [active, setActive] = useState<"none" | "manuscript" | "referee">("none")
  const [recipeExportOpen, setRecipeExportOpen] = useState(false)
  const [candidates, setCandidates] = useState<RefereeCandidate[]>([])
  const [review, setReview] = useState<RefereeReviewRecord | null>(null)
  const [refError, setRefError] = useState("")

  useEffect(() => {
    if (pendingRefereeId === delivery.id) {
      setActive("referee")
      clearPendingRefereeDelivery()
    }
  }, [pendingRefereeId, delivery.id])

  useEffect(() => {
    if (active !== "referee") return
    let cancelled = false
    setRefError("")
    void studioApi.listRefereeReviews(ws, delivery.id)
      .then((res) => {
        if (cancelled) return
        setCandidates(res.candidates)
        setReview(res.reviews[0] ?? null)
      })
      .catch((err) => {
        if (!cancelled) setRefError(err instanceof Error ? err.message : "加载审稿信息失败")
      })
    return () => { cancelled = true }
  }, [active, ws, delivery.id])

  const followups = useMemo(
    () => allDeliveries.filter((item) => item.id !== delivery.id).map((item) => ({ id: item.id, label: item.title })),
    [allDeliveries, delivery.id],
  )

  return (
    <div className="mt-2.5 border-t border-line/70 pt-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" aria-expanded={active === "manuscript"} onClick={() => setActive(active === "manuscript" ? "none" : "manuscript")} className={active === "manuscript" ? activePillBtn : pillBtn}>
          <FileText size={11.5} aria-hidden /><span>活论文草稿</span>
        </button>
        <button type="button" aria-expanded={active === "referee"} onClick={() => setActive(active === "referee" ? "none" : "referee")} className={active === "referee" ? activePillBtn : pillBtn}>
          <Scale size={11.5} aria-hidden /><span>模拟审稿</span>
        </button>
        <button type="button" onClick={() => setRecipeExportOpen(true)} className={pillBtn}>
          <PackagePlus size={11.5} aria-hidden /><span>导出配方</span>
        </button>
      </div>
      {active === "manuscript" ? (
        <div className="mt-2">
          <Suspense fallback={<p className="text-xs text-mute">正在加载…</p>}>
            <LiveManuscriptPanel
              deliveryId={delivery.id}
              defaultOpen
              onExport={(fmt) => studioApi.exportManuscript(ws, delivery.id, fmt, delivery.title)}
              onRefresh={(file, fmt) => studioApi.refreshManuscript(ws, delivery.id, file, fmt)}
            />
          </Suspense>
        </div>
      ) : null}
      {active === "referee" ? (
        <div className="mt-2 space-y-1.5">
          {refError ? <p role="alert" className="text-xs text-danger">{refError}</p> : null}
          <Suspense fallback={<p className="text-xs text-mute">正在加载…</p>}>
            <RefereePanel
              deliveryId={delivery.id}
              candidates={candidates}
              initialReview={review}
              followupOptions={followups}
              onSimulate={async (opts) => {
                const next = await studioApi.simulateReferee(ws, { deliveryId: delivery.id, ...opts })
                setReview(next)
                return next
              }}
              onFillPrompt={(prompt) => setDraft(prompt)}
              onExportResponse={(reviewId, followupIds) => studioApi.exportRefereeResponse(ws, reviewId, followupIds)}
              onClose={() => setActive("none")}
            />
          </Suspense>
        </div>
      ) : null}
      {recipeExportOpen ? (
        <Suspense fallback={null}>
          <RecipeCapsuleModal
            open={recipeExportOpen}
            mode="export"
            deliveryId={delivery.id}
            onExport={async (title) => {
              await studioApi.exportRecipe(ws, { deliveryId: delivery.id, title })
              setRecipeExportOpen(false)
            }}
            onApply={(recipe, mapping) => studioApi.applyRecipe(ws, recipe, mapping)}
            onFillPrompt={(prompt) => setDraft(prompt)}
            onClose={() => setRecipeExportOpen(false)}
          />
        </Suspense>
      ) : null}
    </div>
  )
}

export function DeliveryDiffTrigger({ ws, deliveries }: { ws: string; deliveries: Delivery[] }) {
  const [open, setOpen] = useState(false)
  const [leftId, setLeftId] = useState("")
  const [rightId, setRightId] = useState("")
  const [data, setData] = useState<DeliveryDiffData | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reqSeqRef = useRef(0)

  const options = useMemo(
    () => deliveries.map((d) => ({ id: d.id, label: d.title, createdAt: new Date(d.createdAt).toLocaleString() })),
    [deliveries],
  )

  const loadDiff = (l: string, r: string) => {
    const seq = ++reqSeqRef.current
    setLeftId(l)
    setRightId(r)
    if (!l || !r || l === r) { setLoading(false); setData(null); setError(null); return }
    setLoading(true); setError(null)
    void studioApi.diffDeliveries(ws, l, r)
      .then((res) => { if (reqSeqRef.current === seq) setData(res) })
      .catch((err) => { if (reqSeqRef.current === seq) { setData(null); setError(err instanceof Error ? err.message : "对比版本失败") } })
      .finally(() => { if (reqSeqRef.current === seq) setLoading(false) })
  }

  if (deliveries.length < 2) return null
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen(true)
          loadDiff(deliveries[1]!.id, deliveries[0]!.id)
        }}
        className={pillBtn}
      >
        <GitCompareArrows size={11.5} aria-hidden /><span>对比版本</span>
      </button>
      {open ? (
        <Suspense fallback={null}>
          <DeliveryDiffModal
            open={open}
            options={options}
            leftId={leftId}
            rightId={rightId}
            onSelect={loadDiff}
            data={data}
            loading={loading}
            error={error}
            onClose={() => setOpen(false)}
          />
        </Suspense>
      ) : null}
    </>
  )
}

export function DataStudioTools({
  ws,
  pdfEntries,
  hasDoFiles,
  hasSourceDir,
  defaultDoSource,
  deliveries,
}: {
  ws: string
  pdfEntries: Array<{ path: string; source: "inputs" | "source" }>
  hasDoFiles: boolean
  hasSourceDir: boolean
  defaultDoSource?: "source" | "inputs"
  deliveries: Delivery[]
}) {
  const [tool, setTool] = useState<"none" | "stata" | "pdf">("none")
  const [moreOpen, setMoreOpen] = useState(false)
  const [doSource, setDoSource] = useState<"source" | "inputs">(defaultDoSource ?? (hasSourceDir ? "source" : "inputs"))
  const [recipeImportOpen, setRecipeImportOpen] = useState(false)
  const uniquePdfEntries = useMemo(() => {
    const counts = new Map<string, number>()
    for (const e of pdfEntries) counts.set(e.path, (counts.get(e.path) ?? 0) + 1)
    return pdfEntries.map((e) => ({
      ...e,
      key: (counts.get(e.path) ?? 0) > 1 ? `${e.source}:${e.path}` : e.path,
    }))
  }, [pdfEntries])
  const pdfFiles = useMemo(() => uniquePdfEntries.map((e) => e.key), [uniquePdfEntries])
  const pdfEntryMap = useMemo(() => new Map(uniquePdfEntries.map((e) => [e.key, e])), [uniquePdfEntries])
  const deliveryOpts = useMemo(() => deliveries.map((d) => ({ id: d.id, label: d.title })), [deliveries])

  const buttons = (
    <div className="flex flex-wrap items-center gap-1.5">
      <button type="button" aria-expanded={tool === "stata"} onClick={() => setTool(tool === "stata" ? "none" : "stata")} className={tool === "stata" ? activePillBtn : pillBtn}>
        <FileCode2 size={11.5} aria-hidden /><span>迁徙 .do</span>
      </button>
      <button type="button" aria-expanded={tool === "pdf"} onClick={() => setTool(tool === "pdf" ? "none" : "pdf")} className={tool === "pdf" ? activePillBtn : pillBtn}>
        <FileSearch size={11.5} aria-hidden /><span>对照论文表</span>
      </button>
      <button type="button" onClick={() => setRecipeImportOpen(true)} className={pillBtn}>
        <PackagePlus size={11.5} aria-hidden /><span>导入配方</span>
      </button>
    </div>
  )

  const panel = (
    <>
      {tool === "stata" ? (
        <div className="mt-2">
          <Suspense fallback={<p className="text-xs text-mute">正在加载…</p>}>
            <div className="space-y-1.5">
              {hasSourceDir ? (
                <div className="flex items-center gap-1.5 text-[11px] text-mute">
                  <span>扫描来源</span>
                  <button type="button" onClick={() => setDoSource("source")} className={doSource === "source" ? activePillBtn : pillBtn}>项目目录</button>
                  <button type="button" onClick={() => setDoSource("inputs")} className={doSource === "inputs" ? activePillBtn : pillBtn}>输入目录</button>
                </div>
              ) : null}
              <StataMigratePanel
                key={doSource}
                sourceLabel={doSource === "source" ? "项目工作目录" : "输入目录"}
                onAnalyze={(relDir) => studioApi.analyzeStataProject(ws, relDir, doSource)}
                onFillPrompt={(prompt) => setDraft(prompt)}
                onClose={() => setTool("none")}
              />
            </div>
          </Suspense>
        </div>
      ) : null}
      {tool === "pdf" ? (
        <div className="mt-2">
          <Suspense fallback={<p className="text-xs text-mute">正在加载…</p>}>
            <PdfReplicationPanel
              pdfFiles={pdfFiles}
              deliveries={deliveryOpts}
              onExtract={(selectedKey) => {
                const entry = pdfEntryMap.get(selectedKey)
                return studioApi.extractPdfTables(ws, entry?.path ?? selectedKey, entry?.source ?? "inputs")
              }}
              onCompare={(targetTable, columnDeliveries) => studioApi.comparePdfTable(ws, targetTable, columnDeliveries)}
              onFillPrompt={(prompt) => setDraft(prompt)}
              onClose={() => setTool("none")}
            />
          </Suspense>
        </div>
      ) : null}
      {recipeImportOpen ? (
        <Suspense fallback={null}>
          <RecipeCapsuleModal
            open={recipeImportOpen}
            mode="import"
            onApply={(recipe, mapping) => studioApi.applyRecipe(ws, recipe, mapping)}
            onFillPrompt={(prompt) => setDraft(prompt)}
            onClose={() => setRecipeImportOpen(false)}
          />
        </Suspense>
      ) : null}
    </>
  )

  if (hasDoFiles || pdfEntries.length > 0) {
    return (
      <div className="space-y-1 pt-1">
        {buttons}
        {panel}
      </div>
    )
  }
  return (
    <div className="rounded-xl border border-line bg-card/60 px-3 py-2 text-xs">
      <button type="button" aria-expanded={moreOpen} onClick={() => setMoreOpen((v) => !v)} className="flex w-full items-center justify-between text-left font-medium text-mute hover:text-ink">
        <span>更多研究工具</span>
        <span className="text-[11px]">{moreOpen ? "收起" : "展开"}</span>
      </button>
      {moreOpen ? (
        <div className="mt-2">
          {buttons}
          {panel}
        </div>
      ) : null}
    </div>
  )
}
