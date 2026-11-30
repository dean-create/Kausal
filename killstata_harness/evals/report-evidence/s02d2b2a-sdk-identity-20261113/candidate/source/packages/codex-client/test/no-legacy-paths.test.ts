// 解耦检查：harness 源码与配置不得引用旧项目目录（~/.killstata 或 packages/killstata*）。
import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../..")
const skip = new Set(["node_modules", ".cache", ".codex-home", "dist", "generated", "__pycache__", ".git", "data"])
const exts = new Set([".ts", ".tsx", ".py", ".toml", ".json", ".md", ".sh"])
function* walk(d: string): Generator<string> {
  for (const n of readdirSync(d)) {
    if (skip.has(n)) continue
    const f = path.join(d, n); const s = statSync(f)
    // evals/results 是评测运行产物（已被 git 忽略，不是源码）：里面的命令输出可能被截断在 ".killstata" 与 "-harness" 之间，造成误报。
    if (s.isDirectory() && f.split(path.sep).join("/").endsWith("/evals/results")) continue
    if (s.isDirectory()) yield* walk(f); else if (exts.has(path.extname(n))) yield f
  }
}
describe("与旧项目解耦", () => {
  test("没有文件引用 ~/.killstata 或 packages/killstata", () => {
    const bad: string[] = []
    for (const f of walk(root)) {
      if (f.endsWith("no-legacy-paths.test.ts") || f.endsWith("PROGRESS.md") || f.endsWith("CLAUDE.md")) continue
      const t = readFileSync(f, "utf8")
      if (/[~/]\.killstata(?!-harness)\b|packages\/killstata/.test(t)) bad.push(path.relative(root, f))
    }
    expect(bad).toEqual([])
  })
})
