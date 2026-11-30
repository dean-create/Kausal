// 解耦检查：harness 源码与配置不得引用旧项目目录（~/.killstata 或 packages/killstata*）。
import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../..")
const skip = new Set(["node_modules", ".cache", ".codex-home", "dist", "generated", "__pycache__", ".git", "data"])
const exts = new Set([".ts", ".tsx", ".py", ".toml", ".json", ".md", ".sh"])
function* walk(d: string, base = d): Generator<string> {
  for (const n of readdirSync(d)) {
    if (skip.has(n) || d === base && (n === ".managed-input-fixtures" || n.startsWith(".managed-code-"))) continue
    const f = path.join(d, n), relative = path.relative(base, f).split(path.sep).join("/")
    // 运行证据含故意损坏的链接和旧源码快照，不属于当前产品源码。
    if (relative === "evals/results" || relative === "evals/report-evidence") continue
    const s = statSync(f)
    if (s.isDirectory()) yield* walk(f, base); else if (exts.has(path.extname(n))) yield f
  }
}
function legacyReferences(base: string) {
  return [...walk(base)].filter(f => !["no-legacy-paths.test.ts", "PROGRESS.md", "CLAUDE.md"].includes(path.basename(f)))
    .filter(f => /[~/]\.killstata(?!-harness)\b|packages\/killstata/.test(readFileSync(f, "utf8"))).map(f => path.relative(base, f))
}
describe("与旧项目解耦", () => {
  test("没有文件引用 ~/.killstata 或 packages/killstata", () => {
    expect(legacyReferences(root)).toEqual([])
  })
  test("生成证据不扫描，实际源码与配置中的旧引用仍被检出", () => {
    mkdirSync(path.join(root, ".cache"), { recursive: true })
    const fixture = mkdtempSync(path.join(root, ".cache/legacy-scan-"))
    try {
      mkdirSync(path.join(fixture, "evals/report-evidence"), { recursive: true })
      mkdirSync(path.join(fixture, "src"))
      mkdirSync(path.join(fixture, ".managed-input-fixtures"))
      writeFileSync(path.join(fixture, "src/valid.ts"), 'const home = "~/.killstata-harness"')
      writeFileSync(path.join(fixture, "src/invalid.ts"), 'const home = "~/.killstata"')
      writeFileSync(path.join(fixture, "config.toml"), 'engine = "packages/killstata/src"')
      writeFileSync(path.join(fixture, "evals/report-evidence/old.ts"), 'import "packages/killstata"')
      symlinkSync(path.join(fixture, "missing"), path.join(fixture, "evals/report-evidence/dangling"))
      symlinkSync(path.join(fixture, "missing"), path.join(fixture, ".managed-input-fixtures/dangling"))
      expect(legacyReferences(fixture).sort()).toEqual(["config.toml", "src/invalid.ts"])
    } finally { rmSync(fixture, { recursive: true }) }
  })
})
