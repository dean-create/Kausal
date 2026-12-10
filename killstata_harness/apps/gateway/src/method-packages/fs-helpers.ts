import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import type { MethodPackageDraft, MethodScalar } from "../../../../packages/contract/src/method-package"
import { finalizeFileMode, isSecureFileStat, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_NONBLOCK_FLAGS, safeFchmodSync } from "../lib/file-safety"
import { FILE_BYTES, type Workspace, canonical, count, fields, guard, need, object, sha, uuid } from "./shared"
import { sanitizeDraftText, text } from "./win-path-redact"

export const fold = (v: string) => v.normalize("NFKC").toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ")
export function json(raw: Buffer): any {
  const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw), stack: (Set<string> | null)[] = []
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    if (c === '"') {
      const start = i; for (i++; i < source.length && source[i] !== '"'; i++) if (source[i] === "\\") i++
      let next = i + 1; while (next < source.length && /\s/.test(source[next]!)) next++
      if (source[next] === ":") { const keys = stack.at(-1), key = JSON.parse(source.slice(start, i + 1)); need(keys && !keys.has(key)); keys.add(key) }
    } else if (c === "{" || c === "[") { stack.push(c === "{" ? new Set() : null); need(stack.length <= 64) }
    else if (c === "}" || c === "]") stack.pop()
  }
  const value = JSON.parse(source)
  function finite(v: any): void {
    if (typeof v === "number") need(Number.isFinite(v))
    else if (typeof v === "string") need(Buffer.from(v).toString("utf8") === v)
    else if (Array.isArray(v)) v.forEach(finite)
    else if (object(v)) for (const [k, item] of Object.entries(v)) { finite(k); finite(item) }
  }
  finite(value); return value
}
export const contentHash = (v: MethodPackageDraft) => sha("KillStata.method-package.v1\0" + canonical(v))
export const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mode, s.mtimeMs, s.ctimeMs, s.nlink].join(":")
export function optional(file: string) { try { return lstatSync(file) } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e } }
export function directories(directory: string, create = false): string {
  need(path.isAbsolute(directory) && path.resolve(directory) === directory)
  let current = path.parse(directory).root; const result: string[] = []
  for (const segment of ["", ...directory.slice(current.length).split(path.sep).filter(Boolean)]) {
    if (segment && create) { const aliases = readdirSync(current).filter(name => fold(name) === fold(segment)); need(aliases.length === 0 || aliases.length === 1 && aliases[0] === segment) }
    if (segment) current = path.join(current, segment)
    let s = optional(current)
    if (!s && create) { try { mkdirSync(current, { mode: 0o700 }) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e }; s = lstatSync(current) }
    need(s !== null && s.isDirectory() && !s.isSymbolicLink(), "method_invalid"); result.push(current + "\0" + s.dev + ":" + s.ino)
  }
  return JSON.stringify(result)
}
export function exactPath(base: string, relativePath: string) {
  let current = base
  for (const segment of relativePath.split("/")) { directories(current); const aliases = readdirSync(current).filter(name => fold(name) === fold(segment)); need(aliases.length > 0, "method_missing"); need(aliases.length === 1 && aliases[0] === segment); current = path.join(current, segment) }
  return current
}
export function stable(file: string, maximum: number, mode: number | null = null) {
  const parents = directories(path.dirname(file)), before = lstatSync(file)
  need(isSecureFileStat(before, mode)); need(count(before.size) && before.size <= maximum, "method_limit")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(before) === stamp(fstatSync(fd)), "method_changed")
    const raw = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < raw.length && (n = readSync(fd, raw, length, raw.length - length, length)) > 0) length += n
    need(length === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && parents === directories(path.dirname(file)), "method_changed")
    const bytes = raw.subarray(0, length); return { raw: bytes, sha256: sha(bytes), bytes: length, stamp: stamp(before), parents, maximum, mode }
  } finally { closeSync(fd) }
}
export type Frozen = ReturnType<typeof stable>
export type Pins = Map<string, Frozen>
export function recheck(pins: Pins) { for (const [file, before] of pins) { const after = guard(() => stable(file, before.maximum, before.mode), "method_changed"); need(before.stamp === after.stamp && before.parents === after.parents && before.sha256 === after.sha256 && before.bytes === after.bytes, "method_changed") } }
export function utf8(raw: Buffer) { const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw); text(value, false, FILE_BYTES); return value }
export function workspace(w: Workspace) {
  need(object(w) && typeof w.root === "string" && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && !/[\x00-\x1f\x7f]/.test(w.root) && uuid(path.basename(w.root)))
  need(w.inputs === path.join(w.root, "inputs") && w.outputs === path.join(w.root, "outputs") && w.codexHome === path.join(w.root, "codex-home"))
  for (const name of ["inputs", "outputs", "codex-home"]) directories(exactPath(w.root, name))
  const id = path.basename(w.root), file = path.join(w.root, "workspace.json"), frozen = stable(file, 16384), value = fields(json(frozen.raw), "id name createdAt")
  need(value.id === id && typeof value.name === "string" && count(value.createdAt)); return { id, pins: new Map([[file, frozen]]) }
}
export function write(file: string, raw: Buffer, mode: number) {
  const parents = directories(path.dirname(file)), fd = openSync(file, SAFE_WRITE_EXCL_NONBLOCK_FLAGS, mode)
  try { writeFileSync(fd, raw); safeFchmodSync(fd, mode); fsyncSync(fd); need(parents === directories(path.dirname(file)) && stamp(fstatSync(fd)) === stamp(lstatSync(file)), "method_changed") } finally { closeSync(fd) }
  finalizeFileMode(file, mode)
  const frozen = stable(file, FILE_BYTES, mode); need(frozen.sha256 === sha(raw), "method_changed"); return frozen
}
export function stableDelivery(file: string, manifestFile: string, maximum: number) {
  const parents = directories(path.dirname(file)), before = lstatSync(file)
  need(before.isFile() && !before.isSymbolicLink())
  let manifestParents: string | null = null
  if (before.nlink === 2) {
    manifestParents = directories(path.dirname(manifestFile))
    const manifestStat = optional(manifestFile)
    need(manifestStat !== null && manifestStat.isFile() && !manifestStat.isSymbolicLink() && manifestStat.dev === before.dev && manifestStat.ino === before.ino)
  } else {
    need(before.nlink === 1)
  }
  need(count(before.size) && before.size <= maximum, "method_limit")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(before) === stamp(fstatSync(fd)), "method_changed")
    const raw = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < raw.length && (n = readSync(fd, raw, length, raw.length - length, length)) > 0) length += n
    need(length === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && parents === directories(path.dirname(file)) && (manifestParents === null || manifestParents === directories(path.dirname(manifestFile))), "method_changed")
    return { raw: raw.subarray(0, length) }
  } finally { closeSync(fd) }
}
export const truncate = (value: string, maximum: number) => Array.from(value).slice(0, maximum).join("")
export function pyLiteral(value: MethodScalar | null): string {
  if (value === null) return "None"
  if (typeof value === "boolean") return value ? "True" : "False"
  return JSON.stringify(value)
}
export function pyDict(record: Record<string, MethodScalar | null>): string {
  return "{" + Object.entries(record).map(([k, v]) => `${JSON.stringify(k)}: ${pyLiteral(v)}`).join(", ") + "}"
}
export function boundDraftBytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value
  const suffix = "\n# [TRUNCATED_AFTER_REDACTION]\n"
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"))
  let used = 0, end = 0
  for (let i = 0; i < value.length; ) {
    const cp = value.codePointAt(i)!
    const charLen = cp > 0xffff ? 2 : 1
    const chBytes = Buffer.byteLength(value.slice(i, i + charLen), "utf8")
    if (used + chBytes > budget) break
    used += chBytes; end += charLen; i += charLen
  }
  const clipped = value.slice(0, end) + suffix
  return Buffer.byteLength(clipped, "utf8") <= maxBytes ? clipped : value.slice(0, end)
}

export function cleanColumnNames(values: unknown[]): string[] {
  const seen = new Set<string>(), out: string[] = []
  for (const item of values) {
    if (typeof item !== "string") continue
    const trimmed = sanitizeDraftText(item).trim()
    if (!trimmed || seen.has(trimmed) || Buffer.byteLength(trimmed) > 512) continue
    seen.add(trimmed); out.push(trimmed)
  }
  return out
}

export function extractDependencies(env: Record<string, unknown> | undefined): Record<string, string> {
  const allowed = new Set(["numpy", "pandas", "scipy", "statsmodels", "linearmodels", "pyfixest", "openpyxl"])
  const deps: Record<string, string> = {}
  if (!object(env)) return deps
  for (const key of Object.keys(env).sort()) {
    const norm = key.toLowerCase().replace(/[-_.]+/g, "-")
    if (!allowed.has(norm)) continue
    const raw = env[key]
    if (typeof raw !== "string") continue
    const ver = raw.trim()
    if (/^[A-Za-z0-9][A-Za-z0-9.!+_-]*$/.test(ver) && Buffer.byteLength(ver) <= 128) deps[key] = ver
  }
  return deps
}