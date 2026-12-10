// Gateway 侧内容寻址 LRU 磁盘缓存（原子写 .tmp + renameSync）。
// 仅允许缓存 report_export 与 assess_l2；通过导出类型 CacheableKind 与运行时校验双重禁止用于 research_deliver 首次冷进程强重放。
import { createHash } from "node:crypto"
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, unlinkSync, utimesSync } from "node:fs"
import path from "node:path"
import { paths } from "./config"
import { atomicWriteFileSync, SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"

export const CACHEABLE_KINDS = ["report_export", "assess_l2"] as const
/** 显式类型边界：仅允许报告重导与 L2 核验复用缓存，禁止用于 research_deliver 首次冷重放。 */
export type CacheableKind = (typeof CACHEABLE_KINDS)[number]

const ALLOWED_KIND_SET = new Set<string>(CACHEABLE_KINDS)
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const DEFAULT_MAX_ENTRIES = 128
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024

export type ReproCacheKeyInput = {
  kind: CacheableKind
  inputHashes: Record<string, string> | readonly string[]
  scriptSha256: string
  envFingerprint: string
  extra?: unknown
}

export type ReproCacheOptions = {
  dir?: string
  maxEntries?: number
  maxBytes?: number
}

type CacheEnvelope = {
  v: 1
  key: string
  kind: CacheableKind
  savedAt: number
  value: unknown
}

function defaultReproCacheDir(): string {
  const configured = (paths as { cache?: string; data: string }).cache
  const base = configured && configured.trim() ? configured : path.join(paths.data, "cache")
  return path.join(base, "repro-cache")
}

export function assertCacheableKind(kind: unknown): CacheableKind {
  if (typeof kind !== "string" || !ALLOWED_KIND_SET.has(kind)) {
    throw new Error(`Disallowed repro-cache kind: ${String(kind)} (only report_export | assess_l2 permitted)`)
  }
  return kind as CacheableKind
}

function assertSafeToken(value: unknown, field: string, maxLen = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLen || CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid repro-cache ${field}`)
  }
  return value
}

function normalizeInputHashes(inputHashes: unknown): Record<string, string> | string[] {
  if (Array.isArray(inputHashes)) {
    return inputHashes.map((item, idx) => assertSafeToken(item, `inputHashes[${idx}]`))
  }
  if (inputHashes && typeof inputHashes === "object") {
    const out: Record<string, string> = {}
    for (const key of Object.keys(inputHashes as Record<string, unknown>).sort()) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new Error(`Forbidden key in repro-cache inputHashes: ${key}`)
      }
      assertSafeToken(key, "inputHashes key")
      out[key] = assertSafeToken((inputHashes as Record<string, unknown>)[key], `inputHashes.${key}`)
    }
    return out
  }
  throw new Error("Invalid repro-cache inputHashes: expected record or string array")
}

function canonicalize(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null) return "null"
  const t = typeof value
  if (t === "boolean" || t === "string") return JSON.stringify(value)
  if (t === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite number in repro-cache key")
    return JSON.stringify(value)
  }
  if (t !== "object") throw new Error(`Unsupported value type in repro-cache key: ${t}`)
  const obj = value as object
  if (seen.has(obj)) throw new Error("Circular reference in repro-cache key")
  seen.add(obj)
  try {
    if (Array.isArray(obj)) {
      return "[" + obj.map((item) => (item === undefined ? "null" : canonicalize(item, seen))).join(",") + "]"
    }
    const rec = obj as Record<string, unknown>
    const parts: string[] = []
    for (const key of Object.keys(rec).sort()) {
      if (rec[key] === undefined) continue
      parts.push(`${JSON.stringify(key)}:${canonicalize(rec[key], seen)}`)
    }
    return "{" + parts.join(",") + "}"
  } finally {
    seen.delete(obj)
  }
}

export function computeReproCacheKey(input: ReproCacheKeyInput): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Invalid repro-cache key input")
  }
  const kind = assertCacheableKind(input.kind)
  const payload = {
    kind,
    inputHashes: normalizeInputHashes(input.inputHashes),
    scriptSha256: assertSafeToken(input.scriptSha256, "scriptSha256"),
    envFingerprint: assertSafeToken(input.envFingerprint, "envFingerprint"),
    ...(input.extra !== undefined ? { extra: input.extra } : {}),
  }
  return createHash("sha256").update(canonicalize(payload), "utf8").digest("hex")
}

function evictPath(target: string): void {
  try {
    const st = lstatSync(target)
    if (st.isDirectory() && !st.isSymbolicLink()) {
      rmSync(target, { recursive: true, force: true })
    } else {
      unlinkSync(target)
    }
  } catch {}
}

export class ReproCache {
  readonly dir: string
  readonly maxEntries: number
  readonly maxBytes: number
  private clockMs = 0

  constructor(options: ReproCacheOptions = {}) {
    const dir = options.dir ?? defaultReproCacheDir()
    if (typeof dir !== "string" || !dir.trim() || dir.includes("\0")) {
      throw new Error("Invalid repro-cache dir")
    }
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new Error("repro-cache maxEntries must be a positive integer")
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new Error("repro-cache maxBytes must be a positive integer")
    }
    try {
      const st = lstatSync(dir)
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error("repro-cache dir must be a real directory")
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
    }
    this.dir = path.resolve(dir)
    this.maxEntries = maxEntries
    this.maxBytes = maxBytes
  }

  keyFor(input: ReproCacheKeyInput): string {
    return computeReproCacheKey(input)
  }

  private resolveDigest(keyOrInput: ReproCacheKeyInput | string): string {
    if (typeof keyOrInput === "string") {
      if (!SHA256_HEX_RE.test(keyOrInput)) {
        throw new Error("Invalid raw repro-cache key: expected 64-char lowercase hex sha256")
      }
      return keyOrInput
    }
    return computeReproCacheKey(keyOrInput)
  }

  entryPath(keyOrInput: ReproCacheKeyInput | string): string {
    const digest = this.resolveDigest(keyOrInput)
    const target = path.resolve(this.dir, `${digest}.json`)
    if (path.dirname(target) !== this.dir) {
      throw new Error("Resolved repro-cache entry escaped cache directory")
    }
    return target
  }

  private nextTimestampSec(): number {
    const now = Date.now()
    this.clockMs = now > this.clockMs ? now : this.clockMs + 10
    return this.clockMs / 1000
  }

  private ensureDir(): void {
    try {
      const st = lstatSync(this.dir)
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error("repro-cache dir must be a real directory")
      }
      return
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
  }

  get<T = unknown>(keyOrInput: ReproCacheKeyInput | string): T | null {
    const digest = this.resolveDigest(keyOrInput)
    const expectedKind = typeof keyOrInput === "string" ? null : assertCacheableKind(keyOrInput.kind)
    const target = this.entryPath(digest)
    let st: ReturnType<typeof lstatSync>
    try {
      st = lstatSync(target)
    } catch {
      return null
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size > this.maxBytes) {
      evictPath(target)
      return null
    }

    let raw: string
    let fd: number | null = null
    try {
      fd = openSync(target, SAFE_READ_OPEN_FLAGS)
      const fst = fstatSync(fd)
      if (!fst.isFile() || fst.size > this.maxBytes) {
        closeSync(fd)
        fd = null
        evictPath(target)
        return null
      }
      raw = readFileSync(fd, "utf8")
    } catch {
      evictPath(target)
      return null
    } finally {
      if (fd !== null) {
        try { closeSync(fd) } catch {}
      }
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      evictPath(target)
      return null
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      evictPath(target)
      return null
    }
    const env = parsed as Partial<CacheEnvelope>
    if (
      env.v !== 1 ||
      env.key !== digest ||
      typeof env.kind !== "string" ||
      !ALLOWED_KIND_SET.has(env.kind) ||
      (expectedKind !== null && env.kind !== expectedKind) ||
      !Object.hasOwn(env, "value")
    ) {
      evictPath(target)
      return null
    }
    const ts = this.nextTimestampSec()
    try { utimesSync(target, ts, ts) } catch {}
    return env.value as T
  }

  set<T>(input: ReproCacheKeyInput, value: T): boolean {
    if (value === undefined) {
      throw new Error("repro-cache value must not be undefined")
    }
    const kind = assertCacheableKind(input.kind)
    const digest = computeReproCacheKey(input)
    this.ensureDir()
    const target = this.entryPath(digest)
    const serialized = JSON.stringify({
      v: 1,
      key: digest,
      kind,
      savedAt: Date.now(),
      value,
    } satisfies CacheEnvelope)

    if (Buffer.byteLength(serialized, "utf8") > this.maxBytes) {
      evictPath(target)
      return false
    }
    try {
      const existing = lstatSync(target)
      if (existing.isSymbolicLink() || !existing.isFile()) evictPath(target)
    } catch {}

    atomicWriteFileSync(target, serialized, { mode: 0o600 })
    const ts = this.nextTimestampSec()
    try { utimesSync(target, ts, ts) } catch {}
    this.prune()
    return true
  }

  delete(keyOrInput: ReproCacheKeyInput | string): boolean {
    const target = this.entryPath(keyOrInput)
    try {
      lstatSync(target)
    } catch {
      return false
    }
    evictPath(target)
    return true
  }

  private prune(): void {
    let names: string[]
    try {
      names = readdirSync(this.dir)
    } catch {
      return
    }
    const entries: Array<{ name: string; full: string; mtimeMs: number; size: number }> = []
    let totalBytes = 0
    for (const name of names) {
      if (name.includes(".tmp")) continue
      if (!name.endsWith(".json")) continue
      const full = path.join(this.dir, name)
      try {
        const st = lstatSync(full)
        if (st.isSymbolicLink() || !st.isFile()) {
          evictPath(full)
          continue
        }
        entries.push({ name, full, mtimeMs: st.mtimeMs, size: st.size })
        totalBytes += st.size
      } catch {}
    }
    if (entries.length <= this.maxEntries && totalBytes <= this.maxBytes) return
    entries.sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name))
    let remaining = entries.length
    for (const entry of entries) {
      if (remaining <= this.maxEntries && totalBytes <= this.maxBytes) break
      evictPath(entry.full)
      remaining -= 1
      totalBytes -= entry.size
    }
  }
}
