// 本地方法包是不可变数据与代码资源；保存、选择和只读物化均不执行代码。
import { randomUUID } from "node:crypto"
import { linkSync, lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs"
import path from "node:path"
import type { MethodDraftCandidate, MethodDraftPreview, MethodDraftRequest, MethodDraftScaffoldResult, MethodMaterialization, MethodPackageDraft, MethodPackageSaveRequest, MethodPackageSelection, MethodPackageSelectionRequest, MethodPackageSummary, MethodPackageVersion, MethodParameter, MethodScalar, MethodScaffoldRequest, SharedMethodBundle } from "../../../packages/contract/src/method-package"
import { paths } from "./config"
import { safeRmSync } from "./lib/file-safety"
import { methodQualification } from "./method-check-records"
import type { WorkspacePaths } from "./workspaces"
import { type Frozen, type Pins, contentHash, directories, exactPath, fold, json, optional, recheck, stable, utf8, workspace, write } from "./method-packages/fs-helpers"
import { scaffoldMethodDraftWith } from "./method-packages/scaffold"
import { hasSecretAssignment } from "./method-packages/secret-layer-scan"
import { DRAFT_BYTES, FILE_BYTES, MAX_FILES, MAX_ITEMS, MethodPackageError, TOTAL_BYTES, type Workspace, canonical, count, digest, document, fields, fieldsWithOptional, guard, need, object, same, sha, uuid } from "./method-packages/shared"
import { privateLiteral, sanitizeDraftText, text } from "./method-packages/win-path-redact"

export type { MethodDraftScaffoldResult, MethodScaffoldRequest }
export { MethodPackageError }
export { hasSecretAssignment }
export { sanitizeDraftText }
function relative(v: any, asset = false): string {
  need(typeof v === "string" && v.length > 0 && Buffer.byteLength(v) <= 512 && !/[\x00-\x1f\x7f\\:]/.test(v) && v === v.normalize("NFC") && !path.posix.isAbsolute(v))
  const parts = v.split("/"); need(parts.length <= 8 && parts.every(p => p !== "" && p !== "." && p !== ".." && p.trim() === p && !/[.]$/.test(p)))
  if (asset) need([".py", ".json", ".md"].includes(path.posix.extname(v)) && fold(parts[0]!) !== "manifest.json")
  return v
}
function names(v: any, maximum = 1000): string[] {
  need(Array.isArray(v)); need(v.length <= maximum, "method_limit")
  const result = v.map(item => text(item)); need(new Set(result).size === result.length); return result
}
function parameter(raw: any): MethodParameter {
  fields(raw, "type required default enum minimum maximum"); need(["number", "integer", "string", "boolean", "column"].includes(raw.type) && typeof raw.required === "boolean")
  const numeric = raw.type === "number" || raw.type === "integer"
  for (const k of ["minimum", "maximum"]) need(raw[k] === null || numeric && typeof raw[k] === "number" && Number.isFinite(raw[k]))
  need(raw.minimum === null || raw.maximum === null || raw.minimum <= raw.maximum)
  function scalar(v: any): MethodScalar {
    if (numeric) need(typeof v === "number" && Number.isFinite(v) && (raw.type !== "integer" || Number.isSafeInteger(v)) && (raw.minimum === null || v >= raw.minimum) && (raw.maximum === null || v <= raw.maximum))
    else if (raw.type === "boolean") need(typeof v === "boolean")
    else text(v, raw.type === "column")
    return v
  }
  need(raw.enum === null || Array.isArray(raw.enum) && raw.enum.length > 0 && raw.enum.length <= 1000)
  const values = raw.enum === null ? null : raw.enum.map(scalar); if (values) need(new Set(values.map((v: MethodScalar) => canonical(v))).size === values.length)
  const fallback = raw.default === null ? null : scalar(raw.default); need(fallback === null || values === null || values.includes(fallback))
  return { type: raw.type, required: raw.required, default: fallback, enum: values, minimum: raw.minimum, maximum: raw.maximum }
}
function draft(raw: any): MethodPackageDraft {
  fields(raw, "schema version name description tags inputContract parameters entrypoint resultAdapter dependencies syntheticExample selfCheck validatorRef applicability limitations files")
  need(raw.schema === "killstata_method_draft" && raw.version === 1)
  const input = fields(raw.inputContract, "description requiredColumns uniqueKeys"), columns = names(input.requiredColumns)
  need(Array.isArray(input.uniqueKeys)); need(input.uniqueKeys.length <= 1000, "method_limit")
  const uniqueKeys = input.uniqueKeys.map((v: any) => { const key = names(v); need(key.length > 0 && key.every(c => columns.includes(c))); return key })
  need(new Set(uniqueKeys.map(canonical)).size === uniqueKeys.length)
  need(object(raw.parameters) && object(raw.dependencies)); need(Object.keys(raw.parameters).length <= 1000 && Object.keys(raw.dependencies).length <= 100, "method_limit")
  const parameters: Record<string, MethodParameter> = {}, dependencies: Record<string, string> = {}, dependencyNames = new Set<string>()
  for (const key of Object.keys(raw.parameters).sort()) { need(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) && !["__proto__", "constructor", "prototype"].includes(key)); parameters[key] = parameter(raw.parameters[key]) }
  for (const key of Object.keys(raw.dependencies).sort()) {
    const normalized = key.toLowerCase().replace(/[-_.]+/g, "-"); need(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key) && !dependencyNames.has(normalized)); dependencyNames.add(normalized)
    const version = text(raw.dependencies[key], true, 128); need(/^[A-Za-z0-9][A-Za-z0-9.!+_-]*$/.test(version)); Object.defineProperty(dependencies, key, { value: version, enumerable: true, writable: true, configurable: true })
  }
  need(Array.isArray(raw.files) && raw.files.length > 0); need(raw.files.length <= MAX_FILES, "method_limit")
  const aliases = new Map<string, string>(), leaves = new Set<string>(); let total = 0
  const files = raw.files.map((v: any) => {
    fields(v, "path sha256 bytes"); const name = relative(v.path, true); need(digest(v.sha256) && count(v.bytes)); need(v.bytes <= FILE_BYTES, "method_limit"); total += v.bytes
    const parts = name.split("/"); for (let i = 1; i <= parts.length; i++) { const prefix = parts.slice(0, i).join("/"), key = fold(prefix); need(!aliases.has(key) || aliases.get(key) === prefix); aliases.set(key, prefix); if (i < parts.length) need(!leaves.has(key)) }
    need(!leaves.has(fold(name)) && ![...aliases.keys()].some(key => key.startsWith(fold(name) + "/"))); leaves.add(fold(name))
    return { path: name, sha256: v.sha256, bytes: v.bytes }
  }).sort((a: any, b: any) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  need(total <= TOTAL_BYTES, "method_limit")
  const entrypoint = relative(raw.entrypoint, true), example = relative(raw.syntheticExample, true), check = relative(raw.selfCheck, true), adapter = fields(raw.resultAdapter, "kind path")
  need([entrypoint, example, check].every(v => v.endsWith(".py") && files.some((f: any) => f.path === v)))
  need(["json", "killstata_result_v2"].includes(adapter.kind)); const adapterPath = adapter.path === null ? null : relative(adapter.path, true); need(adapterPath === null || files.some((f: any) => f.path === adapterPath))
  let validatorRef: MethodPackageDraft["validatorRef"] = null
  if (raw.validatorRef !== null) { fields(raw.validatorRef, "id version"); validatorRef = { id: text(raw.validatorRef.id, true, 256), version: text(raw.validatorRef.version, true, 128) } }
  const limitations = names(raw.limitations, 100); need(limitations.length > 0)
  return { schema: "killstata_method_draft", version: 1, name: text(raw.name, true, 512), description: text(raw.description), tags: names(raw.tags, 20), inputContract: { description: text(input.description), requiredColumns: columns, uniqueKeys }, parameters, entrypoint, resultAdapter: { kind: adapter.kind, path: adapterPath }, dependencies, syntheticExample: example, selfCheck: check, validatorRef, applicability: text(raw.applicability), limitations, files }
}
export function parseMethodDraft(raw: Buffer): MethodPackageDraft {
  return guard(() => { need(Buffer.isBuffer(raw)); need(raw.length <= DRAFT_BYTES, "method_limit"); return draft(json(raw)) }, "method_invalid")
}
function sourceDraft(w: Workspace, request: MethodDraftRequest) {
  fields(request, "draftPath expectedDraftSHA256"); const scope = workspace(w), name = relative(request.draftPath); need(name.endsWith(".json") && digest(request.expectedDraftSHA256))
  directories(w.outputs); const file = exactPath(w.outputs, name); need(optional(file), "method_missing")
  const frozen = stable(file, DRAFT_BYTES); need(frozen.sha256 === request.expectedDraftSHA256, "method_changed")
  const value = parseMethodDraft(frozen.raw), pins: Pins = new Map([...scope.pins, [file, frozen]]), directory = path.dirname(file)
  for (const asset of value.files) {
    const assetFile = exactPath(directory, asset.path), bytes = stable(assetFile, FILE_BYTES); need(bytes.sha256 === asset.sha256 && bytes.bytes === asset.bytes, "method_changed"); utf8(bytes.raw)
    if (asset.path.endsWith(".json")) json(bytes.raw)
    pins.set(assetFile, bytes)
  }
  recheck(pins); return { draft: value, contentHash: contentHash(value), files: value.files.length, bytes: value.files.reduce((n, f) => n + f.bytes, 0), pins }
}
export function listMethodDrafts(w: Workspace): MethodDraftCandidate[] {
  return guard(() => {
    const scope = workspace(w), result: MethodDraftCandidate[] = [], identities = new Map<string, string>(); let entries = 0
    function walk(directory: string, prefix: string, depth: number) {
      need(depth <= 8, "method_limit"); identities.set(directory, directories(directory)); const names = readdirSync(directory).sort(), aliases = new Set<string>()
      for (const name of names) {
        need(++entries <= 4096, "method_limit"); const key = fold(name); need(!aliases.has(key)); aliases.add(key)
        const file = path.join(directory, name), s = lstatSync(file); if (s.isSymbolicLink()) continue
        const relativePath = prefix + name
        if (s.isDirectory()) walk(file, relativePath + "/", depth + 1)
        else if (s.isFile() && s.nlink === 1 && name.toLowerCase().endsWith(".json")) { relative(relativePath); const frozen = stable(file, DRAFT_BYTES); scope.pins.set(file, frozen); result.push({ path: relativePath, sha256: frozen.sha256, bytes: frozen.bytes }); need(result.length <= MAX_ITEMS, "method_limit") }
      }
    }
    walk(w.outputs, "", 0); recheck(scope.pins); for (const [directory, identity] of identities) need(directories(directory) === identity, "method_changed")
    return result.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  })
}
export function previewMethodDraft(w: Workspace, request: MethodDraftRequest): MethodDraftPreview {
  return guard(() => { const { pins, ...preview } = sourceDraft(w, request); return preview })
}
const store = () => { const directory = path.join(paths.data, "method-packages"); if (optional(directory)) exactPath(paths.data, "method-packages"); return directory }
function revisionNames(directory: string, maximum = Number.MAX_SAFE_INTEGER): number[] {
  if (!optional(directory)) return []; directories(directory)
  const values: number[] = []
  for (const name of readdirSync(directory)) {
    const s = lstatSync(path.join(directory, name)); need(s.isFile() && !s.isSymbolicLink(), "method_unavailable")
    if (/^\.method-[a-f0-9-]{36}\.tmp$/.test(name)) continue
    const n = Number(name.slice(0, -5)); need(count(n) && n > 0 && name === n + ".json", "method_unavailable"); values.push(n)
  }
  need(values.length <= maximum, "method_limit"); values.sort((a, b) => a - b); need(values.every((v, i) => v === i + 1), "method_unavailable"); return values
}
function storedVersion(raw: Buffer): MethodPackageVersion {
  try {
    const v = fields(json(raw), "schema version packageId revision contentHash createdAt draft")
    need(v.schema === "killstata_method_package" && v.version === 1 && uuid(v.packageId) && count(v.revision) && v.revision > 0 && digest(v.contentHash) && count(v.createdAt))
    const value: MethodPackageVersion = { schema: "killstata_method_package", version: 1, packageId: v.packageId, revision: v.revision, contentHash: v.contentHash, createdAt: v.createdAt, draft: draft(v.draft) }
    need(contentHash(value.draft) === value.contentHash && raw.equals(document(value))); return value
  } catch { throw new MethodPackageError("method_unavailable") }
}
function history(packageId: string) {
  need(uuid(packageId)); const root = store(), directory = path.join(root, packageId); if (optional(directory)) exactPath(root, packageId)
  const revisions = path.join(directory, "revisions"); if (optional(revisions)) exactPath(directory, "revisions")
  const numbers = revisionNames(revisions, MAX_ITEMS), pins: Pins = new Map()
  const records = numbers.map(n => { const file = path.join(revisions, n + ".json"), frozen = stable(file, FILE_BYTES, 0o600), value = storedVersion(frozen.raw); need(value.packageId === packageId && value.revision === n, "method_unavailable"); pins.set(file, frozen); return value })
  need(new Set(records.map(v => v.contentHash)).size === records.length, "method_unavailable")
  return { directory, revisions, records, assertRecords() { recheck(pins) }, assertCurrent() { recheck(pins); need(same(numbers, revisionNames(revisions, MAX_ITEMS)), "method_changed") } }
}
function tree(directory: string, files: MethodPackageDraft["files"]) {
  const expectedFiles = new Set(["manifest.json", ...files.map(v => v.path)]), expectedDirectories = new Set<string>(), observed: string[] = []
  for (const file of expectedFiles) { let parent = path.posix.dirname(file); while (parent !== ".") { expectedDirectories.add(parent); parent = path.posix.dirname(parent) } }
  function walk(current: string, prefix: string) {
    observed.push(prefix + "\0" + directories(current))
    for (const name of readdirSync(current).sort()) {
      const relativePath = prefix + name, file = path.join(current, name), s = lstatSync(file)
      if (s.isDirectory() && !s.isSymbolicLink()) { need(expectedDirectories.delete(relativePath), "method_unavailable"); walk(file, relativePath + "/") }
      else need(s.isFile() && !s.isSymbolicLink() && s.nlink === 1 && expectedFiles.delete(relativePath), "method_unavailable")
    }
  }
  walk(directory, ""); need(expectedFiles.size === 0 && expectedDirectories.size === 0, "method_unavailable"); return canonical(observed)
}
function snapshotDirectory(directory: string, record: MethodPackageVersion, mode: number) {
  try {
    const identity = tree(directory, record.draft.files), pins: Pins = new Map(), manifestFile = path.join(directory, "manifest.json"), manifest = stable(manifestFile, FILE_BYTES, mode)
    need(same(storedVersion(manifest.raw), record), "method_unavailable"); pins.set(manifestFile, manifest)
    const assets = new Map<string, Frozen>()
    for (const ref of record.draft.files) { const file = path.join(directory, ref.path), frozen = stable(file, FILE_BYTES, mode); need(frozen.sha256 === ref.sha256 && frozen.bytes === ref.bytes, "method_unavailable"); utf8(frozen.raw); if (ref.path.endsWith(".json")) json(frozen.raw); pins.set(file, frozen); assets.set(ref.path, frozen) }
    const assertCurrent = () => { recheck(pins); need(tree(directory, record.draft.files) === identity, "method_changed") }; assertCurrent(); return { assets, manifest, assertCurrent }
  } catch { throw new MethodPackageError("method_unavailable") }
}
function snapshotVersion(packageId: string, hash: string) {
  need(uuid(packageId) && digest(hash)); const h = history(packageId), record = h.records.find(v => v.contentHash === hash); need(record, "method_missing")
  const snapshot = snapshotDirectory(exactPath(h.directory, "versions/" + hash), record, 0o600); h.assertCurrent()
  return { record, ...snapshot, assertCurrent() { snapshot.assertCurrent(); h.assertCurrent() } }
}
function publish(file: string, raw: Buffer, assertCurrent: () => void) {
  directories(path.dirname(file), true); const temporary = path.join(path.dirname(file), `.method-${randomUUID()}.tmp`), frozen = write(temporary, raw, 0o600); let registered = false
  try {
    assertCurrent()
    try { linkSync(temporary, file); registered = true } catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new MethodPackageError("method_conflict"); throw e }
    unlinkSync(temporary); assertCurrent(); const actual = stable(file, FILE_BYTES, 0o600); need(actual.sha256 === frozen.sha256, "method_changed")
  } catch (e) {
    if (registered) { const current = optional(file); if (current && current.dev + ":" + current.ino === frozen.stamp.split(":").slice(0, 2).join(":")) unlinkSync(file) }
    throw e
  } finally { if (optional(temporary)) unlinkSync(temporary) }
}
function copyVersion(parent: string, destination: string, record: MethodPackageVersion, assets: Map<string, Frozen>, mode: number, assertCurrent: () => void) {
  directories(parent, true); const temporary = path.join(parent, `.method-${randomUUID()}.tmp`); mkdirSync(temporary, { mode: 0o700 })
  for (const ref of record.draft.files) { const file = path.join(temporary, ref.path); directories(path.dirname(file), true); write(file, assets.get(ref.path)!.raw, mode) }
  write(path.join(temporary, "manifest.json"), document(record), mode); snapshotDirectory(temporary, record, mode).assertCurrent(); assertCurrent()
  try { renameSync(temporary, destination) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST" && (e as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw e }
  const snapshot = snapshotDirectory(destination, record, mode); assertCurrent(); return snapshot
}
export function saveMethodVersion(w: Workspace, request: MethodPackageSaveRequest): MethodPackageVersion {
  return guard(() => {
    fields(request, "draftPath expectedDraftSHA256 packageId expectedRevision expectedContentHash"); need(count(request.expectedRevision))
    need(request.packageId === null ? request.expectedRevision === 0 && request.expectedContentHash === null : uuid(request.packageId) && request.expectedRevision > 0 && digest(request.expectedContentHash))
    const source = sourceDraft(w, { draftPath: request.draftPath, expectedDraftSHA256: request.expectedDraftSHA256 }), id = request.packageId ?? randomUUID(), h = history(id), head = h.records.at(-1)
    need((head?.revision ?? 0) === request.expectedRevision && (head?.contentHash ?? null) === request.expectedContentHash, "method_conflict")
    const previous = h.records.find(v => v.contentHash === source.contentHash)
    if (previous) { snapshotVersion(id, previous.contentHash).assertCurrent(); recheck(source.pins); h.assertCurrent(); return previous }
    need(h.records.length < MAX_ITEMS, "method_limit")
    if (request.packageId === null) need(listMethodPackages().length < MAX_ITEMS, "method_limit")
    let record: MethodPackageVersion = { schema: "killstata_method_package", version: 1, packageId: id, revision: (head?.revision ?? 0) + 1, contentHash: source.contentHash, createdAt: Date.now(), draft: source.draft }
    const versionParent = path.join(h.directory, "versions"), destination = path.join(versionParent, record.contentHash), assets = new Map(record.draft.files.map(ref => [ref.path, source.pins.get(path.join(path.dirname(path.join(w.outputs, request.draftPath)), ref.path))!]))
    const assertSource = () => recheck(source.pins)
    let saved: ReturnType<typeof snapshotDirectory>
    if (optional(destination)) {
      const existing = storedVersion(stable(path.join(destination, "manifest.json"), FILE_BYTES, 0o600).raw)
      need(existing.packageId === id && existing.revision === record.revision && existing.contentHash === record.contentHash && same(existing.draft, record.draft), "method_conflict")
      record = existing; saved = snapshotDirectory(destination, record, 0o600)
    }
    else saved = copyVersion(versionParent, destination, record, assets, 0o600, assertSource)
    assertSource(); saved.assertCurrent(); h.assertCurrent()
    const headRevision = head?.revision ?? 0
    let registered = false
    publish(path.join(h.revisions, record.revision + ".json"), document(record), () => {
      assertSource(); saved.assertCurrent(); h.assertRecords()
      const actual = revisionNames(h.revisions, MAX_ITEMS), expected = Array.from({ length: headRevision + (registered ? 1 : 0) }, (_, i) => i + 1)
      need(same(actual, expected), "method_conflict"); registered = true
    })
    return record
  })
}
export function listMethodPackages(): MethodPackageSummary[] {
  return guard(() => {
    const directory = store(); if (!optional(directory)) return []; directories(directory); const summaries: MethodPackageSummary[] = []
    for (const id of readdirSync(directory).sort()) {
      need(uuid(id), "method_unavailable"); directories(path.join(directory, id)); const h = history(id), record = h.records.at(-1); if (!record) continue
      snapshotVersion(id, record.contentHash).assertCurrent(); summaries.push({ packageId: id, revision: record.revision, contentHash: record.contentHash, name: record.draft.name, description: record.draft.description, tags: record.draft.tags, qualification: methodQualification(record.packageId, record.contentHash) }); need(summaries.length <= MAX_ITEMS, "method_limit")
    }
    return summaries
  })
}
export function listMethodVersions(packageId: string): MethodPackageVersion[] {
  return guard(() => { const h = history(packageId); need(h.records.length > 0, "method_missing"); const result = h.records.map(v => snapshotVersion(packageId, v.contentHash).record); h.assertCurrent(); return result })
}
export function deleteMethodPackage(packageId: string): { ok: true; packageId: string } {
  return guard(() => {
    need(uuid(packageId), "method_invalid")
    const root = store()
    need(optional(root), "method_missing")
    const target = exactPath(root, packageId)
    directories(target)
    safeRmSync(target, { recursive: true, force: true })
    return { ok: true as const, packageId }
  })
}
export function readMethodVersion(packageId: string, hash: string): MethodPackageVersion { return guard(() => snapshotVersion(packageId, hash).record) }
export function readMethodAsset(packageId: string, hash: string, assetPath: string): string {
  return guard(() => { const name = relative(assetPath, true), snapshot = snapshotVersion(packageId, hash), frozen = snapshot.assets.get(name); need(frozen, "method_missing"); const result = utf8(frozen.raw); snapshot.assertCurrent(); return result })
}
/** 全文预览和下载共用同一确定字节；不带研究身份、选择或资格记录。 */
export function prepareMethodPackageShare(packageId: string, hash: string) {
  return guard(() => {
    const snapshot = snapshotVersion(packageId, hash)
    const bundle: SharedMethodBundle = { schema: "killstata_shared_method", version: 1, draft: snapshot.record.draft,
      files: snapshot.record.draft.files.map(ref => ({ path: ref.path, content: utf8(snapshot.assets.get(ref.path)!.raw) })) }
    const raw = document(bundle)
    need(raw.length <= 6 * 1024 * 1024, "method_limit"); snapshot.assertCurrent()
    return { bundle, raw, sha256: sha(raw), bytes: raw.length, filename: `killstata-method-${hash.slice(0, 12)}.json` }
  })
}
function packageRefs(raw: any): MethodPackageSelection["packages"] {
  need(Array.isArray(raw)); need(raw.length <= 20, "method_limit"); const seen = new Set<string>()
  return raw.map(v => { fields(v, "packageId contentHash"); need(uuid(v.packageId) && digest(v.contentHash) && !seen.has(v.packageId)); seen.add(v.packageId); return { packageId: v.packageId, contentHash: v.contentHash } }).sort((a, b) => a.packageId < b.packageId ? -1 : a.packageId > b.packageId ? 1 : 0)
}
const FORBIDDEN_OVERRIDE_KEYS = new Set(["__proto__", "constructor", "prototype", "approved", "command", "qualification", "grantsExecution", "shellAllowed", "exec", "entrypoint", "run", "script"])
function sanitizeParameterOverrides(raw: unknown): Record<string, MethodScalar> | undefined {
  if (raw === undefined) return undefined
  need(object(raw))
  const keys = Object.keys(raw).sort()
  need(keys.length <= 32, "method_limit")
  const out: Record<string, MethodScalar> = {}
  for (const k of keys) {
    need(!FORBIDDEN_OVERRIDE_KEYS.has(k) && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(k))
    const val = raw[k]
    if (typeof val === "string") {
      need(Buffer.byteLength(val) <= 256 && !val.includes("\0") && !hasSecretAssignment(val))
      privateLiteral(val)
      out[k] = val
    } else if (typeof val === "number") {
      need(Number.isFinite(val))
      out[k] = val
    } else if (typeof val === "boolean") {
      out[k] = val
    } else {
      throw new MethodPackageError("method_invalid")
    }
  }
  return Object.keys(out).length ? out : undefined
}

function selection(w: Workspace) {
  const scope = workspace(w), parent = path.join(w.codexHome, "harness-methods"); if (optional(parent)) exactPath(w.codexHome, "harness-methods")
  const directory = path.join(parent, "revisions"); if (optional(directory)) exactPath(parent, "revisions")
  const numbers = revisionNames(directory), revision = numbers.at(-1) ?? 0
  let value: MethodPackageSelection = { schema: "killstata_method_selection", version: 1, workspaceId: scope.id, revision: 0, updatedAt: null, packages: [] }
  if (revision > 0) {
    try {
      const file = path.join(directory, revision + ".json"), frozen = stable(file, DRAFT_BYTES, 0o600), raw = fieldsWithOptional(json(frozen.raw), ["schema", "version", "workspaceId", "revision", "updatedAt", "packages"], ["parameterOverrides", "grantsExecution"])
      need(raw.schema === "killstata_method_selection" && raw.version === 1 && raw.workspaceId === scope.id && raw.revision === revision && count(raw.updatedAt))
      const parameterOverrides = raw.parameterOverrides !== undefined ? sanitizeParameterOverrides(raw.parameterOverrides) : undefined
      value = {
        schema: "killstata_method_selection",
        version: 1,
        workspaceId: scope.id,
        revision,
        updatedAt: raw.updatedAt,
        packages: packageRefs(raw.packages),
        ...(parameterOverrides ? { parameterOverrides } : {}),
        ...(raw.grantsExecution !== undefined ? (need(raw.grantsExecution === false), { grantsExecution: false as const }) : {}),
      }
      need(frozen.raw.equals(document(value))); scope.pins.set(file, frozen)
    } catch { throw new MethodPackageError("method_unavailable") }
  }
  return { value, directory, assertRecords() { recheck(scope.pins) }, assertCurrent() { recheck(scope.pins); need(same(numbers, revisionNames(directory)), "method_changed") } }
}
export function readMethodSelection(w: Workspace): MethodPackageSelection { return guard(() => { const current = selection(w); current.assertCurrent(); return current.value }) }
/** 仅用于状态与 DynamicHarness 只读遥测的 fail-safe 读取；损坏版本返回空列表而不污染 /method-packages/selection 的 fail-closed 契约。 */
export function readActiveMethodRecipesBestEffort(w: Workspace): Array<{
  packageId: string
  contentHash: string
  name: string
  tags: string[]
  parameterOverrides?: Record<string, MethodScalar>
  grantsExecution: false
}> {
  try {
    const sel = readMethodSelection(w)
    const out: Array<{
      packageId: string
      contentHash: string
      name: string
      tags: string[]
      parameterOverrides?: Record<string, MethodScalar>
      grantsExecution: false
    }> = []
    for (const ref of sel.packages) {
      try {
        const ver = readMethodVersion(ref.packageId, ref.contentHash)
        out.push({
          packageId: ver.packageId,
          contentHash: ver.contentHash,
          name: ver.draft.name,
          tags: [...ver.draft.tags],
          ...(sel.parameterOverrides ? { parameterOverrides: { ...sel.parameterOverrides } } : {}),
          grantsExecution: false,
        })
      } catch {
        // 单个缺失或损坏的方法版本不影响其余或状态接口
      }
    }
    return out
  } catch {
    return []
  }
}
export function selectMethodVersions(w: Workspace, request: MethodPackageSelectionRequest): MethodPackageSelection {
  return guard(() => {
    fieldsWithOptional(request, ["expectedRevision", "packages"], ["parameterOverrides"]); need(count(request.expectedRevision)); const packages = packageRefs(request.packages), current = selection(w)
    need(request.expectedRevision === current.value.revision, "method_conflict"); need(count(current.value.revision + 1), "method_limit")
    const parameterOverrides = sanitizeParameterOverrides(request.parameterOverrides)
    const snapshots = packages.map(ref => snapshotVersion(ref.packageId, ref.contentHash))
    const value: MethodPackageSelection = {
      schema: "killstata_method_selection",
      version: 1,
      workspaceId: current.value.workspaceId,
      revision: current.value.revision + 1,
      updatedAt: Date.now(),
      packages,
      ...(parameterOverrides ? { parameterOverrides, grantsExecution: false as const } : {}),
    }
    let registered = false
    publish(path.join(current.directory, value.revision + ".json"), document(value), () => {
      current.assertRecords(); for (const snapshot of snapshots) snapshot.assertCurrent()
      const actual = selection(w); need(actual.value.revision === (registered ? value.revision : current.value.revision), "method_conflict"); need(registered ? same(actual.value, value) : same(actual.value, current.value), "method_conflict"); registered = true
    })
    return value
  })
}
export function materializeMethodVersion(w: Workspace, request: { packageId: string; contentHash: string; selectionRevision: number }): MethodMaterialization {
  return guard(() => {
    fields(request, "packageId contentHash selectionRevision"); need(uuid(request.packageId) && digest(request.contentHash) && count(request.selectionRevision))
    const current = selection(w); need(current.value.revision === request.selectionRevision, "method_changed"); need(current.value.packages.some(v => v.packageId === request.packageId && v.contentHash === request.contentHash), "method_not_applicable")
    const snapshot = snapshotVersion(request.packageId, request.contentHash), directory = `inputs/.ks-methods/${request.packageId}/${request.contentHash}`, destination = path.join(w.root, directory)
    const assertCurrent = () => { current.assertCurrent(); snapshot.assertCurrent(); need(same(selection(w).value, current.value), "method_changed") }
    let copied: ReturnType<typeof snapshotDirectory>
    if (optional(destination)) copied = snapshotDirectory(exactPath(w.inputs, `.ks-methods/${request.packageId}/${request.contentHash}`), snapshot.record, 0o444)
    else { directories(w.inputs); copied = copyVersion(path.dirname(destination), destination, snapshot.record, snapshot.assets, 0o444, assertCurrent) }
    assertCurrent(); copied.assertCurrent()
    return { schema: "killstata_method_materialization", version: 1, workspaceId: current.value.workspaceId, packageId: request.packageId, contentHash: request.contentHash, selectionRevision: request.selectionRevision, directory, manifest: directory + "/manifest.json", entrypoint: directory + "/" + snapshot.record.draft.entrypoint, files: snapshot.record.draft.files, qualification: methodQualification(snapshot.record.packageId, snapshot.record.contentHash), grantsExecution: false }
  })
}
/** 从已交付研究确定性生成脱敏方法草稿；不执行包内代码，不保存、不启用、不授执行权。 */
export function scaffoldMethodDraft(w: WorkspacePaths, request: MethodScaffoldRequest): MethodDraftScaffoldResult {
  return scaffoldMethodDraftWith({ parseMethodDraft, previewMethodDraft }, w, request)
}