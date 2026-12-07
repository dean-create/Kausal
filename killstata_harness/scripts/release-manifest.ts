// 发行清单的共享 Node 校验模块：没有 CLI、Bun 或执行产物二进制的副作用。
import { createHash } from "node:crypto"
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from "node:fs"
import path from "node:path"

export type ReleaseAsset = { path: string; size: number; sha256: string; mode: number }
export const UV_VERSION = "0.11.26" as const
export const UV_TARGETS = {
  "aarch64-apple-darwin": ["darwin", "arm64"], "x86_64-apple-darwin": ["darwin", "x64"],
  "aarch64-unknown-linux-gnu": ["linux", "arm64"], "x86_64-unknown-linux-gnu": ["linux", "x64"],
  "aarch64-unknown-linux-musl": ["linux", "arm64"], "x86_64-unknown-linux-musl": ["linux", "x64"],
  "x86_64-pc-windows-msvc": ["win32", "x64"], "aarch64-pc-windows-msvc": ["win32", "arm64"],
} as const
export type UvTarget = keyof typeof UV_TARGETS
export type UvProvisioner = { kind: "uv"; path: "runtime/uv" | "runtime/uv.exe"; version: typeof UV_VERSION; target: UvTarget; notice: "licenses/uv-NOTICE.md" }
export type BundledPython = { path: string; sha256: string; version?: string }
export type PythonWheelhouse = { dir: string; count: number; lockPath?: string; lockSha256?: string }
export type ReleaseManifest = {
  schema: "killstata_release"; version: 1 // 清单格式版本；不可变产物身份由可信的整个清单 SHA-256 确定。
  platform: "darwin" | "linux" | "win32"; arch: "arm64" | "x64"; entrypoint: "apps/gateway/src/main.js"
  bun: { path: "runtime/bun" | "runtime/bun.exe"; version: string }
  codex: { path: string; version: string; platformPackage: string }
  python: {
    status: "bootstrap_required"; requestedVersion: "3.12"; requirements: "engine/requirements.lock"; requirementsSha256: string
    provisioner?: UvProvisioner; bundledPython?: BundledPython; wheelhouse?: PythonWheelhouse
  }
  files: ReleaseAsset[]
}
export type VerifyOptions = { expectedManifestSha256?: string }
const manifestName = "release-manifest.json"
const MAX_MANIFEST_BYTES = 4 * 1024 ** 2, MAX_METADATA_BYTES = 1024 ** 2, HASH_CHUNK_BYTES = 65536
const digest = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
const sha = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s)
const semver = (s: unknown): s is string => typeof s === "string" && /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(s)
const record = (x: unknown): x is Record<string, any> => x !== null && typeof x === "object" && !Array.isArray(x)
const relative = (s: unknown): s is string => typeof s === "string" && s.length > 0 && !s.includes("\\") && !s.includes("\0") && !path.isAbsolute(s) && s.split("/").every((x) => x !== "" && x !== "." && x !== "..")

function regular(file: string) {
  if (!existsSync(file)) throw new Error(`Missing release asset: ${file}`)
  const st = lstatSync(file)
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(`Release asset must be a regular file: ${file}`)
  return st
}
const IGNORED_OS_FILES = new Set(["desktop.ini", "thumbs.db", ".ds_store"])
const WIN_INSTALLER_ROOT_RE = /^unins\d{3}\.(?:exe|dat)$/i
const isIgnoredOsFile = (name: string) => {
  const lower = name.toLowerCase()
  return IGNORED_OS_FILES.has(lower) || lower.endsWith(":zone.identifier")
}
function filesIn(dir: string): string[] {
  if (!lstatSync(dir).isDirectory() || lstatSync(dir).isSymbolicLink()) throw new Error(`Unsafe release directory: ${dir}`)
  return readdirSync(dir).sort().flatMap((n) => {
    const f = path.join(dir, n), st = lstatSync(f)
    if (st.isSymbolicLink()) throw new Error(`Symbolic link release asset refused: ${f}`)
    if (st.isDirectory()) return filesIn(f)
    if (!st.isFile()) throw new Error(`Unsupported release asset type: ${f}`)
    if (isIgnoredOsFile(n)) return []
    return [f]
  })
}

/** 可选可信摘要核对的是本次读取并实际解析的同一份清单字节；默认只证明内部一致性。 */
export async function verifyRelease(dir: string, options: VerifyOptions = {}): Promise<ReleaseManifest> {
  const root = realpathSync(dir)
  if (regular(path.join(root, manifestName)).size > MAX_MANIFEST_BYTES) throw new Error("Release manifest size limit exceeded")
  const bytes = readFileSync(path.join(root, manifestName))
  if (bytes.length > MAX_MANIFEST_BYTES) throw new Error("Release manifest size limit exceeded")
  if (options.expectedManifestSha256 !== undefined && (!sha(options.expectedManifestSha256) || digest(bytes) !== options.expectedManifestSha256)) throw new Error("Release manifest SHA-256 mismatch")
  const m: unknown = JSON.parse(bytes.toString("utf8"))
  if (!record(m) || m.schema !== "killstata_release" || m.version !== 1 || !["darwin", "linux", "win32"].includes(m.platform) || !["arm64", "x64"].includes(m.arch)
    || m.entrypoint !== "apps/gateway/src/main.js") throw new Error("Invalid release manifest metadata")
  const isWin = m.platform === "win32"
  const expectedBunPath = isWin ? "runtime/bun.exe" : "runtime/bun"
  const expectedUvPath = isWin ? "runtime/uv.exe" : "runtime/uv"
  const winTriple = m.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc"
  const expectedCodexPath = isWin ? `.cache/npm-codex/node_modules/@openai/codex-win32-${m.arch}/vendor/${winTriple}/bin/codex.exe` : ".cache/npm-codex/node_modules/.bin/codex"
  if (!record(m.bun) || m.bun.path !== expectedBunPath || !semver(m.bun.version)
    || !record(m.codex) || m.codex.path !== expectedCodexPath || typeof m.codex.version !== "string" || !/^\d+\.\d+\.\d+$/.test(m.codex.version)
    || m.codex.platformPackage !== `@openai/codex-${m.platform}-${m.arch}`
    || !record(m.python) || m.python.status !== "bootstrap_required" || m.python.requestedVersion !== "3.12" || m.python.requirements !== "engine/requirements.lock" || !sha(m.python.requirementsSha256)
    || !Array.isArray(m.files) || m.files.length === 0 || m.files.length > 4096) throw new Error("Invalid release manifest metadata")
  const uv = m.python.provisioner
  if (uv !== undefined && (!record(uv) || uv.kind !== "uv" || uv.path !== expectedUvPath || uv.version !== UV_VERSION || uv.notice !== "licenses/uv-NOTICE.md"
    || typeof uv.target !== "string" || !Object.hasOwn(UV_TARGETS, uv.target) || UV_TARGETS[uv.target as UvTarget][0] !== m.platform || UV_TARGETS[uv.target as UvTarget][1] !== m.arch)) throw new Error("Invalid uv provisioner metadata")
  const bp = m.python.bundledPython
  if (bp !== undefined && (!record(bp) || !relative(bp.path) || !sha(bp.sha256) || (bp.version !== undefined && (typeof bp.version !== "string" || bp.version.length === 0 || bp.version.length > 64)))) throw new Error("Invalid bundledPython metadata")
  const wh = m.python.wheelhouse
  if (wh !== undefined && (!record(wh) || !relative(wh.dir) || !Number.isSafeInteger(wh.count) || wh.count <= 0
    || (wh.lockPath !== undefined && !relative(wh.lockPath)) || (wh.lockSha256 !== undefined && !sha(wh.lockSha256))
    || ((wh.lockPath === undefined) !== (wh.lockSha256 === undefined)))) throw new Error("Invalid python wheelhouse metadata")
  const wrapperPath = ".cache/npm-codex/node_modules/@openai/codex/package.json"
  const nativePath = `.cache/npm-codex/node_modules/${m.codex.platformPackage}/package.json`
  const metadataPaths = new Set(["codex.lock", wrapperPath, nativePath])
  const checkedMetadata = new Map<string, Buffer>(), listed = new Map<string, ReleaseAsset>(), block = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
  const checkMode = process.platform !== "win32"
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep
  const isInsideRoot = (candidate: string) => process.platform === "win32"
    ? candidate.toLowerCase() !== root.toLowerCase() && candidate.toLowerCase().startsWith(rootWithSep.toLowerCase())
    : candidate !== root && candidate.startsWith(rootWithSep)
  for (const f of m.files) {
    if (!record(f) || !relative(f.path) || f.path === manifestName || listed.has(f.path)) throw new Error("Invalid release asset path")
    if (!Number.isSafeInteger(f.size) || f.size < 0 || !sha(f.sha256) || ![0o644, 0o755].includes(f.mode)) throw new Error("Invalid release asset metadata")
    const full = path.join(root, f.path); regular(full)
    if (!isInsideRoot(realpathSync(full))) throw new Error("Release asset path escapes directory")
    const keep = metadataPaths.has(f.path)
    if (keep && f.size > MAX_METADATA_BYTES) throw new Error(`Release metadata size limit exceeded: ${f.path}`)
    const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const before = fstatSync(fd)
      if (!before.isFile() || before.size !== f.size || (checkMode && (before.mode & 0o777) !== f.mode)) throw new Error(`Release asset hash/size/mode mismatch: ${f.path}`)
      const content = keep ? Buffer.alloc(f.size) : undefined, h = createHash("sha256"); let size = 0
      for (;;) {
        const n = readSync(fd, block, 0, block.length, size)
        if (!n) break
        if (size + n > f.size) throw new Error(`Release asset hash/size/mode mismatch: ${f.path}`)
        const chunk = block.subarray(0, n); h.update(chunk); content?.set(chunk, size); size += n
      }
      const after = fstatSync(fd)
      if (size !== f.size || after.size !== f.size || h.digest("hex") !== f.sha256 || (checkMode && (after.mode & 0o777) !== f.mode)) throw new Error(`Release asset hash/size/mode mismatch: ${f.path}`)
      if (content) checkedMetadata.set(f.path, content)
    } finally { closeSync(fd) }
    listed.set(f.path, f as ReleaseAsset)
  }
  for (const f of filesIn(root)) { const rel = path.relative(root, f).split(path.sep).join("/"); if (rel !== manifestName && !listed.has(rel) && !(isWin && WIN_INSTALLER_ROOT_RE.test(rel))) throw new Error(`Unexpected release asset: ${rel}`) }
  const requiredLauncher = isWin ? "Kausal.exe" : "start.sh"
  for (const rel of [m.entrypoint, m.bun.path, m.codex.path, m.python.requirements, requiredLauncher, "apps/gateway/hooks/delivery-gate.ts", "apps/gateway/hooks/pretool-guard.ts", "apps/web/dist/index.html", "engine/src/killstata_econometrics_engine/__init__.py", "codex.lock", wrapperPath, nativePath]) if (!listed.has(rel)) throw new Error(`Missing required release asset in manifest: ${rel}`)
  if (uv !== undefined) {
    if (listed.get(uv.path)?.mode !== 0o755 || listed.get(uv.notice)?.mode !== 0o644 || listed.get(uv.path)!.size === 0 || listed.get(uv.notice)!.size === 0) throw new Error("Missing or invalid uv provisioner assets")
  } else if (listed.has("runtime/uv") || listed.has("runtime/uv.exe") || listed.has("licenses/uv-NOTICE.md")) throw new Error("uv assets require provisioner metadata")
  if (bp !== undefined) {
    const bpAsset = listed.get(bp.path)
    if (!bpAsset || bpAsset.sha256 !== bp.sha256 || bpAsset.size === 0) throw new Error("Missing or invalid bundledPython asset")
  }
  if (wh !== undefined) {
    const prefix = `${wh.dir}/`
    const wheels = [...listed.values()].filter((a) => a.path.startsWith(prefix) && a.path.toLowerCase().endsWith(".whl") && a.size > 0)
    if (wheels.length !== wh.count) throw new Error("Wheelhouse count disagrees with release assets")
    if (wh.lockPath !== undefined && wh.lockSha256 !== undefined) {
      const lockAsset = listed.get(wh.lockPath)
      if (!lockAsset || lockAsset.sha256 !== wh.lockSha256 || lockAsset.size === 0) throw new Error("Missing or invalid wheelhouse lock asset")
    }
  }
  if (listed.get(m.python.requirements)!.sha256 !== m.python.requirementsSha256) throw new Error("Python requirements hash disagrees with release asset")
  const locked = checkedMetadata.get("codex.lock")!.toString("utf8").match(/^runtime=npm:@openai\/codex@(\d+\.\d+\.\d+)$/m)?.[1]
  const pkg: unknown = JSON.parse(checkedMetadata.get(wrapperPath)!.toString("utf8"))
  const native: unknown = JSON.parse(checkedMetadata.get(nativePath)!.toString("utf8"))
  const nativeVersion = `${m.codex.version}-${m.platform}-${m.arch}`
  if (locked !== m.codex.version || !record(pkg) || pkg.name !== "@openai/codex" || pkg.version !== locked || !record(pkg.optionalDependencies)
    || pkg.optionalDependencies[m.codex.platformPackage] !== `npm:@openai/codex@${nativeVersion}`
    || !record(native) || native.name !== "@openai/codex" || native.version !== nativeVersion || !Array.isArray(native.os) || native.os.length !== 1 || native.os[0] !== m.platform
    || !Array.isArray(native.cpu) || native.cpu.length !== 1 || native.cpu[0] !== m.arch) throw new Error("Codex manifest, lock and platform package metadata disagree")
  return m as ReleaseManifest
}
