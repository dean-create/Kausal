// 固定预览的私有事实；ready只表示预演完成，不代表用户批准或研究完成。
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildPythonSubprocessEnv, isSecureFileStat, SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"
import type { ExecutionBinding, MainSpec } from "../../../packages/contract/src"
import type { DataDictionaryBinding } from "../../../packages/contract/src/data-dictionary"
import type { DataQualityGateCheck, DataQualityGateStatus, DataQualityGateSummary } from "../../../packages/contract/src/research-state"
import { isDataProfileObservedNumber, isDataProfileValue, isSupportedFeolsEngine } from "../../../packages/contract/src"
import { paths } from "./config"
import { DataDictionaryError, readDictionary } from "./data-dictionary"
import { InstructionSnapshotError, readThreadInstructions } from "./instruction-snapshots"
import { parseMainSpec } from "./ledger"
import { assertManagedApprovalCurrent, captureManagedApproval, ManagedApprovalError } from "./managed-approval"
import { captureManagedCode, fingerprintManagedCode, readManagedCode } from "./managed-code"
import type { ManagedCodePrepared } from "./managed-code"
import { ManagedInputsError, readManagedInputs } from "./managed-inputs"
import type { ManagedInputsPrepared } from "./managed-inputs"
import type { ManagedExec } from "./managed-run"
import type { WorkspacePaths } from "./workspaces"
import { preparePrefixCache, PrefixCacheError } from "./prefix-cache"
import type { ManagedExecutionSource } from "./managed-source"
import { readCandidateCode } from "./candidate-code"

export type DataChangePreviewScope = { threadId: string; turnId: string; mode: "default" | "plan"; isCurrent: () => boolean }
export type DataChangePreview = Record<string, any>
export type DataChangePreviewReceipt = {
  schema: "killstata_data_change_preview_receipt"; version: 1; status: "ready"
  workspaceId: string; workspaceRoot: string; threadId: string; turnId: string; preparedRunId: string
  spec: MainSpec; binding: ExecutionBinding; prepared: ManagedInputsPrepared; code: ManagedCodePrepared
  python: { executable: string; realpath: string; sha256: string }; executionSHA256: string
  observed: { sha256: string; bytes: number }; previewDigest: string; preview: DataChangePreview
}
export class DataChangePreviewError extends Error {
  constructor(readonly code: "preview_invalid" | "preview_scope" | "preview_changed" | "preview_failed" | "preview_io") {
    super({ preview_invalid: "预览事实不完整或交叉核对不一致。", preview_scope: "当前模式或回合作用域不允许预览。", preview_changed: "预览的规格、输入、读法或实现已变化。", preview_failed: "固定预览失败，没有可确认记录。", preview_io: "固定预览无法稳定读写。" }[code])
  }
}
const MAX_BYTES = 64 * 1024 * 1024, TIMEOUT_MS = 600_000
const object = (v: any): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
const digest = (v: any): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const uuid = (v: any): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const count = (v: any): v is number => Number.isSafeInteger(v) && v >= 0
function need(ok: unknown, code: DataChangePreviewError["code"] = "preview_invalid"): asserts ok { if (!ok) throw new DataChangePreviewError(code) }
const sha = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
const HAS_SURROGATE = /[\ud800-\udfff]/
const stringIsWellFormed = (String.prototype as unknown as { isWellFormed?: () => boolean }).isWellFormed
const isValidUtf8String = (v: string) => (stringIsWellFormed ? stringIsWellFormed.call(v) : Buffer.from(v).toString("utf8") === v)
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
    for (let i = 0; i < len; i++) parts[i] = canonical(v[i])
    return "[" + parts.join(",") + "]"
  }
  if (object(v)) {
    const keys = sortKeysUtf8(Object.keys(v))
    const len = keys.length
    if (len === 0) return "{}"
    const parts = new Array<string>(len)
    for (let i = 0; i < len; i++) {
      const k = keys[i]!
      parts[i] = JSON.stringify(k) + ":" + canonical(v[k])
    }
    return "{" + parts.join(",") + "}"
  }
  return JSON.stringify(v)
}
const same = (a: any, b: any) => canonical(a) === canonical(b)
function ensurePythonCacheEnv(scopeKey: string): { MPLCONFIGDIR: string; XDG_CACHE_HOME: string } {
  const cacheRoot = path.join(tmpdir(), `killstata-cache-${process.getuid?.() ?? "u"}`, sha(scopeKey).slice(0, 12))
  const mpl = path.join(cacheRoot, "mpl"), xdg = path.join(cacheRoot, "xdg")
  mkdirSync(mpl, { recursive: true }); mkdirSync(xdg, { recursive: true })
  return { MPLCONFIGDIR: mpl, XDG_CACHE_HOME: xdg }
}
const fields = (v: any, names: string) => { need(object(v) && same(Object.keys(v).sort(), names.split(" ").sort())); return v }
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
function directories(directory: string) {
  let current = path.parse(directory).root
  for (const segment of directory.slice(current.length).split(path.sep).filter(Boolean)) { current = path.join(current, segment); const s = lstatSync(current); need(s.isDirectory() && !s.isSymbolicLink()) }
}
function stable(file: string, mode?: number) {
  directories(path.dirname(file)); const before = lstatSync(file)
  need(isSecureFileStat(before, mode, { singleLink: false }) && count(before.size) && before.size <= MAX_BYTES)
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(before) === stamp(fstatSync(fd)), "preview_changed")
    const buffer = Buffer.alloc(64 * 1024), chunks: Buffer[] = []; let bytes = 0, n
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) { bytes += n; need(bytes <= before.size, "preview_changed"); chunks.push(Buffer.from(buffer.subarray(0, n))) }
    directories(path.dirname(file)); need(bytes === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)), "preview_changed")
    const raw = Buffer.concat(chunks); return { raw, sha256: sha(raw), bytes }
  } finally { closeSync(fd) }
}
function finite(v: any, integers = false): void {
  if (typeof v === "number") need(Number.isFinite(v) && (!integers || Number.isSafeInteger(v)))
  else if (typeof v === "string") need(isValidUtf8String(v))
  else if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) finite(v[i], integers)
  } else if (object(v)) {
    for (const key in v) if (Object.hasOwn(v, key)) { need(isValidUtf8String(key)); finite(v[key], integers) }
  }
}
function json(raw: Buffer) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw), stack: (Set<string> | null)[] = []
  const len = text.length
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
  const value = JSON.parse(text); finite(value); return value
}
function location(w: WorkspacePaths, id: string) {
  need(uuid(id) && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && uuid(path.basename(w.root))
    && w.inputs === path.join(w.root, "inputs") && w.repro === path.join(w.root, "repro") && w.codexHome === path.join(w.root, "codex-home"))
  directories(w.inputs); directories(w.repro); directories(w.codexHome)
  const snapshot = path.join(w.inputs, ".ks-managed", id), privateRoot = path.join(w.codexHome, "harness-runs", id)
  return { snapshot, privateRoot, execution: path.join(snapshot, "preview-execution.json"), output: path.join(w.repro, "preview-" + id), receipt: path.join(privateRoot, "preview.json"), blob: path.join(privateRoot, "preview.observed.json") }
}
function python() { const executable = paths.python; need(path.isAbsolute(executable)); const realpath = realpathSync(executable); return { executable, realpath, sha256: stable(realpath).sha256 } }
function scopeCheck(scope: DataChangePreviewScope) {
  need(scope.mode === "default" && uuid(scope.threadId) && typeof scope.turnId === "string" && !!scope.turnId && Buffer.byteLength(scope.turnId) <= 128 && !/[\x00-\x1f\x7f]/.test(scope.turnId) && scope.isCurrent() === true, "preview_scope")
}
const bindingFields = "preparedRunId productDigest contextDigest baseInstructionsSHA256 developerInstructionsSHA256 conventionsSHA256"
function bindingCheck(w: WorkspacePaths, threadId: string, id: string, binding: any) {
  fields(binding, bindingFields); need(binding.preparedRunId === id)
  const instructions = readThreadInstructions(w, threadId); need(instructions)
  for (const key of bindingFields.split(" ").slice(1)) need(digest(binding[key]) && binding[key] === instructions[key as keyof typeof instructions])
}
function framed(raw: Buffer) { const n = Buffer.alloc(8); n.writeBigUInt64BE(BigInt(raw.length)); return Buffer.concat([n, raw]) }
const bytes = (v: any) => Buffer.from(canonical(v))
type Component = { column: string; source_ref: string; namespace: string }
type Source = { namespace: string; positions: Set<string> }
function identityDelta(before: Record<string, any>, after: any) {
  function counts(s: any) {
    const entries = new Map<string, { source_ref: string; namespace: string; counts: Map<string, number> }>()
    for (const c of s.proof.lineage.components as Component[]) entries.set(canonical([c.source_ref, c.namespace]), { source_ref: c.source_ref, namespace: c.namespace, counts: new Map() })
    for (const row of s.mapping) {
      const seen = new Set<string>()
      for (const [i, c] of (s.proof.lineage.components as Component[]).entries()) if (row[i] !== null) {
        const key = canonical([c.source_ref, c.namespace]), pair = canonical([key, row[i]]), source = entries.get(key)!
        if (!seen.has(pair)) source.counts.set(row[i], (source.counts.get(row[i]) ?? 0) + 1); seen.add(pair)
      }
    }
    return entries
  }
  const prior = new Map<string, { source_ref: string; namespace: string; counts: Map<string, number> }>(), following = counts(after)
  for (const s of Object.values(before)) for (const [key, entry] of counts(s)) {
    if (!prior.has(key)) prior.set(key, { ...entry, counts: new Map() })
    for (const [id, n] of entry.counts) prior.get(key)!.counts.set(id, Math.max(prior.get(key)!.counts.get(id) ?? 0, n))
  }
  const sum = (values: Map<string, number>) => [...values.values()].reduce((a, b) => a + b, 0)
  return { semantics: "source_row_per_physical_row_inputs_max_union", sources: [...new Set([...prior.keys(), ...following.keys()])].map(key => {
    const source = prior.get(key) ?? following.get(key)!, left = prior.get(key)?.counts ?? new Map<string, number>(), right = following.get(key)?.counts ?? new Map<string, number>()
    const removed = [...left.keys()].filter(id => !right.has(id)).sort(), added = [...right.keys()].filter(id => !left.has(id)).sort(), expanded = [...left.keys()].filter(id => right.has(id) && right.get(id)! > left.get(id)!).sort()
    return { source_ref: source.source_ref, namespace: source.namespace, retained: [...left.keys()].filter(id => right.has(id)).length, removed: removed.length, added: added.length,
      expanded: expanded.reduce((n, id) => n + right.get(id)! - left.get(id)!, 0), beforeOccurrences: sum(left), afterOccurrences: sum(right), examples: { removed: removed.slice(0, 5), added: added.slice(0, 5), expanded: expanded.slice(0, 5).map(id => ({ rowId: id, before: left.get(id), after: right.get(id) })) } }
  }) }
}
type UnitState = { status: "unknown"; count: null; keys: null } | { status: "changed"; count: number; keys: string[] }
const UNKNOWN_UNITS: UnitState = { status: "unknown", count: null, keys: null }
function state(value: any, components: Component[], sources: Map<string, Source>, keys: string[][] = [], expectedUnits: UnitState = UNKNOWN_UNITS) {
  fields(value, "proof mapping statistics"); const p = fields(value.proof, "schema version rows columns contentHash lineage"), mapping = value.mapping
  need(p.schema === "killstata_frame_proof" && p.version === 1 && count(p.rows) && digest(p.contentHash) && Array.isArray(p.columns)
    && p.columns.every((c: any) => { fields(c, "name dtype"); return typeof c.name === "string" && typeof c.dtype === "string" && !!c.dtype }) && new Set(p.columns.map((c: any) => c.name)).size === p.columns.length
    && components.every(c => p.columns.some((column: any) => column.name === c.column)) && Array.isArray(mapping) && mapping.length === p.rows)
  const missing = components.map(() => 0), rows: Buffer[] = []
  for (const row of mapping) {
    need(Array.isArray(row) && row.length === components.length && row.some(v => v !== null))
    rows.push(Buffer.concat(row.map((v, i) => {
      if (v === null) { missing[i]!++; return framed(Buffer.from("n")) }
      const c = components[i]!, source = sources.get(c.source_ref)!, match = typeof v === "string" && /^row:v2:([a-f0-9]{64}):([1-9][0-9]{0,18})$/.exec(v)
      need(match && source && match[1] === c.namespace && c.namespace === source.namespace && source.positions.has(match[2]!) && BigInt(match[2]!) <= 9223372036854775807n)
      return framed(Buffer.concat([Buffer.from("s"), framed(Buffer.from(v))]))
    })))
  }
  need(new Set(rows.map(row => row.toString("hex"))).size === rows.length)
  const identity = { schema: "killstata_lineage_fingerprint", version: 1, components }, header = framed(bytes({ ...identity, physical_count: rows.length }))
  const hashRows = (domain: string, items: Buffer[]) => sha(Buffer.concat([Buffer.from(domain + "\0"), header, ...items.map(framed)]))
  const lineage = { ...identity, physical_count: rows.length, missing_counts: missing, ordered_hash: hashRows("KillStata.lineage.ordered.v1", rows), set_hash: hashRows("KillStata.lineage.set.v1", [...rows].sort(Buffer.compare)),
    row_ids: rows.map(row => "lineage:v1:" + sha(Buffer.concat([Buffer.from("KillStata.lineage.row.v1\0"), framed(bytes(identity)), framed(row)]))) }
  need(same(p.lineage, lineage))
  const s = fields(value.statistics, "scope rows columns keys duplicateRows duplicateExcessRows units")
  need(s.scope === "full_frame" && s.rows === p.rows && Array.isArray(s.columns) && Array.isArray(s.keys) && count(s.duplicateRows) && s.duplicateRows <= p.rows
    && count(s.duplicateExcessRows) && (s.duplicateRows ? s.duplicateExcessRows < s.duplicateRows : s.duplicateExcessRows === 0) && same(s.units, expectedUnits))
  const columns = p.columns.filter((c: any) => !components.some(identity => identity.column === c.name)), bounded = (n: any, maximum: number) => count(n) && n <= maximum
  need(s.columns.length === columns.length && s.keys.length === keys.length)
  for (const [i, column] of columns.entries()) {
    const c = fields(s.columns[i], "index name pandasDtype logicalType observed missing nonFinite uniqueNonMissing constant leadingZeroRetainedCount numeric topValues"), n = p.rows
    const logical = c.logicalType, declaredLogical = ["bool", "boolean"].includes(column.dtype) ? "bool" : ["Int64", "int64", "Float64", "float64"].includes(column.dtype) ? "numeric" : column.dtype.startsWith("datetime64") ? "date" : ["string", "str"].includes(column.dtype) ? "text" : null
    need(c.index === i && c.name === column.name && c.pandasDtype === column.dtype && ["numeric", "text", "date", "bool", "other"].includes(logical) && (!declaredLogical || logical === declaredLogical) && c.observed === n
      && ["missing", "nonFinite", "uniqueNonMissing", "leadingZeroRetainedCount"].every(k => bounded(c[k], n)))
    const present = n - c.missing
    need(c.nonFinite <= present && c.uniqueNonMissing <= present && (present ? c.uniqueNonMissing > 0 : c.uniqueNonMissing === 0) && c.leadingZeroRetainedCount <= present
      && c.constant === (present ? c.uniqueNonMissing === 1 : null) && (logical === "numeric" || c.nonFinite === 0) && (logical === "text" || c.leadingZeroRetainedCount === 0))
    if (logical === "numeric" && present > c.nonFinite) {
      const summary = fields(c.numeric, "n arithmetic min q25 median q75 max mean std")
      need(summary.arithmetic === "float64" && summary.n === present - c.nonFinite && ["min", "max"].every(k => isDataProfileObservedNumber(summary[k]))
        && ["q25", "median", "q75", "mean", "std"].every(k => summary[k] === null || typeof summary[k] === "number" && Number.isFinite(summary[k]))
        && (summary.std === null || summary.std >= 0) && (summary.n > 1 || summary.std === null))
    } else need(c.numeric === null)
    need(Array.isArray(c.topValues) && c.topValues.length === Math.min(5, c.uniqueNonMissing))
    let represented = 0
    for (const [j, item] of c.topValues.entries()) { fields(item, "type value truncated count"); const frequency = item.count; need(isDataProfileValue(item) && item.type !== "missing" && bounded(frequency, present) && frequency > 0 && (!j || frequency <= c.topValues[j - 1].count)); represented += frequency }
    need(represented <= present - Math.max(0, c.uniqueNonMissing - 5) && (c.uniqueNonMissing > 5 || represented === present))
  }
  for (const [i, names] of keys.entries()) {
    const k = fields(s.keys[i], "columns origin nullKeyRows duplicateRows duplicateExcessRows distinctNonNullKeys observedUnique fullTableUnique examples"), n = p.rows
    need(same(k.columns, names) && names.every(name => columns.some((c: any) => c.name === name)) && k.origin === "explicit_merge"
      && ["nullKeyRows", "duplicateRows", "duplicateExcessRows", "distinctNonNullKeys"].every(f => bounded(k[f], n)))
    const nullDistinct = n - k.duplicateExcessRows - k.distinctNonNullKeys, unique = k.nullKeyRows === 0 && k.duplicateRows === 0
    need(k.distinctNonNullKeys <= n - k.nullKeyRows && (n > k.nullKeyRows ? k.distinctNonNullKeys > 0 : k.distinctNonNullKeys === 0)
      && (k.nullKeyRows ? nullDistinct >= 1 && nullDistinct <= k.nullKeyRows : nullDistinct === 0)
      && (k.duplicateRows ? k.duplicateRows >= 2 && k.duplicateExcessRows >= Math.ceil(k.duplicateRows / 2) && k.duplicateExcessRows < k.duplicateRows : k.duplicateExcessRows === 0)
      && k.observedUnique === unique && k.fullTableUnique === unique && Array.isArray(k.examples)
      && k.examples.length >= Math.min(5, Math.max(k.nullKeyRows, k.duplicateRows)) && k.examples.length <= Math.min(5, k.nullKeyRows + k.duplicateRows))
    for (const [j, example] of k.examples.entries()) {
      fields(example, "values framePosition mapping"); need(count(example.framePosition) && example.framePosition < n && (!j || example.framePosition > k.examples[j - 1].framePosition)
        && same(example.mapping, mapping[example.framePosition]) && Array.isArray(example.values) && example.values.length === names.length && example.values.every(isDataProfileValue))
      const absent = example.values.some((v: any) => v.type === "missing"); need((k.nullKeyRows > 0 || !absent) && (k.duplicateRows > 0 || absent))
    }
  }
  return value
}
function verify(observed: any, manifest: any, prepared: ManagedInputsPrepared): DataChangePreview {
  fields(observed, "schema version workspaceId threadId turnId preparedRunId codeSHA256 preview")
  need(observed.schema === "killstata_managed_preview_observations" && observed.version === 1)
  for (const key of ["workspaceId", "threadId", "turnId", "preparedRunId", "codeSHA256"]) need(observed[key] === manifest[key])
  const p = fields(observed.preview, "schema version status algorithmVersion plan planHash implementation reads steps final error"), plan = manifest.spec.execution!
  if (p.schema === "killstata_data_change_preview" && p.version === 1 && p.algorithmVersion === 1 && p.status === "failed" && object(p.error)) {
    throw Object.assign(new DataChangePreviewError("preview_failed"), { previewError: p.error })
  }
  need(p.schema === "killstata_data_change_preview" && p.version === 1 && p.algorithmVersion === 1 && p.status === "ready" && p.error === null, "preview_failed")
  need(same(p.plan, plan) && digest(p.planHash)); fields(p.implementation, "algorithm algorithmVersion pandas numpy")
  need(p.implementation.algorithm === "managed_data_preview" && p.implementation.algorithmVersion === 1 && ["pandas", "numpy"].every(k => typeof p.implementation[k] === "string" && !!p.implementation[k]))
  need(Array.isArray(p.reads) && p.reads.length === plan.reads.length && Array.isArray(p.steps) && p.steps.length === plan.steps.length)
  const sources = new Map<string, Source>(), frames = new Map<string, any>(), declarations = new Map<string, Component[]>(), origins = new Map<string, any>(), unitsByFrame = new Map<string, UnitState>()
  for (const [i, read] of plan.reads.entries()) {
    const item = fields(p.reads[i], "name inputName receipt state"), r = item.receipt, input = prepared.inputs.find(v => v.inputName === read.inputName)!
    need(item.name === read.name && item.inputName === read.inputName && object(r) && r.source === read.inputName && r.sha256 === input.sha256 && r.confirmedByUser === !!input.confirmation && r.fromCache === false
      && count(r.rows) && count(r.cols) && Array.isArray(r.sourcePositions) && r.sourcePositions.length === r.rows && r.sourcePositions.every((n: any) => count(n) && n > 0) && new Set(r.sourcePositions).size === r.rows)
    const effective = r.effectiveReadSpec, identity = fields(r.rowIdentity, "version column namespace readSha256 evidence")
    need(object(effective) && effective.schema === "killstata_effective_read_spec" && effective.version === 1 && effective.sourcePositionBase === 1 && same(effective.versions, r.versions) && r.versions.pandas === p.implementation.pandas)
    for (const key of ["format", "sheet", "headerRows", "nameRow", "namesMode", "footerRows"]) need(effective[key] === r[key])
    // 读取元数据只含安全整数；计划/参数/prefix的Python浮点JSON hash保持不透明。
    finite(r, true)
    const readSHA = sha(Buffer.concat([Buffer.from("KillStata.read-spec.v1\0"), framed(bytes(effective))]))
    const namespace = sha(Buffer.concat([Buffer.from("KillStata.read-namespace.v1\0"), Buffer.from(input.sha256, "hex"), Buffer.from(readSHA, "hex")]))
    need(identity.version === 2 && identity.evidence === "declared" && identity.column === "__ks_managed_row_" + read.name && identity.namespace === namespace && identity.readSha256 === readSHA)
    sources.set(read.name, { namespace, positions: new Set(r.sourcePositions.map(String)) })
    const components = [{ column: identity.column, source_ref: read.name, namespace }]; declarations.set(read.name, components)
    unitsByFrame.set(read.name, UNKNOWN_UNITS)
    frames.set(read.name, state(item.state, components, sources, [], UNKNOWN_UNITS)); need(item.state.proof.rows === r.rows && same(item.state.mapping, r.sourcePositions.map((n: number) => [`row:v2:${namespace}:${n}`])))
    origins.set(read.name, { kind: "read", inputName: read.inputName, receiptHash: sha(Buffer.concat([Buffer.from("KillStata.preview.receipt.v1\0"), bytes(r)])) })
  }
  for (const [i, step] of plan.steps.entries()) {
    const fact = fields(p.steps[i], "index parameters parametersHash prefixHash directInputs before after changed identityDelta effective"), refs: string[] = step.kind === "merge" ? [step.left, step.right] : [step.input]
    need(fact.index === i && same(fact.parameters, step) && digest(fact.parametersHash) && digest(fact.prefixHash) && object(fact.before) && same(Object.keys(fact.before).sort(), [...new Set(refs)].sort()) && Array.isArray(fact.directInputs) && fact.directInputs.length === refs.length)
    for (const [j, ref] of refs.entries()) {
      const keys = step.kind === "merge" ? [...(step.left === ref ? [step.leftOn] : []), ...(step.right === ref ? [step.rightOn] : [])] : []
      const prior = frames.get(ref), before = state(fact.before[ref], declarations.get(ref)!, sources, keys, unitsByFrame.get(ref)!), direct = fields(fact.directInputs[j], "name proof origin")
      need(same(before.proof, prior.proof) && same(before.mapping, prior.mapping) && direct.name === ref && same(direct.proof, prior.proof) && same(direct.origin, origins.get(ref)))
    }
    const changed = fields(fact.changed, "rows cells columns")
    let afterUnits: UnitState
    if (step.kind === "unit") {
      const prior = unitsByFrame.get(step.input)!
      const priorCount = prior.status === "changed" ? prior.count : 0
      const priorKeys = prior.status === "changed" ? prior.keys : []
      afterUnits = { status: "changed", count: priorCount + (count(changed.cells) ? changed.cells : 0), keys: [...new Set([...priorKeys, step.column])] }
    } else if (step.kind === "merge") {
      const priors = [...new Set([step.left, step.right])].map(ref => unitsByFrame.get(ref)!)
      afterUnits = priors.every(u => u.status === "unknown")
        ? UNKNOWN_UNITS
        : { status: "changed", count: priors.reduce((n, u) => n + (u.status === "changed" ? u.count : 0), 0), keys: [...new Set(priors.flatMap(u => u.status === "changed" ? u.keys : []))] }
    } else {
      afterUnits = structuredClone(unitsByFrame.get(step.input)!)
    }
    const components = step.kind === "merge" ? refs.flatMap((ref, side) => declarations.get(ref)!.map((c, index) => ({ ...c, column: `__ks_managed_row_${step.output}_${side ? "R" : "L"}_${index}` }))) : declarations.get(step.input)!
    unitsByFrame.set(step.output, afterUnits)
    frames.set(step.output, state(fact.after, components, sources, [], afterUnits)); declarations.set(step.output, components); origins.set(step.output, { kind: "step", index: i, prefixHash: fact.prefixHash })
    need(count(changed.rows) && changed.rows <= fact.after.proof.rows && count(changed.cells) && object(changed.columns) && Object.values(changed.columns).every(n => count(n) && n <= fact.after.proof.rows) && Object.values(changed.columns).reduce((a: number, b: any) => a + b, 0) === changed.cells)
    need(same(fact.identityDelta, identityDelta(Object.fromEntries(refs.map(ref => [ref, fact.before[ref]])), fact.after))); fields(fact.effective, "cutoffs"); need(Array.isArray(fact.effective.cutoffs))
    need(fact.effective.cutoffs.length === (step.kind === "winsor" ? step.columns.length : 0))
    if (step.kind === "winsor") for (const [j, rawCutoff] of fact.effective.cutoffs.entries()) {
      const cutoff = fields(rawCutoff, "column by groups"); need(cutoff.column === step.columns[j] && same(cutoff.by, step.by) && Array.isArray(cutoff.groups))
      let rows = 0
      for (const group of cutoff.groups) { fields(group, "values lower upper rows"); need(Array.isArray(group.values) && group.values.length === step.by.length && group.values.every(isDataProfileValue) && isDataProfileValue(group.lower) && isDataProfileValue(group.upper) && count(group.rows) && group.rows > 0); rows += group.rows }
      need(rows === fact.before[step.input].proof.rows)
    }
  }
  need(same(p.final, frames.get(plan.data))); return p
}
function execution(w: WorkspacePaths, spec: MainSpec, scope: { threadId: string; turnId: string }, id: string, code: ManagedCodePrepared) {
  return { schema: "killstata_managed_preview", version: 1, workspaceId: path.basename(w.root), threadId: scope.threadId, turnId: scope.turnId, preparedRunId: id, codeSHA256: code.digest, spec }
}
function guard<T>(run: () => T): T { try { return run() } catch (error) { if (error instanceof DataChangePreviewError || error instanceof ManagedApprovalError || error instanceof ManagedInputsError || error instanceof InstructionSnapshotError) throw error; throw new DataChangePreviewError("preview_io") } }

export { verify as verifyDataChangePreview }

export type DataQualityGateOptions = { acknowledgeSampleLoss?: boolean; sampleLossThreshold?: number; enforceQualityGate?: boolean; allowPythonFallback?: boolean }
export type CompositeKeyCheckEvidence = {
  columns: string[]
  verified: boolean
  unique: boolean
  nullKeyRows: number
  duplicateRows: number
  missingKeys?: string[]
  reason?: string
}

function declaredKeyColumnsForPreview(w: WorkspacePaths, preview: DataChangePreview, finalCols: Map<string, any>): string[] {
  const declaredKeySet = new Set<string>()
  const workspaceId = path.basename(w.root)
  const wsMetaFile = path.join(w.root, "workspace.json")
  if (!uuid(workspaceId) || !existsSync(wsMetaFile)) return []
  for (const r of preview.reads ?? []) {
    const readCols: string[] = (r?.state?.statistics?.columns ?? []).map((c: any) => c.name).filter((n: unknown): n is string => typeof n === "string")
    if (!readCols.length || typeof r?.inputName !== "string" || /[\\/]/.test(r.inputName) || r.inputName === "." || r.inputName === ".." || !digest(r?.receipt?.sha256) || !digest(r?.receipt?.rowIdentity?.readSha256)) continue
    const binding: DataDictionaryBinding = { workspaceId, inputName: r.inputName, inputSHA256: r.receipt.sha256, readSpecHash: r.receipt.rowIdentity.readSha256, columns: [...new Set(readCols)] }
    try {
      const dict = readDictionary(w, binding)
      if (dict.source === "user") {
        for (const col of dict.columns) {
          if ((col.roles.includes("entity_key") || col.roles.includes("time")) && finalCols.has(col.name)) declaredKeySet.add(col.name)
        }
      }
    } catch (error) {
      if (error instanceof DataDictionaryError && error.code === "dictionary_unavailable") throw error
    }
  }
  return [...declaredKeySet]
}

function findPreparedRunForPreview(w: WorkspacePaths, spec: MainSpec, preview: DataChangePreview, preferredRunId?: string): string | null {
  if (preferredRunId && uuid(preferredRunId)) {
    const dir = path.join(w.inputs, ".ks-managed", preferredRunId)
    if (existsSync(path.join(dir, "manifest.json")) && existsSync(path.join(dir, "preview-execution.json"))) return preferredRunId
  }
  const managedRoot = path.join(w.inputs, ".ks-managed")
  if (!existsSync(managedRoot)) return null
  const previewDigest = sha(canonical(preview))
  let candidates: string[] = []
  try { candidates = readdirSync(managedRoot).filter(name => uuid(name)) } catch { return null }
  let matchedBySpec: { id: string; mtimeMs: number } | null = null
  for (const id of candidates) {
    const snapDir = path.join(managedRoot, id)
    const manifestFile = path.join(snapDir, "manifest.json"), execFile = path.join(snapDir, "preview-execution.json")
    try {
      const ms = lstatSync(manifestFile), es = lstatSync(execFile)
      if (!ms.isFile() || ms.isSymbolicLink() || !es.isFile() || es.isSymbolicLink()) continue
      const receiptFile = path.join(w.codexHome, "harness-runs", id, "preview.json")
      if (existsSync(receiptFile)) {
        const rec = json(stable(receiptFile, 0o600).raw)
        if (rec?.previewDigest === previewDigest) return id
      }
      const execDoc = json(stable(execFile).raw)
      if (!same(execDoc?.spec?.execution, spec.execution)) continue
      const manifestDoc = json(stable(manifestFile).raw)
      const expectedInputs = new Map<string, string>((preview.reads ?? []).map((r: any) => [String(r?.inputName ?? ""), String(r?.receipt?.sha256 ?? "")]))
      const inputsMatch = Array.isArray(manifestDoc?.inputs) && manifestDoc.inputs.every((inp: any) => expectedInputs.get(inp?.inputName) === inp?.sha256)
      if (inputsMatch && (!matchedBySpec || es.mtimeMs >= matchedBySpec.mtimeMs)) {
        matchedBySpec = { id, mtimeMs: es.mtimeMs }
      }
    } catch { /* skip invalid candidate */ }
  }
  return matchedBySpec?.id ?? null
}

function readCompositeKeySidecar(w: WorkspacePaths, ids: string[], previewDigest: string, declaredKeys: string[]): CompositeKeyCheckEvidence | null {
  const expectedCols = [...declaredKeys].sort()
  for (const id of ids) {
    if (!uuid(id)) continue
    const file = path.join(w.codexHome, "harness-runs", id, "composite-key-check.json")
    try {
      if (!existsSync(file)) continue
      const doc = json(stable(file, 0o600).raw)
      if (doc?.schema === "killstata_composite_key_check" && doc?.version === 1 && doc?.previewDigest === previewDigest
        && Array.isArray(doc?.columns) && same([...doc.columns].sort(), expectedCols)
        && count(doc?.nullKeyRows) && count(doc?.duplicateRows) && typeof doc?.unique === "boolean") {
        return { columns: declaredKeys, verified: true, unique: doc.unique, nullKeyRows: doc.nullKeyRows, duplicateRows: doc.duplicateRows }
      }
    } catch { /* ignore unreadable or mismatched sidecar */ }
  }
  return null
}

export function verifyCompositeKeyWithPython(
  w: WorkspacePaths,
  preparedRunId: string,
  declaredKeys: string[],
  engineRoot?: string,
  pythonExecutable?: string,
): CompositeKeyCheckEvidence {
  const manifestFile = path.join(w.inputs, ".ks-managed", preparedRunId, "manifest.json")
  const execFile = path.join(w.inputs, ".ks-managed", preparedRunId, "preview-execution.json")
  const exe = pythonExecutable ?? paths.python
  const snapshotSrc = path.join(w.inputs, ".ks-managed", preparedRunId, "code", "src")
  const fallbackSrc = path.join(engineRoot ?? paths.engine, "src")
  const codeSrc = existsSync(path.join(snapshotSrc, "killstata_econometrics_engine", "managed_data.py")) ? snapshotSrc : fallbackSrc
  if (!existsSync(manifestFile) || !existsSync(execFile) || !existsSync(exe) || !existsSync(path.join(codeSrc, "killstata_econometrics_engine", "managed_data.py"))) {
    return { columns: declaredKeys, verified: false, unique: false, nullKeyRows: 0, duplicateRows: 0, reason: "composite_key_unverified" }
  }
  const env: Record<string, string> = buildPythonSubprocessEnv(exe, {
    PYTHONPATH: codeSrc,
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONHASHSEED: "0",
    MPLBACKEND: "Agg",
    ...ensurePythonCacheEnv(w.root),
  })
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR
  if (process.env.HOME) env.HOME = process.env.HOME
  const res = spawnSync(exe, ["-P", "-m", "killstata_econometrics_engine.managed_data", "--manifest", manifestFile, "--execution", execFile, "--keys", JSON.stringify(declaredKeys)], {
    cwd: w.repro,
    env,
    encoding: "utf8",
    timeout: 30_000,
  })
  if (res.status !== 0 || res.error || !res.stdout) {
    return { columns: declaredKeys, verified: false, unique: false, nullKeyRows: 0, duplicateRows: 0, reason: "composite_key_check_failed" }
  }
  try {
    const parsed = JSON.parse(res.stdout.trim())
    if (parsed?.schema === "killstata_composite_key_check" && parsed?.version === 1
      && Array.isArray(parsed?.columns) && same([...parsed.columns].sort(), [...declaredKeys].sort())
      && count(parsed?.rows) && count(parsed?.nullKeyRows) && count(parsed?.duplicateRows) && typeof parsed?.unique === "boolean") {
      return {
        columns: declaredKeys,
        verified: true,
        unique: parsed.unique,
        nullKeyRows: parsed.nullKeyRows,
        duplicateRows: parsed.duplicateRows,
        ...(Array.isArray(parsed.missingKeys) ? { missingKeys: parsed.missingKeys } : {}),
      }
    }
  } catch { /* fall through to unverified */ }
  return { columns: declaredKeys, verified: false, unique: false, nullKeyRows: 0, duplicateRows: 0, reason: "composite_key_invalid_output" }
}

export function verifyCompositeKeyForRun(
  w: WorkspacePaths,
  preview: DataChangePreview,
  preparedRunId: string,
  engineRoot?: string,
  pythonExecutable?: string,
): CompositeKeyCheckEvidence | null {
  const finalCols = new Map<string, any>((preview.final?.statistics?.columns ?? []).map((c: any) => [c.name, c]))
  const finalRows = count(preview.final?.proof?.rows) ? preview.final.proof.rows : 0
  const declaredKeys = declaredKeyColumnsForPreview(w, preview, finalCols)
  if (declaredKeys.length < 2 || finalRows === 0) return null
  if (declaredKeys.some(k => (finalCols.get(k)?.missing ?? 0) > 0)) return null
  return verifyCompositeKeyWithPython(w, preparedRunId, declaredKeys, engineRoot, pythonExecutable)
}

export function evaluateDataQualityGate(input: {
  w: WorkspacePaths
  spec: MainSpec
  preview: DataChangePreview
  effectiveRows?: number
  runId?: string
  preparedRunId?: string
  compositeKeyCheck?: CompositeKeyCheckEvidence | null
  options?: DataQualityGateOptions
}): DataQualityGateSummary {
  const { w, spec, preview, options } = input
  const plan = spec.execution!
  const threshold = typeof options?.sampleLossThreshold === "number" && Number.isFinite(options.sampleLossThreshold) && options.sampleLossThreshold > 0 && options.sampleLossThreshold < 1 ? options.sampleLossThreshold : 0.5
  const acknowledgeSampleLoss = options?.acknowledgeSampleLoss ?? plan.acknowledgeSampleLoss ?? false

  const finalStats = preview.final?.statistics
  const finalRows = count(preview.final?.proof?.rows) ? preview.final.proof.rows : 0
  const effectiveRows = input.effectiveRows !== undefined && count(input.effectiveRows) ? input.effectiveRows : finalRows

  const rowsByFrame = new Map<string, number>()
  for (const r of preview.reads ?? []) if (typeof r?.name === "string" && count(r?.state?.proof?.rows)) rowsByFrame.set(r.name, r.state.proof.rows)
  for (const s of plan.steps) {
    if (s.kind === "merge") {
      const leftRows = rowsByFrame.get(s.left) ?? 0, rightRows = rowsByFrame.get(s.right) ?? 0
      rowsByFrame.set(s.output, s.how === "left" ? leftRows : s.how === "right" ? rightRows : Math.max(leftRows, rightRows))
    } else {
      rowsByFrame.set(s.output, rowsByFrame.get(s.input) ?? 0)
    }
  }
  const sourceRows = rowsByFrame.get(plan.data) ?? finalRows
  const lossFraction = sourceRows > 0 ? Math.max(0, (sourceRows - effectiveRows) / sourceRows) : 0

  const finalCols = new Map<string, any>((finalStats?.columns ?? []).map((c: any) => [c.name, c]))
  const declaredKeys = declaredKeyColumnsForPreview(w, preview, finalCols)

  const checks: DataQualityGateCheck[] = []
  const warnings: string[] = []
  const blockers: string[] = []

  if (finalRows === 0 || effectiveRows === 0) {
    const msg = "清洗或估计筛选后剩余样本量为 0，无法继续估计。"
    checks.push({ code: "non_zero_sample", status: "blocked", message: msg, details: { finalRows, effectiveRows } })
    blockers.push(msg)
  } else {
    checks.push({ code: "non_zero_sample", status: "passed", message: `有效样本量 ${effectiveRows} 行。`, details: { finalRows, effectiveRows } })
  }

  const numericCols = [...new Set([
    spec.dependent,
    ...spec.explanatory,
    ...spec.controls,
    ...(plan.model.engine !== "killstata.ar_f@1" && isSupportedFeolsEngine(plan.model.engine) && plan.model.weights ? [plan.model.weights.column] : []),
    ...(plan.model.engine === "killstata.ar_f@1" ? [plan.model.instrument] : []),
  ])]
  const modelCols = [...new Set([...numericCols, ...spec.fixedEffects, ...spec.clusterBy])]
  const missingCols: string[] = [], invalidNumeric: string[] = [], invalidOther: string[] = []
  for (const name of modelCols) {
    const col = finalCols.get(name)
    if (!col) { missingCols.push(name); continue }
    const allMissing = col.missing >= finalRows && finalRows > 0
    if (numericCols.includes(name)) {
      if (col.logicalType !== "numeric" || col.nonFinite > 0 || allMissing) invalidNumeric.push(name)
    } else if (col.logicalType === "other" || col.nonFinite > 0 || allMissing) {
      invalidOther.push(name)
    }
  }
  if (missingCols.length || invalidNumeric.length || invalidOther.length) {
    const msg = "模型变量列存在缺失列、未转数值、非有限值或全缺失。"
    checks.push({ code: "model_columns_valid", status: "blocked", message: msg, details: { missingColumns: missingCols, invalidNumericColumns: invalidNumeric, invalidOtherColumns: invalidOther } })
    blockers.push(msg)
  } else {
    checks.push({ code: "model_columns_valid", status: "passed", message: "模型变量列类型与有限性检查通过。", details: { checkedColumns: modelCols } })
  }

  if (declaredKeys.length > 0) {
    const nullKeyCols = declaredKeys.filter(k => (finalCols.get(k)?.missing ?? 0) > 0)
    const singleKeyDup = declaredKeys.length === 1 && finalRows > 0 && (finalCols.get(declaredKeys[0]!)?.uniqueNonMissing ?? 0) < finalRows
    const explicitKeyEntry = Array.isArray(finalStats?.keys)
      ? finalStats.keys.find((k: any) => Array.isArray(k?.columns) && k.columns.length === declaredKeys.length && declaredKeys.every(d => k.columns.includes(d)) && typeof k.observedUnique === "boolean")
      : undefined
    const explicitKeyInvalid = Boolean(explicitKeyEntry && explicitKeyEntry.observedUnique === false)
    let compositeInvalid = false
    let compositeVerified = declaredKeys.length < 2 || Boolean(explicitKeyEntry)
    let compositeReadOnlySkipped = false
    let compositeDuplicateRows = 0
    if (declaredKeys.length >= 2 && nullKeyCols.length === 0 && finalRows > 0 && !explicitKeyEntry) {
      let check: CompositeKeyCheckEvidence | null = null
      if (input.compositeKeyCheck && same([...input.compositeKeyCheck.columns].sort(), [...declaredKeys].sort())) {
        check = input.compositeKeyCheck
      } else {
        const previewDigest = sha(canonical(preview))
        const resolvedPreparedId = findPreparedRunForPreview(w, spec, preview, input.preparedRunId)
        const sidecarIds = [input.runId, input.preparedRunId, resolvedPreparedId].filter((v): v is string => typeof v === "string" && uuid(v))
        check = readCompositeKeySidecar(w, sidecarIds, previewDigest, declaredKeys)
        if (!check) {
          if (options?.allowPythonFallback === false) {
            compositeReadOnlySkipped = true
          } else {
            check = resolvedPreparedId
              ? verifyCompositeKeyWithPython(w, resolvedPreparedId, declaredKeys)
              : { columns: declaredKeys, verified: false, unique: false, nullKeyRows: 0, duplicateRows: 0, reason: "composite_key_unverified" }
          }
        }
      }
      if (check) {
        compositeVerified = check.verified
        compositeDuplicateRows = check.duplicateRows
        compositeInvalid = !check.verified || !check.unique || check.nullKeyRows > 0 || check.duplicateRows > 0
      }
    }
    if (nullKeyCols.length > 0 || singleKeyDup || explicitKeyInvalid || compositeInvalid) {
      const msg = !compositeVerified
        ? `声明的组合主键（${declaredKeys.join(" + ")}）未能完成唯一性核验，禁止放行。`
        : `声明的主键（${declaredKeys.join(" + ")}）存在缺失或重复值。`
      checks.push({
        code: "key_uniqueness",
        status: "blocked",
        message: msg,
        details: {
          declaredKeys,
          nullKeyColumns: nullKeyCols.join(","),
          singleKeyDuplicate: singleKeyDup,
          ...(declaredKeys.length >= 2 ? { compositeKeyVerified: compositeVerified, compositeKeyDuplicate: compositeInvalid && compositeVerified, duplicateRows: compositeDuplicateRows } : {}),
        },
      })
      blockers.push(msg)
    } else if (compositeReadOnlySkipped) {
      const msg = `声明的组合主键（${declaredKeys.join(" + ")}）尚未生成本地唯一性核验快照，只读投影跳过实时复核。`
      checks.push({
        code: "key_uniqueness",
        status: "warning",
        message: msg,
        details: { declaredKeys, compositeKeyVerified: false, readOnlySkipped: true },
      })
      warnings.push(msg)
    } else {
      checks.push({
        code: "key_uniqueness",
        status: "passed",
        message: `声明的主键（${declaredKeys.join(" + ")}）检查通过。`,
        details: { declaredKeys, ...(declaredKeys.length >= 2 ? { compositeKeyVerified: compositeVerified } : {}) },
      })
    }
  } else {
    checks.push({ code: "key_uniqueness", status: "passed", message: "未声明实体/时间主键，跳过主键唯一性门禁。", details: { declaredKeys: [] } })
  }

  if (sourceRows > 0 && lossFraction > threshold) {
    const pct = Math.round(lossFraction * 10000) / 100
    const status: DataQualityGateStatus = acknowledgeSampleLoss ? "warning" : "blocked"
    const msg = acknowledgeSampleLoss
      ? `清洗/筛选后样本损失达 ${pct}%（${sourceRows} -> ${effectiveRows}），已显式确认放行。`
      : `清洗/筛选后样本损失达 ${pct}%（${sourceRows} -> ${effectiveRows}），超过阈值 ${Math.round(threshold * 10000) / 100}%，须显式确认或调整计划。`
    checks.push({ code: "excessive_sample_loss", status, message: msg, details: { sourceRows, effectiveRows, lossFraction: Math.round(lossFraction * 1e6) / 1e6, threshold, acknowledged: acknowledgeSampleLoss } })
    if (acknowledgeSampleLoss) warnings.push(msg)
    else blockers.push(msg)
  } else {
    checks.push({ code: "excessive_sample_loss", status: "passed", message: "样本保留比例在阈值内。", details: { sourceRows, effectiveRows, lossFraction: Math.round(lossFraction * 1e6) / 1e6, threshold } })
  }

  const blocked = blockers.length > 0
  const status: DataQualityGateStatus = blocked ? "blocked" : warnings.length > 0 ? "warning" : "passed"
  return {
    schema: "killstata_data_quality_gate",
    version: 1,
    status,
    blocked,
    acknowledged: acknowledgeSampleLoss && warnings.length > 0,
    sourceRows,
    finalRows,
    effectiveRows,
    lossFraction: Math.round(lossFraction * 1e6) / 1e6,
    threshold,
    declaredKeys,
    checks,
    warnings,
    blockers,
  }
}

export async function prepareDataChangePreview(w: WorkspacePaths, rawSpec: MainSpec, scope: DataChangePreviewScope, exec: ManagedExec, source?: ManagedExecutionSource, options?: DataQualityGateOptions) {
  try {
    scopeCheck(scope); const context = { threadId: scope.threadId, turnId: scope.turnId, mode: scope.mode }, spec = parseMainSpec(rawSpec); need(spec.execution)
    source?.assertCurrent(); const engineRoot = source?.engineRoot ?? paths.engine
    const binding = captureManagedApproval(w, context.threadId, spec.execution.reads, spec.execution.codeRef), id = binding.preparedRunId, loc = location(w, id), prepared = readManagedInputs(w, id)!
    const code = captureManagedCode(w, id, engineRoot), interpreter = python(), manifest = execution(w, spec, context, id, code), raw = Buffer.from(JSON.stringify(manifest) + "\n")
    need(raw.length <= 2 * 1024 * 1024); directories(loc.snapshot); writeFileSync(loc.execution, raw, { flag: "wx", mode: 0o444 }); chmodSync(loc.execution, 0o444); const executionSHA256 = sha(raw)
    const cache = preparePrefixCache(w, { threadId: context.threadId, runId: id, codeSHA256: code.digest, pythonSHA256: interpreter.sha256, prepared, plan: spec.execution,
      readPreview: previous => readDataChangePreview(w, previous), isCurrent: () => { scopeCheck(scope); return true }, ...(source?.inheritedCache ? { inherited: source.inheritedCache } : {}) })
    const check = () => {
      scopeCheck(scope); need(same(context, { threadId: scope.threadId, turnId: scope.turnId, mode: scope.mode }), "preview_scope")
      source?.assertCurrent(); need(!source || source.engineRoot === engineRoot, "preview_changed")
      cache.assertCurrent()
      need(same(parseMainSpec(rawSpec), spec) && same(assertManagedApprovalCurrent(w, context.threadId, spec, binding), prepared) && same(readManagedCode(w, id), code)
        && fingerprintManagedCode(engineRoot) === code.digest && same(python(), interpreter) && stable(loc.execution, 0o444).sha256 === executionSHA256, "preview_changed")
    }
    check()
    const env = buildPythonSubprocessEnv(interpreter.executable, {
      PYTHONPATH: path.join(loc.snapshot, "code/src"),
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONHASHSEED: "0",
      MPLBACKEND: "Agg",
    })
    const outcome = await exec([interpreter.executable, "-P", "-m", "killstata_econometrics_engine.managed_preview", "--manifest", loc.execution, "--output", loc.output], w.repro, env, TIMEOUT_MS)
    check(); need(outcome.exitCode === 0 && outcome.timedOut === false, "preview_failed")
    const observed = stable(path.join(loc.output, "preview.observed.json")), preview = verify(json(observed.raw), manifest, prepared)
    const compositeKeyCheck = verifyCompositeKeyForRun(w, preview, id, engineRoot, interpreter.executable)
    check()
    const qualityGate = evaluateDataQualityGate({ w, spec, preview, preparedRunId: id, compositeKeyCheck, options })
    const hasHardBlocker = qualityGate.checks.some(c => c.status === "blocked" && c.code !== "excessive_sample_loss")
    if (options?.enforceQualityGate !== false && hasHardBlocker) {
      throw Object.assign(new DataChangePreviewError("preview_failed"), { qualityGate })
    }
    const receipt: DataChangePreviewReceipt = { schema: "killstata_data_change_preview_receipt", version: 1, status: "ready", workspaceId: prepared.workspaceId, workspaceRoot: w.root,
      threadId: context.threadId, turnId: context.turnId, preparedRunId: id, spec, binding, prepared, code, python: interpreter, executionSHA256, observed: { sha256: observed.sha256, bytes: observed.bytes }, previewDigest: sha(canonical(preview)), preview }
    cache.validate(preview, outcome.stdout, loc.output); check()
    const document = Buffer.from(JSON.stringify(receipt) + "\n"); need(document.length <= MAX_BYTES); check()
    need(stable(path.join(loc.output, "preview.observed.json")).sha256 === observed.sha256, "preview_changed")
    directories(loc.privateRoot); writeFileSync(loc.blob, observed.raw, { flag: "wx", mode: 0o600 })
    const saved = stable(loc.blob, 0o600); need(saved.sha256 === observed.sha256 && saved.bytes === observed.bytes, "preview_changed"); check()
    directories(loc.privateRoot); writeFileSync(loc.receipt, document, { flag: "wx", mode: 0o600 })
    if (compositeKeyCheck?.verified) {
      const sidecar = Buffer.from(JSON.stringify({
        schema: "killstata_composite_key_check",
        version: 1,
        preparedRunId: id,
        previewDigest: receipt.previewDigest,
        columns: compositeKeyCheck.columns,
        rows: count(preview.final?.proof?.rows) ? preview.final.proof.rows : 0,
        nullKeyRows: compositeKeyCheck.nullKeyRows,
        duplicateRows: compositeKeyCheck.duplicateRows,
        unique: compositeKeyCheck.unique,
      }) + "\n")
      writeFileSync(path.join(loc.privateRoot, "composite-key-check.json"), sidecar, { flag: "wx", mode: 0o600 })
    }
    check(); const evidence = cache.finish(preview, outcome.stdout, loc.output); check()
    return { binding, preview, receipt, cache: evidence, qualityGate }
  } catch (error) { if (error instanceof DataChangePreviewError || error instanceof ManagedApprovalError || error instanceof ManagedInputsError || error instanceof InstructionSnapshotError) throw error; if (error instanceof PrefixCacheError) throw new DataChangePreviewError(error.code === "prefix_changed" ? "preview_changed" : error.code === "prefix_io" ? "preview_io" : "preview_invalid"); if (error instanceof DataDictionaryError) throw new DataChangePreviewError("preview_invalid"); throw new DataChangePreviewError("preview_io") }
}

type CachedPreviewEntry = {
  executionSHA256: string
  observedSHA256: string
  observedBytes: number
  receipt: DataChangePreviewReceipt
}
const PREVIEW_CACHE_MAX = 16
const previewReadCache = new Map<string, CachedPreviewEntry>()
function previewCacheGet(key: string): CachedPreviewEntry | undefined {
  const hit = previewReadCache.get(key)
  if (!hit) return undefined
  previewReadCache.delete(key)
  previewReadCache.set(key, hit)
  return hit
}
function previewCacheSet(key: string, entry: CachedPreviewEntry) {
  if (previewReadCache.has(key)) previewReadCache.delete(key)
  else if (previewReadCache.size >= PREVIEW_CACHE_MAX) {
    const oldest = previewReadCache.keys().next().value
    if (oldest !== undefined) previewReadCache.delete(oldest)
  }
  previewReadCache.set(key, entry)
}

export function readDataChangePreview(w: WorkspacePaths, preparedRunId: string): DataChangePreviewReceipt | null {
  return guard(() => {
    const loc = location(w, preparedRunId)
    try { lstatSync(loc.receipt) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error }
    const receiptFile = stable(loc.receipt, 0o600)
    const cacheKey = `${w.root}\0${preparedRunId}\0${receiptFile.sha256}`
    const cached = previewCacheGet(cacheKey)
    if (cached) {
      const frozen = stable(loc.execution, 0o444)
      const saved = stable(loc.blob, 0o600)
      if (frozen.sha256 === cached.executionSHA256 && saved.sha256 === cached.observedSHA256 && saved.bytes === cached.observedBytes) {
        const r = cached.receipt
        need(same(readManagedInputs(w, preparedRunId), r.prepared) && same(readManagedCode(w, preparedRunId), r.code))
        bindingCheck(w, r.threadId, preparedRunId, r.binding)
        if (r.spec.execution!.codeRef) need(same(readCandidateCode(w, preparedRunId)?.codeRef, r.spec.execution!.codeRef))
        return structuredClone(r)
      }
      previewReadCache.delete(cacheKey)
    }
    const r = fields(json(receiptFile.raw), "schema version status workspaceId workspaceRoot threadId turnId preparedRunId spec binding prepared code python executionSHA256 observed previewDigest preview")
    need(r.schema === "killstata_data_change_preview_receipt" && r.version === 1 && r.status === "ready" && r.workspaceId === path.basename(w.root) && r.workspaceRoot === w.root && r.preparedRunId === preparedRunId
      && uuid(r.threadId) && typeof r.turnId === "string" && !!r.turnId && Buffer.byteLength(r.turnId) <= 128 && !/[\x00-\x1f\x7f]/.test(r.turnId) && digest(r.executionSHA256) && digest(r.previewDigest) && same(parseMainSpec(r.spec), r.spec) && r.spec.execution
      && same(readManagedInputs(w, preparedRunId), r.prepared) && same(readManagedCode(w, preparedRunId), r.code))
    bindingCheck(w, r.threadId, preparedRunId, r.binding); fields(r.python, "executable realpath sha256"); need(path.isAbsolute(r.python.executable) && path.isAbsolute(r.python.realpath) && digest(r.python.sha256))
    if (r.spec.execution.codeRef) need(same(readCandidateCode(w, preparedRunId)?.codeRef, r.spec.execution.codeRef))
    const manifest = execution(w, r.spec, { threadId: r.threadId, turnId: r.turnId }, preparedRunId, r.code), frozen = stable(loc.execution, 0o444)
    need(frozen.sha256 === r.executionSHA256 && same(json(frozen.raw), manifest)); fields(r.observed, "sha256 bytes"); need(digest(r.observed.sha256) && count(r.observed.bytes))
    const saved = stable(loc.blob, 0o600); need(saved.sha256 === r.observed.sha256 && saved.bytes === r.observed.bytes)
    const preview = verify(json(saved.raw), manifest, r.prepared); need(same(preview, r.preview) && sha(canonical(preview)) === r.previewDigest)
    const verified = r as DataChangePreviewReceipt
    previewCacheSet(cacheKey, {
      executionSHA256: frozen.sha256,
      observedSHA256: saved.sha256,
      observedBytes: saved.bytes,
      receipt: structuredClone(verified),
    })
    return verified
  })
}

export function assertDataChangePreviewCurrent(w: WorkspacePaths, spec: MainSpec, scope: DataChangePreviewScope, preparedRunId: string, source?: ManagedExecutionSource): DataChangePreviewReceipt {
  return guard(() => {
    scopeCheck(scope); source?.assertCurrent(); const receipt = readDataChangePreview(w, preparedRunId)
    need(receipt && receipt.threadId === scope.threadId && same(parseMainSpec(spec), receipt.spec), "preview_changed")
    need(same(assertManagedApprovalCurrent(w, scope.threadId, receipt.spec, receipt.binding), receipt.prepared) && fingerprintManagedCode(source?.engineRoot ?? paths.engine) === receipt.code.digest && same(python(), receipt.python), "preview_changed")
    scopeCheck(scope); return receipt
  })
}
