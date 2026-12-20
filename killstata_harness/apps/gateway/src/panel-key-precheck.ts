// 标准模式回归前面板重复键轻量预检：优先 0ms 复用就绪 DataProfile，缺失时只读调用 panel_key_check.py。
// 绝不修改原始数据，绝不静默去重；仅在确有重复键时把处理选择权交还给用户。
import { existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs"
import path from "node:path"
import type { DataProfile, DataProfileValue, InteractionQuestion, MainSpec } from "../../../packages/contract/src"
import { paths } from "./config"

export const PANEL_KEY_ALERT_LABEL = "⚠️ 面板重复键预警"
export const PANEL_KEY_KEEP_LABEL = "保留重复行并继续"
export const PANEL_KEY_DEDUP_LABEL = "显式去重并记录样本流"
export const PANEL_KEY_PAUSE_LABEL = "暂不估计，先排查重复数据"

export type PanelKeyProfileInput = DataProfile | { inputName: string; profile: DataProfile }
export type PanelKeyCandidate = { entityCol: string; timeCol: string; matchedInput?: string }
export type PanelKeyExample = { entity: string; time: string; count: number }
export type PanelKeyCheckResult = {
  checked: true; inputName: string; keyColumns: [string, string]
  totalRows: number; duplicateRows: number; duplicateGroups: number; nullKeyRows: number
  examples: PanelKeyExample[]
}
export type PanelKeyPrecheckExec = (cmd: string[], cwd: string, timeoutMs: number) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>
export type PanelKeyPrecheckOptions = {
  spec: MainSpec; inputsDir: string; reproDir: string; profiles: readonly PanelKeyProfileInput[]
  exec: PanelKeyPrecheckExec; pythonBin?: string; timeoutMs?: number
}
export type PanelKeyDecision = { action: "none" | "keep" | "dedup" | "pause"; note?: string; feedback?: string }

const TABULAR_EXTS = new Set([".csv", ".tsv", ".xlsx", ".xlsm", ".xls", ".dta", ".sav", ".zsav", ".parquet", ".pq"])
const TIME_COL_RE = /^(?:year|yr|period|quarter|month|date|time|t|fyear|accper|年份|年度|时间|时期|期数|季度|月份)$/i
const PANEL_METHOD_RE = /\b(?:panel|did|diff[- ]?in[- ]?diff|fe|feols|twfe|event(?:[-_\s]?study)?|fixed[-_\s]?effects?|xtreg|reghdfe|csdid|sunab)\b|面板|固定效应|双重差分|事件研究/i
const FORMULA_OP_RE = /[#:*+~^]|^[A-Za-z_]\w*\s*\(/
const PURE_MACRO_FE_RE = /^(?:industry|ind_id|ind_code|indcd|sic|naics|sector|region|area|zone|行业|行业代码|地区|区域)$/i
const FINE_UNIT_RE = /(?:^|_)(?:firm|company|corp|stkcd|stock|code|id|unit|entity|person|indiv(?:idual)?|worker|student|patient|household|hh|bank|store|county|city|gvkey|permno|cusip|cik)(?:$|_|\d)|企业|公司|股票|证券|个体|住户|县|市|代码/i
const CAMEL_UNIT_RE = /[a-z](?:Id|Code)$/
const BROAD_UNIT_RE = /(?:^|_)(?:province|prov|state|country|nation|prefecture|district)(?:$|_|\d)|省|州|国家/i
const CTRL_RE = /[\x00-\x1f\x7f]/g
const MAX_EXAMPLE_CHARS = 48
const DEFAULT_TIMEOUT_MS = 15_000

type NormalizedProfile = { inputName?: string; profile: DataProfile }
const normalizeProfiles = (profiles: readonly PanelKeyProfileInput[]): NormalizedProfile[] =>
  profiles.map((item) => ("profile" in item ? { inputName: item.inputName, profile: item.profile } : { profile: item }))
const isFineUnitCol = (col: string): boolean => !PURE_MACRO_FE_RE.test(col) && (FINE_UNIT_RE.test(col) || CAMEL_UNIT_RE.test(col))
const isBroadUnitCol = (col: string): boolean => !PURE_MACRO_FE_RE.test(col) && BROAD_UNIT_RE.test(col)
const cleanStr = (raw: string): string => raw.replace(CTRL_RE, "").slice(0, MAX_EXAMPLE_CHARS)
const isSafeInputName = (name: string): boolean =>
  Boolean(name) && !name.startsWith(".") && !name.includes("/") && !name.includes("\\") && !name.includes("\0")

function cleanColumns(raw: readonly string[] | undefined): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw ?? []) {
    const col = item.trim()
    if (!col || seen.has(col) || FORMULA_OP_RE.test(col)) continue
    seen.add(col)
    out.push(col)
  }
  return out
}

function profileHasCols(profile: DataProfile, cols: readonly string[]): boolean {
  const names = new Set((profile.columns ?? []).map((c) => c.name))
  return cols.every((c) => names.has(c))
}

function profileHasKeyPair(profile: DataProfile, colA: string, colB: string): boolean {
  return (profile.keyCandidates ?? []).some((k) => k.columns.length === 2 && k.columns.includes(colA) && k.columns.includes(colB))
}

function matchProfileInputName(spec: MainSpec, entityCol: string, timeCol: string, profiles: readonly NormalizedProfile[]): string | undefined {
  const withBoth = profiles.filter((p) => profileHasCols(p.profile, [entityCol, timeCol]))
  if (withBoth.length === 0) return undefined
  const sampleLower = (spec.sample ?? "").toLowerCase()
  const bySample = withBoth
    .filter((p) => p.inputName && sampleLower.includes(p.inputName.toLowerCase()))
    .sort((a, b) => (b.inputName?.length ?? 0) - (a.inputName?.length ?? 0))
  if (bySample.length > 0) return bySample[0]!.inputName
  return withBoth.length === 1 ? withBoth[0]!.inputName : undefined
}

/** 保守启发式：仅在明确呈现面板（实体 × 时间）结构时返回候选主键对，截面或歧义设定一律返回 null。 */
export function inferPanelKeyCandidate(spec: MainSpec, profiles: readonly PanelKeyProfileInput[] = []): PanelKeyCandidate | null {
  const normalized = normalizeProfiles(profiles)
  const feCols = cleanColumns(spec.fixedEffects)
  const clusterCols = cleanColumns(spec.clusterBy)
  const extraCluster = clusterCols.filter((c) => !feCols.includes(c))

  let pool: string[]
  if (feCols.length >= 2) {
    pool = feCols
  } else if (feCols.length === 1 && extraCluster.length >= 1) {
    const extraMethod = typeof (spec as { method?: unknown }).method === "string" ? (spec as { method?: string }).method! : ""
    const methodText = [extraMethod, spec.identification, spec.estimand ?? "", spec.inference, spec.sample].filter(Boolean).join(" ")
    if (!PANEL_METHOD_RE.test(methodText)) return null
    pool = [...feCols, ...extraCluster]
  } else {
    return null
  }

  const profileTimeCols = new Set<string>()
  for (const { profile } of normalized) {
    for (const tc of profile.timeCoverage ?? []) {
      if (tc?.column) profileTimeCols.add(tc.column)
    }
  }

  const timeCols = pool.filter((col) => profileTimeCols.has(col) || TIME_COL_RE.test(col))
  if (timeCols.length !== 1) return null
  const timeCol = timeCols[0]!
  const nonTimeCols = pool.filter((c) => c !== timeCol)
  if (nonTimeCols.length === 0) return null

  let entityCol: string | null = null
  if (nonTimeCols.length === 1) {
    const sole = nonTimeCols[0]!
    if (PURE_MACRO_FE_RE.test(sole)) {
      const explicitPair = normalized.some(({ profile }) => profileHasKeyPair(profile, sole, timeCol))
      const finerCluster = extraCluster.filter((c) => c !== timeCol && isFineUnitCol(c))
      if (explicitPair) {
        entityCol = sole
      } else if (finerCluster.length === 1) {
        entityCol = finerCluster[0]!
      } else {
        return null
      }
    } else {
      entityCol = sole
    }
  } else {
    const keyMatched = nonTimeCols.filter((c) => normalized.some(({ profile }) => profileHasKeyPair(profile, c, timeCol)))
    if (keyMatched.length === 1) {
      entityCol = keyMatched[0]!
    } else {
      const fineMatched = nonTimeCols.filter(isFineUnitCol)
      if (fineMatched.length === 1) entityCol = fineMatched[0]!
      else if (fineMatched.length === 0) {
        const broadMatched = nonTimeCols.filter(isBroadUnitCol)
        if (broadMatched.length === 1) entityCol = broadMatched[0]!
      }
    }
  }

  if (!entityCol || entityCol === timeCol) return null
  const matchedInput = matchProfileInputName(spec, entityCol, timeCol, normalized)
  return matchedInput ? { entityCol, timeCol, matchedInput } : { entityCol, timeCol }
}

function formatProfileValue(val: DataProfileValue): string {
  if (val.value === null) return ""
  return cleanStr(String(val.value))
}

/** 0ms 快速路径：直接复用全表 DataProfile.keyCandidates 中的唯一性统计，无需启动 Python。 */
export function checkPanelKeyFromProfiles(
  candidate: PanelKeyCandidate,
  profiles: readonly PanelKeyProfileInput[],
): PanelKeyCheckResult | null {
  const normalized = normalizeProfiles(profiles)
  let matches = normalized.filter(
    ({ profile }) => profile.scope?.kind === "full" && profileHasCols(profile, [candidate.entityCol, candidate.timeCol]),
  )
  if (candidate.matchedInput) {
    const named = matches.filter((m) => m.inputName === candidate.matchedInput)
    if (named.length > 0) matches = named
  }
  if (matches.length !== 1) return null

  const entry = matches[0]!
  const keyInfo = (entry.profile.keyCandidates ?? []).find(
    (k) => k.columns.length === 2 && k.columns.includes(candidate.entityCol) && k.columns.includes(candidate.timeCol),
  )
  if (!keyInfo) return null
  // data_profile.py 的 duplicated(keep=False) 会把 >=2 个全空键行计入 duplicateRows；存在多行空键时退回独立 CLI 精确拆分。
  if (keyInfo.nullKeyRows >= 2 && keyInfo.duplicateRows > 0) return null

  const duplicateRows = keyInfo.duplicateRows
  const duplicateGroups = duplicateRows > 0 ? Math.max(1, duplicateRows - keyInfo.duplicateExcessRows) : 0
  // data_profile.py 仅保留前 5 条重复样本行；多组重复且样本截断时退回独立 CLI 计算精确 Top-3 计数，避免渲染失真 ×N。
  if (duplicateRows > 0 && duplicateGroups > 1 && duplicateRows > (keyInfo.examples?.length ?? 0)) return null
  const entityIdx = keyInfo.columns.indexOf(candidate.entityCol)
  const timeIdx = keyInfo.columns.indexOf(candidate.timeCol)

  const examples: PanelKeyExample[] = []
  if (duplicateRows > 0 && entityIdx >= 0 && timeIdx >= 0) {
    const counts = new Map<string, PanelKeyExample>()
    for (const ex of keyInfo.examples ?? []) {
      const eVal = ex.values?.[entityIdx]
      const tVal = ex.values?.[timeIdx]
      if (!eVal || !tVal || eVal.type === "missing" || tVal.type === "missing") continue
      const entity = formatProfileValue(eVal)
      const time = formatProfileValue(tVal)
      const key = `${entity}\0${time}`
      const existing = counts.get(key)
      if (existing) existing.count += 1
      else counts.set(key, { entity, time, count: 1 })
    }
    const list = [...counts.values()]
    if (duplicateGroups === 1 && list.length === 1) list[0]!.count = duplicateRows
    list.sort((a, b) => (b.count - a.count) || a.entity.localeCompare(b.entity) || a.time.localeCompare(b.time))
    examples.push(...list.slice(0, 3))
  }

  return {
    checked: true,
    inputName: entry.inputName ?? candidate.matchedInput ?? "",
    keyColumns: [candidate.entityCol, candidate.timeCol],
    totalRows: entry.profile.table.rows,
    duplicateRows,
    duplicateGroups,
    nullKeyRows: keyInfo.nullKeyRows,
    examples,
  }
}

function isRegularNonSymlinkFile(fullPath: string): boolean {
  try {
    const st = lstatSync(fullPath)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

function parsePanelKeyCheckResult(raw: unknown): PanelKeyCheckResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (r.checked !== true || typeof r.inputName !== "string" || !Array.isArray(r.keyColumns) || r.keyColumns.length !== 2) return null
  const [entityCol, timeCol] = r.keyColumns
  if (typeof entityCol !== "string" || !entityCol || typeof timeCol !== "string" || !timeCol) return null
  const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
  if (!isNonNegInt(r.totalRows) || !isNonNegInt(r.duplicateRows) || !isNonNegInt(r.duplicateGroups) || !isNonNegInt(r.nullKeyRows)) return null
  const examples: PanelKeyExample[] = []
  if (Array.isArray(r.examples)) {
    for (const item of r.examples.slice(0, 3)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue
      const ex = item as Record<string, unknown>
      if (typeof ex.entity === "string" && typeof ex.time === "string" && isNonNegInt(ex.count) && ex.count > 0) {
        examples.push({ entity: cleanStr(ex.entity), time: cleanStr(ex.time), count: ex.count })
      }
    }
  }
  return { checked: true, inputName: r.inputName, keyColumns: [entityCol, timeCol], totalRows: r.totalRows, duplicateRows: r.duplicateRows, duplicateGroups: r.duplicateGroups, nullKeyRows: r.nullKeyRows, examples }
}

/** 在标准模式研究主规格确认前执行面板重复键检查；受管模式自动跳过，任意异常均 fail-open 返回 null。 */
export async function runPanelKeyPrecheck(opts: PanelKeyPrecheckOptions): Promise<PanelKeyCheckResult | null> {
  if (opts.spec.execution) return null
  const candidate = inferPanelKeyCandidate(opts.spec, opts.profiles)
  if (!candidate) return null

  const fast = checkPanelKeyFromProfiles(candidate, opts.profiles)
  if (fast) return fast

  try {
    if (!existsSync(opts.inputsDir)) return null
    let matchedFile: string | undefined
    if (candidate.matchedInput && isSafeInputName(candidate.matchedInput) && isRegularNonSymlinkFile(path.join(opts.inputsDir, candidate.matchedInput))) {
      matchedFile = candidate.matchedInput
    }
    if (!matchedFile) {
      const tabularFiles = readdirSync(opts.inputsDir)
        .filter((name) => isSafeInputName(name) && TABULAR_EXTS.has(path.extname(name).toLowerCase()) && isRegularNonSymlinkFile(path.join(opts.inputsDir, name)))
        .sort((a, b) => b.length - a.length)
      if (tabularFiles.length === 0) return null
      const sampleLower = (opts.spec.sample ?? "").toLowerCase()
      matchedFile = tabularFiles.find((name) => sampleLower.includes(name.toLowerCase()))
    }

    mkdirSync(opts.reproDir, { recursive: true })
    const srcArgs = matchedFile ? ["--input", path.join(opts.inputsDir, matchedFile)] : ["--inputs-dir", opts.inputsDir]
    const cmd = [opts.pythonBin ?? paths.python, "-P", "-m", "killstata_econometrics_engine.panel_key_check", ...srcArgs, "--entity-col", candidate.entityCol, "--time-col", candidate.timeCol]
    const run = await opts.exec(cmd, opts.reproDir, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    if (run.exitCode !== 0 || !run.stdout.trim()) return null
    return parsePanelKeyCheckResult(JSON.parse(run.stdout))
  } catch {
    return null
  }
}

function formatExamplesInline(examples: readonly PanelKeyExample[]): string {
  if (examples.length === 0) return ""
  const rendered = examples.slice(0, 3).map((ex) => (ex.count > 1 ? `${ex.entity}/${ex.time}×${ex.count}` : `${ex.entity}/${ex.time}`))
  return `，如 ${rendered.join("、")}`
}

export function formatPanelKeyAlertRow(check: PanelKeyCheckResult): { label: string; value: string } {
  const [entityCol, timeCol] = check.keyColumns
  const exInline = formatExamplesInline(check.examples)
  const nullNote = check.nullKeyRows > 0 ? `，另有 ${check.nullKeyRows} 行主键缺失` : ""
  return {
    label: PANEL_KEY_ALERT_LABEL,
    value: `按 ${entityCol} × ${timeCol} 检查共发现 ${check.duplicateRows} 行重复键（${check.duplicateGroups} 组${exInline}）${nullNote}。请确认重复键处理口径，绝不静默删行。`,
  }
}

export function buildPanelKeyPolicyQuestion(check: PanelKeyCheckResult): InteractionQuestion {
  const [entityCol, timeCol] = check.keyColumns
  const exInline = formatExamplesInline(check.examples)
  return {
    id: "panel_key_policy",
    header: "重复键处理",
    question: `按 ${entityCol} × ${timeCol} 检查发现 ${check.duplicateRows} 行重复键（${check.duplicateGroups} 组${exInline}），请选择处理方式：`,
    isOther: false,
    options: [
      { label: PANEL_KEY_KEEP_LABEL, description: "确认数据属多维/非唯一层级（如企业-产品-年），保留全部重复行不删行" },
      { label: PANEL_KEY_DEDUP_LABEL, description: "要求脚本写明去重规则并记入样本流，绝不静默丢行" },
      { label: PANEL_KEY_PAUSE_LABEL, description: "暂停回归，先由 AI 检查重复观测来源后再定规格" },
    ],
  }
}

export function resolvePanelKeyDecision(check: PanelKeyCheckResult | null, answers: Record<string, string[]>): PanelKeyDecision {
  if (!check || check.duplicateRows <= 0) return { action: "none" }
  const choice = (Object.hasOwn(answers, "panel_key_policy") ? answers.panel_key_policy?.[0] ?? "" : "").trim()
  const [entityCol, timeCol] = check.keyColumns
  const summary = `${entityCol} × ${timeCol}，共 ${check.duplicateRows} 行 / ${check.duplicateGroups} 组`

  if (choice === PANEL_KEY_PAUSE_LABEL) {
    return { action: "pause", feedback: "发现面板主键重复，用户选择暂不估计、先排查重复数据。请先检查重复观测的分布与原因并向用户汇报，确认处理口径后再提交 research_spec。" }
  }
  if (choice === PANEL_KEY_KEEP_LABEL) {
    return { action: "keep", note: `用户已确认面板重复键（${summary}）属多维/非唯一层级数据，保留全部重复行继续估计，禁止静默调用 drop_duplicates()。` }
  }
  if (choice === PANEL_KEY_DEDUP_LABEL) {
    return { action: "dedup", note: `用户要求对面板重复键（${summary}）执行显式去重：脚本必须写明确定性去重规则（如排序依据与保留策略）并通过 SampleFlow 记录删行数，禁止静默删行。` }
  }
  return { action: "none" }
}
