// 离线因果图（DAG）后门识别分析：支持 Kahn 环检测、bidirected 隐变量展开、Bayes-Ball d-分离与最小充分调整集搜索。

export type CausalDagNode = { id: string; label?: string; x?: number; y?: number }
export type CausalDagEdgeKind = "directed" | "bidirected"
export type CausalDagEdge = { from: string; to: string; kind: CausalDagEdgeKind }
export type CausalDagInput = { treatment: string; outcome: string; nodes: CausalDagNode[]; edges: CausalDagEdge[]; controls: string[] }
export type CausalNodeRole = "treatment" | "outcome" | "confounder" | "mediator" | "collider" | "descendant_of_collider" | "instrument" | "ancestor_of_outcome" | "other"
export type CausalDagWarningCode = "MEDIATOR_OVERCONTROL" | "COLLIDER_BIAS" | "COLLIDER_DESCENDANT_BIAS" | "UNBLOCKED_CONFOUNDER" | "INSTRUMENT_CONTROLLED"
export type CausalDagWarning = { nodeId: string; role: CausalNodeRole; severity: "danger" | "warn" | "info"; code: CausalDagWarningCode; message: string }
export type CausalDagError = { ok: false; valid: false; code: "INVALID_DAG_INPUT" | "DAG_HAS_CYCLE"; message: string; cycleNodes?: string[] }
export type CausalDagSuccess = {
  ok: true; valid: true; treatment: string; outcome: string
  nodes: CausalDagNode[]; edges: CausalDagEdge[]; controls: string[]
  roles: Record<string, CausalNodeRole>; warnings: CausalDagWarning[]
  currentControlsValid: boolean; openBiasPaths: string[][]; minimalAdjustmentSets: string[][]; truncated: boolean
}
export type CausalDagResult = CausalDagSuccess | CausalDagError

type DirGraph = { nodes: string[]; parents: Map<string, string[]>; children: Map<string, string[]> }
type Direction = "up" | "down"

const MIN_NODES = 2
const MAX_NODES = 32
const MAX_EDGES = 128
const MAX_OPEN_PATHS = 8
const MAX_PATH_STEPS = 4000
const MAX_ADJUSTMENT_SETS = 5
const MAX_SUBSET_EVALS = 2048
const LATENT_PREFIX = "__U_"
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const ROLE_SEARCH_ORDER: Record<CausalNodeRole, number> = {
  confounder: 0, ancestor_of_outcome: 1, other: 2, instrument: 3, collider: 4, descendant_of_collider: 5, mediator: 6, treatment: 7, outcome: 8,
}

const invalid = (message: string): CausalDagError => ({ ok: false, valid: false, code: "INVALID_DAG_INPUT", message })
const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)

function cleanId(raw: unknown, rejectLatentPrefix = false): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 128 || CONTROL_CHAR_RE.test(trimmed)) return null
  return rejectLatentPrefix && trimmed.startsWith(LATENT_PREFIX) ? null : trimmed
}

function validateAndNormalize(raw: unknown): CausalDagInput | CausalDagError {
  if (!isPlainObject(raw)) return invalid("因果图请求体必须为 JSON 对象。")
  if (!Array.isArray(raw.nodes) || raw.nodes.length > 256) return invalid("nodes 必须为有效节点数组。")
  if (!Array.isArray(raw.edges) || raw.edges.length > 512) return invalid("edges 必须为有效边数组。")

  const nodes: CausalDagNode[] = []
  const nodeSet = new Set<string>()
  for (let i = 0; i < raw.nodes.length; i++) {
    const item = raw.nodes[i]
    if (!isPlainObject(item)) return invalid(`nodes[${i}] 必须为对象。`)
    const id = cleanId(item.id, true)
    if (!id) return invalid(`nodes[${i}].id 无效或使用了保留前缀 ${LATENT_PREFIX}。`)
    if (nodeSet.has(id)) continue
    const node: CausalDagNode = { id }
    if (item.label !== undefined) {
      if (typeof item.label !== "string" || item.label.length > 128 || CONTROL_CHAR_RE.test(item.label)) return invalid(`nodes[${i}].label 格式无效。`)
      node.label = item.label.trim()
    }
    if (item.x !== undefined) {
      if (typeof item.x !== "number" || !Number.isFinite(item.x)) return invalid(`nodes[${i}].x 必须为有限数字。`)
      node.x = item.x
    }
    if (item.y !== undefined) {
      if (typeof item.y !== "number" || !Number.isFinite(item.y)) return invalid(`nodes[${i}].y 必须为有限数字。`)
      node.y = item.y
    }
    nodeSet.add(id)
    nodes.push(node)
  }
  if (nodes.length < MIN_NODES || nodes.length > MAX_NODES) {
    return invalid(`节点数量必须在 ${MIN_NODES} 到 ${MAX_NODES} 之间（当前去重后为 ${nodes.length}）。`)
  }

  const treatment = cleanId(raw.treatment)
  const outcome = cleanId(raw.outcome)
  if (!treatment || !nodeSet.has(treatment)) return invalid("处理变量 treatment 必须存在于 nodes 中。")
  if (!outcome || !nodeSet.has(outcome)) return invalid("结果变量 outcome 必须存在于 nodes 中。")
  if (treatment === outcome) return invalid("treatment 与 outcome 不能为同一节点。")

  const edges: CausalDagEdge[] = []
  const edgeKeys = new Set<string>()
  for (let i = 0; i < raw.edges.length; i++) {
    const item = raw.edges[i]
    if (!isPlainObject(item)) return invalid(`edges[${i}] 必须为对象。`)
    const from = cleanId(item.from)
    const to = cleanId(item.to)
    if (!from || !to || !nodeSet.has(from) || !nodeSet.has(to)) return invalid(`edges[${i}] 引用了不存在的节点。`)
    if (from === to) return invalid(`不允许自环边：${from} -> ${to}。`)
    if (item.kind !== "directed" && item.kind !== "bidirected") return invalid(`edges[${i}].kind 必须为 directed 或 bidirected。`)
    const key = item.kind === "directed" ? `d:${from}\0${to}` : (from < to ? `b:${from}\0${to}` : `b:${to}\0${from}`)
    if (edgeKeys.has(key)) continue
    edgeKeys.add(key)
    edges.push({ from, to, kind: item.kind })
  }
  if (edges.length > MAX_EDGES) return invalid(`边数量不能超过 ${MAX_EDGES}（当前去重后为 ${edges.length}）。`)

  const rawControls = raw.controls === undefined ? [] : raw.controls
  if (!Array.isArray(rawControls) || rawControls.length > MAX_NODES * 2) return invalid("controls 必须为节点 ID 数组。")
  const controls: string[] = []
  const controlSet = new Set<string>()
  for (let i = 0; i < rawControls.length; i++) {
    const cid = cleanId(rawControls[i])
    if (!cid || !nodeSet.has(cid)) return invalid(`controls[${i}] 引用了不存在的节点。`)
    if (cid === treatment || cid === outcome) return invalid("controls 不能包含 treatment 或 outcome。")
    if (!controlSet.has(cid)) {
      controlSet.add(cid)
      controls.push(cid)
    }
  }
  return { treatment, outcome, nodes, edges, controls }
}

function peelZeroDegree(nodeIds: string[], nextMap: Map<string, string[]>, degSource: Map<string, string[]>, removed: Set<string>): void {
  const deg = new Map<string, number>()
  const q: string[] = []
  for (const id of nodeIds) {
    if (removed.has(id)) continue
    const d = degSource.get(id)!.filter((x) => !removed.has(x)).length
    deg.set(id, d)
    if (d === 0) q.push(id)
  }
  while (q.length > 0) {
    const u = q.shift()!
    if (removed.has(u)) continue
    removed.add(u)
    for (const v of nextMap.get(u)!) {
      if (removed.has(v)) continue
      const nd = deg.get(v)! - 1
      deg.set(v, nd)
      if (nd === 0) q.push(v)
    }
  }
}

/** Kahn 拓扑排序检测有向环，并反向剥离无出度尾节点，仅返回环核心节点。 */
function findDirectedCycleNodes(nodeIds: string[], edges: CausalDagEdge[]): string[] {
  const dirEdges: Array<[string, string]> = edges.filter((e) => e.kind === "directed").map((e) => [e.from, e.to])
  const g = createGraph(nodeIds, dirEdges)
  const removed = new Set<string>()
  peelZeroDegree(nodeIds, g.children, g.parents, removed)
  if (removed.size === nodeIds.length) return []
  peelZeroDegree(nodeIds, g.parents, g.children, removed)
  return nodeIds.filter((id) => !removed.has(id)).sort()
}

function createGraph(nodeIds: string[], directedEdges: Array<[string, string]>): DirGraph {
  const parents = new Map<string, string[]>()
  const children = new Map<string, string[]>()
  for (const id of nodeIds) {
    parents.set(id, [])
    children.set(id, [])
  }
  for (const [u, v] of directedEdges) {
    children.get(u)!.push(v)
    parents.get(v)!.push(u)
  }
  return { nodes: nodeIds, parents, children }
}

function expandBidirectedGraph(input: CausalDagInput): { full: DirGraph; mutilated: DirGraph } {
  const allNodes = input.nodes.map((n) => n.id)
  const dirEdges: Array<[string, string]> = []
  let latentIdx = 0
  for (const e of input.edges) {
    if (e.kind === "directed") dirEdges.push([e.from, e.to])
    else {
      const latent = `${LATENT_PREFIX}${latentIdx++}`
      allNodes.push(latent)
      dirEdges.push([latent, e.from], [latent, e.to])
    }
  }
  return {
    full: createGraph(allNodes, dirEdges),
    mutilated: createGraph(allNodes, dirEdges.filter(([u]) => u !== input.treatment)),
  }
}

function traverse(seeds: Iterable<string>, neighborMap: Map<string, string[]>): Set<string> {
  const seen = new Set<string>()
  const queue: string[] = []
  for (const s of seeds) {
    if (!seen.has(s)) { seen.add(s); queue.push(s) }
  }
  while (queue.length > 0) {
    const u = queue.shift()!
    for (const nxt of neighborMap.get(u) ?? []) {
      if (!seen.has(nxt)) { seen.add(nxt); queue.push(nxt) }
    }
  }
  return seen
}

function nextBayesBallMoves(g: DirGraph, u: string, dir: Direction, isCond: boolean, ancOfCond: Set<string>): Array<[string, Direction]> {
  const moves: Array<[string, Direction]> = []
  if (dir === "up" && !isCond) {
    for (const p of g.parents.get(u) ?? []) moves.push([p, "up"])
    for (const c of g.children.get(u) ?? []) moves.push([c, "down"])
  } else if (dir === "down") {
    if (!isCond) {
      for (const c of g.children.get(u) ?? []) moves.push([c, "down"])
    }
    if (ancOfCond.has(u)) {
      for (const p of g.parents.get(u) ?? []) moves.push([p, "up"])
    }
  }
  return moves
}

/** Bayes-Ball 可达节点集合（Koller & Friedman Algorithm 3.1）。 */
function bayesBallReachable(g: DirGraph, source: string, conditioned: Set<string>, blockedNodes?: Set<string>): Set<string> {
  const ancOfCond = traverse(conditioned, g.parents)
  const visited = new Set<string>()
  const reached = new Set<string>()
  const queue: Array<[string, Direction]> = [[source, "up"], [source, "down"]]
  while (queue.length > 0) {
    const [u, dir] = queue.shift()!
    if (blockedNodes?.has(u)) continue
    const key = `${u}\0${dir}`
    if (visited.has(key)) continue
    visited.add(key)
    const isCond = conditioned.has(u)
    if (!isCond) reached.add(u)
    for (const mv of nextBayesBallMoves(g, u, dir, isCond, ancOfCond)) queue.push(mv)
  }
  return reached
}

const isDSeparated = (g: DirGraph, source: string, target: string, conditioned: Set<string>) =>
  !bayesBallReachable(g, source, conditioned).has(target)

function findOpenBackdoorPaths(mutilated: DirGraph, treatment: string, outcome: string, conditioned: Set<string>, limit = MAX_OPEN_PATHS): string[][] {
  const ancOfCond = traverse(conditioned, mutilated.parents)
  const results: string[][] = []
  const seenPaths = new Set<string>()
  const inPath = new Set<string>([treatment])
  const stack: string[] = [treatment]
  let steps = 0

  function dfs(u: string, dir: Direction): void {
    if (results.length >= limit || steps >= MAX_PATH_STEPS) return
    steps++
    for (const [nxt, nxtDir] of nextBayesBallMoves(mutilated, u, dir, conditioned.has(u), ancOfCond)) {
      if (results.length >= limit || steps >= MAX_PATH_STEPS || inPath.has(nxt)) continue
      if (nxt === outcome) {
        const candidate = [...stack, outcome]
        const key = candidate.join("\0")
        if (!seenPaths.has(key)) { seenPaths.add(key); results.push(candidate) }
        continue
      }
      inPath.add(nxt); stack.push(nxt)
      dfs(nxt, nxtDir)
      stack.pop(); inPath.delete(nxt)
    }
  }
  dfs(treatment, "up")
  return results
}

function findDirectedPath(g: DirGraph, from: string, to: string): string[] | null {
  const prev = new Map<string, string | null>([[from, null]])
  const queue = [from]
  while (queue.length > 0) {
    const u = queue.shift()!
    if (u === to) {
      const out: string[] = []
      for (let cur: string | null = to; cur !== null; cur = prev.get(cur) ?? null) out.push(cur)
      return out.reverse()
    }
    for (const c of g.children.get(u) ?? []) {
      if (!prev.has(c)) { prev.set(c, u); queue.push(c) }
    }
  }
  return null
}

function classifyRoles(input: CausalDagInput, full: DirGraph, mutilated: DirGraph, descT: Set<string>): Record<string, CausalNodeRole> {
  const { treatment, outcome } = input
  const ancT = traverse([treatment], full.parents)
  const ancY = traverse([outcome], full.parents)
  const ancYMut = traverse([outcome], mutilated.parents)
  const emptySet = new Set<string>()
  const emptyOpenNodes = new Set<string>()
  for (const p of findOpenBackdoorPaths(mutilated, treatment, outcome, emptySet, 16)) {
    for (const id of p) {
      if (id !== treatment && id !== outcome && !id.startsWith(LATENT_PREFIX)) emptyOpenNodes.add(id)
    }
  }

  const roles: Record<string, CausalNodeRole> = {}
  const colliders: string[] = []
  const unresolved: string[] = []
  for (const { id } of input.nodes) {
    if (id === treatment) roles[id] = "treatment"
    else if (id === outcome) roles[id] = "outcome"
    else if (descT.has(id) && ancY.has(id)) roles[id] = "mediator"
    else if (!descT.has(id) && ((ancT.has(id) && ancYMut.has(id)) || emptyOpenNodes.has(id))) roles[id] = "confounder"
    else unresolved.push(id)
  }
  for (const id of unresolved) {
    const ps = full.parents.get(id) ?? []
    if (ps.length < 2) continue
    const reachT = bayesBallReachable(full, treatment, emptySet, new Set([id, outcome]))
    const reachY = bayesBallReachable(full, outcome, emptySet, new Set([id, treatment]))
    const fromT = ps.filter((p) => p === treatment || reachT.has(p))
    const fromY = ps.filter((p) => p === outcome || reachY.has(p))
    if (fromT.some((a) => fromY.some((b) => a !== b))) {
      roles[id] = "collider"
      colliders.push(id)
    }
  }
  const colliderDesc = traverse(colliders, full.children)
  for (const id of unresolved) {
    if (roles[id]) continue
    if (colliderDesc.has(id)) roles[id] = "descendant_of_collider"
    else if (ancT.has(id) && !ancYMut.has(id)) roles[id] = "instrument"
    else if (ancYMut.has(id)) roles[id] = "ancestor_of_outcome"
    else roles[id] = "other"
  }
  return roles
}

function searchMinimalAdjustmentSets(
  input: CausalDagInput,
  full: DirGraph,
  mutilated: DirGraph,
  descT: Set<string>,
  roles: Record<string, CausalNodeRole>,
): { sets: string[][]; truncated: boolean } {
  const ancTY = traverse([input.treatment, input.outcome], full.parents)
  const candidates = input.nodes
    .map((n) => n.id)
    .filter((id) => id !== input.treatment && id !== input.outcome && !descT.has(id) && ancTY.has(id))
    .sort((a, b) => (ROLE_SEARCH_ORDER[roles[a]!] - ROLE_SEARCH_ORDER[roles[b]!]) || a.localeCompare(b))
  if (!isDSeparated(mutilated, input.treatment, input.outcome, new Set(candidates))) return { sets: [], truncated: false }

  const found: string[][] = []
  const chosen: string[] = []
  let evals = 0
  let truncated = false
  const isSuperset = (picked: string[]) => {
    const s = new Set(picked)
    return found.some((m) => m.every((x) => s.has(x)))
  }

  function combine(start: number, targetSize: number): void {
    if (found.length >= MAX_ADJUSTMENT_SETS || truncated) return
    if (chosen.length === targetSize) {
      if (isSuperset(chosen)) return
      if (evals >= MAX_SUBSET_EVALS) { truncated = true; return }
      evals++
      if (isDSeparated(mutilated, input.treatment, input.outcome, new Set(chosen))) found.push([...chosen])
      return
    }
    const need = targetSize - chosen.length
    for (let i = start; i <= candidates.length - need; i++) {
      chosen.push(candidates[i]!)
      combine(i + 1, targetSize)
      chosen.pop()
      if (found.length >= MAX_ADJUSTMENT_SETS || truncated) return
    }
  }
  for (let size = 0; size <= candidates.length && found.length < MAX_ADJUSTMENT_SETS && !truncated; size++) {
    combine(0, size)
  }
  return { sets: found, truncated }
}

/** 校验并分析因果图：返回节点因果角色、控制集偏误诊断、开放后门路径样例与最小充分调整集。 */
export function analyzeCausalDag(rawInput: unknown): CausalDagResult {
  const parsed = validateAndNormalize(rawInput)
  if ("ok" in parsed) return parsed
  const cycleNodes = findDirectedCycleNodes(parsed.nodes.map((n) => n.id), parsed.edges)
  if (cycleNodes.length > 0) {
    return { ok: false, valid: false, code: "DAG_HAS_CYCLE", cycleNodes, message: `有向边子图存在环路（涉及节点：${cycleNodes.join("、")}），无法构成 DAG。` }
  }

  const { full, mutilated } = expandBidirectedGraph(parsed)
  const descT = traverse([parsed.treatment], full.children)
  const controlSet = new Set(parsed.controls)
  const roles = classifyRoles(parsed, full, mutilated, descT)
  const openBiasPaths = findOpenBackdoorPaths(mutilated, parsed.treatment, parsed.outcome, controlSet, MAX_OPEN_PATHS)
  const warnings: CausalDagWarning[] = []
  let hasForbiddenControl = false

  for (const cid of parsed.controls) {
    const role = roles[cid]!
    if (role === "mediator") {
      hasForbiddenControl = true
      warnings.push({ nodeId: cid, role, severity: "danger", code: "MEDIATOR_OVERCONTROL", message: `${cid} 位于因果中介路径上，纳入控制将导致过度控制偏误。` })
      if (openBiasPaths.length < MAX_OPEN_PATHS) {
        const p1 = findDirectedPath(full, parsed.treatment, cid)
        const p2 = findDirectedPath(full, cid, parsed.outcome)
        if (p1 && p2) openBiasPaths.push([...p1, ...p2.slice(1)])
      }
    } else if (role === "collider") {
      hasForbiddenControl = true
      warnings.push({ nodeId: cid, role, severity: "danger", code: "COLLIDER_BIAS", message: `${cid} 为碰撞因子，纳入控制会打开伪相关路径并引发碰撞偏误。` })
    } else if (role === "descendant_of_collider") {
      hasForbiddenControl = true
      warnings.push({ nodeId: cid, role, severity: "danger", code: "COLLIDER_DESCENDANT_BIAS", message: `${cid} 为碰撞因子的后代节点，纳入控制将部分打开碰撞路径。` })
    } else if (descT.has(cid)) {
      hasForbiddenControl = true
      warnings.push({ nodeId: cid, role, severity: "danger", code: "MEDIATOR_OVERCONTROL", message: `${cid} 为处理后变量（treatment 的后代），不应纳入后门调整集。` })
    } else if (role === "instrument") {
      warnings.push({ nodeId: cid, role, severity: "warn", code: "INSTRUMENT_CONTROLLED", message: `${cid} 为工具变量，若存在残余未观测混杂，控制它可能放大偏误。` })
    }
  }

  const backdoorBlocked = isDSeparated(mutilated, parsed.treatment, parsed.outcome, controlSet)
  if (!backdoorBlocked) {
    const unblocked = new Set<string>()
    for (const p of openBiasPaths) {
      for (const id of p) if (roles[id] === "confounder" && !controlSet.has(id)) unblocked.add(id)
    }
    for (const cid of unblocked) {
      warnings.push({ nodeId: cid, role: "confounder", severity: "warn", code: "UNBLOCKED_CONFOUNDER", message: `混杂变量 ${cid} 尚未被阻断，后门路径仍处于打开状态。` })
    }
  }
  const { sets: minimalAdjustmentSets, truncated } = searchMinimalAdjustmentSets(parsed, full, mutilated, descT, roles)
  return {
    ok: true, valid: true, treatment: parsed.treatment, outcome: parsed.outcome,
    nodes: parsed.nodes, edges: parsed.edges, controls: parsed.controls,
    roles, warnings, currentControlsValid: !hasForbiddenControl && backdoorBlocked,
    openBiasPaths, minimalAdjustmentSets, truncated,
  }
}
