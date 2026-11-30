// 运行 TypeScript / React 的轻量 Biome 静态检查；支持 --changed 仅检查 Git 增量变更（含未跟踪新文件）。
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"

const harnessRoot = path.resolve(import.meta.dir, "..")
const repoRoot = path.resolve(harnessRoot, "..")
const binName = process.platform === "win32" ? "biome.exe" : "biome"
const biome = process.env.BIOME_BIN || path.join(harnessRoot, "node_modules/.bin", binName)

if (!existsSync(biome)) {
  console.error("未找到 biome。请在 killstata_harness 下运行：bun install")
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
  const diff = spawnSync("git", ["diff", "-z", "--name-only", "--diff-filter=ACMR", "HEAD", "--", "killstata_harness"], { cwd: repoRoot, encoding: "utf8" })
  const untracked = spawnSync("git", ["ls-files", "-z", "--others", "--exclude-standard", "--", "killstata_harness"], { cwd: repoRoot, encoding: "utf8" })
  if (diff.status !== 0 || untracked.status !== 0) {
    console.error("无法通过 git 获取 TypeScript 变更文件列表。")
    process.exit(2)
  }
  const files = new Set(
    `${diff.stdout}\0${untracked.stdout}`
      .split("\0")
      .filter((rel) => /\.(?:ts|tsx)$/.test(rel))
      .map((rel) => path.relative(harnessRoot, path.join(repoRoot, rel)))
      .filter((rel) => !rel.startsWith("..") && existsSync(path.join(harnessRoot, rel))),
  )
  targets = [...files]
  if (targets.length === 0) {
    console.log("Biome (--changed): 无变更的 TypeScript 文件。")
    process.exit(0)
  }
}

const r = spawnSync(biome, ["lint", "--no-errors-on-unmatched", ...passthrough, ...targets], {
  cwd: harnessRoot,
  stdio: "inherit",
})
if (r.error) console.error(`无法启动 biome：${r.error.message}`)
process.exit(r.status ?? 1)
