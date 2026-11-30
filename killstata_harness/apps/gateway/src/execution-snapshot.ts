// 产品字节快照；不认证来源、不修改研究状态，也不自动采用仓库新版本。
import { createHash } from "node:crypto"
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { hasExpectedFileMode, isSecureFileStat, SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"

export const MAX_PRODUCT_FILES = 512, MAX_PRODUCT_FILE_BYTES = 1024 * 1024, MAX_PRODUCT_TOTAL_BYTES = 8 * 1024 * 1024
const MAX_MANIFEST_BYTES = 256 * 1024, MAX_DEPTH = 20, MANIFEST = "manifest.json"
export type ProductSnapshotSources = { baseInstructions: string; compactPrompt: string; skills: string }
export type ProductSkillSelection = { kind: "none" } | { kind: "static" } | { kind: "retrieved"; names: string[] }
export type ProductSnapshotRef = { directory: string; expectedDigest: string }
export type ProductSkillRetrieval = {
  ruleVersion: "metadata_idf@1"; sourceProductDigest: string; querySHA256: string; names: string[]
  fallback: null | "empty_library" | "metadata_unsupported" | "no_match" | "broad_match"
}
type Asset = { sha256: string; bytes: number; mode: number }
type Manifest = { schema: "killstata_product_snapshot"; version: 1; digest: string; files: Record<string, Asset> }
export type ProductSnapshot = Manifest & { directory: string; baseInstructions: string; compactPrompt: string }
export class ExecutionSnapshotError extends Error {
  constructor(readonly code: "snapshot_invalid" | "snapshot_exists" | "snapshot_changed" | "snapshot_limit" | "snapshot_io") {
    super(({ snapshot_invalid: "产品快照格式或路径无效。", snapshot_exists: "产品快照目标已存在，不能覆盖。", snapshot_changed: "产品快照源在读取或复制期间发生变化。", snapshot_limit: "产品快照超过文件数量或大小限制。", snapshot_io: "产品快照无法读取或写入。" })[code])
  }
}
type Captured = { files: Record<string, Asset>; contents: Map<string, Buffer> }
const invalid = () => { throw new ExecutionSnapshotError("snapshot_invalid") }
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")
const digest = (files: Record<string, Asset>) => hash("KillStata.product-snapshot.v1\0" + JSON.stringify(files))
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const keys = (v: Record<string, unknown>, fields: string[]) => Object.keys(v).length === fields.length && fields.every(k => Object.hasOwn(v, k))
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
function absolute(value: unknown): string {
  if (typeof value !== "string" || !value || !path.isAbsolute(value) || path.resolve(value) !== value || /[\0\r\n]/.test(value)) invalid()
  return value as string
}
function directories(directory: string) {
  let current = path.parse(directory).root
  for (const segment of directory.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    const stat = lstatSync(current)
    if (!stat.isDirectory() || stat.isSymbolicLink()) invalid()
  }
}
function relative(value: unknown): string {
  if (typeof value !== "string" || !value || Buffer.byteLength(value) > 4096 || /[\\:\x00-\x1f\x7f]/.test(value) || Buffer.from(value).toString("utf8") !== value || value.split("/").some(s => !s || s === "." || s === "..")) invalid()
  return value as string
}
function bytes(file: string, maximum = MAX_PRODUCT_FILE_BYTES) {
  directories(path.dirname(file))
  const expected = lstatSync(file)
  if (!expected.isFile() || expected.isSymbolicLink()) invalid()
  if (expected.size > maximum) throw new ExecutionSnapshotError("snapshot_limit")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    const before = fstatSync(fd)
    if (!before.isFile() || stamp(before) !== stamp(expected)) throw new ExecutionSnapshotError("snapshot_changed")
    const buffer = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, length)) > 0) length += n
    if (length !== before.size || stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(lstatSync(file))) throw new ExecutionSnapshotError("snapshot_changed")
    return { content: buffer.subarray(0, length), mode: 0o644 | (before.mode & 0o111) }
  } finally { closeSync(fd) }
}
function text(content: Buffer) {
  const value = new TextDecoder("utf-8", { fatal: true }).decode(content)
  if (!value || value.includes("\0")) invalid()
  return value
}
function listing(root: string, prefix = "", depth = 0): string[] {
  if (depth > MAX_DEPTH) throw new ExecutionSnapshotError("snapshot_limit")
  directories(root)
  const files: string[] = []
  for (const name of readdirSync(root).sort()) {
    const rel = relative(prefix ? `${prefix}/${name}` : name), full = path.join(root, name), stat = lstatSync(full)
    if (stat.isSymbolicLink()) invalid()
    if (stat.isDirectory()) files.push(...listing(full, rel, depth + 1))
    else if (stat.isFile()) files.push(rel)
    else invalid()
    if (files.length > MAX_PRODUCT_FILES + 1) throw new ExecutionSnapshotError("snapshot_limit")
  }
  return files
}
function collect(inputs: [string, string][]): Captured {
  const files: Record<string, Asset> = {}, contents = new Map<string, Buffer>(), names = new Set<string>(); let total = 0
  if (inputs.length > MAX_PRODUCT_FILES) throw new ExecutionSnapshotError("snapshot_limit")
  for (const [name, file] of inputs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    relative(name); const canonical = name.normalize("NFC").toLowerCase()
    if (names.has(canonical)) invalid(); names.add(canonical)
    const item = bytes(file), mode = name.startsWith("skills/") ? item.mode : 0o644
    if (name === "base-instructions.md" || name === "compact-prompt.md" || name.endsWith("/SKILL.md")) text(item.content)
    total += item.content.length
    if (total > MAX_PRODUCT_TOTAL_BYTES) throw new ExecutionSnapshotError("snapshot_limit")
    files[name] = { sha256: hash(item.content), bytes: item.content.length, mode }; contents.set(name, item.content)
  }
  return { files, contents }
}
function skillSelection(value: unknown): ProductSkillSelection {
  if (value === undefined) return { kind: "static" }
  if (!object(value)) return invalid()
  const kind = value.kind
  if (kind === "none" || kind === "static") {
    if (!keys(value, ["kind"])) invalid()
    return { kind }
  }
  if (kind !== "retrieved" || !keys(value, ["kind", "names"])) return invalid()
  const providedNames = value.names
  if (!Array.isArray(providedNames)) return invalid()
  if (providedNames.length > MAX_PRODUCT_FILES) throw new ExecutionSnapshotError("snapshot_limit")
  const names = Array.from(providedNames, (name: unknown) => {
    if (typeof name !== "string" || !/^[A-Za-z0-9_-]+$/.test(name)) invalid()
    return relative(name)
  }).sort()
  if (new Set(names.map((name: string) => name.toLowerCase())).size !== names.length) invalid()
  return { kind: "retrieved", names }
}
function sources(value: ProductSnapshotSources, selection: ProductSkillSelection): Captured {
  if (!object(value) || !keys(value, ["baseInstructions", "compactPrompt", "skills"])) invalid()
  const base = absolute(value.baseInstructions), compact = absolute(value.compactPrompt), skills = absolute(value.skills)
  const files: [string, string][] = [["base-instructions.md", base], ["compact-prompt.md", compact]]
  if (selection.kind === "none" || selection.kind === "retrieved" && !selection.names.length) return collect(files)
  directories(skills)
  const available = readdirSync(skills).sort(), names = selection.kind === "retrieved" ? selection.names : available
  for (const name of names) {
    if (selection.kind === "retrieved" && !available.includes(name)) invalid()
    relative(name); const directory = path.join(skills, name), stat = lstatSync(directory)
    if (stat.isSymbolicLink()) invalid()
    if (!stat.isDirectory()) { if (selection.kind === "retrieved" || !stat.isFile()) invalid(); continue }
    try { const marker = lstatSync(path.join(directory, "SKILL.md")); if (!marker.isFile() || marker.isSymbolicLink()) invalid() } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" && selection.kind === "static") continue; if ((error as NodeJS.ErrnoException).code === "ENOENT") invalid(); throw error }
    for (const file of listing(directory)) files.push([`skills/${name}/${file}`, path.join(directory, file)])
  }
  return collect(files)
}
function stored(directory: string): Captured {
  return collect(listing(directory).filter(name => name !== MANIFEST).map(name => [name, path.join(directory, name)]))
}
function manifest(raw: Buffer): Manifest {
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))
  if (!object(value) || !keys(value, ["schema", "version", "digest", "files"]) || value.schema !== "killstata_product_snapshot" || value.version !== 1 || typeof value.digest !== "string" || !/^[a-f0-9]{64}$/.test(value.digest) || !object(value.files)) invalid()
  const files: Record<string, Asset> = {}, names = Object.keys(value.files), canonical = new Set<string>(); let total = 0
  if (names.length < 2 || names.length > MAX_PRODUCT_FILES) throw new ExecutionSnapshotError("snapshot_limit")
  if (JSON.stringify(names) !== JSON.stringify([...names].sort())) invalid()
  for (const name of names) {
    relative(name); const key = name.normalize("NFC").toLowerCase(), item = value.files[name]
    if (canonical.has(key)) invalid(); canonical.add(key)
    if (name !== "base-instructions.md" && name !== "compact-prompt.md" && !/^skills\/[^/]+\/.+$/.test(name)) invalid()
    if (!object(item) || !keys(item, ["sha256", "bytes", "mode"]) || typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.sha256) || !Number.isSafeInteger(item.bytes) || item.bytes < 0 || !Number.isInteger(item.mode) || (item.mode & ~0o111) !== 0o644) invalid()
    if (item.bytes > MAX_PRODUCT_FILE_BYTES || (total += item.bytes) > MAX_PRODUCT_TOTAL_BYTES) throw new ExecutionSnapshotError("snapshot_limit")
    files[name] = { sha256: item.sha256, bytes: item.bytes, mode: item.mode }
  }
  if (!Object.hasOwn(files, "base-instructions.md") || !Object.hasOwn(files, "compact-prompt.md")) invalid()
  for (const name of names.filter(n => n.startsWith("skills/"))) if (!Object.hasOwn(files, `skills/${name.split("/")[1]}/SKILL.md`)) invalid()
  const result: Manifest = { schema: "killstata_product_snapshot", version: 1, digest: value.digest, files }
  // 仅接受本模块发布的规范JSON，重复键/别名拼写不能被JSON.parse静默折叠。
  if (JSON.stringify(result) + "\n" !== raw.toString("utf8") || result.digest !== digest(files)) invalid()
  return result
}
function result(directory: string, value: Manifest, captured: Captured): ProductSnapshot {
  return { ...value, directory, baseInstructions: text(captured.contents.get("base-instructions.md")!), compactPrompt: text(captured.contents.get("compact-prompt.md")!) }
}
function failure(error: unknown): never {
  if (error instanceof ExecutionSnapshotError) throw error
  throw new ExecutionSnapshotError("snapshot_io")
}

/** 独占新目录；全部校验完成后最后发布manifest，失败保留本次不完整目录。 */
export function captureProductSnapshot(destination: string, input: ProductSnapshotSources, selection?: ProductSkillSelection): ProductSnapshot {
  try {
    const chosen = skillSelection(selection), directory = absolute(destination), captured = sources(input, chosen), skills = absolute(input.skills)
    if (directory === skills || directory.startsWith(skills + path.sep)) invalid()
    const value: Manifest = { schema: "killstata_product_snapshot", version: 1, digest: digest(captured.files), files: captured.files }, document = JSON.stringify(value) + "\n"
    if (Buffer.byteLength(document) > MAX_MANIFEST_BYTES) throw new ExecutionSnapshotError("snapshot_limit")
    directories(path.dirname(directory))
    try { lstatSync(directory); throw new ExecutionSnapshotError("snapshot_exists") } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
    try { mkdirSync(directory, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ExecutionSnapshotError("snapshot_exists"); throw error }
    for (const [name, content] of captured.contents) {
      const file = path.join(directory, name)
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); directories(path.dirname(file))
      writeFileSync(file, content, { flag: "wx", mode: captured.files[name]!.mode }); chmodSync(file, captured.files[name]!.mode)
    }
    if (JSON.stringify(stored(directory).files) !== JSON.stringify(captured.files) || JSON.stringify(sources(input, chosen).files) !== JSON.stringify(captured.files)) throw new ExecutionSnapshotError("snapshot_changed")
    writeFileSync(path.join(directory, MANIFEST), document, { flag: "wx", mode: 0o600 })
    return result(directory, value, captured)
  } catch (error) { return failure(error) }
}

/** 缺目录为legacy未知；存在但损坏的快照绝不借用live源或自动重建。 */
export function readProductSnapshot(destination: string): ProductSnapshot | null {
  try {
    const directory = absolute(destination)
    try { directories(directory) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error }
    const value = manifest(bytes(path.join(directory, MANIFEST), MAX_MANIFEST_BYTES).content), captured = stored(directory)
    if (JSON.stringify(value.files) !== JSON.stringify(captured.files)) invalid()
    return result(directory, value, captured)
  } catch (error) { return failure(error) }
}

/** 运行前复核完整 live 产品来源；只读，不创建快照或采用新版本。 */
export function assertProductSnapshotSources(ref: ProductSnapshotRef, input: ProductSnapshotSources): void {
  try {
    const directory = absolute(ref.directory), original = readProductSnapshot(directory)
    if (!original || original.digest !== ref.expectedDigest || JSON.stringify(sources(input, { kind: "static" }).files) !== JSON.stringify(original.files)
      || readProductSnapshot(directory)?.digest !== ref.expectedDigest) throw new ExecutionSnapshotError("snapshot_changed")
  } catch (error) { return failure(error) }
}

/** 仅克隆已验证的固定产品版本；不采用live源，不复制工作区权限或Native内部文件。 */
export function cloneProductSnapshot(destination: string, source: string, expectedDigest: string): ProductSnapshot {
  try {
    const directory = absolute(destination), parent = absolute(source)
    if (typeof expectedDigest !== "string" || !/^[a-f0-9]{64}$/.test(expectedDigest) || directory === parent || directory.startsWith(parent + path.sep) || parent.startsWith(directory + path.sep)) invalid()
    const original = readProductSnapshot(parent)
    if (!original || original.digest !== expectedDigest) throw new ExecutionSnapshotError("snapshot_invalid")
    directories(path.dirname(directory))
    // 现存祖先按inode核对，避免大小写不敏感文件系统上的路径别名绕过嵌套检查。
    const sourceIdentity = lstatSync(parent)
    for (let ancestor = path.dirname(directory);;) {
      const stat = lstatSync(ancestor)
      if (stat.dev === sourceIdentity.dev && stat.ino === sourceIdentity.ino) invalid()
      const next = path.dirname(ancestor); if (next === ancestor) break; ancestor = next
    }
    const sourceState = () => {
      const names = new Set([""])
      for (const file of listing(parent)) { const parts = file.split("/"); for (let i = 1; i <= parts.length; i++) names.add(parts.slice(0, i).join("/")) }
      return JSON.stringify([...names].sort().map(name => [name, stamp(lstatSync(path.join(parent, name)))]))
    }
    const before = sourceState(), captured = stored(parent)
    if (JSON.stringify(captured.files) !== JSON.stringify(original.files)) throw new ExecutionSnapshotError("snapshot_changed")
    const value: Manifest = { schema: original.schema, version: original.version, digest: original.digest, files: original.files }, document = JSON.stringify(value) + "\n"
    try { lstatSync(directory); throw new ExecutionSnapshotError("snapshot_exists") } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
    try { mkdirSync(directory, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ExecutionSnapshotError("snapshot_exists"); throw error }
    for (const [name, content] of captured.contents) {
      const file = path.join(directory, name), mode = captured.files[name]!.mode
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); directories(path.dirname(file))
      writeFileSync(file, content, { flag: "wx", mode }); chmodSync(file, mode)
    }
    if (JSON.stringify(stored(directory).files) !== JSON.stringify(original.files)) throw new ExecutionSnapshotError("snapshot_changed")
    for (const name of Object.keys(original.files)) {
      const stat = lstatSync(path.join(directory, name))
      if (!isSecureFileStat(stat, original.files[name]!.mode)) throw new ExecutionSnapshotError("snapshot_changed")
    }
    if (readProductSnapshot(parent)?.digest !== expectedDigest || sourceState() !== before) throw new ExecutionSnapshotError("snapshot_changed")
    writeFileSync(path.join(directory, MANIFEST), document, { flag: "wx", mode: 0o600 })
    return result(directory, value, captured)
  } catch (error) { return failure(error) }
}

function metadataScalar(raw: string): string | null {
  const value = raw.trim(); let parsed: unknown = value
  if (value.startsWith('"')) { try { parsed = JSON.parse(value) } catch { return null } }
  else if (value.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(value)) return null
    parsed = value.slice(1, -1).replace(/''/g, "'")
  } else if (/^(?:[\[\]{}&*!|>'"%@`#]|[?:-](?:\s|$))|:\s|\s#|["'\\]/.test(value) || /^(?:null|~|true|false|[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?)$/i.test(value)) return null
  return typeof parsed === "string" && parsed.length > 0 && !/[\x00-\x1f\x7f]/.test(parsed) ? parsed : null
}
function skillDescription(content: Buffer, name: string): string | null {
  const lines = text(content).split(/\r?\n/), end = lines.indexOf("---", 1), fields: Record<string, string> = {}
  if (lines[0] !== "---" || end < 0) return null
  for (const line of lines.slice(1, end)) {
    if (!line) continue
    const match = /^(name|description):[ \t]*(.*)$/.exec(line)
    if (!match || Object.hasOwn(fields, match[1]!)) return null
    const scalar = metadataScalar(match[2]!)
    if (scalar === null) return null
    fields[match[1]!] = scalar
  }
  return keys(fields, ["name", "description"]) && fields.name === name ? fields.description! : null
}
function retrievalTerms(value: string): Set<string> {
  const normalized = value.normalize("NFKC").toLowerCase(), terms = new Set(normalized.match(/[a-z0-9]+/g) ?? [])
  for (const run of normalized.match(/\p{Script=Han}+/gu) ?? []) {
    const characters = Array.from(run)
    for (let i = 1; i < characters.length; i++) terms.add(characters[i - 1]! + characters[i]!)
  }
  return terms
}

/** 列出产品快照中所有技能名（已排序）。 */
export function listSnapshotSkills(product: Pick<ProductSnapshot, "files">): string[] {
  return Object.keys(product.files)
    .filter(name => /^skills\/[^/]+\/SKILL\.md$/.test(name))
    .map(name => name.split("/")[1]!)
    .sort()
}

/** 只按冻结元数据确定名单；回退保全技能，不授予权限、研究资格或评测批准。 */
export function retrieveProductSkills(ref: ProductSnapshotRef, query: string): ProductSkillRetrieval {
  try {
    if (typeof query !== "string" || Buffer.byteLength(query) > 16 * 1024 || query.includes("\0") || Buffer.from(query).toString("utf8") !== query) invalid()
    if (!object(ref) || !keys(ref, ["directory", "expectedDigest"]) || typeof ref.expectedDigest !== "string" || !/^[a-f0-9]{64}$/.test(ref.expectedDigest)) invalid()
    const directory = absolute(ref.directory), expectedDigest = ref.expectedDigest, original = readProductSnapshot(directory)
    if (!original || original.digest !== expectedDigest) return invalid()
    const names = Object.keys(original.files).filter(name => /^skills\/[^/]+\/SKILL\.md$/.test(name)).map(name => name.split("/")[1]!).sort()
    if (names.some(name => !/^[A-Za-z0-9_-]+$/.test(name))) invalid()
    const common = new Set(["research-workflow", "data-check"]), documents: { name: string; terms: Set<string> }[] = []
    let unsupported = false
    for (const name of names) {
      const file = `skills/${name}/SKILL.md`, expected = original.files[file]!, actual = bytes(path.join(directory, file))
      if (actual.content.length !== expected.bytes || hash(actual.content) !== expected.sha256 || !hasExpectedFileMode(actual.mode, expected.mode)) throw new ExecutionSnapshotError("snapshot_changed")
      const description = skillDescription(actual.content, name)
      if (description === null) unsupported = true
      else if (!common.has(name)) documents.push({ name, terms: retrievalTerms(name + " " + description) })
    }
    let selected = names, fallback: ProductSkillRetrieval["fallback"] = !names.length ? "empty_library" : unsupported ? "metadata_unsupported" : null
    if (fallback === null) {
      const queryTerms = retrievalTerms(query), frequency = new Map<string, number>(), count = documents.length, maxDf = Math.max(1, Math.floor(count / 3))
      for (const term of queryTerms) frequency.set(term, documents.filter(document => document.terms.has(term)).length)
      const ranked = documents.map(document => {
        let score = 0
        for (const term of queryTerms) if (document.terms.has(term)) {
          const df = frequency.get(term)!
          if (df <= maxDf) score += 1 + Math.log((count + 1) / (df + 1))
        }
        return { name: document.name, score }
      }).filter(document => document.score > 0).sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      const topScore = ranked[0]?.score ?? 0
      const focused = ranked.filter(document => document.score >= topScore * 0.55)
      if (!focused.length) fallback = "no_match"
      else if (focused.length > 3) fallback = "broad_match"
      else selected = [...names.filter(name => common.has(name)), ...focused.map(document => document.name)].sort()
    }
    if (readProductSnapshot(directory)?.digest !== expectedDigest) throw new ExecutionSnapshotError("snapshot_changed")
    return { ruleVersion: "metadata_idf@1", sourceProductDigest: original.digest, querySHA256: hash(query), names: selected, fallback }
  } catch (error) { return failure(error) }
}
