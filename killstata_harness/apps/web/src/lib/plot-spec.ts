// kausal_plot_spec@1 前端清洗、稳健离群断轴检测（与 Python plot_export_kinds.py 同口径）与坐标域工具。
import type { PlotSpecKind, PlotSpecV1 } from "../../../../packages/contract/src"
import { computeScaledPlotDomain, type PlotTick, type ScaledPlotDomain } from "./plot-utils"

export type PlotPalette = "aer" | "economic_research" | "slate_blue" | "indigo" | "mono_print"
export type PlotCiLevel = 90 | 95 | 99
export type PlotRefLine = "dashed" | "solid" | "none"

export type PlotPoint = {
  label: string
  estimate: number
  se: number
  isRef?: boolean
  period?: number
}

export type PlotStyle = {
  palette: PlotPalette
  ciLevel: PlotCiLevel
  refLine: PlotRefLine
  refValue?: number
  title: string
  xLabel: string
  yLabel: string
}

export type PlotPdfPayload = {
  title: string
  subtitle?: string
  xLabel: string
  yLabel: string
  points?: PlotPoint[]
  plotSpec?: PlotSpecV1
  clipOutliers?: boolean
  style: Omit<PlotStyle, "title" | "xLabel" | "yLabel">
}

export type PaletteSpec = {
  id: PlotPalette
  label: string
  point: string
  ci: string
  line: string
  ref: string
  swatch: string
}

export type PlotRenderKind = PlotSpecKind | "forest"

export type PlotReadout = {
  title: string
  badge?: string
  metrics: string[]
}

export type OutlierPointState = {
  pointClip: "up" | "down" | null
  ciClipHigh: boolean
  ciClipLow: boolean
}

export type OutlierBreakResult = {
  hasOutliers: boolean
  fullDomain: ScaledPlotDomain
  focusedDomain: ScaledPlotDomain
  displayMin: number
  displayMax: number
  hasTopBreak: boolean
  hasBottomBreak: boolean
  pointStates: OutlierPointState[]
}

export type LinearAxisDomain = {
  min: number
  max: number
  span: number
  toRatio: (v: number) => number
  ticks: (count?: number) => PlotTick[]
}

export const PALETTES: readonly PaletteSpec[] = [
  { id: "aer", label: "AER", point: "#1d3557", ci: "#457b9d", line: "#1d3557", ref: "#64748b", swatch: "#1d3557" },
  { id: "economic_research", label: "《经济研究》", point: "#8b1e24", ci: "#a63a40", line: "#8b1e24", ref: "#64748b", swatch: "#8b1e24" },
  { id: "slate_blue", label: "冷灰蓝", point: "#334155", ci: "#64748b", line: "#334155", ref: "#64748b", swatch: "#334155" },
  { id: "indigo", label: "靛蓝", point: "#4338ca", ci: "#4f46e5", line: "#4338ca", ref: "#64748b", swatch: "#4338ca" },
  { id: "mono_print", label: "黑白印刷", point: "#111827", ci: "#374151", line: "#111827", ref: "#4b5563", swatch: "#111827" },
]

export const PLOT_CI_Z: Record<PlotCiLevel, number> = {
  90: 1.645,
  95: 1.96,
  99: 2.576,
}

export const CI_LEVELS: readonly PlotCiLevel[] = [90, 95, 99]
export const REF_LINES: ReadonlyArray<{ id: PlotRefLine; label: string }> = [
  { id: "dashed", label: "虚线" },
  { id: "solid", label: "实线" },
  { id: "none", label: "隐藏" },
]

export const FONT_SANS = 'Inter, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif'
export const FONT_MONO = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace'

const OUTLIER_THRESHOLD = 3.5
const CONTROL_RE = /[\x00-\x1f\x7f]/g

export function fmtNum(v: number, digits = 3): string {
  if (!Number.isFinite(v)) return "—"
  const norm = Math.abs(v) < 10 ** -(digits + 2) ? 0 : v
  const abs = Math.abs(norm)
  if (abs !== 0 && (abs < 1e-4 || abs >= 1e6)) return norm.toExponential(2)
  const out = norm.toFixed(digits)
  return /^-0(?:\.0+)?$/.test(out) ? out.slice(1) : out
}

export function fmtShortNum(v: number): string {
  if (!Number.isFinite(v)) return "—"
  const abs = Math.abs(v)
  if (abs !== 0 && (abs < 1e-3 || abs >= 1e4)) return v.toExponential(2)
  const out = v.toFixed(2)
  return /^-0(?:\.0+)?$/.test(out) ? out.slice(1) : out
}

export function fmtPValue(v: number): string {
  if (!Number.isFinite(v)) return "—"
  return v < 0.001 ? "p < 0.001" : `p = ${v.toFixed(3)}`
}

export function tickDigitsForSpan(span: number): number {
  const s = Math.abs(span)
  if (!Number.isFinite(s)) return 2
  if (s > 0 && s < 0.005) return 4
  if (s > 0 && s < 0.05) return 3
  return 2
}

export function safeFileStem(title: string): string {
  const cleaned = title.trim().replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "")
  return cleaned ? cleaned.slice(0, 60) : "kausal-plot"
}

export function defaultLabelsForKind(kind: PlotRenderKind): { title: string; xLabel: string; yLabel: string } {
  switch (kind) {
    case "placebo_density":
      return { title: "安慰剂检验分布", xLabel: "安慰剂估计效应", yLabel: "密度" }
    case "rdd_binscatter":
      return { title: "断点回归分箱图", xLabel: "驱动变量", yLabel: "结果变量" }
    case "scm_trajectory":
      return { title: "合成控制轨迹对比", xLabel: "时期", yLabel: "结果变量" }
    case "event_study":
      return { title: "系数估计图", xLabel: "相对时期", yLabel: "估计系数" }
    default:
      return { title: "系数估计图", xLabel: "估计系数", yLabel: "" }
  }
}

function cleanStr(v: unknown, maxLen: number): string | undefined {
  if (typeof v !== "string") return undefined
  const s = v.replace(CONTROL_RE, " ").trim()
  return s ? s.slice(0, maxLen) : undefined
}

function isFin(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v)
}

function quantileSorted(sorted: readonly number[], q: number): number {
  const n = sorted.length
  if (n === 0) return 0
  if (n === 1) return sorted[0]!
  const pos = Math.max(0, Math.min(1, q)) * (n - 1)
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return sorted[lo]!
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo)
}

function median(vals: readonly number[]): number {
  if (!vals.length) return 0
  return quantileSorted([...vals].sort((a, b) => a - b), 0.5)
}

/** 通用防溢出线性坐标域（用于安慰剂密度、RDD 分箱、SCM 轨迹）。 */
export function computeLinearDomain(
  values: readonly number[],
  padRatio = 0.08,
  opts: { clampMinZero?: boolean } = {},
): LinearAxisDomain {
  const finite = values.filter((v) => Number.isFinite(v))
  const rawMin = finite.length ? Math.min(...finite) : -1
  const rawMax = finite.length ? Math.max(...finite) : 1
  const maxAbs = Math.max(Math.abs(rawMin), Math.abs(rawMax))
  const scale = Number.isFinite(maxAbs) && maxAbs > 0 ? maxAbs : 1
  const nMin = rawMin / scale
  const nMax = rawMax / scale
  const nSpan = nMax - nMin
  const pad = !Number.isFinite(nSpan) || nSpan < 1e-12 ? 0.5 : nSpan * padRatio
  const sMin = opts.clampMinZero ? Math.max(0, nMin - pad) : nMin - pad
  const sMax = nMax + pad
  const sSpan = sMax - sMin || 1
  const min = sMin * scale
  const max = sMax * scale
  const span = Number.isFinite(max - min) && max > min ? max - min : 1
  return {
    min,
    max,
    span,
    toRatio: (v: number) => {
      if (!Number.isFinite(v)) return 0.5
      const r = (v / scale - sMin) / sSpan
      return Number.isFinite(r) ? Math.max(-0.5, Math.min(1.5, r)) : 0.5
    },
    ticks: (count = 5) => {
      if (count <= 1) return [{ ratio: 0.5, value: (min + max) / 2 }]
      return Array.from({ length: count }, (_, i) => {
        const ratio = i / (count - 1)
        const value = (sMin + ratio * sSpan) * scale
        return { ratio, value: Number.isFinite(value) ? value : 0 }
      })
    },
  }
}

function computePaddedScaledDomain(
  points: readonly PlotPoint[],
  zMax: number,
  refLine: PlotRefLine,
  refValue: number,
  padRatio: number,
): ScaledPlotDomain {
  const vals: number[] = [0]
  if (refLine !== "none" && Number.isFinite(refValue)) vals.push(refValue)
  for (const p of points) {
    if (!Number.isFinite(p.estimate) || !Number.isFinite(p.se) || p.se < 0) continue
    vals.push(p.estimate)
    if (!p.isRef) {
      const half = p.se * zMax
      const lo = p.estimate - half
      const hi = p.estimate + half
      if (Number.isFinite(lo) && Number.isFinite(hi)) vals.push(lo, hi)
    }
  }
  const rawMin = vals.length ? Math.min(...vals) : -1
  const rawMax = vals.length ? Math.max(...vals) : 1
  const maxAbs = Math.max(Math.abs(rawMin), Math.abs(rawMax))
  const scale = Number.isFinite(maxAbs) && maxAbs > 0 ? maxAbs : 1
  const nMin = rawMin / scale
  const nMax = rawMax / scale
  const nSpan = nMax - nMin
  const pad = !Number.isFinite(nSpan) || nSpan < 1e-12 ? 1 : nSpan * padRatio
  const sMin = nMin - pad
  const sMax = nMax + pad
  const sSpan = sMax - sMin || 1
  const scaledSpan = sSpan * scale
  const span = Number.isFinite(scaledSpan) && scaledSpan > 0 ? scaledSpan : Number.MAX_VALUE
  return {
    scale,
    sMin,
    sMax,
    sSpan,
    span,
    toRatio: (v: number) => {
      if (!Number.isFinite(v)) return 0.5
      const r = (v / scale - sMin) / sSpan
      return Number.isFinite(r) ? Math.max(-0.5, Math.min(1.5, r)) : 0.5
    },
    ticks: (count = 5) => {
      if (count <= 1 || !Number.isFinite(sSpan)) return [{ ratio: 0.5, value: 0 }]
      return Array.from({ length: count }, (_, i) => {
        const ratio = i / (count - 1)
        const sVal = sMin + ratio * sSpan
        const raw = sVal * scale
        return { ratio, value: Number.isFinite(raw) ? raw : Math.sign(sVal) * Number.MAX_VALUE }
      })
    },
  }
}

/** 稳健离群点/极宽置信区间检测与断轴区间计算（中位数 + IQR/MAD > 3.5× 且正常点 >= 3），与 Python 同口径。 */
export function computeOutlierBreakDomain(
  points: readonly PlotPoint[],
  zMax: number,
  refLine: PlotRefLine,
  refValue: number,
): OutlierBreakResult {
  const fullDomain = computeScaledPlotDomain(points, zMax, refLine, refValue)
  const fullMin = fullDomain.sMin * fullDomain.scale
  const fullMax = fullDomain.sMax * fullDomain.scale
  const defaultStates: OutlierPointState[] = points.map(() => ({ pointClip: null, ciClipHigh: false, ciClipLow: false }))
  const noBreak: OutlierBreakResult = {
    hasOutliers: false,
    fullDomain,
    focusedDomain: fullDomain,
    displayMin: fullMin,
    displayMax: fullMax,
    hasTopBreak: false,
    hasBottomBreak: false,
    pointStates: defaultStates,
  }
  if (points.length < 4) return noBreak

  const ests = points.map((p) => p.estimate)
  const halfs = points.map((p) => (p.isRef ? 0 : p.se * zMax))
  const sortedEsts = [...ests].sort((a, b) => a - b)
  const med = quantileSorted(sortedEsts, 0.5)
  const iqr = quantileSorted(sortedEsts, 0.75) - quantileSorted(sortedEsts, 0.25)
  const madScale = 1.4826 * median(ests.map((e) => Math.abs(e - med)))
  const nonRefHalfs = halfs.filter((h, i) => !points[i]!.isRef && h > 0 && Number.isFinite(h))
  const robustScale = Math.max(iqr, madScale, nonRefHalfs.length ? median(nonRefHalfs) : 0)
  if (!Number.isFinite(robustScale) || robustScale <= 1e-12) return noBreak

  const thresh = OUTLIER_THRESHOLD * robustScale
  const normalPoints: PlotPoint[] = []
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!
    const isOut = Math.abs(ests[i]! - med) > thresh || (!p.isRef && halfs[i]! > thresh)
    if (!isOut) normalPoints.push(p)
  }
  if (normalPoints.length < 3 || normalPoints.length === points.length) return noBreak

  const focusedDomain = computePaddedScaledDomain(normalPoints, zMax, refLine, refValue, 0.16)
  const displayMin = focusedDomain.sMin * focusedDomain.scale
  const displayMax = focusedDomain.sMax * focusedDomain.scale
  if (!Number.isFinite(displayMin) || !Number.isFinite(displayMax)) return noBreak

  let hasTopBreak = false
  let hasBottomBreak = false
  const pointStates: OutlierPointState[] = points.map((p, i) => {
    const est = ests[i]!
    const half = halfs[i]!
    const pointClip: "up" | "down" | null = est > displayMax ? "up" : est < displayMin ? "down" : null
    const ciClipHigh = !p.isRef && est + half > displayMax
    const ciClipLow = !p.isRef && est - half < displayMin
    if (pointClip === "up" || ciClipHigh) hasTopBreak = true
    if (pointClip === "down" || ciClipLow) hasBottomBreak = true
    return { pointClip, ciClipHigh, ciClipLow }
  })

  if (!hasTopBreak && !hasBottomBreak) return noBreak
  return {
    hasOutliers: true,
    fullDomain,
    focusedDomain,
    displayMin,
    displayMax,
    hasTopBreak,
    hasBottomBreak,
    pointStates,
  }
}

function cleanFitCurve(raw: PlotSpecV1["fitLeft"]): PlotSpecV1["fitLeft"] {
  if (!Array.isArray(raw)) return undefined
  const out = raw
    .filter((p) => p && isFin(p.x) && isFin(p.y))
    .slice(0, 500)
    .map((p) => {
      const hasBand = isFin(p.ciLow) && isFin(p.ciHigh) && p.ciLow <= p.ciHigh
      return { x: p.x, y: p.y, ...(hasBand ? { ciLow: p.ciLow, ciHigh: p.ciHigh } : {}) }
    })
    .sort((a, b) => a.x - b.x)
  return out.length >= 2 ? out : undefined
}

/** 清洗四类 kausal_plot_spec@1 快照，严格剔除 NaN/Inf 与非法点；不可绘时返回 null。 */
export function sanitizePlotSpec(spec: PlotSpecV1 | undefined): PlotSpecV1 | null {
  if (!spec || spec.schema !== "kausal_plot_spec" || spec.version !== 1) return null
  const meta: Partial<PlotSpecV1> = {
    ...(cleanStr(spec.title, 160) ? { title: cleanStr(spec.title, 160) } : {}),
    ...(cleanStr(spec.subtitle, 200) ? { subtitle: cleanStr(spec.subtitle, 200) } : {}),
    ...(cleanStr(spec.xLabel, 120) ? { xLabel: cleanStr(spec.xLabel, 120) } : {}),
    ...(cleanStr(spec.yLabel, 120) ? { yLabel: cleanStr(spec.yLabel, 120) } : {}),
    ...(cleanStr(spec.note, 400) ? { note: cleanStr(spec.note, 400) } : {}),
  }

  if (spec.kind === "event_study") {
    if (!Array.isArray(spec.points)) return null
    const pts = spec.points
      .slice(0, 500)
      .filter((p) => {
        if (!p || !cleanStr(p.label, 80) || !isFin(p.estimate) || !isFin(p.se) || p.se < 0) return false
        if (p.isRef) return true
        const h = p.se * PLOT_CI_Z[99]
        return Number.isFinite(h) && Number.isFinite(p.estimate - h) && Number.isFinite(p.estimate + h)
      })
      .map((p) => ({
        label: cleanStr(p.label, 80)!,
        estimate: p.estimate,
        se: p.se,
        ...(p.isRef ? { isRef: true } : {}),
        ...(isFin(p.period) ? { period: p.period } : {}),
      }))
    if (!pts.length) return null
    return { schema: "kausal_plot_spec", version: 1, kind: "event_study", ...meta, points: pts }
  }

  if (spec.kind === "placebo_density") {
    if (!isFin(spec.actualEffect)) return null
    const bins = Array.isArray(spec.bins)
      ? spec.bins
          .slice(0, 200)
          .filter((b) => b && isFin(b.x0) && isFin(b.x1) && b.x0 < b.x1 && isFin(b.density) && b.density >= 0 && isFin(b.count) && b.count >= 0)
          .map((b) => ({ x0: b.x0, x1: b.x1, density: b.density, count: Math.round(b.count) }))
      : []
    const kde = Array.isArray(spec.kde)
      ? spec.kde
          .slice(0, 300)
          .filter((k) => k && isFin(k.x) && isFin(k.y) && k.y >= 0)
          .map((k) => ({ x: k.x, y: k.y }))
      : []
    if (!bins.length && kde.length < 2) return null
    const draws = Array.isArray(spec.draws) ? spec.draws.filter(isFin).slice(0, 200) : undefined
    const pValue = isFin(spec.pValue) && spec.pValue >= 0 && spec.pValue <= 1 ? spec.pValue : undefined
    return {
      schema: "kausal_plot_spec",
      version: 1,
      kind: "placebo_density",
      ...meta,
      actualEffect: spec.actualEffect,
      ...(pValue !== undefined ? { pValue } : {}),
      ...(draws?.length ? { draws } : {}),
      ...(bins.length ? { bins } : {}),
      ...(kde.length >= 2 ? { kde } : {}),
    }
  }

  if (spec.kind === "rdd_binscatter") {
    if (!isFin(spec.cutoff) || !Array.isArray(spec.rdBins)) return null
    const rdBins = spec.rdBins
      .slice(0, 500)
      .filter((b) => b && isFin(b.x) && isFin(b.y) && (b.side === "left" || b.side === "right"))
      .map((b) => ({
        x: b.x,
        y: b.y,
        side: b.side,
        ...(isFin(b.se) && b.se >= 0 ? { se: b.se } : {}),
        ...(isFin(b.n) && b.n >= 0 ? { n: Math.round(b.n) } : {}),
      }))
      .sort((a, b) => a.x - b.x)
    if (!rdBins.length) return null
    const fitLeft = cleanFitCurve(spec.fitLeft)
    const fitRight = cleanFitCurve(spec.fitRight)
    return {
      schema: "kausal_plot_spec",
      version: 1,
      kind: "rdd_binscatter",
      ...meta,
      cutoff: spec.cutoff,
      rdBins,
      ...(fitLeft ? { fitLeft } : {}),
      ...(fitRight ? { fitRight } : {}),
      ...(isFin(spec.bandwidth) && spec.bandwidth > 0 ? { bandwidth: spec.bandwidth } : {}),
      ...(isFin(spec.tau) ? { tau: spec.tau } : {}),
      ...(isFin(spec.tauSe) && spec.tauSe >= 0 ? { tauSe: spec.tauSe } : {}),
    }
  }

  if (spec.kind === "scm_trajectory") {
    if (!isFin(spec.treatPeriod) || !Array.isArray(spec.periods) || !Array.isArray(spec.treated) || !Array.isArray(spec.synthetic)) {
      return null
    }
    const len = Math.min(spec.periods.length, spec.treated.length, spec.synthetic.length, 500)
    const triples: Array<{ p: number; tr: number; sy: number }> = []
    for (let i = 0; i < len; i++) {
      const p = spec.periods[i], tr = spec.treated[i], sy = spec.synthetic[i]
      if (isFin(p) && isFin(tr) && isFin(sy)) triples.push({ p, tr, sy })
    }
    if (triples.length < 2) return null
    triples.sort((a, b) => a.p - b.p)
    return {
      schema: "kausal_plot_spec",
      version: 1,
      kind: "scm_trajectory",
      ...meta,
      periods: triples.map((t) => t.p),
      treated: triples.map((t) => t.tr),
      synthetic: triples.map((t) => t.sy),
      treatPeriod: spec.treatPeriod,
      treatedLabel: cleanStr(spec.treatedLabel, 80) ?? "处理组",
      syntheticLabel: cleanStr(spec.syntheticLabel, 80) ?? "合成控制",
      ...(isFin(spec.preRmspe) && spec.preRmspe >= 0 ? { preRmspe: spec.preRmspe } : {}),
      ...(isFin(spec.postGapMean) ? { postGapMean: spec.postGapMean } : {}),
    }
  }

  return null
}

/** 根据当前图型与激活索引生成顶部读数栏（plot-studio-readout）内容。 */
export function computePlotReadout(args: {
  kind: PlotRenderKind
  spec: PlotSpecV1 | null
  points: readonly PlotPoint[]
  activeIndex: number
  ciLevel: PlotCiLevel
  z: number
}): PlotReadout | null {
  const { kind, spec, points, activeIndex, ciLevel, z } = args
  if (kind === "event_study" || kind === "forest") {
    if (!points.length) return null
    const p = points[Math.min(Math.max(0, activeIndex), points.length - 1)]!
    const half = p.isRef ? 0 : p.se * z
    return {
      title: p.label,
      ...(p.isRef ? { badge: "基准期" } : {}),
      metrics: [
        `系数 ${fmtNum(p.estimate)}`,
        `标准误 ${fmtNum(p.se)}`,
        `${ciLevel}% CI [${fmtNum(p.estimate - half)}, ${fmtNum(p.estimate + half)}]`,
      ],
    }
  }
  if (kind === "placebo_density" && spec) {
    const bins = spec.bins ?? [], kde = spec.kde ?? []
    const metrics = [`真实效应 ${fmtNum(spec.actualEffect ?? 0)}`]
    if (spec.pValue !== undefined) metrics.push(fmtPValue(spec.pValue))
    if (bins.length) {
      const b = bins[Math.min(Math.max(0, activeIndex), bins.length - 1)]!
      return { title: `[${fmtShortNum(b.x0)}, ${fmtShortNum(b.x1)}]`, badge: "分箱", metrics: [`频次 ${b.count}`, `密度 ${fmtNum(b.density)}`, ...metrics] }
    }
    if (kde.length) {
      const k = kde[Math.min(Math.max(0, activeIndex), kde.length - 1)]!
      return { title: `x = ${fmtNum(k.x)}`, badge: "核密度", metrics: [`密度 ${fmtNum(k.y)}`, ...metrics] }
    }
    return { title: "安慰剂分布", metrics }
  }
  if (kind === "rdd_binscatter" && spec?.rdBins?.length) {
    const b = spec.rdBins[Math.min(Math.max(0, activeIndex), spec.rdBins.length - 1)]!
    const metrics = [`x = ${fmtNum(b.x)}`, `y = ${fmtNum(b.y)}`]
    if (b.se !== undefined) metrics.push(`标准误 ${fmtNum(b.se)}`)
    if (b.n !== undefined) metrics.push(`n = ${b.n}`)
    if (spec.tau !== undefined) metrics.push(`断点跳跃 τ = ${fmtNum(spec.tau)}`)
    return { title: b.side === "left" ? "断点左侧" : "断点右侧", metrics }
  }
  if (kind === "scm_trajectory" && spec?.periods?.length && spec.treated && spec.synthetic) {
    const idx = Math.min(Math.max(0, activeIndex), spec.periods.length - 1)
    const p = spec.periods[idx]!, tr = spec.treated[idx]!, sy = spec.synthetic[idx]!
    const tLbl = spec.treatedLabel ?? "处理组", sLbl = spec.syntheticLabel ?? "合成控制"
    const metrics = [`${tLbl} ${fmtNum(tr)}`, `${sLbl} ${fmtNum(sy)}`, `差值 ${fmtNum(tr - sy)}`]
    if (spec.preRmspe !== undefined) metrics.push(`政策前 RMSPE ${fmtNum(spec.preRmspe)}`)
    return {
      title: `时期 ${Number.isInteger(p) ? p : fmtShortNum(p)}`,
      badge: p >= (spec.treatPeriod ?? Number.POSITIVE_INFINITY) ? "干预后" : "干预前",
      metrics,
    }
  }
  return null
}
