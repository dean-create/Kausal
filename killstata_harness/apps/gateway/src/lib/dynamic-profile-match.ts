import type { DataProfile, MainSpec, ResultSummary } from "../../../../packages/contract/src/index"

const DATA_FILE_TOKEN_RE = /[\w\u4e00-\u9fff.-]+\.(?:csv|tsv|xlsx|xlsm|xls|dta|sav|zsav|parquet|pq)/gi
const IDENT_TOKEN_RE = /[A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*/g
const ASCII_IDENT_RE = /^[A-Za-z_]\w*$/
const FORMULA_OP_RE = /[*:+()~=/]/
const ASCII_IDENT_EDGE_RE = /[a-z0-9_.-]/i

export function collectFormulaTokens(raws: Array<string | null | undefined>, normalize: (s: string) => string): Set<string> {
  const out = new Set<string>()
  for (const raw of raws) {
    if (!raw) continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    const extracted: string[] = []
    for (const m of trimmed.matchAll(IDENT_TOKEN_RE)) {
      const tok = m[0]
      const idx = m.index ?? 0
      const end = idx + tok.length
      let k = end
      while (k < trimmed.length && /\s/.test(trimmed[k]!)) k++
      const next = trimmed[k]
      // 仅跳过纯 ASCII 函数调用名（如 i(、C(、log(、np.log(）与关键字参数名（如 ref=-1），保留中文带单位列名如 人均GDP(元)
      if (next === "(" && ASCII_IDENT_RE.test(tok)) continue
      if (next === "=" && trimmed[k + 1] !== "=") continue
      if (next === "." && ASCII_IDENT_RE.test(tok) && trimmed[k + 1] && /[A-Za-z_]/.test(trimmed[k + 1]!)) continue
      extracted.push(tok.toLowerCase())
    }
    if (!FORMULA_OP_RE.test(trimmed) || extracted.length === 0) {
      const b = normalize(trimmed)
      if (b) out.add(b)
    }
    for (const tok of extracted) out.add(tok)
  }
  return out
}

type Span = { start: number; end: number }

function matchProfilesByFilename(
  text: string,
  allProfiles: Array<{ inputName: string; profile: DataProfile }>,
  allInputNames?: string[],
): { matched: Array<{ inputName: string; profile: DataProfile }>; hasUnmatchedFile: boolean } {
  if (!text) return { matched: [], hasUnmatchedFile: false }

  const profileByLower = new Map<string, { inputName: string; profile: DataProfile }>()
  for (const p of allProfiles) {
    const key = p.inputName.trim().toLowerCase()
    if (key && !profileByLower.has(key)) profileByLower.set(key, p)
  }
  const candidates: Array<{ needle: string; entry: { inputName: string; profile: DataProfile } | null }> = []
  const seenNeedles = new Set<string>()
  for (const [needle, entry] of profileByLower) {
    seenNeedles.add(needle)
    candidates.push({ needle, entry })
  }
  for (const raw of allInputNames ?? []) {
    const needle = raw.trim().toLowerCase()
    if (needle && !seenNeedles.has(needle)) {
      seenNeedles.add(needle)
      candidates.push({ needle, entry: null })
    }
  }
  candidates.sort((a, b) => b.needle.length - a.needle.length)

  const covered: Span[] = []
  const matched: Array<{ inputName: string; profile: DataProfile }> = []
  let hasUnmatchedKnown = false

  for (const cand of candidates) {
    const { needle, entry } = cand
    let pos = 0
    let hit = false
    while ((pos = text.indexOf(needle, pos)) !== -1) {
      const end = pos + needle.length
      const prev = pos > 0 ? text[pos - 1]! : ""
      const next = end < text.length ? text[end]! : ""
      const asciiEdgeBad = (prev && ASCII_IDENT_EDGE_RE.test(prev)) || (next && ASCII_IDENT_EDGE_RE.test(next))
      const insideCovered = covered.some((s) => pos < s.end && end > s.start)
      if (!asciiEdgeBad && !insideCovered) {
        covered.push({ start: pos, end })
        hit = true
        pos = end
        continue
      }
      pos += 1
    }
    if (hit) {
      if (entry) matched.push(entry)
      else hasUnmatchedKnown = true
    }
  }

  let masked = text
  if (covered.length > 0) {
    const chars = text.split("")
    for (const s of covered) {
      for (let i = s.start; i < s.end; i++) chars[i] = " "
    }
    masked = chars.join("")
  }
  DATA_FILE_TOKEN_RE.lastIndex = 0
  const hasUnmatchedFile = hasUnmatchedKnown || DATA_FILE_TOKEN_RE.test(masked)
  return { matched, hasUnmatchedFile }
}

function profileKnownColumns(p: DataProfile, normalize: (s: string) => string): Set<string> {
  const t = p.dynamicTraits
  const names = [
    ...(p.columns ?? []).map((c) => c?.name),
    t?.staggeredTreatment?.treatmentColumn,
    t?.staggeredTreatment?.entityColumn,
    t?.staggeredTreatment?.timeColumn,
    ...(t?.clusterCandidates ?? []).map((c) => c?.column),
    ...(t?.dependentCandidates ?? []).map((d) => d?.column),
    ...(t?.collinearPairs ?? []).flatMap((x) => [x?.colA, x?.colB]),
  ]
  return new Set(names.filter((x): x is string => Boolean(x)).map((x) => normalize(x)))
}

export function selectActiveDataProfiles(input: {
  allProfiles: Array<{ inputName: string; profile: DataProfile }>
  spec?: MainSpec | null
  results?: ResultSummary[]
  promptLower: string
  inputFileCount?: number
  inputNames?: string[]
  normalize: (s: string) => string
}): Array<{ inputName: string; profile: DataProfile }> {
  const { allProfiles, spec, results, promptLower, inputFileCount, inputNames, normalize } = input
  if (!allProfiles.length) return []

  const sampleText = String(spec?.sample ?? "").toLowerCase()
  const bySample = matchProfilesByFilename(sampleText, allProfiles, inputNames)
  if (bySample.matched.length > 0) return bySample.matched

  const byPrompt = matchProfilesByFilename(promptLower, allProfiles, inputNames)
  if (byPrompt.matched.length > 0) return byPrompt.matched

  const rawRefFields = [
    spec?.dependent,
    ...(spec?.explanatory ?? []),
    ...(spec?.controls ?? []),
    ...(spec?.fixedEffects ?? []),
    ...(spec?.clusterBy ?? []),
    ...(results ?? []).flatMap((r) => [
      r.dependent,
      ...r.terms.map((t) => t.name),
      ...r.clusters.variables.filter((v) => !v.startsWith("(")),
    ]),
  ]
  const refCols = collectFormulaTokens(rawRefFields, normalize)
  const rawExactCols = new Set(
    rawRefFields.filter((x): x is string => Boolean(x?.trim())).map((x) => normalize(x)),
  )
  const hasExplicitOtherFile = bySample.hasUnmatchedFile || byPrompt.hasUnmatchedFile
  if (!refCols.size && !rawExactCols.size && !hasExplicitOtherFile) return allProfiles

  const scored = allProfiles.map((entry) => {
    const known = profileKnownColumns(entry.profile, normalize)
    let hits = 0
    for (const tok of refCols) if (known.has(tok)) hits++
    for (const exact of rawExactCols) if (!refCols.has(exact) && known.has(exact)) hits++
    return { entry, hits, knownCount: known.size }
  })
  const positive = scored.filter((s) => s.hits > 0).map((s) => s.entry)
  if (positive.length > 0) return positive
  if (hasExplicitOtherFile) return []

  // 单文件工作区允许派生/中英重命名变量，绝不因 0 列重合静默丢弃唯一数据表的动态验证器
  const knownFileCount = Math.max(allProfiles.length, inputFileCount ?? 0, inputNames?.length ?? 0)
  if (knownFileCount > 1 && Math.max(refCols.size, rawExactCols.size) >= 3) {
    return scored.filter((s) => s.knownCount < 3).map((s) => s.entry)
  }
  return allProfiles
}
