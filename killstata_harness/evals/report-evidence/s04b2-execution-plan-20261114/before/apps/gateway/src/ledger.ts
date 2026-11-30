// 研究决定账本（Gateway 侧）。
// - 账本放在工作区根目录的 ledger/ 下（沙箱读写范围之外，模型改不了）。
// - “谁做的决定”只由这里判定：用户确认主规格卡 → user；模型引用的用户原话经核对确为用户所说 → user；
//   与研究约定逐字对上 → convention；其余一律 model_default。模型自述不算数。
// - 交付估计结果前必须有：用户确认过的主规格卡、衔接正确的样本流转表，且交付的结果里有与主规格对上的模型。
//   这是后端检查，不靠提示词；它能检查“有没有、对不对得上”，检查不了“识别策略合不合理”。
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { DataChecksSummary, DecisionBy, EvidenceItem, Reproduction, SearchLog, DecisionKind, DeliveryLedger, LedgerDecision, MainSpec, MethodSummary, QuestionCard, SampleFlow } from "../../../packages/contract/src"
import { looksLikeRegressionResult } from "./gate-rule"
import { resolveOutput } from "./delivery"
import { paths } from "./config"
import { listResults, summarize } from "./results"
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
export const specToolSpec = {
  name: "research_spec",
  description: "提交“主规格卡”并等待用户确认：这次要估计什么（被解释变量、核心解释变量、控制变量、样本范围、固定效应、推断方式、识别假设）。在运行主估计之前调用；设定有实质变化时重新提交。用户确认前，估计结果只是过程结果。后端要求：交付估计结果时必须已有用户确认的主规格卡，且交付的 save_result 结果与它一致（被解释变量、核心解释变量、固定效应、聚类变量）。返回 confirmed=true 才算确认；confirmed=false 时按 userFeedback 修改后重新提交。字段写数据里的真实列名。",
  inputSchema: { type: "object", additionalProperties: false, required: ["dependent", "explanatory", "sample", "inference", "identification"], properties: {
    dependent: { type: "string", description: "被解释变量（数据里的列名）" },
    explanatory: { type: "array", minItems: 1, maxItems: 10, items: { type: "string" }, description: "核心解释变量（列名）" },
    controls: { type: "array", maxItems: 30, items: { type: "string" } },
    sample: { type: "string", description: "样本范围与已做的筛选，如“2012–2021 年 A 股非金融上市公司，合并报表”" },
    fixedEffects: { type: "array", maxItems: 10, items: { type: "string" } },
    clusterBy: { type: "array", maxItems: 5, items: { type: "string" }, description: "聚类变量；不聚类就留空，并在 inference 里写清用什么标准误" },
    inference: { type: "string", description: "推断方式与口径，如“企业层面聚类稳健标准误”。口径由用户定：用户或研究约定没说时，写出你的默认并让用户确认" },
    identification: { type: "string", description: "识别假设或识别策略；描述性关联就写“只做条件相关，不作因果解释”" } } },
}
const list = (v: unknown, field: string, max = 30): string[] => {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== "string")) throw new Error(`${field} 必须是字符串数组（最多 ${max} 项）`)
  return v.map((x: string) => clip(x, 120)).filter(Boolean)
}
const need = (v: unknown, field: string) => { const t = clip(v); if (!t) throw new Error(`${field} 不能为空`); return t }
export function parseMainSpec(a: any): MainSpec {
  if (!a || typeof a !== "object") throw new Error("参数必须是对象")
  const explanatory = list(a.explanatory, "explanatory"); if (!explanatory.length) throw new Error("explanatory（核心解释变量）至少一个")
  return { dependent: need(a.dependent, "dependent（被解释变量）"), explanatory, controls: list(a.controls, "controls"), sample: need(a.sample, "sample（样本范围）"),
    fixedEffects: list(a.fixedEffects, "fixedEffects"), clusterBy: list(a.clusterBy, "clusterBy"), inference: need(a.inference, "inference（推断方式，如稳健/聚类及口径）"), identification: need(a.identification, "identification（识别假设或识别策略）") }
}
export const specCard = (s: MainSpec): QuestionCard => ({
  title: "主规格卡",
  rows: [
    { label: "被解释变量", value: s.dependent }, { label: "核心解释变量", value: s.explanatory.join("、") }, { label: "控制变量", value: s.controls.join("、") || "（无）" },
    { label: "样本范围", value: s.sample }, { label: "固定效应", value: s.fixedEffects.join("、") || "（无）" }, { label: "推断方式", value: s.inference + (s.clusterBy.length ? `（聚类：${s.clusterBy.join("、")}）` : "") },
    { label: "识别假设", value: s.identification },
  ],
})
export const specSummary = (s: MainSpec) => `${s.dependent} ~ ${s.explanatory.join(" + ")}${s.controls.length ? " + " + s.controls.join(" + ") : ""}${s.fixedEffects.length ? " | " + s.fixedEffects.join(" + ") : ""}；${s.inference}`

export function confirmMainSpec(w: WorkspacePaths, threadId: string, turnId: string | undefined, spec: MainSpec): LedgerDecision {
  const content = specSummary(spec); const at = Date.now()
  const d: LedgerDecision = { id: decisionId(threadId, "main_spec", content, String(at)), threadId, turnId, kind: "main_spec", content, basis: "用户在界面上确认了主规格卡", decidedBy: "user", at, spec }
  putDecision(w, d); return d
}
export const currentMainSpec = (w: WorkspacePaths, threadId: string): LedgerDecision | undefined => readLedger(w, threadId).filter((d) => d.kind === "main_spec" && d.decidedBy === "user" && d.spec).sort((a, b) => b.at - a.at)[0]

// ---- 样本流转表 ----
export function checkSampleFlow(doc: any): string[] {
  if (!doc || typeof doc !== "object" || doc.schema !== "sample_flow" || doc.version !== 1) return ["不是样本流转文件（schema 不对）"]
  if (!Array.isArray(doc.steps)) return ["steps 不是列表"]
  const out: string[] = []; let prev: number | null = Number.isInteger(doc.startRows) && doc.startRows >= 0 ? doc.startRows : null
  if (prev === null) out.push("startRows 不是非负整数")
  doc.steps.forEach((s: any, i: number) => {
    if (!s || !["before", "after", "dropped"].every((k) => Number.isInteger(s[k]))) { out.push(`第 ${i + 1} 步缺少数值字段`); return }
    if (prev !== null && s.before !== prev) out.push(`第 ${i + 1} 步前的行数 ${s.before} 与上一步之后 ${prev} 对不上`)
    if (s.dropped !== s.before - s.after) out.push(`第 ${i + 1} 步 dropped 不等于 before-after`)
    prev = s.after
  })
  if (prev !== null && doc.finalRows !== prev) out.push(`finalRows ${doc.finalRows} 与最后一步之后 ${prev} 对不上`)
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
const DATA_EXT = /\.(csv|tsv|xlsx|xls|xlsm|dta|parquet)$/i

// ---- 方法声明、必做诊断与手写估计量的验证 ----
type KindReq = { label: string; required: string[]; recommended: string[]; source?: string }
let reqCache: Record<string, KindReq> | undefined
export const methodRequirements = (): Record<string, KindReq> => (reqCache ??= JSON.parse(readFileSync(path.join(path.dirname(paths.baseInstructions), "method-requirements.json"), "utf8")).kinds)
/** 必做诊断缺失时：flag（默认）只在交付卡上标出；refuse 拒绝交付。口径由用户定，这里只提供开关。 */
export const diagnosticsStrictness = (): "flag" | "refuse" => (process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS === "refuse" ? "refuse" : "flag")
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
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
  } else out.push("kind 必须是 recovery 或 crosscheck")
  return out
}
const fileHasContent = (w: WorkspacePaths, rel: string): boolean => {
  try { const f = resolveOutput(w, rel); const sz = statSync(f).size; if (sz < 10) return false
    if (/\.(json|csv|tsv|md|txt)$/i.test(rel)) return /\d/.test(readFileSync(f, "utf8").slice(0, 200_000)); return true } catch { return false }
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
    const label = v.kind === "recovery" ? "模拟恢复真值" : "对照实现"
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
  add("sample_flow", "样本流转可追溯", l.sampleFlow ? "present" : "absent", l.sampleFlow ? `${l.sampleFlow.startRows} → ${l.sampleFlow.finalRows} 行，${l.sampleFlow.steps.length} 步` : "没有衔接正确的样本流转表")
  add("simulation_recovery", "已知真值的模拟恢复", hand ? (val("recovery")?.passed ? "present" : "absent") : "not_applicable", hand ? (val("recovery") ? `${val("recovery")!.summary}${val("recovery")!.recomputed ? "；已在干净目录重算且一致" : "；没有被重算确认"}` : "手写估计量缺少模拟恢复") : "用成熟库实现，没有做模拟恢复（库本身的正确性由库的测试负责）")
  add("cross_implementation", "与独立实现对照", hand ? (val("crosscheck")?.passed ? "present" : "absent") : "not_applicable", hand ? (val("crosscheck") ? `${val("crosscheck")!.summary}${val("crosscheck")!.recomputed ? "；已在干净目录重算且一致" : "；没有被重算确认"}` : "手写估计量缺少对照实现") : "用成熟库实现，没有另做独立实现对照")
  for (const d of l.method?.diagnostics.filter((x) => x.required) ?? []) add(`diagnostic_${d.name}`, `必做诊断：${d.name}`, d.present ? "present" : "absent", d.present ? `已提供（${d.file}）；${d.recomputed ? "文件已在干净目录重跑得到且一致" : "只检查了文件存在，没有被复现重跑确认"}；后端检查不了做得对不对` : "没有提供")
  add("placebo", "安慰剂/证伪检验", has("placebo") || has("placebo_cutoff") ? "present" : "absent", has("placebo") || has("placebo_cutoff") ? "已提供" : "没有提供（建议项）")
  add("external_comparison", "与外部公开数字对照", has("external_comparison") ? "present" : "absent", has("external_comparison") ? "已提供对照文件；对照的数字来源要你自己核对" : "没有提供。外部数字需要你提供，产品无法自己产生")
  if (l.search) add("spec_log", "全部规格记录", "present", `本研究用 save_result 保存了 ${l.search.saved} 个规格，这次交付报告了 ${l.search.reported} 个${l.search.unreported.length ? `，另有 ${l.search.unreported.length} 个没有交付` : ""}（没用 save_result 保存的规格无法统计）`)
  return ev
}

// ---- 交付前检查 ----
const readJson = (w: WorkspacePaths, rel: string): any => { try { const f = resolveOutput(w, rel); if (statSync(f).size > 2 * 1024 * 1024) return null; return JSON.parse(readFileSync(f, "utf8")) } catch { return null } }
const base = (s: string) => norm(s).toLowerCase()
const hasTerm = (names: string[], v: string) => names.some((n) => { const a = base(n), b = base(v); return a === b || a.startsWith(b + "[") || a.startsWith(b + ":") || a.includes(`(${b})`) })

/** 判断交付是否包含估计结果；是的话按规则核对账本。problems 非空 → 交付被拒绝。 */
export function assessDelivery(w: WorkspacePaths, threadId: string, args: { summary: string; title: string; method?: any }, files: string[]): { ledger: DeliveryLedger; problems: string[] } {
  const decisions = readLedger(w, threadId)
  const results: { rel: string; rec: any; sum: NonNullable<ReturnType<typeof summarize>> }[] = []
  let flowDoc: any = null; let flowRel = ""; let reportText = ""; let checksDoc: any = null
  for (const rel of files) {
    if (/\.json$/i.test(rel)) { const j = readJson(w, rel); const s = j && summarize(j); if (s) results.push({ rel, rec: j, sum: s }); else if (j?.schema === "sample_flow") { flowDoc = j; flowRel = rel } else if (j?.schema === "data_checks") checksDoc = j }
    else if (/\.(md|txt)$/i.test(rel)) { try { reportText += "\n" + readFileSync(resolveOutput(w, rel), "utf8").slice(0, 200_000) } catch {} }
  }
  const estimation = results.length > 0 || looksLikeRegressionResult(`${args.title}\n${args.summary}\n${reportText}`)
  const ledger: DeliveryLedger = { estimation, decisions, checks: [] }
  if (!estimation) return { ledger, problems: [] }
  // 规格搜索记录：本研究里用 save_result 保存过的模型 vs 这次交付里报告的模型。没交付的规格会列出来，不让它悄悄消失。
  const delivered = new Set(results.map((r) => r.rel))
  const saved = listResults(w).filter((r) => r.threadId === threadId)
  ledger.search = { saved: saved.length, reported: saved.filter((r) => delivered.has(r.path)).length,
    unreported: saved.filter((r) => !delivered.has(r.path)).slice(0, 30).map((r) => ({ path: r.path, label: r.summary.label, dependent: r.summary.dependent, spec: r.summary.spec })) }
  const problems: string[] = []; const add = (name: string, ok: boolean, note: string, problem?: string) => { ledger.checks.push({ name, ok, note }); if (!ok && problem) problems.push(problem) }

  const main = currentMainSpec(w, threadId); const spec = main?.spec
  add("main_spec_confirmed", !!spec, spec ? `主规格已由用户确认：${main!.content}` : "没有经用户确认的主规格卡",
    "这是估计结果的交付，但本研究还没有经用户确认的主规格卡。先用 research_spec 提交主规格卡（被解释变量、核心解释变量、样本、固定效应、推断方式、识别假设），等用户确认后再交付。")
  if (main) ledger.mainSpecId = main.id

  const flowProblems = flowDoc ? checkSampleFlow(flowDoc) : ["交付文件里没有样本流转表"]
  add("sample_flow", flowDoc !== null && flowProblems.length === 0, flowDoc ? (flowProblems.length ? flowProblems.join("；") : `样本流转：${flowDoc.startRows} → ${flowDoc.finalRows} 行，${flowDoc.steps.length} 步`) : "缺少样本流转表",
    flowDoc ? `样本流转表有问题：${flowProblems.join("；")}。用引擎的 SampleFlow 重新生成。` : "这是估计结果的交付，但交付文件里没有样本流转表（sample_flow.json）。用引擎的 SampleFlow 记录每一步的行数变化，flow.save() 后把它放进 files。")
  if (flowDoc && flowProblems.length === 0) ledger.sampleFlow = { schema: "sample_flow", version: 1, name: String(flowDoc.name ?? "").slice(0, 120), startRows: flowDoc.startRows, finalRows: flowDoc.finalRows,
    steps: flowDoc.steps.map((s: any) => ({ reason: clip(s.reason, 200), kind: clip(s.kind, 40), before: s.before, after: s.after, dropped: s.dropped })) } as SampleFlow

  // 数据构造证据：有就校验结构（被改过、对不上就拒绝）；多个数据文件却没有合并校验记录，只提示、不拒绝。
  if (checksDoc) {
    const cp = checkDataChecks(checksDoc)
    add("data_checks_valid", cp.length === 0, cp.length ? cp.join("；") : `数据校验：${(checksDoc.merges ?? []).length} 次合并、${(checksDoc.variables ?? []).length} 个变量、${(checksDoc.periods ?? []).length} 个日期列`, `数据校验文件有问题：${cp.join("；")}。用引擎的 DataChecks 重新生成。`)
    if (!cp.length) ledger.dataChecks = summarizeDataChecks(checksDoc)
  }
  let dataFiles = 0; try { dataFiles = readdirSync(w.inputs, { withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith(".") && DATA_EXT.test(e.name)).length } catch {}
  if (dataFiles >= 2 && !(checksDoc?.merges ?? []).length) add("merge_evidence", false, `输入目录有 ${dataFiles} 个数据文件，但交付里没有合并校验记录（引擎的 checked_merge）。如果这些表确实合并过，请补上；没合并就忽略这条提示。`)

  // 方法声明：估计结果的交付必须声明方法；必做诊断缺失按严格程度标出或拒绝；手写估计量必须附验证文件，否则一律拒绝。
  const reqs = methodRequirements(); const m = args.method; const strict = diagnosticsStrictness()
  const kindOk = m && typeof m === "object" && typeof m.kind === "string" && reqs[m.kind] !== undefined && (m.implementation === "library" || m.implementation === "handwritten")
  add("method_declared", !!kindOk, kindOk ? `方法：${reqs[m.kind]!.label}，${m.implementation === "library" ? `库实现${m.library ? `（${clip(m.library, 60)}）` : ""}` : "自己手写的估计量"}` : "没有声明方法",
    `这是估计结果的交付，但没有在 research_deliver 里声明 method。kind 取 ${Object.keys(reqs).join(" / ")}，implementation 取 library 或 handwritten，并把该方法的必做诊断逐项指向已交付的文件。`)
  if (kindOk) {
    const req = reqs[m.kind]!; const declared: { name: string; file: string }[] = Array.isArray(m.diagnostics) ? m.diagnostics.filter((d: any) => d && typeof d.name === "string" && typeof d.file === "string") : []
    const summary: MethodSummary = { kind: m.kind, label: req.label, implementation: m.implementation, ...(m.library ? { library: clip(m.library, 80) } : {}), diagnostics: [], strictness: strict }
    for (const name of [...req.required, ...req.recommended]) {
      const required = req.required.includes(name); const d = declared.find((x) => base(x.name) === name)
      const present = !!d && files.includes(d.file) && fileHasContent(w, d.file)
      summary.diagnostics.push({ name, required, present, ...(d ? { file: d.file } : {}), note: present ? "已交付" : d ? (files.includes(d.file) ? "文件为空或里面没有数字" : "指向的文件不在交付里") : "没有提供" })
      if (required) add(`diagnostic_${name}`, present, present ? `必做诊断 ${name}：${d!.file}` : `必做诊断 ${name} 缺失`,
        strict === "refuse" ? `${req.label}的必做诊断 ${name} 缺失，当前严格程度为“拒绝交付”。把诊断结果保存成文件放进 files，并在 method.diagnostics 里按名字指向它。` : undefined)
    }
    // 模型额外声明的诊断（不在该方法的必做/建议清单里，如 placebo、external_comparison）也要核对并记录，证据清单会用到。
    for (const d of declared.filter((x) => ![...req.required, ...req.recommended].includes(base(x.name))).slice(0, 20)) {
      const present = files.includes(d.file) && fileHasContent(w, d.file)
      summary.diagnostics.push({ name: base(d.name).slice(0, 60), required: false, present, file: d.file, note: present ? "已交付" : files.includes(d.file) ? "文件为空或里面没有数字" : "指向的文件不在交付里" })
    }
    if (m.implementation === "handwritten") {
      const vals: { kind: "recovery" | "crosscheck"; file: string; passed: boolean; summary: string }[] = []
      for (const kind of ["recovery", "crosscheck"] as const) {
        const v = (Array.isArray(m.validation) ? m.validation : []).find((x: any) => x?.kind === kind && typeof x.file === "string")
        const doc = v && files.includes(v.file) ? readJson(w, v.file) : null
        const issues = !v ? ["没有声明"] : !files.includes(v.file) ? ["文件不在交付里"] : doc === null ? ["文件无法读取"] : checkValidation(doc)
        const ok = issues.length === 0 && doc.passed === true
        add(`validation_${kind}`, ok, ok ? `${kind === "recovery" ? "模拟恢复真值" : "对照实现"}通过：${v!.file}` : `${kind === "recovery" ? "模拟恢复真值" : "对照实现"}验证${issues.length ? `有问题：${issues.join("；")}` : "没有通过"}`,
          `这是自己手写的估计量，必须附“${kind === "recovery" ? "模拟恢复真值（recovery）" : "对照实现（crosscheck）"}”验证文件（用引擎的 killstata_econometrics_engine.validation 生成，并通过）。当前：${issues.length ? issues.join("；") : "验证没有通过"}。没有验证的手写估计量不能交付。`)
        if (v && doc && issues.length === 0) vals.push({ kind, file: v.file, passed: doc.passed === true, summary: kind === "recovery" ? `真值 ${doc.truth}，${doc.reps} 次模拟平均 ${Number(doc.mean_estimate).toPrecision(4)}，容差 ${doc.tol}` : `${Number(doc.value).toPrecision(6)} 对 ${Number(doc.reference).toPrecision(6)}，容差 ${doc.tol}` })
      }
      summary.validation = vals
    } else add("library_named", typeof m.library === "string" && m.library.trim().length > 0, m.library ? `库：${clip(m.library, 60)}` : "没有写明用的库与函数")
    ledger.method = summary
  }

  if (spec) {
    const matched = results.find((r) => {
      if (r.sum.dependent === null || base(r.sum.dependent) !== base(spec.dependent)) return false
      const names = r.sum.terms.map((t) => t.name)
      if (!spec.explanatory.every((v) => hasTerm(names, v))) return false
      if (r.sum.fixedEffects.length && spec.fixedEffects.length && base(r.sum.fixedEffects.join(",")) !== base([...spec.fixedEffects].join(",")) && ![...spec.fixedEffects].every((f) => r.sum.fixedEffects.map(base).includes(base(f)))) return false
      const cv = r.sum.clusters.variables.filter((v) => !v.startsWith("("))
      if (spec.clusterBy.length && cv.length && !spec.clusterBy.every((c) => cv.map(base).includes(base(c)))) return false
      return true
    })
    add("result_matches_main_spec", !!matched, matched ? `交付的结果 ${matched.rel} 与已确认的主规格一致（被解释变量、核心解释变量${spec.fixedEffects.length ? "、固定效应" : ""}${spec.clusterBy.length ? "、聚类" : ""}）` : "没有任何结果文件与已确认的主规格对上",
      results.length ? `交付的结果里没有与已确认主规格对上的模型（要求：被解释变量 ${spec.dependent}，核心解释变量 ${spec.explanatory.join("、")}${spec.fixedEffects.length ? `，固定效应 ${spec.fixedEffects.join("、")}` : ""}${spec.clusterBy.length ? `，聚类 ${spec.clusterBy.join("、")}` : ""}）。若你确实改了设定，先用 research_spec 重新提交并让用户确认；否则请交付按主规格估计的结果（用 save_result 保存）。`
        : "已确认主规格，但交付文件里没有用 save_result 保存的模型结果，无法核对是否按主规格估计。请用 save_result 保存主规格模型的结果并放进 files。")
    if (matched) {
      ledger.mainResult = matched.rel
      if (flowDoc && flowProblems.length === 0 && matched.sum.nobs !== null) add("flow_covers_result", matched.sum.nobs <= flowDoc.finalRows, `模型使用 ${matched.sum.nobs} 行，样本流转最终 ${flowDoc.finalRows} 行`,
        `主规格模型使用了 ${matched.sum.nobs} 行，比样本流转表记录的最终样本 ${flowDoc.finalRows} 行还多，说明有行数变化没有记入流转。请让所有筛选都经过 flow.keep。`)
    }
  }
  return { ledger, problems }
}
