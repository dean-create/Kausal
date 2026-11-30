// 排版代码私有副本；origin记录捕获方式，不授研究批准或历史执行认证。
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import type { PortableReportRenderer } from "../../../packages/contract/src"
import { copyOutputSnapshot } from "./delivery"
import { isSecureFileStat, SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"
import { inventoryManagedCode, ManagedCodeError, MAX_MANAGED_CODE_FILES, MAX_MANAGED_CODE_FILE_BYTES, MAX_MANAGED_CODE_TOTAL_BYTES } from "./managed-code"
import type { WorkspacePaths } from "./workspaces"

type Code = "renderer_invalid" | "renderer_exists" | "renderer_changed" | "renderer_io"
type Renderer = PortableReportRenderer & { codeRoot: string }
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, MAX_METADATA_BYTES = 2 * 1024 * 1024
export class ReportRendererError extends Error {
  constructor(readonly code: Code) { super(({ renderer_invalid: "报告代码快照或请求无效。", renderer_exists: "报告代码目标已存在但不完整，未覆盖旧文件。", renderer_changed: "报告代码或快照在固定期间发生变化。", renderer_io: "报告代码快照无法稳定读取或保存。" })[code]) }
}
function need(value: unknown, code: Code = "renderer_invalid"): asserts value { if (!value) throw new ReportRendererError(code) }
function guard<T>(run: () => T): T {
  try { return run() } catch (error) {
    if (error instanceof ReportRendererError) throw error
    if (error instanceof ManagedCodeError) throw new ReportRendererError(error.code === "code_changed" ? "renderer_changed" : "renderer_invalid")
    throw new ReportRendererError("renderer_io")
  }
}
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function optional(file: string) { try { return lstatSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error } }
function directories(directory: string) {
  let current = path.parse(directory).root; const state: string[] = []
  for (const part of ["", ...directory.slice(current.length).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part)
    const s = lstatSync(current); need(s.isDirectory() && !s.isSymbolicLink()); state.push(current + "\0" + s.dev + ":" + s.ino)
  }
  return JSON.stringify(state)
}
function stable(file: string) {
  const ancestors = directories(path.dirname(file)), before = lstatSync(file)
  need(isSecureFileStat(before, 0o600, { singleLink: false }) && before.size <= MAX_METADATA_BYTES)
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(before) === stamp(fstatSync(fd)), "renderer_changed")
    const raw = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < raw.length && (n = readSync(fd, raw, length, raw.length - length, length)) > 0) length += n
    need(length === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && ancestors === directories(path.dirname(file)), "renderer_changed")
    return { raw: raw.subarray(0, length), stamp: stamp(before) }
  } finally { closeSync(fd) }
}
function relative(value: unknown): string {
  need(typeof value === "string" && !!value && Buffer.byteLength(value) <= 4096 && Buffer.from(value).toString("utf8") === value && !/[\\:\x00-\x1f\x7f]/.test(value) && !path.isAbsolute(value) && value.split("/").every(part => !!part && part !== "." && part !== ".."))
  return value
}
function location(w: WorkspacePaths, id: string) {
  need(typeof id === "string" && UUID.test(id) && typeof w.root === "string" && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && UUID.test(path.basename(w.root)))
  for (const key of ["inputs", "outputs", "deliveries", "repro"] as const) need(w[key] === path.join(w.root, key))
  need(w.codexHome === path.join(w.root, "codex-home")); directories(w.inputs); directories(w.codexHome)
  const parent = path.join(w.inputs, ".ks-reports", id), privateRoot = path.join(w.codexHome, "harness-reports", id)
  for (const directory of [path.dirname(parent), parent, path.dirname(privateRoot), privateRoot]) if (optional(directory)) directories(directory)
  return { parent, privateRoot, codeRoot: path.join(parent, "code"), descriptor: path.join(privateRoot, "renderer.json") }
}
function ensure(directory: string) { directories(path.dirname(directory)); if (!optional(directory)) mkdirSync(directory, { mode: 0o700 }); directories(directory) }
function exclusive(directory: string) {
  directories(path.dirname(directory))
  try { mkdirSync(directory, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ReportRendererError("renderer_exists"); throw error }
  directories(directory)
}
function origin(value: unknown): asserts value is PortableReportRenderer["origin"] { need(value === "captured_before_execution" || value === "recovered_exact_fingerprint") }
// inventory负责代码规则/hash；这里只核完整副本白名单与权限，不另造代码选择算法。
function tree(root: string, files: PortableReportRenderer["files"]) {
  need(Array.isArray(files) && files.length <= MAX_MANAGED_CODE_FILES)
  const names = new Set(files.map(file => relative(file.path))), allowedDirectories = new Set<string>([""])
  for (const name of names) { const parts = name.split("/"); for (let i = 1; i < parts.length; i++) allowedDirectories.add(parts.slice(0, i).join("/")) }
  const state = new Map<string, string>(); let total = 0, seen = 0
  const walk = (directory: string, prefix: string) => {
    directories(directory); const d = lstatSync(directory); state.set(prefix, d.dev + ":" + d.ino)
    for (const name of readdirSync(directory)) {
      const rel = relative(prefix ? prefix + "/" + name : name), file = path.join(directory, name), s = lstatSync(file)
      need(!s.isSymbolicLink())
      if (s.isDirectory()) { need(allowedDirectories.has(rel)); walk(file, rel) }
      else { need(isSecureFileStat(s, 0o444, { singleLink: false }) && names.has(rel) && s.size <= MAX_MANAGED_CODE_FILE_BYTES && (total += s.size) <= MAX_MANAGED_CODE_TOTAL_BYTES); seen++; state.set(rel, stamp(s)) }
    }
  }
  walk(root, ""); need(seen === names.size)
  return [...state.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
}
function inspectCode(root: string, files: PortableReportRenderer["files"]) {
  const before = tree(root, files), inventory = inventoryManagedCode(root)
  need(same(before, tree(root, files)), "renderer_changed")
  return inventory
}
function record(w: WorkspacePaths, id: string, kind: PortableReportRenderer["origin"], inventory: ReturnType<typeof inventoryManagedCode>): PortableReportRenderer {
  return { schema: "killstata_report_renderer", version: 1, workspaceId: path.basename(w.root), reportId: id, origin: kind, digest: inventory.digest, files: inventory.files }
}

export function readReportRenderer(w: WorkspacePaths, id: string): Renderer | null {
  return guard(() => {
    const loc = location(w, id), code = optional(loc.codeRoot), descriptor = optional(loc.descriptor)
    if (!code && !descriptor && !optional(loc.privateRoot)) return null
    need(code && descriptor, "renderer_exists")
    const before = stable(loc.descriptor), value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(before.raw))
    need(value && typeof value === "object" && !Array.isArray(value)); origin(value.origin)
    const inventory = inspectCode(loc.codeRoot, value.files), expected = record(w, id, value.origin, inventory), after = stable(loc.descriptor)
    need(before.raw.equals(Buffer.from(JSON.stringify(expected) + "\n")) && before.raw.equals(after.raw) && before.stamp === after.stamp, "renderer_changed")
    return { ...expected, codeRoot: loc.codeRoot }
  })
}
export function captureReportRenderer(w: WorkspacePaths, id: string, engineRoot: string, kind: PortableReportRenderer["origin"] = "captured_before_execution"): Renderer {
  return guard(() => {
    const loc = location(w, id); origin(kind)
    need(typeof engineRoot === "string" && path.isAbsolute(engineRoot) && path.resolve(engineRoot) === engineRoot && !/[\0\r\n]/.test(engineRoot))
    const existing = readReportRenderer(w, id); if (existing) return existing
    need(loc.codeRoot !== engineRoot && !loc.codeRoot.startsWith(engineRoot + path.sep))
    const before = inventoryManagedCode(engineRoot), sourceAncestors = directories(engineRoot)
    const sourceStats = before.files.map(file => { const full = path.join(engineRoot, relative(file.path)); directories(path.dirname(full)); return [full, stamp(lstatSync(full))] as const })
    ensure(path.dirname(loc.parent)); ensure(loc.parent); ensure(path.dirname(loc.privateRoot)); exclusive(loc.codeRoot); exclusive(loc.privateRoot)
    for (const file of before.files) {
      let parent = loc.codeRoot
      for (const part of file.path.split("/").slice(0, -1)) { parent = path.join(parent, part); ensure(parent) }
      const destination = path.join(loc.codeRoot, file.path), copied = copyOutputSnapshot({ ...w, outputs: engineRoot }, file.path, destination)
      need(copied.sha256 === file.sha256 && copied.size === file.bytes, "renderer_changed"); chmodSync(destination, 0o444); directories(parent)
    }
    const check = () => {
      need(sourceAncestors === directories(engineRoot) && same(before, inventoryManagedCode(engineRoot)), "renderer_changed")
      for (const [file, expected] of sourceStats) need(stamp(lstatSync(file)) === expected, "renderer_changed")
      need(same(before, inspectCode(loc.codeRoot, before.files)), "renderer_changed")
    }
    check(); const value = record(w, id, kind, before), raw = Buffer.from(JSON.stringify(value) + "\n")
    need(raw.length <= MAX_METADATA_BYTES); directories(loc.privateRoot); writeFileSync(loc.descriptor, raw, { flag: "wx", mode: 0o600 })
    const saved = readReportRenderer(w, id); need(saved); check(); return saved
  })
}
