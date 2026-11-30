// 运行环境的唯一路径来源。所有路径可用环境变量覆盖，默认都在 ~/.killstata-harness 下，不引用旧项目目录。
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

export const dataDir = () => process.env.KILLSTATA_DATA_DIR ?? path.join(homedir(), ".killstata-harness")
// 运行环境（Python 等）是机器级共享的，不随工作数据目录变化。
export const runtimeDir = () => process.env.KILLSTATA_RUNTIME_DIR ?? path.join(homedir(), ".killstata-harness/runtime")
export const pythonBin = () => process.env.KILLSTATA_PYTHON ?? path.join(runtimeDir(), "venv/bin/python")
export const uvPythonDir = () => path.join(runtimeDir(), "python")
/** 浏览器测试用的 Chromium（bun run setup browser 安装），与运行环境放在一起，不依赖旧项目。 */
export const browsersDir = () => process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(homedir(), ".killstata-harness/browsers")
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

let cache: { python: string; roots: string[] } | undefined
/** 沙箱需要只读访问的 Python 目录：venv 本体与解释器所在的基础安装目录。 */
export function pythonReadRoots(python = pythonBin()): string[] {
  if (cache?.python === python) return cache.roots
  const roots = new Set<string>()
  const venv = path.dirname(path.dirname(python))
  if (existsSync(venv)) roots.add(realpathSync(venv))
  // uv 管理的解释器通过符号链接目录引用，沙箱按未解析路径放行，所以整个安装目录都要列入。
  if (existsSync(uvPythonDir())) roots.add(uvPythonDir())
  try {
    const base = execFileSync(python, ["-I", "-c", "import sys;print(sys.base_prefix)"], { encoding: "utf8", timeout: 20000 }).trim()
    if (base && existsSync(base)) roots.add(realpathSync(base))
  } catch { /* 解释器不可用时由 doctor 报告 */ }
  cache = { python, roots: [...roots] }
  return cache.roots
}
