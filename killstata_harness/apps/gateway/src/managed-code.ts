// 固定runner代码字节；code_prepared不代表批准、完成或完整运行环境已冻结。
import { createHash } from "node:crypto"
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { copyOutputSnapshot } from "./delivery"
import { isSecureFileStat, SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"
import { readManagedInputs } from "./managed-inputs"
import type { WorkspacePaths } from "./workspaces"

export const MAX_MANAGED_CODE_FILES = 512, MAX_MANAGED_CODE_FILE_BYTES = 1024 * 1024, MAX_MANAGED_CODE_TOTAL_BYTES = 8 * 1024 * 1024
const MAX_MANIFEST_BYTES = 256 * 1024, ENTRY = "src/killstata_econometrics_engine/managed_execution.py"
type Asset = { path: string; sha256: string; bytes: number }
export type ManagedCodePrepared = {
  schema: "killstata_managed_code"; version: 1; status: "code_prepared"
  workspaceId: string; workspaceRoot: string; runId: string; digest: string; files: Asset[]
}
export class ManagedCodeError extends Error {
  constructor(readonly code: "code_invalid" | "code_exists" | "code_changed" | "code_limit" | "code_io") {
    super(({ code_invalid: "受管代码、输入准备记录或代码清单无效。", code_exists: "受管代码目标已存在，不能覆盖。", code_changed: "受管代码在固定期间发生变化。", code_limit: "受管代码超过大小或数量限制。", code_io: "受管代码无法读取或写入。" })[code])
  }
}
function invalid(): never { throw new ManagedCodeError("code_invalid") }
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
const hash = (b: Buffer | string) => createHash("sha256").update(b).digest("hex")
function absolute(value: string) {
  if (typeof value !== "string" || !path.isAbsolute(value) || path.resolve(value) !== value || /[\0\r\n]/.test(value)) invalid()
  return value
}
function relative(value: string) {
  if (!value || Buffer.byteLength(value) > 4096 || /[\\:\x00-\x1f\x7f]/.test(value) || Buffer.from(value).toString("utf8") !== value || value.split("/").some(s => !s || s === "." || s === "..")) invalid()
  return value
}
function directories(directory: string) {
  let current = path.parse(directory).root
  for (const segment of directory.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment); const value = lstatSync(current)
    if (!value.isDirectory() || value.isSymbolicLink()) invalid()
  }
}
function optional(file: string): Stats | null {
  try { return lstatSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error }
}
function bytes(file: string, maximum = MAX_MANAGED_CODE_FILE_BYTES) {
  directories(path.dirname(file)); const expected = lstatSync(file)
  if (!expected.isFile() || expected.isSymbolicLink()) invalid()
  if (expected.size > maximum) throw new ManagedCodeError("code_limit")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    const before = fstatSync(fd); if (stamp(before) !== stamp(expected)) throw new ManagedCodeError("code_changed")
    const buffer = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, length)) > 0) length += n
    directories(path.dirname(file))
    if (length !== before.size || stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(lstatSync(file))) throw new ManagedCodeError("code_changed")
    return buffer.subarray(0, length)
  } finally { closeSync(fd) }
}
function scan(root: string, source: boolean) {
  directories(root); const state = new Map<string, string>([[root, stamp(lstatSync(root))]]), files = ["pyproject.toml", "requirements.lock"]
  if (!source && readdirSync(root).some(name => !["src", "pyproject.toml", "requirements.lock", "manifest.json"].includes(name))) invalid()
  function visit(directory: string, prefix: string, depth = 0) {
    if (depth > 20) throw new ManagedCodeError("code_limit")
    directories(directory); state.set(directory, stamp(lstatSync(directory)))
    for (const name of readdirSync(directory).sort()) {
      const rel = relative(`${prefix}/${name}`), full = path.join(directory, name), value = lstatSync(full)
      if (value.isSymbolicLink()) invalid()
      if (value.isDirectory()) {
        if (name === "__pycache__") { if (!source) invalid() }
        else visit(full, rel, depth + 1)
      }
      else if (!value.isFile()) invalid()
      else if (name.endsWith(".py")) files.push(rel)
      else if (!source) invalid()
      if (files.length > MAX_MANAGED_CODE_FILES) throw new ManagedCodeError("code_limit")
    }
  }
  visit(path.join(root, "src"), "src")
  const canonical = new Set<string>(); let total = 0
  for (const rel of files.sort()) {
    const file = path.join(root, rel), value = lstatSync(file), key = rel.normalize("NFC").toLowerCase()
    if (!value.isFile() || value.isSymbolicLink() || canonical.has(key)) invalid(); canonical.add(key)
    if (value.size > MAX_MANAGED_CODE_FILE_BYTES || (total += value.size) > MAX_MANAGED_CODE_TOTAL_BYTES) throw new ManagedCodeError("code_limit")
    state.set(file, stamp(value))
  }
  if (!files.includes(ENTRY)) invalid()
  return { files, state }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function assets(directory: string): Asset[] {
  const before = scan(directory, false)
  const files = before.files.map(rel => { const content = bytes(path.join(directory, rel)); return { path: rel, sha256: hash(content), bytes: content.length } })
  const after = scan(directory, false)
  if (!same(before.files, after.files) || !same([...before.state], [...after.state])) throw new ManagedCodeError("code_changed")
  return files
}
function locations(w: WorkspacePaths, runId: string) {
  const prepared = readManagedInputs(w, runId); if (!prepared) invalid()
  return { directory: path.join(w.inputs, ".ks-managed", runId, "code"), canonical: path.join(w.codexHome, "harness-runs", runId, "code.json") }
}
function record(w: WorkspacePaths, runId: string, files: Asset[]): ManagedCodePrepared {
  return { schema: "killstata_managed_code", version: 1, status: "code_prepared", workspaceId: path.basename(w.root), workspaceRoot: w.root, runId,
    digest: hash("KillStata.managed-code.v1\0" + JSON.stringify(files)), files }
}
function guard<T>(run: () => T): T { try { return run() } catch (error) { if (error instanceof ManagedCodeError) throw error; throw new ManagedCodeError("code_io") } }

/** 只读测量当前实现；与固定代码使用同一摘要，不创建准备记录或授权。 */
export function inventoryManagedCode(engineRoot: string): { digest: string; files: Asset[] } {
  return guard(() => {
    const root = absolute(engineRoot), before = scan(root, true)
    const files = before.files.map(rel => { const content = bytes(path.join(root, rel)); return { path: rel, sha256: hash(content), bytes: content.length } })
    const after = scan(root, true)
    if (!same(before.files, after.files) || !same([...before.state], [...after.state])) throw new ManagedCodeError("code_changed")
    return { digest: hash("KillStata.managed-code.v1\0" + JSON.stringify(files)), files }
  })
}

export function fingerprintManagedCode(engineRoot: string): string { return inventoryManagedCode(engineRoot).digest }

export function captureManagedCode(w: WorkspacePaths, runId: string, engineRoot: string): ManagedCodePrepared {
  return guard(() => {
    const location = locations(w, runId), root = absolute(engineRoot)
    if (location.directory === root || location.directory.startsWith(root + path.sep)) invalid()
    if (optional(location.directory) || optional(location.canonical)) throw new ManagedCodeError("code_exists")
    const before = scan(root, true), files: Asset[] = []
    directories(path.dirname(location.directory)); directories(path.dirname(location.canonical))
    try { mkdirSync(location.directory, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ManagedCodeError("code_exists"); throw error }
    for (const rel of before.files) {
      const destination = path.join(location.directory, rel), copied = copyOutputSnapshot({ ...w, outputs: root }, rel, destination)
      chmodSync(destination, 0o444); files.push({ path: rel, sha256: copied.sha256, bytes: copied.size })
    }
    const after = scan(root, true)
    if (!same(before.files, after.files) || !same([...before.state], [...after.state]) || !same(files, assets(location.directory))) throw new ManagedCodeError("code_changed")
    const value = record(w, runId, files), document = JSON.stringify(value) + "\n"
    if (Buffer.byteLength(document) > MAX_MANIFEST_BYTES) throw new ManagedCodeError("code_limit")
    directories(location.directory); directories(path.dirname(location.canonical))
    // 末尾独占发布；失败保留本次不完整目录，原输入、prepared与旧run不动。
    writeFileSync(path.join(location.directory, "manifest.json"), document, { flag: "wx", mode: 0o444 })
    chmodSync(path.join(location.directory, "manifest.json"), 0o444)
    writeFileSync(location.canonical, document, { flag: "wx", mode: 0o600 })
    return value
  })
}

export function readManagedCode(w: WorkspacePaths, runId: string): ManagedCodePrepared | null {
  return guard(() => {
    const location = locations(w, runId), directory = optional(location.directory), canonical = optional(location.canonical)
    if (!directory && !canonical) return null
    if (!directory || !canonical || !isSecureFileStat(canonical, 0o600, { singleLink: false })) invalid()
    directories(location.directory)
    const value = record(w, runId, assets(location.directory)), expected = Buffer.from(JSON.stringify(value) + "\n")
    if (!bytes(location.canonical, MAX_MANIFEST_BYTES).equals(expected) || !bytes(path.join(location.directory, "manifest.json"), MAX_MANIFEST_BYTES).equals(expected)) invalid()
    return value
  })
}
