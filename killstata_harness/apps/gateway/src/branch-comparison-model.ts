// 仅比较已核私有运行事实；不读取文件、不授批准，也不判定研究识别成立。
import type { ResearchBranchComparisonData } from "../../../packages/contract/src/research-branch"
import type { ManagedRunReceipt } from "./managed-run"

type Run = Pick<ManagedRunReceipt, "spec" | "observations" | "resultRecord">
type Term = NonNullable<ResearchBranchComparisonData["coefficients"][number]["parent"]>
const object = (v: any): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
function need(v: unknown): asserts v { if (!v) throw new Error("研究分支比较的固定事实或数值无效。") }
function normalize(v: any): any {
  if (typeof v === "number") need(Number.isFinite(v))
  return Array.isArray(v) ? v.map(normalize) : object(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, normalize(v[k])])) : v
}
const json = (v: any): string => JSON.stringify(normalize(v)) ?? "null"
const same = (a: any, b: any) => json(a) === json(b)
const finite = (v: any): v is number => typeof v === "number" && Number.isFinite(v)
const text = (v: any): v is string => typeof v === "string" && !!v.trim()
const fields = (v: any, keys: string) => object(v) && keys.split(" ").every(k => Object.hasOwn(v, k))
function known(v: any): boolean {
  return v !== undefined && v !== null && (Array.isArray(v) ? v.every(known) : object(v) ? Object.keys(v).length > 0 && Object.values(v).every(known) : typeof v === "number" ? finite(v) : typeof v === "string" ? text(v) : typeof v === "boolean")
}
function metadata(v: any): boolean {
  return typeof v === "string" ? text(v) && v !== "unknown" : Array.isArray(v) ? v.length > 0 && v.every(metadata) : object(v) ? Object.keys(v).length > 0 && Object.values(v).every(metadata) : known(v)
}
function inferenceDetails(r: any): boolean {
  const s = r.inference?.small_sample, config = r.inference?.library_config
  if (r.library !== "pyfixest") return metadata(s) && metadata(config)
  return fields(s, "ssc df_k effective_G") && metadata(s.ssc) && finite(s.df_k)
    && (s.effective_G === null && r.clusters?.variables?.length === 0 || metadata(s.effective_G))
    && fields(config, "method is_iv vcov_type vcov_detail ssc") && metadata(config)
    && fields(config.ssc, "k_adj k_fixef G_adj G_df")
}
function count(v: any): number { need(Number.isSafeInteger(v) && v >= 0); return v }

function rows(fit: any): string[] | null {
  const components = fit.actual?.components, mapping = fit.used_mapping
  if (!Array.isArray(components) || !components.length || !Array.isArray(mapping) || mapping.length !== fit.physical_count) return null
  const columns = new Set<string>()
  for (const c of components) {
    if (!fields(c, "column source_ref namespace") || Object.keys(c).length !== 3 || !text(c.column) || !text(c.source_ref)
      || typeof c.namespace !== "string" || !/^[a-f0-9]{64}$/.test(c.namespace) || columns.has(c.column)) return null
    columns.add(c.column)
  }
  const keys: string[] = []
  for (const row of mapping) {
    if (!Array.isArray(row) || row.length !== components.length || !row.some(v => v !== null)) return null
    for (const [i, value] of row.entries()) {
      if (value === null) continue
      const match = typeof value === "string" && /^row:v2:([a-f0-9]{64}):([1-9][0-9]{0,18})$/.exec(value)
      if (!match || match[1] !== components[i].namespace || BigInt(match[2]!) > 9223372036854775807n) return null
    }
    keys.push(JSON.stringify(row))
  }
  return new Set(keys).size === keys.length ? keys : null
}
function sample(parent: Run, child: Run): ResearchBranchComparisonData["sample"] {
  const p = parent.observations.fit, c = child.observations.fit
  need(object(p) && object(c))
  const result: ResearchBranchComparisonData["sample"] = { status: "not_comparable", parentPhysical: count(p.physical_count), childPhysical: count(c.physical_count), parentNobs: count(p.statistical_nobs), childNobs: count(c.statistical_nobs),
    intersection: null, parentOnly: null, childOnly: null, sameOrder: null, reason: null }
  const a = rows(p), b = rows(c)
  if (!a || !b) { result.reason = "实际来源组件或完整行身份映射缺失、无效或重复。"; return result }
  if (!same(p.actual.components, c.actual.components)) { result.reason = "实际来源组件的列名、来源或 namespace 不同，无法对齐行身份。"; return result }
  const left = new Set(a), right = new Set(b), intersection = a.filter(row => right.has(row)).length
  return { ...result, status: intersection === left.size && intersection === right.size ? "matched" : "changed", intersection,
    parentOnly: left.size - intersection, childOnly: right.size - intersection, sameOrder: a.length === b.length && a.every((row, i) => row === b[i]) }
}
function terms(run: Run): Map<string, Term> {
  const c = run.resultRecord.coefficients
  need(object(c) && Array.isArray(c.names) && c.names.length > 0 && c.names.every(text) && new Set(c.names).size === c.names.length
    && Array.isArray(c.estimate) && c.estimate.length === c.names.length && c.estimate.every(finite))
  for (const key of ["std_error", "ci_low", "ci_high"]) need(c[key] === undefined || c[key] === null || Array.isArray(c[key]) && c[key].length <= c.names.length && c[key].every((v: any) => v === null || finite(v)))
  return new Map(c.names.map((name: string, i: number) => [name, { estimate: c.estimate[i], standardError: c.std_error?.[i] ?? null, ciLow: c.ci_low?.[i] ?? null, ciHigh: c.ci_high?.[i] ?? null }]))
}

export function compareResearchBranchRuns(parent: Run, child: Run): ResearchBranchComparisonData {
  const changes = [...new Set([...Object.keys(parent.spec), ...Object.keys(child.spec)])].sort().filter(field => !same((parent.spec as any)[field], (child.spec as any)[field]))
    .map(field => ({ field, parent: json((parent.spec as any)[field]), child: json((child.spec as any)[field]) }))
  const parentCode = parent.observations.codeSHA256, childCode = child.observations.codeSHA256
  if (parentCode !== childCode) changes.push({ field: "codeSHA256", parent: typeof parentCode === "string" ? parentCode : json(parentCode), child: typeof childCode === "string" ? childCode : json(childCode) })
  const actualSample = sample(parent, child), a = terms(parent), b = terms(child)
  const coefficients = [...new Set([...a.keys(), ...b.keys()])].map(name => {
    const p = a.get(name) ?? null, c = b.get(name) ?? null, delta = p && c ? c.estimate - p.estimate : null
    need(delta === null || finite(delta)); return { name, parent: p, child: c, estimateDelta: delta }
  })
  const reasons: string[] = []
  const check = (label: string, p: any, c: any, valid = known) => {
    if (!valid(p) || !valid(c)) reasons.push(label + "缺少可核验的关键信息。")
    else if (!same(p, c)) reasons.push(label + "不同。")
  }
  check("执行代码版本", parentCode, childCode, v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v))
  if (actualSample.status !== "matched") reasons.push("实际样本不同或来源身份不可比。")
  if (actualSample.parentNobs !== actualSample.childNobs) reasons.push("实际统计 N 不同。")
  const p = parent.observations.fit, c = child.observations.fit, pr = parent.resultRecord, cr = child.resultRecord
  for (const [key, label] of [["dependent", "被解释变量"], ["explanatory", "核心解释变量"], ["controls", "控制变量"], ["fixedEffects", "固定效应"], ["clusterBy", "聚类变量"]]) {
    check("实际规格的" + label, p.parameters?.[key!], c.parameters?.[key!])
  }
  for (const [key, label] of [["engine", "估计器"], ["intercept", "截距"], ["weights", "权重"], ["vcov", "协方差设定"], ["ssc", "小样本设定"], ["fixef_rm", "固定效应剔除"], ["collin_tol", "共线容差"]]) {
    check("实际模型的" + label, p.parameters?.model?.[key!], c.parameters?.model?.[key!], key === "weights" ? v => v === null || fields(v, "column type") && known(v) : known)
  }
  check("实际读取与处理计划", parent.spec.execution, child.spec.execution, v => fields(v, "version reads steps data model") && object(v.model))
  check("实际库", p.library, c.library, v => text(v) && v !== "unknown")
  check("实际库版本", p.library_version, c.library_version, v => text(v) && v !== "unknown")
  check("实际协方差类型", pr.vcov?.type, cr.vcov?.type, metadata)
  check("实际协方差 detail", pr.vcov?.detail, cr.vcov?.detail, metadata)
  check("实际聚类变量", pr.clusters?.variables, cr.clusters?.variables, v => Array.isArray(v) && v.every(text))
  const clusters = (r: any) => object(r.clusters?.counts) && Array.isArray(r.clusters?.variables)
    && r.clusters.variables.every((name: string) => Object.hasOwn(r.clusters.counts, name)) && Object.values(r.clusters.counts).every(v => Number.isSafeInteger(v) && (v as number) > 0)
  if (!clusters(pr) || !clusters(cr)) reasons.push("实际聚类组数缺少可核验的关键信息。")
  else check("实际聚类组数", pr.clusters.counts, cr.clusters.counts, object)
  for (const [key, label] of [["distribution", "分布"], ["df", "自由度"], ["ci_level", "置信水平"], ["small_sample", "小样本修正"], ["library_config", "库配置"]]) {
    const valid = key === "distribution" ? (v: any) => v === "t" || v === "normal"
      : key === "df" ? (v: any) => finite(v) && v > 0 || v === null && pr.inference?.distribution === "normal" && cr.inference?.distribution === "normal"
      : key === "ci_level" ? (v: any) => finite(v) && v > 0 && v < 1 : object
    check("推断" + label, pr.inference?.[key!], cr.inference?.[key!], valid)
  }
  for (const [run, label] of [[parent, "父运行"], [child, "分支运行"]] as const) {
    const f = run.observations.fit, r = run.resultRecord, spec = run.spec
    const expected = { dependent: spec.dependent, explanatory: spec.explanatory, controls: spec.controls, fixedEffects: spec.fixedEffects, clusterBy: spec.clusterBy, model: spec.execution?.model }
    if (!same(f.parameters, expected)) reasons.push(label + "的实际规格与固定计划不一致。")
    if (!inferenceDetails(r) || !same(f.inference, r.inference)) reasons.push(label + "的实际推断观测与结果不完整或不一致。")
    if (!text(r.library) || !text(r.library_version) || f.library !== r.library || f.library_version !== r.library_version) reasons.push(label + "的实际库或版本与结果不一致。")
  }
  if (!same([...a.keys()].sort(), [...b.keys()].sort())) reasons.push("实际系数项不同。")
  if (coefficients.some(term => [term.parent, term.child].some(value => value && [value.standardError, value.ciLow, value.ciHigh].some(v => v === null)))) reasons.push("系数的标准误或区间缺少关键信息。")
  return { changes, sample: actualSample, coefficients, inference: { comparable: reasons.length === 0, reasons } }
}
