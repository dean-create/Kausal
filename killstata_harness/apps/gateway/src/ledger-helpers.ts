// 账本无状态纯辅助函数：样本流转校验与规范化、标识符/估计量语义匹配、确定性非抽样方法守卫。
import type { SampleFlow, SampleFlowMetricValue, SampleFlowRightFlowSummary } from "../../../packages/contract/src"

export type { SampleFlowMetricValue, SampleFlowRightFlowSummary }

const norm = (s: string) => s.replace(/\s+/g, " ").trim()
const clip = (v: unknown, n = 600) => norm(String(v ?? "")).slice(0, n)
const n0 = (v: unknown) => (Number.isInteger(v) ? (v as number) : 0)
const isNonNegSafeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const isPosSafeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0
const isPlainObject = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])
const MAX_METRICS_KEYS = 64
const MAX_METRIC_KEY_LEN = 64
const MAX_METRIC_STR_LEN = 120
const hasCtrlChar = (s: string) => /[\x00-\x1f\x7f-\x9f]/.test(s)

function checkStepMetrics(metrics: unknown, stepNo: number): string[] {
  if (!isPlainObject(metrics)) return [`第 ${stepNo} 步 metrics 必须是扁平标量字典`]
  const entries = Object.entries(metrics)
  if (entries.length > MAX_METRICS_KEYS) return [`第 ${stepNo} 步 metrics 键数量超过上限 ${MAX_METRICS_KEYS}`]
  for (const [k, v] of entries) {
    if (!k.trim() || k.length > MAX_METRIC_KEY_LEN || hasCtrlChar(k) || FORBIDDEN_KEYS.has(k)) {
      return [`第 ${stepNo} 步 metrics 键名无效`]
    }
    const scalarOk =
      v === null ||
      typeof v === "boolean" ||
      (typeof v === "string" && v.length <= MAX_METRIC_STR_LEN && !hasCtrlChar(v)) ||
      (typeof v === "number" && Number.isFinite(v))
    if (!scalarOk) return [`第 ${stepNo} 步 metrics["${k}"] 必须是有限标量、短字符串、布尔或 null`]
  }
  return []
}

function normalizeStepMetrics(metrics: Record<string, unknown>): Record<string, SampleFlowMetricValue> {
  const out: Record<string, SampleFlowMetricValue> = {}
  let count = 0
  for (const [k, v] of Object.entries(metrics)) {
    if (count >= MAX_METRICS_KEYS) break
    const key = clip(k, MAX_METRIC_KEY_LEN)
    if (!key || FORBIDDEN_KEYS.has(key)) continue
    if (v === null || typeof v === "boolean") out[key] = v
    else if (typeof v === "number" && Number.isFinite(v)) out[key] = v
    else if (typeof v === "string") out[key] = clip(v, MAX_METRIC_STR_LEN)
    else continue
    count++
  }
  return out
}

function checkRightFlowSummary(rf: unknown, rightRows: number, stepNo: number): string[] {
  if (!isPlainObject(rf)) return [`第 ${stepNo} 步 merge.rightFlow 必须是对象`]
  if (!isNonNegSafeInt(rf.startRows) || !isNonNegSafeInt(rf.finalRows)) {
    return [`第 ${stepNo} 步 merge.rightFlow 缺少有效 startRows / finalRows`]
  }
  if (rf.finalRows !== rightRows) {
    return [`第 ${stepNo} 步 merge.rightFlow.finalRows（${rf.finalRows}）与 merge.rightRows（${rightRows}）对不上`]
  }
  if (rf.sourceRawRows !== undefined && rf.sourceRawRows !== null && !isPosSafeInt(rf.sourceRawRows)) {
    return [`第 ${stepNo} 步 merge.rightFlow.sourceRawRows 必须是正整数`]
  }
  if (rf.name !== undefined && rf.name !== null && (typeof rf.name !== "string" || !rf.name.trim())) {
    return [`第 ${stepNo} 步 merge.rightFlow.name 必须是非空字符串`]
  }
  if (rf.stepsCount !== undefined && rf.stepsCount !== null && !isNonNegSafeInt(rf.stepsCount)) {
    return [`第 ${stepNo} 步 merge.rightFlow.stepsCount 必须是非负整数`]
  }
  if (rf.steps !== undefined && rf.steps !== null) {
    if (!Array.isArray(rf.steps)) return [`第 ${stepNo} 步 merge.rightFlow.steps 必须是列表`]
    let prev = rf.startRows
    for (let j = 0; j < rf.steps.length; j++) {
      const st = rf.steps[j]
      if (!isPlainObject(st) || !isNonNegSafeInt(st.before) || !isNonNegSafeInt(st.after) || !Number.isSafeInteger(st.dropped)) {
        return [`第 ${stepNo} 步 merge.rightFlow.steps[${j}] 缺少有效数值字段`]
      }
      if (st.before !== prev || st.dropped !== st.before - st.after) {
        return [`第 ${stepNo} 步 merge.rightFlow.steps[${j}] 行数衔接对不上`]
      }
      prev = st.after
    }
    if (prev !== rf.finalRows) {
      return [`第 ${stepNo} 步 merge.rightFlow.steps 终态与 finalRows 对不上`]
    }
  }
  return []
}

function normalizeRightFlowSummary(rf: Record<string, any>): SampleFlowRightFlowSummary {
  return {
    startRows: rf.startRows,
    finalRows: rf.finalRows,
    ...(isPosSafeInt(rf.sourceRawRows) ? { sourceRawRows: rf.sourceRawRows } : {}),
    ...(typeof rf.name === "string" && rf.name.trim() ? { name: clip(rf.name, 80) } : {}),
    ...(isNonNegSafeInt(rf.stepsCount) ? { stepsCount: rf.stepsCount } : {}),
  }
}

export function checkSampleFlow(doc: any): string[] {
  if (!doc || typeof doc !== "object" || doc.schema !== "sample_flow" || doc.version !== 1) return ["不是样本流转文件（schema 不对）"]
  if (!Array.isArray(doc.steps)) return ["steps 不是列表"]
  const out: string[] = []
  let prev: number | null = isNonNegSafeInt(doc.startRows) ? doc.startRows : null
  if (prev === null) out.push("startRows 不是非负整数")
  if (doc.sourceRawRows !== undefined && doc.sourceRawRows !== null && !isPosSafeInt(doc.sourceRawRows)) {
    out.push("sourceRawRows 必须是正整数")
  }
  doc.steps.forEach((s: any, i: number) => {
    if (!s || !isNonNegSafeInt(s.before) || !isNonNegSafeInt(s.after) || !Number.isSafeInteger(s.dropped)) {
      out.push(`第 ${i + 1} 步缺少有效数值字段`)
      return
    }
    if (prev !== null && s.before !== prev) out.push(`第 ${i + 1} 步前的行数 ${s.before} 与上一步之后 ${prev} 对不上`)
    if (s.dropped !== s.before - s.after) out.push(`第 ${i + 1} 步 dropped 不等于 before-after`)
    if (s.kind === "estimation" && s.after > s.before) {
      out.push(`第 ${i + 1} 步 estimation 有效样本数（${s.after}）不能超过入模前行数（${s.before}）`)
    }
    if (s.metrics !== undefined && s.metrics !== null) {
      out.push(...checkStepMetrics(s.metrics, i + 1))
    }
    if (s.merge !== undefined && s.merge !== null) {
      const mg = s.merge
      const numsOk =
        isPlainObject(mg) &&
        ["leftRows", "rightRows", "matched", "leftOnly", "rightOnly"].every((k) => isNonNegSafeInt(mg[k]))
      const nullOk =
        mg?.nullKeyRows === undefined ||
        mg?.nullKeyRows === null ||
        (isPlainObject(mg.nullKeyRows) && Object.values(mg.nullKeyRows).every((v) => isNonNegSafeInt(v)))
      const metaOk =
        numsOk &&
        nullOk &&
        typeof mg.rightName === "string" &&
        mg.rightName.trim().length > 0 &&
        Array.isArray(mg.on) &&
        mg.on.length > 0 &&
        mg.on.every((k: unknown) => typeof k === "string" && k.trim().length > 0) &&
        ["inner", "left", "right", "outer"].includes(mg.how) &&
        ["one_to_one", "many_to_one", "one_to_many", "many_to_many"].includes(mg.relationship)
      if (!metaOk) {
        out.push(`第 ${i + 1} 步 merge 血缘字段无效`)
      } else {
        const lc = mg.leftRows - mg.leftOnly
        const rc = mg.rightRows - mg.rightOnly
        if (mg.leftRows !== s.before || lc < 0 || rc < 0 || mg.matched < Math.max(lc, rc) || mg.matched > lc * rc) {
          out.push(`第 ${i + 1} 步 merge 血缘计数超出覆盖范围`)
        }
        if (
          ((mg.relationship === "one_to_one" || mg.relationship === "many_to_one") && mg.matched + mg.leftOnly !== mg.leftRows) ||
          ((mg.relationship === "one_to_one" || mg.relationship === "one_to_many") && mg.matched + mg.rightOnly !== mg.rightRows)
        ) {
          out.push(`第 ${i + 1} 步 merge 匹配数与基数约束对不上`)
        }
        const expectedAfter =
          mg.how === "inner"
            ? mg.matched
            : mg.how === "left"
              ? mg.matched + mg.leftOnly
              : mg.how === "right"
                ? mg.matched + mg.rightOnly
                : mg.matched + mg.leftOnly + mg.rightOnly
        if (s.after !== expectedAfter) out.push(`第 ${i + 1} 步 merge 合并后行数与 after 对不上`)
        if (mg.rightFlow !== undefined && mg.rightFlow !== null) {
          out.push(...checkRightFlowSummary(mg.rightFlow, mg.rightRows, i + 1))
        }
      }
    }
    prev = s.after
  })
  if (prev !== null && (!isNonNegSafeInt(doc.finalRows) || doc.finalRows !== prev)) {
    out.push(`finalRows ${doc.finalRows} 与最后一步之后 ${prev} 对不上`)
  }
  return out
}

export function normalizeSampleFlow(flowDoc: any): SampleFlow {
  return {
    schema: "sample_flow",
    version: 1,
    name: String(flowDoc.name ?? "").slice(0, 120),
    startRows: flowDoc.startRows,
    finalRows: flowDoc.finalRows,
    ...(isPosSafeInt(flowDoc.sourceRawRows) ? { sourceRawRows: flowDoc.sourceRawRows } : {}),
    steps: flowDoc.steps.map((s: any) => ({
      reason: clip(s.reason, 200),
      kind: clip(s.kind, 40),
      before: s.before,
      after: s.after,
      dropped: s.dropped,
      ...(isPlainObject(s.metrics) ? { metrics: normalizeStepMetrics(s.metrics) } : {}),
      ...(s.merge
        ? {
            merge: {
              rightName: clip(s.merge.rightName, 80),
              on: s.merge.on.map((k: string) => clip(k, 40)).slice(0, 12),
              how: s.merge.how,
              relationship: s.merge.relationship,
              leftRows: s.merge.leftRows,
              rightRows: s.merge.rightRows,
              matched: s.merge.matched,
              leftOnly: s.merge.leftOnly,
              rightOnly: s.merge.rightOnly,
              ...(s.merge.nullKeyRows
                ? {
                    nullKeyRows: Object.fromEntries(
                      Object.entries(s.merge.nullKeyRows)
                        .slice(0, 8)
                        .map(([k, v]) => [clip(k, 60), n0(v)]),
                    ),
                  }
                : {}),
              ...(isPlainObject(s.merge.rightFlow) ? { rightFlow: normalizeRightFlowSummary(s.merge.rightFlow) } : {}),
            },
          }
        : {}),
    })),
  }
}

// ---- 标识符与目标估计量语义匹配 ----
const FORMULA_FN_RE = /^(?:log|ln|log1p|log10|exp|sqrt|abs|c|i|q|s|bs|ns|poly|scale|center|standardize|att|ate|late|lag|lead|diff|np\.[a-z0-9_]+)$/i

/** 剥离变量/估计量/FE/聚类末尾括号中文或空格备注（如 "firm_id (企业固定效应)"），保留 "log(y)" / "C(省份)" 等公式包裹。 */
export function varIdent(s: string): string {
  const n = norm(s)
  let c = n.replace(/\s*（[^）]*）\s*$/g, "").replace(/\s+\([^)]*\)\s*$/g, "").trim()
  const m = /^(.+?)\(([^)]*[^\x00-\x7f][^)]*)\)$/.exec(c)
  if (m && !FORMULA_FN_RE.test(m[1]!.trim())) c = m[1]!.trim()
  return (c || n).toLowerCase()
}

export const canonicalEstimand = (v: unknown) => (typeof v === "string" ? varIdent(v).replace(/[\s\-_]+/g, "") : "")

const ESTIMAND_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ["indirecteffect", "acme", "mediation"],
  ["directeffect", "ade"],
  ["ate", "cate", "atecate"],
  ["att", "sdidatt"],
  ["threshold", "thresholdregression"],
]

/** 非线性变换尺度红线：若规格与结果在这些尺度上冲突，严禁靠剥离中文或词元放宽放行。 */
const NONLINEAR_SCALE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["irr", /(?<![A-Za-z0-9])irr(?![A-Za-z0-9])|incidence[\s_-]*rate[\s_-]*ratio|发生率比|发病率比/i],
  ["ame", /(?<![A-Za-z0-9])ame(?![A-Za-z0-9])|average[\s_-]*marginal[\s_-]*effect|平均边际效应/i],
  ["oddsratio", /(?<![A-Za-z0-9])(?:[Oo][Dd][Dd][Ss][\s_-]*[Rr][Aa][Tt][Ii][Oo]|OR)(?![A-Za-z0-9])|优势比|比值比/],
  ["hazardratio", /(?<![A-Za-z0-9])(?:[Hh][Aa][Zz][Aa][Rr][Dd][\s_-]*[Rr][Aa][Tt][Ii][Oo]|HR)(?![A-Za-z0-9])|风险比/],
]

const CORE_ESTIMAND_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["indirecteffect", /(?<![A-Za-z0-9])(?:indirect[\s_-]*effect|acme|mediation)(?![A-Za-z0-9])/i],
  ["directeffect", /(?<![A-Za-z0-9])(?:direct[\s_-]*effect|ade)(?![A-Za-z0-9])/i],
  ["att", /(?<![A-Za-z0-9])(?:sdid[\s_-]*att|staggered[\s_-]*att|att)(?![A-Za-z0-9])/i],
  ["ate", /(?<![A-Za-z0-9])(?:ate[\s/_-]*cate|cate|ate)(?![A-Za-z0-9])/i],
  ["late", /(?<![A-Za-z0-9])late(?![A-Za-z0-9])|local[\s_-]*average[\s_-]*treatment[\s_-]*effect/i],
  ["rdrobust", /(?<![A-Za-z0-9])(?:rd[\s_-]*robust|rdrobust|rdd)(?![A-Za-z0-9])/i],
  ["did", /(?<![A-Za-z0-9])(?:did2s|twfe|did|event[\s_-]*study)(?![A-Za-z0-9])/i],
  ["ppml", /(?<![A-Za-z0-9])(?:ppml|fepois|poisson)(?![A-Za-z0-9])/i],
  ["quantile", /(?<![A-Za-z0-9])(?:quantile|qreg|qte|rif)(?![A-Za-z0-9])/i],
  ["threshold", /(?<![A-Za-z0-9])(?:threshold[\s_-]*regression|threshold|kink)(?![A-Za-z0-9])/i],
  ["itt", /(?<![A-Za-z0-9])itt(?![A-Za-z0-9])/i],
  ["tot", /(?<![A-Za-z0-9])tot(?![A-Za-z0-9])/i],
  ["coefficient", /(?<![A-Za-z0-9])(?:coefficient|coef|beta|slope|ols)(?![A-Za-z0-9])/i],
]

export const LINEAR_COEF_COMPAT_ESTIMANDS = new Set([
  "att", "ate", "cate", "atecate", "late", "itt", "tot", "did", "sdidatt", "rdrobust",
  "threshold", "thresholdregression", "directeffect", "ade", "indirecteffect", "acme",
  "mediation", "beta", "slope", "effect", "causaleffect", "treatmenteffect", "eventstudy",
  "ols", "ppml", "quantile", "coefficient",
])

export function extractNonlinearScales(text: string): Set<string> {
  const found = new Set<string>()
  for (const [tag, re] of NONLINEAR_SCALE_PATTERNS) {
    if (re.test(text)) found.add(tag)
  }
  return found
}

export function extractCoreEstimandTokens(text: string): Set<string> {
  const found = new Set<string>()
  for (const [tag, re] of CORE_ESTIMAND_PATTERNS) {
    if (re.test(text)) found.add(tag)
  }
  return found
}

export function isLinearCoefCompatibleSpecEstimand(specEstimandRaw: string | undefined): boolean {
  if (!specEstimandRaw || !specEstimandRaw.trim()) return false
  if (extractNonlinearScales(specEstimandRaw).size > 0) return false
  const canon = canonicalEstimand(specEstimandRaw)
  if (LINEAR_COEF_COMPAT_ESTIMANDS.has(canon)) return true
  const cores = extractCoreEstimandTokens(specEstimandRaw)
  for (const token of cores) {
    if (LINEAR_COEF_COMPAT_ESTIMANDS.has(token)) return true
  }
  return false
}

export function sameEstimand(a: string, b: string): boolean {
  const ca = canonicalEstimand(a)
  const cb = canonicalEstimand(b)
  if (!ca || !cb) return false
  // 真实尺度冲突红线：IRR / AME / Odds Ratio / Hazard Ratio 绝不能与 Coefficient 或彼此混过
  const scalesA = extractNonlinearScales(a)
  const scalesB = extractNonlinearScales(b)
  if (scalesA.size > 0 || scalesB.size > 0) {
    if (scalesA.size !== scalesB.size) return false
    for (const tag of scalesA) if (!scalesB.has(tag)) return false
    return true
  }
  if (ca === cb || ESTIMAND_SYNONYM_GROUPS.some((group) => group.includes(ca) && group.includes(cb))) {
    return true
  }
  const coresA = extractCoreEstimandTokens(a)
  const coresB = extractCoreEstimandTokens(b)
  if (coresA.size === 0 || coresB.size === 0) return false
  const specificA = [...coresA].filter((t) => t !== "coefficient")
  const specificB = [...coresB].filter((t) => t !== "coefficient")
  if (specificA.length > 0 && specificB.length > 0) {
    return specificA.some((t) => specificB.includes(t))
  }
  if (specificA.length === 0 && specificB.length === 0) {
    return coresA.has("coefficient") && coresB.has("coefficient")
  }
  return false
}

export const TWO_STAGE_HAT_SPEC_RE = /^[A-Za-z0-9_\u4e00-\u9fff]+_hat\s*~/i

// ---- 确定性非抽样方法守卫（与引擎 result_schema.is_deterministic_method 严格对齐）----
const INFERENTIAL_METHOD_RE =
  /(?:^|[^a-z0-9])(?:ols|wls|gls|feols|fepois|feglm|panelols|panel_fe|randomeffects|firstdifferenceols|iv2sls|2sls|iv|gmm|logit|probit|ologit|mlogit|mnlogit|poisson|ppml|ppmlhdfe|negbin|nbreg|tobit|heckman|rdrobust|rdd|did2s|did|twfe|csdid|sunab|sdid|gsynth|psm|ipw|aipw|dml|doubleml|qreg|mmqreg|sqreg|ivqreg|quantile|cox|arima|garch|svar|threshold|fama|macbeth|xtabond|sar|sem|sdm|regression|regress|mle|estimat(?:or|ion))(?:$|[^a-z0-9])|(?:回归|最小二乘|工具变量|双重差分|断点回归|倾向得分|面板模型|最大似然)/i
const DETERMINISTIC_METHOD_RE =
  /(?:^|[^a-z0-9])(?:index|indices|composite|weight|weights|entropy|pca|dea|sbm|malmquist|topsis|ahp|decomposition|decompose|bacon|goodman|shapley)(?:$|[^a-z0-9])|(?:指数|权重|熵权|主成分|数据包络|分解)/i

function splitCamel(text: string): string {
  return text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
}

/** 仅允许明确的非抽样确定性指标/分解类；无条件优先拒绝任何含推断/回归词元的伪装。 */
export function isDeterministicMethod(modelClass: unknown, method?: unknown): boolean {
  const rawMc = typeof modelClass === "string" ? modelClass.trim() : ""
  const rawM = typeof method === "string" ? method.trim() : ""
  if (!rawMc && !rawM) return false
  const mcStr = rawMc ? `${rawMc} ${splitCamel(rawMc)}` : ""
  const mStr = rawM ? `${rawM} ${splitCamel(rawM)}` : ""
  if ((mcStr && INFERENTIAL_METHOD_RE.test(mcStr)) || (mStr && INFERENTIAL_METHOD_RE.test(mStr))) return false
  return Boolean((mcStr && DETERMINISTIC_METHOD_RE.test(mcStr)) || (mStr && DETERMINISTIC_METHOD_RE.test(mStr)))
}

const NESTED_PRETREND_KEY_RE = /pre_?trend|wald|parallel|event_?study|cs_.*test|joint_?test|lead/i
const NESTED_PRETREND_P_KEYS = ["p", "p_value", "pValue", "pval", "pvalue", "p_f", "f_pval", "wald_p", "waldPValue", "joint_p", "jointPValue", "pretrend_p", "pretrendPValue"]
const SKIP_NESTED_KEYS = new Set(["evidence", "environment", "identity", "analysis_sample"])

/** 识别嵌套平行趋势诊断 JSON（如 twfe_event_study_pretrend_wald.{f_stat,p_f}、cs_pretrend_test.{statistic,pvalue}），仍严格拒绝越界或非数值 p。 */
export function isNestedPretrendObject(doc: Record<string, any>): boolean {
  let validCount = 0
  const inspect = (obj: Record<string, any>, inPretrend: boolean, depth: number): boolean => {
    if (depth > 2) return true
    for (const [k, v] of Object.entries(obj)) {
      if (!v || typeof v !== "object" || Array.isArray(v) || SKIP_NESTED_KEYS.has(k)) continue
      if (v.applicable === false) continue
      const matchKey = inPretrend || NESTED_PRETREND_KEY_RE.test(k)
      if (matchKey) {
        for (const pk of NESTED_PRETREND_P_KEYS) {
          if (!Object.hasOwn(v, pk) || v[pk] === undefined) continue
          if (typeof v[pk] !== "number" || !Number.isFinite(v[pk]) || v[pk] < 0 || v[pk] > 1) return false
          validCount++
        }
      }
      if (!inspect(v, matchKey, depth + 1)) return false
    }
    return true
  }
  return inspect(doc, false, 0) && validCount > 0
}
