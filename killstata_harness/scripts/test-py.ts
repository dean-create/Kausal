// 在独立 Python 环境里运行引擎测试；公开套件与原始 Excel 基线明确分开。
import { spawnSync } from "node:child_process"
import { statSync } from "node:fs"
import path from "node:path"
import { pythonBin } from "../apps/gateway/src/env"
const engine = path.resolve(import.meta.dir, "../engine")
const args = process.argv.slice(2)
const selected = args.filter((a) => a.startsWith("--suite="))
const suite = selected[0]?.slice("--suite=".length) ?? "all"
if (selected.length > 1 || !["all", "public", "private"].includes(suite)) {
  console.error("使用 --suite=all|public|private，且只能指定一次。")
  process.exit(2)
}
if (suite !== "public") {
  const missing = ["gf.xlsx", "test_datasets.xlsx"].filter((name) => {
    try { return !statSync(path.join(engine, "tests/data", name)).isFile() } catch { return true }
  })
  if (missing.length) {
    console.error(`原始 Excel 基线输入缺失：${missing.join("、")}。公开克隆请运行 bun run test:py:public；原输入不能自动下载或用合成数据替换。`)
    process.exit(2)
  }
}
console.log(`Python suite: ${suite}; private-baseline: ${suite === "public" ? "NOT_RUN（显式公开套件）" : "INCLUDED"}`)
const target = suite === "private" ? "tests/test_harness_baseline.py" : "tests"
// 显式位置参数配合 --keep-duplicates 会绕过 --ignore，取消选择同时守住执行范围。
const exclusions = suite === "public" ? ["--ignore=tests/test_harness_baseline.py", "--deselect=tests/test_harness_baseline.py"] : []
const r = spawnSync(pythonBin(), ["-m", "pytest", target, "-q", "-p", "no:cacheprovider", ...exclusions, ...args.filter((a) => !a.startsWith("--suite="))], {
  cwd: engine, stdio: "inherit", env: { ...process.env, PYTHONPATH: path.join(engine, "src") },
})
if (r.error) console.error(`无法启动受管 Python：${r.error.message}`)
process.exit(r.status ?? 1)
