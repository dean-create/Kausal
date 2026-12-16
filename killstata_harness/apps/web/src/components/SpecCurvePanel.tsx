import { ChevronDown, ChevronRight, Play, SlidersHorizontal, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type { SpecCurvePoint, SpecCurveRequest, SpecCurveResult } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { useStore } from "../store"

const DATA_TABLE_RE = /\.(csv|tsv|xlsx?|xlsm|dta|z?sav|parquet|pq)$/i

function cleanControlList(controls: readonly string[] | undefined, y?: string, treatment?: string): string[] {
  const excluded = new Set([y?.trim() ?? "", treatment?.trim() ?? ""].filter(Boolean))
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of controls ?? []) {
    const c = raw.trim()
    if (!c || excluded.has(c) || seen.has(c)) continue
    seen.add(c)
    out.push(c)
  }
  return out
}

export type SpecCurveDefaults = {
  inputName?: string
  y?: string
  treatment?: string
  controls?: string[]
  fixedEffects?: string[]
  clusterVar?: string | null
}

export type SpecCurvePanelProps = {
  workspaceId?: string
  defaults?: SpecCurveDefaults
  availableInputs?: string[]
  initialResult?: SpecCurveResult | null
  staticView?: boolean
}

const WINSOR_OPTIONS = [0, 0.01, 0.025] as const

function fmtNum(v: number | null | undefined, digits = 3): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—"
  const a = Math.abs(v)
  if (a !== 0 && (a < 1e-3 || a >= 1e6)) return v.toExponential(2)
  return v.toFixed(digits)
}

function fmtShare(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—"
  return `${Math.round(v * 100)}%`
}

function fmtWinsor(w: number): string {
  if (!Number.isFinite(w) || w <= 0) return "不缩尾"
  return `${+(w * 100).toFixed(1)}%`
}

function fmtFe(fe: string[]): string {
  return fe.length ? fe.join(" + ") : "无"
}

type MatrixRow = {
  key: string
  group: string
  label: string
  match: (p: SpecCurvePoint) => boolean
}

function buildMatrixRows(points: SpecCurvePoint[]): MatrixRow[] {
  const rows: MatrixRow[] = []
  const addGroup = (group: string, extractor: (p: SpecCurvePoint) => string) => {
    for (const v of [...new Set(points.map(extractor))]) {
      rows.push({ key: `${group}:${v}`, group, label: `${group} · ${v}`, match: (p) => extractor(p) === v })
    }
  }
  addGroup("固定效应", (p) => fmtFe(p.dimensions.fe))
  addGroup("聚类", (p) => p.dimensions.cluster ?? "无")
  addGroup("缩尾", (p) => fmtWinsor(p.dimensions.winsor))
  if (points.some((p) => p.dimensions.subsample !== null)) addGroup("子样本", (p) => p.dimensions.subsample ?? "全样本")
  if (points.length > 0) addGroup("估计量", (p) => p.dimensions.estimator.toUpperCase())
  return rows
}

function SpecCurveChart({ points, activeId, onSelect }: { points: SpecCurvePoint[]; activeId: string | null; onSelect: (id: string) => void }) {
  const valid = useMemo(
    () => points.filter((p) => p.status === "ok" && p.estimate !== null && Number.isFinite(p.estimate)).sort((a, b) => (a.estimate ?? 0) - (b.estimate ?? 0)),
    [points],
  )
  const matrixRows = useMemo(() => buildMatrixRows(valid), [valid])
  if (!valid.length) return <p className="py-3 text-center text-xs text-mute">暂无可绘制的收敛规格。</p>

  const lows = valid.map((p) => (p.ciLow !== null && Number.isFinite(p.ciLow) ? p.ciLow : p.estimate!))
  const highs = valid.map((p) => (p.ciHigh !== null && Number.isFinite(p.ciHigh) ? p.ciHigh : p.estimate!))
  const rawMin = Math.min(0, ...lows), rawMax = Math.max(0, ...highs)
  const span = rawMax - rawMin, pad = span < 1e-12 ? 1 : span * 0.12
  const yMin = rawMin - pad, yMax = rawMax + pad, ySpan = yMax - yMin
  const labelW = 116, plotRightPad = 14, plotW = Math.max(220, valid.length * 14)
  const W = labelW + plotW + plotRightPad, topPad = 12, curveH = 124, gapH = 16, rowH = 15
  const matrixTop = topPad + curveH + gapH, H = matrixTop + matrixRows.length * rowH + 10
  const stepX = valid.length === 1 ? 0 : plotW / (valid.length - 1)
  const toX = (i: number) => (valid.length === 1 ? labelW + plotW / 2 : labelW + i * stepX)
  const toY = (v: number) => topPad + ((yMax - v) / ySpan) * curveH
  const zeroY = toY(0), colHitW = Math.max(10, valid.length > 1 ? stepX : 28)

  return (
    <div className="thin-scroll overflow-x-auto">
      <svg role="group" aria-label={`规格曲线图，共 ${valid.length} 项规格`} viewBox={`0 0 ${W} ${H}`} className="w-full max-w-full min-w-[320px] select-none">
        <line x1={labelW - 4} y1={topPad} x2={labelW - 4} y2={topPad + curveH} stroke="var(--color-line)" strokeWidth="1" />
        <line x1={labelW - 4} y1={zeroY} x2={W - plotRightPad + 4} y2={zeroY} stroke="var(--color-line-strong)" strokeWidth="1" strokeDasharray="3 3" />
        <text x={labelW - 8} y={topPad + 7} textAnchor="end" fill="var(--color-mute)" className="num font-mono text-[9.5px]">{fmtNum(yMax, 2)}</text>
        {zeroY > topPad + 14 && zeroY < topPad + curveH - 10 ? (
          <text x={labelW - 8} y={zeroY + 3} textAnchor="end" fill="var(--color-mute)" className="num font-mono text-[9.5px]">0</text>
        ) : null}
        <text x={labelW - 8} y={topPad + curveH} textAnchor="end" fill="var(--color-mute)" className="num font-mono text-[9.5px]">{fmtNum(yMin, 2)}</text>

        <line x1={labelW - 4} y1={matrixTop - 8} x2={W - plotRightPad + 4} y2={matrixTop - 8} stroke="var(--color-line)" strokeWidth="1" />
        {matrixRows.map((row, rIdx) => {
          const y = matrixTop + rIdx * rowH + rowH / 2
          const shortLabel = row.label.length > 16 ? `${row.label.slice(0, 15)}…` : row.label
          return (
            <text key={row.key} x={labelW - 8} y={y + 3} textAnchor="end" fill="var(--color-soft)" className="text-[9.5px]">
              <title>{row.label}</title>
              {shortLabel}
            </text>
          )
        })}

        {valid.map((pt, idx) => {
          const x = toX(idx), yEst = toY(pt.estimate!)
          const yLo = pt.ciLow !== null && Number.isFinite(pt.ciLow) ? toY(pt.ciLow) : yEst
          const yHi = pt.ciHigh !== null && Number.isFinite(pt.ciHigh) ? toY(pt.ciHigh) : yEst
          const isActive = pt.id === activeId
          const tone = pt.isBaseline ? "var(--color-accent)" : isActive ? "var(--color-ink)" : "var(--color-soft)"
          return (
            <g
              key={pt.id}
              role="button"
              tabIndex={0}
              aria-label={`${pt.label}：估计值 ${fmtNum(pt.estimate)}`}
              onMouseEnter={() => onSelect(pt.id)}
              onFocus={() => onSelect(pt.id)}
              onClick={() => onSelect(pt.id)}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(pt.id) } }}
              className="cursor-pointer outline-none"
            >
              {isActive ? <rect x={x - colHitW / 2} y={topPad - 2} width={colHitW} height={H - topPad - 4} rx={3} fill="var(--color-hover)" opacity={0.7} /> : null}
              <rect x={x - colHitW / 2} y={topPad - 2} width={colHitW} height={H - topPad - 4} fill="transparent" />
              <line x1={x} y1={yHi} x2={x} y2={yLo} stroke={tone} strokeWidth={pt.isBaseline || isActive ? 2 : 1.2} />
              <circle cx={x} cy={yEst} r={pt.isBaseline ? 4.2 : isActive ? 3.8 : 2.8} fill={tone} stroke={pt.isBaseline ? "var(--color-card)" : "none"} strokeWidth={pt.isBaseline ? 1.4 : 0} />
              {matrixRows.map((row, rIdx) => {
                const matched = row.match(pt)
                return <circle key={row.key} cx={x} cy={matrixTop + rIdx * rowH + rowH / 2} r={matched ? (pt.isBaseline || isActive ? 3 : 2.5) : 1.3} fill={matched ? tone : "var(--color-line)"} />
              })}
            </g>
          )
        })}
      </svg>
    </div>
  )
}

export function SpecCurvePanel({
  workspaceId,
  defaults,
  availableInputs,
  initialResult,
  staticView = false,
}: SpecCurvePanelProps) {
  const storeWsId = useStore((s) => s.workspaceId)
  const storeThreadId = useStore((s) => s.threadId)
  const storeInputs = useStore((s) => s.files?.inputs)
  const storeSourceFiles = useStore((s) => s.files?.sourceFiles)
  const readOnly = useStore((s) => s.readOnlyDemo) || isDemoReadOnly()
  const wsId = workspaceId ?? storeWsId
  const mountedRef = useRef(true)
  const activeScopeRef = useRef<{ ws?: string; thread?: string }>({ ws: wsId, thread: storeThreadId })
  activeScopeRef.current = { ws: wsId, thread: storeThreadId }
  const runSeqRef = useRef(0)
  const runAbortRef = useRef<AbortController | null>(null)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      runSeqRef.current++
      runAbortRef.current?.abort()
      runAbortRef.current = null
    }
  }, [])
  useEffect(() => {
    runSeqRef.current++
    runAbortRef.current?.abort()
    runAbortRef.current = null
    setRunning(false)
    setError("")
  }, [wsId, storeThreadId])
  const inputList = useMemo(() => {
    if (availableInputs) return availableInputs
    const seen = new Set<string>()
    const out: string[] = []
    for (const f of storeInputs ?? []) {
      if (!seen.has(f.path)) { seen.add(f.path); out.push(f.path) }
    }
    for (const f of storeSourceFiles ?? []) {
      if (DATA_TABLE_RE.test(f.path) && !seen.has(f.path)) { seen.add(f.path); out.push(f.path) }
    }
    return out
  }, [availableInputs, storeInputs, storeSourceFiles])

  const [result, setResult] = useState<SpecCurveResult | null>(initialResult ?? null)
  const [loading, setLoading] = useState(!staticView && initialResult === undefined && Boolean(wsId))
  const [running, setRunning] = useState(false)
  const [error, setError] = useState("")
  const [configOpen, setConfigOpen] = useState(!initialResult)
  const [activeId, setActiveId] = useState<string | null>(null)

  const [inputName, setInputName] = useState(defaults?.inputName ?? inputList[0] ?? "")
  const [yVar, setYVar] = useState(defaults?.y ?? "")
  const [treatment, setTreatment] = useState(defaults?.treatment ?? "")
  const [controls, setControls] = useState<string[]>(() => cleanControlList(defaults?.controls, defaults?.y, defaults?.treatment))
  const [winsors, setWinsors] = useState<number[]>([0, 0.01, 0.025])
  const [includeNoFe, setIncludeNoFe] = useState(true)
  const [includeDefaultFe, setIncludeDefaultFe] = useState(Boolean(defaults?.fixedEffects?.length))
  const [includeNoCluster, setIncludeNoCluster] = useState(true)
  const [includeDefaultCluster, setIncludeDefaultCluster] = useState(Boolean(defaults?.clusterVar))

  const defaultsKey = `${wsId ?? ""}\0${defaults?.inputName ?? ""}\0${defaults?.y ?? ""}\0${defaults?.treatment ?? ""}\0${(defaults?.controls ?? []).join(",")}\0${(defaults?.fixedEffects ?? []).join(",")}\0${defaults?.clusterVar ?? ""}`
  useEffect(() => {
    setYVar(defaults?.y ?? "")
    setTreatment(defaults?.treatment ?? "")
    setControls(cleanControlList(defaults?.controls, defaults?.y, defaults?.treatment))
    setIncludeDefaultFe(Boolean(defaults?.fixedEffects?.length))
    setIncludeDefaultCluster(Boolean(defaults?.clusterVar))
    setInputName(defaults?.inputName ?? inputList[0] ?? "")
  }, [defaultsKey])

  useEffect(() => {
    if (!inputList.length) return
    setInputName((prev) => (prev && inputList.includes(prev) ? prev : (defaults?.inputName && inputList.includes(defaults.inputName) ? defaults.inputName : inputList[0]!)))
  }, [inputList, defaults?.inputName])

  useEffect(() => {
    if (staticView || initialResult !== undefined || !wsId) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    setResult(null)
    setActiveId(null)
    setError("")
    setLoading(true)
    void api.latestSpecCurve(wsId, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setResult(res ?? null)
          setConfigOpen(!res)
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setResult(null)
          setActiveId(null)
          setConfigOpen(true)
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [wsId, staticView, initialResult])

  const activePoint = useMemo(() => {
    if (!result?.points.length) return null
    if (activeId) {
      const hit = result.points.find((p) => p.id === activeId)
      if (hit) return hit
    }
    return result.points.find((p) => p.isBaseline && p.status === "ok") ?? result.points.find((p) => p.status === "ok") ?? null
  }, [result, activeId])

  const toggleWinsor = (w: number) => {
    setWinsors((prev) => {
      if (prev.includes(w)) return prev.length > 1 ? prev.filter((x) => x !== w) : prev
      return [...prev, w].sort((a, b) => a - b)
    })
  }

  const handleRun = async () => {
    if (staticView || readOnly || running || !wsId) return
    const inp = inputName.trim()
    const y = yVar.trim()
    const trt = treatment.trim()
    if (!inp || !y || !trt) return
    const feSets: string[][] = []
    if (includeNoFe) feSets.push([])
    if (includeDefaultFe && defaults?.fixedEffects?.length) feSets.push(defaults.fixedEffects)
    if (!feSets.length) feSets.push(defaults?.fixedEffects?.length ? defaults.fixedEffects : [])

    const clusterVars: Array<string | null> = []
    if (includeNoCluster) clusterVars.push(null)
    if (includeDefaultCluster && defaults?.clusterVar) clusterVars.push(defaults.clusterVar)
    if (!clusterVars.length) clusterVars.push(defaults?.clusterVar ?? null)

    const submittedControls = cleanControlList(controls, y, trt)
    const body: SpecCurveRequest = {
      inputName: inp,
      y,
      treatment: trt,
      ...(submittedControls.length ? { controls: submittedControls } : {}),
      feSets,
      clusterVars,
      winsorLevels: winsors,
    }
    const reqWs = wsId
    const reqThread = storeThreadId
    const reqSeq = ++runSeqRef.current
    runAbortRef.current?.abort()
    const controller = new AbortController()
    runAbortRef.current = controller
    const isStillCurrent = () =>
      mountedRef.current
      && activeScopeRef.current.ws === reqWs
      && activeScopeRef.current.thread === reqThread
      && runSeqRef.current === reqSeq
      && !controller.signal.aborted
    setRunning(true)
    setError("")
    try {
      const res = await api.runSpecCurve(wsId, body, controller.signal)
      if (!isStillCurrent()) return
      setResult(res)
      setActiveId(null)
      setConfigOpen(false)
    } catch (e: unknown) {
      if (!isStillCurrent()) return
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (runAbortRef.current === controller) runAbortRef.current = null
      if (isStillCurrent()) setRunning(false)
    }
  }

  const canRun = !staticView && !readOnly && Boolean(wsId) && Boolean(inputName.trim()) && Boolean(yVar.trim()) && Boolean(treatment.trim())

  return (
    <section aria-label="规格曲线" className="rounded-xl border border-line bg-card p-3 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-ink">规格曲线</h4>
        <button
          type="button"
          aria-expanded={configOpen}
          onClick={() => setConfigOpen((v) => !v)}
          className="inline-flex items-center gap-1 rounded-md border border-line bg-sunk px-2 py-0.5 text-[11px] font-medium text-soft hover:bg-hover hover:text-ink"
        >
          <SlidersHorizontal size={11} aria-hidden />
          <span>{result ? "配置" : "运行规格曲线"}</span>
          {configOpen ? <ChevronDown size={11} aria-hidden /> : <ChevronRight size={11} aria-hidden />}
        </button>
      </div>

      {result ? (
        <>
          <div className="mt-2.5 grid grid-cols-3 gap-2">
            <div className="rounded-lg border border-line bg-sunk/60 px-2.5 py-1.5">
              <div className="text-[11px] text-mute">规格数</div>
              <div className="num mt-0.5 font-mono text-xs font-semibold text-ink">
                {result.summary.convergedSpecs === result.summary.totalSpecs
                  ? result.summary.totalSpecs
                  : `${result.summary.convergedSpecs}/${result.summary.totalSpecs}`}
              </div>
            </div>
            <div className="rounded-lg border border-line bg-sunk/60 px-2.5 py-1.5">
              <div className="text-[11px] text-mute">中位数</div>
              <div className="num mt-0.5 font-mono text-xs font-semibold text-ink">{fmtNum(result.summary.medianEstimate)}</div>
            </div>
            <div className="rounded-lg border border-line bg-sunk/60 px-2.5 py-1.5">
              <div className="text-[11px] text-mute">同号占比</div>
              <div className="num mt-0.5 font-mono text-xs font-semibold text-ink">{fmtShare(result.summary.shareSameSign)}</div>
            </div>
          </div>

          {activePoint ? (
            <div
              data-testid="spec-curve-readout"
              className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line bg-sunk/50 px-2.5 py-1.5 text-[11px]"
            >
              <span className="font-medium text-ink">
                {activePoint.label}
                {activePoint.isBaseline ? (
                  <span className="ml-1.5 rounded bg-accent-soft px-1.5 py-px text-[10px] font-medium text-accent">基准</span>
                ) : null}
              </span>
              <span className="num font-mono text-soft">估计值 {fmtNum(activePoint.estimate)}</span>
              <span className="num font-mono text-soft">标准误 {fmtNum(activePoint.stdError)}</span>
              <span className="num font-mono text-soft">
                95% CI [{fmtNum(activePoint.ciLow)}, {fmtNum(activePoint.ciHigh)}]
              </span>
              <span className="num font-mono text-soft">N {activePoint.nobs ?? "—"}</span>
            </div>
          ) : null}

          <div className="mt-2">
            <SpecCurveChart points={result.points} activeId={activePoint?.id ?? null} onSelect={setActiveId} />
          </div>
        </>
      ) : loading ? (
        <p className="mt-2 text-xs text-mute">正在读取规格曲线…</p>
      ) : null}

      {configOpen ? (
        <div className="mt-2.5 space-y-2.5 rounded-lg border border-line bg-sunk/40 p-2.5">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <label className="block space-y-1">
              <span className="text-[11px] text-soft">数据文件</span>
              {inputList.length > 0 ? (
                <select
                  aria-label="规格曲线数据文件"
                  value={inputName}
                  onChange={(e) => setInputName(e.target.value)}
                  className="h-8 w-full rounded-lg border border-line bg-card px-2 text-xs text-ink outline-none"
                >
                  {inputList.map((f) => <option key={f} value={f}>{f}</option>)}
                </select>
              ) : (
                <input
                  aria-label="规格曲线数据文件"
                  value={inputName}
                  onChange={(e) => setInputName(e.target.value)}
                  placeholder="did.xlsx"
                  className="h-8 w-full rounded-lg border border-line bg-card px-2 font-mono text-xs text-ink outline-none"
                />
              )}
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] text-soft">因变量</span>
              <input
                aria-label="规格曲线因变量"
                value={yVar}
                onChange={(e) => setYVar(e.target.value)}
                placeholder="y"
                className="h-8 w-full rounded-lg border border-line bg-card px-2 font-mono text-xs text-ink outline-none"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] text-soft">处理变量</span>
              <input
                aria-label="规格曲线处理变量"
                value={treatment}
                onChange={(e) => setTreatment(e.target.value)}
                placeholder="treat"
                className="h-8 w-full rounded-lg border border-line bg-card px-2 font-mono text-xs text-ink outline-none"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px]">
            <span className="text-soft">缩尾</span>
            {WINSOR_OPTIONS.map((w) => {
              const checked = winsors.includes(w)
              return (
                <button
                  key={w}
                  type="button"
                  aria-pressed={checked}
                  onClick={() => toggleWinsor(w)}
                  className={`rounded-md border px-2 py-0.5 transition-colors ${checked ? "border-accent/40 bg-accent-soft font-medium text-accent" : "border-line bg-card text-soft hover:bg-hover"}`}
                >
                  {fmtWinsor(w)}
                </button>
              )
            })}
            {defaults?.fixedEffects?.length ? (
              <>
                <span className="text-soft">固定效应</span>
                <button type="button" aria-pressed={includeNoFe} onClick={() => setIncludeNoFe((v) => !v)} className={`rounded-md border px-2 py-0.5 ${includeNoFe ? "border-accent/40 bg-accent-soft font-medium text-accent" : "border-line bg-card text-soft"}`}>无</button>
                <button type="button" aria-pressed={includeDefaultFe} onClick={() => setIncludeDefaultFe((v) => !v)} className={`rounded-md border px-2 py-0.5 ${includeDefaultFe ? "border-accent/40 bg-accent-soft font-medium text-accent" : "border-line bg-card text-soft"}`}>{defaults.fixedEffects.join("+")}</button>
              </>
            ) : null}
            {defaults?.clusterVar ? (
              <>
                <span className="text-soft">聚类</span>
                <button type="button" aria-pressed={includeNoCluster} onClick={() => setIncludeNoCluster((v) => !v)} className={`rounded-md border px-2 py-0.5 ${includeNoCluster ? "border-accent/40 bg-accent-soft font-medium text-accent" : "border-line bg-card text-soft"}`}>不聚类</button>
                <button type="button" aria-pressed={includeDefaultCluster} onClick={() => setIncludeDefaultCluster((v) => !v)} className={`rounded-md border px-2 py-0.5 ${includeDefaultCluster ? "border-accent/40 bg-accent-soft font-medium text-accent" : "border-line bg-card text-soft"}`}>{defaults.clusterVar}</button>
              </>
            ) : null}
          </div>

          {(() => {
            const visibleControls = cleanControlList(controls, yVar, treatment)
            if (!visibleControls.length) return null
            return (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="text-soft">控制变量</span>
                {visibleControls.map((ctrl) => (
                  <span key={ctrl} className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-1.5 py-0.5 font-mono text-ink">
                    <span>{ctrl}</span>
                    <button
                      type="button"
                      aria-label={`移除控制变量 ${ctrl}`}
                      onClick={() => setControls((prev) => prev.filter((item) => item !== ctrl))}
                      className="rounded text-mute hover:text-ink"
                    >
                      <X size={10} aria-hidden />
                    </button>
                  </span>
                ))}
              </div>
            )
          })()}

          {error ? <p role="alert" className="text-xs text-danger">{error}</p> : null}

          <div className="flex justify-end">
            <button
              type="button"
              disabled={!canRun || running}
              onClick={() => void handleRun()}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-medium text-accent-ink hover:opacity-90 disabled:opacity-45"
            >
              <Play size={12} aria-hidden />
              <span>{running ? "计算中…" : "运行规格曲线"}</span>
            </button>
          </div>
        </div>
      ) : null}
    </section>
  )
}
