// 本机 Python 两层探测、解释器切换与按需隔离补装（零黑框、不污染用户全局环境）。
import { execFile, spawn } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import type {
  PythonCandidateInfo,
  PythonCandidateSource,
  PythonIncompatiblePackage,
  PythonInstallProgress,
  PythonRuntimeMode,
  PythonRuntimeStatusView,
} from "../../../packages/contract/src"
import { paths } from "./config"
import {
  clearPythonReadRootsCache,
  dataDir,
  pythonBinFor,
  readSelectedPythonPath,
  runtimeDir,
  uvPythonDir,
  writeSelectedPythonPath,
} from "./env"
import { closeSharedReadonlyPythonPool } from "./readonly-python-pool"
import { redact } from "./redact"
import { BoundedJsonError, fail, json, readBoundedJson } from "./routes/context"

const execFileAsync = promisify(execFile)

export const MIN_PYTHON_MAJOR = 3
export const MIN_PYTHON_MINOR = 12
export const TUNA_PYPI_INDEX = "https://pypi.tuna.tsinghua.edu.cn/simple"
export const OFFICIAL_PYPI_INDEX = "https://pypi.org/simple"
export const NPMMIRROR_PYTHON_INSTALL = "https://registry.npmmirror.com/-/binary/python-build-standalone"

/** 20 项核心计量/数据/文档依赖的最低兼容版本基线（允许复用本机已有兼容环境，缺包则进隔离 venv 按 requirements.lock 补齐）。 */
export const CORE_PACKAGE_MIN_VERSIONS: Readonly<Record<string, string>> = {
  pydantic: "2.5.0",
  pandas: "2.0.0",
  numpy: "1.26.0",
  scipy: "1.12.0",
  statsmodels: "0.14.0",
  linearmodels: "6.0.0",
  pyfixest: "0.25.0",
  rdrobust: "1.2.0",
  matplotlib: "3.8.0",
  "scikit-learn": "1.4.0",
  pyarrow: "15.0.0",
  openpyxl: "3.1.0",
  xlrd: "2.0.0",
  "python-docx": "1.1.0",
  duckdb: "1.0.0",
  pyreadstat: "1.2.0",
  pypdf: "4.0.0",
  "charset-normalizer": "3.0.0",
  statspai: "1.50.0",
  "stata-code": "0.19.0",
}

const CORE_NAMES = Object.keys(CORE_PACKAGE_MIN_VERSIONS)
const PROBE_CACHE_TTL_MS = 30_000
const MAX_CANDIDATES = 12
const PROBE_SCRIPT = "import importlib.metadata as m, json, sys\npkgs = json.loads(sys.argv[1])\nout = {}\nfor n in pkgs:\n  try: out[n] = m.version(n)\n  except Exception: pass\nprint(json.dumps({'version': f'{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}', 'packages': out}))"

export function parseVersionTuple(raw: string): [number, number, number] | null {
  const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(raw.trim())
  return m ? [Number(m[1]), Number(m[2] ?? "0"), Number(m[3] ?? "0")] : null
}

export function compareVersions(a: string, b: string): number {
  const ta = parseVersionTuple(a), tb = parseVersionTuple(b)
  if (!ta || !tb) return a.localeCompare(b)
  for (let i = 0; i < 3; i++) if (ta[i]! !== tb[i]!) return ta[i]! - tb[i]!
  return 0
}

export function isPythonVersionCompatible(version: string | null): boolean {
  const t = version ? parseVersionTuple(version) : null
  return !!t && (t[0] > MIN_PYTHON_MAJOR || (t[0] === MIN_PYTHON_MAJOR && t[1] >= MIN_PYTHON_MINOR))
}

export function evaluateCorePackages(installed: Readonly<Record<string, string>>) {
  const missingPackages: string[] = []
  const incompatiblePackages: PythonIncompatiblePackage[] = []
  let installedCoreCount = 0
  for (const [name, minRequired] of Object.entries(CORE_PACKAGE_MIN_VERSIONS)) {
    const found = installed[name]
    if (!found) { missingPackages.push(name); continue }
    if (compareVersions(found, minRequired) < 0) { incompatiblePackages.push({ name, installed: found, minRequired }); continue }
    installedCoreCount++
  }
  return { installedCoreCount, missingPackages, incompatiblePackages }
}

export function findUvBinary(platform: NodeJS.Platform = process.platform): string | null {
  const exe = platform === "win32" ? "uv.exe" : "uv"
  const envUv = process.env.KAUSAL_UV_BIN ?? process.env.KILLSTATA_UV_BIN
  if (envUv && envUv.trim()) {
    try { if (existsSync(envUv.trim()) && statSync(envUv.trim()).isFile()) return envUv.trim() } catch {}
  }
  const home = homedir()
  const candidates = [
    path.join(paths.harnessRoot, "runtime", exe),
    path.join(path.dirname(process.execPath), exe),
    path.join(home, ".local", "bin", exe),
    path.join(home, ".cargo", "bin", exe),
    ...(platform === "darwin" ? ["/opt/homebrew/bin/uv", "/usr/local/bin/uv"] : []),
  ]
  for (const c of candidates) {
    try { if (existsSync(c) && statSync(c).isFile()) return c } catch {}
  }
  for (const dir of (process.env.PATH ?? "").split(platform === "win32" ? ";" : ":")) {
    if (!dir.trim()) continue
    const full = path.join(dir.trim(), exe)
    try { if (existsSync(full) && statSync(full).isFile()) return full } catch {}
  }
  return null
}

function sourceLabel(source: PythonCandidateSource, candidatePath: string): string {
  if (source === "env_override") return "环境变量指定 Python"
  if (source === "selected") return "已选定 Python"
  if (source === "kausal_venv") return "Kausal 独立隔离环境"
  if (source === "conda") {
    const m = /[/\\]envs[/\\]([^/\\]+)[/\\]/i.exec(candidatePath)
    return m ? `Conda (${m[1]})` : "Conda (base)"
  }
  if (source === "pyenv") {
    const m = /[/\\]versions[/\\]([^/\\]+)[/\\]/i.exec(candidatePath)
    return m ? `pyenv (${m[1]})` : "pyenv Python"
  }
  return "系统 Python"
}

function listCondaPythons(platform: NodeJS.Platform, home: string): string[] {
  const out: string[] = []
  const relPy = platform === "win32" ? "python.exe" : path.join("bin", "python")
  const bases = new Set<string>(process.env.CONDA_PREFIX ? [process.env.CONDA_PREFIX] : [])
  for (const name of ["miniconda3", "anaconda3", "miniforge3", "mambaforge", "Miniconda3", "Anaconda3"]) {
    bases.add(path.join(home, name))
    if (platform === "win32" && process.env.LOCALAPPDATA) bases.add(path.join(process.env.LOCALAPPDATA, name))
  }
  if (platform === "darwin") { bases.add("/opt/homebrew/Caskroom/miniconda/base"); bases.add("/opt/anaconda3") }
  for (const base of bases) {
    const basePy = path.join(base, relPy)
    if (existsSync(basePy)) out.push(basePy)
    const envsDir = path.join(base, "envs")
    try {
      if (existsSync(envsDir) && statSync(envsDir).isDirectory()) {
        for (const entry of readdirSync(envsDir).slice(0, 12)) {
          const envPy = path.join(envsDir, entry, relPy)
          if (existsSync(envPy)) out.push(envPy)
        }
      }
    } catch {}
  }
  return out
}

function listPyenvPythons(platform: NodeJS.Platform, home: string): string[] {
  if (platform === "win32") return []
  const dir = path.join(home, ".pyenv", "versions")
  if (!existsSync(dir)) return []
  const out: string[] = []
  try {
    for (const entry of readdirSync(dir).sort().reverse()) {
      if (!/^3\.(1[2-9]|[2-9]\d)/.test(entry)) continue
      const py = path.join(dir, entry, "bin", "python")
      if (existsSync(py)) out.push(py)
    }
  } catch {}
  return out
}

async function listSystemPythons(platform: NodeJS.Platform): Promise<string[]> {
  const out: string[] = []
  if (platform === "win32") {
    try {
      const { stdout } = await execFileAsync("py", ["-0p"], { timeout: 3000, windowsHide: true })
      for (const line of stdout.split(/\r?\n/)) {
        const m = /([A-Za-z]:\\[^\r\n]+python\.exe)/i.exec(line)
        if (m?.[1] && existsSync(m[1])) out.push(m[1])
      }
    } catch {}
    try {
      const { stdout } = await execFileAsync("where", ["python"], { timeout: 3000, windowsHide: true })
      for (const line of stdout.split(/\r?\n/)) {
        const p = line.trim()
        if (p && !/WindowsApps\\python\.exe$/i.test(p) && existsSync(p)) out.push(p)
      }
    } catch {}
  } else {
    for (const fixed of ["/opt/homebrew/bin/python3.12", "/opt/homebrew/bin/python3.13", "/opt/homebrew/bin/python3", "/usr/local/bin/python3.12", "/usr/local/bin/python3", "/usr/bin/python3"]) {
      if (existsSync(fixed)) out.push(fixed)
    }
    for (const dir of (process.env.PATH ?? "").split(":")) {
      if (!dir.trim()) continue
      for (const name of ["python3.12", "python3.13", "python3"]) {
        const p = path.join(dir.trim(), name)
        if (existsSync(p)) out.push(p)
      }
    }
  }
  return out
}

export async function probeSinglePython(
  candidatePath: string,
  source: PythonCandidateSource,
  label = sourceLabel(source, candidatePath),
): Promise<PythonCandidateInfo> {
  const baseFail: PythonCandidateInfo = {
    path: candidatePath, version: null, source, label, status: "unusable", compatible: false,
    installedCoreCount: 0, requiredCoreCount: CORE_NAMES.length, missingPackages: [...CORE_NAMES], incompatiblePackages: [],
  }
  try {
    if (!existsSync(candidatePath) || !statSync(candidatePath).isFile()) return baseFail
    const { stdout } = await execFileAsync(candidatePath, ["-c", PROBE_SCRIPT, JSON.stringify(CORE_NAMES)], {
      timeout: 6000, maxBuffer: 256 * 1024, windowsHide: process.platform === "win32",
    })
    const parsed = JSON.parse(stdout.trim()) as { version?: unknown; packages?: Record<string, string> }
    const version = typeof parsed.version === "string" ? parsed.version : null
    const compatible = isPythonVersionCompatible(version)
    const evalRes = evaluateCorePackages(parsed.packages && typeof parsed.packages === "object" ? parsed.packages : {})
    const status = !compatible ? "incompatible_version" : evalRes.missingPackages.length === 0 && evalRes.incompatiblePackages.length === 0 ? "ready" : "missing_packages"
    return { path: candidatePath, version, source, label, status, compatible, requiredCoreCount: CORE_NAMES.length, ...evalRes }
  } catch {
    return baseFail
  }
}

type InstallManagerState = {
  progress: PythonInstallProgress
  controller?: AbortController
  listeners: Set<(p: PythonInstallProgress) => void>
  cachedStatus?: { at: number; view: PythonRuntimeStatusView }
}

const stateByDataRoot = new Map<string, InstallManagerState>()
function getState(): InstallManagerState {
  const key = dataDir()
  let st = stateByDataRoot.get(key)
  if (!st) {
    st = { progress: { phase: "idle", percent: 0, message: "尚未开始环境准备" }, listeners: new Set() }
    stateByDataRoot.set(key, st)
  }
  return st
}

function setProgress(next: PythonInstallProgress): void {
  const st = getState()
  st.progress = next
  for (const fn of [...st.listeners]) try { fn(next) } catch {}
}

export function subscribePythonInstallProgress(fn: (p: PythonInstallProgress) => void): () => void {
  const st = getState()
  st.listeners.add(fn)
  return () => { st.listeners.delete(fn) }
}

export function invalidatePythonProbeCache(): void {
  const st = stateByDataRoot.get(dataDir())
  if (st) st.cachedStatus = undefined
}

export async function probePythonRuntime(options?: { forceRefresh?: boolean; skipSystemScan?: boolean }): Promise<PythonRuntimeStatusView> {
  const st = getState()
  if (!options?.forceRefresh && st.cachedStatus && Date.now() - st.cachedStatus.at < PROBE_CACHE_TTL_MS) {
    return { ...st.cachedStatus.view, install: st.progress }
  }
  const platform = process.platform
  const isolatedVenvPath = pythonBinFor(runtimeDir(), platform)
  const envOverride = process.env.KAUSAL_PYTHON ?? process.env.KILLSTATA_PYTHON
  const selectedPython = readSelectedPythonPath() ?? null
  const seen = new Set<string>()
  const rawList: Array<{ path: string; source: PythonCandidateSource }> = []

  const addCandidate = (p: string | null | undefined, source: PythonCandidateSource) => {
    if (!p || rawList.length >= MAX_CANDIDATES) return
    try {
      if (!existsSync(p) || !statSync(p).isFile()) return
      const real = realpathSync(p)
      const key = platform === "win32" || platform === "darwin" ? real.toLowerCase() : real
      if (seen.has(key)) return
      seen.add(key)
      rawList.push({ path: p, source })
    } catch {}
  }

  addCandidate(envOverride, "env_override")
  addCandidate(selectedPython, "selected")
  addCandidate(isolatedVenvPath, "kausal_venv")
  if (!options?.skipSystemScan) {
    const home = homedir()
    for (const p of listCondaPythons(platform, home)) addCandidate(p, "conda")
    for (const p of listPyenvPythons(platform, home)) addCandidate(p, "pyenv")
    for (const p of await listSystemPythons(platform)) addCandidate(p, "system")
  }

  const candidates = await Promise.all(rawList.map((c) => probeSinglePython(c.path, c.source)))
  const bySource = (src: PythonCandidateSource) => candidates.find((c) => c.source === src)
  let active = bySource("env_override") ?? bySource("selected") ?? bySource("kausal_venv")
  let mode: PythonRuntimeMode = "missing"

  if (active?.status === "ready") {
    mode = active.source === "env_override" ? "env_override" : active.source === "kausal_venv" ? "isolated_venv" : "reused_local"
  } else {
    const localReady = candidates.find((c) => c.status === "ready")
    if (localReady && !envOverride && !selectedPython) {
      active = localReady
      mode = localReady.source === "kausal_venv" ? "isolated_venv" : "reused_local"
      try { writeSelectedPythonPath(localReady.path) } catch {}
    } else if (!active) {
      active = candidates.find((c) => c.compatible) ?? candidates[0]
    }
  }

  const ready = active?.status === "ready"
  const view: PythonRuntimeStatusView = {
    schema: "killstata_python_runtime", version: 1, platform, arch: process.arch,
    ready, mode: ready ? mode : "missing",
    activePython: active?.path ?? null, activeVersion: active?.version ?? null,
    activeSource: active?.source ?? null, activeLabel: active?.label ?? null,
    selectedPython: readSelectedPythonPath() ?? null, isolatedVenvPath,
    uvAvailable: findUvBinary(platform) !== null, requiredCoreCount: CORE_NAMES.length,
    missingPackages: ready ? [] : (active?.missingPackages ?? [...CORE_NAMES]),
    incompatiblePackages: ready ? [] : (active?.incompatiblePackages ?? []),
    candidates, install: st.progress, probedAt: Date.now(),
  }
  st.cachedStatus = { at: Date.now(), view }
  return view
}

export async function selectPythonInterpreter(pythonPath: string | null): Promise<PythonRuntimeStatusView> {
  if (pythonPath === null || pythonPath.trim() === "") {
    writeSelectedPythonPath(null); closeSharedReadonlyPythonPool(); invalidatePythonProbeCache()
    return probePythonRuntime({ forceRefresh: true })
  }
  const clean = pythonPath.trim()
  if (/[\0\r\n]/.test(clean) || !path.isAbsolute(clean)) throw new Error("请提供有效的 Python 可执行文件绝对路径")
  if (!existsSync(clean)) throw new Error("所选 Python 路径不存在")
  if (!statSync(clean).isFile()) throw new Error("所选路径不是可执行文件")
  const probed = await probeSinglePython(clean, "selected", "已选定 Python")
  if (probed.status === "unusable" || !probed.version) throw new Error("无法执行所选文件，请确认它是有效的 Python 解释器")
  if (!probed.compatible) throw new Error(`所选 Python 版本为 ${probed.version}，需要 Python ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR} 及以上版本`)
  writeSelectedPythonPath(clean); closeSharedReadonlyPythonPool(); invalidatePythonProbeCache()
  return probePythonRuntime({ forceRefresh: true })
}

function spawnHidden(cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; onLine?: (line: string) => void }): Promise<void> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) { reject(new Error("已取消安装")); return }
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, windowsHide: process.platform === "win32", stdio: ["ignore", "pipe", "pipe"] })
    let stderrTail = ""
    const handle = (buf: Buffer, isErr: boolean) => {
      const text = buf.toString("utf8")
      if (isErr) stderrTail = (stderrTail + text).slice(-4000)
      for (const raw of text.split(/\r?\n/)) { const line = raw.trim(); if (line) opts.onLine?.(line) }
    }
    child.stdout?.on("data", (b: Buffer) => handle(b, false))
    child.stderr?.on("data", (b: Buffer) => handle(b, true))
    const onAbort = () => { try { child.kill("SIGTERM") } catch {} }
    opts.signal.addEventListener("abort", onAbort, { once: true })
    child.once("error", (err) => { opts.signal.removeEventListener("abort", onAbort); reject(err) })
    child.once("close", (code) => {
      opts.signal.removeEventListener("abort", onAbort)
      if (opts.signal.aborted) reject(new Error("已取消安装"))
      else if (code !== 0) reject(new Error(redact(stderrTail.trim().slice(-600) || `命令退出码 ${code}`)))
      else resolve()
    })
  })
}

function validateBasePythonPath(raw: string): string {
  const clean = raw.trim()
  if (!clean || clean.startsWith("-") || /[\0\r\n]/.test(clean) || !path.isAbsolute(clean)) {
    throw new Error("基础 Python 路径格式无效")
  }
  if (!existsSync(clean) || !statSync(clean).isFile()) {
    throw new Error("基础 Python 路径不存在或不是可执行文件")
  }
  return clean
}

export function startPythonInstall(
  options?: { basePythonPath?: string | null; forceReinstall?: boolean },
  onRuntimeChanged?: () => void,
): PythonInstallProgress {
  const st = getState()
  if (st.controller && !st.controller.signal.aborted && ["probing", "downloading_python", "creating_venv", "installing_packages", "verifying"].includes(st.progress.phase)) {
    return st.progress
  }
  const validatedBase = options?.basePythonPath ? validateBasePythonPath(options.basePythonPath) : null
  const controller = new AbortController()
  st.controller = controller
  const startedAt = Date.now()
  setProgress({ phase: "probing", percent: 5, message: "正在检查本机 Python 环境…", startedAt })

  void (async () => {
    try {
      const uv = findUvBinary(process.platform)
      if (!uv) throw new Error("未找到内置或本机 uv 工具，请先安装 uv 或在设置中指定已就绪的 Python 环境。")
      const status = await probePythonRuntime({ forceRefresh: true })
      if (!options?.forceReinstall && status.ready) {
        setProgress({ phase: "ready", percent: 100, message: "计算环境已就绪", targetPython: status.activePython ?? undefined, startedAt, finishedAt: Date.now() })
        return
      }
      const rtDir = runtimeDir(), venvDir = path.join(rtDir, "venv"), venvPy = pythonBinFor(rtDir, process.platform)
      mkdirSync(rtDir, { recursive: true })
      const baseEnv: NodeJS.ProcessEnv = { ...process.env, UV_PYTHON_INSTALL_DIR: uvPythonDir(), UV_CACHE_DIR: path.join(rtDir, "cache"), PYTHONDONTWRITEBYTECODE: "1" }
      const preferredBase = validatedBase ?? status.candidates.find((c) => c.compatible && c.source !== "kausal_venv")?.path

      let pythonSpec = preferredBase ?? "3.12"
      if (!preferredBase) {
        setProgress({ phase: "downloading_python", percent: 18, message: "本机未找到 Python 3.12+，正在下载轻量独立 Python…", startedAt })
        try {
          await spawnHidden(uv, ["python", "install", "3.12"], {
            cwd: paths.harnessRoot, env: { ...baseEnv, UV_PYTHON_INSTALL_MIRROR: NPMMIRROR_PYTHON_INSTALL }, signal: controller.signal,
            onLine: (line) => setProgress({ phase: "downloading_python", percent: 26, message: "正在下载轻量独立 Python 3.12…", detail: line.slice(0, 120), startedAt }),
          })
        } catch (mirrorErr) {
          if (controller.signal.aborted) throw mirrorErr
          await spawnHidden(uv, ["python", "install", "3.12"], { cwd: paths.harnessRoot, env: baseEnv, signal: controller.signal })
        }
        pythonSpec = "3.12"
      }

      // Windows 上重建 venv 前必须先释放常驻只读 Python 池，避免 venv\Scripts\python.exe 被句柄占用导致 --clear 失败。
      closeSharedReadonlyPythonPool()
      setProgress({ phase: "creating_venv", percent: 38, message: preferredBase ? "正在基于本机 Python 创建隔离计算环境…" : "正在创建隔离计算环境…", startedAt })
      await spawnHidden(uv, ["venv", "--clear", "--python", pythonSpec, venvDir], { cwd: paths.harnessRoot, env: baseEnv, signal: controller.signal })

      setProgress({ phase: "installing_packages", percent: 52, message: "正在安装计量与数据依赖（优先国内镜像）…", startedAt })
      const reqFile = path.join(paths.engine, "requirements.lock")
      const installArgs = (indexUrl: string) => ["pip", "install", "--python", venvPy, "--index-url", indexUrl, "-r", reqFile, ...(process.platform === "win32" ? ["statspai[rust]"] : [])]
      try {
        await spawnHidden(uv, installArgs(TUNA_PYPI_INDEX), {
          cwd: paths.harnessRoot, env: baseEnv, signal: controller.signal,
          onLine: (line) => setProgress({ phase: "installing_packages", percent: 72, message: "正在安装计量与数据依赖…", detail: line.slice(0, 120), startedAt }),
        })
      } catch (mirrorErr) {
        if (controller.signal.aborted) throw mirrorErr
        setProgress({ phase: "installing_packages", percent: 62, message: "镜像连接失败，正在切换官方 PyPI 安装…", startedAt })
        await spawnHidden(uv, installArgs(OFFICIAL_PYPI_INDEX), {
          cwd: paths.harnessRoot, env: baseEnv, signal: controller.signal,
          onLine: (line) => setProgress({ phase: "installing_packages", percent: 78, message: "正在安装计量与数据依赖…", detail: line.slice(0, 120), startedAt }),
        })
      }

      setProgress({ phase: "verifying", percent: 92, message: "正在验证计算环境与核心库…", startedAt })
      const verified = await probeSinglePython(venvPy, "kausal_venv")
      if (verified.status !== "ready") throw new Error(`环境校验未通过，仍缺少：${verified.missingPackages.slice(0, 6).join("、") || "核心库"}`)
      // 清空自定义覆盖，让默认 kausal_venv 作为 isolated_venv 生效而非被误标为 reused_local。
      writeSelectedPythonPath(null); clearPythonReadRootsCache(); closeSharedReadonlyPythonPool(); invalidatePythonProbeCache()
      onRuntimeChanged?.()
      await probePythonRuntime({ forceRefresh: true })
      setProgress({ phase: "ready", percent: 100, message: "计算环境已就绪", targetPython: venvPy, startedAt, finishedAt: Date.now() })
    } catch (err) {
      const cancelled = controller.signal.aborted
      setProgress({
        phase: cancelled ? "cancelled" : "error", percent: 0,
        message: cancelled ? "已取消环境准备" : "计算环境准备失败",
        error: cancelled ? undefined : redact(err instanceof Error ? err.message : String(err)),
        startedAt, finishedAt: Date.now(),
      })
    } finally {
      if (st.controller === controller) st.controller = undefined
    }
  })()
  return getState().progress
}

export function cancelPythonInstall(): PythonInstallProgress {
  const st = getState()
  if (st.controller) st.controller.abort()
  return st.progress
}

export async function handlePythonRuntimeRoutes(
  req: Request,
  url: URL,
  onRuntimeChanged?: () => void,
): Promise<Response | null> {
  const p = url.pathname, m = req.method
  if (p === "/api/runtime/python/status" && m === "GET") return json(await probePythonRuntime({ forceRefresh: url.searchParams.get("refresh") === "1" }))
  if (p === "/api/runtime/python/probe" && m === "POST") return json(await probePythonRuntime({ forceRefresh: true }))
  if (p === "/api/runtime/python/select" && m === "POST") {
    const body = await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })
    if (!body || typeof body !== "object" || Array.isArray(body) || (body.pythonPath !== null && typeof body.pythonPath !== "string")) {
      return fail(400, "请求格式无效，需要 pythonPath 字段")
    }
    try {
      const view = await selectPythonInterpreter(body.pythonPath)
      onRuntimeChanged?.()
      return json(view)
    } catch (e) { return fail(400, redact((e as Error).message)) }
  }
  if (p === "/api/runtime/python/install" && m === "POST") {
    const body = await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return {} }) as { basePythonPath?: unknown; forceReinstall?: unknown } | null
    if (body && typeof body === "object" && !Array.isArray(body) && body.basePythonPath !== undefined && body.basePythonPath !== null && typeof body.basePythonPath !== "string") {
      return fail(400, "basePythonPath 必须为字符串或 null")
    }
    try {
      return json(
        startPythonInstall(
          { basePythonPath: body && typeof body.basePythonPath === "string" ? body.basePythonPath : null, forceReinstall: body?.forceReinstall === true },
          onRuntimeChanged,
        ),
        202,
      )
    } catch (e) {
      return fail(400, redact((e as Error).message))
    }
  }
  if (p === "/api/runtime/python/install/cancel" && m === "POST") return json(cancelPythonInstall())
  if (p === "/api/runtime/python/install/events" && m === "GET") {
    const enc = new TextEncoder()
    let unsub = () => {}, closed = false
    const stream = new ReadableStream({
      start(c) {
        const close = () => { if (closed) return; closed = true; unsub(); try { c.close() } catch {} }
        const send = (progress: PythonInstallProgress) => { if (closed) return; try { c.enqueue(enc.encode(`data: ${JSON.stringify(progress)}\n\n`)) } catch { close() } }
        send(getState().progress)
        unsub = subscribePythonInstallProgress(send)
        req.signal.addEventListener("abort", close, { once: true })
      },
      cancel() { closed = true; unsub() },
    })
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } })
  }
  return null
}
