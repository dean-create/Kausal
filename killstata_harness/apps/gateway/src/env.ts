// 运行环境的唯一路径来源。所有路径可用环境变量覆盖，默认在 ~/.kausal 下（无新目录时自动回退旧 ~/.killstata-harness），不引用旧项目目录。
import { AsyncLocalStorage } from "node:async_hooks"
import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs"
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
export const pythonBin = () =>
  process.env.KAUSAL_PYTHON ?? process.env.KILLSTATA_PYTHON ?? pythonBinFor(runtimeDir(), process.platform)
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
/** 沙箱需要只读访问的 Python 目录：venv 本体与解释器所在的基础安装目录。 */
export function pythonReadRoots(python = pythonBin()): string[] {
  const uvDir = uvPythonDir()
  if (cache?.python === python && cache.uvDir === uvDir) return cache.roots
  const roots = new Set<string>()
  const venv = path.dirname(path.dirname(python))
  if (existsSync(venv)) roots.add(realpathSync(venv))
  // uv 管理的解释器通过符号链接目录引用，沙箱按未解析路径放行，所以整个安装目录都要列入。
  if (existsSync(uvDir)) roots.add(uvDir)
  try {
    const base = execFileSync(python, ["-I", "-c", "import sys;print(sys.base_prefix)"], { encoding: "utf8", timeout: 20000 }).trim()
    if (base && existsSync(base)) roots.add(realpathSync(base))
  } catch { /* 解释器不可用时由 doctor 报告 */ }
  cache = { python, uvDir, roots: [...roots] }
  return cache.roots
}
