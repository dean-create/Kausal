// 研究决定账本（Gateway 侧）。
// - 账本放在工作区根目录的 ledger/ 下（沙箱读写范围之外，模型改不了）。
// - “谁做的决定”只由这里判定：用户确认主规格卡 → user；模型引用的用户原话经核对确为用户所说 → user；
//   与研究约定逐字对上 → convention；其余一律 model_default。模型自述不算数。
// - 交付估计结果前必须有：用户确认过的主规格卡、衔接正确的样本流转表，且交付的结果里有与主规格对上的模型。
//   这是后端检查，不靠提示词；它能检查“有没有、对不对得上”，检查不了“识别策略合不合理”。
import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { DataChecksSummary, DataProfile, DataQualityGateSummary, DecisionBy, Delivery, EvidenceItem, ExecutionBinding, PendingValidator, Reproduction, DecisionKind, DeliveryLedger, ManagedDeliveryEvidence, LedgerDecision, MainSpec, MethodSummary, QuestionCard, ResultSummary, SampleFlow } from "../../../packages/contract/src"
import { readReadyDataProfileSnapshots } from "./data-profile"
import { collectFormulaTokens, selectActiveDataProfiles } from "./lib/dynamic-profile-match"
import { looksLikeRegressionResult } from "./gate-rule"
import { resolveOutput } from "./delivery"
import { paths } from "./config"
import { extractAllTerms, listResults, summarize } from "./results"
import { executionPlanSchema, executionRows, parseExecutionPlan } from "./execution-plan"
import { assertManagedApprovalCurrent, ManagedApprovalError, sameManagedApproval } from "./managed-approval"
import type { WorkspacePaths } from "./workspaces"

export const KINDS: DecisionKind[] = ["sample_filter", "variable_construction", "missing_handling", "outliers", "treatment_definition", "main_spec", "inference", "other"]
export const MAX_FIELD = 600
const MAX_DECISIONS_PER_THREAD = 500
const MAX_ENGINE_FILE_BYTES = 512 * 1024
const MAX_ENGINE_LINES = 300
const MIN_QUOTE = 6
export const KIND_LABEL: Record<DecisionKind, string> = {
  sample_filter: "样本筛选", variable_construction: "变量构造", missing_handling: "缺失处理", outliers: "极端值", treatment_definition: "处理定义", main_spec: "主规格", inference: "推断方式", other: "其他",
}

const dir = (w: WorkspacePaths) => path.join(w.root, "ledger")
const validThread = (id: string) => /^[0-9a-f-]{8,64}$/i.test(id)
const file = (w: WorkspacePaths, threadId: string) => { if (!validThread(threadId)) throw new Error("线程 ID 无效"); return path.join(dir(w), `${threadId}.json`) }
const answersFile = (w: WorkspacePaths, threadId: string) => path.join(dir(w), `${threadId}.answers.json`)
function writeAtomic(f: string, value: unknown) { mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); const tmp = f + ".tmp"; writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 }); renameSync(tmp, f) }
const norm = (s: string) => s.replace(/\s+/g, " ").trim()
const clip = (v: unknown, n = MAX_FIELD) => norm(String(v ?? "")).slice(0, n)
export const decisionId = (threadId: string, kind: string, content: string, impact?: string) => createHash("sha1").update([threadId, kind, content, impact ?? ""].join("\n")).digest("hex").slice(0, 16)

export function readLedger(w: WorkspacePaths, threadId: string): LedgerDecision[] {
  try { const f = file(w, threadId); return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as LedgerDecision[]) : [] } catch { return [] }
}
/** 追加一条决定；相同 id 已存在时更新（核对状态可能变化），否则追加。返回是否有变化。 */
export function putDecision(w: WorkspacePaths, d: LedgerDecision): boolean {
  const all = readLedger(w, d.threadId); const i = all.findIndex((x) => x.id === d.id)
  if (i >= 0) { if (JSON.stringify(all[i]) === JSON.stringify(d)) return false; all[i] = d } else { if (all.length >= MAX_DECISIONS_PER_THREAD) return false; all.push(d) }
  writeAtomic(file(w, d.threadId), all); return true
}
export const ledgerThreads = (w: WorkspacePaths): string[] => { try { return readdirSync(dir(w)).filter((n: string) => n.endsWith(".json") && !n.endsWith(".answers.json")).map((n: string) => n.slice(0, -5)) } catch { return [] } }

// ---- 用户说过的话（用于核对模型引用的原话）----
export function recordAnswer(w: WorkspacePaths, threadId: string, question: string, answer: string) {
  const f = answersFile(w, threadId); let all: { question: string; answer: string }[] = []
  try { if (existsSync(f)) all = JSON.parse(readFileSync(f, "utf8")) } catch {}
  all.push({ question: clip(question, 2000), answer: clip(answer, 2000) }); writeAtomic(f, all.slice(-200))
}
export function readAnswers(w: WorkspacePaths, threadId: string): string[] {
  try { const f = answersFile(w, threadId); return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as { answer: string }[]).map((x) => x.answer) : [] } catch { return [] }
}

/** 核对一句“用户原话”：必须在用户消息、用户对提问的回答或研究约定里逐字出现，且不能短到随便都能撞上。 */
export function verifyQuote(quote: string, userTexts: string[], conventions: string): { by: DecisionBy; verified: boolean } {
  const q = norm(quote)
  if (q.length < MIN_QUOTE) return { by: "model_default", verified: false }
  if (userTexts.some((t) => norm(t).includes(q))) return { by: "user", verified: true }
  if (norm(conventions).includes(q)) return { by: "convention", verified: true }
  return { by: "model_default", verified: false }
}

/** 读取引擎写在输出目录里的 ledger/decisions.jsonl，核对后记入账本。返回有变化的条目。 */
export function collectEngineDecisions(w: WorkspacePaths, threadId: string, turnId: string | undefined, userTexts: string[], conventions: string): LedgerDecision[] {
  const f = path.join(w.outputs, "ledger", "decisions.jsonl")
  try {
    if (!existsSync(f)) return []
    const root = realpathSync(w.outputs); const real = realpathSync(f)
    if (!real.startsWith(root + path.sep) || lstatSync(f).isSymbolicLink() || !statSync(f).isFile() || statSync(f).size > MAX_ENGINE_FILE_BYTES) return []
  } catch { return [] }
  const changed: LedgerDecision[] = []
  for (const line of readFileSync(f, "utf8").split("\n").slice(0, MAX_ENGINE_LINES)) {
    if (!line.trim()) continue
    let r: any; try { r = JSON.parse(line) } catch { continue }
    if (!r || typeof r !== "object" || !KINDS.includes(r.kind) || r.kind === "main_spec") continue // 主规格只能走用户确认，引擎文件里的不收
    const content = clip(r.content), basis = clip(r.basis); if (!content || !basis) continue
    const impact = r.impact ? clip(r.impact) : undefined
    const id = decisionId(threadId, r.kind, content, impact)
    const prev = readLedger(w, threadId).find((x) => x.id === id)
    const quote = r.user_quote ? clip(r.user_quote) : ""
    const v = quote ? verifyQuote(quote, userTexts, conventions) : { by: "model_default" as DecisionBy, verified: false }
    const d: LedgerDecision = { id, threadId, turnId: prev?.turnId ?? turnId, kind: r.kind, content, basis, decidedBy: v.by, ...(impact ? { impact } : {}), at: prev?.at ?? Date.now(), ...(quote ? { claimed: { quote, verified: v.verified } } : {}) }
    if (putDecision(w, d)) changed.push(d)
  }
  return changed
}

// ---- 主规格卡 ----
export const CONFIRM_LABEL = "确认，按此规格执行"
const SPEC_REQUIRED = ["dependent", "explanatory", "sample", "inference", "identification"]
const SPEC_BASE_PROPERTIES = {
  dependent: { type: "string", minLength: 1, description: "被解释变量（数据里的列名）" },
  explanatory: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", minLength: 1 }, description: "核心解释变量（列名）" },
  controls: { type: "array", maxItems: 30, items: { type: "string", minLength: 1 } },
  sample: { type: "string", minLength: 1, description: "样本范围与已做的筛选，如“2012–2021 年 A 股非金融上市公司，合并报表”" },
  fixedEffects: { type: "array", maxItems: 10, items: { type: "string", minLength: 1 } },
  clusterBy: { type: "array", maxItems: 5, items: { type: "string", minLength: 1 }, description: "聚类变量；不聚类就留空，并在 inference 里写清用什么标准误" },
  inference: { type: "string", minLength: 1, description: "推断方式与口径，如“企业层面聚类稳健标准误”。口径由用户定：用户或研究约定没说时，写出你的默认并让用户确认" },
  identification: { type: "string", minLength: 1, description: "识别假设或识别策略；描述性关联就写“只做条件相关，不作因果解释”" },
  estimand: { type: "string", minLength: 1, description: "目标估计量（可选），如 Coefficient / ATT / LATE / RD_Robust / Threshold / Indirect_Effect" },
}
export const freeSpecToolSpec = {
  name: "research_spec",
  description: "提交主规格并等待用户确认。主估计前须确认，实质变化重新提交。confirmed=false 时按 userFeedback 修改。当前为标准模式，因果/非线性方法请写明 estimand（如 ATT、LATE、RD_Robust、Threshold、Indirect_Effect）。确认后请编写单一可复现脚本（如 analysis.py）从 ../inputs/ 读取原始数据并用 save_result 或 save_structured_result 保存主结果 JSON 与 sample_flow.json，随后调用 research_deliver（必须提供 entrypoint、mainResult 与 method，由后端在干净目录逐字节重跑校验通过后发布正式交付）并调用 research_report 生成标准论文表图。",
  inputSchema: { type: "object", additionalProperties: false, required: SPEC_REQUIRED, properties: SPEC_BASE_PROPERTIES },
}
export const specToolSpec = {
  name: "research_spec",
  description: "提交主规格并等待用户确认；含 execution 时先预览读取/处理并校验合并键。主估计前须确认，实质变化重新提交，confirmed=false 按 userFeedback 修改。字段使用实际列名。",
  inputSchema: { type: "object", additionalProperties: false, required: SPEC_REQUIRED, properties: {
    ...SPEC_BASE_PROPERTIES, clusterBy: { ...SPEC_BASE_PROPERTIES.clusterBy, maxItems: 2 },
    execution: { ...executionPlanSchema, description: "有限受管执行计划；y/x/controls/FE/cluster 取主规格顶层字段。" } } },
}
const list = (v: unknown, field: string, max = 30): string[] => {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== "string")) throw new Error(`${field} 必须是字符串数组（最多 ${max} 项）`)
  return v.map((x: string) => clip(x, 120)).filter(Boolean)
}
const need = (v: unknown, field: string) => { const t = clip(v); if (!t) throw new Error(`${field} 不能为空`); return t }
export function parseMainSpec(a: any): MainSpec {
  if (!a || typeof a !== "object") throw new Error("参数必须是对象")
  if (a.execution !== undefined) {
    const exactText = (value: unknown, field: string, max = 256): string => {
      if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value) > max || Buffer.from(value).toString("utf8") !== value) throw new Error(`${field} 必须是完整有效文本，不能截断或转换`)
      return value
    }
    const exactList = (value: unknown, field: string, max: number): string[] => {
      if (value === undefined) return []
      if (!Array.isArray(value) || value.length > max) throw new Error(`${field} 必须是字符串数组`)
      return value.map(v => exactText(v, field))
    }
    const estimand = a.estimand !== undefined ? exactText(a.estimand, "estimand", 120) : undefined
    const s: MainSpec = { dependent: exactText(a.dependent, "dependent"), explanatory: exactList(a.explanatory, "explanatory", 10), controls: exactList(a.controls, "controls", 30), sample: norm(exactText(a.sample, "sample", MAX_FIELD)),
      fixedEffects: exactList(a.fixedEffects, "fixedEffects", 10), clusterBy: exactList(a.clusterBy, "clusterBy", 2), inference: norm(exactText(a.inference, "inference", MAX_FIELD)), identification: norm(exactText(a.identification, "identification", MAX_FIELD)),
      ...(estimand !== undefined ? { estimand } : {}) }
    return { ...s, execution: parseExecutionPlan(a.execution, s) }
  }
  const explanatory = list(a.explanatory, "explanatory"); if (!explanatory.length) throw new Error("explanatory（核心解释变量）至少一个")
  const estimand = a.estimand !== undefined && a.estimand !== null ? clip(a.estimand, 120) : ""
  return { dependent: need(a.dependent, "dependent（被解释变量）"), explanatory, controls: list(a.controls, "controls"), sample: need(a.sample, "sample（样本范围）"),
    fixedEffects: list(a.fixedEffects, "fixedEffects"), clusterBy: list(a.clusterBy, "clusterBy"), inference: need(a.inference, "inference（推断方式，如稳健/聚类及口径）"), identification: need(a.identification, "identification（识别假设或识别策略）"),
    ...(estimand ? { estimand } : {}) }
}
const cardNames = (s: MainSpec, names: string[], empty = "") => s.execution ? JSON.stringify(names) : names.join("、") || empty
export const specCard = (s: MainSpec): QuestionCard => ({
  title: "主规格卡",
  rows: [
    { label: "被解释变量", value: s.dependent }, { label: "核心解释变量", value: cardNames(s, s.explanatory) }, { label: "控制变量", value: cardNames(s, s.controls, "（无）") },
    { label: "样本范围", value: s.sample }, { label: "固定效应", value: cardNames(s, s.fixedEffects, "（无）") }, { label: "推断方式", value: s.inference + (s.execution || s.clusterBy.length ? `（聚类：${cardNames(s, s.clusterBy)}）` : "") },
    { label: "识别假设", value: s.identification },
    ...(s.estimand ? [{ label: "目标估计量", value: s.estimand }] : []),
    ...(s.execution ? executionRows(s.execution, s.fixedEffects.length > 0) : []),
  ],
})
export const specSummary = (s: MainSpec) => `${s.dependent} ~ ${s.explanatory.join(" + ")}${s.controls.length ? " + " + s.controls.join(" + ") : ""}${s.fixedEffects.length ? " | " + s.fixedEffects.join(" + ") : ""}；${s.inference}`

/** legacy只比当前参数；显式binding还须核private/live与同线程实际指令，run UUID不构成实变。 */
export function reusableMainSpec(w: WorkspacePaths, threadId: string, spec: MainSpec, binding?: ExecutionBinding): LedgerDecision | undefined {
  const current = currentMainSpec(w, threadId)
  if (!current?.spec) return undefined
  try {
    if (JSON.stringify(parseMainSpec(current.spec)) !== JSON.stringify(parseMainSpec(spec))) return undefined
    if (binding && (!current.executionBinding || !sameManagedApproval(w, threadId, spec, current.executionBinding, binding))) return undefined
    return current
  } catch { return undefined }
}
export function confirmMainSpec(w: WorkspacePaths, threadId: string, turnId: string | undefined, spec: MainSpec, binding?: ExecutionBinding, decisionReferenceSHA256?: string): LedgerDecision {
  spec = parseMainSpec(spec)
  if (binding) assertManagedApprovalCurrent(w, threadId, spec, binding)
  const reference = binding && decisionReferenceSHA256 && /^[a-f0-9]{64}$/.test(decisionReferenceSHA256) ? decisionReferenceSHA256 : undefined
  const existing = reusableMainSpec(w, threadId, spec, binding)
  if (existing && (!reference || reference === existing.decisionReferenceSHA256)) return existing
  const content = specSummary(spec); const at = Date.now()
  const d: LedgerDecision = { id: decisionId(threadId, "main_spec", content, randomUUID()), threadId, turnId, kind: "main_spec", content, basis: "用户在界面上确认了主规格卡", decidedBy: "user", at, spec,
    ...(binding ? { executionBinding: binding } : {}), ...(reference ? { decisionReferenceSHA256: reference } : {}) }
  const saved = putDecision(w, d); if (binding && !saved) throw new ManagedApprovalError(); return d
}
export const currentMainSpec = (w: WorkspacePaths, threadId: string): LedgerDecision | undefined => readLedger(w, threadId).filter((d) => d.kind === "main_spec" && d.decidedBy === "user" && d.spec).reverse().sort((a, b) => b.at - a.at)[0]

/** 后续research_run只接specId；权限来自当前user决定及其私有事实，不接模型binding。 */
export function readApprovedManagedSpec(w: WorkspacePaths, threadId: string, specId: string) {
  const decision = currentMainSpec(w, threadId)
  if (!decision || decision.id !== specId || !decision.spec?.execution || !decision.executionBinding) throw new ManagedApprovalError()
  const prepared = assertManagedApprovalCurrent(w, threadId, parseMainSpec(decision.spec), decision.executionBinding)
  return { decision, prepared }
}

// ---- 样本流转表 ----
export function checkSampleFlow(doc: any): string[] {
  if (!doc || typeof doc !== "object" || doc.schema !== "sample_flow" || doc.version !== 1) return ["不是样本流转文件（schema 不对）"]
  if (!Array.isArray(doc.steps)) return ["steps 不是列表"]
  const out: string[] = []; let prev: number | null = Number.isInteger(doc.startRows) && doc.startRows >= 0 ? doc.startRows : null
  if (prev === null) out.push("startRows 不是非负整数")
  doc.steps.forEach((s: any, i: number) => {
    if (!s || !Number.isInteger(s.before) || s.before < 0 || !Number.isInteger(s.after) || s.after < 0 || !Number.isInteger(s.dropped)) { out.push(`第 ${i + 1} 步缺少有效数值字段`); return }
    if (prev !== null && s.before !== prev) out.push(`第 ${i + 1} 步前的行数 ${s.before} 与上一步之后 ${prev} 对不上`)
    if (s.dropped !== s.before - s.after) out.push(`第 ${i + 1} 步 dropped 不等于 before-after`)
    if (s.merge !== undefined && s.merge !== null) {
      const mg = s.merge, numsOk = !!mg && typeof mg === "object" && !Array.isArray(mg) && ["leftRows", "rightRows", "matched", "leftOnly", "rightOnly"].every((k) => Number.isInteger(mg[k]) && mg[k] >= 0)
      const nullOk = mg?.nullKeyRows === undefined || mg?.nullKeyRows === null || (!!mg.nullKeyRows && typeof mg.nullKeyRows === "object" && !Array.isArray(mg.nullKeyRows) && Object.values(mg.nullKeyRows).every((v) => Number.isInteger(v) && (v as number) >= 0))
      const metaOk = numsOk && nullOk && typeof mg.rightName === "string" && mg.rightName.trim().length > 0 && Array.isArray(mg.on) && mg.on.length > 0 && mg.on.every((k: unknown) => typeof k === "string" && k.trim().length > 0) && ["inner", "left", "right", "outer"].includes(mg.how) && ["one_to_one", "many_to_one", "one_to_many", "many_to_many"].includes(mg.relationship)
      if (!metaOk) { out.push(`第 ${i + 1} 步 merge 血缘字段无效`) } else {
        const lc = mg.leftRows - mg.leftOnly, rc = mg.rightRows - mg.rightOnly
        if (mg.leftRows !== s.before || lc < 0 || rc < 0 || mg.matched < Math.max(lc, rc) || mg.matched > lc * rc) out.push(`第 ${i + 1} 步 merge 血缘计数超出覆盖范围`)
        if (((mg.relationship === "one_to_one" || mg.relationship === "many_to_one") && mg.matched + mg.leftOnly !== mg.leftRows) || ((mg.relationship === "one_to_one" || mg.relationship === "one_to_many") && mg.matched + mg.rightOnly !== mg.rightRows)) out.push(`第 ${i + 1} 步 merge 匹配数与基数约束对不上`)
        if (s.after !== (mg.how === "inner" ? mg.matched : mg.how === "left" ? mg.matched + mg.leftOnly : mg.how === "right" ? mg.matched + mg.rightOnly : mg.matched + mg.leftOnly + mg.rightOnly)) out.push(`第 ${i + 1} 步 merge 合并后行数与 after 对不上`)
      }
    }
    prev = s.after
  })
  if (prev !== null && (!Number.isInteger(doc.finalRows) || doc.finalRows < 0 || doc.finalRows !== prev)) out.push(`finalRows ${doc.finalRows} 与最后一步之后 ${prev} 对不上`)
  return out
}

// ---- 数据构造证据（data_checks.json）----
export function checkDataChecks(doc: any): string[] {
  if (!doc || typeof doc !== "object" || doc.schema !== "data_checks" || doc.version !== 1) return ["不是数据校验文件（schema 不对）"]
  const out: string[] = []
  ;(Array.isArray(doc.merges) ? doc.merges : []).forEach((m: any, i: number) => {
    if (!m || !["matched", "left_only", "right_only", "left_rows", "right_rows", "result_rows"].every((k) => Number.isInteger(m[k]))) { out.push(`第 ${i + 1} 条合并记录缺少数值字段`); return }
    if ((m.relationship === "one_to_one" || m.relationship === "many_to_one") && m.matched + m.left_only !== m.left_rows) out.push(`第 ${i + 1} 条合并：匹配 ${m.matched} + 仅左 ${m.left_only} 不等于左表行数 ${m.left_rows}`)
  })
  if (!Array.isArray(doc.variables ?? []) || !Array.isArray(doc.periods ?? [])) out.push("variables 或 periods 不是列表")
  return out
}
const n0 = (v: unknown) => (Number.isInteger(v) ? (v as number) : 0)
export function summarizeDataChecks(doc: any): DataChecksSummary {
  return {
    merges: (doc.merges ?? []).slice(0, 20).map((m: any) => ({ left: clip(m.left, 60), right: clip(m.right, 60), on: (m.on ?? []).map((x: unknown) => clip(x, 40)).slice(0, 6), relationship: clip(m.relationship, 20), how: clip(m.how, 10),
      leftRows: n0(m.left_rows), rightRows: n0(m.right_rows), matched: n0(m.matched), leftOnly: n0(m.left_only), rightOnly: n0(m.right_only), resultRows: n0(m.result_rows) })),
    variables: (doc.variables ?? []).slice(0, 40).map((v: any) => ({ column: clip(v.column, 60), ...(v.unit ? { unit: clip(v.unit, 20) } : {}), rows: n0(v.rows), missing: n0(v.missing),
      ...(Number.isInteger(v.below_min) ? { belowMin: v.below_min } : {}), ...(Number.isInteger(v.above_max) ? { aboveMax: v.above_max } : {}), ...(Number.isInteger(v.magnitude_spread) ? { magnitudeSpread: v.magnitude_spread } : {}), ...(Number.isInteger(v.not_allowed) ? { notAllowed: v.not_allowed } : {}) })),
    periods: (doc.periods ?? []).slice(0, 10).map((p: any) => ({ column: clip(p.column, 60), monthDayCounts: Object.fromEntries(Object.entries(p.month_day_counts ?? {}).slice(0, 24).map(([k, v]) => [clip(k, 10), n0(v)])) })),
  }
}
const DATA_EXT = /\.(csv|tsv|xlsx?|xlsm|parquet|pq|dta|sav|zsav)$/i

// ---- 方法声明、必做诊断与手写估计量的验证 ----
export type KindReq = { label: string; required: string[]; recommended: string[]; source?: string }
type ScalarFieldRule = { type: "number" | "integer" | "boolean" | "nonEmptyString"; min?: number; max?: number; exclusiveMin?: boolean; equals?: boolean | string | number }
type ValidatorCondition = {
  anyField?: string[]
  path?: string
  type: "number" | "integer" | "boolean" | "nonEmptyString" | "nonEmptyArray" | "nonEmptyCollection" | "numberOrNonEmptyCollection" | "saveResultCoefficients" | "heterogeneityRobustResult"
  min?: number
  max?: number
  exclusiveMin?: boolean
  equals?: boolean | string | number
  itemRequiresNumberAny?: string[]
  itemRequiresObjectGroups?: { anyField: string[]; type: "number" | "integer"; min?: number; exclusiveMin?: boolean }[]
  collectionValueType?: "numberOrMetricObject"
}
type DiagnosticValidatorRule = {
  aliases?: string[]
  anyOfGroups: ValidatorCondition[][]
  optionalFieldChecks?: Record<string, ScalarFieldRule>
  csvColumnsAny?: string[]
  textKeywordsAny?: string[]
}
type MethodRequirementsConfig = { kinds: Record<string, KindReq>; validators?: Record<string, DiagnosticValidatorRule> }
let reqCache: { file: string; config: MethodRequirementsConfig } | undefined
const methodConfig = (): MethodRequirementsConfig => {
  const cfgPath = path.join(path.dirname(paths.baseInstructions), "method-requirements.json")
  if (!reqCache || reqCache.file !== cfgPath) {
    reqCache = { file: cfgPath, config: JSON.parse(readFileSync(cfgPath, "utf8")) as MethodRequirementsConfig }
  }
  return reqCache.config
}
export const methodRequirements = (): Record<string, KindReq> => methodConfig().kinds
export const methodValidators = (): Record<string, DiagnosticValidatorRule> => methodConfig().validators ?? {}
/** 必做诊断缺失时：flag（默认）只在交付卡上标出；refuse 拒绝交付。口径由用户定，这里只提供开关。 */
export const diagnosticsStrictness = (): "flag" | "refuse" => ((process.env.KAUSAL_DIAGNOSTICS_STRICTNESS ?? process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS) === "refuse" ? "refuse" : "flag")
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const isPlainObject = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const HETEROGENEITY_ROBUST_RESULT_RE = /did2s|callaway|sant['’]?anna|csdid|sunab|sun[_\s-]*abraham|borusyak|gardner|imputation|dcdh|chaisemartin|multiplegt|stacked[_\s-]*did|etwfe|wooldridge/i
function isSaveResultColumnarCoefficients(value: unknown): boolean {
  if (!isPlainObject(value) || !Array.isArray(value.names) || !Array.isArray(value.estimate)) return false
  const n = value.names.length
  if (n === 0 || value.estimate.length !== n) return false
  if (!value.names.every((x: unknown) => typeof x === "string" && x.trim().length > 0)) return false
  if (!value.estimate.every((x: unknown) => x === null || finite(x)) || !value.estimate.some((x: unknown) => finite(x))) return false
  const okArr = (arr: unknown, pred: (v: number) => boolean) => arr === undefined || (Array.isArray(arr) && arr.length === n && arr.every((x: unknown) => x === null || (finite(x) && pred(x))))
  if (!okArr(value.p, v => v >= 0 && v <= 1) || !okArr(value.std_error, v => v >= 0) || !okArr(value.t, () => true) || !okArr(value.ci_low, () => true) || !okArr(value.ci_high, () => true)) return false
  if (Array.isArray(value.ci_low) && Array.isArray(value.ci_high)) {
    for (let i = 0; i < n; i++) if (finite(value.ci_low[i]) && finite(value.ci_high[i]) && value.ci_low[i] > value.ci_high[i]) return false
  }
  return (Array.isArray(value.p) && value.p.some(finite)) || (Array.isArray(value.std_error) && value.std_error.some(finite)) || (Array.isArray(value.ci_low) && Array.isArray(value.ci_high) && value.ci_low.some((x: unknown, i: number) => finite(x) && finite(value.ci_high[i])))
}
const isHeterogeneityRobustResult = (doc: Record<string, any>): boolean =>
  HETEROGENEITY_ROBUST_RESULT_RE.test([doc.method, doc.model_class, doc.spec, doc.label, doc.extra?.statspai?.method, doc.extra?.statspai?.function].filter((x): x is string => typeof x === "string").join(" "))
const isSaveResultDoc = (doc: Record<string, any>): boolean => doc.schema_version === 2 && isSaveResultColumnarCoefficients(doc.coefficients)
const isValidSaveResultDf = (value: unknown): boolean => value === null || (isPlainObject(value) && Object.values(value).every(v => v === null || (finite(v) && v >= 0)))
const DISALLOWED_DIAGNOSTIC_SCHEMAS = new Set(["sample_flow", "data_checks", "killstata_data_profile", "validation", "killstata_research_state", "killstata_report"])
function resolveValidatorEntry(diagName: string): { canonical: string; rule: DiagnosticValidatorRule | undefined } {
  const key = base(diagName)
  const validators = methodValidators()
  if (Object.hasOwn(validators, key)) return { canonical: key, rule: validators[key] }
  for (const [canonical, rule] of Object.entries(validators)) {
    if (rule.aliases?.some(alias => base(alias) === key)) return { canonical, rule }
  }
  return { canonical: key, rule: undefined }
}
function readPathValue(doc: Record<string, any>, dotPath: string): unknown {
  let current: any = doc
  for (const segment of dotPath.split(".")) {
    if (!isPlainObject(current) || !Object.hasOwn(current, segment)) return undefined
    current = current[segment]
  }
  return current
}
function matchesScalarRule(value: unknown, rule: ScalarFieldRule): boolean {
  if (rule.equals !== undefined && value !== rule.equals) return false
  switch (rule.type) {
    case "boolean":
      return typeof value === "boolean"
    case "nonEmptyString":
      return typeof value === "string" && value.trim().length > 0
    case "number":
    case "integer": {
      if (!finite(value)) return false
      if (rule.type === "integer" && !Number.isSafeInteger(value)) return false
      if (rule.min !== undefined && (rule.exclusiveMin ? value <= rule.min : value < rule.min)) return false
      if (rule.max !== undefined && value > rule.max) return false
      return true
    }
  }
}
function matchesConditionValue(value: unknown, cond: ValidatorCondition): boolean {
  if (value === undefined) return false
  switch (cond.type) {
    case "boolean":
    case "nonEmptyString":
    case "number":
    case "integer":
      return matchesScalarRule(value, { ...cond, type: cond.type })
    case "nonEmptyArray":
      if (!Array.isArray(value) || value.length === 0) return false
      if (cond.itemRequiresObjectGroups?.length) {
        return value.every(item =>
          isPlainObject(item) && cond.itemRequiresObjectGroups!.every(group =>
            group.anyField.some(key => Object.hasOwn(item, key) && matchesScalarRule(item[key], group)),
          ),
        )
      }
      if (!cond.itemRequiresNumberAny?.length) return true
      return value.every(item =>
        finite(item) || (isPlainObject(item) && cond.itemRequiresNumberAny!.some(key => finite(item[key]))),
      )
    case "nonEmptyCollection": {
      const items = Array.isArray(value) ? value : isPlainObject(value) ? Object.values(value) : []
      if (items.length === 0) return false
      if (cond.collectionValueType === "numberOrMetricObject") {
        return items.every(item =>
          finite(item) || (isPlainObject(item) && ["estimate", "coef", "tau", "att", "pointEstimate"].some(k => finite(item[k]))),
        )
      }
      return true
    }
    case "numberOrNonEmptyCollection":
      return finite(value) || (Array.isArray(value) && value.length > 0) || (isPlainObject(value) && Object.keys(value).length > 0)
    case "saveResultCoefficients": return isSaveResultColumnarCoefficients(value)
    default: return false
  }
}
function matchesCondition(doc: Record<string, any>, cond: ValidatorCondition): boolean {
  if (cond.type === "heterogeneityRobustResult") return isHeterogeneityRobustResult(doc)
  if (cond.path) return matchesConditionValue(readPathValue(doc, cond.path), cond)
  if (cond.anyField?.length) {
    return cond.anyField.some(field => Object.hasOwn(doc, field) && matchesConditionValue(doc[field], cond))
  }
  return false
}
function hasMeaningfulNumericField(value: unknown, keyName = "", depth = 0): boolean {
  if (depth > 8) return false
  if (finite(value)) return keyName !== "version" && keyName !== "schema_version"
  if (Array.isArray(value)) return value.some(item => hasMeaningfulNumericField(item, "", depth + 1))
  if (isPlainObject(value)) return Object.entries(value).some(([k, v]) => hasMeaningfulNumericField(v, k, depth + 1))
  return false
}
const csvHeaderTokens = (cell: string) =>
  cell.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
const csvHeaderMatches = (headerCells: string[], candidates: string[]) =>
  headerCells.some(cell => {
    const lower = cell.trim().toLowerCase()
    const tokens = csvHeaderTokens(cell)
    return candidates.some(col => {
      const c = col.toLowerCase()
      if (lower === c || tokens.includes(c)) return true
      return c.length >= 3 && tokens.some(t => t.startsWith(c))
    })
  })
function splitDelimitedRow(line: string, delimiter: string): string[] {
  if (delimiter === "\t") return line.split("\t").map(cell => cell.trim())
  const out: string[] = []
  let current = "", inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { current += '"'; i++ }
      else inQuotes = !inQuotes
    } else if (ch === delimiter && !inQuotes) {
      out.push(current.trim()); current = ""
    } else {
      current += ch
    }
  }
  out.push(current.trim())
  return out
}
export function checkSmokePayload(doc: any): string[] {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return ["smoke_check 必须是对象"]
  if (!finite(doc.truth) || !finite(doc.estimate)) return ["smoke_check 缺少有限数值字段 truth 或 estimate"]
  const minRatio = finite(doc.min_ratio) ? Number(doc.min_ratio) : 0.1
  const maxRatio = finite(doc.max_ratio) ? Number(doc.max_ratio) : 10.0
  if (minRatio <= 0 || minRatio > maxRatio) return ["smoke_check 的 min_ratio/max_ratio 范围无效"]
  const out: string[] = []
  const truth = Number(doc.truth), estimate = Number(doc.estimate)
  const expectedSign = truth === 0 ? true : ((estimate > 0) === (truth > 0))
  if (!expectedSign) out.push(`smoke_check 符号与合成真值相反（truth=${truth}，estimate=${estimate}）`)
  if (truth !== 0) {
    const ratio = Math.abs(estimate / truth)
    if (ratio < minRatio || ratio > maxRatio) out.push(`smoke_check 量级偏差过大（|estimate/truth|=${ratio.toPrecision(4)}）`)
  } else if (Math.abs(estimate) > 1.0) {
    out.push(`smoke_check 零真值偏移过大（estimate=${estimate}）`)
  }
  if (Object.hasOwn(doc, "sign_matched") && doc.sign_matched !== expectedSign) out.push("smoke_check.sign_matched 与数字计算结果不一致")
  if (doc.passed !== true) out.push("smoke_check 未通过")
  return out
}
/** 与引擎 validation.check_validation 同一套规则：passed 必须等于按文件里的数字重新算出的结论。 */
export function checkValidation(doc: any): string[] {
  if (!doc || typeof doc !== "object" || doc.schema !== "validation" || doc.version !== 1) return ["不是验证文件（schema 不对）"]
  const out: string[] = []
  if (doc.kind === "recovery") {
    for (const k of ["truth", "reps", "tol", "mean_estimate", "bias"]) if (!finite(doc[k])) out.push(`缺少数值字段 ${k}`)
    if (!out.length) {
      if (doc.reps < 50) out.push(`reps ${doc.reps} 少于 50`)
      if (Math.abs(doc.bias - (doc.mean_estimate - doc.truth)) > 1e-9 * Math.max(1, Math.abs(doc.truth))) out.push("bias 与 mean_estimate-truth 对不上")
      if (doc.passed !== (Math.abs(doc.bias) <= doc.tol)) out.push("passed 与按数字重新算出的结论不一致")
    }
  } else if (doc.kind === "crosscheck") {
    for (const k of ["value", "reference", "tol", "abs_diff"]) if (!finite(doc[k])) out.push(`缺少数值字段 ${k}`)
    if (!out.length) {
      if (Math.abs(doc.abs_diff - Math.abs(doc.value - doc.reference)) > 1e-9 * Math.max(1, Math.abs(doc.value))) out.push("abs_diff 与 |value-reference| 对不上")
      if (doc.passed !== (Math.abs(doc.value - doc.reference) <= doc.tol)) out.push("passed 与按数字重新算出的结论不一致")
    }
  } else if (doc.kind === "smoke") {
    return checkSmokePayload(doc)
  } else out.push("kind 必须是 recovery、crosscheck 或 smoke")
  return out
}
export function validateDiagnosticFile(w: WorkspacePaths, diagName: string, rel: string): { ok: boolean; note: string } {
  let full: string
  try { full = resolveOutput(w, rel) } catch { return { ok: false, note: "文件无法读取或为符号链接" } }
  let sz = 0
  try {
    const st = lstatSync(full)
    if (!st.isFile() || st.isSymbolicLink()) return { ok: false, note: "文件无法读取或为符号链接" }
    sz = st.size
  } catch { return { ok: false, note: "文件无法读取" } }
  if (sz < 10) return { ok: false, note: "文件为空或里面没有数字" }
  if (sz > 2 * 1024 * 1024) return { ok: false, note: "诊断文件超过 2MB 限制" }

  const ext = path.extname(rel).toLowerCase()
  if ([".png", ".jpg", ".jpeg", ".pdf"].includes(ext)) return { ok: true, note: "已交付" }
  let rawText: string
  let isStrictJson = false
  let parsedJsonDoc: unknown = undefined
  let hasParsedJsonDoc = false
  try {
    const buf = readFileSync(full)
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(buf)
    const trimStart = decoded.trimStart()
    isStrictJson = ext === ".json" || (ext === "" && (trimStart.startsWith("{") || trimStart.startsWith("[")))
    if (isStrictJson) {
      rawText = decoded
    } else {
      if (trimStart.startsWith("{")) {
        try {
          const maybeDoc = JSON.parse(decoded)
          if (isPlainObject(maybeDoc)) {
            parsedJsonDoc = maybeDoc
            hasParsedJsonDoc = true
          }
        } catch {}
      }
      if (hasParsedJsonDoc) {
        rawText = decoded
      } else {
        let end = Math.min(decoded.length, 200_000)
        if (end < decoded.length && (decoded.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--
        rawText = decoded.slice(0, end)
      }
    }
  } catch {
    return { ok: false, note: "诊断文件不是有效的 UTF-8 文本" }
  }
  if (ext === ".svg") {
    return /<svg[\s>]/i.test(rawText) ? { ok: true, note: "已交付" } : { ok: false, note: "SVG 诊断图格式无效" }
  }

  const { canonical: canonicalDiag, rule } = resolveValidatorEntry(diagName)
  if (isStrictJson || hasParsedJsonDoc) {
    let doc: unknown = parsedJsonDoc
    if (!hasParsedJsonDoc) {
      try { doc = JSON.parse(rawText) } catch { return { ok: false, note: "诊断 JSON 格式无效" } }
    }
    if (!isPlainObject(doc) || Object.keys(doc).length === 0) return { ok: false, note: "诊断 JSON 不能为空对象" }
    if (typeof doc.schema === "string" && DISALLOWED_DIAGNOSTIC_SCHEMAS.has(doc.schema)) {
      return { ok: false, note: "文件 schema 不是诊断结果" }
    }
    if (doc.schema === "diagnostic" && typeof doc.kind === "string") {
      const docKind = resolveValidatorEntry(doc.kind).canonical
      if (docKind !== canonicalDiag) return { ok: false, note: `诊断文件 kind（${doc.kind}）与声明（${diagName}）不一致` }
    }
    if (rule) {
      const notApplicable =
        doc.applicable === false ||
        Object.values(doc).some(v => isPlainObject(v) && v.applicable === false)
      for (const [field, fieldRule] of Object.entries(rule.optionalFieldChecks ?? {})) {
        if (!Object.hasOwn(doc, field) || doc[field] === undefined) continue
        if (doc[field] === null && notApplicable) continue
        if (field === "df" && isSaveResultDoc(doc) && isValidSaveResultDf(doc[field])) continue
        if (!matchesScalarRule(doc[field], fieldRule)) return { ok: false, note: `诊断字段 ${field} 数值或类型无效` }
      }
      if (canonicalDiag === "heterogeneity_robust_estimator" && isSaveResultDoc(doc) && !isHeterogeneityRobustResult(doc)) {
        return { ok: false, note: `缺少 ${diagName} 稳健估计量标识` }
      }
      const matched = rule.anyOfGroups.some(group => group.every(cond => matchesCondition(doc, cond)))
      if (!matched) return { ok: false, note: `缺少 ${diagName} 必需的结构化统计字段` }
      return { ok: true, note: "已交付" }
    }
    const notApplicableWithReason = doc.applicable === false && typeof (doc.reason ?? doc.note) === "string" && (doc.reason ?? doc.note).trim().length > 0
    if (!notApplicableWithReason && !hasMeaningfulNumericField(doc)) {
      return { ok: false, note: "诊断 JSON 缺少数值统计字段" }
    }
    return { ok: true, note: "已交付" }
  }

  if (ext === ".csv" || ext === ".tsv") {
    if (!/\d/.test(rawText)) return { ok: false, note: "文件为空或里面没有数字" }
    const delimiter = ext === ".tsv" ? "\t" : ","
    const lines = rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    if (lines.length < 2) return { ok: false, note: "诊断表格至少需要表头和数据行" }
    const header = splitDelimitedRow(lines[0]!, delimiter)
    const hasAlphaHeader = header.some(cell => /[A-Za-z\u4e00-\u9fff]/.test(cell) && !/^-?\d+(?:\.\d+)?$/.test(cell))
    if (!hasAlphaHeader) return { ok: false, note: "诊断表格缺少有效列名表头" }
    const dataRows = lines.slice(1).map(l => splitDelimitedRow(l, delimiter))
    const hasValidDataRow = dataRows.some(row =>
      row.length === header.length && row.some(cell => cell !== "" && Number.isFinite(Number(cell))),
    )
    if (!hasValidDataRow) return { ok: false, note: "诊断表格缺少与表头匹配的数值数据行" }
    if (rule?.csvColumnsAny?.length) {
      if (!csvHeaderMatches(header, rule.csvColumnsAny)) {
        return { ok: false, note: `诊断表格缺少 ${diagName} 相关列` }
      }
    }
    return { ok: true, note: "已交付" }
  }

  if (!/\d/.test(rawText)) return { ok: false, note: "文件为空或里面没有数字" }
  const hasMeaningfulLabel = /[A-Za-z\u4e00-\u9fff]{2,}/.test(rawText)
  const hasLabeledMetric = /[A-Za-z\u4e00-\u9fff_][A-Za-z0-9_\u4e00-\u9fff\s()-]{0,40}[:=≈]\s*-?\d+(?:\.\d+)?/.test(rawText)
  const hasMarkdownTable = /^\|[^|\n]*[A-Za-z\u4e00-\u9fff][^|\n]*\|[^|\n]*-?\d+(?:\.\d+)?[^|\n]*\|/m.test(rawText)
  if (!hasMeaningfulLabel || (!hasLabeledMetric && !hasMarkdownTable)) {
    return { ok: false, note: "诊断文本缺少结构化统计指标或说明标签" }
  }
  if (rule?.textKeywordsAny?.length) {
    const lower = rawText.toLowerCase()
    const matchesKeyword = (kw: string) => {
      const target = kw.toLowerCase()
      if (/^[a-z][=:]$/.test(target)) {
        return new RegExp(`\\b${target[0]}\\s*[=:]`).test(lower)
      }
      return lower.includes(target)
    }
    if (!rule.textKeywordsAny.some(matchesKeyword)) {
      return { ok: false, note: `诊断文本缺少 ${diagName} 相关统计描述` }
    }
  }
  return { ok: true, note: "已交付" }
}
function stripNegatedMethodPhrases(raw: string): string {
  const posTrans = "(?:\\b(?:just|only|instead|but|rather|using|with|use|apply|run)\\b|仅用|只用|而是|改用|采用|使用)"
  const paren = `(?:\\((?![^()]*?${posTrans})[^()]*\\)|（(?![^（）]*?${posTrans})[^（）]*）)`
  const atom = `(?:${paren}|[^.;,:\\n，。；：()（）])`
  const listItem = `(?:${paren}|(?!${posTrans}|\\b(?:no|not|without|neither|never|cannot|(?:ca|wo|do|does|did|would|should|could)n['’]t)\\b)[^.;,:\\n，。；：()（）])`
  const term = `(?:$|\\((?=[^()]*?${posTrans}|[^()]*$)|（(?=[^（）]*?${posTrans}|[^（）]*$)|[.;,:\\n，。；：)）]|${posTrans})`
  const enNeg = new RegExp(
    `\\b(?:without|no|not(?!\\s+(?:only|just)\\b)(?:\\s+using)?|neither|never|cannot|(?:ca|wo|do|does|did|would|should|could)n['’]t|exclud(?:e|ed|es|ing)|avoid(?:ing|s|ed)?|rather\\s+than|instead\\s+of|unlike)\\s+(?!\\s)${atom}+?(?:(?:,\\s*(?!\\s)${listItem}+?)*(?:,\\s*|\\s+)(?:or|and|nor)\\s+(?!\\s|${posTrans})${atom}+?)?(?=${term})`,
    "gi",
  )
  const cjkNeg = new RegExp(
    `(?:不使用|不采用|未采用|未使用|未用|不含|没有|无需|不用|并非|避免|排除|放弃)(?:使用|采用)?\\s*(?!\\s)${atom}+?(?=${term})`,
    "g",
  )
  const cjkFei = new RegExp(
    `非\\s*(?:工具变量|双重差分|断点回归|倾向得分(?:匹配)?|事件研究|固定效应|(?:2sls|iv2sls|iv_2sls|staggered|matching|feols|panel_fe|fe|ols|iv|did|rdd|psm)\\b)(?:\\s*${paren})?`,
    "gi",
  )
  return raw
    .replace(enNeg, " ")
    .replace(/\bnon[-\s]+(?:iv|2sls|iv2sls|iv_2sls|did|staggered|rdd|psm|matching|fe|ols)\b/gi, " ")
    .replace(cjkNeg, " ")
    .replace(cjkFei, " ")
}
export function inferMethodKind(spec?: MainSpec | null, results?: ResultSummary[]): string | null {
  const reqs = methodRequirements()
  const rawCandidates = [
    spec?.identification ?? "",
    spec?.inference ?? "",
    ...(results ?? []).flatMap(r => [r.library ?? "", r.modelClass ?? "", r.spec ?? "", r.label ?? ""]),
  ].join(" ").toLowerCase()
  const candidates = stripNegatedMethodPhrases(rawCandidates)
  if (!candidates.trim()) return null
  if (/staggered|did2s|callaway|sun.?abraham|borusyak|bacon/.test(candidates) && reqs.staggered_did) return "staggered_did"
  if (/event.?study|事件研究/.test(candidates) && reqs.event_study) return "event_study"
  if (/\b(?:iv|2sls|iv2sls|iv_2sls|iv_test)\b|工具变量/.test(candidates) && reqs.iv) return "iv"
  if (/\b(?:rdd|rdrobust|rdd_sharp|rdd_fuzzy)\b|断点回归/.test(candidates) && reqs.rdd) return "rdd"
  if (/\b(?:psm|propensity|aipw|matching)\b|倾向得分/.test(candidates) && reqs.psm) return "psm"
  if (/\b(?:did|did_static)\b|双重差分/.test(candidates) && reqs.did) return "did"
  if (/\b(?:feols|panel_fe|within|fixed.?effects?)\b|固定效应/.test(candidates) || (spec?.fixedEffects?.length ?? 0) > 0) return reqs.panel_fe ? "panel_fe" : null
  if (/\bols\b|线性回归/.test(candidates) && reqs.ols) return "ols"
  return null
}
export type DynamicDataValidatorSpec = {
  name: string
  alternatives?: string[]
  trigger: string
  label: string
  severity: "required" | "warning"
  detail: string
}

const COVARIATE_COL_RE = /^(x\d*|c\d*|cov\w*|ctrl\w*|control\w*)$/i

/** 根据已通过 SHA-256 校验的 DataProfile 结构元特征与主规格上下文，确定性推导动态必做诊断与预检规则（不读取原始数据行）。 */
export function deriveDynamicDataValidators(input: {
  dataProfiles?: Array<{ inputName: string; profile: DataProfile }>
  spec?: MainSpec | null
  results?: ResultSummary[]
  methodKind?: string | null
  promptHint?: string | null
  inputFileCount?: number
  inputNames?: string[]
}): DynamicDataValidatorSpec[] {
  const allProfiles = input.dataProfiles ?? []
  if (!allProfiles.length) return []
  const promptLower = String(input.promptHint ?? "").toLowerCase()
  const activeProfiles = selectActiveDataProfiles({
    allProfiles,
    spec: input.spec,
    results: input.results,
    promptLower,
    inputFileCount: input.inputFileCount,
    inputNames: input.inputNames,
    normalize: base,
  })
  if (!activeProfiles.length) return []

  const out: DynamicDataValidatorSpec[] = []
  const seen = new Set<string>()
  const push = (v: DynamicDataValidatorSpec) => {
    if (seen.has(v.name)) return
    seen.add(v.name)
    out.push(v)
  }

  const targetDep = input.spec?.dependent?.trim() || input.results?.find((r) => r.dependent)?.dependent?.trim() || null
  const specClusters = (input.spec?.clusterBy ?? []).map((c) => base(c))
  const specFes = (input.spec?.fixedEffects ?? []).map((c) => base(c))
  const specTerms = collectFormulaTokens([...(input.spec?.explanatory ?? []), ...(input.spec?.controls ?? [])], base)
  const resultClusterVars = new Set((input.results ?? []).flatMap((r) => r.clusters.variables.filter((v) => !v.startsWith("("))).map((c) => base(c)))
  const methodKind = input.methodKind ?? (input.spec ? inferMethodKind(input.spec, input.results) : null) ?? null

  for (const { inputName, profile } of activeProfiles) {
    const traits = profile.dynamicTraits
    if (!traits) continue

    // 1. 交错处理 DID 异质性稳健估计量检查
    const stag = traits.staggeredTreatment
    const isDidContext = !methodKind || methodKind === "did" || methodKind === "staggered_did" || methodKind === "event_study" || methodKind === "panel_fe" || /did|stagger|event|多时点|交错/.test(promptLower)
    if (stag && stag.cohortCount >= 2 && isDidContext) {
      push({
        name: "heterogeneity_robust_estimator",
        trigger: "data_profile:staggered_treatment",
        label: "交错处理异质性稳健估计量（TWFE 负权重检查）",
        severity: "required",
        detail: `${inputName} 检测到多时点交错处理（${stag.cohortCount} 个队列，处理变量 ${stag.treatmentColumn}），普通 TWFE 存在负权重偏误（negative weight），需提供 heterogeneity_robust_estimator（如 CS-DID / Sun-Abraham / did2s）`,
      })
    }

    // 2. 少聚类（G < 30）野聚类自助法检查
    const clusters = traits.clusterCandidates ?? []
    const hasModelSpecOrResults = Boolean(input.spec) || (input.results?.length ?? 0) > 0
    const relevantClusters = specClusters.length > 0
      ? clusters.filter((c) => specClusters.includes(base(c.column)))
      : resultClusterVars.size > 0
        ? clusters.filter((c) => resultClusterVars.has(base(c.column)))
        : specFes.length > 0
          ? clusters.filter((c) => specFes.includes(base(c.column)))
          : (!hasModelSpecOrResults || (methodKind !== "ols" && methodKind !== "other"))
            ? clusters
            : []
    const fewCluster = relevantClusters.find((c) => c.distinctCount < 30)
    if (fewCluster) {
      push({
        name: "wild_cluster_bootstrap_if_few_clusters",
        trigger: "data_profile:few_clusters",
        label: `少聚类野聚类自助法（G=${fewCluster.distinctCount}<30）`,
        severity: "required",
        detail: `${inputName} 聚类列 ${fewCluster.column} 仅 ${fewCluster.distinctCount} 个簇（<30），需提供 wild_cluster_bootstrap_if_few_clusters`,
      })
    }

    // 3. 二元或高零占比非负因变量 AME / PPML 检查
    const depCands = traits.dependentCandidates ?? []
    const chosenDeps = targetDep
      ? depCands.filter((d) => base(d.column) === base(targetDep))
      : depCands.filter((d) => !COVARIATE_COL_RE.test(d.column) && !specTerms.has(base(d.column)))
    const binaryDep = chosenDeps.find((d) => d.isBinary)
    const ziDep = chosenDeps.find((d) => d.nonNegative && (d.zeroInflated || d.leftCensoredAtZero))
    if (binaryDep) {
      push({
        name: "ame_or_ppml_check",
        alternatives: ["marginal_effect_scale"],
        trigger: "data_profile:binary_dependent",
        label: "二元因变量 AME / 边际效应尺度检查",
        severity: "required",
        detail: `${inputName} 因变量 ${binaryDep.column} 为二元 0/1 变量，需提交 ame_or_ppml_check 或 marginal_effect_scale`,
      })
    } else if (ziDep) {
      const pct = Math.round(ziDep.zeroShare * 100)
      push({
        name: "ame_or_ppml_check",
        alternatives: ["zero_share_check", "marginal_effect_scale"],
        trigger: "data_profile:zero_inflated_dependent",
        label: `非负零膨胀因变量检查（零占比 ${pct}%）`,
        severity: "required",
        detail: `${inputName} 非负因变量 ${ziDep.column} 零值占比达 ${pct}%，需提交 ame_or_ppml_check 或 zero_share_check（建议 PPML/Tobit）`,
      })
    }

    // 4. 高共线性提示（|r| >= 0.98）
    const pairs = traits.collinearPairs ?? []
    const relevantPairs = specTerms.size >= 2
      ? pairs.filter((p) => specTerms.has(base(p.colA)) && specTerms.has(base(p.colB)))
      : pairs
    if (relevantPairs.length > 0) {
      const first = relevantPairs[0]!
      push({
        name: "collinearity_precheck",
        trigger: "data_profile:collinearity",
        label: "高共线性变量预检",
        severity: "warning",
        detail: `${inputName} 变量 ${first.colA} 与 ${first.colB} 高度相关（r=${first.r}），提交主规格时若秩亏将拦截并提示剔除基准项`,
      })
    }
  }
  return out
}

export function computePendingValidators(input: {
  unconfirmedInputs?: string[]
  qualityGate?: DataQualityGateSummary | null
  latestDelivery?: Delivery | null
  spec?: MainSpec | null
  hasRunsOrResults?: boolean
  results?: ResultSummary[]
  verifications?: { verificationId: string; runId: string; executionOutcome: string; differentCount: number }[]
  dataProfiles?: Array<{ inputName: string; profile: DataProfile }>
  promptHint?: string | null
  inputFileCount?: number
  inputNames?: string[]
}): PendingValidator[] {
  const out: PendingValidator[] = []
  const clipDetail = (s: string) => [...s].slice(0, 160).join("")
  for (const name of input.unconfirmedInputs ?? []) {
    out.push({ id: `read:${name}`, kind: "read_confirmation", label: `确认读取方式：${name}`, status: "pending", detail: "Excel 工作表与表头尚未确认" })
  }
  if (input.qualityGate) {
    if (input.qualityGate.status === "blocked") {
      out.push({ id: "quality-gate", kind: "data_quality_gate", label: "数据质量门禁", status: "failed", detail: clipDetail(input.qualityGate.blockers[0] ?? "数据质量门禁未通过") })
    } else if (input.qualityGate.status === "warning") {
      out.push({ id: "quality-gate", kind: "data_quality_gate", label: "数据质量门禁", status: "warning", detail: clipDetail(input.qualityGate.warnings[0] ?? "样本流失超过阈值（已确认）") })
    }
  }
  const delivery = input.latestDelivery ?? null
  const satisfiedDiagnostics = new Set<string>()
  const emittedIds = new Set<string>()
  const pushUnique = (v: PendingValidator) => {
    if (emittedIds.has(v.id)) return
    emittedIds.add(v.id)
    out.push(v)
  }
  if (delivery?.ledger?.estimation) {
    for (const d of delivery.ledger.method?.diagnostics ?? []) {
      if (d.present && d.recomputed !== false) satisfiedDiagnostics.add(d.name)
      if (!d.required) continue
      if (!d.present) {
        pushUnique({ id: `diag:${d.name}`, kind: "method_diagnostic", label: `必做诊断：${d.name}`, status: "failed", detail: clipDetail(d.note || "必做诊断缺失或校验未通过") })
      } else if (d.recomputed === false) {
        pushUnique({ id: `diag-recompute:${d.name}`, kind: "method_diagnostic", label: `重算诊断：${d.name}`, status: "warning", detail: "尚未在干净目录重跑确认" })
      }
    }
    for (const v of delivery.ledger.method?.validation ?? []) {
      if (!v.passed || v.recomputed === false) {
        pushUnique({ id: `val:${v.kind}`, kind: "handwritten_validation", label: `手写验证：${v.kind}`, status: "failed", detail: !v.passed ? "验证未通过" : "未重算确认" })
      }
    }
    if (delivery.reproduction.status === "mismatch" || delivery.reproduction.status === "failed") {
      pushUnique({ id: `repro:${delivery.id}`, kind: "reproduction", label: "交付复现检查", status: "failed", detail: clipDetail(delivery.reproduction.reason || "干净目录重跑未复现") })
    }
  }
  const hasRunsOrResults = Boolean(input.hasRunsOrResults || (input.results?.length ?? 0) > 0)
  if (hasRunsOrResults && !input.spec) {
    pushUnique({ id: "main-spec", kind: "main_spec", label: "确认主规格卡", status: "pending", detail: "已存在估计结果但尚未确认主规格" })
  }
  const inferred = input.spec || hasRunsOrResults ? inferMethodKind(input.spec, input.results) : undefined
  if (!delivery?.ledger?.estimation && (input.spec || hasRunsOrResults)) {
    const req = inferred ? methodRequirements()[inferred] : undefined
    for (const diag of req?.required ?? []) {
      if (!satisfiedDiagnostics.has(diag)) {
        pushUnique({ id: `diag:${diag}`, kind: "method_diagnostic", label: `必做诊断：${diag}`, status: "pending", detail: clipDetail(`${req!.label} 交付前需附 ${diag}`) })
      }
    }
  }
  const dynamicSpecs = deriveDynamicDataValidators({
    dataProfiles: input.dataProfiles,
    spec: input.spec,
    results: input.results,
    methodKind: delivery?.ledger?.method?.kind ?? inferred ?? null,
    promptHint: input.promptHint,
    inputFileCount: input.inputFileCount,
    inputNames: input.inputNames,
  })
  for (const dyn of dynamicSpecs) {
    const namesToCheck = [dyn.name, ...(dyn.alternatives ?? [])]
    if (namesToCheck.some((n) => satisfiedDiagnostics.has(n))) continue
    pushUnique({
      id: `diag:${dyn.name}`,
      kind: "method_diagnostic",
      label: dyn.label,
      status: dyn.severity === "warning" ? "warning" : (delivery?.ledger?.estimation ? "failed" : "pending"),
      trigger: dyn.trigger,
      severity: dyn.severity === "required" ? "blocker" : dyn.severity,
      detail: clipDetail(dyn.detail),
    })
  }
  const verifications = input.verifications ?? []
  if (hasRunsOrResults && verifications.length === 0) {
    pushUnique({ id: "oracle-verification", kind: "oracle_verification", label: "独立统计复算", status: "pending", detail: "尚未执行独立统计验证" })
  }
  for (const v of verifications) {
    if (v.executionOutcome !== "completed" || v.differentCount > 0) {
      pushUnique({
        id: `oracle:${v.verificationId}`,
        kind: "oracle_verification",
        label: "独立统计复算",
        status: "failed",
        detail: clipDetail(v.differentCount > 0 ? `存在 ${v.differentCount} 项复算差异` : `复算状态：${v.executionOutcome}`),
      })
    }
  }
  return out.slice(0, 24)
}

/**
 * 复现之后再核一遍：验证文件和诊断文件必须是入口脚本在干净目录里重跑得到的（逐字节一致），而不是随便放进去的文件。
 * - 手写估计量：recovery、crosscheck 必须被重算确认；不能重算（没有入口脚本、重跑失败、内容对不上）一律拒绝。
 * - 必做诊断：记录是否被重算；严格程度为 refuse 时，没被重算确认的必做诊断也拒绝。flag 时只在账本检查里标出。
 * 返回问题列表（空表示通过）；同时把 recomputed 写进账本里的方法摘要和检查项。
 */
export function applyRecompute(ledger: DeliveryLedger, repro: Reproduction): string[] {
  const m = ledger.method; if (!ledger.estimation || !m) return []
  const matched = new Set(repro.files.filter((f) => f.result === "match").map((f) => f.path))
  const problems: string[] = []
  const why = repro.status === "reproduced" || repro.status === "mismatch" ? "" : `（复现状态：${repro.reason}）`
  for (const v of m.validation ?? []) {
    v.recomputed = matched.has(v.file)
    const label = v.kind === "recovery" ? "模拟恢复真值" : v.kind === "smoke" ? "冒烟自检" : "对照实现"
    ledger.checks.push({ name: `validation_${v.kind}_recomputed`, ok: v.recomputed, note: v.recomputed ? `${label}的验证文件已在干净目录重跑得到，内容一致：${v.file}` : `${label}的验证文件没有被复现重跑确认：${v.file}${why}` })
    if (!v.recomputed) problems.push(`手写估计量的${label}验证文件 ${v.file} 没有被复现重跑确认${why}。验证必须由入口脚本生成：把生成验证文件的代码放进 entrypoint（或 support），并确认干净目录重跑后文件内容逐字节一致。没有被重算的验证不算验证。`)
  }
  for (const d of m.diagnostics) {
    if (!d.present || !d.file) continue
    d.recomputed = matched.has(d.file)
    if (d.required) ledger.checks.push({ name: `diagnostic_${d.name}_recomputed`, ok: d.recomputed, note: d.recomputed ? `诊断 ${d.name} 的文件已在干净目录重跑得到：${d.file}` : `诊断 ${d.name} 的文件只检查了存在，没有被复现重跑确认：${d.file}${why}` })
    if (d.required && !d.recomputed && m.strictness === "refuse") problems.push(`必做诊断 ${d.name} 的文件 ${d.file} 没有被复现重跑确认${why}，当前严格程度为“拒绝交付”。把生成它的代码放进入口脚本。`)
  }
  return problems
}

const hasManagedSource = (value: ManagedDeliveryEvidence | undefined) => value?.version === 1 && typeof value.runId === "string" && typeof value.mainResult === "string" && Array.isArray(value.checks) && value.checks.length > 0 && value.checks.every(c => c.status === "matched")

/** 证据清单：把“有什么能证明结果可信”逐项列出来，没有的也列出来。复现结果在复现之后才知道，所以单独一步生成。 */
export function buildEvidence(l: DeliveryLedger, repro: Reproduction): EvidenceItem[] {
  if (!l.estimation) return []
  const has = (name: string) => l.method?.diagnostics.find((d) => d.name === name)?.present === true
  const val = (k: string) => l.method?.validation?.find((v) => v.kind === k)
  const hand = l.method?.implementation === "handwritten"
  const ev: EvidenceItem[] = []
  const add = (name: string, label: string, status: EvidenceItem["status"], note: string) => ev.push({ name, label, status, note })
  add("reproduction", "干净目录重跑复现", repro.status === "reproduced" ? "present" : "absent", repro.status === "reproduced" ? "已在干净目录里从原始输入重跑，结果文件逐字节一致（只说明可重现，不说明结论成立）" : repro.reason)
  add("main_spec", "主规格经用户确认", l.checks.find((c) => c.name === "main_spec_confirmed")?.ok ? "present" : "absent", l.checks.find((c) => c.name === "main_spec_confirmed")?.note ?? "")
  add("sample_flow", "样本流转可追溯", hasManagedSource(l.managed) || l.sampleFlow ? "present" : "absent", hasManagedSource(l.managed) ? "受管实际处理链、完整来源与物理样本已通过私有完成回执核对" : l.sampleFlow ? `${l.sampleFlow.startRows} → ${l.sampleFlow.finalRows} 行，${l.sampleFlow.steps.length} 步` : "没有衔接正确的样本流转表")
  const smokePassed = l.checks.some((c) => c.name === "validation_smoke" && c.ok)
  add("simulation_recovery", "已知真值的模拟恢复", hand ? (val("recovery")?.passed || smokePassed ? "present" : "absent") : "not_applicable", hand ? (val("recovery") ? `${val("recovery")!.summary}${val("recovery")!.recomputed ? "；已在干净目录重算且一致" : "；没有被重算确认"}` : smokePassed ? "已完成轻量合成真值冒烟自检与数值健全性检查" : "手写估计量缺少模拟恢复或冒烟自检") : "用成熟库实现，没有做模拟恢复（库本身的正确性由库的测试负责）")
  add("cross_implementation", "与独立实现对照", hand ? (val("crosscheck")?.passed ? "present" : smokePassed ? "not_applicable" : "absent") : "not_applicable", hand ? (val("crosscheck") ? `${val("crosscheck")!.summary}${val("crosscheck")!.recomputed ? "；已在干净目录重算且一致" : "；没有被重算确认"}` : smokePassed ? "采用 L3 轻量合成真值冒烟路径（可按需触发完整蒙特卡洛）" : "手写估计量缺少对照实现") : "用成熟库实现，没有另做独立实现对照")
  for (const d of l.method?.diagnostics.filter((x) => x.required) ?? []) add(`diagnostic_${d.name}`, `必做诊断：${d.name}`, d.present ? "present" : "absent", d.present ? `已提供（${d.file}）；${d.recomputed ? "文件已在干净目录重跑得到且一致" : "只检查了文件存在，没有被复现重跑确认"}；后端检查不了做得对不对` : "没有提供")
  add("placebo", "安慰剂/证伪检验", has("placebo") || has("placebo_cutoff") ? "present" : "absent", has("placebo") || has("placebo_cutoff") ? "已提供" : "没有提供（建议项）")
  add("external_comparison", "与外部公开数字对照", has("external_comparison") ? "present" : "absent", has("external_comparison") ? "已提供对照文件；对照的数字来源要你自己核对" : "没有提供。外部数字需要你提供，产品无法自己产生")
  if (l.search) add("spec_log", "全部规格记录", "present", `本研究用 save_result 保存了 ${l.search.saved} 个规格，这次交付报告了 ${l.search.reported} 个${l.search.unreported.length ? `，另有 ${l.search.unreported.length} 个没有交付` : ""}（没用 save_result 保存的规格无法统计）`)
  return ev
}

// ---- 交付前检查 ----
const readJson = (w: WorkspacePaths, rel: string): any => { try { const f = resolveOutput(w, rel); if (statSync(f).size > 2 * 1024 * 1024) return null; return JSON.parse(readFileSync(f, "utf8")) } catch { return null } }
const base = (s: string) => norm(s).toLowerCase()
const FORMULA_FN_RE = /^(?:log|ln|log1p|log10|exp|sqrt|abs|c|i|q|s|bs|ns|poly|scale|center|standardize|att|ate|late|lag|lead|diff|np\.[a-z0-9_]+)$/i
/** 剥离变量/估计量/FE/聚类末尾括号中文或空格备注（如 "firm_id (企业固定效应)"），保留 "log(y)" / "C(省份)" 等公式包裹。 */
export function varIdent(s: string): string {
  const n = norm(s)
  let c = n.replace(/\s*（[^）]*）\s*$/g, "").replace(/\s+\([^)]*\)\s*$/g, "").trim()
  const m = /^(.+?)\(([^)]*[^\x00-\x7f][^)]*)\)$/.exec(c)
  if (m && !FORMULA_FN_RE.test(m[1]!.trim())) c = m[1]!.trim()
  return (c || n).toLowerCase()
}
const canonicalEstimand = (v: unknown) => typeof v === "string" ? varIdent(v).replace(/[\s\-_]+/g, "") : ""
const ESTIMAND_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ["indirecteffect", "acme", "mediation"], ["directeffect", "ade"], ["ate", "cate", "atecate"], ["att", "sdidatt"], ["threshold", "thresholdregression"],
]
export function sameEstimand(a: string, b: string): boolean {
  const ca = canonicalEstimand(a), cb = canonicalEstimand(b)
  if (!ca || !cb) return false
  return ca === cb || ESTIMAND_SYNONYM_GROUPS.some((group) => group.includes(ca) && group.includes(cb))
}
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const INTERACT_SPLIT_RE = /\s*(?:::|:|#|\*|×)\s*|_x_/
const tokenBoundaryMatch = (a: string, b: string) => a === b || new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escapeRegExp(b)}(?:$|[^\\p{L}\\p{N}_])`, "u").test(a)
const matchInteractParts = (parts: string[], segs: string[]) => {
  const match = new Array<number>(segs.length).fill(-1)
  const aug = (pIdx: number, seen: Uint8Array): boolean => {
    for (let j = 0; j < segs.length; j++) {
      if (seen[j] || !tokenBoundaryMatch(segs[j]!, parts[pIdx]!)) continue
      seen[j] = 1
      if (match[j] === -1 || aug(match[j]!, seen)) { match[j] = pIdx; return true }
    }
    return false
  }
  return parts.every((_, i) => aug(i, new Uint8Array(segs.length)))
}
const hasTerm = (names: string[], v: string) => {
  const b = varIdent(v); if (!b) return false
  const parts = b.split(INTERACT_SPLIT_RE).map((s) => s.trim()).filter(Boolean)
  return names.some((n) => {
    const a = varIdent(n)
    if (tokenBoundaryMatch(a, b)) return true
    if (parts.length < 2) return false
    const segs = a.split(INTERACT_SPLIT_RE).map((s) => s.trim()).filter(Boolean)
    return segs.length >= parts.length && matchInteractParts(parts, segs)
  })
}
const NON_CLUSTER_VCOV_RE = /^(?:iid|hc[0-3]|hetero|robust|nonrobust|unadjusted|homoskedastic)$/i
const LINEAR_COEF_COMPAT_ESTIMANDS = new Set(["att", "ate", "cate", "atecate", "late", "itt", "tot", "did", "sdidatt", "rdrobust", "threshold", "thresholdregression", "directeffect", "ade", "indirecteffect", "acme", "mediation", "beta", "slope", "effect", "causaleffect", "treatmenteffect", "eventstudy", "ols"])
function specDiffs(r: { rel: string; rec: any; sum: NonNullable<ReturnType<typeof summarize>> }, spec: MainSpec, methodKind?: string): string[] {
  const diffs: string[] = [], fullNames = extractAllTerms(r.rec).map((t) => t.name)
  const names = fullNames.length ? fullNames : r.sum.terms.map((t) => t.name)
  const specEstimand = canonicalEstimand(spec.estimand), isRd = (r.sum.library ?? "").toLowerCase().includes("rdrobust")
  const isSpUnstruct = (r.sum.library ?? "").toLowerCase() === "statspai" && r.rec?.structured !== true
  const depVal = r.sum.dependent ?? (typeof r.rec?.extra?.dependent === "string" ? r.rec.extra.dependent : null)
  if (depVal !== null) { if (varIdent(depVal) !== varIdent(spec.dependent)) diffs.push(`被解释变量（期望：${spec.dependent}；实际：${depVal}）`) }
  else if (!(isRd && (specEstimand === "rdrobust" || specEstimand === "late" || methodKind === "rdd")) && !(isSpUnstruct && Boolean(specEstimand))) diffs.push(`被解释变量（期望：${spec.dependent}；实际：缺失）`)
  const rawRecEst = canonicalEstimand(r.rec?.estimand ?? r.rec?.extra?.estimand)
  const recEst = rawRecEst === "coefficient" && LINEAR_COEF_COMPAT_ESTIMANDS.has(specEstimand) ? "" : rawRecEst
  const rdEstOk = isRd && (specEstimand === "rdrobust" || specEstimand === "late") && (!recEst || recEst === "rdrobust" || recEst === "late")
  if (specEstimand) {
    const isThr = (r.sum.modelClass ?? "").toLowerCase().includes("threshold") || (r.sum.spec ?? "").toLowerCase().includes("threshold") || (methodKind ?? "").toLowerCase() === "threshold"
    if (recEst && !sameEstimand(recEst, specEstimand) && !rdEstOk) diffs.push(`目标估计量（期望：${spec.estimand}；实际：${String(r.rec?.estimand ?? r.rec?.extra?.estimand)}）`)
    else if (!(sameEstimand(recEst, specEstimand) || rdEstOk || hasTerm(names, spec.estimand!) || names.some((n) => sameEstimand(n, spec.estimand!)) || (specEstimand === "threshold" && isThr) || (!recEst && spec.explanatory.every((v) => hasTerm(names, v))))) {
      diffs.push(`目标估计量/核心解释变量（期望：${spec.estimand} 或 ${spec.explanatory.join("、")}；实际系数：${names.slice(0, 8).join("、") || "无"}）`)
    }
  } else if (!(isRd && methodKind === "rdd")) {
    const missingExp = spec.explanatory.filter((v) => !hasTerm(names, v))
    if (missingExp.length) diffs.push(`核心解释变量（缺失：${missingExp.join("、")}；实际系数：${names.slice(0, 8).join("、") || "无"}）`)
  }
  const specFEs = spec.fixedEffects.map(varIdent).filter(Boolean), rawFEs = r.sum.fixedEffects.map(varIdent).filter(Boolean)
  const twoStageFEs = rawFEs.length === 0 && /^y_hat\s*~/i.test(r.sum.spec ?? "")
    ? [r.rec?.entityVar, r.rec?.timeVar].filter((x): x is string => typeof x === "string" && x.trim().length > 0).map(varIdent) : []
  const resFEs = rawFEs.length ? rawFEs : twoStageFEs
  if (specFEs.length && (resFEs.length === 0 || !specFEs.every((f) => resFEs.includes(f)))) diffs.push(`固定效应（期望：${spec.fixedEffects.join("、")}；实际：${resFEs.join("、") || "无"}）`)
  const specCl = spec.clusterBy.map(varIdent).filter(Boolean), rawCl = r.sum.clusters.variables
  const namedCl = rawCl.filter((v) => !v.startsWith("(")).map(varIdent).filter(Boolean)
  const clOk = specCl.length === 0 || (rawCl.length > 0 && !NON_CLUSTER_VCOV_RE.test((r.sum.vcovType ?? "").trim()) && (namedCl.length > 0 ? specCl.every((c) => namedCl.includes(c)) : rawCl.length >= specCl.length))
  if (!clOk) diffs.push(`聚类标准误（期望：${spec.clusterBy.join("、")}；实际：${namedCl.join("、") || (rawCl.length ? rawCl.join("、") : "无")}）`)
  return diffs
}

/** 判断交付是否包含估计结果；是的话按规则核对账本。problems 非空 → 交付被拒绝。 */
export function assessDelivery(w: WorkspacePaths, threadId: string, args: { summary: string; title: string; method?: any }, files: string[], options: { forceEstimation?: boolean; mainResult?: string; sampleDropConfirmed?: boolean; resolveManaged?: () => ManagedDeliveryEvidence } = {}): { ledger: DeliveryLedger; problems: string[] } {
  const decisions = readLedger(w, threadId)
  const results: { rel: string; rec: any; sum: NonNullable<ReturnType<typeof summarize>> }[] = []
  let flowDoc: any = null; let reportText = ""; let checksDoc: any = null; let invalidFlow = false; let invalidChecks = false
  const flowDocs: any[] = [], checksDocs: any[] = []
  for (const rel of files) {
    if (/\.json$/i.test(rel) || options.resolveManaged) {
      const j = readJson(w, rel), s = j && summarize(j)
      if (s) results.push({ rel, rec: j, sum: s }); else if (j?.schema === "sample_flow") { flowDocs.push(j) } else if (j?.schema === "data_checks") { checksDoc = j; checksDocs.push(j) }
      if (options.resolveManaged && path.basename(rel) === "sample_flow.json" && j?.schema !== "sample_flow") invalidFlow = true
      if (options.resolveManaged && path.basename(rel) === "data_checks.json" && j?.schema !== "data_checks") invalidChecks = true
    }
    if (/\.(md|txt)$/i.test(rel)) { try { reportText += "\n" + readFileSync(resolveOutput(w, rel), "utf8").slice(0, 200_000) } catch {} }
  }
  if (flowDocs.length > 0) {
    flowDoc = flowDocs.reduce((best, cur) => {
      const bestDrop = typeof best?.startRows === "number" && best.startRows > 0 && typeof best?.finalRows === "number" ? (best.startRows - best.finalRows) / best.startRows : -1
      const curDrop = typeof cur?.startRows === "number" && cur.startRows > 0 && typeof cur?.finalRows === "number" ? (cur.startRows - cur.finalRows) / cur.startRows : -1
      return curDrop >= bestDrop ? cur : best
    }, flowDocs[0])
  }
  const estimation = options.forceEstimation === true || results.length > 0 || looksLikeRegressionResult(`${args.title}\n${args.summary}\n${reportText}`)
  const ledger: DeliveryLedger = { estimation, decisions, checks: [] }
  if (!estimation) return { ledger, problems: [] }
  // 规格搜索记录：本研究里用 save_result 保存过的模型 vs 这次交付里报告的模型。没交付的规格会列出来，不让它悄悄消失。
  const delivered = new Set(results.map((r) => r.rel))
  const saved = listResults(w).filter((r) => r.threadId === threadId)
  ledger.search = { saved: saved.length, reported: saved.filter((r) => delivered.has(r.path)).length,
    unreported: saved.filter((r) => !delivered.has(r.path)).slice(0, 30).map((r) => ({ path: r.path, label: r.summary.label, dependent: r.summary.dependent, spec: r.summary.spec })) }
  const problems: string[] = []; const add = (name: string, ok: boolean, note: string, problem?: string) => { ledger.checks.push({ name, ok, note }); if (!ok && problem) problems.push(problem) }

  if (options.resolveManaged) {
    try { ledger.managed = options.resolveManaged() } catch { ledger.managed = { version: 1, runId: null, mainResult: null, checks: [{ name: "private_completed_run", status: "unknown", note: "严格来源核对无法完成，不能借旧匹配规则放行。" }] } }
    const ok = hasManagedSource(ledger.managed), failed = ledger.managed?.checks?.filter(c => c.status !== "matched") ?? []
    add("managed_provenance", ok, ok ? "全部严格工程来源项已核对" : failed.map(c => `${c.name}: ${c.note}`).join("；") || "缺少完整受管来源证据", "受管来源存在未知或错配，不能创建新的正式估计交付。")
    if (!ok) return { ledger, problems }
    const preview = ledger.managed!.checks.filter(c => c.name === "data_change_preview")
    const previewOK = preview.length === 1 && preview[0]!.status === "matched"
    add("data_change_preview", previewOK, previewOK ? "原批准预览与同表实际执行已核对。" : "缺少唯一已核数据预览。", "数据变更预览缺失或不一致，不能创建新的正式估计交付；请重新确认完整预览并执行。")
    if (!previewOK) return { ledger, problems }
  }
  const managed = hasManagedSource(ledger.managed)
  const main = currentMainSpec(w, threadId); const spec = main?.spec
  add("main_spec_confirmed", !!spec, spec ? `主规格已由用户确认：${main!.content}` : "没有经用户确认的主规格卡",
    "这是估计结果的交付，但本研究还没有经用户确认的主规格卡。先用 research_spec 提交主规格卡（被解释变量、核心解释变量、样本、固定效应、推断方式、识别假设），等用户确认后再交付。")
  if (main) ledger.mainSpecId = main.id

  const flowProblems = invalidFlow ? ["样本流转表文件格式无效"] : flowDocs.length ? flowDocs.flatMap(checkSampleFlow) : managed ? [] : ["交付文件里没有样本流转表"]
  add("sample_flow", (flowDoc !== null || managed) && flowProblems.length === 0, flowDoc ? (flowProblems.length ? flowProblems.join("；") : `样本流转：${flowDoc.startRows} → ${flowDoc.finalRows} 行，${flowDoc.steps.length} 步`) : managed && !invalidFlow ? "已核私有受管处理链与实际物理样本，无需手写流转表" : invalidFlow ? flowProblems.join("；") : "缺少样本流转表",
    flowDoc || invalidFlow ? `样本流转表有问题：${flowProblems.join("；")}。用引擎的 SampleFlow 重新生成。` : "这是估计结果的交付，但交付文件里没有样本流转表（sample_flow.json）。用引擎的 SampleFlow 记录每一步的行数变化，flow.save() 后把它放进 files。")
  if (flowDoc && flowProblems.length === 0) ledger.sampleFlow = { schema: "sample_flow", version: 1, name: String(flowDoc.name ?? "").slice(0, 120), startRows: flowDoc.startRows, finalRows: flowDoc.finalRows,
    steps: flowDoc.steps.map((s: any) => ({ reason: clip(s.reason, 200), kind: clip(s.kind, 40), before: s.before, after: s.after, dropped: s.dropped, ...(s.merge ? { merge: { rightName: clip(s.merge.rightName, 80), on: s.merge.on.map((k: string) => clip(k, 40)).slice(0, 12), how: s.merge.how, relationship: s.merge.relationship, leftRows: s.merge.leftRows, rightRows: s.merge.rightRows, matched: s.merge.matched, leftOnly: s.merge.leftOnly, rightOnly: s.merge.rightOnly, ...(s.merge.nullKeyRows ? { nullKeyRows: Object.fromEntries(Object.entries(s.merge.nullKeyRows).slice(0, 8).map(([k, v]) => [clip(k, 60), n0(v)])) } : {}) } } : {}) })) } as SampleFlow

  // 数据构造证据：有就校验结构（被改过、对不上就拒绝）；多个数据文件却没有合并校验记录，只提示、不拒绝。
  if (invalidChecks) add("data_checks_valid", false, "数据校验文件格式无效", "数据校验文件有问题，不能发布正式交付。")
  if (checksDoc && !invalidChecks) {
    const cp = options.resolveManaged ? checksDocs.flatMap(doc => Array.isArray(doc.merges ?? []) ? checkDataChecks(doc) : ["merges 不是列表"]) : checkDataChecks(checksDoc)
    add("data_checks_valid", cp.length === 0, cp.length ? cp.join("；") : `数据校验：${(checksDoc.merges ?? []).length} 次合并、${(checksDoc.variables ?? []).length} 个变量、${(checksDoc.periods ?? []).length} 个日期列`, `数据校验文件有问题：${cp.join("；")}。用引擎的 DataChecks 重新生成。`)
    if (!cp.length) ledger.dataChecks = summarizeDataChecks(checksDoc)
  }
  let dataFileNames: string[] = []; try { dataFileNames = readdirSync(w.inputs, { withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith(".") && DATA_EXT.test(e.name)).map((e) => e.name) } catch {}
  const dataFiles = dataFileNames.length
  if (!managed && dataFiles >= 2 && !(checksDoc?.merges ?? []).length) add("merge_evidence", false, `输入目录有 ${dataFiles} 个数据文件，但交付里没有合并校验记录（引擎的 checked_merge）。如果这些表确实合并过，请补上；没合并就忽略这条提示。`)

  const candidateChecks = (!managed && spec)
    ? (options.mainResult !== undefined ? results.filter((r) => r.rel === options.mainResult) : results).map((r) => ({ r, diffs: specDiffs(r, spec, args.method?.kind) }))
    : []
  const matchedResult = candidateChecks.find((c) => c.diffs.length === 0)?.r
  const closestMismatch = !matchedResult && candidateChecks.length
    ? candidateChecks.reduce((best, cur) => (cur.diffs.length < best.diffs.length ? cur : best), candidateChecks[0]!)
    : undefined

  // 方法声明：估计结果的交付必须声明方法；必做诊断缺失按严格程度标出或拒绝；手写估计量必须附验证文件，否则一律拒绝。
  const reqs = methodRequirements(); const m = args.method; const strict = diagnosticsStrictness()
  const kindOk = m && typeof m === "object" && typeof m.kind === "string" && reqs[m.kind] !== undefined && (m.implementation === "library" || m.implementation === "handwritten")
  add("method_declared", !!kindOk, kindOk ? `方法：${reqs[m.kind]!.label}，${m.implementation === "library" ? `库实现${m.library ? `（${clip(m.library, 60)}）` : ""}` : "自己手写的估计量"}` : "没有声明方法",
    `这是估计结果的交付，但没有在 research_deliver 里声明 method。kind 取 ${Object.keys(reqs).join(" / ")}，implementation 取 library 或 handwritten，并把该方法的必做诊断逐项指向已交付的文件。`)
  if (kindOk) {
    const req = reqs[m.kind]!; const declared: { name: string; file: string }[] = Array.isArray(m.diagnostics) ? m.diagnostics.filter((d: any) => d && typeof d.name === "string" && typeof d.file === "string") : []
    const summary: MethodSummary = { kind: m.kind, label: req.label, implementation: m.implementation, ...(m.library ? { library: clip(m.library, 80) } : {}), diagnostics: [], strictness: strict }
    const coveredCanonical = new Set([...req.required, ...req.recommended])
    const mainResultFile = (typeof options.mainResult === "string" && files.includes(options.mainResult) ? options.mainResult : undefined) ?? (typeof ledger.managed?.mainResult === "string" && files.includes(ledger.managed.mainResult) ? ledger.managed.mainResult : undefined) ?? matchedResult?.rel ?? (results.length === 1 ? results[0]!.rel : undefined)
    const resolveSafe = (rel: string) => { try { return resolveOutput(w, rel) } catch { return undefined } }
    const mainResultFull = mainResultFile ? resolveSafe(mainResultFile) : undefined
    const checkDiag = (diagName: string, rel: string) => {
      const canonical = resolveValidatorEntry(diagName).canonical
      if ((canonical === "pretrend" || canonical === "placebo") && mainResultFile && (rel === mainResultFile || (mainResultFull !== undefined && resolveSafe(rel) === mainResultFull))) {
        return { ok: false, note: `${canonical} 诊断不能直接指向主结果文件，请单独保存对应检验结果` }
      }
      return validateDiagnosticFile(w, diagName, rel)
    }
    for (const name of [...req.required, ...req.recommended]) {
      const required = req.required.includes(name); const d = declared.find((x) => resolveValidatorEntry(x.name).canonical === name)
      const check = d && files.includes(d.file) ? checkDiag(name, d.file) : null
      const present = !!check?.ok
      const note = present ? "已交付" : d ? (files.includes(d.file) ? check!.note : "指向的文件不在交付里") : "没有提供"
      summary.diagnostics.push({ name, required, present, ...(d ? { file: d.file } : {}), note })
      if (required) add(`diagnostic_${name}`, present, present ? `必做诊断 ${name}：${d!.file}` : `必做诊断 ${name} ${d && files.includes(d.file) ? `无效（${note}）` : "缺失"}`,
        strict === "refuse" ? `${req.label}的必做诊断 ${name} ${d && files.includes(d.file) ? `无效：${note}。` : "缺失，"}当前严格程度为“拒绝交付”。把符合结构化统计要求的诊断结果保存成文件放进 files，并在 method.diagnostics 里按名字指向它。` : undefined)
    }
    // 模型额外声明的诊断（不在该方法的必做/建议清单里，如 placebo、external_comparison）也要核对并记录，证据清单会用到。
    for (const d of declared.filter((x) => !coveredCanonical.has(resolveValidatorEntry(x.name).canonical)).slice(0, 20)) {
      const diagKey = base(d.name).slice(0, 60)
      const check = files.includes(d.file) ? checkDiag(diagKey, d.file) : null
      const present = !!check?.ok
      summary.diagnostics.push({ name: diagKey, required: false, present, file: d.file, note: present ? "已交付" : files.includes(d.file) ? check!.note : "指向的文件不在交付里" })
    }
    // 数据特征驱动的动态必做诊断：默认 flag 模式下挂醒目黄牌提示、不阻断交付；仅 strict=refuse 时硬拦截
    const dynValidators = deriveDynamicDataValidators({ dataProfiles: readReadyDataProfileSnapshots(w), spec, results: results.map((r) => r.sum), methodKind: m.kind, inputFileCount: dataFiles, inputNames: dataFileNames })
    for (const dyn of dynValidators) {
      if (dyn.severity !== "required") continue
      const candidates = [dyn.name, ...(dyn.alternatives ?? [])]
      const matched = summary.diagnostics.find((entry) => candidates.includes(entry.name) && entry.present)
      if (matched) { matched.required = true; add(`dynamic_${dyn.name}`, true, `动态必做诊断 ${matched.name}：${matched.file ?? "已交付"}`); continue }
      const existing = summary.diagnostics.find((entry) => candidates.includes(entry.name))
      if (existing) existing.required = true; else summary.diagnostics.push({ name: dyn.name, required: true, present: false, note: dyn.detail })
      add(`dynamic_${dyn.name}`, false, `动态必做诊断 ${dyn.name} 缺失或无效（已挂黄牌提示）：${dyn.detail}`,
        strict === "refuse" ? `[动态验证器拦截] ${dyn.detail}。请保存合规诊断结果放入 files 并通过 method.diagnostics 声明后重交。` : undefined)
    }
    if (m.implementation === "handwritten") {
      const declaredVals = Array.isArray(m.validation) ? m.validation : []
      const candidateRec = (options.mainResult !== undefined ? results.find((r) => r.rel === options.mainResult) : results[0])?.rec
      const smokePayload = candidateRec?.extra?.smoke_check ?? candidateRec?.smoke_check
      const smokeDecls = declaredVals.filter((x: any) => x?.kind === "smoke" && typeof x.file === "string")
      const legacyDecls = declaredVals.filter((x: any) => (x?.kind === "recovery" || x?.kind === "crosscheck") && typeof x.file === "string")
      const vals: NonNullable<MethodSummary["validation"]> = []
      if (smokeDecls.length > 0) {
        for (const smokeDecl of smokeDecls) {
          const inFiles = files.includes(smokeDecl.file), doc = inFiles ? readJson(w, smokeDecl.file) : null
          const baseIssues = !inFiles ? ["文件不在交付里"] : doc === null ? ["文件无法读取"] : doc.kind !== "smoke" ? ["验证文件 kind 必须是 smoke"] : checkValidation(doc)
          const issues = [...baseIssues]; if (candidateRec?.converged !== true) issues.push("手写估计量未声明 converged=True")
          const ok = issues.length === 0 && doc?.passed === true
          add("validation_smoke", ok, ok ? `冒烟自检通过：${smokeDecl.file}` : `冒烟自检未通过：${issues.join("；")}`,
            ok ? undefined : `手写估计量的冒烟自检（${smokeDecl.file}）未通过：${issues.join("；")}。请确保收敛状态为 converged=True 且由引擎 smoke_check 生成。`)
          if (doc && inFiles && baseIssues.length === 0) vals.push({ kind: "smoke", file: smokeDecl.file, passed: ok, summary: `真值 ${doc.truth}，估计 ${doc.estimate}` })
        }
      } else if (declaredVals.length === 0 && smokePayload !== undefined) {
        const smokeIssues = checkSmokePayload(smokePayload); if (candidateRec?.converged !== true) smokeIssues.push("手写估计量未声明 converged=True")
        const ok = smokeIssues.length === 0
        add("validation_smoke", ok, ok ? "轻量合成真值冒烟自检通过" : `轻量合成真值冒烟自检未通过：${smokeIssues.join("；")}`,
          ok ? undefined : `手写估计量的轻量合成真值冒烟自检未通过：${smokeIssues.join("；")}。请确保收敛状态为 converged=True 且合成真值符号/量级正确。`)
      }
      const requiredLegacyKinds = smokeDecls.length > 0
        ? (["recovery", "crosscheck"] as const).filter((k) => legacyDecls.some((x: any) => x.kind === k))
        : (declaredVals.length === 0 && smokePayload !== undefined ? ([] as const) : (["recovery", "crosscheck"] as const))
      for (const kind of requiredLegacyKinds) {
        const v = declaredVals.find((x: any) => x?.kind === kind && typeof x.file === "string")
        const doc = v && files.includes(v.file) ? readJson(w, v.file) : null
        const issues = !v ? ["没有声明"] : !files.includes(v.file) ? ["文件不在交付里"] : doc === null ? ["文件无法读取"] : doc.kind !== kind ? [`验证文件 kind 必须是 ${kind}`] : checkValidation(doc)
        const ok = issues.length === 0 && doc.passed === true
        add(`validation_${kind}`, ok, ok ? `${kind === "recovery" ? "模拟恢复真值" : "对照实现"}通过：${v!.file}` : `${kind === "recovery" ? "模拟恢复真值" : "对照实现"}验证${issues.length ? `有问题：${issues.join("；")}` : "没有通过"}`,
          `这是自己手写的估计量，必须附“${kind === "recovery" ? "模拟恢复真值（recovery）" : "对照实现（crosscheck）"}”验证文件（或附带通过的轻量合成真值 smoke_check），并用引擎生成且通过。当前：${issues.length ? issues.join("；") : "验证没有通过"}。没有验证的手写估计量不能交付。`)
        if (v && doc && issues.length === 0) vals.push({ kind, file: v.file, passed: doc.passed === true, summary: kind === "recovery" ? `真值 ${doc.truth}，${doc.reps} 次模拟平均 ${Number(doc.mean_estimate).toPrecision(4)}，容差 ${doc.tol}` : `${Number(doc.value).toPrecision(6)} 对 ${Number(doc.reference).toPrecision(6)}，容差 ${doc.tol}` })
      }
      summary.validation = vals
    } else add("library_named", typeof m.library === "string" && m.library.trim().length > 0, m.library ? `库：${clip(m.library, 60)}` : "没有写明用的库与函数")
    ledger.method = summary
  }

  if (managed) {
    ledger.mainResult = ledger.managed!.mainResult!
    add("result_matches_main_spec", true, `固定主结果 ${ledger.mainResult} 已通过完整规格与私有完成来源核对`)
    add("flow_covers_result", true, "已核完整来源映射、预期/实际物理样本及独立统计N，不使用N<=flow门槛")
  } else if (spec) {
    const matched = matchedResult, diffDetail = closestMismatch ? `；失配字段（${closestMismatch.r.rel}）：${closestMismatch.diffs.join("；")}` : ""
    add("result_matches_main_spec", !!matched, matched ? `交付的结果 ${matched.rel} 与已确认的主规格一致（被解释变量、${spec.estimand ? `目标估计量 ${spec.estimand}` : "核心解释变量"}${spec.fixedEffects.length ? "、固定效应" : ""}${spec.clusterBy.length ? "、聚类" : ""}）` : `没有任何结果文件与已确认的主规格对上${diffDetail}`,
      results.length ? `交付的结果里没有与已确认主规格对上的模型（要求：被解释变量 ${spec.dependent}，${spec.estimand ? `目标估计量 ${spec.estimand}（或核心解释变量 ${spec.explanatory.join("、")}）` : `核心解释变量 ${spec.explanatory.join("、")}`}${spec.fixedEffects.length ? `，固定效应 ${spec.fixedEffects.join("、")}` : ""}${spec.clusterBy.length ? `，聚类 ${spec.clusterBy.join("、")}` : ""}${diffDetail}）。若你确实改了设定，先用 research_spec 重新提交并让用户确认；否则请交付按主规格估计的结果（用 save_result 或 save_structured_result 保存）。`
        : "已确认主规格，但交付文件里没有用 save_result 或 save_structured_result 保存的模型结果，无法核对是否按主规格估计。请保存主规格模型的结果并放进 files。")
    if (matched) {
      ledger.mainResult = matched.rel
      if (flowDoc && flowProblems.length === 0 && matched.sum.nobs !== null) {
        const effectiveFinal = Math.min(flowDoc.finalRows, matched.sum.nobs)
        const effectiveDrop = flowDoc.startRows > 0 ? (flowDoc.startRows - effectiveFinal) / flowDoc.startRows : 0
        const note = matched.sum.nobs < flowDoc.finalRows && effectiveDrop > 0.30
          ? `模型使用 ${matched.sum.nobs} 行（SampleFlow 最终 ${flowDoc.finalRows} 行），相对初始 ${flowDoc.startRows} 行有效流失 ${Math.round(effectiveDrop * 10000) / 100}%`
          : `模型使用 ${matched.sum.nobs} 行，样本流转最终 ${flowDoc.finalRows} 行`
        add("flow_covers_result", matched.sum.nobs <= flowDoc.finalRows, note,
          `主规格模型使用了 ${matched.sum.nobs} 行，比样本流转表记录的最终样本 ${flowDoc.finalRows} 行还多，说明有行数变化没有记入流转。请让所有筛选都经过 flow.keep。`)
        if (effectiveDrop > 0.30) {
          const pct = Math.round(effectiveDrop * 10000) / 100
          add(
            "sample_drop_over_30pct",
            options.sampleDropConfirmed === true,
            options.sampleDropConfirmed === true
              ? `清洗/估计后有效样本从 ${flowDoc.startRows} 行降至 ${effectiveFinal} 行（流失 ${pct}%，用户已确认）`
              : `清洗/估计后有效样本从 ${flowDoc.startRows} 行降至 ${effectiveFinal} 行（流失 ${pct}%，超过 30%，须经用户确认）`,
          )
        }
      }
    }
  }
  return { ledger, problems }
}
