// 工作区隔离 Python 扩展包管理：严格白名单 + 用户审批 + uv 两步隔离安装（绝不修改或遮蔽基础 venv 锁定依赖）。
import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { pythonBin as resolveActivePythonBin } from "./env"
import { redact } from "./redact"
import {
  buildPythonSubprocessEnv,
  copyFileReflinkSync,
  finalizeFileMode,
  isSecureDirStat,
  isSecureFileStat,
  SAFE_READ_OPEN_FLAGS,
  SAFE_WRITE_EXCL_FLAGS,
  safeFchmodSync,
  safeRmSync,
} from "./lib/file-safety"
import { maskUrlAuth, resolveUvNetworkPlan } from "./network-storage"
import type { WorkspacePaths } from "./workspaces"

const pythonAbiCache = new Map<string, { sig: string; abi: string }>()

/** 探测目标 Python 解释器的主次版本与平台 ABI 指纹（按真实路径与文件元数据缓存，防 Python 升级后误复用旧 ABI wheel）。 */
export function probePythonAbiFingerprint(pythonBin: string): string {
  let sig = pythonBin
  try {
    const resolved = realpathSync(pythonBin)
    const st = lstatSync(resolved)
    sig = `${resolved}:${st.size}:${Math.trunc(st.mtimeMs)}`
  } catch {}
  const cached = pythonAbiCache.get(pythonBin)
  if (cached && cached.sig === sig) return cached.abi
  let abi = `unknown:${process.platform}:${process.arch}`
  try {
    const code = "import sys,sysconfig,platform; print(f'{sys.version_info[0]}.{sys.version_info[1]}:{sysconfig.get_config_var(\"SOABI\") or sys.implementation.cache_tag or \"\"}:{sys.platform}:{platform.machine()}')"
    const out = execFileSync(pythonBin, ["-I", "-c", code], { encoding: "utf8", timeout: 5_000, windowsHide: process.platform === "win32" }).trim()
    if (out) abi = out
  } catch {}
  pythonAbiCache.set(pythonBin, { sig, abi })
  return abi
}

/** 计算 .pydeps-cas 内容寻址键：同时绑定 Python 版本/ABI、平台架构与锁定依赖列表。 */
export function computePydepsCasKey(pythonBin: string, pins: readonly string[], abiOverride?: string): string {
  const abi = abiOverride ?? probePythonAbiFingerprint(pythonBin)
  return createHash("sha256")
    .update(JSON.stringify({ py: pythonBin, abi, platform: process.platform, arch: process.arch, pins: [...pins].sort() }))
    .digest("hex")
}

export const PACKAGE_MIRRORS = [
  "https://pypi.tuna.tsinghua.edu.cn/simple",
  "https://pypi.org/simple",
] as const

export const PACKAGE_SPEC_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:==[A-Za-z0-9.+_-]{1,32})?$/
export const MAX_INSTALL_PACKAGES = 5
export const DEFAULT_UV_TIMEOUT_MS = 120_000
const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_SUBPROCESS_OUTPUT_BYTES = 4 * 1024 * 1024

const FALLBACK_CORE_LOCKED_PACKAGES: Readonly<Record<string, string>> = {
  pydantic: "2.13.2",
  pandas: "3.0.5",
  numpy: "2.5.3",
  scipy: "1.18.1",
  statsmodels: "0.15.0",
  linearmodels: "7.0",
  pyfixest: "0.70.0",
  rdrobust: "2.1.4",
  matplotlib: "3.11.1",
  "scikit-learn": "1.9.0",
  openpyxl: "3.1.5",
  xlrd: "2.0.2",
  pyarrow: "25.0.1",
  "python-docx": "1.2.0",
  duckdb: "2.0.1",
  pyreadstat: "1.3.9",
  pypdf: "7.2.0",
  "charset-normalizer": "3.5.3",
  statspai: "1.65.1",
  "stata-code": "0.19.2",
}

const CORE_ENGINE_PACKAGE = "killstata-econometrics-engine"
const CORE_TOP_LEVEL_MODULES = new Set([
  "killstata_econometrics_engine",
  "pydantic",
  "pandas",
  "numpy",
  "scipy",
  "statsmodels",
  "linearmodels",
  "pyfixest",
  "within",
  "rdrobust",
  "matplotlib",
  "sklearn",
  "openpyxl",
  "xlrd",
  "pyarrow",
  "docx",
  "duckdb",
  "pyreadstat",
  "pypdf",
  "charset_normalizer",
  "statspai",
  "stata_code",
])

export const BUILTIN_OVERLAP_PACKAGE_HINTS: Readonly<Record<string, string>> = {
  doubleml: "sp.dml",
  econml: "sp.dml / sp.causal_forest",
  causalml: "sp.causal_forest / sp.metalearner",
  causalimpact: "sp.causal_impact",
  pycausalimpact: "sp.causal_impact",
  tfcausalimpact: "sp.causal_impact",
  spreg: "sp.sar / sp.sem / sp.sdm",
  pysal: "sp.sar / sp.sem / sp.sdm",
  csdid: "sp.callaway_santanna",
  synthdid: "sp.sdid",
}

export function findBuiltinPackageHints(canonicalNames: string[]): { pkg: string; builtin: string }[] {
  const hints: { pkg: string; builtin: string }[] = []
  const seen = new Set<string>()
  for (const name of canonicalNames) {
    const key = canonicalizePackageName(name)
    if (seen.has(key)) continue
    const builtin = BUILTIN_OVERLAP_PACKAGE_HINTS[key]
    if (builtin) {
      seen.add(key)
      hints.push({ pkg: key, builtin })
    }
  }
  return hints
}

export const packagesToolSpec = {
  name: "research_packages",
  description:
    "查看或安装当前工作区隔离目录 pydeps/ 中的 Python 扩展包。安装前请先调用 research_inspect(action=\"methods\", query=...) 核查内置 statspai/自研引擎是否已提供该方法，并调用 list 查看预装核心包与工作区已安装扩展包；仅在核心库确实缺少所需方法库时调用 install（单次最多 5 个合法 PyPI 包名或 == 精确版本，须经用户批准，严禁修改基础 venv 或通过 shell 运行 pip/uv）。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["list", "install"] },
      packages: {
        type: "array",
        minItems: 1,
        maxItems: MAX_INSTALL_PACKAGES,
        items: { type: "string", minLength: 1, maxLength: 97, pattern: PACKAGE_SPEC_RE.source },
      },
    },
  },
}

export interface WorkspacePydepsPackageEntry {
  name: string
  version: string
  requestedSpec: string
  installedAt: string
  source: string
}

export interface WorkspacePydepsManifest {
  schema: 1
  updatedAt: string
  indexUrl: string
  packages: Record<string, WorkspacePydepsPackageEntry>
}

export type PackageValidationResult =
  | { ok: true; specs: string[]; canonicalNames: string[] }
  | { ok: false; code: string; error: string }

export interface ResearchPackagesListResult {
  corePackages: Record<string, string>
  installedPackages: Record<string, WorkspacePydepsPackageEntry>
  indexUrl: string | null
  updatedAt: string | null
}

export interface ResearchPackagesInstallResult {
  ok: true
  indexUrl: string
  installed: WorkspacePydepsPackageEntry[]
  skippedBasePackages: string[]
  manifest: WorkspacePydepsManifest
}

export interface ResearchPackagesToolHandler {
  list(workspaceId: string): ResearchPackagesListResult
  validateInstall(workspaceId: string, packages: unknown): PackageValidationResult
  install(
    workspaceId: string,
    specs: string[],
    opts?: { signal?: AbortSignal },
  ): Promise<ResearchPackagesInstallResult>
}

export class ResearchPackagesError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "ResearchPackagesError"
  }
}

export function canonicalizePackageName(name: string): string {
  return name.trim().replace(/[-_.]+/g, "-").toLowerCase()
}

export function readLockedCorePackages(engineDir: string): Record<string, string> {
  const lockPath = path.join(engineDir, "requirements.lock")
  const out: Record<string, string> = {}
  try {
    if (existsSync(lockPath)) {
      const raw = readFileSync(lockPath, "utf8")
      for (const line of raw.split(/\r?\n/)) {
        const clean = line.split("#", 1)[0]!.trim()
        if (!clean) continue
        const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)==([A-Za-z0-9.+_-]+)$/.exec(clean)
        if (m) out[canonicalizePackageName(m[1]!)] = m[2]!
      }
    }
  } catch {
    // 回退内置锁定清单
  }
  if (Object.keys(out).length === 0) return { ...FALLBACK_CORE_LOCKED_PACKAGES }
  return out
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function assertSafeDir(dir: string, label: string): string {
  const st = lstatSync(dir)
  if (!isSecureDirStat(st)) {
    throw new ResearchPackagesError("unsafe_directory", `${label} 存在符号链接或非安全目录权限`)
  }
  return realpathSync(dir)
}

function ensureSafeWorkspacePydepsDir(workspaceRoot: string, configuredPydeps?: string): string {
  const rootReal = assertSafeDir(workspaceRoot, "工作区根目录")
  const pydepsDir = configuredPydeps ?? path.join(workspaceRoot, "pydeps")
  if (path.resolve(pydepsDir) !== path.join(path.resolve(workspaceRoot), "pydeps")) {
    throw new ResearchPackagesError("unsafe_directory", "pydeps 目录位置越界")
  }
  if (!existsSync(pydepsDir)) {
    mkdirSync(pydepsDir, { recursive: true, mode: 0o700 })
  }
  const st = lstatSync(pydepsDir)
  if (!isSecureDirStat(st)) {
    throw new ResearchPackagesError("unsafe_directory", "pydeps 目录不能是符号链接")
  }
  const pydepsReal = realpathSync(pydepsDir)
  if (!pydepsReal.startsWith(rootReal + path.sep)) {
    throw new ResearchPackagesError("unsafe_directory", "pydeps 真实路径超出工作区根目录")
  }
  return pydepsDir
}

export function readWorkspacePydepsManifest(workspaceRoot: string): WorkspacePydepsManifest | null {
  if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) return null
  const manifestPath = path.join(workspaceRoot, "pydeps.json")
  let st
  try {
    st = lstatSync(manifestPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
    return null
  }
  if (!isSecureFileStat(st, null, { singleLink: true }) || st.size <= 0 || st.size > MAX_MANIFEST_BYTES) {
    return null
  }
  let fd: number | undefined
  try {
    fd = openSync(manifestPath, SAFE_READ_OPEN_FLAGS)
    const fstat = fstatSync(fd)
    if (!isSecureFileStat(fstat, null, { singleLink: true }) || fstat.size !== st.size) return null
    const buf = Buffer.alloc(fstat.size)
    let offset = 0
    let n = 0
    while (offset < buf.length && (n = readSync(fd, buf, offset, buf.length - offset, null)) > 0) {
      offset += n
    }
    if (offset !== buf.length) return null
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf))
    if (!isPlainRecord(parsed) || parsed.schema !== 1 || typeof parsed.updatedAt !== "string" || typeof parsed.indexUrl !== "string" || !isPlainRecord(parsed.packages)) {
      return null
    }
    const packages: Record<string, WorkspacePydepsPackageEntry> = Object.create(null)
    for (const [k, v] of Object.entries(parsed.packages)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue
      if (!isPlainRecord(v)) return null
      if (
        typeof v.name !== "string" ||
        typeof v.version !== "string" ||
        typeof v.requestedSpec !== "string" ||
        typeof v.installedAt !== "string" ||
        typeof v.source !== "string"
      ) {
        return null
      }
      packages[k] = {
        name: v.name,
        version: v.version,
        requestedSpec: v.requestedSpec,
        installedAt: v.installedAt,
        source: v.source,
      }
    }
    return {
      schema: 1,
      updatedAt: parsed.updatedAt,
      indexUrl: parsed.indexUrl,
      packages,
    }
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function writeManifestAtomic(workspaceRoot: string, manifest: WorkspacePydepsManifest): void {
  const target = path.join(workspaceRoot, "pydeps.json")
  const tmp = path.join(workspaceRoot, `.pydeps-${randomUUID()}.json.tmp`)
  const raw = JSON.stringify(manifest, null, 2) + "\n"
  let fd: number | undefined
  try {
    fd = openSync(tmp, SAFE_WRITE_EXCL_FLAGS, 0o600)
    writeFileSync(fd, raw, "utf8")
    safeFchmodSync(fd, 0o600)
    closeSync(fd)
    fd = undefined
    renameSync(tmp, target)
    finalizeFileMode(target, 0o600)
  } catch (err) {
    if (fd !== undefined) try { closeSync(fd) } catch {}
    try { if (existsSync(tmp)) unlinkSync(tmp) } catch {}
    throw err
  }
}

export function findUvBinary(opts: { harnessRoot: string; uvBin?: string }): string | null {
  if (opts.uvBin && existsSync(opts.uvBin)) return opts.uvBin
  const envBin = process.env.KAUSAL_UV_BIN ?? process.env.KILLSTATA_UV_BIN
  if (envBin && existsSync(envBin)) return envBin
  const uvName = process.platform === "win32" ? "uv.exe" : "uv"
  const candidates: string[] = [path.join(opts.harnessRoot, "runtime", uvName)]
  const home = homedir()
  if (process.platform === "win32") {
    const userProfile = process.env.USERPROFILE || home
    const localAppData = process.env.LOCALAPPDATA || path.join(userProfile, "AppData", "Local")
    candidates.push(
      path.join(userProfile, ".local", "bin", "uv.exe"),
      path.join(localAppData, "Programs", "uv", "uv.exe"),
    )
  } else {
    candidates.push(path.join(home, ".local", "bin", "uv"))
  }
  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }
  const onPath = Bun.which(uvName)
  return onPath && existsSync(onPath) ? onPath : null
}

function buildIsolatedUvEnv(pythonBin: string, uvCacheDir: string, networkEnv: NodeJS.ProcessEnv): Record<string, string> {
  const base: Record<string, string> = {
    UV_CACHE_DIR: uvCacheDir,
    PYTHONNOUSERSITE: "1",
    NO_COLOR: "1",
    CLICOLOR: "0",
  }
  for (const key of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE"]) {
    const v = networkEnv[key]
    if (typeof v === "string" && v.trim()) base[key] = v
  }
  return buildPythonSubprocessEnv(pythonBin, base, process.env)
}

function runUvCommand(
  uvBin: string,
  args: string[],
  opts: { env: Record<string, string>; cwd: string; stdinText?: string; timeoutMs: number; signal?: AbortSignal },
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; aborted: boolean }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new ResearchPackagesError("aborted", "扩展包安装已取消。"))
      return
    }
    const child = spawn(uvBin, args, {
      cwd: opts.cwd,
      env: opts.env,
      windowsHide: process.platform === "win32",
      stdio: ["pipe", "pipe", "pipe"],
    })
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let timedOut = false
    let aborted = false
    let settled = false

    const cleanup = () => {
      clearTimeout(timer)
      opts.signal?.removeEventListener("abort", onAbort)
    }

    const killChild = () => {
      try { child.kill("SIGTERM") } catch {}
      setTimeout(() => { try { child.kill("SIGKILL") } catch {} }, 500).unref?.()
    }

    const onAbort = () => {
      aborted = true
      killChild()
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      killChild()
    }, Math.max(1, opts.timeoutMs))

    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes + chunk.length <= MAX_SUBPROCESS_OUTPUT_BYTES) {
        outChunks.push(chunk)
        outBytes += chunk.length
      }
    })
    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes + chunk.length <= MAX_SUBPROCESS_OUTPUT_BYTES) {
        errChunks.push(chunk)
        errBytes += chunk.length
      }
    })
    child.on("error", (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    })
    child.on("close", (code) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({
        exitCode: code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        timedOut,
        aborted,
      })
    })
    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText, "utf8")
    }
    child.stdin.end()
  })
}

function parseFrozenPins(stdout: string): Array<{ raw: string; name: string; canonical: string; version: string }> {
  const pins: Array<{ raw: string; name: string; canonical: string; version: string }> = []
  for (const line of stdout.split(/\r?\n/)) {
    const clean = line.split("#", 1)[0]!.trim()
    if (!clean) continue
    // 忽略编辑安装或本地路径输出，只采集标准 == 钉死版本
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)==([A-Za-z0-9.+_-]+)$/.exec(clean)
    if (!m) continue
    pins.push({
      raw: `${m[1]!}==${m[2]!}`,
      name: m[1]!,
      canonical: canonicalizePackageName(m[1]!),
      version: m[2]!,
    })
  }
  return pins
}

function scanStagingSite(stagingSite: string, protectedSet: ReadonlySet<string>): void {
  const walk = (dir: string, depth: number) => {
    const entries = readdirSync(dir)
    for (const entry of entries) {
      const full = path.join(dir, entry)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) {
        throw new ResearchPackagesError("unsafe_artifact", `安装产物包含禁止的符号链接：${entry}`)
      }
      if (depth === 0) {
        const lower = entry.toLowerCase()
        const stemLower = entry.replace(/\.py$/i, "").replace(/\..*$/, "").toLowerCase()
        if (stemLower === "sitecustomize" || stemLower === "usercustomize" || lower.endsWith(".pth")) {
          throw new ResearchPackagesError("unsafe_artifact", `安装产物包含禁止的启动钩子文件：${entry}`)
        }
        if (entry.endsWith(".dist-info")) {
          const base = entry.slice(0, -".dist-info".length)
          const pkgPart = base.replace(/-[0-9][A-Za-z0-9.+_-]*$/, "")
          const canon = canonicalizePackageName(pkgPart)
          if (protectedSet.has(canon)) {
            throw new ResearchPackagesError("core_package_shadowed", `安装产物试图覆盖受保护核心包：${pkgPart}`)
          }
        } else {
          const stem = entry.replace(/\.py$/i, "").replace(/\..*$/, "")
          if (CORE_TOP_LEVEL_MODULES.has(stem) || protectedSet.has(canonicalizePackageName(stem))) {
            throw new ResearchPackagesError("core_package_shadowed", `安装产物试图覆盖核心模块：${entry}`)
          }
        }
      }
      if (st.isDirectory()) {
        walk(full, depth + 1)
      } else if (!st.isFile()) {
        throw new ResearchPackagesError("unsafe_artifact", `安装产物包含非常规文件：${entry}`)
      }
    }
  }
  walk(stagingSite, 0)
}

function mergeVerifiedTree(srcDir: string, destDir: string): void {
  const entries = readdirSync(srcDir)
  for (const entry of entries) {
    const src = path.join(srcDir, entry)
    const dst = path.join(destDir, entry)
    const srcStat = lstatSync(src)
    if (srcStat.isSymbolicLink()) {
      throw new ResearchPackagesError("unsafe_artifact", `拒绝提升符号链接：${entry}`)
    }
    if (existsSync(dst)) {
      const dstStat = lstatSync(dst)
      if (dstStat.isSymbolicLink()) {
        throw new ResearchPackagesError("unsafe_artifact", `目标目录存在符号链接：${entry}`)
      }
      if (srcStat.isDirectory() && dstStat.isDirectory()) {
        mergeVerifiedTree(src, dst)
        continue
      }
      safeRmSync(dst, { recursive: true, force: true })
    }
    if (srcStat.isDirectory()) {
      mkdirSync(dst, { recursive: true, mode: 0o700 })
      mergeVerifiedTree(src, dst)
    } else if (srcStat.isFile()) {
      copyFileSync(src, dst)
    }
  }
}

export function createResearchPackagesHandler(opts: {
  pythonBin: string
  harnessRoot: string
  engineDir: string
  workspace: WorkspacePaths | ((workspaceId: string) => WorkspacePaths)
  uvBin?: string
  uvTimeoutMs?: number
}): ResearchPackagesToolHandler {
  const resolveWorkspace = (workspaceId: string): WorkspacePaths =>
    typeof opts.workspace === "function" ? opts.workspace(workspaceId) : opts.workspace
  const initialDefaultPythonBin = resolveActivePythonBin()
  const getActivePythonBin = (): string =>
    opts.pythonBin === initialDefaultPythonBin ? resolveActivePythonBin() : opts.pythonBin

  const coreLocked = readLockedCorePackages(opts.engineDir)
  const staticProtected = new Set<string>([CORE_ENGINE_PACKAGE, "within-py", "within", ...Object.keys(coreLocked)])

  const list = (workspaceId: string): ResearchPackagesListResult => {
    const w = resolveWorkspace(workspaceId)
    const manifest = readWorkspacePydepsManifest(w.root)
    return {
      corePackages: { ...coreLocked },
      installedPackages: manifest ? { ...manifest.packages } : {},
      indexUrl: manifest?.indexUrl ?? null,
      updatedAt: manifest?.updatedAt ?? null,
    }
  }

  const validateInstall = (_workspaceId: string, packages: unknown): PackageValidationResult => {
    if (!Array.isArray(packages) || packages.length < 1 || packages.length > MAX_INSTALL_PACKAGES) {
      return {
        ok: false,
        code: "invalid_packages",
        error: `packages 必须是包含 1 到 ${MAX_INSTALL_PACKAGES} 个包名的数组`,
      }
    }
    const specs: string[] = []
    const canonicalNames: string[] = []
    const seen = new Set<string>()
    for (const raw of packages) {
      if (typeof raw !== "string") {
        return { ok: false, code: "invalid_package_spec", error: "包名必须是字符串" }
      }
      const spec = raw.trim()
      if (!spec || spec.startsWith("-") || spec.includes("..") || spec.includes("/") || spec.includes("\\") || !PACKAGE_SPEC_RE.test(spec)) {
        return {
          ok: false,
          code: "invalid_package_spec",
          error: `非法的包名或版本声明：${raw}（仅允许合法 PyPI 包名及可选 == 精确版本，禁止 URL、路径、参数或范围比较符）`,
        }
      }
      const pkgName = spec.split("==")[0]!
      const canonical = canonicalizePackageName(pkgName)
      if (seen.has(canonical)) {
        return {
          ok: false,
          code: "duplicate_package",
          error: `存在重复的目标包：${canonical}`,
        }
      }
      if (staticProtected.has(canonical)) {
        return {
          ok: false,
          code: "core_package_protected",
          error: `禁止覆盖或重新安装受保护的核心基础包：${pkgName}`,
        }
      }
      seen.add(canonical)
      specs.push(spec)
      canonicalNames.push(canonical)
    }
    return { ok: true, specs, canonicalNames }
  }

  const install = async (
    workspaceId: string,
    specs: string[],
    callOpts: { signal?: AbortSignal } = {},
  ): Promise<ResearchPackagesInstallResult> => {
    const checked = validateInstall(workspaceId, specs)
    if (!checked.ok) {
      throw new ResearchPackagesError(checked.code, checked.error)
    }
    const uvBin = findUvBinary({ harnessRoot: opts.harnessRoot, uvBin: opts.uvBin })
    if (!uvBin) {
      throw new ResearchPackagesError("uv_not_found", "未找到 uv 包管理工具，无法安装工作区扩展包。")
    }

    const w = resolveWorkspace(workspaceId)
    const pydepsDir = ensureSafeWorkspacePydepsDir(w.root, w.pydeps)
    const stagingDir = path.join(w.root, `.pydeps-staging-${randomUUID()}`)
    const stagingSite = path.join(stagingDir, "site")
    const sharedUvCache = process.env.KAUSAL_UV_CACHE_DIR?.trim() || path.join(path.dirname(w.root), ".uv-cache")
    const uvCacheDir = sharedUvCache
    mkdirSync(stagingSite, { recursive: true, mode: 0o700 })
    mkdirSync(uvCacheDir, { recursive: true, mode: 0o700 })

    const activePythonBin = getActivePythonBin()
    const totalBudgetMs = opts.uvTimeoutMs ?? DEFAULT_UV_TIMEOUT_MS
    const deadline = Date.now() + totalBudgetMs
    const remainingMs = () => Math.max(0, deadline - Date.now())
    const netPlan = resolveUvNetworkPlan(process.env)
    const env = buildIsolatedUvEnv(activePythonBin, uvCacheDir, netPlan.env)

    try {
      // 1. Freeze base venv packages -> build protectedSet & constraints.txt
      const freezeRes = await runUvCommand(
        uvBin,
        ["pip", "freeze", "--no-config", "--python", activePythonBin],
        { env, cwd: stagingDir, timeoutMs: Math.min(30_000, remainingMs()), signal: callOpts.signal },
      )
      if (freezeRes.aborted || callOpts.signal?.aborted) {
        throw new ResearchPackagesError("aborted", "扩展包安装已取消。")
      }
      if (freezeRes.timedOut || freezeRes.exitCode !== 0) {
        throw new ResearchPackagesError(
          "uv_freeze_failed",
          `无法读取基础 Python 环境依赖清单：${freezeRes.stderr.trim().slice(0, 300) || `exit ${freezeRes.exitCode}`}`,
        )
      }
      const frozenBase = parseFrozenPins(freezeRes.stdout)
      const protectedSet = new Set<string>(staticProtected)
      const constraintMap = new Map<string, string>()
      for (const pin of frozenBase) {
        protectedSet.add(pin.canonical)
        constraintMap.set(pin.canonical, pin.raw)
      }
      for (const [canon, ver] of Object.entries(coreLocked)) {
        if (!constraintMap.has(canon)) constraintMap.set(canon, `${canon}==${ver}`)
      }

      // Check requested packages against dynamically frozen base venv too
      for (let i = 0; i < checked.canonicalNames.length; i++) {
        const canon = checked.canonicalNames[i]!
        if (protectedSet.has(canon)) {
          throw new ResearchPackagesError(
            "core_package_protected",
            `禁止覆盖或重装基础环境已内置的包：${checked.specs[i]!}`,
          )
        }
      }

      const constraintsFile = path.join(stagingDir, "constraints.txt")
      writeFileSync(constraintsFile, [...constraintMap.values()].sort().join("\n") + "\n", { encoding: "utf8", mode: 0o600 })

      // 2. Two-step resolve via configured PyPI mirrors (default TUNA -> PyPI)
      let usedMirror: string | null = null
      let compiledStdout = ""
      let lastErrText = ""
      const mirrors = netPlan.indexUrls.length > 0 ? netPlan.indexUrls : [...PACKAGE_MIRRORS]
      for (const mirror of mirrors) {
        const left = remainingMs()
        if (left <= 0 || callOpts.signal?.aborted) {
          throw new ResearchPackagesError(callOpts.signal?.aborted ? "aborted" : "uv_timeout", "扩展包解析超时或已取消。")
        }
        const compileRes = await runUvCommand(
          uvBin,
          [
            "pip",
            "compile",
            "-",
            "--no-config",
            "--quiet",
            "--no-header",
            "--no-annotate",
            "--only-binary=:all:",
            "--python",
            activePythonBin,
            "--constraints",
            constraintsFile,
            "--index-url",
            mirror,
            "--no-python-downloads",
          ],
          {
            env,
            cwd: stagingDir,
            stdinText: checked.specs.join("\n") + "\n",
            timeoutMs: left,
            signal: callOpts.signal,
          },
        )
        if (compileRes.aborted || callOpts.signal?.aborted) {
          throw new ResearchPackagesError("aborted", "扩展包安装已取消。")
        }
        if (compileRes.exitCode === 0 && !compileRes.timedOut) {
          usedMirror = mirror
          compiledStdout = compileRes.stdout
          break
        }
        lastErrText = compileRes.stderr.trim() || (compileRes.timedOut ? "timeout" : `exit ${compileRes.exitCode}`)
      }

      if (!usedMirror) {
        const safeErr = redact(lastErrText).slice(0, 300)
        const isConflict = /no solution found|are incompatible|unsatisfiable|because .* depends on/i.test(lastErrText)
        throw new ResearchPackagesError(
          isConflict ? "dependency_conflict_with_base_runtime" : "uv_compile_failed",
          isConflict
            ? `扩展包与受保护的基础运行环境版本不兼容：${safeErr}`
            : `扩展包依赖解析失败：${safeErr}`,
        )
      }

      // 3. Filter compiled pins so base packages are NEVER installed into pydeps/
      const resolvedPins = parseFrozenPins(compiledStdout)
      const skippedBasePackages: string[] = []
      const targetPins: Array<{ raw: string; name: string; canonical: string; version: string }> = []
      for (const pin of resolvedPins) {
        if (protectedSet.has(pin.canonical)) {
          skippedBasePackages.push(pin.raw)
          continue
        }
        targetPins.push(pin)
      }

      if (targetPins.length === 0) {
        throw new ResearchPackagesError("no_extension_packages", "解析后未产生需要安装的独立扩展包。")
      }

      // 4. Install filtered pins with --no-deps --only-binary=:all: into staging
      const casRoot = path.join(path.dirname(w.root), ".pydeps-cas")
      const casKey = computePydepsCasKey(activePythonBin, targetPins.map((p) => p.raw))
      const casEntry = path.join(casRoot, casKey)
      let casHit = false
      if (existsSync(path.join(casEntry, ".ready"))) {
        try {
          const copyTreeReflink = (srcDir: string, dstDir: string) => {
            mkdirSync(dstDir, { recursive: true, mode: 0o700 })
            for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
              if (entry.name === ".ready") continue
              const s = path.join(srcDir, entry.name)
              const d = path.join(dstDir, entry.name)
              if (entry.isSymbolicLink()) continue
              if (entry.isDirectory()) copyTreeReflink(s, d)
              else if (entry.isFile()) copyFileReflinkSync(s, d)
            }
          }
          copyTreeReflink(casEntry, stagingSite)
          casHit = true
        } catch {
          try { safeRmSync(stagingSite, { recursive: true, force: true }); mkdirSync(stagingSite, { recursive: true, mode: 0o700 }) } catch {}
          casHit = false
        }
      }
      if (!casHit) {
        const installLeft = remainingMs()
        if (installLeft <= 0 || callOpts.signal?.aborted) {
          throw new ResearchPackagesError(callOpts.signal?.aborted ? "aborted" : "uv_timeout", "扩展包下载安装超时或已取消。")
        }
        const installRes = await runUvCommand(
          uvBin,
          [
            "pip",
            "install",
            "--no-config",
            "--no-deps",
            "--only-binary=:all:",
            "--python",
            activePythonBin,
            "--index-url",
            usedMirror,
            "--target",
            stagingSite,
            "--no-python-downloads",
            ...targetPins.map((p) => p.raw),
          ],
          { env, cwd: stagingDir, timeoutMs: installLeft, signal: callOpts.signal },
        )
        if (installRes.aborted || callOpts.signal?.aborted) {
          throw new ResearchPackagesError("aborted", "扩展包安装已取消。")
        }
        if (installRes.timedOut || installRes.exitCode !== 0) {
          throw new ResearchPackagesError(
            installRes.timedOut ? "uv_timeout" : "uv_install_failed",
            `扩展包二进制 wheel 安装失败：${redact(installRes.stderr.trim()).slice(0, 300) || `exit ${installRes.exitCode}`}`,
          )
        }
      }

      // 5. Scan staging site for symlinks or shadowed core packages
      scanStagingSite(stagingSite, protectedSet)

      // 5b. Populate content-addressed pydeps CAS for cross-workspace reuse
      if (!casHit) {
        try {
          mkdirSync(casRoot, { recursive: true, mode: 0o700 })
          const casTmp = `${casEntry}.${process.pid}.${randomUUID()}.tmp`
          const copyTreeToCas = (srcDir: string, dstDir: string) => {
            mkdirSync(dstDir, { recursive: true, mode: 0o700 })
            for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
              const s = path.join(srcDir, entry.name)
              const d = path.join(dstDir, entry.name)
              if (entry.isSymbolicLink()) continue
              if (entry.isDirectory()) copyTreeToCas(s, d)
              else if (entry.isFile()) copyFileReflinkSync(s, d)
            }
          }
          copyTreeToCas(stagingSite, casTmp)
          writeFileSync(path.join(casTmp, ".ready"), "1\n", { mode: 0o600 })
          if (!existsSync(casEntry)) renameSync(casTmp, casEntry)
          else safeRmSync(casTmp, { recursive: true, force: true })
        } catch {}
      }

      // 6. Promote staging files into workspace/pydeps & atomically write pydeps.json
      mergeVerifiedTree(stagingSite, pydepsDir)

      const safeMirror = maskUrlAuth(usedMirror, true).masked ?? redact(usedMirror)
      const nowIso = new Date().toISOString()
      const requestedMap = new Map<string, string>()
      for (let i = 0; i < checked.canonicalNames.length; i++) {
        requestedMap.set(checked.canonicalNames[i]!, checked.specs[i]!)
      }
      const existing = readWorkspacePydepsManifest(w.root)
      const nextPackages: Record<string, WorkspacePydepsPackageEntry> = existing ? { ...existing.packages } : Object.create(null)
      const installed: WorkspacePydepsPackageEntry[] = []
      for (const pin of targetPins) {
        const entry: WorkspacePydepsPackageEntry = {
          name: pin.name,
          version: pin.version,
          requestedSpec: requestedMap.get(pin.canonical) ?? pin.raw,
          installedAt: nowIso,
          source: safeMirror,
        }
        nextPackages[pin.canonical] = entry
        installed.push(entry)
      }
      const manifest: WorkspacePydepsManifest = {
        schema: 1,
        updatedAt: nowIso,
        indexUrl: safeMirror,
        packages: nextPackages,
      }
      writeManifestAtomic(w.root, manifest)

      return {
        ok: true,
        indexUrl: safeMirror,
        installed,
        skippedBasePackages,
        manifest,
      }
    } finally {
      safeRmSync(stagingDir, { recursive: true, force: true })
    }
  }

  return { list, validateInstall, install }
}
