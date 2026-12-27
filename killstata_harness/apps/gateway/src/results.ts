// 实时模型结果：命令跑完后，摘要输出目录里的 save_result 或严格AR-F数值声明，推给前端。
// 这只是“过程结果”，不是交付；只转述文件里的字段，不判断口径对错。路径与符号链接按交付同样的规则校验。
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { PlotSpecKind, PlotSpecV1, ResultSummary, ResultTerm, SavedResult } from "../../../packages/contract/src"
import { parseArFResult, parseArFResultText } from "../../../packages/contract/src/arci"
import type { WorkspacePaths } from "./workspaces"

export const MAX_RESULT_BYTES = 2 * 1024 * 1024
const MAX_FILES = 2000, MAX_DEPTH = 4, MAX_TERMS = 12
const file = (w: WorkspacePaths) => path.join(w.root, "results.json")

const legacyPlotSpecCache = new Map<string, PlotSpecV1 | null>()
const MAX_LEGACY_PLOT_CACHE = 512

function readResultDocSafe(w: WorkspacePaths, rel: string): any | null {
  if (typeof rel !== "string" || !rel || rel.includes("\0") || path.isAbsolute(rel) || !existsSync(w.outputs)) return null
  try {
    const root = realpathSync(w.outputs)
    const full = path.resolve(root, rel)
    if (!full.startsWith(root + path.sep)) return null
    let cursor = full
    while (cursor !== root) {
      if (lstatSync(cursor).isSymbolicLink()) return null
      cursor = path.dirname(cursor)
    }
    const st = lstatSync(full)
    if (!st.isFile() || st.size > MAX_RESULT_BYTES) return null
    return JSON.parse(readFileSync(full, "utf8"))
  } catch {
    return null
  }
}

function readLegacyEventStudyPlotSpec(w: WorkspacePaths, r: SavedResult): PlotSpecV1 | null {
  const key = `${w.root}|${r.path}|${r.modifiedAt}`
  if (legacyPlotSpecCache.has(key)) return legacyPlotSpecCache.get(key) ?? null
  let inferred: PlotSpecV1 | null = null
  const doc = readResultDocSafe(w, r.path)
  if (doc && typeof doc === "object") {
    // 绝不绕过显式提供的 extra.plot_spec（含 null 或畸形对象），仅在未声明时回退推断
    const hasExplicitPlotSpec = doc.extra && typeof doc.extra === "object" && Object.hasOwn(doc.extra, "plot_spec")
    if (!hasExplicitPlotSpec) {
      inferred = inferEventStudyPlotSpec(extractAllTerms(doc), r.summary.label) ?? null
    }
  } else {
    inferred = inferEventStudyPlotSpec(r.summary.terms, r.summary.label) ?? null
  }
  if (legacyPlotSpecCache.size >= MAX_LEGACY_PLOT_CACHE) legacyPlotSpecCache.clear()
  legacyPlotSpecCache.set(key, inferred)
  return inferred
}

export function listResults(w: WorkspacePaths): SavedResult[] {
  try {
    if (!existsSync(file(w))) return []
    const parsed = JSON.parse(readFileSync(file(w), "utf8")) as SavedResult[]
    if (!Array.isArray(parsed)) return []
    return parsed.map((r) => {
      if (!r?.summary || r.summary.plotSpec || r.summary.arF || !Array.isArray(r.summary.terms)) return r
      const maybeEvent = r.summary.terms.some((t) => typeof t?.name === "string" && parseEventPeriod(t.name) !== undefined) || r.summary.termCount > MAX_TERMS
      if (!maybeEvent) return r
      const inferred = readLegacyEventStudyPlotSpec(w, r)
      return inferred ? { ...r, summary: { ...r.summary, plotSpec: inferred } } : r
    })
  } catch { return [] }
}
function save(w: WorkspacePaths, all: SavedResult[]) { const tmp = file(w) + ".tmp"; writeFileSync(tmp, JSON.stringify(all)); renameSync(tmp, file(w)) }

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null)
const str = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 300) : null)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const CONTROL_RE = /[\x00-\x1f\x7f]/g
const PLOT_KINDS = new Set<PlotSpecKind>(["event_study", "placebo_density", "rdd_binscatter", "scm_trajectory"])
const EVENT_PATSY_RE = /\bC\(\s*(?:[^()]|\([^()]*\))*(?:rel(?:_[a-z]+)?|event(?:_[a-z]+)?|evt(?:_[a-z]+)?|es(?:_[a-z]+)?|period|tau|\bk\b|\bt\b)(?:[^()]|\([^()]*\))*\)\s*\[\s*T\.?\s*([+\-\u2212]?\d{1,5})(?:\.0+)?\s*\]/i
const EVENT_DOUBLE_COLON_RE = /(?:^|[\s_:.[\](,])(?:t|rel(?:_[a-z]+)?|event(?:_[a-z]+)?|evt(?:_[a-z]+)?|es(?:_[a-z]+)?|k|period|tau)(?:[^:[\]]*\))?\s*::\s*([+\-\u2212]?\d{1,5})(?:\.0+)?(?:$|[\s_:[\]),*]|\.(?!\d))/i
const EVENT_BRACKET_RE = /(?:^|[\s_:.[\](,])(?:t|rel(?:_[a-z]+)?|event(?:_[a-z]+)?|evt(?:_[a-z]+)?|es(?:_[a-z]+)?|k|period|tau)\s*\[\s*(?:T\.?\s*)?([+\-\u2212]?\d{1,5})(?:\.0+)?\s*\]/i
const EVENT_SIMPLE_RE = /(?:^|[\s_:.[\](,])(?:t|rel(?:_[a-z]+)?|event(?:_[a-z]+)?|evt(?:_[a-z]+)?|es(?:_[a-z]+)?|k|period|tau)\s*[:=_]?\s*([+\-\u2212]?\d{1,5})(?:\.0+)?(?:$|[\s_:[\]),*]|\.(?!\d))/i
const EVENT_PRE_RE = /(?:^|[\s:[\](,*])(?:pre|lead|before)_?m?(\d{1,5})(?:\.0+)?(?:$|[\s:[\]),*]|\.(?!\d))/i
const EVENT_POST_RE = /(?:^|[\s:[\](,*])(?:post|lag|after)_?p?(\d{1,5})(?:\.0+)?(?:$|[\s:[\]),*]|\.(?!\d))/i
const EVENT_MP_RE = /(?:^|[\s:[\](,*])(?:t|k|d|rel|rel_?time|evt|event|event_?time|did|tau)_?(m|p)(\d{1,5})(?:\.0+)?(?:$|[\s:[\]),*]|\.(?!\d))/i
const EVENT_CURRENT_RE = /(?:^|[\s:*[\](,])current(?:$|[\s:*[\]),])/i
const MAX_NAMED_EVENT_OFFSET = 100
const MAX_PARSED_PERIOD_ABS = 10_000
const MAX_INFERRED_EVENT_POINTS = 500

function parseEventPeriod(rawName: string): number | undefined {
  const cleaned = rawName.replace(CONTROL_RE, " ").trim()
  const s = (cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"') ? cleaned.slice(1, -1).trim() : cleaned).slice(0, 120)
  if (!s) return undefined
  const m = EVENT_PATSY_RE.exec(s) ?? EVENT_DOUBLE_COLON_RE.exec(s) ?? EVENT_BRACKET_RE.exec(s)
  if (m?.[1]) {
    const n = Number(m[1].replace("\u2212", "-"))
    return Number.isFinite(n) && Math.abs(n) <= MAX_PARSED_PERIOD_ABS ? n : undefined
  }
  const mp = EVENT_MP_RE.exec(s)
  if (mp?.[1] && mp[2]) {
    const n = Number(mp[2])
    if (Number.isFinite(n) && n <= MAX_NAMED_EVENT_OFFSET) return mp[1].toLowerCase() === "m" ? (n === 0 ? 0 : -n) : n
  }
  const simple = EVENT_SIMPLE_RE.exec(s)
  if (simple?.[1]) {
    const n = Number(simple[1].replace("\u2212", "-"))
    return Number.isFinite(n) && Math.abs(n) <= MAX_PARSED_PERIOD_ABS ? n : undefined
  }
  const pre = EVENT_PRE_RE.exec(s)
  if (pre?.[1]) {
    const n = Number(pre[1])
    if (Number.isFinite(n) && n <= MAX_NAMED_EVENT_OFFSET) return n === 0 ? 0 : -n
  }
  const post = EVENT_POST_RE.exec(s)
  if (post?.[1]) {
    const n = Number(post[1])
    if (Number.isFinite(n) && n <= MAX_NAMED_EVENT_OFFSET) return n
  }
  return EVENT_CURRENT_RE.test(s) ? 0 : undefined
}

/** 未显式提供 extra.plot_spec 时，从全量系数中识别事件研究动态期并合成完整 event_study plotSpec（避免被 MAX_TERMS=12 截断）。 */
function inferEventStudyPlotSpec(allTerms: readonly ResultTerm[], titleText: string | null): PlotSpecV1 | undefined {
  const points: NonNullable<PlotSpecV1["points"]> = []
  const distinctPeriods = new Set<number>()
  for (const t of allTerms) {
    if (points.length >= MAX_INFERRED_EVENT_POINTS) break
    if (!fin(t.estimate) || !fin(t.stdError) || t.stdError < 0) continue
    const label = cleanText(t.name.length >= 2 && t.name.startsWith('"') && t.name.endsWith('"') ? t.name.slice(1, -1) : t.name, 80)
    if (!label) continue
    const period = parseEventPeriod(label)
    if (period === undefined) continue
    distinctPeriods.add(period)
    points.push({
      label,
      period,
      estimate: t.estimate,
      se: t.stdError,
      ...(t.estimate === 0 && t.stdError === 0 ? { isRef: true } : {}),
    })
  }
  if (distinctPeriods.size < 2) return undefined
  points.sort((a, b) => (a.period ?? 0) - (b.period ?? 0))
  const cleanTitle = cleanText(titleText, 160)
  return { schema: "kausal_plot_spec", version: 1, kind: "event_study", ...(cleanTitle ? { title: cleanTitle } : {}), points }
}
const cleanText = (v: unknown, maxLen: number): string | undefined => {
  if (typeof v !== "string") return undefined
  const s = v.replace(CONTROL_RE, " ").trim()
  return s ? s.slice(0, maxLen) : undefined
}
const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const nonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0

function sanitizeFitCurve(raw: unknown): { x: number; y: number; ciLow?: number; ciHigh?: number }[] | null | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 500) return null
  const out: { x: number; y: number; ciLow?: number; ciHigh?: number }[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null
    const p = item as Record<string, unknown>
    if (!fin(p.x) || !fin(p.y)) return null
    const row: { x: number; y: number; ciLow?: number; ciHigh?: number } = { x: p.x, y: p.y }
    if (p.ciLow !== undefined || p.ciHigh !== undefined) {
      if (!fin(p.ciLow) || !fin(p.ciHigh) || p.ciLow > p.ciHigh) return null
      row.ciLow = p.ciLow
      row.ciHigh = p.ciHigh
    }
    out.push(row)
  }
  return out
}

/** 严格校验并清洗 extra.plot_spec（kausal_plot_spec@1）；畸形对象返回 undefined 绝不破坏主摘要。 */
export function sanitizePlotSpec(raw: unknown): PlotSpecV1 | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const s = raw as Record<string, unknown>
  if (s.schema !== "kausal_plot_spec" || s.version !== 1) return undefined
  if (typeof s.kind !== "string" || !PLOT_KINDS.has(s.kind as PlotSpecKind)) return undefined
  const kind = s.kind as PlotSpecKind
  const base: PlotSpecV1 = { schema: "kausal_plot_spec", version: 1, kind }
  const title = cleanText(s.title, 160), subtitle = cleanText(s.subtitle, 200)
  const xLabel = cleanText(s.xLabel, 120), yLabel = cleanText(s.yLabel, 120), note = cleanText(s.note, 400)
  if (title) base.title = title
  if (subtitle) base.subtitle = subtitle
  if (xLabel) base.xLabel = xLabel
  if (yLabel) base.yLabel = yLabel
  if (note) base.note = note

  if (kind === "event_study") {
    if (!Array.isArray(s.points) || s.points.length < 1 || s.points.length > 500) return undefined
    const points: NonNullable<PlotSpecV1["points"]> = []
    for (const item of s.points) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return undefined
      const p = item as Record<string, unknown>
      const label = cleanText(p.label, 80)
      if (!label || !fin(p.estimate) || !fin(p.se) || p.se < 0) return undefined
      if (p.isRef !== undefined && typeof p.isRef !== "boolean") return undefined
      if (p.period !== undefined && !fin(p.period)) return undefined
      points.push({ label, estimate: p.estimate, se: p.se, ...(p.isRef ? { isRef: true } : {}), ...(fin(p.period) ? { period: p.period } : {}) })
    }
    base.points = points
    return base
  }

  if (kind === "placebo_density") {
    if (!fin(s.actualEffect)) return undefined
    base.actualEffect = s.actualEffect
    if (s.pValue !== undefined) {
      if (!fin(s.pValue) || s.pValue < 0 || s.pValue > 1) return undefined
      base.pValue = s.pValue
    }
    if (s.draws !== undefined) {
      if (!Array.isArray(s.draws) || s.draws.length > 500 || !s.draws.every(fin)) return undefined
      base.draws = s.draws.slice(0, 200)
    }
    if (s.bins !== undefined) {
      if (!Array.isArray(s.bins) || s.bins.length < 1 || s.bins.length > 200) return undefined
      const bins: NonNullable<PlotSpecV1["bins"]> = []
      for (const item of s.bins) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return undefined
        const b = item as Record<string, unknown>
        if (!fin(b.x0) || !fin(b.x1) || b.x0 >= b.x1 || !fin(b.density) || b.density < 0 || !nonNegInt(b.count)) return undefined
        bins.push({ x0: b.x0, x1: b.x1, density: b.density, count: b.count })
      }
      base.bins = bins
    }
    if (s.kde !== undefined) {
      if (!Array.isArray(s.kde) || s.kde.length < 2 || s.kde.length > 300) return undefined
      const kde: NonNullable<PlotSpecV1["kde"]> = []
      for (const item of s.kde) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return undefined
        const k = item as Record<string, unknown>
        if (!fin(k.x) || !fin(k.y) || k.y < 0) return undefined
        kde.push({ x: k.x, y: k.y })
      }
      base.kde = kde
    }
    if (!base.bins && !base.kde) return undefined
    return base
  }

  if (kind === "rdd_binscatter") {
    if (!fin(s.cutoff) || !Array.isArray(s.rdBins) || s.rdBins.length < 1 || s.rdBins.length > 500) return undefined
    const rdBins: NonNullable<PlotSpecV1["rdBins"]> = []
    for (const item of s.rdBins) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return undefined
      const b = item as Record<string, unknown>
      if (!fin(b.x) || !fin(b.y) || (b.side !== "left" && b.side !== "right")) return undefined
      if (b.se !== undefined && (!fin(b.se) || b.se < 0)) return undefined
      if (b.n !== undefined && !nonNegInt(b.n)) return undefined
      rdBins.push({ x: b.x, y: b.y, side: b.side, ...(fin(b.se) ? { se: b.se } : {}), ...(nonNegInt(b.n) ? { n: b.n } : {}) })
    }
    const fitLeft = sanitizeFitCurve(s.fitLeft), fitRight = sanitizeFitCurve(s.fitRight)
    if (fitLeft === null || fitRight === null) return undefined
    if (s.bandwidth !== undefined && (!fin(s.bandwidth) || s.bandwidth <= 0)) return undefined
    if (s.tau !== undefined && !fin(s.tau)) return undefined
    if (s.tauSe !== undefined && (!fin(s.tauSe) || s.tauSe < 0)) return undefined
    base.cutoff = s.cutoff
    base.rdBins = rdBins
    if (fitLeft) base.fitLeft = fitLeft
    if (fitRight) base.fitRight = fitRight
    if (fin(s.bandwidth)) base.bandwidth = s.bandwidth
    if (fin(s.tau)) base.tau = s.tau
    if (fin(s.tauSe)) base.tauSe = s.tauSe
    return base
  }

  if (!Array.isArray(s.periods) || !Array.isArray(s.treated) || !Array.isArray(s.synthetic)) return undefined
  const n = s.periods.length
  if (n < 2 || n > 500 || s.treated.length !== n || s.synthetic.length !== n) return undefined
  if (!s.periods.every(fin) || !s.treated.every(fin) || !s.synthetic.every(fin) || !fin(s.treatPeriod)) return undefined
  if (s.preRmspe !== undefined && (!fin(s.preRmspe) || s.preRmspe < 0)) return undefined
  if (s.postGapMean !== undefined && !fin(s.postGapMean)) return undefined
  base.periods = [...s.periods]
  base.treated = [...s.treated]
  base.synthetic = [...s.synthetic]
  base.treatPeriod = s.treatPeriod
  const treatedLabel = cleanText(s.treatedLabel, 80), syntheticLabel = cleanText(s.syntheticLabel, 80)
  if (treatedLabel) base.treatedLabel = treatedLabel
  if (syntheticLabel) base.syntheticLabel = syntheticLabel
  if (fin(s.preRmspe)) base.preRmspe = s.preRmspe
  if (fin(s.postGapMean)) base.postGapMean = s.postGapMean
  return base
}

export function extractAllTerms(rec: any): ResultTerm[] {
  if (!rec || typeof rec !== "object") return []
  const c = rec.coefficients
  if (!c || !Array.isArray(c.names) || !Array.isArray(c.estimate)) return []
  const estimates = arr(c.estimate), stdErrors = arr(c.std_error), pVals = arr(c.p)
  return c.names.map((rawName: unknown, i: number) => ({
    name: String(rawName).slice(0, 120),
    estimate: num(estimates[i]),
    stdError: num(stdErrors[i]),
    p: num(pVals[i]),
  }))
}

export function readResultAllTerms(w: WorkspacePaths, rel: string): ResultTerm[] | null {
  const doc = readResultDocSafe(w, rel)
  if (!doc) return null
  const all = extractAllTerms(doc)
  return all.length ? all : null
}

/** 仅摘要 save_result 或严格AR-F声明；原始AR-F文本不得先舍入成对象后再验。 */
export function summarize(rec: any, rawText?: string): ResultSummary | null {
  if (rawText !== undefined) {
    try { rec = parseArFResultText(rawText) }
    catch {
      try { rec = JSON.parse(rawText) } catch { return null }
      if (rec?.schema === "killstata_ar_f_result") return null
    }
  }
  if (rec?.schema === "killstata_ar_f_result") {
    try {
      const arF = parseArFResult(rec)
      return { label: null, dependent: null, library: "killstata.ar_f", modelClass: "ArFConfidenceSet", spec: null, vcovType: null, nobs: arF.nobs,
        clusters: { variables: [], counts: {} }, fixedEffects: [], terms: [], termCount: 0, arF }
    } catch { return null }
  }
  if (!rec || typeof rec !== "object" || typeof rec.schema_version !== "number") return null
  const c = rec.coefficients
  if (!c || !Array.isArray(c.names) || !Array.isArray(c.estimate)) return null
  const allTerms = extractAllTerms(rec)
  const terms: ResultTerm[] = allTerms.slice(0, MAX_TERMS)
  const counts: Record<string, number | null> = {}
  for (const [k, v] of Object.entries(rec.clusters?.counts ?? {}).slice(0, 4)) counts[String(k).slice(0, 80)] = num(v)
  const keyStats: { label: string; value: string }[] = []
  if (Array.isArray(rec.extra?.key_stats)) {
    for (const item of rec.extra.key_stats) {
      if (keyStats.length >= 4) break
      if (!item || typeof item !== "object") continue
      const label = str((item as any).label)?.slice(0, 80)
      const value = str((item as any).value)?.slice(0, 120)
      if (label && value) keyStats.push({ label, value })
    }
  }
  const label = str(rec.label)
  const plotSpec = rec.extra?.plot_spec !== undefined
    ? sanitizePlotSpec(rec.extra.plot_spec)
    : inferEventStudyPlotSpec(allTerms, label)
  return {
    label, dependent: str(rec.dependent), library: str(rec.library), modelClass: str(rec.model_class), spec: str(rec.spec),
    vcovType: str(rec.vcov?.type), nobs: num(rec.nobs),
    clusters: { variables: arr(rec.clusters?.variables).map(String).slice(0, 4), counts },
    fixedEffects: arr(rec.fixed_effects).map(String).slice(0, 8), terms, termCount: allTerms.length,
    ...(keyStats.length ? { keyStats } : {}),
    ...(plotSpec ? { plotSpec } : {}),
  }
}

/** 回合开始时的输出目录快照：路径 → 修改时间与大小。扫描时只认快照之后新出现或改动过的文件。 */
export type OutputSnapshot = Map<string, string>
const stamp = (st: { mtimeMs: number; size: number }) => `${st.mtimeMs}:${st.size}`
export function snapshotOutputs(w: WorkspacePaths): OutputSnapshot {
  const snap: OutputSnapshot = new Map()
  if (!existsSync(w.outputs)) return snap
  for (const full of candidates(realpathSync(w.outputs))) { try { snap.set(full, stamp(lstatSync(full))) } catch { /* 已删除 */ } }
  return snap
}

/** 输出目录下（不跟随符号链接）不超过大小上限的 .json 文件。 */
function candidates(root: string): string[] {
  const out: string[] = []; let seen = 0
  const walk = (dir: string, depth: number) => {
    let entries: string[]; try { entries = readdirSync(dir) } catch { return }
    for (const n of entries) {
      if (++seen > MAX_FILES) return
      const full = path.join(dir, n); let st; try { st = lstatSync(full) } catch { continue }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) { if (depth < MAX_DEPTH && !n.startsWith(".")) walk(full, depth + 1); continue }
      if (st.isFile() && n.toLowerCase().endsWith(".json") && st.size <= MAX_RESULT_BYTES) out.push(full)
    }
  }
  walk(root, 0); return out
}

/**
 * 扫描本回合新写出或改写的结果文件（与回合开始时的快照比较）；新的或内容变化的才返回并记入 results.json。
 * 同一线程同一路径只保留最新一份。
 */
/** by：本次扫描由哪条命令完成触发，及它的运行时间窗；文件修改时间落在窗内才把结果归属给它。 */
export function scanResults(w: WorkspacePaths, threadId: string, turnId: string, before: OutputSnapshot, by?: { itemId: string; startedAt: number; endedAt: number }): SavedResult[] {
  if (!existsSync(w.outputs)) return []
  const root = realpathSync(w.outputs); const all = listResults(w); const fresh: SavedResult[] = []
  for (const full of candidates(root)) {
    try { if (before.get(full) === stamp(lstatSync(full))) continue } catch { continue }
    let real: string; try { real = realpathSync(full) } catch { continue }
    if (!real.startsWith(root + path.sep)) continue
    let text: string; try { text = readFileSync(real, "utf8") } catch { continue }
    if (text.length > MAX_RESULT_BYTES) continue
    const summary = summarize(undefined, text); if (!summary) continue
    const rel = path.relative(root, real).split(path.sep).join("/")
    const id = createHash("sha256").update(threadId + "\0" + rel + "\0" + text).digest("hex").slice(0, 16)
    if (all.some((r) => r.id === id)) continue
    const modifiedAt = lstatSync(real).mtimeMs
    const r: SavedResult = { id, threadId, turnId, path: rel, modifiedAt, summary, ...(by && modifiedAt >= by.startedAt - 1000 && modifiedAt <= by.endedAt + 1000 ? { itemId: by.itemId } : {}) }
    const i = all.findIndex((x) => x.threadId === threadId && x.path === rel)
    if (i >= 0) all.splice(i, 1)
    all.push(r); fresh.push(r)
  }
  if (fresh.length) save(w, all.slice(-500))
  return fresh
}
