// 固定repro执行的私有完成回执；不接模型入口或公开JSON认证请求。
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { isMinPackageVersion, isSupportedFeolsEngine, type ExecutionBinding, type MainSpec } from "../../../packages/contract/src"
import { parseArFResult, parseArFResultText } from "../../../packages/contract/src/arci"
import { paths } from "./config"
import { buildPythonSubprocessEnv, isSecureFileStat, SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"
import { parseMainSpec, readApprovedManagedSpec, readLedger } from "./ledger"
import { readThreadInstructions } from "./instruction-snapshots"
import { assertDataChangePreviewCurrent, evaluateDataQualityGate, readDataChangePreview, verifyCompositeKeyForRun } from "./data-changes"
import type { DataChangePreviewReceipt, DataQualityGateOptions } from "./data-changes"
import { assertManagedInputsCurrent, captureManagedInputs, readManagedInputs } from "./managed-inputs"
import type { ManagedInputsPrepared } from "./managed-inputs"
import { captureManagedCode, readManagedCode } from "./managed-code"
import type { ManagedCodePrepared } from "./managed-code"
import type { ExecResult } from "./repro"
import type { WorkspacePaths } from "./workspaces"
import { preparePrefixCache, PrefixCacheError } from "./prefix-cache"
import type { ManagedExecutionSource } from "./managed-source"

export type ManagedExec = (command: string[], cwd: string, env: Record<string, string>, timeoutMs: number) => Promise<ExecResult>
export type ManagedRunScope = { threadId: string; turnId: string; mode: "default" | "plan"; modeDeveloperInstructionsSHA256: string; isCurrent: () => boolean }
type Artifact = { path: string; sha256: string; bytes: number }
export type ManagedRunPreview = { preparedRunId: string; expected: { sha256: string; bytes: number }; observed: Artifact; previewDigest: string }
export type ManagedRunReceipt = {
  schema: "killstata_managed_run"; status: "completed"
  workspaceId: string; workspaceRoot: string; threadId: string; turnId: string; runId: string; specId: string; specRevision: 1
  spec: MainSpec; executionBinding: ExecutionBinding; mode: "default"; modeDeveloperInstructionsSHA256: string
  prepared: ManagedInputsPrepared; code: ManagedCodePrepared; executionSHA256: string
  observed: { sha256: string; bytes: number }; result: Artifact; artifacts: Artifact[]; observations: Record<string, any>; resultRecord: Record<string, any>
} & ({ version: 1; preview?: never } | { version: 2; preview: ManagedRunPreview } | { version: 3; resultKind: "arci"; preview: ManagedRunPreview })
export type ManagedFeolsCoefficientSummary = Readonly<{
  term: string
  estimate: number
  stdError: number
  t: number
  p: number
  ciLow: number
  ciHigh: number
}>
export type ManagedFeolsResultSummary = Readonly<{
  dependent: string
  nobs: number
  physicalCount: number
  r2: number | null
  r2Within: number | null
  vcov: string
  clusters: Readonly<{ variables: readonly string[]; counts: Readonly<Record<string, number>>; note: string | null }>
  coefficients: readonly ManagedFeolsCoefficientSummary[]
  droppedCollinear: readonly string[]
}>
export type ManagedArciResultSummary = Readonly<{
  dependent: string
  nobs: number
  alpha: number
  confidenceSet: Readonly<{ intervals: readonly Readonly<{ lower: number | null; upper: number | null; lowerClosed: boolean; upperClosed: boolean }>[] }>
}>
export type ManagedRunResultSummary = ManagedFeolsResultSummary | ManagedArciResultSummary
export class ManagedRunError extends Error { constructor(readonly code: "run_invalid" | "run_scope" | "run_changed" | "run_failed" | "run_io") { super({ run_invalid: "受管运行事实不完整或交叉核对不一致。", run_scope: "当前模式或回合作用域不允许执行。", run_changed: "批准、输入、代码或执行清单已变化。", run_failed: "固定执行未成功完成；过程保留，没有完成回执。", run_io: "受管运行记录无法稳定读写。" }[code]) } }
const MAX_BYTES = 64 * 1024 * 1024, TIMEOUT_MS = 600_000
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const object = (v: any): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
function need(ok: unknown, code: ManagedRunError["code"] = "run_invalid"): asserts ok { if (!ok) throw new ManagedRunError(code) }
const fields = (v: any, names: string) => { need(object(v) && same(Object.keys(v).sort(), names.split(" ").sort())); return v }
const HAS_SURROGATE = /[\ud800-\udfff]/
function sortKeysUtf8(keys: string[]): string[] {
  if (keys.length <= 1) return keys
  for (let i = 0; i < keys.length; i++) {
    if (HAS_SURROGATE.test(keys[i]!)) return keys.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  }
  return keys.sort()
}
function canonical(v: any): string {
  if (Array.isArray(v)) {
    const len = v.length
    if (len === 0) return "[]"
    const parts = new Array<string>(len)
    for (let i = 0; i < len; i++) parts[i] = v[i] === undefined ? "null" : canonical(v[i])
    return "[" + parts.join(",") + "]"
  }
  if (object(v)) {
    const keys = sortKeysUtf8(Object.keys(v))
    const len = keys.length
    if (len === 0) return "{}"
    const parts: string[] = []
    for (let i = 0; i < len; i++) {
      const k = keys[i]!, val = v[k]
      if (val !== undefined) parts.push(JSON.stringify(k) + ":" + canonical(val))
    }
    return "{" + parts.join(",") + "}"
  }
  return JSON.stringify(v)
}
const same = (a: any, b: any) => canonical(a) === canonical(b)
const sha = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
function deepFreeze<T>(value: T): Readonly<T> {
  if (value !== null && typeof value === "object") {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) deepFreeze(value[i])
    } else {
      for (const key in value) if (Object.hasOwn(value, key)) deepFreeze((value as Record<string, unknown>)[key])
    }
    Object.freeze(value)
  }
  return value
}
function stripQuotedTerm(name: string): string {
  if (name.startsWith('"') && name.endsWith('"')) {
    try { return JSON.parse(name) } catch { return name }
  }
  return name
}
function buildResultSummary(arci: boolean, record: Record<string, any>, fit: Record<string, any>, spec: MainSpec): ManagedRunResultSummary {
  if (arci) {
    return deepFreeze({
      dependent: (record.roles?.dependent ?? spec.dependent) as string,
      nobs: record.nobs as number,
      alpha: record.alpha as number,
      confidenceSet: structuredClone(record.confidenceSet),
    })
  }
  return deepFreeze({
    dependent: record.dependent as string,
    nobs: record.nobs as number,
    physicalCount: fit.physical_count as number,
    r2: record.r2 as number | null,
    r2Within: record.r2_within as number | null,
    vcov: record.vcov.detail as string,
    clusters: structuredClone(record.clusters),
    coefficients: (record.coefficients.names as string[]).map((n, i) => ({
      term: stripQuotedTerm(n),
      estimate: record.coefficients.estimate[i] as number,
      stdError: record.coefficients.std_error[i] as number,
      t: record.coefficients.t[i] as number,
      p: record.coefficients.p[i] as number,
      ciLow: record.coefficients.ci_low[i] as number,
      ciHigh: record.coefficients.ci_high[i] as number,
    })),
    droppedCollinear: (fit.dropped_terms as Array<{ term: string; column: string | null }>).map(pair => pair.column ?? pair.term),
  })
}
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
function directories(directory: string) {
  let current = path.parse(directory).root
  for (const part of directory.slice(current.length).split(path.sep).filter(Boolean)) { current = path.join(current, part); const st = lstatSync(current); need(st.isDirectory() && !st.isSymbolicLink()) }
}
function stable(file: string, mode?: number) {
  directories(path.dirname(file)); const before = lstatSync(file)
  need(isSecureFileStat(before, mode, { singleLink: false }) && count(before.size) && before.size <= MAX_BYTES)
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(before) === stamp(fstatSync(fd)), "run_changed")
    const buffer = Buffer.alloc(64 * 1024), chunks: Buffer[] = []; let bytes = 0, n
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) { bytes += n; need(bytes <= before.size, "run_changed"); chunks.push(Buffer.from(buffer.subarray(0, n))) }
    directories(path.dirname(file)); need(bytes === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)), "run_changed")
    const raw = Buffer.concat(chunks); return { raw, sha256: sha(raw), bytes }
  } finally { closeSync(fd) }
}
function finiteCheck(v: any): void {
  if (typeof v === "number") need(Number.isFinite(v))
  else if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) finiteCheck(v[i]) }
  else if (object(v)) { for (const k in v) if (Object.hasOwn(v, k)) finiteCheck(v[k]) }
}
function json(raw: Buffer): any {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw), stack: (Set<string> | null)[] = []
  const len = text.length
  // JSON.parse校语法；扫描仅补重复对象key拒绝，字符串中的括号不会入栈。
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i)
    if (c === 34) {
      const start = i
      let hasEscape = false
      for (i++; i < len; i++) {
        const ch = text.charCodeAt(i)
        if (ch === 34) break
        if (ch === 92) { hasEscape = true; i++ }
      }
      let next = i + 1
      while (next < len) {
        const w = text.charCodeAt(next)
        if (w !== 32 && w !== 9 && w !== 10 && w !== 13) break
        next++
      }
      if (next < len && text.charCodeAt(next) === 58) {
        const keys = stack.at(-1)
        const key = hasEscape ? JSON.parse(text.slice(start, i + 1)) : text.slice(start + 1, i)
        need(keys && !keys.has(key))
        keys.add(key)
      }
    } else if (c === 123 || c === 91) {
      stack.push(c === 123 ? new Set() : null)
      need(stack.length <= 100)
    } else if (c === 125 || c === 93) {
      stack.pop()
    }
  }
  const value = JSON.parse(text)
  finiteCheck(value); return value
}
function location(w: WorkspacePaths, runId: string) {
  need(uuid(runId) && uuid(path.basename(w.root)) && path.isAbsolute(w.root) && path.resolve(w.root) === w.root
    && w.repro === path.join(w.root, "repro") && w.inputs === path.join(w.root, "inputs") && w.outputs === path.join(w.root, "outputs") && w.codexHome === path.join(w.root, "codex-home"))
  directories(w.repro); directories(w.outputs); directories(w.codexHome)
  const snapshot = path.join(w.inputs, ".ks-managed", runId), output = path.join(w.repro, "managed-" + runId, "outputs")
  return { snapshot, output, execution: path.join(snapshot, "execution.json"), expected: path.join(snapshot, "expected-preview.json"), completed: path.join(w.codexHome, "harness-runs", runId, "completed.json") }
}
function framed(v: Buffer): Buffer { const size = Buffer.alloc(8); size.writeBigUInt64BE(BigInt(v.length)); return Buffer.concat([size, v]) }
const bytes = (v: any) => Buffer.from(canonical(v))
type Component = { column: string; source_ref: string; namespace: string }
function fingerprint(mapping: any, components: Component[]) {
  need(Array.isArray(mapping) && components.length > 0)
  const rows: Buffer[] = [], missing = components.map(() => 0)
  for (const row of mapping) {
    need(Array.isArray(row) && row.length === components.length && row.some(v => v !== null))
    rows.push(Buffer.concat(row.map((value, i) => {
      if (value === null) { missing[i]!++; return framed(Buffer.from("n")) }
      need(typeof value === "string")
      const match = /^row:v2:([a-f0-9]{64}):([1-9][0-9]{0,18})$/.exec(value)
      need(match && match[1] === components[i]!.namespace && BigInt(match[2]!) <= 9223372036854775807n)
      return framed(Buffer.concat([Buffer.from("s"), framed(Buffer.from(value))]))
    })))
  }
  need(new Set(rows.map(row => row.toString("hex"))).size === rows.length)
  const identity = { schema: "killstata_lineage_fingerprint", version: 1, components }, header = framed(bytes({ ...identity, physical_count: rows.length }))
  const hashRows = (domain: string, items: Buffer[]) => sha(Buffer.concat([Buffer.from(domain + "\0"), header, ...items.map(framed)]))
  return { ...identity, physical_count: rows.length, missing_counts: missing, ordered_hash: hashRows("KillStata.lineage.ordered.v1", rows),
    set_hash: hashRows("KillStata.lineage.set.v1", [...rows].sort(Buffer.compare)),
    row_ids: rows.map(row => "lineage:v1:" + sha(Buffer.concat([Buffer.from("KillStata.lineage.row.v1\0"), framed(bytes(identity)), framed(row)]))) }
}
function lineage(value: any, components: Component[]) {
  fields(value, "schema version components physical_count missing_counts ordered_hash set_hash row_ids")
  need(value.schema === "killstata_lineage_fingerprint" && value.version === 1 && same(value.components, components) && count(value.physical_count)
    && Array.isArray(value.missing_counts) && value.missing_counts.length === components.length && value.missing_counts.every((n: any) => count(n) && n <= value.physical_count)
    && digest(value.ordered_hash) && digest(value.set_hash) && Array.isArray(value.row_ids) && value.row_ids.length === value.physical_count
    && value.row_ids.every((v: any) => typeof v === "string" && /^lineage:v1:[a-f0-9]{64}$/.test(v)) && new Set(value.row_ids).size === value.row_ids.length)
  return value
}
const roles = (spec: MainSpec) => ({ dependent: spec.dependent, explanatory: spec.explanatory, controls: spec.controls, fixedEffects: spec.fixedEffects, clusterBy: spec.clusterBy })

function verifyPreparedData(observed:any,spec:MainSpec,prepared:ManagedInputsPrepared) {
  const plan = spec.execution!; need(Array.isArray(observed.reads) && observed.reads.length === plan.reads.length)
  const sources = new Map<string, { namespace: string; positions: Set<string> }>(), frames = new Map<string, any>()
  const components = new Map<string, Component[]>()
  for (const [i, read] of plan.reads.entries()) {
    const item = fields(observed.reads[i], "name inputName receipt"), receipt = item.receipt, input = prepared.inputs.find(v => v.inputName === read.inputName)!
    need(item.name === read.name && item.inputName === read.inputName && object(receipt) && receipt.source === read.inputName && receipt.sha256 === input.sha256
      && receipt.confirmedByUser === !!input.confirmation && receipt.fromCache === false && count(receipt.rows) && count(receipt.cols)
      && Array.isArray(receipt.sourcePositions) && receipt.sourcePositions.length === receipt.rows && receipt.sourcePositions.every((p: any) => count(p) && p > 0)
      && new Set(receipt.sourcePositions).size === receipt.rows)
    const effective = receipt.effectiveReadSpec, identity = fields(receipt.rowIdentity, "version column namespace readSha256 evidence")
    need(object(effective) && effective.schema === "killstata_effective_read_spec" && effective.version === 1 && effective.sourcePositionBase === 1
      && same(effective.versions, receipt.versions) && identity.version === 2 && identity.evidence === "declared" && identity.column === "__ks_managed_row_" + read.name)
    for (const key of ["format", "sheet", "headerRows", "nameRow", "namesMode", "footerRows"]) need(effective[key] === receipt[key])
    const readSHA = sha(Buffer.concat([Buffer.from("KillStata.read-spec.v1\0"), framed(bytes(effective))]))
    const namespace = sha(Buffer.concat([Buffer.from("KillStata.read-namespace.v1\0"), Buffer.from(input.sha256, "hex"), Buffer.from(readSHA, "hex")]))
    need(identity.readSha256 === readSHA && identity.namespace === namespace)
    sources.set(read.name, { namespace, positions: new Set(receipt.sourcePositions.map(String)) })
    const declared = [{ column: identity.column, source_ref: read.name, namespace }]
    components.set(read.name, declared)
    frames.set(read.name, { rows: receipt.rows, lineage: fingerprint(receipt.sourcePositions.map((p: number) => [`row:v2:${namespace}:${p}`]), declared) })
  }
  need(Array.isArray(observed.steps) && observed.steps.length === plan.steps.length)
  for (const [index, step] of plan.steps.entries()) {
    const fact = fields(observed.steps[index], "index parameters before after changed"), refs = step.kind === "merge" ? [step.left, step.right] : [step.input]
    need(fact.index === index && same(fact.parameters, step) && same(fact.before, Object.fromEntries(refs.map(ref => [ref, frames.get(ref)]))))
    const declared = step.kind === "merge" ? [step.left, step.right].flatMap((ref, side) => components.get(ref)!.map((c, i) => ({ ...c, column: `__ks_managed_row_${step.output}_${side ? "R" : "L"}_${i}` }))) : components.get(step.input)!
    fields(fact.after, "rows lineage"); lineage(fact.after.lineage, declared)
    need(fact.after.rows === fact.after.lineage.physical_count)
    fields(fact.changed, "rows cells columns"); need(count(fact.changed.rows) && count(fact.changed.cells) && object(fact.changed.columns)
      && fact.changed.rows <= fact.after.rows && Object.values(fact.changed.columns).every(n => count(n) && n <= fact.after.rows)
      && Object.values(fact.changed.columns).reduce((a: number, b: any) => a + b, 0) === fact.changed.cells)
    components.set(step.output, declared); frames.set(step.output, fact.after)
  }
  return {plan,sources,frames,components}
}

function verify(observed: any, record: any, run: { version: 1 | 2 | 3; resultKind?: "arci"; workspaceId: string; threadId: string; turnId: string; runId: string; specId: string; specRevision: 1; codeSHA256: string; spec: MainSpec }, prepared: ManagedInputsPrepared, artifact: Artifact) {
  const arci=run.version===3
  need(arci ? run.resultKind==="arci" && run.spec.execution?.model.engine==="killstata.ar_f@1" : (run.version===1||run.version===2) && isSupportedFeolsEngine(run.spec.execution?.model.engine))
  fields(observed, "schema version workspaceId threadId turnId runId specId specRevision codeSHA256 reads steps fit result" + (arci ? " resultKind preview environment" : run.version === 2 ? " preview" : ""))
  if(arci)need(observed.resultKind==="arci")
  need(observed.schema === "killstata_managed_execution_observations" && observed.version === run.version)
  for (const key of ["workspaceId", "threadId", "turnId", "runId", "specId", "specRevision", "codeSHA256"] as const) need(observed[key] === run[key])
  need(same(observed.result, { ...artifact, path: "model.result.json" }))
  const {plan,sources,frames,components}=verifyPreparedData(observed,run.spec,prepared)
  if(arci) {
    const model=plan.model; need(model.engine==="killstata.ar_f@1")
    fields(model,"engine intercept alpha instrument missing")
    need(model.intercept===true && model.alpha===.05 && model.missing==="error" && run.spec.explanatory.length===1 && run.spec.controls.length===1 && run.spec.fixedEffects.length===0 && run.spec.clusterBy.length===0)
    const expectedRoles={dependent:run.spec.dependent,endogenous:run.spec.explanatory[0],instrument:model.instrument,control:run.spec.controls[0]}
    need(Object.values(expectedRoles).every(v=>typeof v==="string"&&!!v) && new Set(Object.values(expectedRoles)).size===4)
    const fit=fields(observed.fit,"schema version entrypoint roles parameters input expected actual input_mapping used_mapping used_positions dropped_positions physical_count matrix_sha256 result"), declared=components.get(plan.data)
    need(declared && fit.schema==="killstata_managed_ar_f_observations" && fit.version===1 && fit.entrypoint==="fit_managed_ar_f" && same(fit.roles,expectedRoles) && !Object.values(expectedRoles).some(column=>declared.some(c=>c.column===column)))
    const input=fingerprint(fit.input_mapping,declared),actual=fingerprint(fit.used_mapping,declared),numeric=parseArFResult(record)
    need(same(fit.input,input) && same(input,frames.get(plan.data)?.lineage) && same(fit.expected,input) && same(fit.actual,actual) && same(actual,input)
      && same(fit.used_mapping,fit.input_mapping) && same(fit.used_positions,Array.from({length:input.physical_count},(_,i)=>i)) && same(fit.dropped_positions,[])
      && fit.physical_count===input.physical_count && fit.physical_count===numeric.nobs && numeric.dfn===1 && numeric.dfd===fit.physical_count-3)
    for(const row of fit.input_mapping) for(const [i,value] of row.entries()) if(value!==null){const c=declared[i]!,origin=sources.get(c.source_ref);need(origin&&origin.namespace===c.namespace&&origin.positions.has(value.slice(value.lastIndexOf(":")+1)))}
    need(same(fit.parameters,{alpha:.05,intercept:true,homoskedastic:true,missing:"error"}) && same(fit.result,numeric) && digest(fit.matrix_sha256))
    const environment=fields(observed.environment,"python numpy pandas scipy")
    need(Object.values(environment).every(v=>typeof v==="string"&&!!v.trim()&&Buffer.byteLength(v)<=4096&&!/[\x00-\x1f\x7f]/.test(v)&&Buffer.from(v).toString("utf8")===v))
    return fit
  }
  const model=plan.model; if(model.engine==="killstata.ar_f@1"||!isSupportedFeolsEngine(model.engine)) throw new ManagedRunError("run_invalid")
  fields(record, "schema_version library library_version model_class spec dependent label coefficients vcov nobs df fixed_effects clusters sample r2 r2_within environment identity analysis_sample inference evidence")
  const fit = fields(observed.fit, "schema version library library_version entrypoint input expected actual input_mapping used_mapping expected_positions used_positions dropped_positions physical_count statistical_nobs column_map term_map dropped_terms has_intercept parameters extracted inference")
  const declared = components.get(plan.data)!; need(declared && fit.schema === "killstata_managed_fit_observations" && fit.version === 1 && fit.library === "pyfixest" && isMinPackageVersion(fit.library_version, [0, 60, 0]) && fit.entrypoint === "fit_managed_feols")
  const input = fingerprint(fit.input_mapping, declared), actual = fingerprint(fit.used_mapping, declared)
  need(same(fit.input, input) && same(fit.input, frames.get(plan.data)?.lineage) && same(fit.actual, actual) && same(fit.expected, actual)
    && fit.physical_count === actual.physical_count && fit.physical_count > 0 && count(fit.statistical_nobs) && fit.statistical_nobs >= fit.physical_count)
  for (const row of fit.input_mapping) for (const [i, value] of row.entries()) if (value !== null) { const c = declared[i]!, source = sources.get(c.source_ref)!; need(source && source.namespace === c.namespace && source.positions.has(value.slice(value.lastIndexOf(":") + 1))) }
  need(Array.isArray(fit.used_positions) && fit.used_positions.every((p: any, i: number) => count(p) && p < input.physical_count && (!i || p > fit.used_positions[i - 1]))
    && same(fit.expected_positions, fit.used_positions) && same(fit.used_mapping, fit.used_positions.map((p: number) => fit.input_mapping[p]))
    && same(fit.dropped_positions, Array.from({ length: input.physical_count }, (_, i) => i).filter(i => !fit.used_positions.includes(i))))
  need(same(fit.parameters, { ...roles(run.spec), model: model }) && (model.weights?.type === "fweights" || fit.statistical_nobs === fit.physical_count))
  need(Array.isArray(fit.column_map) && Array.isArray(fit.term_map) && Array.isArray(fit.dropped_terms))
  const columns = new Map<string, string>(), originals = new Set<string>()
  for (const pair of fit.column_map) { fields(pair, "original internal"); need(typeof pair.original === "string" && /^ksv[0-9]+$/.test(pair.internal) && !columns.has(pair.internal) && !originals.has(pair.original)); columns.set(pair.internal, pair.original); originals.add(pair.original) }
  const expectedColumns = [...new Set([run.spec.dependent, ...run.spec.explanatory, ...run.spec.controls, ...run.spec.fixedEffects, ...run.spec.clusterBy, ...(model.weights ? [model.weights.column] : []), ...declared.map(c => c.column)])]
  need(same(fit.column_map, expectedColumns.map((original, i) => ({ original, internal: `ksv${i}` }))))
  const terms = new Map<string, string>()
  for (const pair of [...fit.term_map, ...fit.dropped_terms]) { fields(pair, "term column"); need(typeof pair.term === "string" && !terms.has(pair.term) && (pair.term === "Intercept" ? pair.column === null : columns.get(pair.term) === pair.column)); terms.set(pair.term, pair.column === null ? "Intercept" : JSON.stringify(pair.column)) }
  const extracted = fields(fit.extracted, "library library_version model_class spec dependent coefficients vcov nobs df fixed_effects r2 r2_within clusters")
  const alias = (original: string) => fit.column_map.find((pair: any) => pair.original === original)!.internal as string
  const requestedTerms = [...(model.intercept && !run.spec.fixedEffects.length ? ["Intercept"] : []), ...run.spec.explanatory.map(alias), ...run.spec.controls.map(alias)]
  const rhsTerms = [...run.spec.explanatory, ...run.spec.controls].map(alias).join(" + ")
  const formula = alias(run.spec.dependent) + " ~ " + rhsTerms
    + (run.spec.fixedEffects.length ? " | " + run.spec.fixedEffects.map(alias).join(" + ") : "")
  const formulaNormalized = run.spec.fixedEffects.length
    ? formula
    : alias(run.spec.dependent) + " ~ 1 + " + rhsTerms
  need(extracted.library === "pyfixest" && isMinPackageVersion(extracted.library_version, [0, 60, 0]) && extracted.library_version === fit.library_version && extracted.model_class === "Feols" && extracted.nobs === fit.statistical_nobs
    && (extracted.spec === formula || extracted.spec === formulaNormalized) && same([...terms.keys()].sort(), requestedTerms.sort())
    && same(extracted.coefficients.names, fit.term_map.map((pair: any) => pair.term)) && fit.has_intercept === fit.term_map.some((pair: any) => pair.term === "Intercept"))
  const expected = structuredClone(extracted)
  expected.dependent = columns.get(expected.dependent)
  for (const key of ["coefficients", "vcov"]) expected[key].names = expected[key].names.map((term: string) => terms.get(term))
  expected.fixed_effects = expected.fixed_effects.map((name: string) => columns.get(name))
  expected.clusters.variables = expected.clusters.variables.map((name: string) => columns.get(name))
  expected.clusters.counts = Object.fromEntries(Object.entries(expected.clusters.counts).map(([name, n]) => [columns.get(name)!, n]))
  need(same(JSON.parse(record.spec), roles(run.spec)))
  for (const [key, value] of Object.entries(expected)) if (key !== "spec") need(same(record[key], value))
  need(same(record.fixed_effects, run.spec.fixedEffects) && same(record.clusters.variables, run.spec.clusterBy) && record.dependent === run.spec.dependent)
  const names = record.coefficients.names, vectors = "estimate std_error t p ci_low ci_high".split(" ")
  fields(record.coefficients, "names estimate std_error t p ci_low ci_high"); fields(record.vcov, "names matrix type detail")
  fields(record.clusters, "variables counts note"); fields(record.sample, "nobs used_rows mask mask_note index")
  fields(record.inference, "distribution df ci_level small_sample library_config")
  need(Array.isArray(names) && names.length > 0 && new Set(names).size === names.length && same(names, record.vcov.names))
  for (const key of vectors) need(Array.isArray(record.coefficients[key]) && record.coefficients[key].length === names.length && record.coefficients[key].every((n: any) => typeof n === "number" && Number.isFinite(n)))
  need(Array.isArray(record.vcov.matrix) && record.vcov.matrix.length === names.length && record.vcov.matrix.every((row: any) => Array.isArray(row) && row.length === names.length && row.every((n: any) => typeof n === "number" && Number.isFinite(n)))
    && record.df.k === names.length && record.df.t_dist === fit.inference.df)
  fields(record.df, "t_dist k")
  need(record.vcov.detail === model.vcov && record.vcov.type === (model.vcov.startsWith("CRV") ? "CRV" : model.vcov === "iid" ? "iid" : "hetero")
    && [record.r2, record.r2_within].every(n => n === null || typeof n === "number" && Number.isFinite(n))
    && same(Object.keys(record.clusters.counts).sort(), [...run.spec.clusterBy].sort())
    && Object.values(record.clusters.counts).every(n => count(n) && n > 0 && n <= fit.physical_count)
    && (record.clusters.note === null || typeof record.clusters.note === "string") && typeof record.sample.mask_note === "string" && record.sample.mask_note.trim())
  const inputs = observed.reads.map((r: any) => ({ source_ref: r.name, content_sha256: r.receipt.sha256, read_sha256: r.receipt.rowIdentity.readSha256 }))
  need(same(record.identity, { run_id: run.runId, spec_id: run.specId, spec_revision: 1, inputs, code_sha256: run.codeSHA256 }))
  const analysis = fields(record.analysis_sample, "count identity_columns ordered_hash set_hash source_refs derivation_refs alignment reason")
  need(analysis.count === (fit.physical_count === fit.statistical_nobs ? fit.physical_count : null) && same(analysis.identity_columns, declared.map(c => c.column))
    && same(analysis.source_refs, [...new Set(declared.map(c => c.source_ref))]) && analysis.ordered_hash === actual.ordered_hash && analysis.set_hash === actual.set_hash
    && same(analysis.derivation_refs, ["run.observed.json"]) && analysis.alignment === "unknown" && typeof analysis.reason === "string" && analysis.reason.trim())
  need(record.schema_version === 2 && record.label === null && record.sample.nobs === fit.statistical_nobs && record.sample.used_rows === fit.physical_count && record.sample.mask === null
    && same(record.sample.index, fit.used_positions) && object(record.environment) && ["python", "numpy", "pandas", "scipy"].every(key => typeof record.environment[key] === "string" && record.environment[key]))
  need(same(record.inference, fit.inference) && fit.inference.distribution === "t" && typeof fit.inference.df === "number" && fit.inference.df > 0 && fit.inference.ci_level === .95
    && fit.inference.library_config.method === "feols" && fit.inference.library_config.is_iv === false && fit.inference.library_config.vcov_detail === model.vcov && same(fit.inference.library_config.ssc, model.ssc))
  need(object(record.evidence))
  for (const [pointer, entry] of Object.entries(record.evidence) as [string, any][]) {
    fields(entry, "source reason"); need(["library_extracted", "managed_execution", "caller_declared", "unknown"].includes(entry.source) && (entry.reason === null || typeof entry.reason === "string") && (entry.source !== "unknown" || entry.reason?.trim()))
    need(pointer === "" || pointer.startsWith("/")); let value = record
    for (const part of pointer === "" ? [] : pointer.slice(1).split("/")) { need(!/~(?![01])/.test(part)); const key = part.replaceAll("~1", "/").replaceAll("~0", "~"); need((object(value) || Array.isArray(value)) && Object.hasOwn(value, key)); value = (value as Record<string, any>)[key] }
  }
  return fit
}

function resultDocument(raw:Buffer,arci:boolean):Record<string,any> {
  return arci ? parseArFResultText(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(raw)) : json(raw)
}

function previewAnchor(w: WorkspacePaths, threadId: string, spec: MainSpec, binding: ExecutionBinding, prepared: ManagedInputsPrepared, code: ManagedCodePrepared) {
  const receipt = readDataChangePreview(w, binding.preparedRunId)
  need(receipt && receipt.threadId === threadId && same(receipt.spec, spec) && same(receipt.binding, binding)
    && same({ reads: receipt.prepared.reads, inputs: receipt.prepared.inputs }, { reads: prepared.reads, inputs: prepared.inputs })
    && receipt.code.digest === code.digest && same(receipt.code.files, code.files), "run_changed")
  const original = stable(path.join(w.codexHome, "harness-runs", binding.preparedRunId, "preview.observed.json"), 0o600)
  need(original.sha256 === receipt.observed.sha256 && original.bytes === receipt.observed.bytes, "run_changed")
  return { receipt, original }
}
function verifyPreview(actual: ReturnType<typeof stable>, observed: any, anchor: DataChangePreviewReceipt) {
  // 完整validator已由私有原blob读回执行；实际preview须逐字段等于该ready事实，不能只信自报hash。
  const preview = json(actual.raw)
  need(same(preview, anchor.preview))
  const locator = fields(observed.preview, "path sha256 bytes")
  need(same(locator, { path: "data.preview.observed.json", sha256: actual.sha256, bytes: actual.bytes }))
  need(same(observed.reads, preview.reads.map(({ state, ...read }: any) => read)))
  const frame = (state: any) => ({ rows: state.proof.rows, lineage: state.proof.lineage })
  need(same(observed.steps, preview.steps.map((step: any) => ({ index: step.index, parameters: step.parameters,
    before: Object.fromEntries(Object.entries(step.before).map(([name, state]) => [name, frame(state)])), after: frame(step.after), changed: step.changed }))))
  need(same(observed.fit.input, preview.final.proof.lineage) && same(observed.fit.input_mapping, preview.final.mapping))
  return preview
}

export async function runManagedExecution(w: WorkspacePaths, scope: ManagedRunScope, specId: string, exec: ManagedExec, source?: ManagedExecutionSource, options?: DataQualityGateOptions) {
  try {
    const context = { threadId: scope.threadId, turnId: scope.turnId, mode: scope.mode, modeDeveloperInstructionsSHA256: scope.modeDeveloperInstructionsSHA256 }
    const checkScope = () => need(context.mode === "default" && uuid(context.threadId) && typeof context.turnId === "string" && !!context.turnId && Buffer.byteLength(context.turnId) <= 128 && !/[\x00-\x1f\x7f]/.test(context.turnId)
      && digest(context.modeDeveloperInstructionsSHA256) && same(context, { threadId: scope.threadId, turnId: scope.turnId, mode: scope.mode, modeDeveloperInstructionsSHA256: scope.modeDeveloperInstructionsSHA256 }) && scope.isCurrent() === true, "run_scope")
    checkScope(); need(typeof specId === "string" && /^[a-f0-9]{16}$/.test(specId))
    source?.assertCurrent(); const engineRoot = source?.engineRoot ?? paths.engine
    const approved = readApprovedManagedSpec(w, context.threadId, specId), spec = parseMainSpec(approved.decision.spec)
    need(!spec.execution?.codeRef)
    const preview = assertDataChangePreviewCurrent(w, spec, scope, approved.decision.executionBinding!.preparedRunId, source)
    need(same(preview.binding, approved.decision.executionBinding), "run_changed")
    const compositeKeyCheck = verifyCompositeKeyForRun(w, preview.preview, preview.preparedRunId, engineRoot)
    const preGate = evaluateDataQualityGate({ w, spec, preview: preview.preview, preparedRunId: preview.preparedRunId, compositeKeyCheck, options })
    if (preGate.blocked) throw Object.assign(new ManagedRunError("run_invalid"), { qualityGate: preGate })
    const runId = randomUUID(), loc = location(w, runId)
    const prepared = captureManagedInputs(w, runId, spec.execution!.reads)
    need(same({ reads: prepared.reads, inputs: prepared.inputs }, { reads: approved.prepared.reads, inputs: approved.prepared.inputs }), "run_changed")
    const code = captureManagedCode(w, runId, engineRoot)
    const anchor = previewAnchor(w, context.threadId, spec, approved.decision.executionBinding!, prepared, code)
    need(same(anchor.receipt, preview), "run_changed")
    const expected = { preparedRunId: preview.preparedRunId, sha256: anchor.original.sha256, bytes: anchor.original.bytes }
    const arci=spec.execution!.model.engine==="killstata.ar_f@1"
    const kind=arci ? {version:3 as const,resultKind:"arci" as const} : {version:2 as const}
    const execution = { schema: "killstata_managed_execution", ...kind, workspaceId: prepared.workspaceId, threadId: context.threadId, turnId: context.turnId, runId, specId, specRevision: 1 as const, codeSHA256: code.digest, spec, preview: expected }
    const raw = Buffer.from(JSON.stringify(execution) + "\n"); need(raw.length <= 2 * 1024 * 1024); directories(loc.snapshot)
    writeFileSync(loc.execution, raw, { flag: "wx", mode: 0o444 }); chmodSync(loc.execution, 0o444); const executionSHA256 = sha(raw)
    writeFileSync(loc.expected, anchor.original.raw, { flag: "wx", mode: 0o444 }); chmodSync(loc.expected, 0o444)
    const cache = preparePrefixCache(w, { threadId: context.threadId, runId, codeSHA256: code.digest, pythonSHA256: preview.python.sha256, prepared, plan: spec.execution!,
      readPreview: previous => readDataChangePreview(w, previous), isCurrent: () => { checkScope(); return true }, ...(source?.inheritedCache ? { inherited: source.inheritedCache } : {}) })
    const check = () => {
      checkScope(); const current = readApprovedManagedSpec(w, context.threadId, specId)
      source?.assertCurrent(); need(!source || source.engineRoot === engineRoot, "run_changed")
      cache.assertCurrent()
      need(same(current.decision, approved.decision) && same(assertManagedInputsCurrent(w, runId), prepared) && same(readManagedCode(w, runId), code)
        && stable(loc.execution, 0o444).sha256 === executionSHA256 && stable(loc.expected, 0o444).raw.equals(anchor.original.raw)
        && same(assertDataChangePreviewCurrent(w, spec, scope, preview.preparedRunId, source), preview), "run_changed")
    }
    check()
    const env = buildPythonSubprocessEnv(paths.python, {
      PYTHONPATH: path.join(loc.snapshot, "code", "src"),
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONHASHSEED: "0",
      MPLBACKEND: "Agg",
    })
    const outcome = await exec([paths.python, "-P", "-m", "killstata_econometrics_engine.managed_execution", "--manifest", loc.execution, "--output", loc.output], w.repro, env, TIMEOUT_MS)
    check(); need(outcome.exitCode === 0 && outcome.timedOut === false, "run_failed")
    const observed = stable(path.join(loc.output, "run.observed.json")), result = stable(path.join(loc.output, "model.result.json"))
    const observations = json(observed.raw), record = resultDocument(result.raw,arci), resultArtifact = { path: `managed/${runId}/model.result.json`, sha256: result.sha256, bytes: result.bytes }
    const fit = verify(observations, record, execution, prepared, { ...resultArtifact, path: "model.result.json" })
    const actualPreview = stable(path.join(loc.output, "data.preview.observed.json"))
    const parsedActualPreview = verifyPreview(actualPreview, observations, preview)
    const cacheEvidence = cache.finish(parsedActualPreview, outcome.stdout, loc.output, false)
    const effectiveRows = arci ? record.nobs : fit.physical_count
    const qualityGate = evaluateDataQualityGate({ w, spec, preview: preview.preview, effectiveRows, runId, preparedRunId: preview.preparedRunId, compositeKeyCheck, options })
    if (qualityGate.blocked) throw Object.assign(new ManagedRunError("run_invalid"), { qualityGate })
    check(); need(stable(path.join(loc.output, "run.observed.json")).sha256 === observed.sha256 && stable(path.join(loc.output, "model.result.json")).sha256 === result.sha256, "run_changed")
    const copies = new Map([["model.result.json", result], ["model.result.csv", stable(path.join(loc.output, "model.result.csv"))], ["run.observed.json", observed], ["data.preview.observed.json", actualPreview]])
    const parent = path.join(w.outputs, "managed"), publication = path.join(parent, runId)
    directories(w.outputs)
    try { mkdirSync(parent, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
    directories(parent); mkdirSync(publication, { mode: 0o700 })
    const artifacts: Artifact[] = []
    for (const [name, value] of copies) {
      directories(publication); writeFileSync(path.join(publication, name), value.raw, { flag: "wx", mode: 0o444 }); chmodSync(path.join(publication, name), 0o444)
      need(stable(path.join(publication, name)).sha256 === value.sha256 && stable(path.join(loc.output, name)).sha256 === value.sha256, "run_changed")
      artifacts.push({ path: `managed/${runId}/${name}`, sha256: value.sha256, bytes: value.bytes })
    }
    let panelCsvPath: string | undefined
    const panelSource = path.join(loc.output, "prepared_panel.csv")
    if ((spec.execution?.steps?.length ?? 0) > 0 && existsSync(panelSource)) {
      const panelCsv = stable(panelSource)
      directories(publication)
      const panelTarget = path.join(publication, "prepared_panel.csv")
      writeFileSync(panelTarget, panelCsv.raw, { flag: "wx", mode: 0o444 }); chmodSync(panelTarget, 0o444)
      need(stable(panelTarget).sha256 === panelCsv.sha256 && stable(panelSource).sha256 === panelCsv.sha256, "run_changed")
      panelCsvPath = `managed/${runId}/prepared_panel.csv`
    }
    check()
    const receipt: ManagedRunReceipt = { schema: "killstata_managed_run", ...kind, status: "completed", workspaceId: prepared.workspaceId, workspaceRoot: w.root, ...context, mode: "default", runId, specId, specRevision: 1,
      spec, executionBinding: approved.decision.executionBinding!, prepared, code, executionSHA256, observed: { sha256: observed.sha256, bytes: observed.bytes }, result: resultArtifact, artifacts, observations, resultRecord: record,
      preview: { preparedRunId: preview.preparedRunId, expected: { sha256: anchor.original.sha256, bytes: anchor.original.bytes }, observed: artifacts[3]!, previewDigest: preview.previewDigest } }
    const completed = Buffer.from(JSON.stringify(receipt) + "\n"); need(completed.length <= MAX_BYTES); directories(path.dirname(loc.completed)); checkScope()
    for (const [name, value] of [["observed.json", observed], ["result.json", result], ["data.preview.observed.json", actualPreview]] as const) {
      directories(path.dirname(loc.completed)); writeFileSync(path.join(path.dirname(loc.completed), name), value.raw, { flag: "wx", mode: 0o600 })
      const saved = stable(path.join(path.dirname(loc.completed), name)); need(saved.sha256 === value.sha256 && saved.bytes === value.bytes, "run_changed")
    }
    check()
    if (compositeKeyCheck?.verified) {
      const sidecar = Buffer.from(JSON.stringify({
        schema: "killstata_composite_key_check",
        version: 1,
        preparedRunId: preview.preparedRunId,
        previewDigest: preview.previewDigest,
        columns: compositeKeyCheck.columns,
        rows: count(preview.preview.final?.proof?.rows) ? preview.preview.final.proof.rows : 0,
        nullKeyRows: compositeKeyCheck.nullKeyRows,
        duplicateRows: compositeKeyCheck.duplicateRows,
        unique: compositeKeyCheck.unique,
      }) + "\n")
      writeFileSync(path.join(path.dirname(loc.completed), "composite-key-check.json"), sidecar, { flag: "wx", mode: 0o600 })
    }
    writeFileSync(loc.completed, completed, { flag: "wx", mode: 0o600 })
    const resultSummary = buildResultSummary(arci, record, fit, spec)
    return { runId, specId, status: "completed" as const, result: resultArtifact, resultSummary, artifacts: receipt.artifacts, ...(panelCsvPath ? { panelCsvPath } : {}), physicalCount: fit.physical_count as number, statisticalNobs: (arci ? record.nobs : fit.statistical_nobs) as number, cache: cacheEvidence, qualityGate }
  } catch (error) { if (error instanceof ManagedRunError) throw error; if (error instanceof PrefixCacheError) throw new ManagedRunError(error.code === "prefix_changed" ? "run_changed" : "run_invalid"); throw new ManagedRunError("run_invalid") }
}

type CachedCompletedRunEntry = {
  v2: boolean
  executionSHA256: string
  observedSHA256: string
  observedBytes: number
  resultSHA256: string
  resultBytes: number
  expectedPreviewSHA256?: string
  actualPreviewSHA256?: string
  actualPreviewBytes?: number
  previewDigest?: string
  receipt: ManagedRunReceipt
}
const COMPLETED_CACHE_MAX = 16
const completedRunCache = new Map<string, CachedCompletedRunEntry>()
function completedCacheGet(key: string): CachedCompletedRunEntry | undefined {
  const hit = completedRunCache.get(key)
  if (!hit) return undefined
  completedRunCache.delete(key)
  completedRunCache.set(key, hit)
  return hit
}
function completedCacheSet(key: string, entry: CachedCompletedRunEntry) {
  if (completedRunCache.has(key)) completedRunCache.delete(key)
  else if (completedRunCache.size >= COMPLETED_CACHE_MAX) {
    const oldest = completedRunCache.keys().next().value
    if (oldest !== undefined) completedRunCache.delete(oldest)
  }
  completedRunCache.set(key, entry)
}

export function readCompletedManagedRun(w: WorkspacePaths, runId: string): ManagedRunReceipt | null {
  try {
    const loc = location(w, runId)
    try { lstatSync(loc.completed) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error }
    const completedFile = stable(loc.completed, 0o600)
    const cacheKey = `${w.root}\0${runId}\0${completedFile.sha256}`
    const cached = completedCacheGet(cacheKey)
    if (cached) {
      const receipt = cached.receipt
      const execFile = stable(loc.execution, cached.v2 ? 0o444 : undefined)
      const privateDir = path.dirname(loc.completed)
      const observedFilePath = path.join(privateDir, "observed.json")
      const resultFilePath = path.join(privateDir, "result.json")
      const observedBlob = stable(observedFilePath, 0o600), resultBlob = stable(resultFilePath, 0o600)
      let previewMatch = true
      if (cached.v2) {
        const expectedFile = stable(loc.expected, 0o444)
        const actualPreviewPath = path.join(privateDir, "data.preview.observed.json")
        const actualPreviewBlob = stable(actualPreviewPath, 0o600)
        previewMatch = expectedFile.sha256 === cached.expectedPreviewSHA256
          && actualPreviewBlob.sha256 === cached.actualPreviewSHA256
          && actualPreviewBlob.bytes === cached.actualPreviewBytes
      }
      if (previewMatch
        && execFile.sha256 === cached.executionSHA256
        && observedBlob.sha256 === cached.observedSHA256 && observedBlob.bytes === cached.observedBytes
        && resultBlob.sha256 === cached.resultSHA256 && resultBlob.bytes === cached.resultBytes) {
        need(same(readManagedInputs(w, runId), receipt.prepared) && same(readManagedCode(w, runId), receipt.code))
        const binding = receipt.executionBinding
        const decisions = readLedger(w, receipt.threadId).filter(d => d.id === receipt.specId), decision = decisions[0]
        need(decisions.length === 1 && decision?.threadId === receipt.threadId && decision.kind === "main_spec" && decision.decidedBy === "user"
          && same(parseMainSpec(decision.spec), receipt.spec) && same(decision.executionBinding, binding))
        const instructions = readThreadInstructions(w, receipt.threadId)
        need(instructions && ["productDigest", "contextDigest", "baseInstructionsSHA256", "developerInstructionsSHA256", "conventionsSHA256"].every(key => instructions[key as keyof typeof instructions] === binding[key as keyof ExecutionBinding]))
        const approved = readManagedInputs(w, binding.preparedRunId)
        need(approved && same({ reads: approved.reads, inputs: approved.inputs }, { reads: receipt.prepared.reads, inputs: receipt.prepared.inputs }))
        if (cached.v2) {
          const anchor = previewAnchor(w, receipt.threadId, receipt.spec, binding, receipt.prepared, receipt.code)
          need(anchor.receipt.previewDigest === cached.previewDigest && anchor.original.sha256 === cached.expectedPreviewSHA256)
        }
        return structuredClone(receipt)
      }
      completedRunCache.delete(cacheKey)
    }
    const receipt = json(completedFile.raw)
    const arci=receipt.version===3, v2=receipt.version===2 || arci
    fields(receipt, "schema version status workspaceId workspaceRoot threadId turnId mode modeDeveloperInstructionsSHA256 runId specId specRevision spec executionBinding prepared code executionSHA256 observed result artifacts observations resultRecord" + (v2 ? " preview" : "") + (arci ? " resultKind" : ""))
    need(!arci || receipt.resultKind==="arci")
    need(receipt.schema === "killstata_managed_run" && (receipt.version === 1 || receipt.version===2 || arci) && receipt.status === "completed" && receipt.workspaceId === path.basename(w.root) && receipt.workspaceRoot === w.root && receipt.runId === runId && receipt.specRevision === 1
      && receipt.mode === "default" && digest(receipt.modeDeveloperInstructionsSHA256) && uuid(receipt.threadId) && digest(receipt.executionSHA256)
      && same(readManagedInputs(w, runId), receipt.prepared) && same(readManagedCode(w, runId), receipt.code) && same(parseMainSpec(receipt.spec), receipt.spec))
    const executionFile = stable(loc.execution, v2 ? 0o444 : undefined)
    const execution = json(executionFile.raw)
    fields(execution, "schema version workspaceId threadId turnId runId specId specRevision codeSHA256 spec" + (v2 ? " preview" : "") + (arci ? " resultKind" : ""))
    need(!arci || execution.resultKind==="arci")
    need(execution.schema === "killstata_managed_execution" && execution.version === receipt.version && execution.specRevision === 1)
    need(executionFile.sha256 === receipt.executionSHA256 && execution.threadId === receipt.threadId && execution.turnId === receipt.turnId && execution.specId === receipt.specId && execution.runId === runId
      && execution.workspaceId === receipt.workspaceId && execution.codeSHA256 === receipt.code.digest && same(execution.spec, receipt.spec))
    const binding = fields(receipt.executionBinding, "preparedRunId productDigest contextDigest baseInstructionsSHA256 developerInstructionsSHA256 conventionsSHA256")
    need(uuid(binding.preparedRunId) && ["productDigest", "contextDigest", "baseInstructionsSHA256", "developerInstructionsSHA256", "conventionsSHA256"].every(key => digest(binding[key])))
    const decisions = readLedger(w, receipt.threadId).filter(d => d.id === receipt.specId), decision = decisions[0]
    need(decisions.length === 1 && decision?.threadId === receipt.threadId && decision.kind === "main_spec" && decision.decidedBy === "user"
      && same(parseMainSpec(decision.spec), receipt.spec) && same(decision.executionBinding, binding))
    const instructions = readThreadInstructions(w, receipt.threadId)
    need(instructions && ["productDigest", "contextDigest", "baseInstructionsSHA256", "developerInstructionsSHA256", "conventionsSHA256"].every(key => instructions[key as keyof typeof instructions] === binding[key]))
    const approved = readManagedInputs(w, binding.preparedRunId)
    need(approved && same({ reads: approved.reads, inputs: approved.inputs }, { reads: receipt.prepared.reads, inputs: receipt.prepared.inputs }))
    // 私有回执自含本次完整观测；不从可写public observed/result补任何缺字段。
    const stored = receipt.observations
    need(stored.schema === "killstata_managed_execution_observations" && stored.runId === runId && stored.threadId === receipt.threadId && stored.turnId === receipt.turnId && stored.specId === receipt.specId && stored.codeSHA256 === receipt.code.digest
      && stored.fit.physical_count === stored.fit.actual.physical_count && same(stored.fit.actual, stored.fit.expected) && same(stored.result, { ...receipt.result, path: "model.result.json" })
      && receipt.result.path === `managed/${runId}/model.result.json` && digest(receipt.result.sha256) && count(receipt.result.bytes) && digest(receipt.observed.sha256) && count(receipt.observed.bytes))
    const names = ["model.result.json", "model.result.csv", "run.observed.json", ...(v2 ? ["data.preview.observed.json"] : [])]
    need(Array.isArray(receipt.artifacts) && receipt.artifacts.length === names.length)
    for (const [i, name] of names.entries()) { const artifact = fields(receipt.artifacts[i], "path sha256 bytes"); need(artifact.path === `managed/${runId}/${name}` && digest(artifact.sha256) && count(artifact.bytes)) }
    need(same(receipt.artifacts[0], receipt.result) && receipt.artifacts[2].sha256 === receipt.observed.sha256 && receipt.artifacts[2].bytes === receipt.observed.bytes)
    for (const [name, expected, value] of [["observed.json", receipt.observed, receipt.observations], ["result.json", receipt.result, receipt.resultRecord]] as const) {
      const file = path.join(path.dirname(loc.completed), name)
      const saved = stable(file, 0o600); need(saved.sha256 === expected.sha256 && saved.bytes === expected.bytes && same(name==="result.json" ? resultDocument(saved.raw,arci) : json(saved.raw), value))
    }
    verify(receipt.observations, receipt.resultRecord, execution, receipt.prepared, { ...receipt.result, path: "model.result.json" })
    let expectedPreviewSHA256: string | undefined, actualPreviewSHA256: string | undefined, actualPreviewBytes: number | undefined, previewDigest: string | undefined
    if (v2) {
      const p = fields(receipt.preview, "preparedRunId expected observed previewDigest"), expected = fields(p.expected, "sha256 bytes")
      fields(p.observed, "path sha256 bytes"); fields(execution.preview, "preparedRunId sha256 bytes")
      const anchor = previewAnchor(w, receipt.threadId, receipt.spec, binding as ExecutionBinding, receipt.prepared, receipt.code)
      const expectedFile = stable(loc.expected, 0o444)
      need(p.preparedRunId === binding.preparedRunId && p.previewDigest === anchor.receipt.previewDigest && same(expected, anchor.receipt.observed)
        && same(execution.preview, { preparedRunId: p.preparedRunId, ...expected }) && same(p.observed, receipt.artifacts[3])
        && expectedFile.raw.equals(anchor.original.raw))
      const actual = stable(path.join(path.dirname(loc.completed), "data.preview.observed.json"), 0o600)
      need(actual.sha256 === p.observed.sha256 && actual.bytes === p.observed.bytes)
      verifyPreview(actual, receipt.observations, anchor.receipt)
      expectedPreviewSHA256 = expectedFile.sha256
      actualPreviewSHA256 = actual.sha256
      actualPreviewBytes = actual.bytes
      previewDigest = anchor.receipt.previewDigest
    }
    const verified = receipt as ManagedRunReceipt
    completedCacheSet(cacheKey, {
      v2,
      executionSHA256: executionFile.sha256,
      observedSHA256: verified.observed.sha256,
      observedBytes: verified.observed.bytes,
      resultSHA256: verified.result.sha256,
      resultBytes: verified.result.bytes,
      ...(v2 ? { expectedPreviewSHA256, actualPreviewSHA256, actualPreviewBytes, previewDigest } : {}),
      receipt: structuredClone(verified),
    })
    return verified
  } catch (error) { if (error instanceof ManagedRunError) throw error; throw new ManagedRunError("run_io") }
}
