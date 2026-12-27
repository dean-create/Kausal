import { ChevronDown, ChevronRight, Plus, X } from "lucide-react"
import { useEffect, useId, useMemo, useRef, useState } from "react"
import { isImeComposing } from "../focus"

export type DagEdgeKind = "directed" | "bidirected"

export type DagNodeRole =
  | "treatment"
  | "outcome"
  | "confounder"
  | "mediator"
  | "collider"
  | "descendant_of_collider"
  | "instrument"
  | "ancestor_of_outcome"
  | "other"

export type DagNode = { id: string; label?: string; x?: number; y?: number }
export type DagEdge = { from: string; to: string; kind: DagEdgeKind }
export type DagWarning = { code?: string; severity: "danger" | "warn" | "info"; nodeId?: string; message: string }
export type DagAnalysisResult = {
  valid: boolean; code?: string; cycleNodes?: string[]; error?: string
  roles: Record<string, DagNodeRole>; warnings: DagWarning[]
  currentControlsValid: boolean; openBiasPaths: string[][]; minimalAdjustmentSets: string[][]; truncated?: boolean
}
export type CausalDagPayload = { treatment: string; outcome: string; nodes: DagNode[]; edges: DagEdge[]; controls: string[] }
export type CausalDagDrawerProps = {
  treatment: string; outcome: string; initialVariables: string[]; availableColumns?: string[]
  initialControls?: string[]; initialEdges?: DagEdge[]; initialAnalysis?: DagAnalysisResult | null
  onAnalyze: (payload: CausalDagPayload) => Promise<DagAnalysisResult>; onApplyToSpec?: (adjSet: string[]) => void; defaultOpen?: boolean
}

const NODE_W = 92
const NODE_H = 30

const ROLE_LABEL: Record<DagNodeRole, string> = {
  treatment: "处理",
  outcome: "结果",
  confounder: "混淆",
  mediator: "中介",
  collider: "碰撞",
  descendant_of_collider: "碰撞后代",
  instrument: "工具",
  ancestor_of_outcome: "结果前因",
  other: "",
}

function edgeKey(e: DagEdge): string {
  if (e.kind === "bidirected") {
    return e.from < e.to ? `bi:${e.from}:${e.to}` : `bi:${e.to}:${e.from}`
  }
  return `di:${e.from}:${e.to}`
}

function buildNodes(treatment: string, outcome: string, vars: string[], controls: string[]): DagNode[] {
  const seen = new Set<string>()
  const out: DagNode[] = []
  for (const raw of [treatment, outcome, ...vars, ...controls]) {
    const id = raw.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, label: id })
  }
  return out
}

function computeLayout(nodes: DagNode[], treatment: string, outcome: string, roles: Record<string, DagNodeRole>) {
  const left: DagNode[] = []
  const mediators: DagNode[] = []
  const colliders: DagNode[] = []
  const outcomeAnc: DagNode[] = []
  for (const n of nodes) {
    if (n.id === treatment || n.id === outcome) continue
    const role = roles[n.id] ?? "other"
    if (role === "collider" || role === "descendant_of_collider") colliders.push(n)
    else if (role === "mediator") mediators.push(n)
    else if (role === "ancestor_of_outcome") outcomeAnc.push(n)
    else left.push(n)
  }

  const maxStack = Math.max(1, left.length, mediators.length, outcomeAnc.length)
  const topOffset = colliders.length > 0 ? 74 : 24
  const rowGap = maxStack >= 4 ? 44 : 52
  const bodyH = Math.max(108, maxStack * rowGap)
  const height = topOffset + bodyH + 30
  const width = 580
  const midY = topOffset + bodyH / 2
  const pos = new Map<string, { x: number; y: number }>()

  const placeColumn = (list: DagNode[], x: number) => {
    const startY = midY - ((list.length - 1) * rowGap) / 2
    list.forEach((n, i) => pos.set(n.id, { x, y: startY + i * rowGap }))
  }

  placeColumn(left, 74)
  if (treatment) pos.set(treatment, { x: 204, y: midY })
  placeColumn(mediators, outcomeAnc.length > 0 ? 316 : 352)
  placeColumn(outcomeAnc, 412)
  if (outcome) pos.set(outcome, { x: 506, y: midY })

  if (colliders.length > 0) {
    const spread = Math.min(118, 320 / colliders.length)
    const startX = 340 - ((colliders.length - 1) * spread) / 2
    colliders.forEach((n, i) => pos.set(n.id, { x: startX + i * spread, y: 38 }))
  }

  return { width, height, pos, hasMediator: mediators.length > 0 }
}

function edgePath(a: { x: number; y: number }, b: { x: number; y: number }, kind: DagEdgeKind, curveOffset: number, viaX?: number): string {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const dist = Math.hypot(dx, dy) || 1
  const rx = NODE_W / 2 + 3
  const ry = NODE_H / 2 + 3
  const offset = kind === "bidirected" ? (curveOffset === 0 ? -36 : curveOffset) : curveOffset
  if (kind === "directed" && offset !== 0 && Math.abs(dx) >= Math.abs(dy)) {
    const dirX = dx >= 0 ? 1 : -1
    const signY = offset > 0 ? 1 : -1
    const sx = a.x + dirX * rx * 0.68
    const sy = a.y + signY * (ry + 1)
    const ex = b.x - dirX * rx * 0.68
    const ey = b.y + signY * (ry + 1)
    const mx = viaX ?? (sx + ex) / 2
    const my = (sy + ey) / 2 + offset
    return `M${sx.toFixed(1)},${sy.toFixed(1)} Q${mx.toFixed(1)},${my.toFixed(1)} ${ex.toFixed(1)},${ey.toFixed(1)}`
  }
  const denom = Math.hypot(dx / rx, dy / ry)
  if (denom < 1e-6) return ""
  const shrink = 1 / denom
  const sx = a.x + dx * shrink
  const sy = a.y + dy * shrink
  const ex = b.x - dx * shrink
  const ey = b.y - dy * shrink
  if (offset === 0) return `M${sx.toFixed(1)},${sy.toFixed(1)} L${ex.toFixed(1)},${ey.toFixed(1)}`
  const mx = (sx + ex) / 2 - (dy / dist) * offset
  const my = (sy + ey) / 2 + (dx / dist) * offset
  return `M${sx.toFixed(1)},${sy.toFixed(1)} Q${mx.toFixed(1)},${my.toFixed(1)} ${ex.toFixed(1)},${ey.toFixed(1)}`
}

export function CausalDagDrawer({
  treatment,
  outcome,
  initialVariables,
  availableColumns = [],
  initialControls = [],
  initialEdges = [],
  initialAnalysis = null,
  onAnalyze,
  onApplyToSpec,
  defaultOpen = false,
}: CausalDagDrawerProps) {
  const rawUid = useId()
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "")
  const arrowId = `ks-dag-arrow-${uid}`
  const biStartId = `ks-dag-bistart-${uid}`
  const biEndId = `ks-dag-biend-${uid}`
  const colListId = `ks-dag-cols-${uid}`

  const [extraVars, setExtraVars] = useState<string[]>([])
  const [newNodeText, setNewNodeText] = useState("")
  const [appliedSpecNote, setAppliedSpecNote] = useState(false)
  const nodes = useMemo(
    () => buildNodes(treatment, outcome, [...initialVariables, ...extraVars], initialControls),
    [treatment, outcome, initialVariables, extraVars, initialControls],
  )
  const existingNodeIds = useMemo(() => new Set(nodes.map((n) => n.id)), [nodes])
  const pickableColumns = useMemo(
    () => [...new Set(availableColumns.map((c) => c.trim()).filter((c) => Boolean(c) && !existingNodeIds.has(c) && !c.startsWith("__U_")))],
    [availableColumns, existingNodeIds],
  )
  const [open, setOpen] = useState(defaultOpen)
  const [edges, setEdges] = useState<DagEdge[]>(initialEdges)
  const [controls, setControls] = useState<string[]>(() =>
    [...new Set(initialControls.filter((c) => c !== treatment && c !== outcome))],
  )
  const [analysis, setAnalysis] = useState<DagAnalysisResult | null>(initialAnalysis)
  const [selectedAdjIdx, setSelectedAdjIdx] = useState(0)
  const [fromId, setFromId] = useState(nodes[0]?.id ?? "")
  const [toId, setToId] = useState(nodes[1]?.id ?? nodes[0]?.id ?? "")
  const [kind, setKind] = useState<DagEdgeKind>("directed")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const reqSeq = useRef(0)
  const sectionRef = useRef<HTMLElement>(null)
  const prevOpenRef = useRef(open)

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current
    prevOpenRef.current = open
    if (!justOpened || !sectionRef.current || typeof window === "undefined") return
    let p = sectionRef.current.parentElement
    while (p && p !== document.body) {
      const ov = window.getComputedStyle(p).overflowY
      if ((ov === "auto" || ov === "scroll") && p.scrollHeight > p.clientHeight) {
        const sRect = sectionRef.current.getBoundingClientRect()
        const pRect = p.getBoundingClientRect()
        const delta = sRect.bottom - pRect.bottom + 12
        if (delta > 0) p.scrollTop += Math.min(delta, Math.max(0, sRect.top - pRect.top))
        break
      }
      p = p.parentElement
    }
  }, [open])

  useEffect(() => {
    setAnalysis(initialAnalysis)
  }, [initialAnalysis])

  useEffect(() => {
    const ids = new Set(nodes.map((n) => n.id))
    if (nodes.length > 0 && !ids.has(fromId)) setFromId(nodes[0]!.id)
    if (nodes.length > 1 && (!ids.has(toId) || toId === fromId)) {
      setToId(nodes.find((n) => n.id !== (ids.has(fromId) ? fromId : nodes[0]!.id))?.id ?? nodes[0]!.id)
    }
  }, [nodes, fromId, toId])

  const controlSet = useMemo(() => new Set(controls), [controls])
  const roles = analysis?.roles ?? {}
  const layout = useMemo(() => computeLayout(nodes, treatment, outcome, roles), [nodes, treatment, outcome, roles])

  const dangerNodes = useMemo(() => {
    const set = new Set<string>()
    for (const id of analysis?.cycleNodes ?? []) set.add(id)
    for (const w of analysis?.warnings ?? []) {
      if (w.severity === "danger" && w.nodeId) set.add(w.nodeId)
    }
    for (const id of controls) {
      const r = roles[id]
      if (r === "collider" || r === "descendant_of_collider" || r === "mediator") set.add(id)
    }
    return set
  }, [analysis, controls, roles])

  const hasColliderBias = controls.some((id) => roles[id] === "collider" || roles[id] === "descendant_of_collider")
  const hasOvercontrol = controls.some((id) => roles[id] === "mediator")

  const runAnalyze = async (nextEdges: DagEdge[], nextControls: string[], nextNodes = nodes, nextSelectedAdjIdx = 0) => {
    const seq = ++reqSeq.current
    setBusy(true)
    setError("")
    try {
      const result = await onAnalyze({ treatment, outcome, nodes: nextNodes, edges: nextEdges, controls: nextControls })
      if (reqSeq.current === seq) {
        setAnalysis(result)
        setSelectedAdjIdx(result.minimalAdjustmentSets.length ? Math.min(Math.max(0, nextSelectedAdjIdx), result.minimalAdjustmentSets.length - 1) : 0)
      }
    } catch (e: unknown) {
      if (reqSeq.current === seq) setError(e instanceof Error ? e.message : "因果图分析失败")
    } finally {
      if (reqSeq.current === seq) setBusy(false)
    }
  }

  const addCustomNode = (rawName: string) => {
    const id = rawName.trim()
    if (!id || id.startsWith("__U_") || existingNodeIds.has(id) || nodes.length >= 32) return
    const nextExtra = [...extraVars, id]
    setExtraVars(nextExtra)
    setNewNodeText("")
    setFromId(id)
    if (edges.length > 0) {
      void runAnalyze(edges, controls, buildNodes(treatment, outcome, [...initialVariables, ...nextExtra], initialControls))
    }
  }

  const nextLatentName = () => {
    if (!existingNodeIds.has("U")) return "U"
    for (let k = 1; k <= 20; k++) {
      const name = `U${k}`
      if (!existingNodeIds.has(name)) return name
    }
    return ""
  }

  const toggleControl = (id: string) => {
    if (id === treatment || id === outcome) return
    const next = controlSet.has(id) ? controls.filter((c) => c !== id) : [...controls, id]
    setControls(next)
    void runAnalyze(edges, next)
  }

  const candidateEdge: DagEdge = { from: fromId, to: toId, kind }
  const canAddEdge = Boolean(fromId && toId && fromId !== toId) && !edges.some((e) => edgeKey(e) === edgeKey(candidateEdge))

  const handleAddEdge = () => {
    if (!canAddEdge) return
    const next = [...edges, candidateEdge]
    setEdges(next)
    void runAnalyze(next, controls)
  }

  const handleRemoveEdge = (target: DagEdge) => {
    const key = edgeKey(target)
    const next = edges.filter((e) => edgeKey(e) !== key)
    setEdges(next)
    void runAnalyze(next, controls)
  }

  const handleApplyAdjustmentSet = (adj: string[], idx = 0) => {
    const next = [...new Set(adj.filter((id) => id !== treatment && id !== outcome))]
    setSelectedAdjIdx(idx)
    setAppliedSpecNote(false)
    setControls(next)
    void runAnalyze(edges, next, nodes, idx)
  }

  const handleAdoptToSpec = () => {
    if (!onApplyToSpec || !analysis?.valid) return
    const picked = analysis.minimalAdjustmentSets[selectedAdjIdx] ?? analysis.minimalAdjustmentSets[0] ?? controls
    const next = [...new Set(picked.filter((id) => id !== treatment && id !== outcome))]
    setControls(next)
    onApplyToSpec(next)
    setAppliedSpecNote(true)
    void runAnalyze(edges, next, nodes, selectedAdjIdx)
  }

  return (
    <section ref={sectionRef} aria-label="因果图检查" className="min-w-0 max-w-full rounded-xl border border-line bg-card p-3 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink hover:text-accent"
        >
          {open ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
          <span>因果图检查</span>
        </button>

        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {busy ? <span className="text-mute">检查中…</span> : null}
          {hasColliderBias ? <span className="rounded bg-danger-soft px-1.5 py-0.5 font-medium text-danger">碰撞偏误</span> : null}
          {hasOvercontrol ? <span className="rounded bg-danger-soft px-1.5 py-0.5 font-medium text-danger">过度控制</span> : null}
          {analysis && !analysis.valid ? (
            <span className="rounded bg-danger-soft px-1.5 py-0.5 font-medium text-danger">结构异常</span>
          ) : analysis && analysis.currentControlsValid && !hasColliderBias && !hasOvercontrol ? (
            <span className="rounded bg-ok-soft px-1.5 py-0.5 font-medium text-ok">后门已闭合</span>
          ) : analysis && !hasColliderBias && !hasOvercontrol ? (
            <span className="rounded bg-warn-soft px-1.5 py-0.5 font-medium text-warn">存在开放后门</span>
          ) : null}
        </div>
      </div>

      {open ? (
        <div className="mt-2.5 space-y-2.5">
          <div className="thin-scroll overflow-x-auto rounded-lg border border-line bg-sunk/40 p-1.5">
            <svg role="group" aria-label="因果图画布" viewBox={`0 0 ${layout.width} ${layout.height}`} className="block h-auto w-full min-w-[320px] max-w-full select-none">
              <defs>
                <marker id={arrowId} viewBox="0 0 10 10" refX={8.5} refY={5} markerWidth={6} markerHeight={6} orient="auto">
                  <path d="M0,1.5 L9,5 L0,8.5 Z" fill="var(--color-soft)" />
                </marker>
                <marker id={biStartId} viewBox="0 0 10 10" refX={1.5} refY={5} markerWidth={6} markerHeight={6} orient="auto">
                  <path d="M10,1.5 L1,5 L10,8.5 Z" fill="var(--color-mute)" />
                </marker>
                <marker id={biEndId} viewBox="0 0 10 10" refX={8.5} refY={5} markerWidth={6} markerHeight={6} orient="auto">
                  <path d="M0,1.5 L9,5 L0,8.5 Z" fill="var(--color-mute)" />
                </marker>
              </defs>

              {edges.map((e) => {
                const a = layout.pos.get(e.from)
                const b = layout.pos.get(e.to)
                if (!a || !b) return null
                const crossed = e.kind === "directed"
                  ? nodes.flatMap((n) => {
                      if (n.id === e.from || n.id === e.to) return []
                      const m = layout.pos.get(n.id)
                      if (!m) return []
                      const minX = Math.min(a.x, b.x) + 12, maxX = Math.max(a.x, b.x) - 12
                      return m.x > minX && m.x < maxX && Math.abs(m.y - (a.y + (b.y - a.y) * ((m.x - a.x) / (b.x - a.x)))) < 22 ? [m] : []
                    })
                  : []
                const viaX = crossed.length > 0 ? crossed.reduce((sum, pt) => sum + pt.x, 0) / crossed.length : undefined
                const bypassMediator = (layout.hasMediator && e.kind === "directed" && e.from === treatment && e.to === outcome) || crossed.length > 0
                const d = edgePath(a, b, e.kind, bypassMediator ? 64 : 0, viaX)
                return (
                  <path
                    key={edgeKey(e)}
                    d={d}
                    fill="none"
                    stroke={e.kind === "bidirected" ? "var(--color-mute)" : "var(--color-soft)"}
                    strokeWidth={1.5}
                    strokeDasharray={e.kind === "bidirected" ? "4 3" : undefined}
                    markerStart={e.kind === "bidirected" ? `url(#${biStartId})` : undefined}
                    markerEnd={`url(#${e.kind === "bidirected" ? biEndId : arrowId})`}
                  />
                )
              })}

              {nodes.map((n) => {
                const pt = layout.pos.get(n.id)
                if (!pt) return null
                const isTreatment = n.id === treatment
                const isOutcome = n.id === outcome
                const controlled = controlSet.has(n.id)
                const isDanger = dangerNodes.has(n.id)
                const role: DagNodeRole = isTreatment ? "treatment" : isOutcome ? "outcome" : (roles[n.id] ?? "other")
                const label = n.label || n.id
                const short = label.length > 10 ? `${label.slice(0, 9)}…` : label
                const fill = isDanger
                  ? "var(--color-danger-soft)"
                  : isTreatment
                    ? "var(--color-accent-soft)"
                    : isOutcome
                      ? "var(--color-ok-soft)"
                      : controlled
                        ? "var(--color-hover)"
                        : "var(--color-card)"
                const stroke = isDanger
                  ? "var(--color-danger)"
                  : isTreatment
                    ? "var(--color-accent)"
                    : isOutcome
                      ? "var(--color-ok)"
                      : controlled
                        ? "var(--color-ink)"
                        : "var(--color-line-strong)"
                const textColor = isDanger
                  ? "var(--color-danger)"
                  : isTreatment
                    ? "var(--color-accent)"
                    : isOutcome
                      ? "var(--color-ok)"
                      : "var(--color-ink)"
                const interactive = !isTreatment && !isOutcome
                const caption = [ROLE_LABEL[role], controlled ? "已控" : ""].filter(Boolean).join(" · ")
                return (
                  <g
                    key={n.id}
                    data-node-id={n.id}
                    data-danger={isDanger ? "true" : undefined}
                    role={interactive ? "button" : undefined}
                    tabIndex={interactive ? 0 : undefined}
                    aria-pressed={interactive ? controlled : undefined}
                    aria-label={interactive ? `${label}，${controlled ? "已纳入控制" : "未纳入控制"}` : `${label}（${ROLE_LABEL[role]}）`}
                    onClick={interactive ? () => toggleControl(n.id) : undefined}
                    onKeyDown={interactive ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleControl(n.id) } } : undefined}
                    className={interactive ? "cursor-pointer outline-none" : undefined}
                  >
                    <rect
                      x={pt.x - NODE_W / 2}
                      y={pt.y - NODE_H / 2}
                      width={NODE_W}
                      height={NODE_H}
                      rx={15}
                      fill={fill}
                      stroke={stroke}
                      strokeWidth={isDanger || isTreatment || isOutcome || controlled ? 1.8 : 1.1}
                    />
                    <text x={pt.x} y={pt.y + 4} textAnchor="middle" fill={textColor} className="font-mono text-[11px] font-medium">
                      <title>{label}</title>
                      {short}
                    </text>
                    {caption ? (
                      <text x={pt.x} y={pt.y + NODE_H / 2 + 12} textAnchor="middle" fill={isDanger ? "var(--color-danger)" : "var(--color-mute)"} className="text-[9.5px]">
                        {caption}
                      </text>
                    ) : null}
                  </g>
                )
              })}
            </svg>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <input type="text" aria-label="新增因果图节点" value={newNodeText} list={pickableColumns.length > 0 ? colListId : undefined} onChange={(e) => setNewNodeText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !isImeComposing(e)) { e.preventDefault(); addCustomNode(newNodeText) } }} placeholder="新增变量或未观测 U" maxLength={64} className="h-7 min-w-0 flex-1 basis-32 rounded-md border border-line bg-card px-2 font-mono text-[11px] text-ink placeholder:font-sans placeholder:text-mute" />
            {pickableColumns.length > 0 ? <datalist id={colListId}>{pickableColumns.map((col) => <option key={col} value={col} />)}</datalist> : null}
            <button type="button" disabled={!newNodeText.trim() || existingNodeIds.has(newNodeText.trim()) || nodes.length >= 32} onClick={() => addCustomNode(newNodeText)} className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-sunk px-2 text-[11px] font-medium text-ink hover:bg-hover disabled:opacity-45"><Plus size={11} aria-hidden /><span>添加节点</span></button>
            {nextLatentName() && nodes.length < 32 ? <button type="button" onClick={() => addCustomNode(nextLatentName())} className="inline-flex h-7 items-center rounded-md border border-line bg-card px-2 font-mono text-[11px] text-soft hover:bg-hover hover:text-ink">+ {nextLatentName()}</button> : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <select aria-label="连边起点" value={fromId} onChange={(e) => setFromId(e.target.value)} className="h-7 max-w-full min-w-0 rounded-md border border-line bg-card px-2 font-mono text-[11px] text-ink">
              {nodes.map((n) => <option key={n.id} value={n.id}>{n.label || n.id}</option>)}
            </select>
            <select aria-label="连边类型" value={kind} onChange={(e) => setKind(e.target.value as DagEdgeKind)} className="h-7 max-w-full rounded-md border border-line bg-card px-2 text-[11px] text-ink">
              <option value="directed">因果 →</option>
              <option value="bidirected">未观测 ↔</option>
            </select>
            <select aria-label="连边终点" value={toId} onChange={(e) => setToId(e.target.value)} className="h-7 max-w-full min-w-0 rounded-md border border-line bg-card px-2 font-mono text-[11px] text-ink">
              {nodes.map((n) => <option key={n.id} value={n.id}>{n.label || n.id}</option>)}
            </select>
            <button type="button" disabled={!canAddEdge} onClick={handleAddEdge} className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-sunk px-2 text-[11px] font-medium text-ink hover:bg-hover disabled:opacity-45">
              <Plus size={11} aria-hidden />
              <span>添加连边</span>
            </button>
          </div>

          {edges.length === 0 && !analysis ? (
            <p className="text-[11px] text-mute">先添加变量因果连边，即可检查混淆与碰撞偏误。</p>
          ) : null}

          {edges.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {edges.map((e) => {
                const arrow = e.kind === "bidirected" ? "↔" : "→"
                const label = `${e.from} ${arrow} ${e.to}`
                return (
                  <span key={edgeKey(e)} className="inline-flex items-center gap-1 rounded-md border border-line bg-sunk/60 px-2 py-0.5 font-mono text-[11px] text-soft">
                    <span>{label}</span>
                    <button type="button" aria-label={`删除连边 ${label}`} onClick={() => handleRemoveEdge(e)} className="rounded p-0.5 text-mute hover:bg-hover hover:text-ink">
                      <X size={10} aria-hidden />
                    </button>
                  </span>
                )
              })}
            </div>
          ) : null}

          {error ? <p role="alert" className="text-xs text-danger">{error}</p> : null}

          {analysis && !analysis.valid ? (
            <p role="alert" className="rounded-lg border border-danger/30 bg-danger-soft px-2.5 py-1.5 text-xs text-danger">
              {analysis.error || "因果图存在环路或无效边，请调整连边。"}
              {analysis.cycleNodes?.length ? `（环路：${analysis.cycleNodes.join(" → ")}）` : ""}
            </p>
          ) : null}

          {analysis && analysis.warnings.length > 0 ? (
            <ul className="space-y-1">
              {analysis.warnings.map((w, i) => {
                const cls = w.severity === "danger"
                  ? "bg-danger-soft text-danger"
                  : w.severity === "warn"
                    ? "bg-warn-soft text-warn"
                    : "bg-sunk text-soft"
                return (
                  <li key={`${w.code ?? "w"}-${w.nodeId ?? i}`} className={`rounded-md px-2.5 py-1 text-[11.5px] ${cls}`}>
                    {w.message}
                  </li>
                )
              })}
            </ul>
          ) : null}

          {analysis && analysis.openBiasPaths.length > 0 ? (
            <div className="space-y-1 text-[11px]">
              <div className="font-medium text-soft">开放偏误路径</div>
              <div className="flex flex-wrap gap-1.5 font-mono text-mute">
                {analysis.openBiasPaths.map((p, i) => (
                  <span key={i} className="rounded border border-line bg-sunk px-1.5 py-0.5 break-all">{p.join(" — ")}</span>
                ))}
              </div>
            </div>
          ) : null}

          {analysis && analysis.valid && analysis.minimalAdjustmentSets.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="font-medium text-soft">建议调整集</span>
              {analysis.minimalAdjustmentSets.map((set, i) => (
                <button
                  key={set.join(",") || `empty-${i}`}
                  type="button"
                  aria-pressed={i === selectedAdjIdx}
                  onClick={() => handleApplyAdjustmentSet(set, i)}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono ${i === selectedAdjIdx ? "border-accent bg-accent-soft text-accent" : "border-line bg-sunk text-ink hover:border-accent hover:bg-accent-soft hover:text-accent"}`}
                >
                  <span>{set.length ? `{${set.join(", ")}}` : "空集"}</span>
                </button>
              ))}
              {onApplyToSpec ? (
                <button
                  type="button"
                  onClick={handleAdoptToSpec}
                  className="inline-flex items-center rounded-md bg-accent px-2 py-0.5 font-medium text-accent-ink hover:opacity-90"
                >
                  采用建议调整集
                </button>
              ) : null}
              {appliedSpecNote ? <span role="status" className="text-ok">已写入修改意见</span> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
