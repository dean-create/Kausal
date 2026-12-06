// 有限执行计划的确认内容；不创建运行、不读取数据、不授予处理或进程权限。
import { FEOLS_ENGINE_FAMILY, isDataProfileInteger, isSupportedFeolsEngine } from "../../../packages/contract/src"
import type { FeolsExecutionModel, ExecutionCodeRef, ExecutionPlan, ExecutionPredicate, ExecutionScalar, ExecutionStep, MainSpec, QuestionCard } from "../../../packages/contract/src"

const MAX_PLAN_BYTES = 48 * 1024
const fail = (field: string): never => { throw new Error(`execution.${field} 无效、未知或与主规格不一致`) }
const sanitizeKey = (k: string) => k.replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 40)
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
function fields(v: unknown, allowed: string[], required = allowed, where = "execution"): Record<string, any> {
  const hint = where === "execution.model" ? "（注：被解释变量/核心解释变量/控制变量/固定效应/聚类直接取主规格顶层字段，model 内只填 engine、vcov 等估计器参数）" : ""
  if (!object(v)) throw new Error(`${where} 必须是对象（允许字段：${allowed.join("、")}）${hint}`)
  const unknown = Object.keys(v).filter(k => !allowed.includes(k)).slice(0, 8).map(sanitizeKey)
  if (unknown.length) throw new Error(`${where} 存在不支持的字段：${unknown.join("、")}（仅允许：${allowed.join("、")}）${hint}`)
  const missing = required.filter(k => !Object.hasOwn(v, k)).slice(0, 8)
  if (missing.length) throw new Error(`${where} 缺少必填字段：${missing.join("、")}（允许字段：${allowed.join("、")}）${hint}`)
  return v
}
const text = (v: unknown, field: string, max = 256): string => {
  if (typeof v !== "string" || !v.trim() || v.includes("\0") || Buffer.byteLength(v) > max || Buffer.from(v).toString("utf8") !== v) return fail(field)
  return v
}
const names = (v: unknown, field: string, minimum = 0, maximum = 30): string[] => {
  if (!Array.isArray(v) || v.length < minimum || v.length > maximum) return fail(field)
  const out = v.map(x => text(x, field)); if (new Set(out).size !== out.length) return fail(field); return out
}
function choice<T extends string>(v: unknown, choices: readonly T[], field: string): T {
  if (typeof v !== "string" || !choices.includes(v as T)) {
    const got = typeof v === "string" ? JSON.stringify(sanitizeKey(v)) : typeof v
    const extra = field === "model.vcov" ? "；聚类变量请写在主规格顶层 clusterBy，不要把 vcov 写成对象" : ""
    throw new Error(`execution.${field} 无效（收到：${got}；仅允许：${choices.join("、")}${extra}）`)
  }
  return v as T
}
const bool = (v: unknown, field: string): boolean => typeof v === "boolean" ? v : fail(field)
const number = (v: unknown, field: string): number => typeof v === "number" && Number.isFinite(v) && (Number.isInteger(v) ? Number.isSafeInteger(v) : true) ? (Object.is(v, -0) ? 0 : v) : fail(field)
function scalar(v: unknown, field: string): ExecutionScalar {
  if (typeof v === "string" && !v.includes("\0") && Buffer.byteLength(v) <= 256 && Buffer.from(v).toString("utf8") === v) return v
  if (!object(v)) return typeof v === "boolean" ? v : typeof v === "number" ? number(v, field) : text(v, field)
  fields(v, ["type", "value"], ["type", "value"], `execution.${field}`)
  if (v.type === "integer" && isDataProfileInteger(v.value)) return { type: "integer", value: v.value }
  if (v.type === "date" && typeof v.value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.value)) {
    const date = new Date(v.value + "T00:00:00.000Z")
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === v.value) return { type: "date", value: v.value }
  }
  return fail(field)
}
const fallback = <T>(v: T | undefined, defaultValue: T): T => v === undefined ? defaultValue : v
const alias = (v: unknown, where = "execution.frame"): string => {
  if (typeof v !== "string" || !v.trim() || v.includes("\0") || Buffer.byteLength(v) > 32 || Buffer.from(v).toString("utf8") !== v || !/^[A-Za-z][A-Za-z0-9_]*$/.test(v)) {
    throw new Error(`${where} 必须是英文表别名（以字母开头，仅含字母/数字/下划线，如 "df"；不能填带后缀的文件名）`)
  }
  return v
}

export function parseExecutionCodeRef(raw: unknown): ExecutionCodeRef {
  const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
  if (object(raw) && raw.kind === "method_package") {
    const v = fields(raw, ["kind", "packageId", "contentHash", "selectionRevision"], undefined, "execution.codeRef")
    if (typeof v.packageId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v.packageId) || !hash(v.contentHash)
      || !Number.isSafeInteger(v.selectionRevision) || v.selectionRevision < 1) return fail("codeRef")
    return { kind: "method_package", packageId: v.packageId, contentHash: v.contentHash, selectionRevision: v.selectionRevision }
  }
  const v = fields(raw, ["kind", "path", "sha256", "bytes"], undefined, "execution.codeRef"), name = text(v.path, "codeRef.path", 300)
  if (v.kind !== "workspace_python" || /[\\:\x00-\x1f\x7f]/.test(name) || !name.endsWith(".py") || name.split("/").some(part => !part || part.startsWith(".") || part !== part.trim())
    || !hash(v.sha256) || !Number.isSafeInteger(v.bytes) || v.bytes < 1 || v.bytes > 512 * 1024) return fail("codeRef")
  return { kind: "workspace_python", path: name, sha256: v.sha256, bytes: v.bytes }
}

function predicate(raw: unknown, where = "execution.predicate"): ExecutionPredicate {
  const p = fields(raw, ["column", "op", "value", "values"], ["column", "op"], where), column = text(p.column, "predicate.column")
  if (p.op === "is_missing" || p.op === "not_missing") { fields(p, ["column", "op"], ["column", "op"], where); return { column, op: p.op } }
  if (p.op === "in" || p.op === "not_in") {
    fields(p, ["column", "op", "values"], ["column", "op", "values"], where)
    if (!Array.isArray(p.values) || !p.values.length || p.values.length > 100) return fail("predicate.values")
    const values = p.values.map((v: unknown) => scalar(v, "predicate.values"))
    if (new Set(values.map(v => JSON.stringify(v))).size !== values.length) return fail("predicate.values")
    return { column, op: p.op, values }
  }
  fields(p, ["column", "op", "value"], ["column", "op", "value"], where)
  const op = choice(p.op, ["eq", "ne", "lt", "le", "gt", "ge"] as const, "predicate.op"), value = scalar(p.value, "predicate.value")
  if (["lt", "le", "gt", "ge"].includes(op) && typeof value !== "number" && !object(value)) return fail("predicate.value")
  return { column, op, value }
}

export type ParseExecutionPlanOptions = {
  /** 为 false 时拒绝模型直接传入 acknowledgeSampleLoss；默认 true 以兼容历史账本与既有测试。 */
  allowModelAcknowledgeLoss?: boolean
}

export function assertNoModelAcknowledgeSampleLoss(rawSpecOrExecution: unknown): void {
  if (!object(rawSpecOrExecution)) return
  const exec = object(rawSpecOrExecution.execution) ? rawSpecOrExecution.execution : rawSpecOrExecution
  if (Object.hasOwn(exec, "acknowledgeSampleLoss")) {
    throw new Error("execution.acknowledgeSampleLoss 不允许由模型自行填写；样本流失超过阈值时须由用户在主规格确认卡上亲自确认")
  }
}

export function parseExecutionPlan(raw: unknown, spec: MainSpec, options?: ParseExecutionPlanOptions): ExecutionPlan {
  let bytes: number
  try { bytes = Buffer.byteLength(JSON.stringify(raw)) } catch { return fail("json") }
  if (bytes > MAX_PLAN_BYTES) return fail("size")
  if (options?.allowModelAcknowledgeLoss === false && object(raw) && Object.hasOwn(raw, "acknowledgeSampleLoss")) {
    throw new Error("execution.acknowledgeSampleLoss 不允许由模型自行填写；样本流失超过阈值时须由用户在主规格确认卡上亲自确认")
  }
  const allowedTopFields = options?.allowModelAcknowledgeLoss === false
    ? ["version", "reads", "steps", "data", "model", "codeRef"]
    : ["version", "reads", "steps", "data", "model", "codeRef", "acknowledgeSampleLoss"]
  const p = fields(raw, allowedTopFields, ["reads", "steps", "data", "model"], "execution")
  const codeRef = Object.hasOwn(p, "codeRef") ? parseExecutionCodeRef(p.codeRef) : undefined
  const acknowledgeSampleLoss = Object.hasOwn(p, "acknowledgeSampleLoss") ? bool(p.acknowledgeSampleLoss, "acknowledgeSampleLoss") : false
  if (fallback(p.version, 1) !== 1) return fail("version")
  text(spec.dependent, "dependent"); names(spec.explanatory, "explanatory", 1, 10); names(spec.controls, "controls"); names(spec.fixedEffects, "fixedEffects", 0, 10); names(spec.clusterBy, "clusterBy", 0, 2)
  const regressors = [...spec.explanatory, ...spec.controls]
  if (new Set(regressors).size !== regressors.length || regressors.includes(spec.dependent)) return fail("regressors")
  if (!Array.isArray(p.reads) || !p.reads.length || p.reads.length > 10 || !Array.isArray(p.steps) || p.steps.length > 30) return fail("reads/steps")
  const frames = new Set<string>(), inputs = new Set<string>()
  const reads = p.reads.map((v: unknown, i: number) => {
    const where = `execution.reads[${i}]`
    const r = fields(v, ["name", "inputName"], ["name", "inputName"], where), name = alias(r.name, `${where}.name`), inputName = text(r.inputName, `reads[${i}].inputName`, 200)
    if (inputName !== inputName.trim() || inputName.startsWith(".") || /[\\/\x00-\x1f\x7f]/.test(inputName) || !/\.(csv|tsv|xls|xlsx|xlsm|dta|sav|zsav|parquet|pq)$/i.test(inputName)) {
      throw new Error(`${where}.inputName 无效（仅填输入目录内的文件名，不含路径，支持 csv/tsv/xls/xlsx/xlsm/dta/sav/zsav/parquet）`)
    }
    if (frames.has(name)) throw new Error(`${where}.name 别名 "${name}" 重复`)
    if (inputs.has(inputName)) throw new Error(`${where}.inputName "${sanitizeKey(inputName)}" 不能重复读取同一文件`)
    frames.add(name); inputs.add(inputName); return { name, inputName }
  })
  const input = (v: unknown, where = "execution.input") => {
    const name = alias(v, where)
    if (!frames.has(name)) {
      const available = [...frames]
      throw new Error(`${where} 引用了未定义的表别名 "${name}"（当前可用别名：${available.length ? available.join("、") : "无"}；请填 reads[].name 或前面步骤的 steps[].output）`)
    }
    return name
  }
  const steps: ExecutionStep[] = p.steps.map((v: unknown, i: number) => {
    const where = `execution.steps[${i}]`
    if (!object(v)) return fail("step")
    let step: ExecutionStep
    if (v.kind === "merge") {
      fields(v, ["kind", "left", "right", "output", "on", "leftOn", "rightOn", "relationship", "how", "suffixes"], ["kind", "left", "right", "output", "relationship", "how"], where)
      if (v.on !== undefined && (v.leftOn !== undefined || v.rightOn !== undefined)) return fail("merge.keys")
      const leftOn = names(v.on ?? v.leftOn, "leftOn", 1, 10), rightOn = names(v.on ?? v.rightOn, "rightOn", 1, 10)
      if (leftOn.length !== rightOn.length) return fail("merge.keys")
      const suffixes = fallback(v.suffixes, ["", "_right"])
      if (!Array.isArray(suffixes) || suffixes.length !== 2 || suffixes.some(s => typeof s !== "string" || s.includes("\0") || Buffer.byteLength(s) > 32 || Buffer.from(s).toString("utf8") !== s) || suffixes[0] === suffixes[1]) return fail("suffixes")
      step = { kind: "merge", left: input(v.left, `${where}.left`), right: input(v.right, `${where}.right`), output: alias(v.output, `${where}.output`), leftOn, rightOn,
        relationship: choice(v.relationship, ["one_to_one", "many_to_one", "one_to_many", "many_to_many"] as const, `steps[${i}].relationship`), how: choice(v.how, ["inner", "left", "right", "outer"] as const, `steps[${i}].how`), suffixes: [suffixes[0], suffixes[1]] }
    } else if (v.kind === "filter") {
      fields(v, ["kind", "input", "output", "predicates", "match", "missing"], ["kind", "input", "output", "predicates"], where)
      if (!Array.isArray(v.predicates) || !v.predicates.length || v.predicates.length > 20) return fail("predicates")
      step = { kind: "filter", input: input(v.input, `${where}.input`), output: alias(v.output, `${where}.output`), predicates: v.predicates.map((pv: unknown, pi: number) => predicate(pv, `${where}.predicates[${pi}]`)), match: choice(fallback(v.match, "all"), ["all", "any"] as const, `steps[${i}].match`), missing: choice(fallback(v.missing, "exclude"), ["exclude", "include"] as const, `steps[${i}].missing`) }
    } else if (v.kind === "winsor") {
      fields(v, ["kind", "input", "output", "columns", "lower", "upper", "by", "interpolation", "missing"], ["kind", "input", "output", "columns", "lower", "upper"], where)
      const lower = number(v.lower, "lower"), upper = number(v.upper, "upper")
      if (lower < 0 || upper > 1 || lower >= upper) return fail("winsor.quantiles")
      step = { kind: "winsor", input: input(v.input, `${where}.input`), output: alias(v.output, `${where}.output`), columns: names(v.columns, "columns", 1), lower, upper, by: names(fallback(v.by, []), "by", 0, 10),
        interpolation: choice(fallback(v.interpolation, "linear"), ["linear"] as const, `steps[${i}].interpolation`), missing: choice(fallback(v.missing, "preserve"), ["preserve"] as const, `steps[${i}].missing`) }
    } else if (v.kind === "unit") {
      fields(v, ["kind", "input", "output", "column", "factor", "from", "to"], undefined, where)
      const factor = number(v.factor, "factor"); if (factor <= 0) return fail("factor")
      step = { kind: "unit", input: input(v.input, `${where}.input`), output: alias(v.output, `${where}.output`), column: text(v.column, "column"), factor, from: text(v.from, "from"), to: text(v.to, "to") }
    } else if (v.kind === "coerce_numeric") {
      fields(v, ["kind", "input", "output", "columns", "on_error", "strip_commas"], ["kind", "input", "output", "columns"], where)
      step = { kind: "coerce_numeric", input: input(v.input, `${where}.input`), output: alias(v.output, `${where}.output`), columns: names(v.columns, "columns", 1), on_error: choice(fallback(v.on_error, "null"), ["null", "raise"] as const, `steps[${i}].on_error`), strip_commas: bool(fallback(v.strip_commas, true), "strip_commas") }
    } else if (v.kind === "pad_code") {
      fields(v, ["kind", "input", "output", "columns", "width", "fillchar", "side"], ["kind", "input", "output", "columns", "width"], where)
      const width = number(v.width, "width"); if (!Number.isInteger(width) || width < 1 || width > 64) return fail("pad_code.width")
      const fillchar = fallback(v.fillchar, "0"); if (typeof fillchar !== "string" || fillchar.length !== 1 || /[\x00-\x1f\x7f]/.test(fillchar)) return fail("pad_code.fillchar")
      step = { kind: "pad_code", input: input(v.input, `${where}.input`), output: alias(v.output, `${where}.output`), columns: names(v.columns, "columns", 1), width, fillchar, side: choice(fallback(v.side, "left"), ["left", "right"] as const, `steps[${i}].side`) }
    } else if (v.kind === "deduplicate") {
      fields(v, ["kind", "input", "output", "subset", "keep", "missing", "order_by"], ["kind", "input", "output", "subset"], where)
      const rawOrder = fallback(v.order_by, [])
      if (!Array.isArray(rawOrder) || rawOrder.length > 10) return fail("deduplicate.order_by")
      const seenOrder = new Set<string>()
      const order_by = rawOrder.map((item: unknown, oi: number) => {
        const o = fields(item, ["column", "ascending"], ["column", "ascending"], `${where}.order_by[${oi}]`)
        const column = text(o.column, "order_by.column"); if (seenOrder.has(column)) return fail("deduplicate.order_by"); seenOrder.add(column)
        return { column, ascending: bool(o.ascending, "order_by.ascending") }
      })
      step = { kind: "deduplicate", input: input(v.input, `${where}.input`), output: alias(v.output, `${where}.output`), subset: names(v.subset, "subset", 1), keep: choice(fallback(v.keep, "first"), ["first", "last", "none"] as const, `steps[${i}].keep`), missing: choice(fallback(v.missing, "preserve"), ["drop", "preserve", "group"] as const, `steps[${i}].missing`), order_by }
    } else if (v.kind === "dropna") {
      fields(v, ["kind", "input", "output", "subset", "how"], ["kind", "input", "output", "subset"], where)
      step = { kind: "dropna", input: input(v.input, `${where}.input`), output: alias(v.output, `${where}.output`), subset: names(v.subset, "subset", 1), how: choice(fallback(v.how, "any"), ["any", "all"] as const, `steps[${i}].how`) }
    } else {
      throw new Error(`${where}.kind 无效（收到：${sanitizeKey(String(v.kind ?? "缺失"))}；仅允许：merge、filter、winsor、unit、coerce_numeric、pad_code、deduplicate、dropna；无需数据清洗时请将 execution.steps 设为 []；受管步骤不支持自定义公式或事件期衍生列构造）`)
    }
    if (frames.has(step.output)) throw new Error(`${where}.output 别名 "${step.output}" 与已有表别名重复`)
    frames.add(step.output); return step
  })
  const data = input(p.data, "execution.data")
  if (object(p.model) && p.model.engine === "killstata.ar_f@1") {
    const m = fields(p.model, ["engine", "intercept", "alpha", "instrument", "missing"], undefined, "execution.model")
    const instrument = text(m.instrument, "instrument")
    if (spec.explanatory.length !== 1 || spec.controls.length !== 1 || spec.fixedEffects.length || spec.clusterBy.length
      || new Set([spec.dependent, spec.explanatory[0], spec.controls[0], instrument]).size !== 4
      || m.intercept !== true || m.alpha !== .05 || m.missing !== "error") return fail("ar_f")
    return { version: 1, reads, steps, data, model: { engine: "killstata.ar_f@1", intercept: true, alpha: .05, instrument, missing: "error" }, ...(codeRef ? { codeRef } : {}), ...(acknowledgeSampleLoss ? { acknowledgeSampleLoss: true } : {}) }
  }
  if (codeRef) return fail("codeRef.model")
  const m = fields(p.model, ["engine", "intercept", "weights", "vcov", "ssc", "fixef_rm", "collin_tol"], ["vcov"], "execution.model")
  const rawEngine = fallback(m.engine, FEOLS_ENGINE_FAMILY)
  if (!isSupportedFeolsEngine(rawEngine)) {
    const got = typeof rawEngine === "string" ? JSON.stringify(sanitizeKey(rawEngine)) : typeof rawEngine
    throw new Error(`execution.model.engine 无效（收到：${got}；仅允许：${FEOLS_ENGINE_FAMILY} 或 ${FEOLS_ENGINE_FAMILY}@0.60.0–@0.70.x）`)
  }
  const engine = rawEngine
  const vcov = choice(m.vcov, ["iid", "hetero", "HC1", "HC2", "HC3", "CRV1", "CRV3"] as const, "model.vcov")
  if (vcov.startsWith("CRV") !== (spec.clusterBy.length > 0)) {
    throw new Error(`execution.model.vcov（${vcov}）与主规格 clusterBy 不一致：使用 CRV1/CRV3 时顶层 clusterBy 不能为空；不聚类时请用 iid、hetero、HC1、HC2 或 HC3`)
  }
  let weights: FeolsExecutionModel["weights"] = null
  if (m.weights !== undefined && m.weights !== null) { const w = fields(m.weights, ["column", "type"], undefined, "execution.model.weights"); weights = { column: text(w.column, "weights.column"), type: choice(w.type, ["aweights", "fweights"] as const, "model.weights.type") } }
  const s = m.ssc === undefined ? {} : fields(m.ssc, ["k_adj", "k_fixef", "G_adj", "G_df"], [], "execution.model.ssc")
  const collin_tol = number(fallback(m.collin_tol, 1e-9), "collin_tol"); if (collin_tol <= 0 || collin_tol >= 1) return fail("collin_tol")
  return { version: 1, reads, steps, data, ...(acknowledgeSampleLoss ? { acknowledgeSampleLoss: true } : {}), model: { engine, intercept: bool(fallback(m.intercept, true), "intercept"), weights, vcov,
    ssc: { k_adj: bool(fallback(s.k_adj, true), "ssc.k_adj"), k_fixef: choice(fallback(s.k_fixef, "nonnested"), ["none", "full", "nonnested"] as const, "model.ssc.k_fixef"), G_adj: bool(fallback(s.G_adj, true), "ssc.G_adj"), G_df: choice(fallback(s.G_df, "min"), ["min", "conventional"] as const, "model.ssc.G_df") },
    fixef_rm: choice(fallback(m.fixef_rm, "singleton"), ["singleton", "none"] as const, "model.fixef_rm"), collin_tol } }
}

/** 同一张确认卡完整显示，数值仍是计划值；实际观测与来源核对属于后续run。 */
export function executionRows(p: ExecutionPlan, hasFixedEffects: boolean): QuestionCard["rows"] {
  const m = p.model
  const stepText = (s: ExecutionStep): string => {
    if (s.kind === "merge") return `${s.left} + ${s.right} → ${s.output}；键 ${s.leftOn.map((key, i) => `${JSON.stringify(key)} ↔ ${JSON.stringify(s.rightOn[i])}`).join("、")}；${s.relationship}；${s.how}；同名列后缀=${JSON.stringify(s.suffixes)}；空键沿pandas匹配语义`
    if (s.kind === "filter") return `${s.input} → ${s.output}；match=${s.match}；比较结果未知时missing=${s.missing}；${s.predicates.map(v => JSON.stringify(v)).join("；")}`
    if (s.kind === "winsor") return `${s.input} → ${s.output}；列=${JSON.stringify(s.columns)}；分位数=${s.lower}/${s.upper}；分组=${JSON.stringify(s.by)}；interpolation=${s.interpolation}；missing=${s.missing}`
    if (s.kind === "coerce_numeric") return `${s.input} → ${s.output}；数值化=${JSON.stringify(s.columns)}；on_error=${s.on_error}；strip_commas=${s.strip_commas}`
    if (s.kind === "pad_code") return `${s.input} → ${s.output}；补位=${JSON.stringify(s.columns)}；width=${s.width}；fillchar=${JSON.stringify(s.fillchar)}；side=${s.side}`
    if (s.kind === "deduplicate") return `${s.input} → ${s.output}；去重键=${JSON.stringify(s.subset)}；keep=${s.keep}；missing=${s.missing}；order_by=${JSON.stringify(s.order_by)}`
    if (s.kind === "dropna") return `${s.input} → ${s.output}；去缺失=${JSON.stringify(s.subset)}；how=${s.how}`
    return `${s.input} → ${s.output}；${JSON.stringify(s.column)}：${s.from} → ${s.to}；乘以 ${s.factor}`
  }
  if (m.engine === "killstata.ar_f@1") return [
    ...p.reads.map(r => ({ label: `读取 ${r.name}`, value: `${r.inputName}；按当前确认读法；来源绑定待执行` })),
    ...p.steps.map((s, i) => ({ label: `处理 ${i + 1} · ${s.kind}`, value: stepText(s) })),
    { label: "实际计算表", value: `${p.data}；全部四角色完整样本，实际行身份待受信执行核对` },
    { label: p.codeRef ? "实验候选与截距" : "AR-F实现与截距", value: p.codeRef ? (p.codeRef.kind === "method_package"
      ? `方法包 ${p.codeRef.packageId}；contentHash=${p.codeRef.contentHash}；启用修订=${p.codeRef.selectionRevision}`
      : `代码 ${p.codeRef.path}；SHA256=${p.codeRef.sha256}；${p.codeRef.bytes}字节`) + "；入口run(frame, parameters)；intercept=true" : `${m.engine}；intercept=true；固定代码版本由本次执行binding绑定` },
    { label: "工具变量", value: JSON.stringify(m.instrument) },
    { label: "置信集与检验", value: "同方差经典AR-F；alpha=0.05；95%完整非拒绝集；F(1, n-3)，实际n待执行；包含无界/两段/空集，不回退Wald" },
    { label: "样本处理", value: "missing=error；不自动删行或换变量，缺失/非有限必须在已批准处理步骤明确解决；无FE、权重或聚类" + (p.acknowledgeSampleLoss ? "；acknowledgeSampleLoss=true" : "") },
    { label: "来源边界", value: p.codeRef ? "实验候选的内部样本未知；本次确认不授正式交付资格，代码与输入供给、原输出及包外比较分别记录。" : "当前为受信参考实现；数值声明/包检查不签研究来源，实际读取、全行数组观测与私有完成另行核验。" },
  ]
  return [
    ...p.reads.map(r => ({ label: `读取 ${r.name}`, value: `${r.inputName}；按当前确认读法；来源绑定待执行` })),
    ...p.steps.map((s, i) => ({ label: `处理 ${i + 1} · ${s.kind}`, value: stepText(s) })),
    { label: "实际估计表", value: `${p.data}；确认计划参数，不等于输入来源已绑定或运行已完成` },
    { label: "估计器与截距", value: `${m.engine}；intercept=${m.intercept}；列/FE/聚类逐字使用本卡字段` },
    { label: "权重", value: m.weights ? `${m.weights.column}；${m.weights.type}` : "null（无权重）" },
    { label: "实际协方差", value: `${m.vcov}；distribution=t；ci_level=0.95；df由实际拟合提取` },
    { label: "小样本修正", value: Object.entries(m.ssc).map(([k, v]) => `${k}=${v}`).join("；") + (!hasFixedEffects ? "；无FE时k_fixef不适用" : "") + (!m.vcov.startsWith("CRV") ? "；非聚类时G_adj/G_df不适用" : "") },
    { label: "样本与共线处理", value: `模型变量缺失按库规则剔除；fixef_rm=${m.fixef_rm}${hasFixedEffects ? "" : "（无FE，不适用）"}；collin_tol=${m.collin_tol}；共线项按库剔除并在运行时核对${p.acknowledgeSampleLoss ? "；acknowledgeSampleLoss=true" : ""}` },
    { label: "说明与授权边界", value: "sample/inference是说明文字，不自动解析或声称语义等价；本次确认以上显式参数和有序处理计划，输入绑定及实际执行另行核验。" },
  ]
}

// Schema只描述工具输入；确定性parser仍负责跨字段、引用、精度与完整规格校验。
const stringSchema = { type: "string", maxLength: 256 }
const stringArray = { type: "array", maxItems: 30, items: stringSchema }
const enumSchema = (...values: string[]) => ({ type: "string", enum: values })
const schemaObject = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object", additionalProperties: false, required, properties })
const scalarSchema = { anyOf: [stringSchema, { type: "number" }, { type: "boolean" }, schemaObject({ type: enumSchema("integer"), value: stringSchema }), schemaObject({ type: enumSchema("date"), value: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" } })] }
const predicateSchema = { anyOf: [
  schemaObject({ column: stringSchema, op: enumSchema("eq", "ne", "lt", "le", "gt", "ge"), value: scalarSchema }),
  schemaObject({ column: stringSchema, op: enumSchema("in", "not_in"), values: { type: "array", minItems: 1, maxItems: 100, items: scalarSchema } }),
  schemaObject({ column: stringSchema, op: enumSchema("is_missing", "not_missing") }),
] }
export const executionPlanSchema = schemaObject({
  version: { type: "integer", enum: [1], description: "固定为 1" },
  reads: { type: "array", minItems: 1, maxItems: 10, description: "输入文件清单：name 填英文表别名（如 df），inputName 填输入文件名（禁止填 sheet/headerRows 等读表字段）", items: schemaObject({
    name: { ...stringSchema, description: "英文表别名（以字母开头，仅含字母/数字/下划线，如 df）" },
    inputName: { ...stringSchema, description: "输入目录中的文件名（如 did.xlsx）" },
  }) },
  steps: { type: "array", maxItems: 30, description: "有序清洗步骤（无需清洗时直接传 []）；仅支持 8 类算子，不支持自定义公式或衍生列", items: { anyOf: [
    schemaObject({ kind: enumSchema("merge"), left: stringSchema, right: stringSchema, output: stringSchema, on: stringArray, leftOn: stringArray, rightOn: stringArray,
      relationship: enumSchema("one_to_one", "many_to_one", "one_to_many", "many_to_many"), how: enumSchema("inner", "left", "right", "outer"), suffixes: { type: "array", minItems: 2, maxItems: 2, items: { type: "string", maxLength: 32 } } }, ["kind", "left", "right", "output", "relationship", "how"]),
    schemaObject({ kind: enumSchema("filter"), input: stringSchema, output: stringSchema, predicates: { type: "array", minItems: 1, maxItems: 20, items: predicateSchema }, match: enumSchema("all", "any"), missing: enumSchema("exclude", "include") }, ["kind", "input", "output", "predicates"]),
    schemaObject({ kind: enumSchema("winsor"), input: stringSchema, output: stringSchema, columns: stringArray, lower: { type: "number" }, upper: { type: "number" }, by: stringArray, interpolation: enumSchema("linear"), missing: enumSchema("preserve") }, ["kind", "input", "output", "columns", "lower", "upper"]),
    schemaObject({ kind: enumSchema("unit"), input: stringSchema, output: stringSchema, column: stringSchema, factor: { type: "number" }, from: stringSchema, to: stringSchema }),
    schemaObject({ kind: enumSchema("coerce_numeric"), input: stringSchema, output: stringSchema, columns: stringArray, on_error: enumSchema("null", "raise"), strip_commas: { type: "boolean" } }, ["kind", "input", "output", "columns"]),
    schemaObject({ kind: enumSchema("pad_code"), input: stringSchema, output: stringSchema, columns: stringArray, width: { type: "integer", minimum: 1, maximum: 64 }, fillchar: { type: "string", minLength: 1, maxLength: 1 }, side: enumSchema("left", "right") }, ["kind", "input", "output", "columns", "width"]),
    schemaObject({ kind: enumSchema("deduplicate"), input: stringSchema, output: stringSchema, subset: stringArray, keep: enumSchema("first", "last", "none"), missing: enumSchema("drop", "preserve", "group"), order_by: { type: "array", maxItems: 10, items: schemaObject({ column: stringSchema, ascending: { type: "boolean" } }) } }, ["kind", "input", "output", "subset"]),
    schemaObject({ kind: enumSchema("dropna"), input: stringSchema, output: stringSchema, subset: stringArray, how: enumSchema("any", "all") }, ["kind", "input", "output", "subset"]),
  ] } },
  data: { ...stringSchema, description: "最终用于估计的表别名（对应 reads[].name 或最后一步的 steps[].output，如 df；不能填文件名）" },
  codeRef: { anyOf: [
    schemaObject({ kind: enumSchema("method_package"), packageId: { type: "string", pattern: "^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$" }, contentHash: { type: "string", pattern: "^[a-f0-9]{64}$" }, selectionRevision: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }),
    schemaObject({ kind: enumSchema("workspace_python"), path: { type: "string", maxLength: 300 }, sha256: { type: "string", pattern: "^[a-f0-9]{64}$" }, bytes: { type: "integer", minimum: 1, maximum: 512 * 1024 } }),
  ] },
  model: { description: "估计器参数（被解释变量/解释变量/固定效应/聚类请直接放在主规格顶层字段，不写在此处）", anyOf: [schemaObject({ engine: { ...enumSchema("pyfixest.feols", "pyfixest.feols@0.60.0", "pyfixest.feols@0.70.0"), description: "固定为 pyfixest.feols（或兼容版本标签 @0.60.0 / @0.70.0）" }, intercept: { type: "boolean" }, weights: { anyOf: [{ type: "null" }, schemaObject({ column: stringSchema, type: enumSchema("aweights", "fweights") })] },
    vcov: { ...enumSchema("iid", "hetero", "HC1", "HC2", "HC3", "CRV1", "CRV3"), description: "协方差口径字符串（有 clusterBy 时用 CRV1/CRV3，不聚类用 HC1/iid 等）" }, ssc: schemaObject({ k_adj: { type: "boolean" }, k_fixef: enumSchema("none", "full", "nonnested"), G_adj: { type: "boolean" }, G_df: enumSchema("min", "conventional") }, []), fixef_rm: enumSchema("singleton", "none"), collin_tol: { type: "number" } }, ["vcov"]),
    schemaObject({ engine: enumSchema("killstata.ar_f@1"), intercept: { type: "boolean", enum: [true] }, alpha: { type: "number", enum: [.05] }, instrument: stringSchema, missing: enumSchema("error") }),
  ] },
}, ["reads", "steps", "data", "model"])
