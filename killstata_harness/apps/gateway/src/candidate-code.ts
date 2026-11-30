// 候选代码只固定字节；快照不执行代码、不签发批准或实际样本来源。
import { createHash } from "node:crypto"
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, unlinkSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import type { ExecutionCodeRef } from "../../../packages/contract/src/execution-plan"
import { finalizeFileMode, isSecureFileStat, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_FLAGS, safeFchmodSync } from "./lib/file-safety"
import { paths } from "./config"
import { parseExecutionCodeRef } from "./execution-plan"
import { parseMethodDraft, readMethodAsset, readMethodSelection, readMethodVersion } from "./method-packages"
import type { WorkspacePaths } from "./workspaces"

type Asset = { path: string; sha256: string; bytes: number }
export type CandidateCodePrepared = { schema: "killstata_candidate_code_snapshot"; version: 1; workspaceId: string; preparedRunId: string; codeRef: ExecutionCodeRef; entrypoint: string; files: Asset[]; digest: string }
type Code = "candidate_invalid" | "candidate_exists" | "candidate_changed" | "candidate_io"
export class CandidateCodeError extends Error {
  constructor(readonly code: Code) { super(({ candidate_invalid: "候选代码引用或快照无效。", candidate_exists: "候选代码快照已存在，不能覆盖。", candidate_changed: "候选代码、启用选择或只读快照已变化。", candidate_io: "候选代码快照无法稳定读写。" })[code]) }
}
const FILE = 512 * 1024, TOTAL = 2 * 1024 * 1024, SHA = /^[a-f0-9]{64}$/, UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
function need(value: unknown, code: Code = "candidate_invalid"): asserts value { if (!value) throw new CandidateCodeError(code) }
function guard<T>(run: () => T, code: Code = "candidate_io"): T { try { return run() } catch (error) { if (error instanceof CandidateCodeError) throw error; throw new CandidateCodeError(code) } }
const object = (v: any): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
const count = (v: any) => Number.isSafeInteger(v) && v >= 0
const hash = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : object(v) ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b)
const document = (v: unknown) => Buffer.from(canonical(v) + "\n")
const fold = (s: string) => s.normalize("NFKC").toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ")
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mode, s.mtimeMs, s.ctimeMs, s.nlink].join(":")
function fields(v: any, names: string) { need(object(v) && same(Object.keys(v).sort(), names.split(" ").sort())); return v }
function optional(file: string) { try { return lstatSync(file) } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e } }
function directories(directory: string, missing = false) {
  need(path.isAbsolute(directory) && path.resolve(directory) === directory && !/[\x00-\x1f\x7f]/.test(directory)); let current = path.parse(directory).root; const ids: string[] = []
  for (const part of ["", ...directory.slice(current.length).split(path.sep).filter(Boolean)]) {
    if (part) { const aliases = readdirSync(current).filter(v => fold(v) === fold(part)); if (!aliases.length && missing) return JSON.stringify(ids); need(aliases.length === 1 && aliases[0] === part); current = path.join(current, part) }
    const s = lstatSync(current); need(s.isDirectory() && !s.isSymbolicLink()); ids.push(current + "\0" + s.dev + ":" + s.ino)
  }
  return JSON.stringify(ids)
}
function stable(file: string, mode: number | null = null) {
  const parents = directories(path.dirname(file)), aliases = readdirSync(path.dirname(file)).filter(v => fold(v) === fold(path.basename(file))), before = lstatSync(file)
  need(aliases.length === 1 && aliases[0] === path.basename(file) && isSecureFileStat(before, mode) && count(before.size) && before.size <= FILE)
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(before) === stamp(fstatSync(fd)), "candidate_changed"); const raw = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < raw.length && (n = readSync(fd, raw, length, raw.length - length, length)) > 0) length += n
    need(length === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && parents === directories(path.dirname(file)), "candidate_changed")
    const bytes = raw.subarray(0, length); return { raw: bytes, sha256: hash(bytes), bytes: length, stamp: stamp(before), parents, mode }
  } finally { closeSync(fd) }
}
type Frozen = ReturnType<typeof stable>
type Pins = Map<string, Frozen>
function recheck(pins: Pins) { for (const [file, before] of pins) { const after = stable(file, before.mode); need(before.stamp === after.stamp && before.parents === after.parents && before.sha256 === after.sha256 && before.bytes === after.bytes, "candidate_changed") } }
const json = (raw: Buffer): any => JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw))
function reference(raw: unknown) { return guard(() => parseExecutionCodeRef(raw), "candidate_invalid") }
function location(w: WorkspacePaths, id: string) {
  need(object(w) && typeof w.root === "string" && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && UUID.test(path.basename(w.root)) && typeof id === "string" && UUID.test(id))
  for (const name of ["inputs", "outputs", "deliveries", "repro"] as const) need(w[name] === path.join(w.root, name))
  need(w.codexHome === path.join(w.root, "codex-home")); for (const dir of [w.inputs, w.outputs, w.codexHome]) directories(dir)
  const directory = path.join(w.inputs, ".ks-managed", id, "candidate-code"), file = path.join(w.codexHome, "harness-runs", id, "candidate-code.json")
  directories(path.dirname(directory), true); directories(path.dirname(file), true); return { directory, file }
}
function tree(root: string, files: string[], mode: number) {
  const leaves = new Set(files), folders = new Set<string>(), identities: string[] = []
  for (const name of leaves) { let parent = path.posix.dirname(name); while (parent !== ".") { folders.add(parent); parent = path.posix.dirname(parent) } }
  const walk = (directory: string, prefix: string) => {
    identities.push(prefix + directories(directory))
    for (const name of readdirSync(directory).sort()) { const rel = prefix + name, stat = lstatSync(path.join(directory, name)); if (stat.isDirectory() && !stat.isSymbolicLink()) { need(folders.delete(rel)); walk(path.join(directory, name), rel + "/") } else need(isSecureFileStat(stat, mode) && leaves.delete(rel)) }
  }
  walk(root, ""); need(!leaves.size && !folders.size); return canonical(identities)
}
function packageRecord(raw: Buffer, ref: Extract<ExecutionCodeRef, { kind: "method_package" }>) {
  const value = fields(json(raw), "schema version packageId revision contentHash createdAt draft"), draft = parseMethodDraft(Buffer.from(JSON.stringify(value.draft)))
  need(value.schema === "killstata_method_package" && value.version === 1 && value.packageId === ref.packageId && value.contentHash === ref.contentHash && count(value.revision) && value.revision > 0 && count(value.createdAt) && hash("KillStata.method-package.v1\0" + canonical(draft)) === ref.contentHash)
  return { schema: "killstata_method_package", version: 1, packageId: value.packageId, revision: value.revision, contentHash: value.contentHash, createdAt: value.createdAt, draft }
}
function source(w: WorkspacePaths, ref: ExecutionCodeRef) {
  const pins: Pins = new Map(), assets = new Map<string, Buffer>(), dataRoot = paths.data
  const remember = (file: string, mode: number | null = null) => { const value = stable(file, mode); pins.set(file, value); return value }
  if (ref.kind === "workspace_python") {
    const actual = remember(path.join(w.outputs, ref.path)); need(actual.sha256 === ref.sha256 && actual.bytes === ref.bytes, "candidate_changed"); new TextDecoder("utf-8", { fatal: true }).decode(actual.raw); assets.set("assets/" + ref.path, actual.raw)
    return { assets, entrypoint: "assets/" + ref.path, check: () => recheck(pins) }
  }
  const selection = readMethodSelection(w); need(selection.revision === ref.selectionRevision && selection.packages.some(v => v.packageId === ref.packageId && v.contentHash === ref.contentHash), "candidate_changed")
  const record = readMethodVersion(ref.packageId, ref.contentHash), root = path.join(dataRoot, "method-packages", ref.packageId, "versions", ref.contentHash)
  const expected = ["manifest.json", ...record.draft.files.map(v => v.path)], identity = tree(root, expected, 0o600), manifest = remember(path.join(root, "manifest.json"), 0o600)
  need(same(packageRecord(manifest.raw, ref), record)); assets.set("package-manifest.json", document(record))
  for (const item of record.draft.files) { const actual = remember(path.join(root, item.path), 0o600); need(actual.sha256 === item.sha256 && actual.bytes === item.bytes && actual.raw.equals(Buffer.from(readMethodAsset(ref.packageId, ref.contentHash, item.path))), "candidate_changed"); assets.set("assets/" + item.path, actual.raw) }
  const check = () => { need(paths.data === dataRoot && same(readMethodSelection(w), selection) && same(readMethodVersion(ref.packageId, ref.contentHash), record), "candidate_changed"); recheck(pins); need(tree(root, expected, 0o600) === identity, "candidate_changed") }
  check(); return { assets, entrypoint: "assets/" + record.draft.entrypoint, check }
}
const inventory = (assets: Map<string, Buffer>): Asset[] => [...assets].map(([path, raw]) => ({ path, sha256: hash(raw), bytes: raw.length })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
function prepared(w: WorkspacePaths, id: string, ref: ExecutionCodeRef, entrypoint: string, files: Asset[]): CandidateCodePrepared {
  const value = { schema: "killstata_candidate_code_snapshot" as const, version: 1 as const, workspaceId: path.basename(w.root), preparedRunId: id, codeRef: ref, entrypoint, files }
  return { ...value, digest: hash("KillStata.candidate-code.v1\0" + canonical(value)) }
}
function write(file: string, raw: Buffer, mode: number) {
  const ensure = (directory: string): void => { if (!optional(directory)) { ensure(path.dirname(directory)); mkdirSync(directory, { mode: 0o700 }) }; directories(directory) }
  ensure(path.dirname(file))
  const fd = openSync(file, SAFE_WRITE_EXCL_FLAGS, mode)
  try { writeFileSync(fd, raw); safeFchmodSync(fd, mode); fsyncSync(fd) } finally { closeSync(fd) }
  finalizeFileMode(file, mode)
  const actual = stable(file, mode); need(actual.raw.equals(raw), "candidate_changed"); return actual
}

export function captureCandidateCode(w: WorkspacePaths, id: string, rawRef: ExecutionCodeRef): CandidateCodePrepared {
  return guard(() => {
    const ref = reference(rawRef), loc = location(w, id); need(!optional(loc.directory) && !optional(loc.file), "candidate_exists")
    directories(path.dirname(loc.directory)); directories(path.dirname(loc.file))
    const original = source(w, ref), value = prepared(w, id, ref, original.entrypoint, inventory(original.assets)), pins: Pins = new Map()
    original.check(); mkdirSync(loc.directory, { mode: 0o700 })
    for (const [name, raw] of original.assets) { const file = path.join(loc.directory, name); pins.set(file, write(file, raw, 0o444)) }
    const manifest = path.join(loc.directory, "manifest.json"), raw = document(value); pins.set(manifest, write(manifest, raw, 0o444))
    const expected = ["manifest.json", ...value.files.map(v => v.path)], identity = tree(loc.directory, expected, 0o444)
    const check = () => { original.check(); recheck(pins); need(tree(loc.directory, expected, 0o444) === identity, "candidate_changed") }
    check(); const saved = write(loc.file, raw, 0o600); pins.set(loc.file, saved)
    try { check(); return value } catch (error) { const current = optional(loc.file); if (current && [current.dev, current.ino].join(":") === saved.stamp.split(":").slice(0, 2).join(":")) unlinkSync(loc.file); throw error }
  })
}
export function readCandidateCode(w: WorkspacePaths, id: string): CandidateCodePrepared | null {
  return guard(() => {
    const loc = location(w, id), dir = optional(loc.directory), file = optional(loc.file); if (!dir && !file) return null
    need(dir && file); const saved = stable(loc.file, 0o600), declared = fields(json(saved.raw), "schema version workspaceId preparedRunId codeRef entrypoint files digest"), ref = reference(declared.codeRef)
    let entrypoint: string, files: Asset[]
    if (ref.kind === "workspace_python") { entrypoint = "assets/" + ref.path; files = [{ path: entrypoint, sha256: ref.sha256, bytes: ref.bytes }] }
    else {
      const manifest = stable(path.join(loc.directory, "package-manifest.json"), 0o444), record = packageRecord(manifest.raw, ref)
      need(manifest.raw.equals(document(record))); entrypoint = "assets/" + record.draft.entrypoint
      files = [...record.draft.files.map(v => ({ ...v, path: "assets/" + v.path })), { path: "package-manifest.json", sha256: manifest.sha256, bytes: manifest.bytes }].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    }
    const value = prepared(w, id, ref, entrypoint, files); need(same(declared, value) && saved.raw.equals(document(value)) && SHA.test(declared.digest))
    need(files.length <= 33 && files.every(v => v.bytes <= FILE) && files.reduce((sum, v) => sum + v.bytes, 0) <= TOTAL + FILE)
    const expected = ["manifest.json", ...files.map(v => v.path)], identity = tree(loc.directory, expected, 0o444), pins: Pins = new Map([[loc.file, saved]])
    for (const item of [{ path: "manifest.json", sha256: saved.sha256, bytes: saved.bytes }, ...files]) { const full = path.join(loc.directory, item.path), actual = stable(full, 0o444); need(actual.sha256 === item.sha256 && actual.bytes === item.bytes); pins.set(full, actual) }
    recheck(pins); need(tree(loc.directory, expected, 0o444) === identity); return value
  })
}
export function assertCandidateCodeCurrent(w: WorkspacePaths, id: string, rawRef?: ExecutionCodeRef): CandidateCodePrepared | null {
  return guard(() => {
    const value = readCandidateCode(w, id)
    if (rawRef === undefined) { need(value === null, "candidate_changed"); return null }
    const ref = reference(rawRef); need(value && same(value.codeRef, ref), "candidate_changed")
    const current = source(w, ref); need(same(prepared(w, id, ref, current.entrypoint, inventory(current.assets)), value), "candidate_changed"); current.check()
    need(same(readCandidateCode(w, id), value), "candidate_changed"); return value
  }, "candidate_changed")
}
