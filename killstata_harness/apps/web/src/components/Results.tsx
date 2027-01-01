import { ChartColumn, Check, Copy, FileText, SlidersHorizontal, TriangleAlert } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type { Delivery, SavedResult } from "../../../../packages/contract/src"
import { parseEventPeriod, toPlotPoints } from "../lib/plot-utils"
import { studioApi } from "../lib/studio-api"
import { compareOnly, focusStep, toggleCompare, useStore } from "../store"
import { ArFResultView } from "./ArFResultView"
import { DataEditorAuditCard } from "./DataEditorAuditCard"
import { LazyBoundary, retryableLazy } from "./ErrorBoundary"
import { CredibilityBadge, CrossCheckBadge, DeliveryProvenanceBadge } from "./Items"
import { SpecCurvePanel } from "./SpecCurvePanel"

const PlotStudio = retryableLazy(() => import("./PlotStudio").then((m) => ({ default: m.PlotStudio })))
export { parseEventPeriod, toPlotPoints }

/** 数字显示：只做格式化，不加显著性星号、不改口径。 */
export const fmt = (v: number | null, digits = 3) => {
  if (v === null || !Number.isFinite(v)) return "—"
  const a = Math.abs(v)
  if (a !== 0 && (a < 1e-3 || a >= 1e6)) return v.toExponential(2)
  return v.toFixed(digits)
}
const fmtP = (p: number | null) => (p === null || !Number.isFinite(p) ? "—" : p < 0.001 ? "<0.001" : p.toFixed(3))
const fmtPLabel = (p: number | null) => (p === null || !Number.isFinite(p) ? "p —" : p < 0.001 ? "p <0.001" : `p = ${p.toFixed(3)}`)
const cleanTermName = (name: string) => name.length >= 2 && name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1) : name
const INTERCEPT_TERM_RE = /^(?:intercept|\(intercept\)|const(?:ant)?|_cons|截距|常数项?)$/i
export const isInterceptTerm = (name: string) => INTERCEPT_TERM_RE.test(cleanTermName(name).trim())
export function extractSpecCurveDefaults(model: SavedResult) {
  const y = model.summary.dependent ?? undefined
  const nonIntercept = [...new Set(model.summary.terms.map((t) => cleanTermName(t.name).trim()).filter((n) => Boolean(n) && !isInterceptTerm(n)))]
  const treatment = nonIntercept[0]
  return {
    y,
    treatment,
    controls: nonIntercept.slice(1).filter((c) => c !== y && c !== treatment),
    fixedEffects: model.summary.fixedEffects,
    clusterVar: model.summary.clusters.variables[0] ?? null,
  }
}
const title = (r: SavedResult) => r.summary.label || r.path.split("/").pop()!.replace(/\.json$/i, "")
const clusterText = (r: SavedResult) => {
  const c = r.summary.clusters
  if (!c.variables.length) return null
  return c.variables.map((v) => (c.counts[v] != null ? `${v}（${c.counts[v]} 组）` : v)).join("、")
}

function charDisplayWidth(cp: number): number {
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6b) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x2fffd) ||
    (cp >= 0x30000 && cp <= 0x3fffd)
  ) return 2
  return 1
}

/** 按终端/等宽显示宽度截断标签（中日韩与全角字符计宽度 2），避免切裂代理对或裁切 SVG 左边距。 */
export function truncateByDisplayWidth(text: string, maxWidth = 16): string {
  let total = 0
  for (const ch of text) total += charDisplayWidth(ch.codePointAt(0) ?? 0)
  if (total <= maxWidth) return text
  const limit = Math.max(1, maxWidth - 1)
  let out = "", width = 0
  for (const ch of text) {
    const w = charDisplayWidth(ch.codePointAt(0) ?? 0)
    if (width + w > limit) break
    out += ch
    width += w
  }
  return out + "…"
}

const SUMMARY_ROWS: readonly [string, (r: SavedResult) => string][] = [
  ["因变量", (r) => r.summary.dependent ?? "—"],
  ["固定效应", (r) => (r.summary.fixedEffects.length ? r.summary.fixedEffects.join(" / ") : "—")],
  ["聚类", (r) => clusterText(r) ?? "—"],
  ["标准误", (r) => r.summary.vcovType ?? "—"],
  ["观测数 N", (r) => (r.summary.nobs ?? "—").toString()],
  ["估计", (r) => [r.summary.library, r.summary.modelClass].filter(Boolean).join(" ") || "—"],
]

const cleanTsvCell = (v: string) => v.replace(/[\t\r\n]+/g, " ")

/** 生成标准 TSV（含表头、全部系数/标准误/p 值与汇总行），严格不输出显著性星号。 */
export function buildResultsTsv(cols: SavedResult[]): string {
  const names = [...new Set(cols.flatMap((r) => r.summary.terms.map((t) => t.name)))]
  const lines: string[] = [["变量", ...cols.map((r) => cleanTsvCell(title(r)))].join("\t")]
  for (const n of names) {
    lines.push([cleanTsvCell(cleanTermName(n)), ...cols.map((r) => {
      const t = r.summary.terms.find((x) => x.name === n)
      return t ? fmt(t.estimate) : "—"
    })].join("\t"))
    lines.push(["", ...cols.map((r) => {
      const t = r.summary.terms.find((x) => x.name === n)
      return t ? `(${fmt(t.stdError)})` : ""
    })].join("\t"))
    lines.push(["", ...cols.map((r) => {
      const t = r.summary.terms.find((x) => x.name === n)
      return t ? fmtPLabel(t.p) : ""
    })].join("\t"))
  }
  for (const [label, fn] of SUMMARY_ROWS) {
    lines.push([label, ...cols.map((r) => cleanTsvCell(fn(r)))].join("\t"))
  }
  return lines.join("\n")
}

export type PlottableTerm = { name: string; est: number; se: number; lo: number; hi: number }
function extractPlottableTerms(terms: SavedResult["summary"]["terms"]): PlottableTerm[] {
  const out: PlottableTerm[] = []
  for (const t of terms) {
    if (t.estimate === null || t.stdError === null) continue
    if (!Number.isFinite(t.estimate) || !Number.isFinite(t.stdError) || t.stdError < 0) continue
    const margin = 1.96 * t.stdError
    const lo = t.estimate - margin, hi = t.estimate + margin
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue
    out.push({ name: cleanTermName(t.name), est: t.estimate, se: t.stdError, lo, hi })
  }
  return out
}

/** 95% 置信区间内嵌 SVG 系数图：零外部依赖，先按绝对极值归一化防溢出，绝不加显著性星号。 */
export function CoefPlot({ terms, label, totalPlottable }: { terms: PlottableTerm[]; label: string; totalPlottable?: number }) {
  if (!terms.length) return <p className="py-2 text-xs text-mute">没有可用于绘图的有限系数或标准误。</p>
  const rawMin = Math.min(0, ...terms.map((t) => t.lo)), rawMax = Math.max(0, ...terms.map((t) => t.hi))
  const maxAbs = Math.max(Math.abs(rawMin), Math.abs(rawMax))
  const scale = maxAbs > 0 ? maxAbs : 1
  if (!Number.isFinite(scale)) return null
  const sMin = rawMin / scale, sMax = rawMax / scale
  const sSpan = sMax - sMin
  const pad = sSpan < 1e-12 ? 1 : sSpan * 0.08
  const pMin = sMin - pad, pMax = sMax + pad, pSpan = pMax - pMin
  const rightTexts = terms.map((t) => `${fmt(t.est)} (${fmt(t.se)})`)
  const maxRightChars = Math.max(12, ...rightTexts.map((s) => s.length))
  const plotX0 = 132, plotW = 190, plotX1 = plotX0 + plotW
  const rightColW = Math.max(120, Math.ceil(maxRightChars * 6.8) + 18)
  const W = plotX1 + 10 + rightColW, rowH = 26, top = 10, bottom = 22
  const H = top + terms.length * rowH + bottom
  const toX = (v: number) => plotX0 + (((v / scale) - pMin) / pSpan) * (plotX1 - plotX0)
  const zeroX = toX(0)
  const minTick = pMin * scale, maxTick = pMax * scale
  const showMinTick = zeroX - plotX0 > 46, showMaxTick = plotX1 - zeroX > 46
  const truncated = totalPlottable !== undefined && totalPlottable > terms.length
  return (
    <div>
      <svg role="img" aria-label={`95% 置信区间系数图：${label}`} viewBox={`0 0 ${W} ${H}`} className="w-full max-w-full text-[11px]">
        <line x1={zeroX} y1={top - 2} x2={zeroX} y2={H - bottom + 2} stroke="var(--color-line-strong)" strokeWidth="1" strokeDasharray="3 3" />
        {terms.map((t, idx) => {
          const y = top + idx * rowH + rowH / 2
          const xLo = toX(t.lo), xHi = toX(t.hi), xEst = toX(t.est)
          const name = truncateByDisplayWidth(t.name, 16)
          return (
            <g key={`${t.name}:${idx}`}>
              <text x={plotX0 - 8} y={y + 3.5} textAnchor="end" fill="var(--color-soft)" className="font-mono text-[10.5px]">
                <title>{t.name}</title>
                {name}
              </text>
              <line x1={xLo} y1={y} x2={xHi} y2={y} stroke="var(--color-soft)" strokeWidth="1.5" />
              <line x1={xLo} y1={y - 3.5} x2={xLo} y2={y + 3.5} stroke="var(--color-soft)" strokeWidth="1.2" />
              <line x1={xHi} y1={y - 3.5} x2={xHi} y2={y + 3.5} stroke="var(--color-soft)" strokeWidth="1.2" />
              <circle cx={xEst} cy={y} r={3.5} fill="var(--color-accent)" />
              <text x={plotX1 + 10} y={y + 3.5} fill="var(--color-ink)" className="num font-mono text-[10.5px]">{rightTexts[idx]}</text>
            </g>
          )
        })}
        <line x1={plotX0} y1={H - bottom + 2} x2={plotX1} y2={H - bottom + 2} stroke="var(--color-line)" strokeWidth="1" />
        {showMinTick ? <text x={plotX0} y={H - 5} textAnchor="start" fill="var(--color-mute)" className="num text-[9.5px]">{fmt(minTick, 2)}</text> : null}
        <text x={zeroX} y={H - 5} textAnchor="middle" fill="var(--color-mute)" className="num text-[9.5px]">0</text>
        {showMaxTick ? <text x={plotX1} y={H - 5} textAnchor="end" fill="var(--color-mute)" className="num text-[9.5px]">{fmt(maxTick, 2)}</text> : null}
      </svg>
      {truncated ? <p className="mt-1 text-[11px] text-mute">仅绘制前 {terms.length} 项（共 {totalPlottable} 项）</p> : null}
    </div>
  )
}

function findDeliveryForResult(deliveries: readonly Delivery[] | undefined, r: Pick<SavedResult, "threadId" | "path">): Delivery | undefined {
  if (!deliveries?.length) return undefined
  let latest: Delivery | undefined
  for (const d of deliveries) {
    if (d.threadId !== r.threadId) continue
    if (d.ledger?.mainResult !== r.path && !d.files?.some((f) => f.path === r.path)) continue
    if (!latest || (d.createdAt ?? 0) >= (latest.createdAt ?? 0)) latest = d
  }
  return latest
}

function ResultDeliveryBadges({ delivery, isMain }: { delivery?: Delivery; isMain?: boolean }) {
  if (!delivery) {
    return <span className="shrink-0 rounded-full border border-line bg-hover px-2 py-px text-[11px] font-medium text-soft">过程结果</span>
  }
  const hasProvenance = delivery.reproduction?.status === "reproduced" && (delivery.provenance === "managed" || delivery.provenance === "script_reproduced")
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
      {hasProvenance ? (
        <DeliveryProvenanceBadge delivery={delivery} />
      ) : (
        <span className="shrink-0 rounded-full border border-ok/30 bg-ok-soft px-2 py-px text-[11px] font-medium text-ok">已交付</span>
      )}
      {isMain ? <CrossCheckBadge delivery={delivery} /> : null}
      {isMain ? <CredibilityBadge delivery={delivery} hideWhenCrossChecked /> : null}
    </div>
  )
}

function OrdinaryResultCard({ r, cmd, delivery }: { r: SavedResult; cmd: unknown; delivery?: Delivery }) {
  const s = r.summary
  const [view, setView] = useState<"table" | "plot">("table")
  const [studioOpen, setStudioOpen] = useState(false)
  const wsId = useStore((st) => st?.workspaceId)
  const keyStats = (s as { keyStats?: { label: string; value: string }[] }).keyStats
  const facts = [s.dependent ? `因变量 ${s.dependent}` : null, [s.library, s.modelClass].filter(Boolean).join(" "), s.vcovType ? `标准误 ${s.vcovType}` : null,
    s.nobs != null ? `N = ${s.nobs}` : null, clusterText(r) ? `聚类 ${clusterText(r)}` : null, s.fixedEffects.length ? `固定效应 ${s.fixedEffects.join("、")}` : null,
    ...(keyStats?.length ? keyStats.map((k) => `${k.label} ${k.value}`) : [])].filter(Boolean) as string[]
  const shown = s.terms.slice(0, 4)
  const allPlottable = extractPlottableTerms(s.terms)
  const plotTerms = allPlottable.slice(0, 6)
  const hasPlot = plotTerms.length > 0 || Boolean(s.plotSpec), isPlotView = view === "plot" && hasPlot
  const directSpecPlot = Boolean(s.plotSpec)
  const openStudio = studioOpen || directSpecPlot
  const shownCount = isPlotView ? plotTerms.length : shown.length
  return (
    <article aria-label={`模型结果：${title(r)}`} className="rise overflow-hidden rounded-xl border border-line bg-card shadow-card">
      <div className="flex flex-wrap items-center gap-2 px-3.5 pt-3">
        <ChartColumn size={15} className="shrink-0 text-accent" />
        <h3 className="min-w-0 flex-1 truncate text-[13.5px] font-semibold" title={r.path}>{title(r)}</h3>
        {hasPlot ? (
          <div className="inline-flex shrink-0 rounded-md border border-line bg-sunk p-0.5 text-[11px]">
            <button type="button" aria-pressed={view === "table"} onClick={() => setView("table")} className={`rounded px-1.5 py-0.5 ${view === "table" ? "bg-card font-medium text-ink shadow-card" : "text-mute hover:text-ink"}`}>表</button>
            <button type="button" aria-pressed={view === "plot"} onClick={() => setView("plot")} className={`rounded px-1.5 py-0.5 ${view === "plot" ? "bg-card font-medium text-ink shadow-card" : "text-mute hover:text-ink"}`}>图</button>
          </div>
        ) : null}
        <ResultDeliveryBadges delivery={delivery} isMain={delivery?.ledger?.mainResult === r.path} />
      </div>
      {facts.length ? <p className="mt-1 px-3.5 text-xs text-mute">{facts.join(" · ")}</p> : null}
      <div className="mt-2.5 overflow-x-auto px-3.5 pb-1">
        {isPlotView ? (
          <div className="space-y-2">
            {!directSpecPlot ? <div className="flex justify-end"><button type="button" aria-expanded={studioOpen} onClick={() => setStudioOpen((v) => !v)} className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2 py-0.5 text-[11px] font-medium text-soft hover:bg-hover hover:text-ink"><SlidersHorizontal size={11} aria-hidden /><span>{studioOpen ? "收起精修" : "精修样式"}</span></button></div> : null}
            {openStudio ? (
              <LazyBoundary label="图表精修" compact fallback={<p className="text-xs text-mute">正在加载图表精修室…</p>}>
                <PlotStudio
                  points={toPlotPoints(allPlottable)}
                  plotSpec={s.plotSpec}
                  initialTitle={s.plotSpec?.title || title(r)}
                  onExportPdf={wsId ? (payload) => studioApi.exportPlotPdf(wsId, payload) : undefined}
                  onClose={() => { setStudioOpen(false); if (directSpecPlot) setView("table") }}
                />
              </LazyBoundary>
            ) : (
              <div className="rounded-lg border border-line bg-sunk/40 p-2"><CoefPlot terms={plotTerms} label={title(r)} totalPlottable={allPlottable.length} /></div>
            )}
          </div>
        ) : (
          <table className="ks-three-line">
            <thead>
              <tr><th className="text-left">变量</th><th className="text-right">系数 (标准误)</th><th className="text-right">p</th></tr>
            </thead>
            <tbody>
              {shown.map((t) => (
                <tr key={t.name}>
                  <td className="font-mono text-[12px] text-ink">{cleanTermName(t.name)}</td>
                  <td className="text-right font-medium text-ink">{fmt(t.estimate)}<span className="ml-1 font-normal text-mute">({fmt(t.stdError)})</span></td>
                  <td className="text-right text-soft">{fmtP(t.p)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="mt-2 flex items-center justify-between gap-2 border-t border-line px-3.5 py-2 text-xs">
        <div className="flex min-w-0 items-center gap-2.5 text-mute">
          <span>{s.termCount > shownCount ? `前 ${shownCount} / ${s.termCount} 项` : `共 ${s.termCount} 项`}</span>
          {cmd && r.itemId ? <button onClick={() => focusStep(r.itemId!)} className="font-medium text-soft hover:text-ink hover:underline">查看这一步</button> : null}
        </div>
        <button onClick={() => compareOnly(r.id)} className="shrink-0 font-medium text-accent hover:underline">在画布中查看与比较</button>
      </div>
    </article>
  )
}

/** 流里的模型结果卡：期刊三线表与 95% CI 系数图切换，保留溯源按钮与交付状态徽标。 */
export function ResultCard({ r }: { r: SavedResult }) {
  const s = r.summary
  const cmd = useStore((st) => (r.itemId ? st?.items?.find((i) => i.id === r.itemId && i.type === "commandExecution") : undefined))
  const delivery = useStore((st) => findDeliveryForResult(st?.deliveries, r))
  if (s.arF) return (
    <article aria-label={`模型结果：${title(r)}`} className="rise min-w-0 max-w-full rounded-xl border border-line bg-card shadow-card">
      <div className="flex min-w-0 flex-wrap items-center gap-2 px-3.5 pt-3">
        <ChartColumn size={15} className="shrink-0 text-accent" />
        <h3 className="min-w-0 flex-1 truncate text-[13.5px] font-medium" title={r.path}>{title(r)}</h3>
        <ResultDeliveryBadges delivery={delivery} isMain={delivery?.ledger?.mainResult === r.path} />
      </div>
      <div className="min-w-0 px-3.5 py-3 [&>article]:rounded-none [&>article]:border-0 [&>article]:bg-transparent [&>article]:p-0">
        <ArFResultView result={s.arF} />
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-line px-3.5 py-2 text-xs">
        <div className="flex min-w-0 items-center gap-2.5 text-mute">
          <span className="min-w-0 break-all">{r.path}</span>
          {cmd && r.itemId ? <button onClick={() => focusStep(r.itemId!)} className="shrink-0 font-medium text-soft hover:text-ink hover:underline">查看这一步</button> : null}
        </div>
        <button onClick={() => compareOnly(r.id)} className="shrink-0 font-medium text-accent hover:underline">在画布中查看置信集</button>
      </div>
    </article>
  )
  return <OrdinaryResultCard r={r} cmd={cmd} delivery={delivery} />
}

/** 画布“结果”页：聚焦当前研究结果；单模型支持“表 / 图”切换，多模型提供紧凑对比栏并排展示三线表。 */
export function ResultsCompare({ defaultView = "table", results: resultsProp, deliveries: deliveriesProp }: { defaultView?: "table" | "plot"; results?: SavedResult[]; deliveries?: Delivery[] } = {}) {
  const workspaceId = useStore((s) => s.workspaceId)
  const threadId = useStore((s) => s.threadId)
  const storeAll = useStore((s) => s.results)
  const storeCompare = useStore((s) => s.compare)
  const storeDeliveries = useStore((s) => s.deliveries)
  const [localCompare, setLocalCompare] = useState<string[]>([])
  const [view, setView] = useState<"table" | "plot">(defaultView)
  const [studioOpen, setStudioOpen] = useState(false)
  const [specCurveOpen, setSpecCurveOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [copiedWord, setCopiedWord] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const copyWordTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => {
    if (copyTimer.current !== undefined) clearTimeout(copyTimer.current)
    if (copyWordTimer.current !== undefined) clearTimeout(copyWordTimer.current)
  }, [])

  const isStatic = resultsProp !== undefined
  const allDeliveries = deliveriesProp ?? (isStatic ? [] : storeDeliveries)
  const related = useMemo(
    () => (isStatic
      ? [...resultsProp].sort((a, b) => a.modifiedAt - b.modifiedAt)
      : threadId ? storeAll.filter((r) => r.threadId === threadId).sort((a, b) => a.modifiedAt - b.modifiedAt) : []),
    [isStatic, resultsProp, storeAll, threadId],
  )
  const compare = isStatic ? localCompare : storeCompare
  if (!related.length) {
    return (
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 px-1 py-2">
          <p className="text-[13px] leading-relaxed text-mute">模型保存结果后，会在这里以三线表和系数图呈现。</p>
          {!isStatic && workspaceId ? (
            <button
              type="button"
              aria-expanded={specCurveOpen}
              onClick={() => setSpecCurveOpen((v) => !v)}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-card px-2 py-0.5 text-[11px] font-medium text-soft hover:bg-hover hover:text-ink"
            >
              <SlidersHorizontal size={11} aria-hidden />
              <span>规格曲线</span>
            </button>
          ) : null}
        </div>
        {specCurveOpen && !isStatic && workspaceId ? (
          <SpecCurvePanel key={workspaceId} workspaceId={workspaceId} staticView={false} />
        ) : null}
      </div>
    )
  }
  const picked = related.filter((r) => compare.includes(r.id))
  const selected = picked.length ? picked : related.slice(-1)
  const arFResults = selected.filter((r) => r.summary.arF)
  const cols = selected.filter((r) => !r.summary.arF)
  const names = [...new Set(cols.flatMap((r) => r.summary.terms.map((t) => t.name)))]
  const vcov = new Set(cols.map((r) => r.summary.vcovType ?? "未知"))
  const nobs = new Set(cols.map((r) => r.summary.nobs))
  const isSingle = cols.length === 1
  const single = isSingle ? cols[0]! : undefined
  const singleDelivery = single ? findDeliveryForResult(allDeliveries, single) : undefined
  const activeDelivery = singleDelivery ?? cols.map((c) => findDeliveryForResult(allDeliveries, c)).find(Boolean)
  const primaryModel = single ?? cols[0]
  const specDefaults = primaryModel ? extractSpecCurveDefaults(primaryModel) : undefined
  const singleHasProvenance = singleDelivery?.reproduction?.status === "reproduced" && (singleDelivery.provenance === "managed" || singleDelivery.provenance === "script_reproduced")
  const allPlotTerms = single ? extractPlottableTerms(single.summary.terms) : []
  const plotTerms = allPlotTerms.slice(0, 8)
  const singlePlotSpec = single?.summary.plotSpec, hasSinglePlot = plotTerms.length > 0 || Boolean(singlePlotSpec)
  const showPlot = isSingle && view === "plot" && hasSinglePlot
  const directSingleSpec = Boolean(singlePlotSpec)
  const showStudio = showPlot && (studioOpen || directSingleSpec)

  const toggleId = (id: string) => {
    if (isStatic) setLocalCompare((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
    else toggleCompare(id)
  }

  const onSelectToggle = (id: string) => {
    if (selected.length === 1 && selected[0]?.id === id) return
    if (picked.length === 0) {
      const currentId = selected[0]?.id
      if (currentId && currentId !== id) toggleId(currentId)
      toggleId(id)
      return
    }
    toggleId(id)
  }

  const copyTable = async () => {
    if (!cols.length) return
    const tsv = buildResultsTsv(cols)
    try {
      await navigator.clipboard?.writeText(tsv)
      setCopied(true)
      if (copyTimer.current !== undefined) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => { setCopied(false); copyTimer.current = undefined }, 1800)
    } catch { /* 无剪贴板权限时静默忽略 */ }
  }

  const copyTableWord = async () => {
    if (!cols.length) return
    try {
      const { copyAsWord, resultsToWordHtml } = await import("../omml")
      await copyAsWord(resultsToWordHtml(cols), buildResultsTsv(cols))
      setCopiedWord(true)
      if (copyWordTimer.current !== undefined) clearTimeout(copyWordTimer.current)
      copyWordTimer.current = setTimeout(() => { setCopiedWord(false); copyWordTimer.current = undefined }, 1800)
    } catch { /* 无剪贴板权限时静默忽略 */ }
  }

  return (
    <div className="space-y-3">
      {related.length >= 2 ? (
        <div role="group" aria-label="模型对比选择" className="flex flex-wrap items-center gap-1.5">
          {related.map((r) => {
            const active = selected.some((x) => x.id === r.id)
            return (
              <button
                key={r.id}
                type="button"
                aria-pressed={active}
                title={title(r)}
                onClick={() => onSelectToggle(r.id)}
                className={`max-w-[260px] truncate rounded-md border px-2 py-1 text-xs transition-colors ${active ? "border-accent/40 bg-accent-soft font-medium text-accent" : "border-line bg-card text-soft hover:bg-hover hover:text-ink"}`}
              >
                {title(r)}{r.summary.arF ? " · AR-F" : ""}
              </button>
            )
          })}
        </div>
      ) : null}
      {arFResults.length ? (
        <section aria-label="AR-F置信集查看" className="min-w-0 space-y-3">
          <p role="note" className="text-xs leading-relaxed text-mute">AR-F结果是置信集，不适用于普通系数比较；下方完整展示所选置信集。</p>
          {arFResults.map((r) => <section key={r.id} className="min-w-0 space-y-1"><h4 className="break-words text-xs font-medium">{title(r)}</h4><ArFResultView result={r.summary.arF!} /></section>)}
        </section>
      ) : null}
      {cols.length > 1 && (vcov.size > 1 || nobs.size > 1) ? (
        <p role="note" className="flex items-start gap-2 rounded-lg bg-warn-soft px-3 py-2 text-xs leading-relaxed text-warn">
          <TriangleAlert size={13} className="mt-0.5 shrink-0" />
          <span>{vcov.size > 1 ? `标准误类型不同（${[...vcov].join("、")}）` : ""}{vcov.size > 1 && nobs.size > 1 ? "；" : ""}{nobs.size > 1 ? "观测数不同" : ""}，对比时请留意口径差异。</span>
        </p>
      ) : null}
      {cols.length ? (
        <section className="rounded-xl border border-line bg-card p-3 shadow-card">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            {single ? (
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                <h4 className="min-w-0 truncate text-xs font-semibold text-ink" title={single.path}>
                  {showStudio
                    ? (singlePlotSpec?.title || title(single))
                    : showPlot
                      ? `${singlePlotSpec?.title || "95% 置信区间系数图"} · ${title(single)}`
                      : title(single)}
                </h4>
                {singleDelivery && singleHasProvenance ? <DeliveryProvenanceBadge delivery={singleDelivery} /> : null}
                {singleDelivery && singleDelivery.ledger?.mainResult === single.path ? <CrossCheckBadge delivery={singleDelivery} /> : null}
                {singleDelivery && singleDelivery.ledger?.mainResult === single.path ? <CredibilityBadge delivery={singleDelivery} hideWhenCrossChecked /> : null}
              </div>
            ) : <span className="flex-1" />}
            <div className="flex shrink-0 items-center gap-1.5">
              {!showPlot ? (
                <>
                  <button
                    type="button"
                    onClick={() => void copyTable()}
                    className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2 py-0.5 text-[11px] font-medium text-soft hover:bg-hover hover:text-ink"
                  >
                    {copied ? <Check size={11} aria-hidden className="text-ok" /> : <Copy size={11} aria-hidden />}
                    <span>{copied ? "已复制" : "复制表格"}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void copyTableWord()}
                    className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2 py-0.5 text-[11px] font-medium text-soft hover:bg-hover hover:text-ink"
                  >
                    {copiedWord ? <Check size={11} aria-hidden className="text-ok" /> : <FileText size={11} aria-hidden />}
                    <span>{copiedWord ? "已复制" : "复制为 Word"}</span>
                  </button>
                </>
              ) : null}
              {showPlot && !directSingleSpec ? (
                <button
                  type="button"
                  aria-expanded={showStudio}
                  onClick={() => setStudioOpen((v) => !v)}
                  className="inline-flex items-center rounded-md border border-line bg-card px-2 py-0.5 text-[11px] font-medium text-soft hover:bg-hover hover:text-ink"
                >
                  {showStudio ? "收起精修" : "精修样式"}
                </button>
              ) : null}
              {single && hasSinglePlot ? (
                <div className="inline-flex shrink-0 rounded-md border border-line bg-sunk p-0.5 text-[11px]">
                  <button type="button" aria-pressed={view === "table"} onClick={() => { setView("table"); setStudioOpen(false) }} className={`rounded px-1.5 py-0.5 ${view === "table" ? "bg-card font-medium text-ink shadow-card" : "text-mute hover:text-ink"}`}>表</button>
                  <button type="button" aria-pressed={view === "plot"} onClick={() => setView("plot")} className={`rounded px-1.5 py-0.5 ${view === "plot" ? "bg-card font-medium text-ink shadow-card" : "text-mute hover:text-ink"}`}>图</button>
                </div>
              ) : null}
            </div>
          </div>
          {showPlot ? (
            showStudio ? (
              <LazyBoundary label="图表精修" compact fallback={<p className="text-xs text-mute">正在加载图表精修室…</p>}>
                <PlotStudio
                  key={single!.id}
                  points={toPlotPoints(allPlotTerms)}
                  plotSpec={singlePlotSpec}
                  initialTitle={singlePlotSpec?.title || title(single!)}
                  onExportPdf={workspaceId && !isStatic ? (payload) => studioApi.exportPlotPdf(workspaceId, payload) : undefined}
                  onClose={() => { setStudioOpen(false); if (directSingleSpec) setView("table") }}
                />
              </LazyBoundary>
            ) : (
              <CoefPlot terms={plotTerms} label={title(single!)} totalPlottable={allPlotTerms.length} />
            )
          ) : (
            <div className="thin-scroll overflow-x-auto">
              <table className="ks-three-line">
                <thead>
                  <tr>
                    <th className="text-left">变量</th>
                    {cols.map((r) => <th key={r.id} className="text-right whitespace-nowrap"><span className="inline-block max-w-[160px] truncate align-bottom" title={title(r)}>{title(r)}</span></th>)}
                  </tr>
                </thead>
                <tbody>
                  {names.map((n) => (
                    <tr key={n}>
                      <td className="font-mono text-[12px]">{cleanTermName(n)}</td>
                      {cols.map((r) => {
                        const t = r.summary.terms.find((x) => x.name === n)
                        return (
                          <td key={r.id} className="text-right whitespace-nowrap">
                            {t ? (
                              <>
                                {fmt(t.estimate)}
                                <span className="block text-[11px] text-mute">({fmt(t.stdError)})</span>
                                <span className="block text-[10.5px] text-mute">{fmtPLabel(t.p)}</span>
                              </>
                            ) : <span className="text-mute">—</span>}
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                  {SUMMARY_ROWS.map(([k, f], idx) => (
                    <tr key={k} className={`${idx === 0 ? "ks-three-line-sep" : ""} text-soft`}>
                      <td className="text-xs text-mute">{k}</td>
                      {cols.map((r) => <td key={r.id} className="text-right text-xs whitespace-nowrap"><span className="inline-block max-w-[170px] truncate align-bottom" title={f(r)}>{f(r)}</span></td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}
      {cols.length ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[11px] text-mute">括号里是标准误，下方为 p 值；仅转述结果文件数值，不作显著性判定。</p>
          <button
            type="button"
            aria-expanded={specCurveOpen}
            onClick={() => setSpecCurveOpen((v) => !v)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-card px-2 py-0.5 text-[11px] font-medium text-soft hover:bg-hover hover:text-ink"
          >
            <SlidersHorizontal size={11} aria-hidden />
            <span>规格曲线</span>
          </button>
        </div>
      ) : null}
      {activeDelivery ? (
        <DataEditorAuditCard key={`${workspaceId ?? ""}:${activeDelivery.id}`} workspaceId={workspaceId} deliveryId={activeDelivery.id} staticView={isStatic} />
      ) : null}
      {specCurveOpen && cols.length ? (
        <SpecCurvePanel key={workspaceId ?? "static"} workspaceId={workspaceId} defaults={specDefaults} staticView={isStatic} />
      ) : null}
    </div>
  )
}
