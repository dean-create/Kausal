// 新交付的工程来源核对；不批准执行、不发布交付、不判断科学识别。
import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { isSupportedFeolsEngine, type ManagedDeliveryEvidence } from "../../../packages/contract/src"
import { parseArFResultText } from "../../../packages/contract/src/arci"
import { currentMainSpec, parseMainSpec } from "./ledger"
import { readManagedInputs } from "./managed-inputs"
import { readCompletedManagedRun } from "./managed-run"
import type { WorkspacePaths } from "./workspaces"

export const MAX_MANAGED_DELIVERY_JSON_BYTES = 64 * 1024 * 1024
export type ManagedDeliverySelection = { runId?: string; mainResult?: string }
type FrozenJSON = { path: string; sha256: string; bytes: number; record: any; raw: Buffer }
const object = (v: any): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
function need(ok: unknown): asserts ok { if (!ok) throw new Error("固定结果路径、结构或字节无法核对。") }
const normalize = (v: any): any => Array.isArray(v) ? v.map(normalize) : object(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, normalize(v[k])])) : v
const same = (a: any, b: any) => JSON.stringify(normalize(a)) === JSON.stringify(normalize(b))
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
function absolute(value: unknown): asserts value is string { need(typeof value === "string" && path.isAbsolute(value) && path.resolve(value) === value && !/[\x00-\x1f\x7f]/.test(value)) }
function relative(value: unknown): asserts value is string {
  need(typeof value === "string" && !!value && !path.isAbsolute(value) && Buffer.byteLength(value) <= 4096 && !/[\\:\x00-\x1f\x7f]/.test(value) && !value.split("/").some(s => !s || s === "." || s === ".."))
}
function directories(directory: string) {
  let current = path.parse(directory).root
  for (const part of directory.slice(current.length).split(path.sep).filter(Boolean)) { current = path.join(current, part); const stat = lstatSync(current); need(stat.isDirectory() && !stat.isSymbolicLink()) }
}
function json(raw: Buffer) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw), stack: (Set<string> | null)[] = []
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      const start = i; for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++
      let next = i + 1; while (next < text.length && /\s/.test(text[next]!)) next++
      if (text[next] === ":") { const keys = stack.at(-1), key = JSON.parse(text.slice(start, i + 1)); need(keys && !keys.has(key)); keys.add(key) }
    } else if (c === "{" || c === "[") { stack.push(c === "{" ? new Set() : null); need(stack.length <= 100) }
    else if (c === "}" || c === "]") stack.pop()
  }
  const value = JSON.parse(text)
  const finite = (v: any): void => { if (typeof v === "number") need(Number.isFinite(v)); else if (Array.isArray(v)) v.forEach(finite); else if (object(v)) Object.values(v).forEach(finite) }
  finite(value); return value
}
function frozenJSON(root: string, rel: string, required: boolean): FrozenJSON | null {
  relative(rel); const file = path.join(root, rel); directories(path.dirname(file)); const before = lstatSync(file)
  need(before.isFile() && !before.isSymbolicLink() && Number.isSafeInteger(before.size) && (!required || before.size <= MAX_MANAGED_DELIVERY_JSON_BYTES))
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    need(stamp(before) === stamp(fstatSync(fd)))
    const buffer = Buffer.alloc(64 * 1024), chunks: Buffer[] = []; let bytes = 0, n, recognized = required
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      if (!recognized) {
        const first = buffer.subarray(0, n).toString("utf8").trimStart()[0]
        if (first !== undefined && first !== "{") { directories(path.dirname(file)); need(stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file))); return null }
        recognized = first === "{"
      }
      bytes += n; need(bytes <= before.size && bytes <= MAX_MANAGED_DELIVERY_JSON_BYTES); chunks.push(Buffer.from(buffer.subarray(0, n)))
    }
    directories(path.dirname(file)); need(bytes === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)))
    if (!recognized) return null
    const raw = Buffer.concat(chunks)
    let record: any
    try {
      record = json(raw)
    } catch (e) {
      if (e instanceof SyntaxError) {
        throw new Error(`文件 ${rel} 不是合法的标准有限 JSON（若含 Python 裸 NaN/Infinity，请先转为 null 并使用 allow_nan=False 后重跑）。`)
      }
      throw e
    }
    return { path: rel, bytes, sha256: createHash("sha256").update(raw).digest("hex"), record, raw }
  } finally { closeSync(fd) }
}
function documents(root: string, files: string[], main?: string): FrozenJSON[] {
  absolute(root); directories(root); need(Array.isArray(files) && files.length > 0 && files.length <= 100 && new Set(files).size === files.length)
  for (const rel of files) relative(rel)
  return files.map(rel => frozenJSON(root, rel, /\.json$/i.test(rel) || rel === main)).filter((item): item is FrozenJSON => item !== null)
}
const estimation = (r: any) => object(r) && (r.schema==="killstata_ar_f_result" || Object.hasOwn(r, "schema_version") || object(r.coefficients) && Object.hasOwn(r.coefficients, "estimate") || object(r.identity) && Object.hasOwn(r.identity, "run_id"))
/** 与原报告/方法分类组合；坏JSON或路径抛错，不能把读取失败当非估计。 */
export function hasManagedEstimationResults(frozenOutputRoot: string, files: string[]): boolean {
  return documents(frozenOutputRoot, files).some(item => estimation(item.record))
}

export function assessManagedDelivery(w: WorkspacePaths, frozenOutputRoot: string, threadId: string, files: string[], selection?: ManagedDeliverySelection): ManagedDeliveryEvidence {
  const evidence: ManagedDeliveryEvidence = { version: 1, runId: null, mainResult: null, checks: [] }
  const add = (name: string, ok: boolean | null, note: string) => evidence.checks.push({ name, status: ok === null ? "unknown" : ok ? "matched" : "mismatched", note })
  let docs: FrozenJSON[]
  try {
    absolute(w.root); need(uuid(path.basename(w.root)) && uuid(threadId))
    for (const name of ["inputs", "outputs", "repro", "deliveries"] as const) need(w[name] === path.join(w.root, name))
    need(w.codexHome === path.join(w.root, "codex-home")); absolute(frozenOutputRoot)
    need(frozenOutputRoot !== w.outputs && !frozenOutputRoot.startsWith(w.outputs + path.sep))
    need(selection === undefined || object(selection) && Object.keys(selection).every(k => ["runId", "mainResult"].includes(k)))
    if (selection?.runId !== undefined) need(uuid(selection.runId))
    if (selection?.mainResult !== undefined) { relative(selection.mainResult); need(files.includes(selection.mainResult)) }
    docs = documents(frozenOutputRoot, files, selection?.mainResult)
    add("frozen_input", true, "从独立固定输出读取完整JSON，SHA与解析绑定同一份稳定字节。")
  } catch { add("frozen_input", false, "原工作区、选择或固定JSON无效，不能回退到live输出。"); return evidence }
  let main = selection?.mainResult ? docs.find(d => d.path === selection.mainResult) : undefined
  if(docs.some(d=>d.record?.schema==="killstata_ar_f_result") && (!selection?.runId || !selection.mainResult)) {
    add("arci_explicit_selection",null,"AR-F数值声明没有授权身份，须同时明确选择runId和mainResult，不猜唯一或最新文件。")
    return evidence
  }
  if (!selection?.mainResult) {
    const candidates = docs.filter(d => estimation(d.record) && d.record.schema_version === 2 && (!selection?.runId || d.record.identity?.run_id === selection.runId))
    if (candidates.length === 1) main = candidates[0]
    else { add("main_result", null, candidates.length > 1 ? "存在多个v2主结果，须明确选择；不按最新文件猜测。" : "缺少唯一完整v2主结果；v1或过程文件不能补受管来源。"); return evidence }
  }
  if (!main) { add("main_result", null, "没有找到明确选择的固定主结果。"); return evidence }
  evidence.mainResult = main.path; let r = main.record
  const arci=object(r) && r.schema==="killstata_ar_f_result"
  if(arci) {
    try { r=parseArFResultText(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(main.raw)) }
    catch { add("main_result",false,"AR-F原始数值声明无效，不能经JSON舍入或附加资格字段补证。"); return evidence }
  } else if (!object(r) || r.schema_version !== 2) { add("main_result", null, "主结果缺少v2完整证据，不能借旧格式补签。"); return evidence }
  add("main_result", true, arci ? "明确选择的AR-F数值声明已严格读回；声明本身不授来源认证。" : "已明确定位固定v2主结果；身份字段仅用于查找私有回执。")
  const runId = selection?.runId ?? r.identity?.run_id
  if (!uuid(runId)) { add("private_completed_run", null, "没有可定位的受管run；模型自填managed字段不能授证。"); return evidence }
  evidence.runId = runId
  let receipt
  try { receipt = readCompletedManagedRun(w, runId) } catch { add("private_completed_run", null, "私有完成回执或其原始证据损坏，不能借公开文件补证。"); return evidence }
  if (!receipt) { add("private_completed_run", null, "没有经过后端核验的私有完成回执。"); return evidence }
  if(arci ? receipt.version!==3 || receipt.resultKind!=="arci" : receipt.version===3) { add("result_kind",false,"主结果类型与私有完成运行不一致，不能借其它估计量的回执补证。"); return evidence }
  add("private_completed_run", true, "已核私有原始结果/观测、历史user批准、线程指令与固定输入/代码；此项只表示工程来源。")
  if (receipt.version === 2 || receipt.version === 3) {
    const preview = receipt.preview
    add("data_change_preview", preview.preparedRunId === receipt.executionBinding.preparedRunId
      && /^[a-f0-9]{64}$/.test(preview.previewDigest) && preview.expected.bytes > 0
      && receipt.artifacts.some(item => same(item, preview.observed)), "已核原私有批准预览、expected原字节、同一次处理表的fit前比较与实际预览观测。")
  }
  add("workspace_thread", receipt.workspaceRoot === w.root && receipt.workspaceId === path.basename(w.root) && receipt.threadId === threadId && receipt.runId === runId, "运行须属于原工作区、当前线程与选定run。")
  const decision = currentMainSpec(w, threadId)
  try { add("current_user_spec", decision?.spec ? decision.id === receipt.specId && receipt.specRevision === 1 && same(parseMainSpec(decision.spec), receipt.spec) : null, "当前user决定及完整规范化规格须与运行批准相同，包括全部controls、FE、推断和数据步骤。") }
  catch { add("current_user_spec", false, "当前user规格无法规范化，不能复用旧运行批准。") }
  try {
    const binding = decision?.executionBinding, approved = binding && readManagedInputs(w, binding.preparedRunId)
    add("approval_binding", binding && approved ? same(binding, receipt.executionBinding) && same({ reads: approved.reads, inputs: approved.inputs }, { reads: receipt.prepared.reads, inputs: receipt.prepared.inputs }) : null, "当前binding须引用同一批准源与确认字节；这里只核private固定事实，不读取后来的live输入。")
  } catch { add("approval_binding", null, "当前批准的私有固定输入或binding不可核验。") }
  const observed = receipt.observations, fit = observed.fit, spec = receipt.spec, plan = spec.execution!
  if(arci) {
    const model=plan.model
    if(model.engine!=="killstata.ar_f@1"){add("result_roles",false,"私有主规格不是固定AR-F执行。");return evidence}
    const expectedRoles={dependent:spec.dependent,endogenous:spec.explanatory[0],instrument:model.instrument,control:spec.controls[0]}
    add("result_roles",same(fit.roles,expectedRoles),"AR-F四角色须逐项等于用户确认规格，不从说明文本猜工具或控制变量。")
    add("fixed_code_and_reads",observed.codeSHA256===receipt.code.digest && observed.reads.length===receipt.prepared.reads.length && observed.reads.every((item:any,i:number)=>item.name===receipt.prepared.reads[i]!.name && item.inputName===receipt.prepared.reads[i]!.inputName && receipt.prepared.inputs.some(input=>input.inputName===item.inputName&&input.sha256===item.receipt.sha256)),"完整原reads/源坐标与固定代码已由私有回执读回验证，不采信公开数值的自报身份。")
    add("effective_parameters",model.intercept===true&&model.alpha===.05&&model.missing==="error" && same(fit.parameters,{alpha:.05,intercept:true,homoskedastic:true,missing:"error"}) && same(observed.steps.map((step:any)=>step.parameters),plan.steps),"同方差AR-F、截距、alpha、缺失error与全部实际加工顺序一致。")
    const actual=fit.actual
    add("physical_lineage",same(fit.input,fit.expected)&&same(fit.expected,actual)&&same(fit.input_mapping,fit.used_mapping)&&actual.physical_count===fit.physical_count && same(fit.used_positions,Array.from({length:fit.physical_count},(_,i)=>i))&&same(fit.dropped_positions,[]),"完整全行映射已对原实际读取/预览重建，不能用同N或自报used_rows补来源。")
    add("statistical_nobs",r.nobs===fit.physical_count&&r.dfn===1&&r.dfd===r.nobs-3,"AR-F统计N与受信桥实测全行相同，F自由度精确匹配。")
    add("arci_numeric_result",same(r,fit.result)&&same(r,receipt.resultRecord),"完整置信集拓扑、端点、alpha与私有固定数值结果一致，不伪造点估计或SE。")
    add("observed_environment",object(observed.environment)&&same(Object.keys(observed.environment).sort(),["numpy","pandas","python","scipy"])&&Object.values(observed.environment).every(v=>typeof v==="string"&&!!v),"环境版本来自固定进程私有观测，不用后来的宿主配置补写。")
    add("frozen_result_bytes",main.sha256===receipt.result.sha256&&main.bytes===receipt.result.bytes,"交付AR-F原始字节SHA/bytes须等于完成时捕获的私有数值原件。")
    add("full_result_record",same(r,receipt.resultRecord),"整个数值记录须与私有原始blob相同；整体核验状态仍unverified。")
    return evidence
  }
  const model=plan.model
  if(model.engine==="killstata.ar_f@1"||!isSupportedFeolsEngine(model.engine)){add("result_kind",false,"私有运行不是已支持的Feols类型。");return evidence}
  const roles = { dependent: spec.dependent, explanatory: spec.explanatory, controls: spec.controls, fixedEffects: spec.fixedEffects, clusterBy: spec.clusterBy }
  try { add("result_roles", same(JSON.parse(r.spec), roles) && r.dependent === spec.dependent && same(r.fixed_effects, spec.fixedEffects) && same(r.clusters?.variables, spec.clusterBy), "完整角色、每个control、FE和具名cluster须与批准一致，不能只看前12项摘要。") }
  catch { add("result_roles", false, "主结果没有完整可解析的角色规格。") }
  const inputs = observed.reads.map((item: any) => ({ source_ref: item.name, content_sha256: item.receipt.sha256, read_sha256: item.receipt.rowIdentity.readSha256 }))
  add("fixed_code_and_reads", object(r.identity) ? same(r.identity, { run_id: runId, spec_id: receipt.specId, spec_revision: receipt.specRevision, inputs, code_sha256: receipt.code.digest }) : null, "代码与每张逻辑来源的actual read SHA须来自私有完成观测，不能用确认JSON SHA替代。")
  add("effective_parameters", same(fit.parameters, { ...roles, model: plan.model }) && same(observed.steps.map((step: any) => step.parameters), plan.steps)
    && r.vcov?.detail === model.vcov && same(r.inference?.library_config?.ssc, model.ssc), "完整模型、权重类型、协方差、SSC、截距与处理顺序使用已核实际观测，并匹配冻结结果。")
  const analysis = r.analysis_sample, actual = fit.actual
  add("physical_lineage", object(analysis) ? same(fit.expected, actual) && fit.used_mapping.length === fit.physical_count && actual.physical_count === fit.physical_count
    && analysis.ordered_hash === actual.ordered_hash && analysis.set_hash === actual.set_hash && same(analysis.identity_columns, actual.components.map((c: any) => c.column))
    && same(analysis.source_refs, [...new Set(actual.components.map((c: any) => c.source_ref))]) && analysis.count === (fit.physical_count === fit.statistical_nobs ? fit.physical_count : null)
    && r.sample?.used_rows === fit.physical_count && same(r.sample?.index, fit.used_positions) : null, "预期/实际完整来源及物理样本双hash必须相同；不能用同N或N<=flow补样本。")
  add("statistical_nobs", r.nobs === fit.statistical_nobs && r.sample?.nobs === fit.statistical_nobs, "统计N与私有拟合观测相同；fweights的物理行数独立核对。")
  add("coefficient_matrix", same(r.coefficients, receipt.resultRecord.coefficients) && same(r.vcov, receipt.resultRecord.vcov) && same(r.df, receipt.resultRecord.df) && same(r.inference, receipt.resultRecord.inference), "全部系数、协方差标签/维度、df和推断须逐项等于私有原始结果。")
  add("frozen_result_bytes", main.sha256 === receipt.result.sha256 && main.bytes === receipt.result.bytes, "交付的稳定实际字节SHA/bytes须等于完成时捕获的原始结果。")
  add("full_result_record", same(r, receipt.resultRecord), "整个结果记录须与私有原始blob一致，不从公开observed或模型自报字段补证。")
  return evidence
}
