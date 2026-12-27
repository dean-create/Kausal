// 画布内高阶研究工作流按需挂载壳：默认零噪音折叠/收起，全部组件懒加载避免膨胀首屏。
import { FileCode2, FileSearch, FileText, GitCompareArrows, PackagePlus, Scale } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { LazyBoundary, retryableLazy } from "./ErrorBoundary"
import type { Delivery, FileEntry, SavedResult } from "../../../../packages/contract/src"
import { api } from "../api"
import { getCachedWorkspaceColumns, loadWorkspaceProfileColumns } from "../data-profile"
import { studioApi } from "../lib/studio-api"
import { listManuscriptSlots } from "../lib/table1-api"
import { clearPendingRefereeDelivery, closeDrawer, fail, openThread, refreshThreads, setDraft, useStore } from "../store"
import type { DeliveryDiffData } from "./DeliveryDiffModal"
import type { RefereeCandidate, RefereeReviewRecord } from "./RefereePanel"
import type { StataPythonResultOption } from "./StataMigratePanel"

const LiveManuscriptPanel = retryableLazy(() => import("./LiveManuscriptPanel").then((m) => ({ default: m.LiveManuscriptPanel })))
const RefereePanel = retryableLazy(() => import("./RefereePanel").then((m) => ({ default: m.RefereePanel })))
const DeliveryDiffModal = retryableLazy(() => import("./DeliveryDiffModal").then((m) => ({ default: m.DeliveryDiffModal })))
const StataMigratePanel = retryableLazy(() => import("./StataMigratePanel").then((m) => ({ default: m.StataMigratePanel })))
const PdfReplicationPanel = retryableLazy(() => import("./PdfReplicationPanel").then((m) => ({ default: m.PdfReplicationPanel })))
const RecipeCapsuleModal = retryableLazy(() => import("./RecipeCapsuleModal").then((m) => ({ default: m.RecipeCapsuleModal })))

const pillBtn = "inline-flex items-center gap-1 rounded-md border border-line bg-sunk/60 px-2 py-1 text-[11px] font-medium text-soft transition-colors hover:bg-hover hover:text-ink"
const activePillBtn = "inline-flex items-center gap-1 rounded-md border border-accent/35 bg-accent-soft px-2 py-1 text-[11px] font-medium text-accent"

function formatDeliveryBranchLabel(d: Delivery, currentThreadId?: string): string {
  return currentThreadId && d.threadId && d.threadId !== currentThreadId ? `${d.title}（其他分支）` : d.title
}

async function computeDeliveryPackageSha256(delivery: Delivery): Promise<string> {
  if (typeof crypto === "undefined" || !crypto.subtle) return ""
  const bytes = new TextEncoder().encode(JSON.stringify(delivery.files.map((f) => [f.path, f.sha256])))
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}

export function DeliveryStudioExtras({
  ws,
  delivery,
  allDeliveries,
  currentThreadId,
  onFillPrompt,
}: {
  ws: string
  delivery: Delivery
  allDeliveries: Delivery[]
  currentThreadId?: string
  onFillPrompt?: (prompt: string) => void
}) {
  const fillPrompt = onFillPrompt ?? ((prompt: string) => { setDraft(prompt); closeDrawer() })
  const pendingRefereeId = useStore((s) => s.pendingRefereeDeliveryId)
  const [active, setActive] = useState<"none" | "manuscript" | "referee">("none")
  const [recipeExportOpen, setRecipeExportOpen] = useState(false)
  const [candidates, setCandidates] = useState<RefereeCandidate[]>([])
  const [review, setReview] = useState<RefereeReviewRecord | null>(null)
  const [refLoading, setRefLoading] = useState(false)
  const [refError, setRefError] = useState("")
  const [packageSha256, setPackageSha256] = useState("")
  const refSimulatedRef = useRef(false)
  const prevDeliveryIdRef = useRef(delivery.id)

  useEffect(() => {
    if (prevDeliveryIdRef.current === delivery.id) return
    prevDeliveryIdRef.current = delivery.id
    setCandidates([])
    setReview(null)
    setRefError("")
    setPackageSha256("")
    refSimulatedRef.current = false
  }, [delivery.id])

  useEffect(() => {
    if (pendingRefereeId === delivery.id) {
      setActive("referee")
      clearPendingRefereeDelivery()
    }
  }, [pendingRefereeId, delivery.id])

  useEffect(() => {
    if (active !== "manuscript") return
    let cancelled = false
    void computeDeliveryPackageSha256(delivery)
      .then((hex) => { if (!cancelled && hex) setPackageSha256(hex) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [active, delivery])

  useEffect(() => {
    if (active !== "referee") return
    let cancelled = false
    refSimulatedRef.current = false
    setRefLoading(true)
    setRefError("")
    void studioApi.listRefereeReviews(ws, delivery.id)
      .then((res) => {
        if (cancelled) return
        setCandidates(res.candidates)
        if (!refSimulatedRef.current) setReview(res.reviews[0] ?? null)
      })
      .catch((err) => {
        if (!cancelled) setRefError(err instanceof Error ? err.message : "加载审稿信息失败")
      })
      .finally(() => {
        if (!cancelled) setRefLoading(false)
      })
    return () => { cancelled = true }
  }, [active, ws, delivery.id])

  const followups = useMemo(
    () => allDeliveries
      .filter((item) => item.id !== delivery.id)
      .map((item) => ({ id: item.id, label: formatDeliveryBranchLabel(item, currentThreadId) })),
    [allDeliveries, delivery.id, currentThreadId],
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
          <LazyBoundary label="活论文草稿" compact fallback={<p className="text-xs text-mute">正在加载…</p>}>
            <LiveManuscriptPanel
              deliveryId={delivery.id}
              packageSha256={packageSha256 || undefined}
              defaultOpen
              onExport={(fmt) => studioApi.exportManuscript(ws, delivery.id, fmt, delivery.title)}
              onRefresh={(file, fmt) => studioApi.refreshManuscript(ws, delivery.id, file, fmt)}
              onLoadSlots={() => listManuscriptSlots(ws, delivery.id)}
            />
          </LazyBoundary>
        </div>
      ) : null}
      {active === "referee" ? (
        <div className="mt-2 space-y-1.5">
          {refError ? <p role="alert" className="text-xs text-danger">{refError}</p> : null}
          <LazyBoundary label="模拟审稿" compact fallback={<p className="text-xs text-mute">正在加载…</p>}>
            <RefereePanel
              deliveryId={delivery.id}
              candidates={candidates}
              loadingCandidates={refLoading}
              initialReview={review}
              followupOptions={followups}
              onSimulate={async (opts) => {
                const reqDeliveryId = delivery.id
                refSimulatedRef.current = true
                const next = await studioApi.simulateReferee(ws, { deliveryId: reqDeliveryId, ...opts })
                if (prevDeliveryIdRef.current === reqDeliveryId) setReview(next)
                return next
              }}
              onFillPrompt={fillPrompt}
              onExportResponse={(reviewId, followupIds) => studioApi.exportRefereeResponse(ws, reviewId, followupIds)}
              onClose={() => setActive("none")}
            />
          </LazyBoundary>
        </div>
      ) : null}
      {recipeExportOpen ? (
        <LazyBoundary label="配方窗口" compact fallback={null}>
          <RecipeCapsuleModal
            open={recipeExportOpen}
            mode="export"
            deliveryId={delivery.id}
            defaultTitle={delivery.title}
            onExport={async (title) => {
              await studioApi.exportRecipe(ws, { deliveryId: delivery.id, title })
              setRecipeExportOpen(false)
            }}
            onApply={(recipe, mapping) => studioApi.applyRecipe(ws, recipe, mapping)}
            onFillPrompt={fillPrompt}
            onClose={() => setRecipeExportOpen(false)}
          />
        </LazyBoundary>
      ) : null}
    </div>
  )
}

export function DeliveryDiffTrigger({ ws, deliveries, currentThreadId }: { ws: string; deliveries: Delivery[]; currentThreadId?: string }) {
  const [open, setOpen] = useState(false)
  const [leftId, setLeftId] = useState("")
  const [rightId, setRightId] = useState("")
  const [data, setData] = useState<DeliveryDiffData | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reqSeqRef = useRef(0)

  const options = useMemo(
    () => deliveries.map((d) => ({ id: d.id, label: formatDeliveryBranchLabel(d, currentThreadId), createdAt: new Date(d.createdAt).toLocaleString() })),
    [deliveries, currentThreadId],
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
        <LazyBoundary label="版本对比" compact fallback={null}>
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
        </LazyBoundary>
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
  results = [],
  inputs = [],
  onFillPrompt,
}: {
  ws: string
  pdfEntries: Array<{ path: string; source: "inputs" | "source" }>
  hasDoFiles: boolean
  hasSourceDir: boolean
  defaultDoSource?: "source" | "inputs"
  deliveries: Delivery[]
  results?: SavedResult[]
  inputs?: FileEntry[]
  onFillPrompt?: (prompt: string) => void
}) {
  const fillPrompt = onFillPrompt ?? ((prompt: string) => { setDraft(prompt); closeDrawer() })
  const resolvedDefaultDoSource: "source" | "inputs" = defaultDoSource ?? (hasSourceDir ? "source" : "inputs")
  const [tool, setTool] = useState<"none" | "stata" | "pdf">("none")
  const [moreOpen, setMoreOpen] = useState(false)
  const [doSource, setDoSource] = useState<"source" | "inputs">(resolvedDefaultDoSource)
  const [recipeImportOpen, setRecipeImportOpen] = useState(false)
  const [profiledColumns, setProfiledColumns] = useState<string[]>(() => getCachedWorkspaceColumns(ws))

  useEffect(() => {
    setDoSource(resolvedDefaultDoSource)
  }, [resolvedDefaultDoSource])

  useEffect(() => {
    if (!recipeImportOpen) return
    setProfiledColumns(getCachedWorkspaceColumns(ws))
    const controller = new AbortController()
    void loadWorkspaceProfileColumns(ws, inputs, controller.signal).then((cols) => {
      if (!controller.signal.aborted) setProfiledColumns(cols)
    })
    return () => controller.abort()
  }, [recipeImportOpen, ws, inputs])

  const availableColumns = useMemo(() => {
    const seen = new Set(profiledColumns)
    for (const r of results) {
      if (r.summary.dependent) seen.add(r.summary.dependent)
      for (const fe of r.summary.fixedEffects ?? []) seen.add(fe)
      for (const c of r.summary.clusters?.variables ?? []) seen.add(c)
      for (const t of r.summary.terms ?? []) {
        const name = t.name.replace(/^"|"$/g, "").trim()
        if (name && !/^(?:intercept|\(intercept\)|const|_cons)$/i.test(name)) seen.add(name)
      }
    }
    return [...seen]
  }, [profiledColumns, results])

  const pythonResultOptions = useMemo<StataPythonResultOption[]>(() => {
    return results
      .filter((r) => !r.summary.arF && r.summary.terms.some((t) => t.estimate !== null && Number.isFinite(t.estimate)))
      .map((r) => ({
        id: r.id,
        label: r.summary.label || r.path.split("/").pop()?.replace(/\.json$/i, "") || r.path,
        rows: r.summary.terms
          .filter((t) => t.estimate !== null && Number.isFinite(t.estimate))
          .map((t) => ({
            name: t.name.replace(/^"|"$/g, "").trim(),
            estimate: t.estimate,
            ...(t.stdError !== null && Number.isFinite(t.stdError) ? { se: t.stdError } : {}),
          })),
      }))
  }, [results])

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

  const handleForkDelivery = (deliveryId: string) => {
    const target = deliveries.find((d) => d.id === deliveryId)
    if (!target?.threadId) return
    void api.fork(ws, target.threadId, {})
      .then(async (res) => {
        await refreshThreads()
        await openThread(res.id)
        fillPrompt(`基于交付「${target.title}」继续排查并复现目标论文回归表偏差。`)
      })
      .catch((err) => fail(err))
  }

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
          <LazyBoundary label="Stata 迁移" compact fallback={<p className="text-xs text-mute">正在加载…</p>}>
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
                pythonResultOptions={pythonResultOptions}
                onAnalyze={(relDir) => studioApi.analyzeStataProject(ws, relDir, doSource)}
                onCompare={(payload) => studioApi.compareStata(ws, payload)}
                onFillPrompt={fillPrompt}
                onClose={() => setTool("none")}
              />
            </div>
          </LazyBoundary>
        </div>
      ) : null}
      {tool === "pdf" ? (
        <div className="mt-2">
          <LazyBoundary label="论文表对照" compact fallback={<p className="text-xs text-mute">正在加载…</p>}>
            <PdfReplicationPanel
              pdfFiles={pdfFiles}
              deliveries={deliveryOpts}
              onExtract={(selectedKey) => {
                const entry = pdfEntryMap.get(selectedKey)
                return studioApi.extractPdfTables(ws, entry?.path ?? selectedKey, entry?.source ?? "inputs")
              }}
              onCompare={(targetTable, columnDeliveries) => studioApi.comparePdfTable(ws, targetTable, columnDeliveries)}
              onFillPrompt={fillPrompt}
              onForkDelivery={handleForkDelivery}
              onClose={() => setTool("none")}
            />
          </LazyBoundary>
        </div>
      ) : null}
      {recipeImportOpen ? (
        <LazyBoundary label="配方窗口" compact fallback={null}>
          <RecipeCapsuleModal
            open={recipeImportOpen}
            mode="import"
            availableColumns={availableColumns}
            onApply={(recipe, mapping) => studioApi.applyRecipe(ws, recipe, mapping)}
            onFillPrompt={fillPrompt}
            onClose={() => setRecipeImportOpen(false)}
          />
        </LazyBoundary>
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
