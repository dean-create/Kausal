// 私有物化前缀只减少重复加工；不授批准，不签发研究完成或科学认证。
import { createHash } from "node:crypto"
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { isSupportedFeolsEngine, type ExecutionPlan } from "../../../packages/contract/src"
import { finalizeFileMode, isSecureFileStat, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_NONBLOCK_FLAGS, safeFchmodSync } from "./lib/file-safety"
import type { DataChangePreview, DataChangePreviewReceipt } from "./data-changes"
import type { ManagedInputsPrepared } from "./managed-inputs"
import type { WorkspacePaths } from "./workspaces"
import { parseExecutionCodeRef } from "./execution-plan"

export type PrefixCacheEvidence = { reused: number; computed: number | null; uncached: number | null; reason: string | null }
export type InheritedPrefixCache = {
  directory: string; source: { workspaceId: string; workspaceRoot: string; threadId: string; preparedRunId: string }
  preview: DataChangePreviewReceipt; indexSHA256: string; indexBytes: number; assertCurrent(): void
}
export type PrefixCacheOptions = {
  threadId: string; runId: string; codeSHA256: string; pythonSHA256: string
  prepared: ManagedInputsPrepared; plan: ExecutionPlan
  readPreview: (id: string) => DataChangePreviewReceipt | null
  isCurrent?: () => boolean
  inherited?: InheritedPrefixCache
}
export class PrefixCacheError extends Error {
  constructor(readonly code: "prefix_invalid" | "prefix_changed" | "prefix_limit" | "prefix_io") {
    super(({ prefix_invalid: "物化前缀的来源、运行或观测绑定无效。", prefix_changed: "已选前缀、暂存文件或当前作用域发生变化。", prefix_limit: "物化前缀超过固定容量限制。", prefix_io: "物化前缀无法稳定读写。" })[code])
  }
}
const MAX_BYTES = 64 * 1024 * 1024, STORE_BYTES = 512 * 1024 * 1024, MAX_GROUPS = 64
const ENV_NAMES = "PYTHONHASHSEED TZ LANG LC_ALL OMP_NUM_THREADS OPENBLAS_NUM_THREADS MKL_NUM_THREADS NUMEXPR_NUM_THREADS VECLIB_MAXIMUM_THREADS".split(" ")
const object = (v: any): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
const digest = (v: any): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const uuid = (v: any): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const count = (v: any): v is number => Number.isSafeInteger(v) && v >= 0
function need(v: unknown, code: PrefixCacheError["code"] = "prefix_invalid"): asserts v { if (!v) throw new PrefixCacheError(code) }
const sha = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : object(v)
  ? "{" + Object.keys(v).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
const same = (a: any, b: any) => canonical(a) === canonical(b)
function fields(v: any, names: string, optional = "") {
  const required = names.split(" ").filter(Boolean), allowed = [...required, ...optional.split(" ").filter(Boolean)]
  need(object(v) && required.every(k => Object.hasOwn(v, k)) && Object.keys(v).every(k => allowed.includes(k))); return v
}
const document = (v: any) => Buffer.from(JSON.stringify(v) + "\n")
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mode, s.mtimeMs, s.ctimeMs, s.nlink].join(":")
function directories(directory: string): string {
  let current = path.parse(directory).root; const identity: string[] = []
  for (const part of ["", ...directory.slice(current.length).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part)
    const s = lstatSync(current); need(s.isDirectory() && !s.isSymbolicLink())
    identity.push(current + "\0" + s.dev + ":" + s.ino)
  }
  return JSON.stringify(identity)
}
function optional(file: string) { try { return lstatSync(file) } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e } }
function stable(file: string, mode: number | null = null) {
  const parents = directories(path.dirname(file)), before = lstatSync(file)
  need(isSecureFileStat(before, mode))
  need(count(before.size) && before.size <= MAX_BYTES, "prefix_limit")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(before) === stamp(fstatSync(fd)), "prefix_changed")
    const raw = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < raw.length && (n = readSync(fd, raw, length, raw.length - length, length)) > 0) length += n
    need(length === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && parents === directories(path.dirname(file)), "prefix_changed")
    const bytes = raw.subarray(0, length); return { raw: bytes, sha256: sha(bytes), bytes: length, stamp: stamp(before), parents }
  } finally { closeSync(fd) }
}
type Frozen = ReturnType<typeof stable>
function write(file: string, raw: Buffer, mode: number) {
  need(raw.length <= MAX_BYTES, "prefix_limit")
  const parents = directories(path.dirname(file)), fd = openSync(file, SAFE_WRITE_EXCL_NONBLOCK_FLAGS, mode)
  try {
    writeFileSync(fd, raw)
    safeFchmodSync(fd, mode)
    const s = fstatSync(fd); need(s.isFile() && s.nlink === 1 && s.size === raw.length && stamp(s) === stamp(lstatSync(file)) && parents === directories(path.dirname(file)), "prefix_changed")
  } finally { closeSync(fd) }
  finalizeFileMode(file, mode)
  const saved = stable(file, mode); need(saved.sha256 === sha(raw), "prefix_changed"); return saved
}
function ensure(directory: string) { directories(path.dirname(directory)); if (!optional(directory)) mkdirSync(directory, { mode: 0o700 }); return directories(directory) }
function json(raw: Buffer): any {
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
  function finite(v: any): void {
    if (typeof v === "number") need(Number.isFinite(v))
    else if (typeof v === "string") need(Buffer.from(v).toString("utf8") === v)
    else if (Array.isArray(v)) v.forEach(finite)
    else if (object(v)) for (const [k, item] of Object.entries(v)) { finite(k); finite(item) }
  }
  finite(value); return value
}
const guard = <T>(run: () => T): T => { try { return run() } catch (e) { if (e instanceof PrefixCacheError) throw e; throw new PrefixCacheError("prefix_io") } }
const cacheKey = (prefixHash: string, code: string, python: string, environment: string) => sha("KillStata.materialized-prefix.v1\0" + JSON.stringify([prefixHash, code, python, environment]))
function environment(value: any, expected: string, python: string) {
  fields(value, "pythonVersion pythonImplementation pythonSHA256 platform pandasVersion numpyVersion variables")
  need(value.pythonSHA256 === python && digest(expected) && sha(canonical(value)) === expected)
  for (const k of ["pythonVersion", "pythonImplementation", "pandasVersion", "numpyVersion"]) need(typeof value[k] === "string" && value[k].length > 0 && Buffer.byteLength(value[k]) <= 4096)
  const p = fields(value.platform, "system release machine byteorder"); need(["little", "big"].includes(p.byteorder))
  for (const k of ["system", "release", "machine"]) need(typeof p[k] === "string" && p[k].length > 0 && Buffer.byteLength(p[k]) <= 4096)
  fields(value.variables, ENV_NAMES.join(" "))
  need(ENV_NAMES.every(k => value.variables[k] === null || typeof value.variables[k] === "string" && Buffer.byteLength(value.variables[k]) <= 4096))
}
function planShape(p: ExecutionPlan) {
  fields(p, "version reads steps data model", "codeRef acknowledgeSampleLoss"); need(p.version === 1 && Array.isArray(p.reads) && p.reads.length > 0 && p.reads.length <= 10 && Array.isArray(p.steps) && p.steps.length <= 30)
  if (Object.hasOwn(p, "codeRef")) { need(p.model.engine === "killstata.ar_f@1"); parseExecutionCodeRef(p.codeRef) }
  if (Object.hasOwn(p, "acknowledgeSampleLoss")) need(typeof p.acknowledgeSampleLoss === "boolean")
  for (const r of p.reads) { fields(r, "name inputName"); need(typeof r.name === "string" && typeof r.inputName === "string") }
  for (const s of p.steps) {
    const names = {
      merge: "kind left right output leftOn rightOn relationship how suffixes",
      filter: "kind input output predicates match missing",
      winsor: "kind input output columns lower upper by interpolation missing",
      unit: "kind input output column factor from to",
      coerce_numeric: "kind input output columns on_error strip_commas",
      pad_code: "kind input output columns width fillchar side",
      deduplicate: "kind input output subset keep missing order_by",
      dropna: "kind input output subset how",
    }
    need(object(s) && Object.hasOwn(names, s.kind)); fields(s, names[s.kind])
    if (s.kind === "filter") { need(Array.isArray(s.predicates)); for (const v of s.predicates) fields(v, v.op === "is_missing" || v.op === "not_missing" ? "column op" : v.op === "in" || v.op === "not_in" ? "column op values" : "column op value") }
  }
  if(p.model.engine === "killstata.ar_f@1") {
    fields(p.model,"engine intercept alpha instrument missing")
    need(p.model.intercept === true && p.model.alpha === .05 && p.model.missing === "error" && typeof p.model.instrument === "string" && !!p.model.instrument.trim() && Buffer.byteLength(p.model.instrument)<=256 && !/[\x00-\x1f\x7f]/.test(p.model.instrument) && Buffer.from(p.model.instrument).toString("utf8")===p.model.instrument)
  } else {
    fields(p.model, "engine intercept weights vcov ssc fixef_rm collin_tol"); need(isSupportedFeolsEngine(p.model.engine)); fields(p.model.ssc, "k_adj k_fixef G_adj G_df")
    if (p.model.weights !== null) fields(p.model.weights, "column type")
  }
}
function optionsData(o: PrefixCacheOptions) {
  const { readPreview, isCurrent, inherited, ...value } = o
  if (!inherited) return value
  const { assertCurrent, ...descriptor } = inherited
  return { ...value, inherited: descriptor }
}
function optionsShape(w: WorkspacePaths, o: PrefixCacheOptions) {
  fields(o, "threadId runId codeSHA256 pythonSHA256 prepared plan readPreview", "isCurrent inherited")
  need(uuid(o.threadId) && uuid(o.runId) && digest(o.codeSHA256) && digest(o.pythonSHA256) && typeof o.readPreview === "function" && (o.isCurrent === undefined || typeof o.isCurrent === "function"))
  need(object(w) && typeof w.root === "string" && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && !/[\x00-\x1f\x7f]/.test(w.root) && uuid(path.basename(w.root))
    && w.inputs === path.join(w.root, "inputs") && w.repro === path.join(w.root, "repro") && w.codexHome === path.join(w.root, "codex-home"))
  const p = fields(o.prepared, "schema version status workspaceId workspaceRoot runId reads inputs")
  need(p.schema === "killstata_managed_inputs" && p.version === 1 && p.status === "prepared" && p.workspaceId === path.basename(w.root) && p.workspaceRoot === w.root && p.runId === o.runId)
  planShape(o.plan); need(same(p.reads, o.plan.reads) && Array.isArray(p.inputs) && p.inputs.length === o.plan.reads.length)
  for (const [i, input] of p.inputs.entries()) {
    fields(input, "inputName sha256 bytes confirmation effectiveReadSHA256")
    need(input.inputName === o.plan.reads[i]!.inputName && digest(input.sha256) && count(input.bytes) && input.effectiveReadSHA256 === null)
    if (input.confirmation !== null) { fields(input.confirmation, "sha256 bytes"); need(digest(input.confirmation.sha256) && count(input.confirmation.bytes)) }
  }
  if (o.inherited !== undefined) {
    const i = fields(o.inherited, "directory source preview indexSHA256 indexBytes assertCurrent"), s = fields(i.source, "workspaceId workspaceRoot threadId preparedRunId")
    need(uuid(s.workspaceId) && uuid(s.threadId) && uuid(s.preparedRunId) && typeof s.workspaceRoot === "string" && path.isAbsolute(s.workspaceRoot) && path.resolve(s.workspaceRoot) === s.workspaceRoot && path.basename(s.workspaceRoot) === s.workspaceId && !/[\x00-\x1f\x7f]/.test(s.workspaceRoot))
    need(typeof i.directory === "string" && path.isAbsolute(i.directory) && path.resolve(i.directory) === i.directory && !/[\x00-\x1f\x7f]/.test(i.directory) && object(i.preview) && digest(i.indexSHA256) && count(i.indexBytes) && i.indexBytes > 0 && typeof i.assertCurrent === "function")
    const parts = path.relative(path.join(w.codexHome, "harness-branches"), i.directory).split(path.sep)
    need(parts.length === 5 && uuid(parts[0]) && same(parts.slice(1), ["source", "codex-home", "harness-prefix-cache", s.preparedRunId]))
    need(i.indexBytes <= MAX_BYTES, "prefix_limit")
  }
  need(Buffer.byteLength(canonical(optionsData(o))) <= MAX_BYTES, "prefix_limit")
}
type Packet = { path: string; sha256: string; bytes: number }
function packet(v: any, key: string, prefix: string, suffix = ".frame.json"): Packet {
  fields(v, "path sha256 bytes"); need(v.path === prefix + key + suffix && digest(v.sha256) && count(v.bytes) && v.bytes > 0)
  need(v.bytes <= MAX_BYTES, "prefix_limit"); return v
}
function matchBytes(actual: Frozen, expected: { sha256: string; bytes: number }) { need(actual.sha256 === expected.sha256 && actual.bytes === expected.bytes, "prefix_changed") }
type Source = { workspaceId: string; threadId: string; preparedRunId: string }
type Entry = { key: string; prefixHash: string; environmentSHA256: string; packet: Packet; step: Packet; source: Source }
type Candidate = { length: number; entries: Entry[]; facts: Map<string, any>; pins: Map<string, Frozen>; directory: string; identity: string; source: any; inherited: boolean }
function inventory(store: string) {
  try {
    if (!optional(store)) return { groups: [] as string[], bytes: 0, reason: null as string | null }
    const identity = directories(store), groups = readdirSync(store).sort(); let bytes = 0
    if (groups.length > MAX_GROUPS) return { groups, bytes, reason: "store_limit" }
    for (const name of groups) {
      const group = path.join(store, name), s = lstatSync(group)
      if (!uuid(name) || !s.isDirectory() || s.isSymbolicLink()) return { groups, bytes, reason: "store_unavailable" }
      const names = readdirSync(group)
      if (names.length > 61) return { groups, bytes, reason: "store_limit" }
      for (const file of names) { const s = lstatSync(path.join(group, file)); if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1) return { groups, bytes, reason: "store_unavailable" }; bytes += s.size; if (bytes > STORE_BYTES) return { groups, bytes, reason: "store_limit" } }
    }
    need(directories(store) === identity, "prefix_changed"); return { groups, bytes, reason: null }
  } catch { return { groups: [] as string[], bytes: 0, reason: "store_unavailable" } }
}
function sourceMatches(receipt: any, w: WorkspacePaths, o: PrefixCacheOptions, id: string, origin?: InheritedPrefixCache["source"]) {
  const scope = origin ?? { workspaceId: path.basename(w.root), workspaceRoot: w.root, threadId: o.threadId, preparedRunId: id }
  return receipt && receipt.schema === "killstata_data_change_preview_receipt" && receipt.version === 1 && receipt.status === "ready" && receipt.workspaceId === scope.workspaceId && receipt.workspaceRoot === scope.workspaceRoot && receipt.threadId === scope.threadId && receipt.preparedRunId === scope.preparedRunId
    && receipt.code?.digest === o.codeSHA256 && receipt.python?.sha256 === o.pythonSHA256 && same(receipt.prepared?.inputs, o.prepared.inputs) && same(receipt.prepared?.reads, o.plan.reads) && same(receipt.spec?.execution, receipt.preview?.plan)
    && (!origin || same(receipt.prepared, { ...o.prepared, workspaceId: scope.workspaceId, workspaceRoot: scope.workspaceRoot, runId: scope.preparedRunId }))
    && receipt.preview?.status === "ready" && digest(receipt.previewDigest) && sha(canonical(receipt.preview)) === receipt.previewDigest
}
function candidate(w: WorkspacePaths, o: PrefixCacheOptions, store: string, id: string, inherited?: InheritedPrefixCache): Candidate | null {
  try {
    inherited?.assertCurrent()
    const directory = inherited?.directory ?? path.join(store, id), identity = directories(directory), indexFile = path.join(directory, "index.json"), frozen = stable(indexFile, 0o600), index = json(frozen.raw)
    if (inherited) matchBytes(frozen, { sha256: inherited.indexSHA256, bytes: inherited.indexBytes })
    const scope = inherited?.source ?? { workspaceId: path.basename(w.root), threadId: o.threadId }
    fields(index, "schema version workspaceId threadId preparedRunId previewDigest codeSHA256 pythonSHA256 environment environmentSHA256 entries")
    if (index.schema !== "killstata_prefix_cache_group" || index.version !== 2 || index.workspaceId !== scope.workspaceId || index.threadId !== scope.threadId || index.preparedRunId !== id || index.codeSHA256 !== o.codeSHA256 || index.pythonSHA256 !== o.pythonSHA256) return null
    const source = inherited?.preview ?? o.readPreview(id); if (!sourceMatches(source, w, o, id, inherited?.source) || source!.previewDigest !== index.previewDigest) return null
    environment(index.environment, index.environmentSHA256, o.pythonSHA256)
    need(index.environment.pandasVersion === source!.preview.implementation?.pandas && index.environment.numpyVersion === source!.preview.implementation?.numpy)
    const prior = source!.preview.steps; need(Array.isArray(prior) && Array.isArray(index.entries) && index.entries.length > 0 && index.entries.length <= 30)
    let length = 0
    while (length < o.plan.steps.length && length < prior.length && same(o.plan.steps[length], prior[length]?.parameters)) length++
    const selected: Entry[] = [], facts = new Map<string, any>(), pins = new Map<string, Frozen>([[indexFile, frozen]]); let total = 0, previous = -1
    for (const e of index.entries) {
      fields(e, "index key prefixHash packet step"); need(count(e.index) && e.index > previous && e.index < prior.length); previous = e.index
      need(digest(e.prefixHash) && e.prefixHash === prior[e.index].prefixHash && e.key === cacheKey(e.prefixHash, o.codeSHA256, o.pythonSHA256, index.environmentSHA256))
      packet(e.packet, e.key, ""); packet(e.step, e.key, "", ".step.json")
      if (e.index < length) {
        total += e.packet.bytes + e.step.bytes; facts.set(e.key, prior[e.index])
        selected.push({ key: e.key, prefixHash: e.prefixHash, environmentSHA256: index.environmentSHA256, packet: { ...e.packet, path: "prefix-cache/" + e.packet.path }, step: { ...e.step, path: "prefix-cache/" + e.step.path }, source: { workspaceId: index.workspaceId, threadId: index.threadId, preparedRunId: id } })
      }
    }
    need(total <= MAX_BYTES && selected.length > 0, "prefix_limit")
    for (const e of selected) for (const kind of ["packet", "step"] as const) {
      const asset = e[kind], file = path.join(directory, path.basename(asset.path)), frozen = stable(file, 0o600); matchBytes(frozen, asset); pins.set(file, frozen)
      if (kind === "step") { const fact = json(frozen.raw); need(same(fact, facts.get(e.key))); facts.set(e.key, fact) }
    }
    need(directories(directory) === identity, "prefix_changed")
    inherited?.assertCurrent()
    return { length, entries: selected, facts, pins, directory, identity, source: structuredClone(source), inherited: inherited !== undefined }
  } catch { return null }
}

export function inspectPrefixCacheGroup(w: WorkspacePaths, preview: DataChangePreviewReceipt): { files: { path: string; sha256: string; bytes: number; mode: number }[] } | null {
  try {
    const source = structuredClone(preview), o: PrefixCacheOptions = { threadId: source.threadId, runId: source.preparedRunId, codeSHA256: source.code.digest, pythonSHA256: source.python.sha256,
      prepared: source.prepared, plan: source.spec.execution!, readPreview: id => id === source.preparedRunId ? source : null }
    optionsShape(w, o)
    const value = candidate(w, o, path.join(w.codexHome, "harness-prefix-cache"), o.runId)
    if (!value || value.length !== o.plan.steps.length || source.preview.steps.length !== o.plan.steps.length) return null
    for (const [file, expected] of value.pins) { const actual = stable(file, 0o600); need(actual.stamp === expected.stamp && actual.parents === expected.parents, "prefix_changed"); matchBytes(actual, expected) }
    need(directories(value.directory) === value.identity && same(preview, value.source), "prefix_changed")
    return { files: [...value.pins].map(([file, value]) => ({ path: path.relative(w.root, file), sha256: value.sha256, bytes: value.bytes, mode: 0o600 })).sort((a, b) => a.path.localeCompare(b.path)) }
  } catch { return null }
}

export function preparePrefixCache(w: WorkspacePaths, options: PrefixCacheOptions) {
  return guard(() => {
    optionsShape(w, options)
    const { readPreview, isCurrent, inherited, ...serializable } = options, inheritedGuard = inherited?.assertCurrent
    const current = () => need(isCurrent === undefined || isCurrent() === true, "prefix_changed")
    current()
    const savedInherited = inherited && (() => { const { assertCurrent, ...value } = inherited; return { ...structuredClone(value), assertCurrent } })()
    const o: PrefixCacheOptions = { ...structuredClone(serializable), readPreview, ...(savedInherited ? { inherited: savedInherited } : {}) }
    const signature = canonical(optionsData(options)), reader = readPreview, currentGuard = isCurrent
    const snapshot = path.join(w.inputs, ".ks-managed", o.runId), privateRoot = path.join(w.codexHome, "harness-runs", o.runId), store = path.join(w.codexHome, "harness-prefix-cache")
    const identities = new Map([w.inputs, w.repro, w.codexHome, snapshot, privateRoot].map(p => [p, directories(p)])), pins = new Map<string, Frozen>()
    const assertBase = () => {
      current(); need(options.readPreview === reader && options.isCurrent === currentGuard && options.inherited === inherited && options.inherited?.assertCurrent === inheritedGuard && canonical(optionsData(options)) === signature, "prefix_changed")
      for (const [directory, identity] of identities) need(directories(directory) === identity, "prefix_changed")
    }
    const existing = inventory(store); let chosen: Candidate | null = null
    if (existing.reason === null) for (const id of existing.groups) { const value = candidate(w, o, store, id); if (value && (!chosen || value.length > chosen.length)) chosen = value }
    if (o.inherited) { const value = candidate(w, o, store, o.inherited.source.preparedRunId, o.inherited); if (value && (!chosen || value.length > chosen.length)) chosen = value }
    const staging = path.join(snapshot, "prefix-cache"), sidecar = path.join(snapshot, "prefix-cache.json")
    assertBase(); need(!optional(staging) && !optional(sidecar)); mkdirSync(staging, { mode: 0o700 }); identities.set(staging, directories(staging))
    const entries = chosen?.entries ?? []
    if (chosen) {
      identities.set(chosen.directory, chosen.identity)
      for (const [file, frozen] of chosen.pins) pins.set(file, frozen)
      for (const e of entries) for (const asset of [e.packet, e.step]) { assertBase(); const from = chosen.pins.get(path.join(chosen.directory, path.basename(asset.path)))!; pins.set(path.join(snapshot, asset.path), write(path.join(snapshot, asset.path), from.raw, 0o444)) }
    }
    const input = { schema: "killstata_prefix_cache_input", version: 2, workspaceId: path.basename(w.root), threadId: o.threadId, runId: o.runId, codeSHA256: o.codeSHA256, pythonSHA256: o.pythonSHA256, entries }
    assertBase(); pins.set(sidecar, write(sidecar, document(input), 0o444))
    const assertCurrent = () => guard(() => {
      assertBase()
      if (chosen?.inherited) o.inherited!.assertCurrent()
      for (const [file, expected] of pins) { const actual = stable(file, file.startsWith(snapshot + path.sep) ? 0o444 : 0o600); need(actual.stamp === expected.stamp && actual.parents === expected.parents, "prefix_changed"); matchBytes(actual, expected) }
      if (chosen && !chosen.inherited) need(same(reader(chosen.source.preparedRunId), chosen.source), "prefix_changed")
      assertBase()
    })
    assertCurrent()
    const inspect = (preview: DataChangePreview, stdout: string, outputDirectory: string) => {
        return guard(() => {
          assertCurrent(); need(typeof stdout === "string" && Buffer.byteLength(stdout) <= MAX_BYTES)
          let result: any = null
          try { result = json(Buffer.from(stdout.trim().split(/\r?\n/).at(-1) ?? "")) } catch { need(!stdout.includes("prefixCache")) }
          if (!object(result) || !Object.hasOwn(result, "prefixCache")) {
            need(entries.length === 0 && !stdout.includes("prefixCache")); assertCurrent()
            return { evidence: { reused: 0, computed: null, uncached: null, reason: "no_engine_receipt" } as PrefixCacheEvidence, observation: null }
          }
          for (const k of ["preparedRunId", "runId"]) if (Object.hasOwn(result, k)) need(result[k] === o.runId)
          const ref = fields(result.prefixCache, "path sha256 bytes")
          need(ref.path === "prefix-cache.report.json" && digest(ref.sha256) && count(ref.bytes) && ref.bytes > 0 && ref.bytes <= MAX_BYTES)
          need(outputDirectory === path.join(w.repro, "preview-" + o.runId) || outputDirectory === path.join(w.repro, "managed-" + o.runId, "outputs"))
          const outputIdentity = directories(outputDirectory), file = path.join(outputDirectory, ref.path), frozen = stable(file); matchBytes(frozen, { sha256: ref.sha256, bytes: ref.bytes })
          const report = fields(json(frozen.raw), "schema version workspaceId threadId runId codeSHA256 pythonSHA256 environment environmentSHA256 entries")
          need(report.schema === "killstata_prefix_cache_report" && report.version === 2 && report.workspaceId === input.workspaceId && report.threadId === o.threadId && report.runId === o.runId && report.codeSHA256 === o.codeSHA256 && report.pythonSHA256 === o.pythonSHA256)
          environment(report.environment, report.environmentSHA256, o.pythonSHA256)
          need(preview.schema === "killstata_data_change_preview" && preview.version === 1 && preview.status === "ready" && preview.error === null && same(preview.plan, o.plan) && Array.isArray(preview.steps) && preview.steps.length === o.plan.steps.length
            && Array.isArray(report.entries) && report.entries.length === preview.steps.length && report.entries.length <= 30)
          need(report.environment.pandasVersion === preview.implementation?.pandas && report.environment.numpyVersion === preview.implementation?.numpy)
          const evidence: PrefixCacheEvidence = { reused: 0, computed: 0, uncached: 0, reason: null }, assets = new Map<string, Frozen>(), outputPins = new Map([[file, frozen]])
          const groupEntries: any[] = []; let total = 0
          for (const [i, e] of report.entries.entries()) {
            fields(e, "index status key prefixHash packet step reason source")
            const step = preview.steps[i]; need(e.index === i && step.index === i && same(step.parameters, o.plan.steps[i]) && digest(e.prefixHash) && e.prefixHash === step.prefixHash && e.key === cacheKey(e.prefixHash, o.codeSHA256, o.pythonSHA256, report.environmentSHA256))
            if (e.status === "uncached") { need(e.packet === null && e.step === null && e.source === null && ["unsupported_frame", "size_limit"].includes(e.reason)); evidence.computed!++; evidence.uncached!++; continue }
            need(e.reason === null)
            let expected: Packet, expectedStep: Packet
            if (e.status === "reused") {
              need(e.packet === null && e.step === null); fields(e.source, "workspaceId threadId preparedRunId")
              const original = entries.find(v => v.key === e.key)
              need(original && original.environmentSHA256 === report.environmentSHA256 && same(chosen?.facts.get(e.key), step) && same(original.source, e.source))
              expected = original.packet; expectedStep = original.step; evidence.reused++
            } else { need(e.status === "computed" && e.source === null); expected = packet(e.packet, e.key, "prefix-cache/"); expectedStep = packet(e.step, e.key, "prefix-cache/", ".step.json"); evidence.computed!++ }
            total += expected.bytes + expectedStep.bytes; need(total <= MAX_BYTES, "prefix_limit")
            groupEntries.push({ index: i, key: e.key, prefixHash: e.prefixHash, packet: { ...expected, path: e.key + ".frame.json" }, step: { ...expectedStep, path: e.key + ".step.json" } })
          }
          for (const entry of groupEntries) for (const kind of ["packet", "step"] as const) {
            const e = report.entries[entry.index], expected = entry[kind], rel = "prefix-cache/" + expected.path, file = path.join(e.status === "reused" ? snapshot : outputDirectory, rel)
            const value = e.status === "reused" ? pins.get(file)! : stable(file)
            matchBytes(value, expected); assets.set(expected.path, value)
            if (kind === "step") need(same(json(value.raw), preview.steps[entry.index]))
            if (e.status === "computed") outputPins.set(file, value)
          }
          const assertOutput = () => {
            assertCurrent(); need(directories(outputDirectory) === outputIdentity, "prefix_changed")
            for (const [file, expected] of outputPins) { const value = stable(file); need(value.stamp === expected.stamp && value.parents === expected.parents, "prefix_changed"); matchBytes(value, expected) }
            assertCurrent()
          }
          assertOutput()
          return { evidence, observation: { report, frozen, assets, groupEntries, total, assertOutput } }
        })
    }
    return {
      input: structuredClone(input), assertCurrent,
      validate(preview: DataChangePreview, stdout: string, outputDirectory: string): void { inspect(preview, stdout, outputDirectory) },
      finish(preview: DataChangePreview, stdout: string, outputDirectory: string, publish = true): PrefixCacheEvidence {
        return guard(() => {
          need(typeof publish === "boolean")
          const { evidence, observation } = inspect(preview, stdout, outputDirectory)
          if (!observation) return evidence
          const { report, frozen, assets, groupEntries, total } = observation
          if (publish) { const receipt = reader(o.runId); need(sourceMatches(receipt, w, o, o.runId) && same(receipt!.preview, preview), "prefix_changed") }
          const assertOutput = () => {
            observation.assertOutput()
            if (publish) need(same(reader(o.runId)?.preview, preview), "prefix_changed")
            assertCurrent()
          }
          assertOutput()
          const budget = inventory(store), index = { schema: "killstata_prefix_cache_group", version: 2, workspaceId: input.workspaceId, threadId: o.threadId, preparedRunId: o.runId,
            previewDigest: sha(canonical(preview)), codeSHA256: o.codeSHA256, pythonSHA256: o.pythonSHA256, environment: report.environment, environmentSHA256: report.environmentSHA256, entries: groupEntries }
          const indexRaw = document(index)
          const privateReport = path.join(privateRoot, "prefix-cache.report.json"), privateEvidence = path.join(privateRoot, "prefix-cache.json")
          need(!optional(privateReport) && !optional(privateEvidence))
          let publication: { group: string; groupIdentity: string; storeIdentity: string; saved: Map<string, Frozen> } | null = null
          if (publish && groupEntries.length) {
            if (budget.reason !== null) evidence.reason = budget.reason
            else if (budget.groups.length >= MAX_GROUPS || budget.bytes + total + indexRaw.length > STORE_BYTES) evidence.reason = "store_limit"
            else {
              assertOutput(); const storeIdentity = ensure(store), group = path.join(store, o.runId); mkdirSync(group, { mode: 0o700 }); const groupIdentity = directories(group), saved = new Map<string, Frozen>()
              for (const e of groupEntries) for (const asset of [e.packet, e.step]) { assertBase(); need(directories(group) === groupIdentity && directories(store) === storeIdentity, "prefix_changed"); const file = path.join(group, asset.path); saved.set(file, write(file, assets.get(asset.path)!.raw, 0o600)) }
              publication = { group, groupIdentity, storeIdentity, saved }
            }
          }
          assertOutput(); current(); write(privateReport, frozen.raw, 0o600)
          assertOutput(); current(); write(privateEvidence, document({ schema: "killstata_prefix_cache_evidence", version: 2, workspaceId: input.workspaceId, threadId: o.threadId, runId: o.runId, report: { sha256: frozen.sha256, bytes: frozen.bytes }, ...evidence }), 0o600)
          assertOutput()
          // index是唯一注册点，旁证全部成功后才独占发布；失败目录不自动清理。
          if (publication) {
            for (const [file, expected] of publication.saved) { const actual = stable(file, 0o600); need(actual.stamp === expected.stamp && actual.parents === expected.parents, "prefix_changed"); matchBytes(actual, expected) }
            assertOutput(); current(); need(directories(publication.group) === publication.groupIdentity && directories(store) === publication.storeIdentity, "prefix_changed")
            write(path.join(publication.group, "index.json"), indexRaw, 0o600)
          }
          return evidence
        })
      },
    }
  })
}
