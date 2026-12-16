import { afterEach, expect, test } from "bun:test"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"

const harnessRoot = path.resolve(import.meta.dir, "..")
const repoRoot = path.resolve(harnessRoot, "..")
const realBiome = path.join(harnessRoot, "node_modules/.bin", process.platform === "win32" ? "biome.exe" : "biome")
const ruffName = process.platform === "win32" ? "ruff.exe" : "ruff"
const venvBinDir = process.platform === "win32" ? "Scripts" : "bin"
const realRuff = [
  process.env.RUFF_BIN,
  path.join(repoRoot, ".venv-dev", venvBinDir, ruffName),
  process.env.KILLSTATA_PYTHON ? path.join(path.dirname(process.env.KILLSTATA_PYTHON), ruffName) : undefined,
  Bun.which("ruff") ?? undefined,
].find((p): p is string => Boolean(p && existsSync(p))) ?? path.join(repoRoot, ".venv-dev", venvBinDir, ruffName)

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function tempGitWorkspace() {
  const cache = path.join(harnessRoot, ".cache")
  mkdirSync(cache, { recursive: true })
  const root = mkdtempSync(path.join(cache, "lint-suite-"))
  roots.push(root)
  const ksh = path.join(root, "killstata_harness")
  for (const dir of ["scripts", "apps/gateway/src", "apps/web/src", "engine/src", "engine/tests"]) {
    mkdirSync(path.join(ksh, dir), { recursive: true })
  }
  copyFileSync(path.join(harnessRoot, "biome.json"), path.join(ksh, "biome.json"))
  copyFileSync(path.join(harnessRoot, "engine/pyproject.toml"), path.join(ksh, "engine/pyproject.toml"))
  copyFileSync(path.join(harnessRoot, "apps/gateway/src/env.ts"), path.join(ksh, "apps/gateway/src/env.ts"))
  copyFileSync(path.join(harnessRoot, "scripts/lint-ts.ts"), path.join(ksh, "scripts/lint-ts.ts"))
  copyFileSync(path.join(harnessRoot, "scripts/lint-py.ts"), path.join(ksh, "scripts/lint-py.ts"))

  const git = (args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" })
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`)
  }
  git(["init", "-q"])
  git(["config", "user.email", "test@example.com"])
  git(["config", "user.name", "Lint Test"])

  return {
    root,
    ksh,
    git,
    runTs(args: string[], opts: { cwd?: string; biomeBin?: string } = {}) {
      return Bun.spawnSync([process.execPath, "--no-env-file", path.join(ksh, "scripts/lint-ts.ts"), ...args], {
        cwd: opts.cwd ?? root,
        env: { ...process.env, BIOME_BIN: opts.biomeBin ?? realBiome },
        stdout: "pipe",
        stderr: "pipe",
      })
    },
    runPy(args: string[], opts: { cwd?: string; ruffBin?: string } = {}) {
      return Bun.spawnSync([process.execPath, "--no-env-file", path.join(ksh, "scripts/lint-py.ts"), ...args], {
        cwd: opts.cwd ?? root,
        env: { ...process.env, RUFF_BIN: opts.ruffBin ?? realRuff },
        stdout: "pipe",
        stderr: "pipe",
      })
    },
  }
}

test("Biome 拒绝真实错误输入（条件调用 Hook、重复键、eval）并放行合规代码", () => {
  const w = tempGitWorkspace()
  const okFile = path.join(w.ksh, "apps/web/src/ok.tsx")
  writeFileSync(okFile, 'import { useState } from "react"\nexport function Ok({ show }: { show: boolean }) {\n  const [n] = useState(0)\n  if (!show) return null\n  return <div>{n}</div>\n}\n')
  expect(w.runTs(["killstata_harness/apps/web/src/ok.tsx"]).exitCode).toBe(0)

  const badFile = path.join(w.ksh, "apps/web/src/bad.tsx")
  writeFileSync(
    badFile,
    'import { useState } from "react"\nexport function Bad({ empty }: { empty: boolean }) {\n  if (empty) return null\n  const [n] = useState(0)\n  const dup = { a: 1, a: 2 }\n  eval("1 + 1")\n  return <div data-x={dup.a}>{n}</div>\n}\n',
  )
  const bad = w.runTs(["killstata_harness/apps/web/src/bad.tsx"])
  const out = bad.stdout.toString() + bad.stderr.toString()
  expect(bad.exitCode).not.toBe(0)
  expect(out).toContain("useHookAtTopLevel")
  expect(out).toContain("noDuplicateObjectKeys")
  expect(out).toContain("noGlobalEval")
})

test("Ruff 拒绝真实错误输入（未定义变量、可变默认参数、裸 except）并豁免 pytest fixture 形参", () => {
  const w = tempGitWorkspace()
  writeFileSync(path.join(w.ksh, "engine/src/clean.py"), "def add(x: int, items: list[int] | None = None) -> int:\n    return x + len(items or [])\n")
  writeFileSync(
    path.join(w.ksh, "engine/tests/test_fixture_ok.py"),
    "import pytest\n\n@pytest.fixture\ndef sample_fixture():\n    return 1\n\ndef test_with_fixture(sample_fixture):\n    assert sample_fixture == 1\n",
  )
  expect(w.runPy(["killstata_harness/engine/src/clean.py", "killstata_harness/engine/tests/test_fixture_ok.py"]).exitCode).toBe(0)

  writeFileSync(
    path.join(w.ksh, "engine/src/buggy.py"),
    "def bad(items=[]):\n    try:\n        return undefined_symbol + len(items)\n    except:\n        return 0\n",
  )
  const bad = w.runPy(["killstata_harness/engine/src/buggy.py"])
  const out = bad.stdout.toString() + bad.stderr.toString()
  expect(bad.exitCode).not.toBe(0)
  expect(out).toContain("B006")
  expect(out).toContain("F821")
  expect(out).toContain("E722")
})

test("--changed 增量模式忽略已提交存量问题，但立即拦截已修改或未跟踪的新问题文件", () => {
  const w = tempGitWorkspace()
  // 先提交带有历史违规的存量文件作为 HEAD 基线
  writeFileSync(path.join(w.ksh, "apps/web/src/legacy.ts"), 'export const legacy = { k: 1, k: 2 }\n')
  writeFileSync(path.join(w.ksh, "engine/src/legacy.py"), "def legacy(x=[]):\n    return x\n")
  w.git(["add", "."])
  w.git(["commit", "-q", "-m", "baseline"])

  // 无新变更时，两侧 --changed 均直接通过，不扫描历史存量债务
  const cleanTs = w.runTs(["--changed"])
  const cleanPy = w.runPy(["--changed"])
  expect(cleanTs.exitCode).toBe(0)
  expect(cleanPy.exitCode).toBe(0)
  expect(cleanTs.stdout.toString()).toContain("无变更")
  expect(cleanPy.stdout.toString()).toContain("无变更")

  // 新建未 git add 的 untracked 错误文件，--changed 必须捕获并拒绝
  writeFileSync(path.join(w.ksh, "apps/web/src/untracked-bad.ts"), 'eval("alert(1)")\n')
  writeFileSync(path.join(w.ksh, "engine/src/untracked_bad.py"), "def f():\n    return missing_name\n")
  expect(w.runTs(["--changed"]).exitCode).not.toBe(0)
  expect(w.runPy(["--changed"]).exitCode).not.toBe(0)
})

test("缺失底层 linter 二进制时明确返回退出码 2 并给出修复提示", () => {
  const w = tempGitWorkspace()
  const missingTs = w.runTs([], { biomeBin: path.join(w.root, "nonexistent-biome") })
  const missingPy = w.runPy([], { ruffBin: "" })
  expect(missingTs.exitCode).toBe(2)
  expect(missingTs.stderr.toString()).toContain("bun install")
  expect(missingPy.exitCode).toBe(2)
  expect(missingPy.stderr.toString()).toContain("ruff")
})
