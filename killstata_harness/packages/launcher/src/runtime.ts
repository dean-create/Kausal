// Python环境只在最终路径创建；已就绪环境只复核，不原地更新或搬移venv。
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, closeSync, existsSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import path from "node:path"
import { verifyRelease } from "../../../scripts/release-manifest"
import { extractZipSafe, makeWritableBeforeRemove } from "./archive"
import { installLocalRelease, safeTarget, type InstalledRelease, type InstallOptions } from "./install"
import { processGroupRunning, stopProcessGroup } from "./process-group"

export const TUNA_PYPI_INDEX = "https://pypi.tuna.tsinghua.edu.cn/simple"
export const OFFICIAL_PYPI_INDEX = "https://pypi.org/simple"
export const NPMMIRROR_PYTHON_INSTALL = "https://registry.npmmirror.com/-/binary/python-build-standalone"

export type PreparationPhase = "checking" | "python" | "dependencies" | "verifying" | "ready"
export type PrepareOptions = InstallOptions & {
  signal?: AbortSignal
  onProgress?: (phase: PreparationPhase) => void
  onStatus?: (message: string) => void
  runtimeRoot?: string
  inPlace?: boolean
  installedRelease?: InstalledRelease
  offlineOnly?: boolean
}
export type ReadyRelease = {
  status: "runtime_ready"; release: InstalledRelease; environmentId: string; environmentDir: string; runtimeRoot: string; python: string
}
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")
const json = (file: string) => {
  if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error("Unsafe runtime receipt")
  return JSON.parse(readFileSync(file, "utf8"))
}

const WINDOWS_CORE_ENV_KEYS = [
  "SystemRoot", "SYSTEMDRIVE", "WINDIR", "TEMP", "TMP",
  "USERPROFILE", "PATHEXT", "ComSpec", "LOCALAPPDATA", "APPDATA", "OS",
] as const
const WINDOWS_CORE_ALLOW = new Map(WINDOWS_CORE_ENV_KEYS.map((k) => [k.toLowerCase(), k]))

export function venvPythonPath(environmentDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    const p = process.platform === "win32" ? path : path.win32
    return p.join(environmentDir, "venv", "Scripts", "python.exe")
  }
  return path.join(environmentDir, "venv/bin/python")
}

export function buildBootstrapEnv(
  runtime: string,
  platform: NodeJS.Platform = process.platform,
  hostEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (platform === "win32") {
    const p = process.platform === "win32" ? path : path.win32
    const winSafe: Record<string, string> = {}
    for (const [key, value] of Object.entries(hostEnv)) {
      if (value === undefined) continue
      if (/key|secret|token|password|credential|auth/i.test(key)) continue
      const canonical = WINDOWS_CORE_ALLOW.get(key.toLowerCase())
      if (canonical) winSafe[canonical] = value
    }
    const sysRoot = winSafe.SystemRoot || winSafe.WINDIR || "C:\\Windows"
    const system32 = p.join(sysRoot, "System32")
    const winPath = [system32, sysRoot, p.join(system32, "Wbem"), p.join(system32, "WindowsPowerShell", "v1.0")].join(";")
    return {
      ...winSafe,
      SystemRoot: sysRoot,
      PATH: winPath,
      HOME: p.join(runtime, "home"),
      UV_CACHE_DIR: p.join(runtime, "cache"),
      UV_PYTHON_INSTALL_DIR: p.join(runtime, "python"),
      UV_NO_CONFIG: "1",
      UV_PYTHON_PREFERENCE: "only-managed",
      PYTHONDONTWRITEBYTECODE: "1",
    }
  }
  return {
    PATH: "/usr/bin:/bin",
    HOME: path.join(runtime, "home"),
    UV_CACHE_DIR: path.join(runtime, "cache"),
    UV_PYTHON_INSTALL_DIR: path.join(runtime, "python"),
    UV_NO_CONFIG: "1",
    UV_PYTHON_PREFERENCE: "only-managed",
    PYTHONDONTWRITEBYTECODE: "1",
  }
}

function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal, timeout = 15 * 60 * 1000, onProcess?: (group: number | null) => void): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error("Preparation cancelled"))
  onProcess?.(0)
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, detached: process.platform !== "win32", windowsHide: process.platform === "win32", stdio: ["ignore", "pipe", "pipe"] })
    let stdout = "", stderr = "", failure: Error | undefined, stopping: Promise<void> | undefined
    let notifyClosed!: () => void
    const closed = new Promise<void>((done) => notifyClosed = done)
    const stopGroup = () => stopping ??= stopProcessGroup(child.pid, closed)
    child.stdout.on("data", (b) => { stdout = (stdout + b.toString()).slice(-65536) })
    child.stderr.on("data", (b) => { stderr = (stderr + b.toString()).slice(-65536) })
    const stop = (error: Error) => { if (failure) return; failure = error; void stopGroup().catch(() => {}) }
    const abort = () => stop(new Error("Preparation cancelled"))
    const timer = setTimeout(() => stop(new Error("Preparation timed out; retry to resume preparation")), timeout)
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
    child.once("error", (error) => stop(error))
    child.once("close", (code) => {
      notifyClosed(); clearTimeout(timer); signal?.removeEventListener("abort", abort)
      void (async () => {
        try {
          if (stopping || (child.pid && processGroupRunning(child.pid))) await stopGroup()
          onProcess?.(null)
        } catch (error) { reject(Object.assign(new Error(`Preparation process cleanup could not be confirmed: ${(error as Error).message}`), { code: "PREPARATION_UNCERTAIN" })); return }
        if (failure) reject(failure)
        else if (code !== 0) reject(new Error(`Preparation command failed (${code}): ${stderr.trim().slice(-2000)}`))
        else resolve(stdout.trim())
      })()
    })
    try { onProcess?.(child.pid ?? 0) } catch (error) { stop(error as Error) }
  })
}

function runtimeRoot(directory: string) {
  const root = safeTarget(directory), marker = path.join(root, "runtime-root.json")
  if (existsSync(root) && !existsSync(marker) && readdirSync(root).length) throw new Error("Runtime root must be empty or owned by Kausal")
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try { writeFileSync(marker, '{"schema":"killstata_runtime_root","version":1}\n', { flag: "wx", mode: 0o600 }) }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e }
  const value = json(marker)
  if (value.schema !== "killstata_runtime_root" || value.version !== 1) throw new Error("Invalid runtime ownership marker")
  return root
}

const probe = `import importlib, importlib.metadata as m, json, re, sys
assert sys.version_info[:2] == (3, 12), 'Python version mismatch'
requirements = json.loads(sys.argv[1])
aliases = {'scikit-learn':'sklearn', 'python-docx':'docx', 'charset-normalizer':'charset_normalizer'}
for name, version in requirements.items():
    assert m.version(name) == version, name + ' version mismatch'
    importlib.import_module(aliases.get(name, name.replace('-', '_')))
sys.path.insert(0, sys.argv[2])
import killstata_econometrics_engine
packages = {re.sub(r'[-_.]+', '-', d.metadata['Name']).lower(): d.version for d in m.distributions() if d.metadata['Name']}
print('KILLSTATA_RUNTIME_HEALTH=' + json.dumps({'version':list(sys.version_info[:3]), 'packages':dict(sorted(packages.items()))}, sort_keys=True))
`

function countRequirements(file: string): number {
  let count = 0
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (line.trim() && !line.startsWith("#")) count++
  }
  return count
}

function locateExtractedPython(rootDir: string): string {
  const candidates = process.platform === "win32"
    ? ["python.exe", "install/python.exe", "python/python.exe", "python/install/python.exe"]
    : ["bin/python3", "bin/python", "install/bin/python3", "install/bin/python", "python/bin/python3", "python/install/bin/python3"]
  for (const rel of candidates) {
    const full = path.join(rootDir, rel)
    if (!existsSync(full)) continue
    const st = lstatSync(full)
    if (st.isFile() && !st.isSymbolicLink()) return full
  }
  throw new Error("Extracted bundled Python executable was not found")
}

async function health(python: string, release: InstalledRelease, env: NodeJS.ProcessEnv, signal?: AbortSignal, onProcess?: (group: number | null) => void) {
  const requirements: Record<string, string> = {}
  for (const line of readFileSync(path.join(release.directory, release.manifest.python.requirements), "utf8").split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#")) continue
    const match = /^([A-Za-z0-9_.-]+)==([A-Za-z0-9.+-]+)$/.exec(line)
    if (!match) throw new Error("Unsupported Python requirement; exact versions are required")
    requirements[match[1]!] = match[2]!
  }
  const output = await run(python, ["-I", "-B", "-c", probe, JSON.stringify(requirements), path.join(release.directory, "engine/src")], release.directory, env, signal, 120000, onProcess)
  const line = output.split(/\r?\n/).filter((s) => s.startsWith("KILLSTATA_RUNTIME_HEALTH=")).at(-1)
  if (!line) throw new Error("Python health check did not return a receipt")
  const result = JSON.parse(line.slice("KILLSTATA_RUNTIME_HEALTH=".length))
  if (!Array.isArray(result.version) || result.version.length !== 3 || result.version[0] !== 3 || result.version[1] !== 12 || !Number.isSafeInteger(result.version[2])
    || !result.packages || typeof result.packages !== "object" || Array.isArray(result.packages) || !Object.keys(result.packages).length || Object.values(result.packages).some((v) => typeof v !== "string")) throw new Error("Invalid Python health receipt")
  return { healthSha256: hash(JSON.stringify(result)), pythonSha256: hash(readFileSync(realpathSync(python))), observed: result }
}

export async function prepareLocalRelease(source: string, options: PrepareOptions): Promise<ReadyRelease> {
  const status = (message: string) => { options.onStatus?.(message) }
  const progress = (phase: PreparationPhase) => { options.onProgress?.(phase); if (options.signal?.aborted) throw new Error("Preparation cancelled") }
  status("正在检查发行物与运行环境…")
  progress("checking")
  let release: InstalledRelease
  if (options.installedRelease) {
    release = options.installedRelease
    if (release.manifest.platform !== process.platform || release.manifest.arch !== process.arch) throw new Error("Release platform does not match this machine")
  } else if (options.inPlace) {
    const src = realpathSync(source)
    const manifestBytes = readFileSync(path.join(src, "release-manifest.json"))
    const id = hash(manifestBytes)
    if (options.expectedManifestSha256 && id !== options.expectedManifestSha256) throw new Error("Manifest digest mismatch")
    const manifest = await verifyRelease(src, { expectedManifestSha256: id })
    if (manifest.platform !== process.platform || manifest.arch !== process.arch) throw new Error("Release platform does not match this machine")
    release = { id, directory: src, status: "assets_installed", manifest }
  } else {
    release = await installLocalRelease(source, options)
  }
  const spec = release.manifest.python, uv = spec.provisioner
  if (!uv) throw new Error("Release has no bundled uv provisioner; install a complete release")
  const uvAsset = release.manifest.files.find((f) => f.path === uv.path)!
  const environmentId = hash(JSON.stringify({
    python: spec.requestedVersion,
    requirements: spec.requirementsSha256,
    uv: uvAsset.sha256,
    uvVersion: uv.version,
    target: uv.target,
    platform: process.platform,
    arch: process.arch,
    ...(spec.bundledPython ? { bundledPython: spec.bundledPython.sha256 } : {}),
    ...(spec.wheelhouse ? { wheelhouse: spec.wheelhouse.lockSha256 ?? spec.wheelhouse.count } : {}),
  }))
  const runtime = runtimeRoot(options.runtimeRoot ?? path.join(path.dirname(path.dirname(release.directory)), "runtime"))
  const environmentDir = safeTarget(path.join(runtime, "environments", environmentId)); mkdirSync(environmentDir, { recursive: true, mode: 0o700 })
  const marker = path.join(environmentDir, "environment.json")
  if (!existsSync(marker) && readdirSync(environmentDir).length) throw new Error("Unknown environment contents; refusing to overwrite")
  try { writeFileSync(marker, JSON.stringify({ schema: "killstata_python_environment", version: 1, environmentId }) + "\n", { flag: "wx", mode: 0o600 }) }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e }
  const owned = json(marker)
  if (owned.schema !== "killstata_python_environment" || owned.version !== 1 || owned.environmentId !== environmentId) throw new Error("Environment ownership mismatch")
  const lock = path.join(environmentDir, ".prepare.lock")
  let fd: number
  try { fd = openSync(lock, "wx", 0o600) }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Python preparation is already running or was interrupted; inspect the preparation lock"); throw e }
  const python = venvPythonPath(environmentDir), readyFile = path.join(environmentDir, "ready.json")
  const result: ReadyRelease = { status: "runtime_ready", release, environmentId, environmentDir, runtimeRoot: runtime, python }
  let retainLock = false
  const recordProcess = (group: number | null) => {
    try {
      const contents = JSON.stringify({ schema: "killstata_preparation_lock", version: 1, pid: process.pid, environmentId, state: group === 0 ? "starting" : group === null ? "idle" : "running", ...(group ? { processGroup: group } : {}) }) + "\n"
      ftruncateSync(fd, 0); writeSync(fd, contents, 0, "utf8")
    } catch (error) { throw Object.assign(new Error(`Cannot record preparation process: ${(error as Error).message}`), { code: "PREPARATION_UNCERTAIN" }) }
  }
  // Bootstrap不继承模型密钥或开发配置；uv只能使用发行物与独立运行时。
  const env = buildBootstrapEnv(runtime)
  try {
    recordProcess(null)
    for (const dir of [env.HOME!, env.UV_CACHE_DIR!, env.UV_PYTHON_INSTALL_DIR!]) { safeTarget(dir); mkdirSync(dir, { recursive: true, mode: 0o700 }) }
    if (existsSync(readyFile)) {
      const ready = json(readyFile)
      try {
        const observed = await health(python, release, env, options.signal, recordProcess)
        if (ready.schema !== "killstata_python_ready" || ready.version !== 1 || ready.environmentId !== environmentId || ready.healthSha256 !== observed.healthSha256 || ready.pythonSha256 !== observed.pythonSha256) throw new Error("Runtime integrity changed")
      } catch (error) { if (options.signal?.aborted || (error as NodeJS.ErrnoException).code === "PREPARATION_UNCERTAIN") throw error; throw new Error(`Runtime integrity/health check failed; existing environment was preserved: ${(error as Error).message}`) }
      status("正在准备就绪…")
      progress("ready"); return result
    }
    const provisioner = path.join(release.directory, uv.path)
    const version = await run(provisioner, ["--version"], release.directory, env, options.signal, 20000, recordProcess)
    if (!version.startsWith(`uv ${uv.version} `) || !version.includes(uv.target)) throw new Error("Bundled uv version/target mismatch")
    progress("python")
    const venvDir = path.dirname(path.dirname(python))
    if (spec.bundledPython) {
      const bp = spec.bundledPython
      const listedBp = release.manifest.files.find((f) => f.path === bp.path)
      if (!listedBp || listedBp.sha256 !== bp.sha256) throw new Error("Bundled Python manifest entry mismatch")
      const bundledArchive = path.join(release.directory, bp.path)
      if (!existsSync(bundledArchive) || !lstatSync(bundledArchive).isFile() || lstatSync(bundledArchive).isSymbolicLink()) throw new Error("Bundled Python archive is missing or unsafe")
      if (hash(readFileSync(bundledArchive)) !== bp.sha256) throw new Error("Bundled Python archive SHA-256 mismatch")
      const versionTag = bp.version ?? spec.requestedVersion
      if (!/^[A-Za-z0-9._-]+$/.test(versionTag) || versionTag === "." || versionTag === "..") throw new Error("Invalid bundled Python version tag")
      const pythonDir = safeTarget(path.join(env.UV_PYTHON_INSTALL_DIR!, versionTag))
      const readyMarker = path.join(pythonDir, ".bundled-ready.json")
      let extractedPython: string | undefined
      if (existsSync(readyMarker)) {
        try {
          if (json(readyMarker).sha256 === bp.sha256) extractedPython = locateExtractedPython(pythonDir)
        } catch { extractedPython = undefined }
      }
      if (!extractedPython) {
        status(`正在解压随包 Python ${spec.requestedVersion} 运行时…`)
        const staging = safeTarget(path.join(env.UV_PYTHON_INSTALL_DIR!, `.${versionTag}.extract-${process.pid}-${Date.now()}`))
        try {
          await extractZipSafe(bundledArchive, staging, { maxEntries: 8192, maxTotalBytes: 512 * 1024 ** 2, signal: options.signal })
          writeFileSync(path.join(staging, ".bundled-ready.json"), JSON.stringify({ schema: "killstata_bundled_python", version: 1, sha256: bp.sha256 }) + "\n", { mode: 0o600 })
          if (existsSync(pythonDir)) { makeWritableBeforeRemove(pythonDir); rmSync(pythonDir, { recursive: true, force: true }) }
          renameSync(staging, pythonDir)
        } finally {
          if (existsSync(staging)) { makeWritableBeforeRemove(staging); rmSync(staging, { recursive: true, force: true }) }
        }
        extractedPython = locateExtractedPython(pythonDir)
      }
      if (process.platform !== "win32") chmodSync(extractedPython, 0o755)
      status("正在创建隔离计算环境…")
      await run(provisioner, ["venv", "--offline", "--no-python-downloads", "--python", extractedPython, "--clear", venvDir], release.directory, env, options.signal, undefined, recordProcess)
    } else {
      status(`正在准备独立 Python ${spec.requestedVersion} 运行时…`)
      try {
        await run(provisioner, ["venv", "--python", spec.requestedVersion, "--clear", venvDir], release.directory, { ...env, UV_PYTHON_INSTALL_MIRROR: NPMMIRROR_PYTHON_INSTALL }, options.signal, undefined, recordProcess)
      } catch (error) {
        if (options.signal?.aborted || options.offlineOnly) throw error
        status("国内 Python 镜像不可用，正在自动回退官方源…")
        await run(provisioner, ["venv", "--python", spec.requestedVersion, "--clear", venvDir], release.directory, env, options.signal, undefined, recordProcess)
      }
    }
    progress("dependencies")
    const requirementsPath = path.join(release.directory, spec.requirements)
    const reqCount = countRequirements(requirementsPath)
    const reqLabel = reqCount > 0 ? `${reqCount} 项` : ""
    if (spec.wheelhouse) {
      const whDir = path.join(release.directory, spec.wheelhouse.dir)
      if (!existsSync(whDir) || lstatSync(whDir).isSymbolicLink() || !lstatSync(whDir).isDirectory()) throw new Error("Release wheelhouse directory is missing or unsafe")
      status(`正在离线安装 ${reqLabel}计量依赖…`)
      const bundledLock = spec.wheelhouse.lockPath
      try {
        await run(provisioner, ["pip", "install", "--offline", "--no-index", "--find-links", whDir, "--only-binary=:all:", "--python", python, "-r", bundledLock ? path.join(release.directory, bundledLock) : requirementsPath], release.directory, env, options.signal, undefined, recordProcess)
      } catch (error) {
        if (options.signal?.aborted || (error as NodeJS.ErrnoException).code === "PREPARATION_UNCERTAIN") throw error
        if (bundledLock || options.offlineOnly) {
          throw new Error(`随包计算环境安装失败。请检查磁盘空间和写入权限，或重新下载安装包后重试。\n${(error as Error).message}`)
        }
        status("离线依赖安装未完成，正在通过清华 TUNA 镜像补齐依赖…")
        try {
          await run(provisioner, ["pip", "install", "--find-links", whDir, "--index-url", TUNA_PYPI_INDEX, "--python", python, "-r", requirementsPath], release.directory, env, options.signal, undefined, recordProcess)
        } catch (tunaError) {
          if (options.signal?.aborted) throw tunaError
          status("清华 TUNA 镜像不可用，正在自动回退官方 PyPI 源…")
          await run(provisioner, ["pip", "install", "--find-links", whDir, "--index-url", OFFICIAL_PYPI_INDEX, "--python", python, "-r", requirementsPath], release.directory, env, options.signal, undefined, recordProcess)
        }
      }
    } else {
      status(`正在通过清华 TUNA 镜像安装 ${reqLabel}计量依赖…`)
      try {
        await run(provisioner, ["pip", "install", "--index-url", TUNA_PYPI_INDEX, "--python", python, "-r", requirementsPath], release.directory, env, options.signal, undefined, recordProcess)
      } catch (tunaError) {
        if (options.signal?.aborted || options.offlineOnly) throw tunaError
        status("清华 TUNA 镜像不可用，正在自动回退官方 PyPI 源…")
        await run(provisioner, ["pip", "install", "--index-url", OFFICIAL_PYPI_INDEX, "--python", python, "-r", requirementsPath], release.directory, env, options.signal, undefined, recordProcess)
      }
    }
    progress("verifying")
    status("正在验证 Python 与计量引擎（首次导入可能较慢）…")
    const observed = await health(python, release, env, options.signal, recordProcess)
    const temp = path.join(environmentDir, ".ready-pending.json")
    writeFileSync(temp, JSON.stringify({ schema: "killstata_python_ready", version: 1, environmentId, ...observed }, null, 2) + "\n", { mode: 0o600 })
    renameSync(temp, readyFile)
    status("正在准备就绪…")
    progress("ready"); return result
  } catch (error) { retainLock = (error as NodeJS.ErrnoException).code === "PREPARATION_UNCERTAIN"; throw error }
  finally { closeSync(fd); if (!retainLock) unlinkSync(lock) }
}
