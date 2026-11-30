// 运行 Python 引擎与评测脚本的轻量 Ruff 静态检查；支持 --changed 仅检查 Git 增量变更（含未跟踪新文件）。
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { pythonBin } from "../apps/gateway/src/env"

const harnessRoot = path.resolve(import.meta.dir, "..")
const repoRoot = path.resolve(harnessRoot, "..")
const configPath = path.join(harnessRoot, "engine/pyproject.toml")
const binName = process.platform === "win32" ? "ruff.exe" : "ruff"
const venvBinDir = process.platform === "win32" ? "Scripts" : "bin"

function resolveRuff(): string | undefined {
  if (process.env.RUFF_BIN !== undefined) {
    return process.env.RUFF_BIN && existsSync(process.env.RUFF_BIN) ? process.env.RUFF_BIN : undefined
  }
  const candidates = [
    path.join(repoRoot, ".venv-dev", venvBinDir, binName),
    path.join(path.dirname(pythonBin()), binName),
    Bun.which("ruff") ?? undefined,
  ]
  for (const c of candidates) {
    if (!c) continue
    try { if (existsSync(c)) return c } catch { /* 忽略受限目录探测错误 */ }
  }
  return undefined
}

const ruff = resolveRuff()
if (!ruff) {
  console.error("未找到 ruff。可在仓库根目录运行：uv venv .venv-dev && uv pip install --python .venv-dev/bin/python ruff（或运行 bun run setup python）")
  process.exit(2)
}

const callerCwd = process.cwd()
const rawArgs = process.argv.slice(2)
const changedOnly = rawArgs.includes("--changed")
const passthrough = rawArgs
  .filter((a) => a !== "--changed")
  .map((a) => {
    if (a.startsWith("-")) return a
    const resolved = path.resolve(callerCwd, a)
    return existsSync(resolved) ? path.relative(harnessRoot, resolved) || "." : a
  })
const hasExplicitTargets = rawArgs.some((a) => a !== "--changed" && !a.startsWith("-"))

let targets: string[] = []
if (changedOnly && !hasExplicitTargets) {
  const scope = ["killstata_harness/engine", "killstata_harness/evals"]
  const diff = spawnSync("git", ["diff", "-z", "--name-only", "--diff-filter=ACMR", "HEAD", "--", ...scope], { cwd: repoRoot, encoding: "utf8" })
  const untracked = spawnSync("git", ["ls-files", "-z", "--others", "--exclude-standard", "--", ...scope], { cwd: repoRoot, encoding: "utf8" })
  if (diff.status !== 0 || untracked.status !== 0) {
    console.error("无法通过 git 获取 Python 变更文件列表。")
    process.exit(2)
  }
  const files = new Set(
    `${diff.stdout}\0${untracked.stdout}`
      .split("\0")
      .filter((rel) => rel.endsWith(".py"))
      .map((rel) => path.relative(harnessRoot, path.join(repoRoot, rel)))
      .filter((rel) => !rel.startsWith("..") && existsSync(path.join(harnessRoot, rel))),
  )
  targets = [...files]
  if (targets.length === 0) {
    console.log("Ruff (--changed): 无变更的 Python 文件。")
    process.exit(0)
  }
} else if (!hasExplicitTargets) {
  targets = ["engine", "evals"]
}

const r = spawnSync(ruff, ["check", "--config", configPath, ...passthrough, ...targets], {
  cwd: harnessRoot,
  stdio: "inherit",
})
if (r.error) console.error(`无法启动 ruff：${r.error.message}`)
process.exit(r.status ?? 1)
