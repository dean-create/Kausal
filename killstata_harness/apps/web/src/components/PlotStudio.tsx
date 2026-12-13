import { Download, X } from "lucide-react"
import { useMemo, useRef, useState } from "react"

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
  xLabel: string
  yLabel: string
  points: PlotPoint[]
  style: Omit<PlotStyle, "title" | "xLabel" | "yLabel">
}

export type PlotStudioProps = {
  points: PlotPoint[]
  initialTitle?: string
  initialXLabel?: string
  initialYLabel?: string
  initialStyle?: Partial<Omit<PlotStyle, "title" | "xLabel" | "yLabel">>
  onExportPdf?: (payload: PlotPdfPayload) => Promise<void>
  onClose?: () => void
}

type PaletteSpec = {
  id: PlotPalette
  label: string
  point: string
  ci: string
  line: string
  ref: string
  swatch: string
}

const PALETTES: readonly PaletteSpec[] = [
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

const CI_LEVELS: readonly PlotCiLevel[] = [90, 95, 99]
const REF_LINES: ReadonlyArray<{ id: PlotRefLine; label: string }> = [
  { id: "dashed", label: "虚线" },
  { id: "solid", label: "实线" },
  { id: "none", label: "隐藏" },
]

const FONT_SANS = 'Inter, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif'
const FONT_MONO = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace'

function fmtNum(v: number, digits = 3): string {
  if (!Number.isFinite(v)) return "—"
  const norm = Math.abs(v) < 10 ** -(digits + 2) ? 0 : v
  const abs = Math.abs(norm)
  if (abs !== 0 && (abs < 1e-4 || abs >= 1e6)) return norm.toExponential(2)
  const out = norm.toFixed(digits)
  return /^-0(?:\.0+)?$/.test(out) ? out.slice(1) : out
}

function tickDigitsForSpan(span: number): number {
  const s = Math.abs(span)
  if (s > 0 && s < 0.005) return 4
  if (s > 0 && s < 0.05) return 3
  return 2
}

function buildTicks(min: number, max: number, count = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return [0]
  const step = (max - min) / (count - 1)
  return Array.from({ length: count }, (_, i) => min + i * step)
}

function safeFileStem(title: string): string {
  const cleaned = title.trim().replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "")
  return cleaned ? cleaned.slice(0, 60) : "kausal-plot"
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function serializeSvg(svg: SVGSVGElement): string {
  const clone = svg.cloneNode(true) as SVGSVGElement
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg")
  return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}`
}

async function exportSvgToPng600Dpi(svg: SVGSVGElement, viewW: number, viewH: number, filename: string): Promise<void> {
  const targetW = 3300 // 5.5 in * 600 DPI
  const targetH = Math.max(1, Math.round((targetW * viewH) / viewW))
  const svgMarkup = serializeSvg(svg)
  const svgBlob = new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" })
  const svgUrl = URL.createObjectURL(svgBlob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error("无法栅格化图表图像"))
      el.src = svgUrl
    })
    const canvas = document.createElement("canvas")
    canvas.width = targetW
    canvas.height = targetH
    const ctx = canvas.getContext("2d")
    if (!ctx) throw new Error("浏览器不支持画布导出")
    ctx.fillStyle = "#ffffff"
    ctx.fillRect(0, 0, targetW, targetH)
    ctx.drawImage(img, 0, 0, targetW, targetH)
    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("生成 PNG 失败"))), "image/png")
    })
    triggerDownload(pngBlob, filename)
  } finally {
    URL.revokeObjectURL(svgUrl)
  }
}

export function PlotStudio({
  points,
  initialTitle = "系数估计图",
  initialXLabel = "",
  initialYLabel = "",
  initialStyle,
  onExportPdf,
  onClose,
}: PlotStudioProps) {
  const validPoints = useMemo(() => {
    const clean = points.filter((p) => Number.isFinite(p.estimate) && Number.isFinite(p.se) && p.se >= 0)
    const eventMode = clean.length > 0 && clean.every((p) => typeof p.period === "number" && Number.isFinite(p.period))
    return eventMode ? [...clean].sort((a, b) => (a.period ?? 0) - (b.period ?? 0)) : clean
  }, [points])

  const isEventStudy = validPoints.length > 0 && validPoints.every((p) => typeof p.period === "number" && Number.isFinite(p.period))

  const [paletteId, setPaletteId] = useState<PlotPalette>(initialStyle?.palette ?? "indigo")
  const [ciLevel, setCiLevel] = useState<PlotCiLevel>(initialStyle?.ciLevel ?? 95)
  const [refLine, setRefLine] = useState<PlotRefLine>(initialStyle?.refLine ?? "dashed")
  const [refValueText, setRefValueText] = useState<string>(String(initialStyle?.refValue ?? 0))
  const [title, setTitle] = useState(initialTitle)
  const [xLabel, setXLabel] = useState(initialXLabel || (isEventStudy ? "相对时期" : "估计系数"))
  const [yLabel, setYLabel] = useState(initialYLabel || (isEventStudy ? "估计系数" : ""))
  const [activeIndex, setActiveIndex] = useState<number>(0)
  const [exporting, setExporting] = useState<"png" | "pdf" | null>(null)
  const [error, setError] = useState("")
  const svgRef = useRef<SVGSVGElement>(null)

  const palette = PALETTES.find((p) => p.id === paletteId) ?? PALETTES[3]!
  const z = PLOT_CI_Z[ciLevel]
  const parsedRef = Number(refValueText)
  const refValue = Number.isFinite(parsedRef) && refValueText.trim() !== "" ? parsedRef : 0
  const safeActiveIdx = validPoints.length ? Math.min(activeIndex, validPoints.length - 1) : -1
  const activePoint = safeActiveIdx >= 0 ? validPoints[safeActiveIdx] ?? null : null

  // 坐标范围锚定在 99% 置信区间，切换 90% / 95% / 99% 时误差线长度变化直观稳定。
  const domain = useMemo(() => {
    if (!validPoints.length) return { min: -1, max: 1 }
    const zMax = PLOT_CI_Z[99]
    const vals: number[] = [0]
    if (refLine !== "none") vals.push(refValue)
    for (const p of validPoints) {
      const half = p.isRef ? 0 : p.se * zMax
      vals.push(p.estimate - half, p.estimate + half)
    }
    const rawMin = Math.min(...vals)
    const rawMax = Math.max(...vals)
    const span = rawMax - rawMin
    const pad = span < 1e-12 ? 1 : span * 0.14
    return { min: rawMin - pad, max: rawMax + pad }
  }, [validPoints, refLine, refValue])

  const denseEventLabels = isEventStudy && validPoints.length > 8
  const labelStep = isEventStudy && validPoints.length > 14 ? Math.ceil(validPoints.length / 10) : 1
  const W = 560
  const H = isEventStudy ? (denseEventLabels ? 320 : 300) : Math.max(220, 96 + validPoints.length * 36)
  const padTop = title.trim() ? 42 : 22
  const padBottom = denseEventLabels ? (xLabel.trim() ? 66 : 50) : (xLabel.trim() ? 48 : 32)
  const padLeft = isEventStudy ? (yLabel.trim() ? 66 : 52) : 132
  const padRight = isEventStudy ? 24 : 36
  const plotW = W - padLeft - padRight
  const plotH = H - padTop - padBottom
  const span = domain.max - domain.min || 1
  const ticks = buildTicks(domain.min, domain.max, 5)
  const dashAttr = refLine === "dashed" ? "4 3" : undefined

  const mapValX = (v: number) => padLeft + ((v - domain.min) / span) * plotW
  const mapValY = (v: number) => padTop + ((domain.max - v) / span) * plotH
  const mapCatX = (i: number) => (validPoints.length <= 1 ? padLeft + plotW / 2 : padLeft + (i / (validPoints.length - 1)) * plotW)
  const mapCatY = (i: number) => (validPoints.length <= 1 ? padTop + plotH / 2 : padTop + ((i + 0.5) / validPoints.length) * plotH)

  const handleExportSvg = () => {
    if (!svgRef.current || !validPoints.length) return
    setError("")
    try {
      const markup = serializeSvg(svgRef.current)
      triggerDownload(new Blob([markup], { type: "image/svg+xml;charset=utf-8" }), `${safeFileStem(title)}.svg`)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "导出 SVG 失败")
    }
  }

  const handleExportPng = async () => {
    if (!svgRef.current || !validPoints.length || exporting) return
    setError("")
    setExporting("png")
    try {
      await exportSvgToPng600Dpi(svgRef.current, W, H, `${safeFileStem(title)}-600dpi.png`)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "导出 PNG 失败")
    } finally {
      setExporting(null)
    }
  }

  const handleExportPdf = async () => {
    if (!onExportPdf || !validPoints.length || exporting) return
    setError("")
    setExporting("pdf")
    try {
      await onExportPdf({
        title: title.trim() || "系数估计图",
        xLabel: xLabel.trim(),
        yLabel: yLabel.trim(),
        points: validPoints,
        style: { palette: palette.id, ciLevel, refLine, refValue },
      })
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "导出 PDF 失败")
    } finally {
      setExporting(null)
    }
  }

  const activeHalf = activePoint ? (activePoint.isRef ? 0 : activePoint.se * z) : 0
  const eventLinePath = isEventStudy && validPoints.length > 1
    ? validPoints.map((p, i) => `${i === 0 ? "M" : "L"}${mapCatX(i).toFixed(2)},${mapValY(p.estimate).toFixed(2)}`).join(" ")
    : ""

  return (
    <section aria-label="图表精修" className="@container min-w-0 max-w-full rounded-xl border border-line bg-card p-3 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-ink">图表精修</h3>
        {onClose ? (
          <button
            type="button"
            aria-label="关闭图表精修"
            onClick={onClose}
            className="rounded-md p-1 text-mute hover:bg-hover hover:text-ink"
          >
            <X size={14} aria-hidden />
          </button>
        ) : null}
      </div>

      {!validPoints.length ? (
        <p className="py-6 text-center text-xs text-mute">暂无可绘制的系数。</p>
      ) : (
        <div className="mt-2.5 grid min-w-0 grid-cols-1 gap-3 @[680px]:grid-cols-[minmax(0,1fr)_232px]">
          <div className="min-w-0 space-y-2">
            {activePoint ? (
              <div
                data-testid="plot-studio-readout"
                className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line bg-sunk/60 px-2.5 py-1.5 text-[11px]"
              >
                <span className="font-medium text-ink">
                  {activePoint.label}
                  {activePoint.isRef ? <span className="ml-1 rounded bg-hover px-1 py-px text-[10px] text-soft">基准期</span> : null}
                </span>
                <span className="num font-mono text-soft">系数 {fmtNum(activePoint.estimate)}</span>
                <span className="num font-mono text-soft">标准误 {fmtNum(activePoint.se)}</span>
                <span className="num font-mono text-soft">
                  {ciLevel}% CI [{fmtNum(activePoint.estimate - activeHalf)}, {fmtNum(activePoint.estimate + activeHalf)}]
                </span>
              </div>
            ) : null}

            <div className="thin-scroll overflow-x-auto rounded-lg border border-line bg-white p-1.5">
              <svg
                ref={svgRef}
                role="group"
                aria-label={title.trim() || (isEventStudy ? "事件研究图" : "系数估计图")}
                viewBox={`0 0 ${W} ${H}`}
                className="block h-auto w-full max-w-full select-none"
                style={{ fontFamily: FONT_SANS }}
              >
                <rect x={0} y={0} width={W} height={H} fill="#ffffff" />
                {title.trim() ? (
                  <text x={W / 2} y={24} textAnchor="middle" fill="#0f172a" fontSize={13} fontWeight={600}>
                    {title.trim()}
                  </text>
                ) : null}

                {isEventStudy ? (
                  <>
                    {ticks.map((t) => {
                      const y = mapValY(t)
                      return (
                        <g key={t}>
                          <line x1={padLeft} y1={y} x2={padLeft + plotW} y2={y} stroke="#f1f5f9" strokeWidth={1} />
                          <line x1={padLeft - 4} y1={y} x2={padLeft} y2={y} stroke="#94a3b8" strokeWidth={1} />
                          <text x={padLeft - 8} y={y + 3.5} textAnchor="end" fill="#475569" fontSize={10} style={{ fontFamily: FONT_MONO }}>
                            {fmtNum(t, tickDigitsForSpan(domain.max - domain.min))}
                          </text>
                        </g>
                      )
                    })}
                    <line x1={padLeft} y1={padTop} x2={padLeft} y2={padTop + plotH} stroke="#334155" strokeWidth={1.1} />
                    <line x1={padLeft} y1={padTop + plotH} x2={padLeft + plotW} y2={padTop + plotH} stroke="#334155" strokeWidth={1.1} />
                    {refLine !== "none" ? (
                      <line
                        data-role="ref-line"
                        x1={padLeft}
                        y1={mapValY(refValue)}
                        x2={padLeft + plotW}
                        y2={mapValY(refValue)}
                        stroke={palette.ref}
                        strokeWidth={1.2}
                        strokeDasharray={dashAttr}
                      />
                    ) : null}
                    {validPoints.map((p, i) => (p.isRef && refLine !== "none" ? (
                      <line
                        key={`base-${p.label}-${i}`}
                        x1={mapCatX(i)}
                        y1={padTop}
                        x2={mapCatX(i)}
                        y2={padTop + plotH}
                        stroke="#cbd5e1"
                        strokeWidth={1}
                        strokeDasharray="3 3"
                      />
                    ) : null))}
                    {eventLinePath ? (
                      <path d={eventLinePath} fill="none" stroke={palette.line} strokeWidth={1.5} strokeOpacity={0.75} />
                    ) : null}
                    {validPoints.map((p, i) => {
                      const x = mapCatX(i)
                      const half = p.isRef ? 0 : p.se * z
                      const yEst = mapValY(p.estimate)
                      const yHi = mapValY(p.estimate + half)
                      const yLo = mapValY(p.estimate - half)
                      const active = i === safeActiveIdx
                      return (
                        <g
                          key={`${p.label}-${i}`}
                          role="button"
                          tabIndex={0}
                          aria-label={`${p.label}：系数 ${fmtNum(p.estimate)}，${ciLevel}% 置信区间 ${fmtNum(p.estimate - half)} 至 ${fmtNum(p.estimate + half)}`}
                          onMouseEnter={() => setActiveIndex(i)}
                          onFocus={() => setActiveIndex(i)}
                          onClick={() => setActiveIndex(i)}
                          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setActiveIndex(i) } }}
                          className="cursor-pointer outline-none"
                        >
                          {(() => {
                            const rx = Math.max(padLeft + 1, x - 14)
                            const rw = Math.max(0, Math.min(padLeft + plotW - 1, x + 14) - rx)
                            return <rect x={rx} y={padTop} width={rw} height={Math.max(0, plotH - 1)} fill={active ? "#f8fafc" : "transparent"} />
                          })()}
                          <line data-role="ci-bar" data-point-index={i} data-ci-low={fmtNum(p.estimate - half)} data-ci-high={fmtNum(p.estimate + half)} x1={x} y1={yHi} x2={x} y2={yLo} stroke={palette.ci} strokeWidth={active ? 2.2 : 1.7} />
                          {half > 0 ? (
                            <>
                              <line x1={x - 4} y1={yHi} x2={x + 4} y2={yHi} stroke={palette.ci} strokeWidth={1.4} />
                              <line x1={x - 4} y1={yLo} x2={x + 4} y2={yLo} stroke={palette.ci} strokeWidth={1.4} />
                            </>
                          ) : null}
                          <circle cx={x} cy={yEst} r={active ? 4.8 : 4} fill={p.isRef ? "#ffffff" : palette.point} stroke={palette.point} strokeWidth={1.8} />
                          {(!denseEventLabels || labelStep === 1 || i % labelStep === 0 || i === 0 || i === validPoints.length - 1 || p.isRef) ? (
                            <text x={x} y={padTop + plotH + (denseEventLabels ? 14 : 15)} textAnchor={denseEventLabels ? "end" : "middle"} transform={denseEventLabels ? `rotate(-35 ${x.toFixed(1)} ${(padTop + plotH + 14).toFixed(1)})` : undefined} fill="#334155" fontSize={denseEventLabels ? 9.5 : 10} style={{ fontFamily: FONT_MONO }}>
                              {p.label}
                            </text>
                          ) : null}
                        </g>
                      )
                    })}
                  </>
                ) : (
                  <>
                    {ticks.map((t) => {
                      const x = mapValX(t)
                      return (
                        <g key={t}>
                          <line x1={x} y1={padTop} x2={x} y2={padTop + plotH} stroke="#f1f5f9" strokeWidth={1} />
                          <line x1={x} y1={padTop + plotH} x2={x} y2={padTop + plotH + 4} stroke="#94a3b8" strokeWidth={1} />
                          <text x={x} y={padTop + plotH + 16} textAnchor="middle" fill="#475569" fontSize={10} style={{ fontFamily: FONT_MONO }}>
                            {fmtNum(t, tickDigitsForSpan(domain.max - domain.min))}
                          </text>
                        </g>
                      )
                    })}
                    <line x1={padLeft} y1={padTop} x2={padLeft} y2={padTop + plotH} stroke="#334155" strokeWidth={1.1} />
                    <line x1={padLeft} y1={padTop + plotH} x2={padLeft + plotW} y2={padTop + plotH} stroke="#334155" strokeWidth={1.1} />
                    {refLine !== "none" ? (
                      <line
                        data-role="ref-line"
                        x1={mapValX(refValue)}
                        y1={padTop}
                        x2={mapValX(refValue)}
                        y2={padTop + plotH}
                        stroke={palette.ref}
                        strokeWidth={1.2}
                        strokeDasharray={dashAttr}
                      />
                    ) : null}
                    {validPoints.map((p, i) => {
                      const y = mapCatY(i)
                      const half = p.isRef ? 0 : p.se * z
                      const xEst = mapValX(p.estimate)
                      const xLo = mapValX(p.estimate - half)
                      const xHi = mapValX(p.estimate + half)
                      const active = i === safeActiveIdx
                      const shortLabel = p.label.length > 16 ? `${p.label.slice(0, 15)}…` : p.label
                      return (
                        <g
                          key={`${p.label}-${i}`}
                          role="button"
                          tabIndex={0}
                          aria-label={`${p.label}：系数 ${fmtNum(p.estimate)}，${ciLevel}% 置信区间 ${fmtNum(p.estimate - half)} 至 ${fmtNum(p.estimate + half)}`}
                          onMouseEnter={() => setActiveIndex(i)}
                          onFocus={() => setActiveIndex(i)}
                          onClick={() => setActiveIndex(i)}
                          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setActiveIndex(i) } }}
                          className="cursor-pointer outline-none"
                        >
                          <rect x={padLeft + 1} y={y - 14} width={plotW - 1} height={28} fill={active ? "#f8fafc" : "transparent"} />
                          <text x={padLeft - 10} y={y + 3.5} textAnchor="end" fill="#1e293b" fontSize={11} fontWeight={active ? 600 : 400}>
                            <title>{p.label}</title>
                            {shortLabel}
                          </text>
                          <line data-role="ci-bar" data-point-index={i} data-ci-low={fmtNum(p.estimate - half)} data-ci-high={fmtNum(p.estimate + half)} x1={xLo} y1={y} x2={xHi} y2={y} stroke={palette.ci} strokeWidth={active ? 2.2 : 1.7} />
                          {half > 0 ? (
                            <>
                              <line x1={xLo} y1={y - 4.5} x2={xLo} y2={y + 4.5} stroke={palette.ci} strokeWidth={1.4} />
                              <line x1={xHi} y1={y - 4.5} x2={xHi} y2={y + 4.5} stroke={palette.ci} strokeWidth={1.4} />
                            </>
                          ) : null}
                          <circle cx={xEst} cy={y} r={active ? 4.8 : 4} fill={p.isRef ? "#ffffff" : palette.point} stroke={palette.point} strokeWidth={1.8} />
                        </g>
                      )
                    })}
                  </>
                )}

                {xLabel.trim() ? (
                  <text x={padLeft + plotW / 2} y={H - 12} textAnchor="middle" fill="#334155" fontSize={11}>
                    {xLabel.trim()}
                  </text>
                ) : null}
                {yLabel.trim() ? (
                  <text x={18} y={padTop + plotH / 2} textAnchor="middle" fill="#334155" fontSize={11} transform={`rotate(-90 18 ${padTop + plotH / 2})`}>
                    {yLabel.trim()}
                  </text>
                ) : null}
              </svg>
            </div>
          </div>

          <div className="min-w-0 space-y-3 rounded-lg border border-line bg-sunk/40 p-2.5 text-xs">
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-soft">配色</div>
              <div role="group" aria-label="配色预设" className="flex flex-wrap gap-1.5">
                {PALETTES.map((item) => {
                  const selected = item.id === palette.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-label={item.label}
                      aria-pressed={selected}
                      onClick={() => setPaletteId(item.id)}
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors ${selected ? "border-accent bg-accent-soft font-medium text-accent" : "border-line bg-card text-soft hover:bg-hover"}`}
                    >
                      <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-full ring-1 ring-ink/25" style={{ backgroundColor: item.swatch }} />
                      <span>{item.label}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-soft">文字标签</div>
              <input aria-label="图表标题" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="标题" className="h-7 w-full min-w-0 rounded-md border border-line bg-card px-2 text-xs text-ink" />
              <div className="grid grid-cols-2 gap-1.5">
                <input aria-label="横轴标题" value={xLabel} onChange={(e) => setXLabel(e.target.value)} placeholder="横轴" className="h-7 w-full min-w-0 rounded-md border border-line bg-card px-2 text-xs text-ink" />
                <input aria-label="纵轴标题" value={yLabel} onChange={(e) => setYLabel(e.target.value)} placeholder="纵轴" className="h-7 w-full min-w-0 rounded-md border border-line bg-card px-2 text-xs text-ink" />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-soft">置信水平</div>
              <div role="group" aria-label="置信水平" className="grid grid-cols-3 gap-1">
                {CI_LEVELS.map((lvl) => (
                  <button
                    key={lvl}
                    type="button"
                    aria-pressed={ciLevel === lvl}
                    onClick={() => setCiLevel(lvl)}
                    className={`num h-7 rounded-md border font-mono text-[11px] transition-colors ${ciLevel === lvl ? "border-accent bg-accent-soft font-medium text-accent" : "border-line bg-card text-soft hover:bg-hover"}`}
                  >
                    {lvl}%
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-soft">基准线</span>
                {refLine !== "none" ? (
                  <input
                    aria-label="基准线数值"
                    type="number"
                    step="any"
                    value={refValueText}
                    onChange={(e) => setRefValueText(e.target.value)}
                    className="num h-6 w-20 rounded border border-line bg-card px-1.5 text-right font-mono text-[11px] text-ink"
                  />
                ) : null}
              </div>
              <div role="group" aria-label="基准线样式" className="grid grid-cols-3 gap-1">
                {REF_LINES.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={refLine === opt.id}
                    onClick={() => setRefLine(opt.id)}
                    className={`h-7 rounded-md border text-[11px] transition-colors ${refLine === opt.id ? "border-accent bg-accent-soft font-medium text-accent" : "border-line bg-card text-soft hover:bg-hover"}`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-soft">导出</div>
              <div className="flex flex-wrap gap-1.5">
                <button type="button" onClick={handleExportSvg} className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-card px-2 text-[11px] font-medium text-ink hover:bg-hover">
                  <Download size={11} aria-hidden />
                  <span>SVG</span>
                </button>
                <button type="button" disabled={exporting !== null} onClick={() => void handleExportPng()} className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-card px-2 text-[11px] font-medium text-ink hover:bg-hover disabled:opacity-45">
                  <Download size={11} aria-hidden />
                  <span>{exporting === "png" ? "生成中…" : "PNG 600 DPI"}</span>
                </button>
                <button type="button" disabled={!onExportPdf || exporting !== null} onClick={() => void handleExportPdf()} className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2.5 text-[11px] font-medium text-accent-ink hover:opacity-90 disabled:border disabled:border-line disabled:bg-sunk disabled:text-mute">
                  <Download size={11} aria-hidden />
                  <span>{exporting === "pdf" ? "导出中…" : "PDF"}</span>
                </button>
              </div>
              {error ? <p role="alert" className="text-[11px] text-danger">{error}</p> : null}
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
