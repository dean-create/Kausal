import { Download, X } from "lucide-react"
import { useMemo, useRef, useState } from "react"
import type { PlotSpecV1 } from "../../../../packages/contract/src"
import {
  computePlotFrame,
  renderEventOrForestSvg,
  renderPlaceboDensitySvg,
  renderRddBinscatterSvg,
  renderScmTrajectorySvg,
} from "../lib/plot-renderers"
import {
  CI_LEVELS,
  computeOutlierBreakDomain,
  computePlotReadout,
  defaultLabelsForKind,
  FONT_SANS,
  PALETTES,
  PLOT_CI_Z,
  type PlotCiLevel,
  type PlotPalette,
  type PlotPdfPayload,
  type PlotPoint,
  type PlotRefLine,
  type PlotRenderKind,
  type PlotStyle,
  REF_LINES,
  safeFileStem,
  sanitizePlotSpec,
} from "../lib/plot-spec"
import { selectValidPlotPoints } from "../lib/plot-utils"

export { PLOT_CI_Z }
export type { PlotPalette, PlotCiLevel, PlotRefLine, PlotPoint, PlotStyle, PlotPdfPayload }

export type PlotStudioProps = {
  points?: PlotPoint[]
  plotSpec?: PlotSpecV1
  initialTitle?: string
  initialXLabel?: string
  initialYLabel?: string
  initialStyle?: Partial<Omit<PlotStyle, "title" | "xLabel" | "yLabel">>
  onExportPdf?: (payload: PlotPdfPayload) => Promise<void>
  onClose?: () => void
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
  const svgBlob = new Blob([serializeSvg(svg)], { type: "image/svg+xml;charset=utf-8" })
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
  points = [],
  plotSpec,
  initialTitle,
  initialXLabel = "",
  initialYLabel = "",
  initialStyle,
  onExportPdf,
  onClose,
}: PlotStudioProps) {
  const cleanSpec = useMemo(() => sanitizePlotSpec(plotSpec), [plotSpec])
  const effectivePoints = cleanSpec?.kind === "event_study" ? (cleanSpec.points ?? []) : points
  const { validPoints, isEventStudy } = useMemo(
    () => selectValidPlotPoints(effectivePoints, PLOT_CI_Z[99]),
    [effectivePoints],
  )
  const renderKind: PlotRenderKind = cleanSpec
    ? (cleanSpec.kind === "event_study" && !isEventStudy ? "forest" : cleanSpec.kind)
    : (isEventStudy ? "event_study" : "forest")
  const hasData = renderKind === "event_study" || renderKind === "forest" ? validPoints.length > 0 : cleanSpec !== null
  const defaults = defaultLabelsForKind(renderKind)

  const [paletteId, setPaletteId] = useState<PlotPalette>(initialStyle?.palette ?? "indigo")
  const [ciLevel, setCiLevel] = useState<PlotCiLevel>(initialStyle?.ciLevel ?? 95)
  const [refLine, setRefLine] = useState<PlotRefLine>(initialStyle?.refLine ?? "dashed")
  const [refValueText, setRefValueText] = useState<string>(String(initialStyle?.refValue ?? 0))
  const [clipOutliers, setClipOutliers] = useState<boolean>(true)
  const [title, setTitle] = useState(initialTitle ?? cleanSpec?.title ?? defaults.title)
  const [xLabel, setXLabel] = useState(initialXLabel || cleanSpec?.xLabel || defaults.xLabel)
  const [yLabel, setYLabel] = useState(initialYLabel || cleanSpec?.yLabel || defaults.yLabel)
  const [activeIndex, setActiveIndex] = useState<number>(0)
  const [exporting, setExporting] = useState<"png" | "pdf" | null>(null)
  const [error, setError] = useState("")
  const svgRef = useRef<SVGSVGElement>(null)

  const palette = PALETTES.find((p) => p.id === paletteId) ?? PALETTES[3]!
  const z = PLOT_CI_Z[ciLevel]
  const parsedRef = Number(refValueText)
  const refValue = Number.isFinite(parsedRef) && refValueText.trim() !== "" ? parsedRef : 0

  const outlierBreak = useMemo(
    () => computeOutlierBreakDomain(validPoints, z, refLine, refValue),
    [validPoints, z, refLine, refValue],
  )

  const frame = computePlotFrame(renderKind, validPoints.length, title, xLabel, yLabel)
  const readout = computePlotReadout({ kind: renderKind, spec: cleanSpec, points: validPoints, activeIndex, ciLevel, z })
  const showCiControl = renderKind !== "placebo_density" && renderKind !== "scm_trajectory"
  const showRefValueInput = refLine !== "none" && (renderKind === "event_study" || renderKind === "forest" || renderKind === "placebo_density")
  const showOutlierToggle = renderKind === "event_study" && outlierBreak.hasOutliers

  const handleExportSvg = () => {
    if (!svgRef.current || !hasData) return
    setError("")
    try {
      triggerDownload(new Blob([serializeSvg(svgRef.current)], { type: "image/svg+xml;charset=utf-8" }), `${safeFileStem(title)}.svg`)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "导出 SVG 失败")
    }
  }

  const handleExportPng = async () => {
    if (!svgRef.current || !hasData || exporting) return
    setError("")
    setExporting("png")
    try {
      await exportSvgToPng600Dpi(svgRef.current, frame.W, frame.H, `${safeFileStem(title)}-600dpi.png`)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "导出 PNG 失败")
    } finally {
      setExporting(null)
    }
  }

  const handleExportPdf = async () => {
    if (!onExportPdf || !hasData || exporting) return
    setError("")
    setExporting("pdf")
    try {
      const style = { palette: palette.id, ciLevel, refLine, refValue }
      if (cleanSpec) {
        await onExportPdf({
          title: title.trim() || defaults.title,
          xLabel: xLabel.trim(),
          yLabel: yLabel.trim(),
          plotSpec: cleanSpec,
          ...(renderKind === "event_study" ? { clipOutliers } : {}),
          style,
        })
      } else {
        await onExportPdf({
          title: title.trim() || "系数估计图",
          xLabel: xLabel.trim(),
          yLabel: yLabel.trim(),
          points: validPoints,
          ...(isEventStudy ? { clipOutliers } : {}),
          style,
        })
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "导出 PDF 失败")
    } finally {
      setExporting(null)
    }
  }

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

      {!hasData ? (
        <p className="py-6 text-center text-xs text-mute">
          {plotSpec && plotSpec.kind !== "event_study" ? "暂无可绘制的图表数据。" : "暂无可绘制的系数。"}
        </p>
      ) : (
        <div className="mt-2.5 grid min-w-0 grid-cols-1 gap-3 @[680px]:grid-cols-[minmax(0,1fr)_232px]">
          <div className="min-w-0 space-y-2">
            {readout ? (
              <div
                data-testid="plot-studio-readout"
                className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line bg-sunk/60 px-2.5 py-1.5 text-[11px]"
              >
                <span className="font-medium text-ink">
                  {readout.title}
                  {readout.badge ? <span className="ml-1 rounded bg-hover px-1 py-px text-[10px] text-soft">{readout.badge}</span> : null}
                </span>
                {readout.metrics.map((m, idx) => (
                  <span key={idx} className="num font-mono text-soft">{m}</span>
                ))}
              </div>
            ) : null}

            <div className="thin-scroll overflow-x-auto rounded-lg border border-line bg-white p-1.5">
              <svg
                ref={svgRef}
                role="group"
                aria-label={title.trim() || defaults.title}
                viewBox={`0 0 ${frame.W} ${frame.H}`}
                className="block h-auto w-full max-w-full select-none"
                style={{ fontFamily: FONT_SANS }}
              >
                <rect x={0} y={0} width={frame.W} height={frame.H} fill="#ffffff" />
                {title.trim() ? (
                  <text x={frame.W / 2} y={24} textAnchor="middle" fill="#0f172a" fontSize={13} fontWeight={600}>
                    {title.trim()}
                  </text>
                ) : null}

                {renderKind === "placebo_density" && cleanSpec
                  ? renderPlaceboDensitySvg({ frame, spec: cleanSpec, palette, refLine, refValue, activeIndex, onSelectIndex: setActiveIndex })
                  : renderKind === "rdd_binscatter" && cleanSpec
                    ? renderRddBinscatterSvg({ frame, spec: cleanSpec, palette, z, refLine, activeIndex, onSelectIndex: setActiveIndex })
                    : renderKind === "scm_trajectory" && cleanSpec
                      ? renderScmTrajectorySvg({ frame, spec: cleanSpec, palette, refLine, activeIndex, onSelectIndex: setActiveIndex })
                      : renderEventOrForestSvg({
                          frame,
                          points: validPoints,
                          isEventStudy: renderKind === "event_study",
                          outlierBreak,
                          clipOutliers,
                          palette,
                          z,
                          ciLevel,
                          refLine,
                          refValue,
                          activeIndex,
                          onSelectIndex: setActiveIndex,
                        })}

                {xLabel.trim() ? (
                  <text x={frame.padLeft + frame.plotW / 2} y={frame.H - 12} textAnchor="middle" fill="#334155" fontSize={11}>
                    {xLabel.trim()}
                  </text>
                ) : null}
                {yLabel.trim() ? (
                  <text x={18} y={frame.padTop + frame.plotH / 2} textAnchor="middle" fill="#334155" fontSize={11} transform={`rotate(-90 18 ${frame.padTop + frame.plotH / 2})`}>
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

            {showCiControl ? (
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
            ) : null}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-soft">基准线</span>
                {showRefValueInput ? (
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

            {showOutlierToggle ? (
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-soft">离群断轴</span>
                <button
                  type="button"
                  aria-label="离群断轴"
                  aria-pressed={clipOutliers}
                  onClick={() => setClipOutliers((v) => !v)}
                  className={`h-6 rounded-md border px-2 text-[11px] transition-colors ${clipOutliers ? "border-accent bg-accent-soft font-medium text-accent" : "border-line bg-card text-soft hover:bg-hover"}`}
                >
                  {clipOutliers ? "已开启" : "全量纵轴"}
                </button>
              </div>
            ) : null}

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
