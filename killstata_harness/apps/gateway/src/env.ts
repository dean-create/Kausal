// 运行环境的唯一路径来源。所有路径可用环境变量覆盖，默认在 ~/.kausal 下（无新目录时自动回退旧 ~/.killstata-harness），不引用旧项目目录。
import { AsyncLocalStorage } from "node:async_hooks"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

function defaultDirWithLegacy(kausalRel: readonly string[], legacyRel: readonly string[]): string {
  const home = homedir()
  const kausal = path.join(home, ...kausalRel)
  if (existsSync(kausal)) return kausal
  const legacy = path.join(home, ...legacyRel)
  return existsSync(legacy) ? legacy : kausal
}

const gatewayDataDir = new AsyncLocalStorage<string>()
export const configuredDataDir = () =>
  process.env.KAUSAL_DATA_DIR ?? process.env.KILLSTATA_DATA_DIR ?? defaultDirWithLegacy([".kausal"], [".killstata-harness"])

/** 解析宿主信任的根；其下工作区路径继续由各自的读取与写入边界校验。 */
export function resolveDataDir(): string {
  const configured = configuredDataDir()
  try {
    if (!configured.trim() || /[\0\r\n]/.test(configured)) throw new Error()
    const missing: string[] = []
    let current = path.resolve(configured)
    while (true) {
      try { lstatSync(current) }
      catch (error) {
        const parent = path.dirname(current)
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === current) throw error
        missing.unshift(path.basename(current))
        current = parent
        continue
      }
      const canonical = realpathSync(current)
      if (!statSync(canonical).isDirectory()) throw new Error()
      return path.join(canonical, ...missing)
    }
  } catch { throw new Error("数据目录无效或无法访问，请检查 KAUSAL_DATA_DIR / KILLSTATA_DATA_DIR。") }
}

export function inGatewayDataDir<T>(root: string, run: () => T): T { return gatewayDataDir.run(root, run) }
export const gatewayDataRoot = () => gatewayDataDir.getStore()
export const dataDir = () => gatewayDataRoot() ?? resolveDataDir()
// 运行环境（Python 等）是机器级共享的，不随工作数据目录变化。
export const runtimeDir = () =>
  process.env.KAUSAL_RUNTIME_DIR ?? process.env.KILLSTATA_RUNTIME_DIR ?? defaultDirWithLegacy([".kausal", "runtime"], [".killstata-harness", "runtime"])
export function pythonBinFor(runtime = runtimeDir(), platform: NodeJS.Platform = process.platform): string {
  return platform === "win32"
    ? path.win32.join(runtime, "venv", "Scripts", "python.exe")
    : path.join(runtime, "venv/bin/python")
}
const PYTHON_CONFIG_FILE = "python-runtime.json"

/** 读取用户在桌面端/设置页显式选择或自动采纳的 Python 解释器路径（安全校验防符号链接与控制字符）。 */
export function readSelectedPythonPath(): string | undefined {
  try {
    const cfgFile = path.join(dataDir(), PYTHON_CONFIG_FILE)
    if (!existsSync(cfgFile)) return undefined
    const st = lstatSync(cfgFile)
    if (!st.isFile() || st.isSymbolicLink() || st.size > 16_384) return undefined
    const parsed = JSON.parse(readFileSync(cfgFile, "utf8")) as { schema?: unknown; version?: unknown; pythonPath?: unknown }
    if (parsed?.schema !== "killstata_python_config" || parsed?.version !== 1) return undefined
    if (typeof parsed.pythonPath !== "string") return undefined
    const target = parsed.pythonPath.trim()
    if (!target || /[\0\r\n]/.test(target) || !path.isAbsolute(target)) return undefined
    if (!existsSync(target)) return undefined
    const targetStat = statSync(target)
    if (!targetStat.isFile()) return undefined
    return target
  } catch {
    return undefined
  }
}

/** 原子写入或清空用户选定的 Python 解释器配置，并自动清空只读根缓存。 */
export function writeSelectedPythonPath(pythonPath: string | null): void {
  const dir = dataDir()
  const dest = path.join(dir, PYTHON_CONFIG_FILE)
  clearPythonReadRootsCache()
  if (pythonPath === null) {
    try { if (existsSync(dest)) unlinkSync(dest) } catch {}
    return
  }
  const clean = pythonPath.trim()
  if (!clean || /[\0\r\n]/.test(clean) || !path.isAbsolute(clean)) {
    throw new Error("Python 解释器路径无效")
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${dest}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify({ schema: "killstata_python_config", version: 1, pythonPath: clean }, null, 2), { mode: 0o600, flag: "wx" })
    if (process.platform !== "win32") chmodSync(tmp, 0o600)
    renameSync(tmp, dest)
  } catch (err) {
    try { unlinkSync(tmp) } catch {}
    throw err
  }
}

export const pythonBin = () =>
  process.env.KAUSAL_PYTHON ?? process.env.KILLSTATA_PYTHON ?? readSelectedPythonPath() ?? pythonBinFor(runtimeDir(), process.platform)
export const uvPythonDir = () => path.join(runtimeDir(), "python")
/** 浏览器测试用的 Chromium（bun run setup browser 安装），与运行环境放在一起，不依赖旧项目。 */
export const browsersDir = () =>
  process.env.PLAYWRIGHT_BROWSERS_PATH ?? defaultDirWithLegacy([".kausal", "browsers"], [".killstata-harness", "browsers"])
export function chromePath(): string | undefined {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  const dir = browsersDir(); if (!existsSync(dir)) return undefined
  for (const d of readdirSync(dir).filter((n) => n.startsWith("chromium-")).sort().reverse()) {
    for (const rel of ["chrome-mac/Chromium.app/Contents/MacOS/Chromium", "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium", "chrome-linux/chrome", "chrome-win/chrome.exe"]) {
      const p = path.join(dir, d, rel); if (existsSync(p)) return p
    }
  }
  return undefined
}

let cache: { python: string; uvDir: string; roots: string[] } | undefined
export function clearPythonReadRootsCache(): void { cache = undefined }

/** 安全推导解释器所属环境根目录：仅在 bin/Scripts 子目录下才上溯两级，且严禁返回磁盘根或用户主目录。 */
export function resolvePythonEnvRoot(
  pythonPath: string,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string | null {
  const pathMod = platform === "win32" ? path.win32 : path.posix
  const norm = (p: string) => {
    const cleaned = pathMod.normalize(p).replace(/[\\/]+$/, "")
    return platform === "win32" || platform === "darwin" ? cleaned.toLowerCase() : cleaned
  }
  const parent = pathMod.dirname(pythonPath)
  const parentBase = pathMod.basename(parent).toLowerCase()
  const candidate = parentBase === "bin" || parentBase === "scripts" ? pathMod.dirname(parent) : parent
  if (!candidate) return null
  const parsedRoot = pathMod.parse(candidate).root
  if (norm(candidate) === norm(parsedRoot)) return null
  const normHome = home ? norm(home) : ""
  const normCand = norm(candidate)
  if (normHome && (normCand === normHome || normHome.startsWith(normCand + (platform === "win32" ? "\\" : "/")))) {
    return null
  }
  return candidate
}

/** 沙箱需要只读访问的 Python 目录：venv 本体与解释器所在的基础安装目录。 */
export function pythonReadRoots(python = pythonBin()): string[] {
  const uvDir = uvPythonDir()
  if (cache?.python === python && cache.uvDir === uvDir) return cache.roots
  const roots = new Set<string>()
  const safeAdd = (dir: string | null) => {
    if (!dir || !existsSync(dir)) return
    const real = realpathSync(dir)
    const home = existsSync(homedir()) ? realpathSync(homedir()) : homedir()
    const pathMod = process.platform === "win32" ? path.win32 : path.posix
    const norm = (p: string) => {
      const cleaned = pathMod.normalize(p).replace(/[\\/]+$/, "")
      return process.platform === "win32" || process.platform === "darwin" ? cleaned.toLowerCase() : cleaned
    }
    if (norm(real) === norm(pathMod.parse(real).root)) return
    if (norm(real) === norm(home)) return
    roots.add(real)
  }
  safeAdd(resolvePythonEnvRoot(python))
  // uv 管理的解释器通过符号链接目录引用，沙箱按未解析路径放行，所以整个安装目录都要列入。
  if (existsSync(uvDir)) roots.add(uvDir)
  try {
    const base = execFileSync(python, ["-I", "-c", "import sys;print(sys.base_prefix)"], { encoding: "utf8", timeout: 20000, windowsHide: process.platform === "win32" }).trim()
    safeAdd(base || null)
  } catch { /* 解释器不可用时由 doctor 报告 */ }
  cache = { python, uvDir, roots: [...roots] }
  return cache.roots
}
