// 四类顶刊图 + 离群断轴箭头离线 SVG 渲染器（零外部依赖，支持悬停/点击/键盘读数与 SVG/PNG 矢量导出）。
import type { ReactNode } from "react"
import type { PlotSpecV1 } from "../../../../packages/contract/src"
import {
  computeLinearDomain,
  FONT_MONO,
  fmtNum,
  fmtPValue,
  fmtShortNum,
  type LinearAxisDomain,
  type OutlierBreakResult,
  type PaletteSpec,
  type PlotCiLevel,
  type PlotPoint,
  type PlotRefLine,
  type PlotRenderKind,
  tickDigitsForSpan,
} from "./plot-spec"
import type { PlotTick } from "./plot-utils"

export type PlotFrame = {
  W: number
  H: number
  padTop: number
  padBottom: number
  padLeft: number
  padRight: number
  plotW: number
  plotH: number
  denseEventLabels: boolean
  labelStep: number
}

export function computePlotFrame(
  kind: PlotRenderKind,
  pointCount: number,
  title: string,
  xLabel: string,
  yLabel: string,
): PlotFrame {
  const isEvent = kind === "event_study"
  const isForest = kind === "forest"
  const denseEventLabels = isEvent && pointCount > 8
  const labelStep = isEvent && pointCount > 14 ? Math.ceil(pointCount / 10) : 1
  const W = 560
  const H = isForest ? Math.max(220, 96 + pointCount * 36) : isEvent ? (denseEventLabels ? 320 : 300) : 312
  const padTop = title.trim() ? 42 : 22
  const padBottom = denseEventLabels ? (xLabel.trim() ? 66 : 50) : (xLabel.trim() ? 48 : 32)
  const padLeft = isForest ? 132 : (yLabel.trim() ? 66 : 52)
  const padRight = isForest ? 36 : 24
  return { W, H, padTop, padBottom, padLeft, padRight, plotW: W - padLeft - padRight, plotH: H - padTop - padBottom, denseEventLabels, labelStep }
}

function handleActivateKey(e: React.KeyboardEvent, onActivate: () => void) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault()
    onActivate()
  }
}

function AxisBreakMarks({ x, y, dir }: { x: number; y: number; dir: "top" | "bottom" }) {
  const dy = dir === "top" ? 6 : -6
  return (
    <g data-role="axis-break" data-break-side={dir}>
      <line x1={x - 4} y1={y + dy - 3} x2={x + 4} y2={y + dy + 3} stroke="#475569" strokeWidth={1.3} />
      <line x1={x - 4} y1={y + dy + 2} x2={x + 4} y2={y + dy + 8} stroke="#475569" strokeWidth={1.3} />
    </g>
  )
}

function OutlierArrowBadge({ x, yEdge, dir, text, color, pointIndex }: { x: number; yEdge: number; dir: "up" | "down"; text: string; color: string; pointIndex: number }) {
  const isUp = dir === "up"
  const tipY = isUp ? yEdge + 3 : yEdge - 3
  const baseY = isUp ? yEdge + 11 : yEdge - 11
  const pillY = isUp ? yEdge + 13 : yEdge - 27
  const w = Math.max(42, text.length * 6.2 + 10)
  return (
    <g data-role="outlier-arrow" data-outlier-dir={dir} data-point-index={pointIndex}>
      <polygon points={`${x},${tipY} ${x - 4},${baseY} ${x + 4},${baseY}`} fill={color} />
      <rect x={x - w / 2} y={pillY} width={w} height={15} rx={3} fill="#ffffff" stroke={color} strokeWidth={0.95} />
      <text x={x} y={pillY + 11} textAnchor="middle" fill={color} fontSize={9} fontWeight={600} style={{ fontFamily: FONT_MONO }}>{text}</text>
    </g>
  )
}

function NumericAxesGrid({
  frame,
  yTicks,
  ySpan,
  xDom,
  xTickCount,
  formatX,
}: {
  frame: PlotFrame
  yTicks: readonly PlotTick[]
  ySpan: number
  xDom?: LinearAxisDomain
  xTickCount?: number
  formatX?: (v: number) => string
}) {
  const { padTop, padLeft, plotW, plotH } = frame
  return (
    <>
      {yTicks.map((t, idx) => {
        const y = padTop + (1 - t.ratio) * plotH
        return (
          <g key={`y-${idx}`}>
            <line x1={padLeft} y1={y} x2={padLeft + plotW} y2={y} stroke="#f1f5f9" strokeWidth={1} />
            <line x1={padLeft - 4} y1={y} x2={padLeft} y2={y} stroke="#94a3b8" strokeWidth={1} />
            <text x={padLeft - 8} y={y + 3.5} textAnchor="end" fill="#475569" fontSize={10} style={{ fontFamily: FONT_MONO }}>
              {fmtNum(t.value, tickDigitsForSpan(ySpan))}
            </text>
          </g>
        )
      })}
      {xDom
        ? xDom.ticks(xTickCount ?? 5).map((t, idx) => {
            const x = padLeft + t.ratio * plotW
            return (
              <g key={`x-${idx}`}>
                <line x1={x} y1={padTop + plotH} x2={x} y2={padTop + plotH + 4} stroke="#94a3b8" strokeWidth={1} />
                <text x={x} y={padTop + plotH + 16} textAnchor="middle" fill="#475569" fontSize={10} style={{ fontFamily: FONT_MONO }}>
                  {formatX ? formatX(t.value) : fmtNum(t.value, tickDigitsForSpan(xDom.span))}
                </text>
              </g>
            )
          })
        : null}
      <line x1={padLeft} y1={padTop} x2={padLeft} y2={padTop + plotH} stroke="#334155" strokeWidth={1.1} />
      <line x1={padLeft} y1={padTop + plotH} x2={padLeft + plotW} y2={padTop + plotH} stroke="#334155" strokeWidth={1.1} />
    </>
  )
}

export function renderEventOrForestSvg(args: {
  frame: PlotFrame
  points: readonly PlotPoint[]
  isEventStudy: boolean
  outlierBreak: OutlierBreakResult
  clipOutliers: boolean
  palette: PaletteSpec
  z: number
  ciLevel: PlotCiLevel
  refLine: PlotRefLine
  refValue: number
  activeIndex: number
  onSelectIndex: (idx: number) => void
}): ReactNode {
  const { frame, points, isEventStudy, outlierBreak, clipOutliers, palette, z, ciLevel, refLine, refValue, activeIndex, onSelectIndex } = args
  const { padTop, padLeft, plotW, plotH, denseEventLabels, labelStep } = frame
  const useBreak = isEventStudy && outlierBreak.hasOutliers && clipOutliers
  const domain = useBreak ? outlierBreak.focusedDomain : outlierBreak.fullDomain
  const ticks = domain.ticks(5)
  const dashAttr = refLine === "dashed" ? "4 3" : undefined
  const safeIdx = points.length ? Math.min(Math.max(0, activeIndex), points.length - 1) : -1
  const mapValX = (v: number) => padLeft + domain.toRatio(v) * plotW
  const mapValY = (v: number) => padTop + (1 - domain.toRatio(v)) * plotH
  const mapCatX = (i: number) => (points.length <= 1 ? padLeft + plotW / 2 : padLeft + (i / (points.length - 1)) * plotW)
  const mapCatY = (i: number) => (points.length <= 1 ? padTop + plotH / 2 : padTop + ((i + 0.5) / points.length) * plotH)

  if (isEventStudy) {
    const states = useBreak ? outlierBreak.pointStates : points.map(() => ({ pointClip: null, ciClipHigh: false, ciClipLow: false }))
    const segs: string[] = []
    let current: string[] = []
    for (let i = 0; i < points.length; i++) {
      if (states[i]!.pointClip === null) {
        current.push(`${current.length === 0 ? "M" : "L"}${mapCatX(i).toFixed(2)},${mapValY(points[i]!.estimate).toFixed(2)}`)
      } else {
        if (current.length >= 2) segs.push(current.join(" "))
        current = []
      }
    }
    if (current.length >= 2) segs.push(current.join(" "))
    const refRatio = domain.toRatio(refValue)
    const showRef = refLine !== "none" && refRatio >= -0.02 && refRatio <= 1.02

    return (
      <>
        <NumericAxesGrid frame={frame} yTicks={ticks} ySpan={domain.span} />
        {useBreak && outlierBreak.hasTopBreak ? <AxisBreakMarks x={padLeft} y={padTop} dir="top" /> : null}
        {useBreak && outlierBreak.hasBottomBreak ? <AxisBreakMarks x={padLeft} y={padTop + plotH} dir="bottom" /> : null}
        {showRef ? (
          <line data-role="ref-line" x1={padLeft} y1={mapValY(refValue)} x2={padLeft + plotW} y2={mapValY(refValue)} stroke={palette.ref} strokeWidth={1.2} strokeDasharray={dashAttr} />
        ) : null}
        {points.map((p, i) => (p.isRef && refLine !== "none" ? (
          <line key={`base-${p.label}-${i}`} x1={mapCatX(i)} y1={padTop} x2={mapCatX(i)} y2={padTop + plotH} stroke="#cbd5e1" strokeWidth={1} strokeDasharray="3 3" />
        ) : null))}
        {segs.map((d, idx) => <path key={`seg-${idx}`} d={d} fill="none" stroke={palette.line} strokeWidth={1.5} strokeOpacity={0.75} />)}
        {points.map((p, i) => {
          const x = mapCatX(i), half = p.isRef ? 0 : p.se * z, st = states[i]!, active = i === safeIdx
          const rx = Math.max(padLeft + 1, x - 14)
          const rw = Math.max(0, Math.min(padLeft + plotW - 1, x + 14) - rx)
          const showTickLabel = !denseEventLabels || labelStep === 1 || i % labelStep === 0 || i === 0 || i === points.length - 1 || p.isRef
          const yEst = mapValY(p.estimate)
          const yHi = useBreak && st.ciClipHigh ? padTop + 6 : mapValY(p.estimate + half)
          const yLo = useBreak && st.ciClipLow ? padTop + plotH - 6 : mapValY(p.estimate - half)
          return (
            <g
              key={`${p.label}-${i}`}
              role="button"
              tabIndex={0}
              aria-label={`${p.label}：系数 ${fmtNum(p.estimate)}，${ciLevel}% 置信区间 ${fmtNum(p.estimate - half)} 至 ${fmtNum(p.estimate + half)}`}
              onMouseEnter={() => onSelectIndex(i)}
              onFocus={() => onSelectIndex(i)}
              onClick={() => onSelectIndex(i)}
              onKeyDown={(e) => handleActivateKey(e, () => onSelectIndex(i))}
              className="cursor-pointer outline-none"
            >
              <rect x={rx} y={padTop} width={rw} height={Math.max(0, plotH - 1)} fill={active ? "#f8fafc" : "transparent"} />
              {useBreak && st.pointClip ? (
                <OutlierArrowBadge x={x} yEdge={st.pointClip === "up" ? padTop : padTop + plotH} dir={st.pointClip} text={`${st.pointClip === "up" ? "↑" : "↓"} ${fmtShortNum(p.estimate)}`} color={palette.point} pointIndex={i} />
              ) : (
                <>
                  <line data-role="ci-bar" data-point-index={i} data-ci-low={fmtNum(p.estimate - half)} data-ci-high={fmtNum(p.estimate + half)} x1={x} y1={yHi} x2={x} y2={yLo} stroke={palette.ci} strokeWidth={active ? 2.2 : 1.7} />
                  {half > 0 ? (
                    <>
                      {!(useBreak && st.ciClipHigh) ? <line x1={x - 4} y1={yHi} x2={x + 4} y2={yHi} stroke={palette.ci} strokeWidth={1.4} /> : null}
                      {!(useBreak && st.ciClipLow) ? <line x1={x - 4} y1={yLo} x2={x + 4} y2={yLo} stroke={palette.ci} strokeWidth={1.4} /> : null}
                    </>
                  ) : null}
                  {useBreak && st.ciClipHigh ? <OutlierArrowBadge x={x} yEdge={padTop} dir="up" text={`↑ ${fmtShortNum(p.estimate + half)}`} color={palette.ci} pointIndex={i} /> : null}
                  {useBreak && st.ciClipLow ? <OutlierArrowBadge x={x} yEdge={padTop + plotH} dir="down" text={`↓ ${fmtShortNum(p.estimate - half)}`} color={palette.ci} pointIndex={i} /> : null}
                  <circle cx={x} cy={yEst} r={active ? 4.8 : 4} fill={p.isRef ? "#ffffff" : palette.point} stroke={palette.point} strokeWidth={1.8} />
                </>
              )}
              {showTickLabel ? (
                <text
                  x={x}
                  y={padTop + plotH + (denseEventLabels ? 14 : 15)}
                  textAnchor={denseEventLabels ? "end" : "middle"}
                  transform={denseEventLabels ? `rotate(-35 ${x.toFixed(1)} ${(padTop + plotH + 14).toFixed(1)})` : undefined}
                  fill="#334155"
                  fontSize={denseEventLabels ? 9.5 : 10}
                  style={{ fontFamily: FONT_MONO }}
                >
                  {p.label}
                </text>
              ) : null}
            </g>
          )
        })}
      </>
    )
  }

  return (
    <>
      {ticks.map((t, idx) => {
        const x = padLeft + t.ratio * plotW
        return (
          <g key={idx}>
            <line x1={x} y1={padTop} x2={x} y2={padTop + plotH} stroke="#f1f5f9" strokeWidth={1} />
            <line x1={x} y1={padTop + plotH} x2={x} y2={padTop + plotH + 4} stroke="#94a3b8" strokeWidth={1} />
            <text x={x} y={padTop + plotH + 16} textAnchor="middle" fill="#475569" fontSize={10} style={{ fontFamily: FONT_MONO }}>
              {fmtNum(t.value, tickDigitsForSpan(domain.span))}
            </text>
          </g>
        )
      })}
      <line x1={padLeft} y1={padTop} x2={padLeft} y2={padTop + plotH} stroke="#334155" strokeWidth={1.1} />
      <line x1={padLeft} y1={padTop + plotH} x2={padLeft + plotW} y2={padTop + plotH} stroke="#334155" strokeWidth={1.1} />
      {refLine !== "none" ? (
        <line data-role="ref-line" x1={mapValX(refValue)} y1={padTop} x2={mapValX(refValue)} y2={padTop + plotH} stroke={palette.ref} strokeWidth={1.2} strokeDasharray={dashAttr} />
      ) : null}
      {points.map((p, i) => {
        const y = mapCatY(i), half = p.isRef ? 0 : p.se * z
        const xEst = mapValX(p.estimate), xLo = mapValX(p.estimate - half), xHi = mapValX(p.estimate + half)
        const active = i === safeIdx
        const shortLabel = p.label.length > 16 ? `${p.label.slice(0, 15)}…` : p.label
        return (
          <g
            key={`${p.label}-${i}`}
            role="button"
            tabIndex={0}
            aria-label={`${p.label}：系数 ${fmtNum(p.estimate)}，${ciLevel}% 置信区间 ${fmtNum(p.estimate - half)} 至 ${fmtNum(p.estimate + half)}`}
            onMouseEnter={() => onSelectIndex(i)}
            onFocus={() => onSelectIndex(i)}
            onClick={() => onSelectIndex(i)}
            onKeyDown={(e) => handleActivateKey(e, () => onSelectIndex(i))}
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
  )
}

export function renderPlaceboDensitySvg(args: {
  frame: PlotFrame
  spec: PlotSpecV1
  palette: PaletteSpec
  refLine: PlotRefLine
  refValue: number
  activeIndex: number
  onSelectIndex: (idx: number) => void
}): ReactNode {
  const { frame, spec, palette, refLine, refValue, activeIndex, onSelectIndex } = args
  const { padTop, padLeft, plotW, plotH } = frame
  const bins = spec.bins ?? [], kde = spec.kde ?? [], actual = spec.actualEffect ?? 0
  const xVals = [actual, ...bins.flatMap((b) => [b.x0, b.x1]), ...kde.map((k) => k.x)]
  if (refLine !== "none" && Number.isFinite(refValue)) xVals.push(refValue)
  const xDom = computeLinearDomain(xVals, 0.08)
  const yDom = computeLinearDomain([0, ...bins.map((b) => b.density), ...kde.map((k) => k.y)], 0.16, { clampMinZero: true })
  const mapX = (v: number) => padLeft + xDom.toRatio(v) * plotW
  const mapY = (v: number) => padTop + (1 - yDom.toRatio(v)) * plotH
  const dashAttr = refLine === "dashed" ? "4 3" : undefined
  const actualColor = palette.id === "mono_print" ? "#111827" : "#b91c1c"
  const actualX = mapX(actual), placeLeft = actualX > padLeft + plotW * 0.64
  const kdePath = kde.length >= 2 ? kde.map((k, i) => `${i === 0 ? "M" : "L"}${mapX(k.x).toFixed(2)},${mapY(k.y).toFixed(2)}`).join(" ") : ""
  const safeIdx = bins.length ? Math.min(Math.max(0, activeIndex), bins.length - 1) : Math.min(Math.max(0, activeIndex), Math.max(0, kde.length - 1))

  return (
    <>
      <NumericAxesGrid frame={frame} yTicks={yDom.ticks(4)} ySpan={yDom.span} xDom={xDom} />
      {refLine !== "none" ? (
        <line data-role="ref-line" x1={mapX(refValue)} y1={padTop} x2={mapX(refValue)} y2={padTop + plotH} stroke={palette.ref} strokeWidth={1.1} strokeDasharray={dashAttr} />
      ) : null}
      {bins.map((b, i) => {
        const x0 = mapX(b.x0), x1 = mapX(b.x1), yTop = mapY(b.density), active = i === safeIdx
        return (
          <g
            key={`bin-${i}`}
            role="button"
            tabIndex={0}
            aria-label={`区间 ${fmtShortNum(b.x0)} 至 ${fmtShortNum(b.x1)}，频次 ${b.count}，密度 ${fmtNum(b.density)}`}
            onMouseEnter={() => onSelectIndex(i)}
            onFocus={() => onSelectIndex(i)}
            onClick={() => onSelectIndex(i)}
            onKeyDown={(e) => handleActivateKey(e, () => onSelectIndex(i))}
            className="cursor-pointer outline-none"
          >
            <rect data-role="placebo-bin" x={x0} y={yTop} width={Math.max(1, x1 - x0 - 0.8)} height={Math.max(0, padTop + plotH - yTop)} fill={palette.ci} fillOpacity={active ? 0.45 : 0.24} stroke={palette.ci} strokeWidth={active ? 1.2 : 0.6} />
          </g>
        )
      })}
      {kdePath ? <path data-role="placebo-kde" d={kdePath} fill="none" stroke={palette.line} strokeWidth={2} /> : null}
      {!bins.length && kde.map((k, i) => (
        <circle
          key={`kde-pt-${i}`}
          role="button"
          tabIndex={0}
          aria-label={`x = ${fmtNum(k.x)}，密度 ${fmtNum(k.y)}`}
          cx={mapX(k.x)}
          cy={mapY(k.y)}
          r={i === safeIdx ? 4 : 2.5}
          fill={i === safeIdx ? palette.point : "transparent"}
          onMouseEnter={() => onSelectIndex(i)}
          onFocus={() => onSelectIndex(i)}
          onClick={() => onSelectIndex(i)}
          onKeyDown={(e) => handleActivateKey(e, () => onSelectIndex(i))}
          className="cursor-pointer outline-none"
        />
      ))}
      <line data-role="actual-effect-line" x1={actualX} y1={padTop} x2={actualX} y2={padTop + plotH} stroke={actualColor} strokeWidth={1.8} strokeDasharray="5 3" />
      <text x={placeLeft ? actualX - 6 : actualX + 6} y={padTop + 14} textAnchor={placeLeft ? "end" : "start"} fill={actualColor} fontSize={10} fontWeight={600} style={{ fontFamily: FONT_MONO }}>
        {`真实效应 ${fmtNum(actual)}${spec.pValue !== undefined ? ` (${fmtPValue(spec.pValue)})` : ""}`}
      </text>
    </>
  )
}

export function renderRddBinscatterSvg(args: {
  frame: PlotFrame
  spec: PlotSpecV1
  palette: PaletteSpec
  z: number
  refLine: PlotRefLine
  activeIndex: number
  onSelectIndex: (idx: number) => void
}): ReactNode {
  const { frame, spec, palette, z, refLine, activeIndex, onSelectIndex } = args
  const { padTop, padLeft, plotW, plotH } = frame
  const cutoff = spec.cutoff ?? 0, rdBins = spec.rdBins ?? [], fitLeft = spec.fitLeft ?? [], fitRight = spec.fitRight ?? []
  const xVals = [cutoff, ...rdBins.map((b) => b.x), ...fitLeft.map((p) => p.x), ...fitRight.map((p) => p.x)]
  if (spec.bandwidth) xVals.push(cutoff - spec.bandwidth, cutoff + spec.bandwidth)
  const yVals = [
    ...rdBins.flatMap((b) => (b.se ? [b.y - z * b.se, b.y + z * b.se] : [b.y])),
    ...fitLeft.flatMap((p) => [p.y, ...(p.ciLow !== undefined && p.ciHigh !== undefined ? [p.ciLow, p.ciHigh] : [])]),
    ...fitRight.flatMap((p) => [p.y, ...(p.ciLow !== undefined && p.ciHigh !== undefined ? [p.ciLow, p.ciHigh] : [])]),
  ]
  const xDom = computeLinearDomain(xVals, 0.06), yDom = computeLinearDomain(yVals, 0.12)
  const mapX = (v: number) => padLeft + xDom.toRatio(v) * plotW
  const mapY = (v: number) => padTop + (1 - yDom.toRatio(v)) * plotH
  const dashAttr = refLine === "dashed" ? "4 3" : undefined
  const safeIdx = rdBins.length ? Math.min(Math.max(0, activeIndex), rdBins.length - 1) : -1
  const bandPath = (curve: NonNullable<PlotSpecV1["fitLeft"]>) => {
    if (curve.length < 2 || !curve.every((p) => p.ciLow !== undefined && p.ciHigh !== undefined)) return ""
    return `${curve.map((p, i) => `${i === 0 ? "M" : "L"}${mapX(p.x).toFixed(2)},${mapY(p.ciHigh!).toFixed(2)}`).join(" ")} ${[...curve].reverse().map((p) => `L${mapX(p.x).toFixed(2)},${mapY(p.ciLow!).toFixed(2)}`).join(" ")} Z`
  }
  const linePath = (curve: NonNullable<PlotSpecV1["fitLeft"]>) =>
    curve.length >= 2 ? curve.map((p, i) => `${i === 0 ? "M" : "L"}${mapX(p.x).toFixed(2)},${mapY(p.y).toFixed(2)}`).join(" ") : ""

  return (
    <>
      {spec.bandwidth ? (
        <rect x={mapX(cutoff - spec.bandwidth)} y={padTop} width={Math.max(1, mapX(cutoff + spec.bandwidth) - mapX(cutoff - spec.bandwidth))} height={plotH} fill="#f1f5f9" fillOpacity={0.55} />
      ) : null}
      <NumericAxesGrid frame={frame} yTicks={yDom.ticks(5)} ySpan={yDom.span} xDom={xDom} />
      {refLine !== "none" ? (
        <line data-role="rdd-cutoff-line" x1={mapX(cutoff)} y1={padTop} x2={mapX(cutoff)} y2={padTop + plotH} stroke={palette.ref} strokeWidth={1.3} strokeDasharray={dashAttr} />
      ) : null}
      {bandPath(fitLeft) ? <path data-role="rdd-ci-band" d={bandPath(fitLeft)} fill={palette.ci} fillOpacity={0.16} /> : null}
      {bandPath(fitRight) ? <path data-role="rdd-ci-band" d={bandPath(fitRight)} fill={palette.point} fillOpacity={0.16} /> : null}
      {linePath(fitLeft) ? <path data-role="rdd-fit-left" d={linePath(fitLeft)} fill="none" stroke={palette.ci} strokeWidth={2} /> : null}
      {linePath(fitRight) ? <path data-role="rdd-fit-right" d={linePath(fitRight)} fill="none" stroke={palette.point} strokeWidth={2} /> : null}
      {rdBins.map((b, i) => {
        const cx = mapX(b.x), cy = mapY(b.y), active = i === safeIdx, col = b.side === "left" ? palette.ci : palette.point, half = b.se ? b.se * z : 0
        return (
          <g
            key={`rd-${i}`}
            data-role="rdd-bin"
            role="button"
            tabIndex={0}
            aria-label={`${b.side === "left" ? "断点左侧" : "断点右侧"}：x = ${fmtNum(b.x)}，y = ${fmtNum(b.y)}`}
            onMouseEnter={() => onSelectIndex(i)}
            onFocus={() => onSelectIndex(i)}
            onClick={() => onSelectIndex(i)}
            onKeyDown={(e) => handleActivateKey(e, () => onSelectIndex(i))}
            className="cursor-pointer outline-none"
          >
            {half > 0 ? <line data-role="ci-bar" data-point-index={i} x1={cx} y1={mapY(b.y + half)} x2={cx} y2={mapY(b.y - half)} stroke={col} strokeOpacity={0.55} strokeWidth={1.2} /> : null}
            <circle cx={cx} cy={cy} r={active ? 4.6 : 3.4} fill={b.side === "left" ? "#ffffff" : col} stroke={col} strokeWidth={1.6} />
          </g>
        )
      })}
      {spec.tau !== undefined ? (
        <text x={padLeft + plotW - 6} y={padTop + 14} textAnchor="end" fill={palette.point} fontSize={10} fontWeight={600} style={{ fontFamily: FONT_MONO }}>
          {`τ = ${fmtNum(spec.tau)}${spec.tauSe !== undefined ? ` (SE ${fmtNum(spec.tauSe)})` : ""}`}
        </text>
      ) : null}
    </>
  )
}

export function renderScmTrajectorySvg(args: {
  frame: PlotFrame
  spec: PlotSpecV1
  palette: PaletteSpec
  refLine: PlotRefLine
  activeIndex: number
  onSelectIndex: (idx: number) => void
}): ReactNode {
  const { frame, spec, palette, refLine, activeIndex, onSelectIndex } = args
  const { padTop, padLeft, plotW, plotH } = frame
  const periods = spec.periods ?? [], treated = spec.treated ?? [], synthetic = spec.synthetic ?? []
  const treatPeriod = spec.treatPeriod ?? periods[0] ?? 0
  const tLabel = spec.treatedLabel ?? "处理组", sLabel = spec.syntheticLabel ?? "合成控制"
  const xDom = computeLinearDomain([...periods, treatPeriod], 0.04)
  const yDom = computeLinearDomain([...treated, ...synthetic], 0.14)
  const mapX = (v: number) => padLeft + xDom.toRatio(v) * plotW
  const mapY = (v: number) => padTop + (1 - yDom.toRatio(v)) * plotH
  const dashAttr = refLine === "dashed" ? "4 3" : undefined
  const safeIdx = periods.length ? Math.min(Math.max(0, activeIndex), periods.length - 1) : -1
  const treatedPath = periods.map((p, i) => `${i === 0 ? "M" : "L"}${mapX(p).toFixed(2)},${mapY(treated[i]!).toFixed(2)}`).join(" ")
  const synthPath = periods.map((p, i) => `${i === 0 ? "M" : "L"}${mapX(p).toFixed(2)},${mapY(synthetic[i]!).toFixed(2)}`).join(" ")

  return (
    <>
      <NumericAxesGrid
        frame={frame}
        yTicks={yDom.ticks(5)}
        ySpan={yDom.span}
        xDom={xDom}
        xTickCount={Math.min(6, Math.max(3, periods.length))}
        formatX={(v) => (xDom.span >= 2 ? String(Math.round(v)) : fmtShortNum(v))}
      />
      {refLine !== "none" ? (
        <line data-role="scm-treat-line" x1={mapX(treatPeriod)} y1={padTop} x2={mapX(treatPeriod)} y2={padTop + plotH} stroke={palette.ref} strokeWidth={1.3} strokeDasharray={dashAttr} />
      ) : null}
      <path data-role="scm-synthetic-line" d={synthPath} fill="none" stroke={palette.ci} strokeWidth={1.8} strokeDasharray="5 3" />
      <path data-role="scm-treated-line" d={treatedPath} fill="none" stroke={palette.line} strokeWidth={2.1} />
      {periods.map((p, i) => {
        const cx = mapX(p), active = i === safeIdx
        const rx = Math.max(padLeft + 1, cx - 10)
        const rw = Math.max(4, Math.min(padLeft + plotW - 1, cx + 10) - rx)
        return (
          <g
            key={`scm-${i}`}
            data-role="scm-period"
            role="button"
            tabIndex={0}
            aria-label={`时期 ${p}：${tLabel} ${fmtNum(treated[i]!)}，${sLabel} ${fmtNum(synthetic[i]!)}`}
            onMouseEnter={() => onSelectIndex(i)}
            onFocus={() => onSelectIndex(i)}
            onClick={() => onSelectIndex(i)}
            onKeyDown={(e) => handleActivateKey(e, () => onSelectIndex(i))}
            className="cursor-pointer outline-none"
          >
            <rect x={rx} y={padTop} width={rw} height={Math.max(0, plotH - 1)} fill={active ? "#f8fafc" : "transparent"} />
            <circle cx={cx} cy={mapY(synthetic[i]!)} r={active ? 4.2 : 3} fill="#ffffff" stroke={palette.ci} strokeWidth={1.5} />
            <circle cx={cx} cy={mapY(treated[i]!)} r={active ? 4.5 : 3.2} fill={palette.point} stroke={palette.point} strokeWidth={1.5} />
          </g>
        )
      })}
      <g data-role="scm-legend">
        <line x1={padLeft + 10} y1={padTop + 12} x2={padLeft + 26} y2={padTop + 12} stroke={palette.line} strokeWidth={2.1} />
        <text x={padLeft + 30} y={padTop + 15.5} fill="#1e293b" fontSize={10}>{tLabel}</text>
        <line x1={padLeft + 10} y1={padTop + 26} x2={padLeft + 26} y2={padTop + 26} stroke={palette.ci} strokeWidth={1.8} strokeDasharray="5 3" />
        <text x={padLeft + 30} y={padTop + 29.5} fill="#475569" fontSize={10}>{sLabel}</text>
      </g>
    </>
  )
}
