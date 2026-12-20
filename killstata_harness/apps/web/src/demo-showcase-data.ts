// 公开演示页的常青外链、环境判定与纯前端离线示例数据（不发任何网络请求，不影响录制素材校验）。
import type { GatewayEvent } from "../../../packages/contract/src"
import type { CausalDagPayload, DagAnalysisResult, DagEdge, DagNodeRole, DagWarning } from "./components/CausalDagDrawer"
import type { ManuscriptFormat, ManuscriptRefreshAudit } from "./components/LiveManuscriptPanel"
import type { PlotPoint } from "./components/PlotStudio"

export const KAUSAL_REPO_URL = "https://github.com/dean-create/Kausal"
export const KAUSAL_RELEASES_URL = "https://github.com/dean-create/Kausal/releases/latest"
export const KAUSAL_MAC_DMG_URL = "https://github.com/dean-create/Kausal/releases/latest/download/Kausal-macOS-arm64.dmg"
export const KAUSAL_WIN_SETUP_URL = "https://github.com/dean-create/Kausal/releases/latest/download/Kausal-Setup-x64.exe"

export function isLocalRuntime(): boolean {
  if (typeof window === "undefined") return false
  const host = window.location.hostname
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1"
}

export function formatDemoBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

export const DEMO_REPRO_FILES = [
  { key: "model.result.json", label: "结构化估计结果（JSON）", suffix: "/model.result.json" },
  { key: "model.result.csv", label: "回归系数表（CSV）", suffix: "/model.result.csv" },
  { key: "run.observed.json", label: "受管执行观测记录", suffix: "/run.observed.json" },
  { key: "data.preview.observed.json", label: "合并后样本预览记录", suffix: "/data.preview.observed.json" },
] as const

export const DEMO_PLOT_POINTS: PlotPoint[] = [
  { label: "t-4", period: -4, estimate: -0.018, se: 0.029 },
  { label: "t-3", period: -3, estimate: 0.012, se: 0.027 },
  { label: "t-2", period: -2, estimate: -0.009, se: 0.025 },
  { label: "t-1", period: -1, estimate: 0, se: 0, isRef: true },
  { label: "t", period: 0, estimate: 0.078, se: 0.026 },
  { label: "t+1", period: 1, estimate: 0.134, se: 0.029 },
  { label: "t+2", period: 2, estimate: 0.172, se: 0.031 },
  { label: "t+3", period: 3, estimate: 0.196, se: 0.034 },
  { label: "t+4", period: 4, estimate: 0.214, se: 0.037 },
]

export type DemoCounterexampleVerdict = {
  kind: "ok" | "warn"
  text: string
}

export type DemoCounterexample = {
  title: string
  subtitle: string
  pretrendWaldF: number
  pretrendWaldP: number
  points: PlotPoint[]
  verdicts: readonly DemoCounterexampleVerdict[]
  originalClaim: string
  guardNotice: string
}

export const DEMO_COUNTEREXAMPLE: DemoCounterexample = {
  title: "事件研究反例：平行趋势未通过",
  subtitle: "合成面板 · 政策前已存在明显上升趋势，代码完全可复现但因果识别不成立",
  pretrendWaldF: 5.84,
  pretrendWaldP: 0.004,
  points: [
    { label: "t-4", period: -4, estimate: -0.095, se: 0.036 },
    { label: "t-3", period: -3, estimate: -0.068, se: 0.029 },
    { label: "t-2", period: -2, estimate: -0.042, se: 0.020 },
    { label: "t-1", period: -1, estimate: 0, se: 0, isRef: true },
    { label: "t+0", period: 0, estimate: 0.052, se: 0.023 },
    { label: "t+1", period: 1, estimate: 0.088, se: 0.028 },
    { label: "t+2", period: 2, estimate: 0.116, se: 0.031 },
    { label: "t+3", period: 3, estimate: 0.132, se: 0.035 },
    { label: "t+4", period: 4, estimate: 0.145, se: 0.039 },
  ],
  verdicts: [
    { kind: "ok", text: "无网干净目录 100% 逐字节重放通过" },
    { kind: "warn", text: "识别警报：平行趋势联合检验 F = 5.84，p = 0.004 < 0.05" },
    { kind: "warn", text: "正文对账拦截：已自动标注「可复现 ≠ 因果成立，因果解读受限」" },
  ],
  originalClaim: "原模型摘要：「政策实施后显著促进了地区产出增长（t+2 系数 0.116）」",
  guardNotice: "系统复核拦截：事前三期（t-4 至 t-2）系数已单调显著偏离零线，平行趋势假设被拒绝（p = 0.004）。结果虽可逐字节复现，但不能作无保留因果解读。",
}

export const DEMO_DAG_INITIAL: {
  treatment: string
  outcome: string
  variables: string[]
  controls: string[]
  edges: DagEdge[]
} = {
  treatment: "treat",
  outcome: "y",
  variables: ["size", "collider_z"],
  controls: ["size", "collider_z"],
  edges: [
    { from: "size", to: "treat", kind: "directed" },
    { from: "size", to: "y", kind: "directed" },
    { from: "treat", to: "y", kind: "directed" },
    { from: "treat", to: "collider_z", kind: "directed" },
    { from: "y", to: "collider_z", kind: "directed" },
  ],
}

function collectReachable(starts: Iterable<string>, adj: Map<string, string[]>, inclusive: boolean): Set<string> {
  const seen = new Set<string>()
  const queue: string[] = []
  for (const s of starts) {
    if (inclusive) seen.add(s)
    queue.push(s)
  }
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const nxt of adj.get(cur) ?? []) {
      if (seen.has(nxt)) continue
      seen.add(nxt)
      queue.push(nxt)
    }
  }
  return seen
}

/** 纯前端 Bayes-Ball d-separation 判定，仅供离线演示画布交互使用。 */
export function evaluateDemoDag(payload: CausalDagPayload): DagAnalysisResult {
  const { treatment, outcome, nodes, edges, controls } = payload
  const obsIds = Array.from(new Set(nodes.map((n) => n.id).filter(Boolean)))
  const parents = new Map<string, string[]>()
  const children = new Map<string, string[]>()
  const addDir = (u: string, v: string): boolean => {
    if (!children.has(u)) children.set(u, [])
    if (!parents.has(v)) parents.set(v, [])
    const list = children.get(u)!
    if (list.includes(v)) return false
    list.push(v)
    if (!parents.get(v)!.includes(u)) parents.get(v)!.push(u)
    return true
  }
  for (const id of obsIds) {
    parents.set(id, [])
    children.set(id, [])
  }
  const indeg = new Map<string, number>(obsIds.map((id) => [id, 0]))
  let latentIdx = 0
  for (const e of edges) {
    if (e.from === e.to) {
      return { valid: false, error: `存在自环边 ${e.from} → ${e.to}。`, roles: {}, warnings: [], currentControlsValid: false, openBiasPaths: [], minimalAdjustmentSets: [] }
    }
    if (e.kind === "directed") {
      if (addDir(e.from, e.to)) indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1)
    } else {
      const u = `__U_${latentIdx++}`
      parents.set(u, [])
      children.set(u, [])
      addDir(u, e.from)
      addDir(u, e.to)
    }
  }
  // Kahn 拓扑检测有向环
  const kq = obsIds.filter((id) => (indeg.get(id) ?? 0) === 0)
  let visited = 0
  while (kq.length > 0) {
    const cur = kq.shift()!
    visited += 1
    for (const nxt of children.get(cur) ?? []) {
      const nextDeg = (indeg.get(nxt) ?? 0) - 1
      indeg.set(nxt, nextDeg)
      if (nextDeg === 0) kq.push(nxt)
    }
  }
  if (visited < obsIds.length) {
    return { valid: false, error: "有向边存在环路，请先移除闭环。", roles: {}, warnings: [], currentControlsValid: false, openBiasPaths: [], minimalAdjustmentSets: [] }
  }

  const descT = collectReachable([treatment], children, false)
  const ancT = collectReachable([treatment], parents, false)
  const ancY = collectReachable([outcome], parents, false)
  const parentsMut = new Map<string, string[]>()
  for (const [node, ps] of parents) parentsMut.set(node, ps.filter((p) => p !== treatment))
  const ancYMut = collectReachable([outcome], parentsMut, false)
  const bayesBallUncond = (start: string, blocked: Set<string>, parentsOnly = false): Set<string> => {
    const seen = new Set<string>()
    const reached = new Set<string>()
    const queue: Array<{ node: string; dir: "up" | "down" }> = []
    const push = (node: string, dir: "up" | "down") => {
      const k = `${node}:${dir}`
      if (seen.has(k) || node === start || blocked.has(node)) return
      seen.add(k)
      reached.add(node)
      queue.push({ node, dir })
    }
    for (const p of parents.get(start) ?? []) push(p, "up")
    if (!parentsOnly) for (const ch of children.get(start) ?? []) push(ch, "down")
    while (queue.length > 0) {
      const { node, dir } = queue.shift()!
      if (dir === "up") {
        for (const p of parents.get(node) ?? []) push(p, "up")
        for (const ch of children.get(node) ?? []) push(ch, "down")
      } else {
        for (const ch of children.get(node) ?? []) push(ch, "down")
      }
    }
    return reached
  }
  const reachTBackdoor = bayesBallUncond(treatment, new Set([outcome]), true)
  const roles: Record<string, DagNodeRole> = {}
  const colliders: string[] = []
  const unresolved: string[] = []
  for (const id of obsIds) {
    if (id === treatment) roles[id] = "treatment"
    else if (id === outcome) roles[id] = "outcome"
    else if (descT.has(id) && ancY.has(id)) roles[id] = "mediator"
    else if (!descT.has(id) && ancYMut.has(id) && (ancT.has(id) || reachTBackdoor.has(id))) roles[id] = "confounder"
    else unresolved.push(id)
  }
  for (const id of unresolved) {
    const ps = parents.get(id) ?? []
    if (ps.length < 2) continue
    const reachT = bayesBallUncond(treatment, new Set([id, outcome]))
    const reachY = bayesBallUncond(outcome, new Set([id, treatment]))
    const fromT = ps.filter((p) => p === treatment || reachT.has(p))
    const fromY = ps.filter((p) => p === outcome || reachY.has(p))
    if (fromT.some((a) => fromY.some((b) => a !== b))) {
      roles[id] = "collider"
      colliders.push(id)
    }
  }
  const descOfCollider = collectReachable(colliders, children, false)
  for (const id of unresolved) {
    if (roles[id]) continue
    if (descOfCollider.has(id)) roles[id] = "descendant_of_collider"
    else if (ancYMut.has(id)) roles[id] = "ancestor_of_outcome"
    else if (ancT.has(id)) roles[id] = "instrument"
    else roles[id] = "other"
  }

  const causalChildrenOfT = new Set((children.get(treatment) ?? []).filter((ch) => ch === outcome || ancY.has(ch)))
  const findOpenPath = (zSet: Set<string>): string[] | null => {
    const ancZ = collectReachable(zSet, parents, true)
    const seen = new Set<string>()
    const queue: Array<{ node: string; dir: "up" | "down"; path: string[] }> = []
    const push = (node: string, dir: "up" | "down", path: string[]) => {
      const k = `${node}:${dir}`
      if (seen.has(k) || node === treatment) return
      seen.add(k)
      queue.push({ node, dir, path })
    }
    for (const p of parents.get(treatment) ?? []) push(p, "up", [treatment, p])
    for (const ch of children.get(treatment) ?? []) {
      if (!causalChildrenOfT.has(ch)) push(ch, "down", [treatment, ch])
    }
    while (queue.length > 0) {
      const { node, dir, path } = queue.shift()!
      if (node === outcome) return path.filter((x) => !x.startsWith("__U_"))
      const inZ = zSet.has(node)
      if (dir === "up" && !inZ) {
        for (const p of parents.get(node) ?? []) push(p, "up", [...path, p])
        for (const ch of children.get(node) ?? []) push(ch, "down", [...path, ch])
      } else if (dir === "down") {
        if (!inZ) for (const ch of children.get(node) ?? []) push(ch, "down", [...path, ch])
        if (ancZ.has(node)) for (const p of parents.get(node) ?? []) push(p, "up", [...path, p])
      }
    }
    return null
  }

  const controlSet = new Set(controls.filter((id) => id !== treatment && id !== outcome))
  const warnings: DagWarning[] = []
  for (const id of controlSet) {
    const role = roles[id]
    if (role === "collider" || role === "descendant_of_collider") {
      warnings.push({ code: role === "collider" ? "COLLIDER_BIAS" : "COLLIDER_DESCENDANT_BIAS", severity: "danger", nodeId: id, message: `${id} 为碰撞因子，纳入控制会打开伪相关路径。` })
    } else if (role === "mediator") {
      warnings.push({ code: "MEDIATOR_OVERCONTROL", severity: "danger", nodeId: id, message: `${id} 为中介变量，纳入控制会吸收部分处理效应。` })
    } else if (descT.has(id)) {
      warnings.push({ code: "MEDIATOR_OVERCONTROL", severity: "danger", nodeId: id, message: `${id} 为处理后变量，纳入控制可能引入过度控制或碰撞偏误。` })
    }
  }
  const open = findOpenPath(controlSet)
  const openBiasPaths = open ? [open] : []
  const candidates = obsIds.filter((id) => id !== treatment && id !== outcome && !descT.has(id)).slice(0, 8)
  const validSets: string[][] = []
  const totalMasks = 1 << candidates.length
  for (let mask = 0; mask < totalMasks; mask++) {
    const subset: string[] = []
    for (let i = 0; i < candidates.length; i++) if (mask & (1 << i)) subset.push(candidates[i]!)
    if (!findOpenPath(new Set(subset))) validSets.push(subset)
  }
  validSets.sort((a, b) => a.length - b.length)
  const minimalAdjustmentSets: string[][] = []
  for (const s of validSets) {
    if (!minimalAdjustmentSets.some((m) => m.every((x) => s.includes(x)))) minimalAdjustmentSets.push(s)
    if (minimalAdjustmentSets.length >= 4) break
  }
  const hasBadControl = warnings.some((w) => w.severity === "danger" || w.severity === "warn")
  return { valid: true, roles, warnings, currentControlsValid: openBiasPaths.length === 0 && !hasBadControl, openBiasPaths, minimalAdjustmentSets }
}

export const DEMO_DAG_INITIAL_ANALYSIS = evaluateDemoDag({
  treatment: DEMO_DAG_INITIAL.treatment,
  outcome: DEMO_DAG_INITIAL.outcome,
  nodes: ["treat", "y", ...DEMO_DAG_INITIAL.variables].map((id) => ({ id, label: id })),
  edges: DEMO_DAG_INITIAL.edges,
  controls: DEMO_DAG_INITIAL.controls,
})

export const DEMO_MANUSCRIPT_AUDIT: ManuscriptRefreshAudit = {
  totalUpdated: 7,
  unchangedCount: 9,
  missingKeys: ["m1.legacy_ctrl.coef"],
  oldPackageSha256: "61d3c5c37a9b4e102f8c1d4a7e3b9f012a4c6e8d0b1f3a5c7e9d2b4f6a8c0e12",
  newPackageSha256: "c4ec3634dc8152af901e7b3c5d2a4f68091b3d5e7f9a2c4e6b8d0f1a3c5e7b90",
  hasSignFlip: true,
  hasSignificanceFlip: true,
  changes: [
    { key: "m1.did.coef", label: "Model (1) 基准回归 · did 系数", oldValue: "0.184***", newValue: "-0.041", kind: "sign_flip", occurrences: 2 },
    { key: "m1.did.se", label: "Model (1) 基准回归 · did 标准误", oldValue: "0.042", newValue: "0.058", kind: "numeric", occurrences: 1 },
    { key: "m1.size.coef", label: "Model (1) 基准回归 · size 系数", oldValue: "0.118**", newValue: "0.124***", kind: "significance_flip", occurrences: 1 },
    { key: "m1.nobs", label: "Model (1) 基准回归 · 样本量 N", oldValue: "4,709", newValue: "4,520", kind: "numeric", occurrences: 1 },
    { key: "m1.r2", label: "Model (1) 基准回归 · R²", oldValue: "0.412", newValue: "0.449", kind: "numeric", occurrences: 1 },
    { key: "table.m1", label: "Model (1) 基准回归 · 回归表", oldValue: "原回归表 Markdown 片段", newValue: "更新后回归表 Markdown 片段", kind: "table", occurrences: 1 },
  ],
}

const DEMO_INTERNAL_REPLACEMENTS: ReadonlyArray<[RegExp, string]> = [
  [/research_run\s*\(\s*specId\s*\)/g, "按已确认主规格执行估计"],
  [/\bresearch_run\b/g, "固定规格估计"],
  [/完整\s*execution\s*预览/g, "完整执行规格预览"],
]

/** 清理公开录制演示事件中面向用户的内部工具名与字段名（仅影响展示，不改原始已校验录制文件）。 */
export function sanitizeDemoDisplayText(raw: string): string {
  let out = raw
  for (const [re, rep] of DEMO_INTERNAL_REPLACEMENTS) out = out.replace(re, rep)
  return out
}

export function sanitizeDemoEvent(ev: GatewayEvent): GatewayEvent {
  if ((ev.type === "item.started" || ev.type === "item.completed") && ev.item?.type === "userMessage" && Array.isArray(ev.item.content)) {
    let changed = false
    const content = ev.item.content.map((part: any) => {
      if (part?.type === "text" && typeof part.text === "string") {
        const cleaned = sanitizeDemoDisplayText(part.text)
        if (cleaned !== part.text) {
          changed = true
          return { ...part, text: cleaned }
        }
      }
      return part
    })
    if (changed) return { ...ev, item: { ...ev.item, content } }
  }
  return ev
}

export function buildDemoManuscriptDownload(fmt: ManuscriptFormat): { filename: string; content: string; mime: string } {
  if (fmt === "tex") {
    return {
      filename: "kausal-live-manuscript-sample.tex",
      mime: "application/x-tex;charset=utf-8",
      content: [
        "% Kausal 离线示例活论文草稿（LaTeX 槽位绑定）",
        "% KS_MACROS_BEGIN",
        "\\newcommand{\\ksdef}[2]{\\expandafter\\def\\csname ks@#1\\endcsname{#2}}",
        "\\newcommand{\\ksval}[1]{\\csname ks@#1\\endcsname}",
        "\\ksdef{m1.did.coef}{-0.041}",
        "\\ksdef{m1.did.se}{0.058}",
        "\\ksdef{m1.nobs}{4,520}",
        "\\ksdef{m1.r2}{0.449}",
        "% KS_MACROS_END",
        "",
        "核心处理项系数为 \\ksval{m1.did.coef}（标准误 \\ksval{m1.did.se}），有效样本量 N = \\ksval{m1.nobs}，R^2 = \\ksval{m1.r2}。",
      ].join("\n"),
    }
  }
  return {
    filename: "kausal-live-manuscript-sample.md",
    mime: "text/markdown;charset=utf-8",
    content: [
      "# 实证结果示例（Kausal 活论文槽位绑定）",
      "",
      "> 离线示例草稿：重跑主规格后，桌面版可按绑定注释无损刷新全部数字并保留手写分析。",
      "",
      "基准回归中，核心处理项 `did` 的估计系数为 <!-- ks:m1.did.coef -->-0.041<!-- /ks:m1.did.coef -->（聚类标准误 <!-- ks:m1.did.se -->0.058<!-- /ks:m1.did.se -->），最终纳入样本 <!-- ks:m1.nobs -->4,520<!-- /ks:m1.nobs --> 行，拟合优度 $R^2$ 为 <!-- ks:m1.r2 -->0.449<!-- /ks:m1.r2 -->。",
    ].join("\n"),
  }
}
