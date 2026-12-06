// S01a3：流式本地ZIP与HTTPS下载；不执行归档内容、不激活版本。
import { createHash, randomBytes } from "node:crypto"
import { chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, read, readdirSync, readFileSync, readSync, realpathSync, rmSync, unlinkSync, writeSync } from "node:fs"
import path from "node:path"
import { Zip, ZipDeflate, ZipPassThrough, UnzipInflate, UnzipPassThrough } from "fflate"
import { verifyRelease, type ReleaseAsset, type ReleaseManifest } from "../../../scripts/release-manifest"

const MAX_TOTAL = 2 * 1024 ** 3, MAX_FILE = 512 * 1024 ** 2, MAX_DOWNLOAD = 512 * 1024 ** 2, MAX_ENTRIES = 4096, MAX_SAFE_ZIP_ENTRIES = 32768, DEFAULT_SAFE_ZIP_ENTRIES = 8192, MAX_MANIFEST = 4 * 1024 ** 2
const manifestName = "release-manifest.json"
type Signal = { signal?: AbortSignal }
export type PackOptions = Signal & { expectedManifestSha256?: string }
export type ExtractOptions = Signal & { expectedArchiveSha256: string; expectedManifestSha256: string; maxExtractedBytes?: number }
export type SafeZipOptions = Signal & { maxEntries?: number; maxTotalBytes?: number; maxFileBytes?: number }
export type DownloadOptions = Signal & { expectedArchiveSha256: string; maxBytes?: number; fetchImpl?: (url: string, init: RequestInit) => Promise<Response> }

export function makeWritableBeforeRemove(targetPath: string): void {
  let st: ReturnType<typeof lstatSync>
  try { st = lstatSync(targetPath) } catch { return }
  // 严禁跟随符号链接或目录联接，避免破坏外部只读目标。
  if (st.isSymbolicLink()) return
  if (st.isDirectory()) {
    if ((st.mode & 0o200) === 0) {
      try { chmodSync(targetPath, 0o755) } catch {}
    }
    let items: string[] = []
    try { items = readdirSync(targetPath) } catch { return }
    for (const item of items) makeWritableBeforeRemove(path.join(targetPath, item))
  } else if (st.isFile() && (st.mode & 0o200) === 0) {
    try { chmodSync(targetPath, 0o644) } catch {}
  }
}
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
const trusted = (s: unknown, label: string): string => { if (typeof s !== "string" || !/^[a-f0-9]{64}$/.test(s)) throw new Error(`Trusted ${label} SHA-256 is required`); return s }
const checkAbort = (signal?: AbortSignal) => { if (signal?.aborted) throw new Error("Archive operation aborted") }
function limit(n: number | undefined, hard: number) { const value = n ?? hard; if (!Number.isSafeInteger(value) || value <= 0 || value > hard) throw new Error("Invalid archive byte limit"); return value }
function zipPath(name: unknown): string {
  if (typeof name !== "string" || !name || name.length > 4096 || /[\\:\x00-\x1f\x7f]/.test(name) || name.startsWith("/") || name.split("/").some((s) => !s || s === "." || s === "..")) throw new Error("Unsafe ZIP entry path")
  return name
}
const pathKey = (s: string) => s.normalize("NFC").toLowerCase()
function newTarget(file: string) {
  const dest = path.resolve(file)
  let current = dest, first = true
  for (;;) {
    try { const st = lstatSync(current); if (first) throw new Error("Target must be new and not already exist"); if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("Unsafe target ancestor or symbolic link") }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e }
    const parent = path.dirname(current); if (parent === current) break; current = parent; first = false
  }
  return dest
}
function writeAll(fd: number, data: Uint8Array) { let offset = 0; while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset) }
function opened(file: string) { const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); if (!fstatSync(fd).isFile()) { closeSync(fd); throw new Error("Archive input must be a regular file") } return fd }
// fd始终由调用者关闭；Bun的ReadStream异步迭代异常退出会关闭autoClose=false的fd，因此这里显式分块读。
async function* readChunks(fd: number, start: number, length: number, chunk = 65536) {
  let offset = 0
  while (offset < length) {
    const bytes = Buffer.allocUnsafe(Math.min(chunk, length - offset))
    const n = await new Promise<number>((resolve, reject) => read(fd, bytes, 0, bytes.length, start + offset, (error, n) => error ? reject(error) : resolve(n)))
    if (!n) throw new Error("Truncated archive input")
    offset += n; yield bytes.subarray(0, n)
  }
}
async function fdHash(fd: number, signal?: AbortSignal) { const h = createHash("sha256"), size = fstatSync(fd).size; for await (const c of readChunks(fd, 0, size)) { checkAbort(signal); h.update(c) } checkAbort(signal); return h.digest("hex") }
function pendingFile(dest: string) { mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 }); const part = path.join(path.dirname(dest), `.${path.basename(dest)}.part-${randomBytes(8).toString("hex")}`); return { part, fd: openSync(part, "wx", 0o600) } }
function publish(part: string, dest: string) { linkSync(part, dest); unlinkSync(part) } // link的EEXIST语义不会覆盖并发出现的目标。

function layout(bytes: Buffer, max: number): { manifest: any; assets: Map<string, ReleaseAsset> } {
  if (bytes.length > MAX_MANIFEST) throw new Error("Manifest size limit exceeded")
  const m = JSON.parse(bytes.toString("utf8"))
  if (!m || !Array.isArray(m.files) || m.files.length === 0 || m.files.length + 1 > MAX_ENTRIES) throw new Error("Invalid manifest entry count limit")
  const assets = new Map<string, ReleaseAsset>(), names = new Set([pathKey(manifestName)]); let total = bytes.length
  for (const f of m.files) {
    const name = zipPath(f?.path), key = pathKey(name)
    if (names.has(key)) throw new Error("Duplicate ZIP/manifest entry path")
    if (![0o644, 0o755].includes(f.mode)) throw new Error("Invalid manifest asset mode")
    if (!Number.isSafeInteger(f.size) || f.size < 0 || f.size > MAX_FILE || typeof f.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(f.sha256)) throw new Error("Manifest file size/hash limit is invalid")
    total += f.size; if (total > max) throw new Error("Extracted byte limit exceeded")
    names.add(key); assets.set(name, f)
  }
  return { manifest: m, assets }
}

export async function packReleaseArchive(source: string, outFile: string, options: PackOptions = {}) {
  checkAbort(options.signal)
  const src = realpathSync(source), dest = newTarget(outFile)
  if (dest === src || dest.startsWith(src + path.sep)) throw new Error("Archive output cannot be inside its source release")
  const bytes = readFileSync(path.join(src, manifestName)), manifestSha256 = sha(bytes)
  if (options.expectedManifestSha256 !== undefined && trusted(options.expectedManifestSha256, "manifest") !== manifestSha256) throw new Error("Manifest SHA-256 mismatch")
  const { assets } = layout(bytes, MAX_TOTAL)
  await verifyRelease(src, { expectedManifestSha256: manifestSha256 })
  const pending = pendingFile(dest); let closed = false, size = 0, final = false
  const h = createHash("sha256")
  const zip = new Zip((err, data, done) => { if (err) throw err; writeAll(pending.fd, data); h.update(data); size += data.length; if (done) final = true })
  try {
    const add = (name: string, mode: number, compress: boolean) => { const f = compress ? new ZipDeflate(name, { level: 1 }) : new ZipPassThrough(name); f.os = 3; f.attrs = ((0o100000 | mode) << 16) >>> 0; f.mtime = new Date(1980, 0, 1); zip.add(f); return f }
    add(manifestName, 0o644, false).push(bytes, true)
    for (const [name, asset] of assets) {
      checkAbort(options.signal); const fd = opened(path.join(src, name)), st = fstatSync(fd), digest = createHash("sha256"); let n = 0
      try {
        if (st.size !== asset.size || (process.platform !== "win32" && (st.mode & 0o777) !== asset.mode)) throw new Error("Source release asset size/mode changed")
        const z = add(name, asset.mode, true)
        for await (const chunk of readChunks(fd, 0, st.size)) { checkAbort(options.signal); n += chunk.length; digest.update(chunk); z.push(chunk) }
        if (n !== asset.size || digest.digest("hex") !== asset.sha256) throw new Error("Source release asset hash changed")
        z.push(new Uint8Array(), true)
      } finally { closeSync(fd) }
    }
    zip.end(); if (!final) throw new Error("ZIP writer did not complete")
    checkAbort(options.signal); closeSync(pending.fd); closed = true; publish(pending.part, dest)
    return { archiveSha256: h.digest("hex"), size, manifestSha256 }
  } finally { zip.terminate(); if (!closed) closeSync(pending.fd); makeWritableBeforeRemove(pending.part); rmSync(pending.part, { force: true }) }
}

type Entry = { name: string; size: number; compressed: number; method: number; crc: number; data: number; start: number; end: number; isDirectory?: boolean }
function at(fd: number, offset: number, size: number): Buffer { const b = Buffer.alloc(size); let n = 0; while (n < size) { const got = readSync(fd, b, n, size - n, offset + n); if (!got) throw new Error("Truncated ZIP archive"); n += got } return b }
function decodedName(b: Buffer, flags: number, allowDirectories = false): { name: string; isDirectory: boolean } {
  if (!(flags & 0x800) && b.some((x) => x > 127)) throw new Error("Unsupported ZIP path encoding")
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(b)
  if (allowDirectories && raw.endsWith("/")) return { name: `${zipPath(raw.slice(0, -1))}/`, isDirectory: true }
  return { name: zipPath(raw), isDirectory: false }
}
function entries(fd: number, max: number, opts?: { maxEntries?: number; maxFileBytes?: number; allowDirectories?: boolean }): Entry[] {
  const maxEntries = opts?.maxEntries ?? MAX_ENTRIES
  const maxFileBytes = opts?.maxFileBytes ?? MAX_FILE
  const allowDirectories = opts?.allowDirectories ?? false
  const size = fstatSync(fd).size
  if (size < 22 || size > 0xffffffff) throw new Error("Invalid or unsupported ZIP archive size")
  const start = Math.max(0, size - 65557), tail = at(fd, start, size - start); let eocd = -1
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) { eocd = i; break }
  if (eocd < 0) throw new Error("ZIP end directory is missing")
  const count = tail.readUInt16LE(eocd + 10), central = tail.readUInt32LE(eocd + 16), centralSize = tail.readUInt32LE(eocd + 12)
  if (tail.readUInt16LE(eocd + 4) || tail.readUInt16LE(eocd + 6) || tail.readUInt16LE(eocd + 8) !== count || !count || count > maxEntries || central + centralSize !== start + eocd) throw new Error("Invalid ZIP directory entry limit or layout")
  const result: Entry[] = [], fileKeys = new Set<string>(), dirKeys = new Set<string>(); let pos = central, total = 0
  for (let i = 0; i < count; i++) {
    const c = at(fd, pos, 46)
    if (c.readUInt32LE(0) !== 0x02014b50) throw new Error("Invalid ZIP central directory")
    const flags = c.readUInt16LE(8), method = c.readUInt16LE(10), compressed = c.readUInt32LE(20), size = c.readUInt32LE(24), nl = c.readUInt16LE(28), extra = c.readUInt16LE(30), comment = c.readUInt16LE(32), local = c.readUInt32LE(42)
    if ((flags & ~(0x800 | 0x8 | 0x6)) || ![0, 8].includes(method) || c.readUInt16LE(34) || compressed === 0xffffffff || size > maxFileBytes) throw new Error("Unsupported ZIP entry or file size limit")
    const { name, isDirectory } = decodedName(at(fd, pos + 46, nl), flags, allowDirectories)
    const key = pathKey(isDirectory ? name.slice(0, -1) : name)
    if (isDirectory) { if (fileKeys.has(key)) throw new Error("Duplicate ZIP entry path"); dirKeys.add(key) }
    else { if (fileKeys.has(key) || dirKeys.has(key)) throw new Error("Duplicate ZIP entry path"); fileKeys.add(key) }
    const kind = (c.readUInt32LE(38) >>> 16) & 0xf000
    if (isDirectory) { if ((kind && kind !== 0x4000) || size !== 0 || compressed !== 0) throw new Error("Unsupported ZIP file type") }
    else if (kind && kind !== 0x8000) throw new Error("Unsupported ZIP file type")
    total += size; if (total > max) throw new Error("Extracted byte limit exceeded")
    const l = at(fd, local, 30)
    if (l.readUInt32LE(0) !== 0x04034b50 || l.readUInt16LE(6) !== flags || l.readUInt16LE(8) !== method) throw new Error("ZIP local header disagrees with directory")
    const localName = l.readUInt16LE(26), data = local + 30 + localName + l.readUInt16LE(28), crc = c.readUInt32LE(16)
    const localDecoded = decodedName(at(fd, local + 30, localName), flags, allowDirectories)
    if (localDecoded.name !== name || localDecoded.isDirectory !== isDirectory || data + compressed > central) throw new Error("ZIP local entry path or bounds disagree")
    let end = data + compressed
    if (flags & 8) { const first = at(fd, end, 4), signed = first.readUInt32LE() === 0x08074b50, d = at(fd, end + (signed ? 4 : 0), 12); if (d.readUInt32LE() !== crc || d.readUInt32LE(4) !== compressed || d.readUInt32LE(8) !== size) throw new Error("ZIP descriptor disagrees"); end += signed ? 16 : 12 }
    else if (l.readUInt32LE(14) !== crc || l.readUInt32LE(18) !== compressed || l.readUInt32LE(22) !== size) throw new Error("ZIP local size or CRC disagrees")
    if (end > central) throw new Error("ZIP entry bounds exceed directory")
    result.push({ name, size, compressed, method, crc, data, start: local, end, isDirectory }); pos += 46 + nl + extra + comment
  }
  if (pos !== central + centralSize) throw new Error("ZIP directory length disagrees")
  let previous = 0; for (const e of [...result].sort((a, b) => a.start - b.start)) { if (e.start < previous) throw new Error("Overlapping ZIP entries"); previous = e.end }
  return result
}
async function decode(fd: number, entry: Entry, budget: { used: number; max: number }, emit: (data: Uint8Array) => void, signal?: AbortSignal, maxFileBytes = MAX_FILE) {
  let size = 0, ended = false
  const crc = new ZipPassThrough(entry.name); crc.ondata = () => {}
  const decoder = entry.method === 0 ? new UnzipPassThrough() : new UnzipInflate()
  decoder.ondata = (err, data, final) => {
    if (err) throw err
    checkAbort(signal); size += data.length; budget.used += data.length
    if (size > entry.size || size > maxFileBytes || budget.used > budget.max) throw new Error("ZIP expanded size limit exceeded")
    crc.push(data); emit(data); if (final) ended = true
  }
  for await (const c of readChunks(fd, entry.data, entry.compressed, entry.method === 8 ? 1024 : 65536)) { checkAbort(signal); decoder.push(c, false) }
  decoder.push(new Uint8Array(), true); crc.push(new Uint8Array(), true)
  if (!ended || size !== entry.size || (crc.crc >>> 0) !== entry.crc) throw new Error("ZIP file size or CRC mismatch")
}

export async function extractZipSafe(archive: string, newDestination: string, options: SafeZipOptions = {}): Promise<{ filesExtracted: number; bytesExtracted: number }> {
  const maxTotal = limit(options.maxTotalBytes, MAX_TOTAL)
  const maxEntries = limit(options.maxEntries ?? DEFAULT_SAFE_ZIP_ENTRIES, MAX_SAFE_ZIP_ENTRIES)
  const maxFileBytes = limit(options.maxFileBytes, MAX_FILE)
  checkAbort(options.signal)
  const dest = newTarget(newDestination), fd = opened(archive); let owned = false
  try {
    const all = entries(fd, maxTotal, { maxEntries, maxFileBytes, allowDirectories: true })
    const budget = { used: 0, max: maxTotal }
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 }); newTarget(dest); mkdirSync(dest, { mode: 0o700 }); owned = true
    let filesExtracted = 0
    for (const entry of all) {
      checkAbort(options.signal)
      if (entry.isDirectory) {
        mkdirSync(path.join(dest, entry.name.slice(0, -1)), { recursive: true, mode: 0o700 })
        continue
      }
      const full = path.join(dest, entry.name); mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 })
      const output = openSync(full, "wx", 0o600)
      try { await decode(fd, entry, budget, (data) => writeAll(output, data), options.signal, maxFileBytes) } finally { closeSync(output) }
      filesExtracted++
    }
    checkAbort(options.signal)
    return { filesExtracted, bytesExtracted: budget.used }
  } catch (e) { if (owned) { makeWritableBeforeRemove(dest); rmSync(dest, { recursive: true, force: true }) } throw e }
  finally { closeSync(fd) }
}

export async function extractReleaseArchive(archive: string, newDestination: string, options: ExtractOptions): Promise<ReleaseManifest> {
  const expected = trusted(options.expectedArchiveSha256, "archive"), expectedManifest = trusted(options.expectedManifestSha256, "manifest"), max = limit(options.maxExtractedBytes, MAX_TOTAL)
  checkAbort(options.signal); const dest = newTarget(newDestination), fd = opened(archive); let owned = false
  try {
    if (await fdHash(fd, options.signal) !== expected) throw new Error("Archive SHA-256 mismatch")
    const all = entries(fd, max), mentry = all.find((e) => e.name === manifestName)
    if (!mentry || mentry.size > MAX_MANIFEST) throw new Error("Missing manifest or manifest size limit")
    const budget = { used: 0, max }, chunks: Uint8Array[] = []
    await decode(fd, mentry, budget, (data) => chunks.push(data), options.signal)
    const bytes = Buffer.concat(chunks)
    if (sha(bytes) !== expectedManifest) throw new Error("Manifest SHA-256 mismatch")
    const { assets } = layout(bytes, max)
    if (all.length !== assets.size + 1 || all.some((e) => e.name !== manifestName && (!assets.has(e.name) || assets.get(e.name)!.size !== e.size))) throw new Error("ZIP entry list disagrees with manifest")
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 }); newTarget(dest); mkdirSync(dest, { mode: 0o700 }); owned = true
    for (const entry of all) {
      if (entry.name === manifestName) continue
      checkAbort(options.signal); const full = path.join(dest, entry.name); mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 })
      const output = openSync(full, "wx", 0o600)
      try { await decode(fd, entry, budget, (data) => writeAll(output, data), options.signal) } finally { closeSync(output) }
      if (process.platform !== "win32") chmodSync(full, assets.get(entry.name)!.mode)
    }
    const output = openSync(path.join(dest, manifestName), "wx", 0o644); try { writeAll(output, bytes) } finally { closeSync(output) }
    checkAbort(options.signal); return await verifyRelease(dest, { expectedManifestSha256: expectedManifest })
  } catch (e) { if (owned) { makeWritableBeforeRemove(dest); rmSync(dest, { recursive: true, force: true }) } throw e }
  finally { closeSync(fd) }
}

function httpsUrl(input: string | URL) { const url = new URL(input); if (url.protocol !== "https:") throw new Error("Archive download requires HTTPS at every redirect"); if (url.username || url.password) throw new Error("Archive URL userinfo credentials are refused"); return url }
export async function downloadArchive(httpsURL: string, newFile: string, options: DownloadOptions) {
  const expected = trusted(options.expectedArchiveSha256, "archive"), max = limit(options.maxBytes, MAX_DOWNLOAD), dest = newTarget(newFile)
  checkAbort(options.signal); let url = httpsUrl(httpsURL), response: Response | undefined
  const fetcher = options.fetchImpl ?? fetch
  for (let hop = 0; hop <= 5; hop++) {
    checkAbort(options.signal); response = await fetcher(url.href, { method: "GET", redirect: "manual", signal: options.signal })
    if (response.redirected) { await response.body?.cancel(); throw new Error("Archive fetch must not automatically follow redirects") }
    if (response.url) httpsUrl(response.url)
    if (![301, 302, 303, 307, 308].includes(response.status)) break
    const location = response.headers.get("location"); await response.body?.cancel()
    if (!location || hop === 5) throw new Error("Archive redirect limit exceeded")
    url = httpsUrl(new URL(location, url))
  }
  if (!response?.ok || !response.body) throw new Error("Archive download did not return a body")
  const length = response.headers.get("content-length"); if (length && (!/^\d+$/.test(length) || Number(length) > max)) { await response.body.cancel(); throw new Error("Download byte limit exceeded") }
  checkAbort(options.signal); const pending = pendingFile(dest), h = createHash("sha256"), reader = response.body.getReader(); let size = 0, closed = false
  const aborted = () => { void reader.cancel().catch(() => {}) }; options.signal?.addEventListener("abort", aborted, { once: true })
  try {
    for (;;) { checkAbort(options.signal); const chunk = await reader.read(); checkAbort(options.signal); if (chunk.done) break; size += chunk.value.length; if (size > max) throw new Error("Download byte limit exceeded"); writeAll(pending.fd, chunk.value); h.update(chunk.value) }
    const actual = h.digest("hex"); if (actual !== expected) throw new Error("Downloaded archive SHA-256 mismatch")
    checkAbort(options.signal); closeSync(pending.fd); closed = true; publish(pending.part, dest); return { sha256: actual, size }
  } finally { options.signal?.removeEventListener("abort", aborted); await reader.cancel().catch(() => {}); reader.releaseLock(); if (!closed) closeSync(pending.fd); makeWritableBeforeRemove(pending.part); rmSync(pending.part, { force: true }) }
}
