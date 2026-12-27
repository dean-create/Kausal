// 确定性识别假设警报解析器：只根据诊断 JSON 中的有限数值统计量判定，不猜测、不拒绝交付，可复现不等于因果成立。
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import type { Delivery, IdentificationCaveat, MethodDiagnosticSummary } from "../../../packages/contract/src"
import { resolveOutput, snapshotFile } from "./delivery"
import type { WorkspacePaths } from "./workspaces"

const MAX_DIAG_BYTES = 4 * 1024 * 1024

const CAVEAT_LABELS: Record<IdentificationCaveat["code"], string> = {
  pretrend_rejected: "平行趋势未通过",
  weak_iv: "弱工具变量",
  overid_rejected: "过度识别检验未通过",
  rdd_manipulation: "断点密度操纵风险",
  dynamic_panel_ar2: "AR(2) 序列相关",
  dynamic_panel_overfit: "Hansen J 过度拟合风险",
  psm_imbalance: "协变量不平衡",
}

export function caveatShortLabel(caveat: Pick<IdentificationCaveat, "code">): string {
  return CAVEAT_LABELS[caveat.code]
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function finiteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null
}

function fmtMetric(v: number): string {
  if (v === 0) return "0"
  if (Math.abs(v) < 0.0001) return v.toExponential(2)
  return Number(v.toFixed(4)).toString()
}

function readDotPath(doc: Record<string, unknown>, dotPath: string): unknown {
  let cur: unknown = doc
  for (const seg of dotPath.split(".")) {
    if (!isPlainObject(cur) || !Object.hasOwn(cur, seg)) return undefined
    cur = cur[seg]
  }
  return cur
}

function firstFiniteInRange(
  doc: Record<string, unknown>,
  paths: readonly string[],
  min: number,
  max = Number.POSITIVE_INFINITY,
): { metric: string; value: number } | null {
  for (const metric of paths) {
    const val = finiteNumber(readDotPath(doc, metric))
    if (val !== null && val >= min && val <= max) return { metric, value: val }
  }
  return null
}

const INTERCEPT_RE = /^(?:intercept|const|_cons|\(intercept\))$/i
const BARE_NEG_INT_RE = /^[-−](\d+)$/
const T_MINUS_RE = /(?:^|[^a-z0-9_])t\s*_?\s*[-−]\s*(\d+)(?:$|[^0-9])/i
const PRE_OR_LEAD_RE = /(?:^|[^a-z0-9])(?:pre|lead|leads|before)[_\s:=.-]*[-−]?(\d+)(?:$|[^0-9])/i
const DOUBLE_COLON_NEG_RE = /::\s*\[?\s*[-−](\d+)\s*\]?(?:$|[^0-9])/
const TREATMENT_BRACKET_NEG_RE = /\[T\.\s*[-−](\d+)\s*\]/i
const REL_PREFIX_NEG_RE =
  /(?:^|[^a-z0-9_])(?:rel(?:ative)?_?(?:time|year|period|yr|t)?|event_?(?:time|year|period|t)?|period|tau|et|k|d|treat)[_\s:=]+[-−](\d+)(?:$|[^0-9])/i
const EVT_M_NEG_RE = /(?:^|[^a-z0-9_])(?:(?:evt|event|rel)_?m|(?:t|tau|d|treat)_m)(\d+)(?:$|[^0-9])/i

/** 仅识别明确的政策前领先项（period <= -2），严格排除基准期 t-1/-1、政策后 >= 0 项与截距项。 */
export function extractPreLeadPeriod(rawName: string): number | null {
  const s = rawName.trim()
  if (!s || INTERCEPT_RE.test(s)) return null
  const patterns = [
    BARE_NEG_INT_RE,
    T_MINUS_RE,
    PRE_OR_LEAD_RE,
    DOUBLE_COLON_NEG_RE,
    TREATMENT_BRACKET_NEG_RE,
    REL_PREFIX_NEG_RE,
    EVT_M_NEG_RE,
  ]
  for (const re of patterns) {
    const m = re.exec(s)
    if (!m) continue
    const n = Number(m[1])
    if (Number.isSafeInteger(n) && n >= 2) return -n
    return null
  }
  return null
}

type PreLeadEntry = { period: number; name: string; p: number }

function extractPreLeadsFromColumnar(coefs: unknown): PreLeadEntry[] {
  if (!isPlainObject(coefs) || !Array.isArray(coefs.names) || !Array.isArray(coefs.p)) return []
  const out: PreLeadEntry[] = []
  const count = Math.min(coefs.names.length, coefs.p.length, 200)
  for (let i = 0; i < count; i++) {
    const rawName = coefs.names[i]
    const pv = finiteNumber(coefs.p[i])
    if (typeof rawName !== "string" || pv === null || pv < 0 || pv > 1) continue
    const period = extractPreLeadPeriod(rawName)
    if (period !== null) out.push({ period, name: rawName.trim(), p: pv })
  }
  return out
}

const PERIOD_NUM_FIELDS = ["period", "rel_time", "event_time", "rel_period", "relative_time"] as const
const PERIOD_NAME_FIELDS = ["name", "term", "label"] as const
const ROW_P_FIELDS = ["p", "p_value", "pValue", "pval"] as const

function extractPreLeadsFromRows(rows: unknown): PreLeadEntry[] {
  if (!Array.isArray(rows)) return []
  const out: PreLeadEntry[] = []
  for (const item of rows.slice(0, 200)) {
    if (!isPlainObject(item)) continue
    if (item.isRef === true || item.is_ref === true) continue
    const pFound = firstFiniteInRange(item, ROW_P_FIELDS, 0, 1)
    if (!pFound) continue

    let period: number | null = null
    let label = ""
    let hasExplicitNumericPeriod = false
    for (const key of PERIOD_NUM_FIELDS) {
      if (!Object.hasOwn(item, key)) continue
      const num = finiteNumber(item[key])
      if (num !== null && Number.isInteger(num)) {
        hasExplicitNumericPeriod = true
        if (num <= -2) {
          period = num
          label = `t${num}`
        }
        break
      }
    }
    if (!hasExplicitNumericPeriod) {
      for (const key of PERIOD_NAME_FIELDS) {
        const raw = item[key]
        if (typeof raw !== "string" || !raw.trim()) continue
        const parsed = extractPreLeadPeriod(raw)
        if (parsed !== null) {
          period = parsed
          label = raw.trim()
          break
        }
      }
    }
    if (period !== null) out.push({ period, name: label || `t${period}`, p: pFound.value })
  }
  return out
}

function collectPreLeads(doc: Record<string, unknown>): PreLeadEntry[] {
  const columnar = extractPreLeadsFromColumnar(doc.coefficients)
  if (columnar.length > 0) return columnar
  const rowSources: unknown[] = [
    readDotPath(doc, "extra.event_study"),
    doc.event_study,
    doc.leads,
    doc.preCoefficients,
    doc.events,
    Array.isArray(doc.coefficients) ? doc.coefficients : null,
  ]
  for (const src of rowSources) {
    const found = extractPreLeadsFromRows(src)
    if (found.length > 0) return found
  }
  return []
}

const EXPLICIT_PRETREND_P_PATHS = [
  "pretrend_wald.p_value",
  "pretrend_wald.f_pval",
  "pretrend_wald.p_f",
  "pretrend_wald.pvalue",
  "pretrend_wald.p",
  "diagnostics.pretrend_wald.p_value",
  "diagnostics.pretrend_wald.f_pval",
  "diagnostics.pretrend_wald.p_f",
  "diagnostics.pretrend_wald.p",
  "extra.pretrend_wald.p_value",
  "extra.pretrend_wald.f_pval",
  "extra.pretrend_wald.p_f",
  "extra.pretrend_wald.p",
  "extra.diagnostics.pretrend_wald.p_value",
  "extra.diagnostics.pretrend_wald.f_pval",
  "extra.diagnostics.pretrend_wald.p_f",
  "extra.diagnostics.pretrend_wald.p",
  "extra.pretrend_wald_p",
  "pretrend_wald_p",
  "pretrend_p",
  "pretrendPValue",
  "waldPValue",
  "joint_p",
  "jointPValue",
] as const

const GENERIC_P_PATHS = ["p_value", "pValue", "pval", "pvalue", "p_f", "f_pval", "p"] as const
const NESTED_PRETREND_P_KEYS = [
  "p", "p_value", "pValue", "pval", "pvalue", "p_f", "f_pval",
  "wald_p", "waldPValue", "joint_p", "jointPValue", "pretrend_p", "pretrendPValue",
] as const
const NESTED_PRETREND_KEY_RE = /pre_?trend|wald|parallel|event_?study|cs_.*test|joint_?test|lead/i

function findNestedPretrendMinP(doc: Record<string, unknown>): { metric: string; value: number } | null {
  let best: { metric: string; value: number } | null = null
  const visit = (obj: Record<string, unknown>, prefix: string, matched: boolean, depth: number) => {
    if (depth > 2) return
    for (const [k, v] of Object.entries(obj)) {
      if (!isPlainObject(v) || k === "evidence" || k === "environment" || k === "identity" || k === "analysis_sample") continue
      if (v.applicable === false) continue
      const nextPrefix = prefix ? `${prefix}.${k}` : k
      const isMatch = matched || NESTED_PRETREND_KEY_RE.test(k)
      if (isMatch) {
        for (const pk of NESTED_PRETREND_P_KEYS) {
          const val = v[pk]
          if (typeof val === "number" && Number.isFinite(val) && val >= 0 && val <= 1) {
            if (!best || val < best.value) best = { metric: `${nextPrefix}.${pk}`, value: val }
          }
        }
      }
      visit(v, nextPrefix, isMatch, depth + 1)
    }
  }
  visit(doc, "", false, 0)
  return best
}

const FIRST_STAGE_F_PATHS = [
  "first_stage_f",
  "kp_rk_wald_f",
  "kp_f",
  "f_stat",
  "extra.first_stage_f",
  "extra.first_stage.f_stat",
  "firstStageF",
  "firstStageFStat",
  "effective_f",
  "effectiveF",
  "fStat",
  "weakInstrument.firstStageStatistic",
  "firstStageStatistic",
  "f",
  "stat",
  "statistic",
] as const

const OVERID_P_PATHS = [
  "p_value",
  "p",
  "pValue",
  "pval",
  "hansen_j_p",
  "hansen_p",
  "hansenP",
  "sargan_p",
  "sarganP",
  "extra.overid_p",
  "overidentification.p_value",
  "overidentification.p",
  "diagnostics.overidentification.p_value",
  "diagnostics.overidentification.p",
  "extra.diagnostics.overidentification.p_value",
  "extra.diagnostics.overidentification.p",
  "overIdentification.sargan.p",
  "overIdentification.sargan.p_value",
  "overIdentification.hansen.p",
  "overIdentification.hansen.p_value",
] as const

const RDD_DENSITY_P_PATHS = [
  "p_value",
  "p",
  "pValue",
  "pval",
  "T_p",
  "t_p",
  "extra.density_p",
  "density_p",
] as const

const AR2_P_PATHS = [
  "ar2_p",
  "ar2P",
  "ar2.p_value",
  "ar2.p",
  "ar2.pValue",
  "extra.ar2_p",
  "extra.ar2.p_value",
  "extra.ar2.p",
] as const

const PSM_SMD_PATHS = [
  "max_abs_smd",
  "maxAbsSmd",
  "max_smd",
  "maxSmd",
  "post_max_abs_smd",
  "weighted_max_abs_smd",
  "weightedMaxAbsSmd",
  "extra.max_abs_smd",
  "balance.post_max_abs_smd",
  "balance.max_abs_smd",
  "diagnostics.balance.post_max_abs_smd",
  "extra.balance.post_max_abs_smd",
  "extra.diagnostics.balance.post_max_abs_smd",
  "matching.balance.weighted_max_abs_smd",
  "matching.balance.max_abs_smd",
] as const

/** 纯函数：基于单个诊断 JSON 文档按确定性阈值提取识别假设警报。 */
export function extractDiagnosticCaveatsFromDoc(
  diagName: string,
  file: string,
  doc: Record<string, unknown>,
): IdentificationCaveat[] {
  if (!isPlainObject(doc) || doc.applicable === false) return []
  const key = diagName.trim().toLowerCase().replace(/[\s-]+/g, "_")
  const out: IdentificationCaveat[] = []
  const filePart = file ? { file } : {}

  // 1. 平行趋势 / 事件研究
  const isPretrendTest =
    key === "pretrend" ||
    /^pre_?trend(?:_|$)/.test(key) ||
    /^parallel_?trends?(?:_|$)/.test(key)
  if (isPretrendTest || key === "event_study") {
    const paths = isPretrendTest
      ? [...EXPLICIT_PRETREND_P_PATHS, ...GENERIC_P_PATHS]
      : EXPLICIT_PRETREND_P_PATHS
    const directP = firstFiniteInRange(doc, paths, 0, 1)
    const nestedP = isPretrendTest ? findNestedPretrendMinP(doc) : null
    const jointP = directP && nestedP ? (nestedP.value < directP.value ? nestedP : directP) : (directP ?? nestedP)
    if (jointP && jointP.value < 0.05) {
      out.push({
        code: "pretrend_rejected",
        severity: "high",
        diagnostic: diagName,
        ...filePart,
        metric: jointP.metric,
        value: jointP.value,
        threshold: "p < 0.05",
        message: `平行趋势联合检验未通过（${jointP.metric} = ${fmtMetric(jointP.value)} < 0.05），政策前已存在显著趋势差异`,
      })
    } else {
      const preLeads = collectPreLeads(doc)
      const sigLeads = preLeads.filter((l) => l.p < 0.05)
      const triggered =
        (preLeads.length >= 2 && (sigLeads.length >= 2 || (sigLeads.length / preLeads.length >= 0.5 && sigLeads.length >= 1))) ||
        (preLeads.length === 1 && preLeads[0]!.p < 0.01)
      if (triggered) {
        const minP = Math.min(...(sigLeads.length > 0 ? sigLeads : preLeads).map((l) => l.p))
        out.push({
          code: "pretrend_rejected",
          severity: "high",
          diagnostic: diagName,
          ...filePart,
          metric: "pretrend_leads_min_p",
          value: minP,
          threshold: preLeads.length === 1 ? "p < 0.01" : "sig_leads >= 2 or >= 50% (p < 0.05)",
          message: `平行趋势事前领先项显著（${sigLeads.length}/${preLeads.length} 项 p < 0.05，最小 p = ${fmtMetric(minP)}），政策前存在趋势偏离`,
        })
      }
    }
    return out
  }

  // 2. 弱工具变量
  if (key === "first_stage_f" || key === "iv_first_stage" || key === "weak_iv") {
    const fVal = firstFiniteInRange(doc, FIRST_STAGE_F_PATHS, 0)
    if (fVal && fVal.value < 10) {
      out.push({
        code: "weak_iv",
        severity: "high",
        diagnostic: diagName,
        ...filePart,
        metric: fVal.metric,
        value: fVal.value,
        threshold: "F < 10",
        message: `弱工具变量警报（第一阶段 F = ${fmtMetric(fVal.value)} < 10），2SLS 估计量可能存在有限样本偏误`,
      })
    }
    return out
  }

  // 3. 过度识别检验与动态面板 Hansen J 过度拟合
  if (
    key === "overid_test" ||
    key === "overid_or_exclusion" ||
    key === "sargan" ||
    key === "hansen_j" ||
    key === "hansen_sargan_overid_test"
  ) {
    if (
      readDotPath(doc, "overIdentification.applicable") === false ||
      readDotPath(doc, "overidentification.applicable") === false ||
      readDotPath(doc, "extra.diagnostics.overidentification.applicable") === false
    ) {
      return out
    }
    const overP = firstFiniteInRange(doc, OVERID_P_PATHS, 0, 1)
    if (overP && overP.value < 0.05) {
      out.push({
        code: "overid_rejected",
        severity: "high",
        diagnostic: diagName,
        ...filePart,
        metric: overP.metric,
        value: overP.value,
        threshold: "p < 0.05",
        message: `过度识别检验被拒绝（${overP.metric} = ${fmtMetric(overP.value)} < 0.05），工具变量外生性假设存疑`,
      })
    } else if ((key === "hansen_j" || key === "hansen_sargan_overid_test") && overP && overP.value > 0.99) {
      out.push({
        code: "dynamic_panel_overfit",
        severity: "warn",
        diagnostic: diagName,
        ...filePart,
        metric: overP.metric,
        value: overP.value,
        threshold: "p > 0.99",
        message: `Hansen J 检验 p 值过高（${overP.metric} = ${fmtMetric(overP.value)} > 0.99），可能因工具变量过多导致检验效力衰减`,
      })
    }
    return out
  }

  // 4. RDD 断点密度操纵检验
  if (key === "density_test" || key === "rddensity" || key === "mccrary") {
    const densP = firstFiniteInRange(doc, RDD_DENSITY_P_PATHS, 0, 1)
    if (densP && densP.value < 0.05) {
      out.push({
        code: "rdd_manipulation",
        severity: "high",
        diagnostic: diagName,
        ...filePart,
        metric: densP.metric,
        value: densP.value,
        threshold: "p < 0.05",
        message: `断点处驱动变量密度检验未通过（${densP.metric} = ${fmtMetric(densP.value)} < 0.05），存在样本操纵风险`,
      })
    }
    return out
  }

  // 5. 动态面板 AR(2) 序列相关检验
  if (key === "ar_test" || key === "arellano_bond" || key === "ar2_serial_correlation_test") {
    const ar2P = firstFiniteInRange(doc, AR2_P_PATHS, 0, 1)
    if (ar2P && ar2P.value < 0.05) {
      out.push({
        code: "dynamic_panel_ar2",
        severity: "high",
        diagnostic: diagName,
        ...filePart,
        metric: ar2P.metric,
        value: ar2P.value,
        threshold: "p < 0.05",
        message: `动态面板 AR(2) 序列相关检验未通过（${ar2P.metric} = ${fmtMetric(ar2P.value)} < 0.05），残差二阶自相关破坏 GMM 矩条件`,
      })
    }
    return out
  }

  // 6. PSM 匹配后协变量平衡性检验
  if (key === "balance" || key === "covariate_balance") {
    const smd = firstFiniteInRange(doc, PSM_SMD_PATHS, 0)
    if (smd && smd.value > 0.25) {
      out.push({
        code: "psm_imbalance",
        severity: "high",
        diagnostic: diagName,
        ...filePart,
        metric: smd.metric,
        value: smd.value,
        threshold: "|SMD| > 0.25",
        message: `匹配后协变量严重失衡（最大 |SMD| = ${fmtMetric(smd.value)} > 0.25），处理组与对照组平衡性不足`,
      })
    } else if (smd && smd.value > 0.1) {
      out.push({
        code: "psm_imbalance",
        severity: "warn",
        diagnostic: diagName,
        ...filePart,
        metric: smd.metric,
        value: smd.value,
        threshold: "|SMD| > 0.10",
        message: `匹配后协变量存在轻度失衡（最大 |SMD| = ${fmtMetric(smd.value)} > 0.10），建议核对匹配规格`,
      })
    }
    return out
  }

  return out
}

function hasNoAncestorSymlink(fullPath: string, rootPath: string): boolean {
  let cursor = fullPath
  while (cursor !== rootPath) {
    if (lstatSync(cursor).isSymbolicLink()) return false
    const parent = path.dirname(cursor)
    if (parent === cursor) return false
    cursor = parent
  }
  return true
}

function readDiagnosticJsonSafe(
  w: WorkspacePaths,
  rel: string,
  delivery?: Delivery,
): Record<string, unknown> | null {
  try {
    let full: string
    if (delivery) {
      full = snapshotFile(w, delivery, rel)
      const root = realpathSync(path.join(w.deliveries, delivery.id, "files"))
      if (!hasNoAncestorSymlink(full, root)) return null
    } else {
      full = resolveOutput(w, rel)
    }
    const st = lstatSync(full)
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_DIAG_BYTES) return null
    const raw = readFileSync(full)
    if (raw.byteLength > MAX_DIAG_BYTES) return null
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw)
    const parsed = JSON.parse(text) as unknown
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 扫描已交付或冻结的诊断文件，返回确定性识别假设警报列表（无法读取/非 JSON/超限/符号链接一律静默跳过）。 */
export function evaluateIdentificationCaveats(
  w: WorkspacePaths,
  diagnostics: MethodDiagnosticSummary[],
  opts?: { delivery?: Delivery },
): IdentificationCaveat[] {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return []
  const out: IdentificationCaveat[] = []
  const seen = new Set<string>()
  for (const diag of diagnostics) {
    if (!diag || !diag.present || typeof diag.file !== "string" || !diag.file.trim()) continue
    const doc = readDiagnosticJsonSafe(w, diag.file, opts?.delivery)
    if (!doc) continue
    for (const caveat of extractDiagnosticCaveatsFromDoc(diag.name, diag.file, doc)) {
      const dedupeKey = `${caveat.code}|${caveat.file ?? ""}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      out.push(caveat)
    }
  }
  return out
}
