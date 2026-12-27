import type { PlotPoint, PlotRefLine } from "../components/PlotStudio"

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/g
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

function cleanTermLabel(name: string): string {
  return name.length >= 2 && name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1) : name
}

/** 识别事件研究相对时期写法（含 pyfixest `rel_time::-4.0`、patsy `C(rel_time)[T.-4.0]`、`event_10`/`rel_es::-5`/`pre_3`/`post_2`/`evt_m4`/`current` 等）。 */
export function parseEventPeriod(rawName: string): number | undefined {
  const label = cleanTermLabel(rawName.replace(CONTROL_CHAR_RE, " ")).trim().slice(0, 120)
  if (!label) return undefined
  const m =
    EVENT_PATSY_RE.exec(label)
    ?? EVENT_DOUBLE_COLON_RE.exec(label)
    ?? EVENT_BRACKET_RE.exec(label)
  if (m?.[1]) {
    const n = Number(m[1].replace("\u2212", "-"))
    return Number.isFinite(n) && Math.abs(n) <= MAX_PARSED_PERIOD_ABS ? n : undefined
  }
  const mp = EVENT_MP_RE.exec(label)
  if (mp?.[1] && mp[2]) {
    const n = Number(mp[2])
    if (Number.isFinite(n) && n <= MAX_NAMED_EVENT_OFFSET) return mp[1].toLowerCase() === "m" ? (n === 0 ? 0 : -n) : n
  }
  const simple = EVENT_SIMPLE_RE.exec(label)
  if (simple?.[1]) {
    const n = Number(simple[1].replace("\u2212", "-"))
    return Number.isFinite(n) && Math.abs(n) <= MAX_PARSED_PERIOD_ABS ? n : undefined
  }
  const pre = EVENT_PRE_RE.exec(label)
  if (pre?.[1]) {
    const n = Number(pre[1])
    if (Number.isFinite(n) && n <= MAX_NAMED_EVENT_OFFSET) return n === 0 ? 0 : -n
  }
  const post = EVENT_POST_RE.exec(label)
  if (post?.[1]) {
    const n = Number(post[1])
    if (Number.isFinite(n) && n <= MAX_NAMED_EVENT_OFFSET) return n
  }
  if (EVENT_CURRENT_RE.test(label)) return 0
  return undefined
}

/** 将回归项转为 PlotStudio 绘点：只要存在 >=2 个不同事件期即保留其 period，不被单个控制变量清空。 */
export function toPlotPoints(terms: ReadonlyArray<{ name: string; est: number; se: number }>): PlotPoint[] {
  const parsed: PlotPoint[] = terms.map((t) => {
    const label = cleanTermLabel(t.name)
    const period = parseEventPeriod(label)
    return {
      label,
      estimate: t.est,
      se: Math.max(0, t.se),
      ...(period !== undefined ? { period } : {}),
      ...(t.se === 0 && t.est === 0 ? { isRef: true } : {}),
    }
  })
  const distinctPeriods = new Set(parsed.map((p) => p.period).filter((p): p is number => p !== undefined))
  return distinctPeriods.size >= 2 ? parsed : parsed.map(({ period: _p, ...rest }) => rest)
}

export type PlotTick = { ratio: number; value: number }

export type ScaledPlotDomain = {
  scale: number
  sMin: number
  sMax: number
  sSpan: number
  span: number
  toRatio: (v: number) => number
  ticks: (count?: number) => PlotTick[]
}

/** 计算归一化值域，彻底防止超大 SE 或跨数量级极值相减溢出为 Infinity / NaN。 */
export function computeScaledPlotDomain(
  points: readonly PlotPoint[],
  zMax: number,
  refLine: PlotRefLine,
  refValue: number,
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
      if (Number.isFinite(lo) && Number.isFinite(hi)) {
        vals.push(lo, hi)
      }
    }
  }
  const rawMin = vals.length ? Math.min(...vals) : -1
  const rawMax = vals.length ? Math.max(...vals) : 1
  const maxAbs = Math.max(Math.abs(rawMin), Math.abs(rawMax))
  const scale = Number.isFinite(maxAbs) && maxAbs > 0 ? maxAbs : 1
  const nMin = rawMin / scale
  const nMax = rawMax / scale
  const nSpan = nMax - nMin
  const pad = !Number.isFinite(nSpan) || nSpan < 1e-12 ? 1 : nSpan * 0.14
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
        const value = Number.isFinite(raw) ? raw : Math.sign(sVal) * Number.MAX_VALUE
        return { ratio, value }
      })
    },
  }
}

/** 过滤有效绘点：排除 NaN/Inf、负 SE 或 99% CI 溢出的畸形点，事件研究模式自动按期排序。 */
export function selectValidPlotPoints(points: readonly PlotPoint[], zMax: number): { validPoints: PlotPoint[]; isEventStudy: boolean } {
  const clean = points.filter((p) => {
    if (!Number.isFinite(p.estimate) || !Number.isFinite(p.se) || p.se < 0) return false
    if (p.isRef) return true
    const half = p.se * zMax
    return Number.isFinite(half) && Number.isFinite(p.estimate - half) && Number.isFinite(p.estimate + half)
  })
  const eventOnly = clean.filter((p) => typeof p.period === "number" && Number.isFinite(p.period))
  const distinctPeriods = new Set(eventOnly.map((p) => p.period!))
  if (distinctPeriods.size >= 2) {
    return { validPoints: [...eventOnly].sort((a, b) => (a.period ?? 0) - (b.period ?? 0)), isEventStudy: true }
  }
  return { validPoints: clean, isEventStudy: false }
}
