import { afterEach, expect, test } from "bun:test"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pythonBin } from "../apps/gateway/src/env"

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture(privateInputs = false) {
  const cache = path.resolve(import.meta.dir, "../.cache"); mkdirSync(cache, { recursive: true })
  const root = mkdtempSync(path.join(cache, "python suite ")); roots.push(root)
  for (const dir of ["scripts", "apps/gateway/src", "engine/tests"]) mkdirSync(path.join(root, dir), { recursive: true })
  copyFileSync(path.join(import.meta.dir, "test-py.ts"), path.join(root, "scripts/test-py.ts"))
  copyFileSync(path.resolve(import.meta.dir, "../apps/gateway/src/env.ts"), path.join(root, "apps/gateway/src/env.ts"))
  if (privateInputs) {
    mkdirSync(path.join(root, "engine/tests/data"))
    for (const name of ["gf.xlsx", "test_datasets.xlsx"]) writeFileSync(path.join(root, "engine/tests/data", name), "synthetic launcher probe")
  }
  const capture = path.join(root, "invocation.json"), python = path.join(root, "python probe")
  writeFileSync(python, `#!${process.execPath}\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.PROBE_FILE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), pythonPath: process.env.PYTHONPATH }));\nprocess.exit(Number(process.env.PROBE_EXIT ?? 0));\n`)
  chmodSync(python, 0o755)
  return {
    root, capture,
    run(args: string[], exitCode = 0, interpreter = python) {
      return Bun.spawnSync([process.execPath, "--no-env-file", "scripts/test-py.ts", ...args], {
        cwd: root, env: { PATH: process.env.PATH ?? "", KILLSTATA_PYTHON: interpreter, PROBE_FILE: capture, PROBE_EXIT: String(exitCode) },
        stdout: "pipe", stderr: "pipe",
      })
    },
    invocation: () => JSON.parse(readFileSync(capture, "utf8")),
  }
}

test("公开套件无需原Excel，明确报告未运行私有基线并保留pytest参数", () => {
  const f = fixture(); const r = f.run(["--suite=public", "--collect-only"])
  expect(r.exitCode).toBe(0)
  expect(r.stdout.toString()).toContain("private-baseline: NOT_RUN")
  const call = f.invocation()
  expect(call.args).toEqual(["-m", "pytest", "tests", "-q", "-p", "no:cacheprovider", "--ignore=tests/test_harness_baseline.py", "--deselect=tests/test_harness_baseline.py", "--collect-only"])
  expect(call.cwd).toBe(path.join(f.root, "engine"))
  expect(call.pythonPath).toBe(path.join(f.root, "engine/src"))
})

test("原默认入口仍是完整套件；缺原Excel时明确失败，不静默降成公开套件", () => {
  const f = fixture(); const r = f.run([])
  expect(r.exitCode).toBe(2)
  expect(r.stderr.toString()).toContain("gf.xlsx")
  expect(r.stderr.toString()).toContain("test:py:public")
  expect(existsSync(f.capture)).toBe(false)
})

test("原输入存在时默认完整发现，参数与退出码继续传给pytest", () => {
  const f = fixture(true); const r = f.run(["--collect-only"], 5)
  expect(r.exitCode).toBe(5)
  expect(f.invocation().args).toEqual(["-m", "pytest", "tests", "-q", "-p", "no:cacheprovider", "--collect-only"])
})

test("私有基线独立运行原文件，缺输入则不启动解释器", () => {
  const missing = fixture(); expect(missing.run(["--suite=private"]).exitCode).toBe(2)
  expect(existsSync(missing.capture)).toBe(false)
  const f = fixture(true); expect(f.run(["--suite=private"]).exitCode).toBe(0)
  expect(f.invocation().args).toEqual(["-m", "pytest", "tests/test_harness_baseline.py", "-q", "-p", "no:cacheprovider"])
})

test("公开套件失败不能被报告成功", () => {
  const f = fixture(); expect(f.run(["--suite=public"], 17).exitCode).toBe(17)
})

test("真实pytest显式选择私有文件并保留重复项时，公开套件仍不执行它", () => {
  const f = fixture()
  writeFileSync(path.join(f.root, "engine/tests/test_public.py"), "def test_public():\n    assert True\n")
  writeFileSync(path.join(f.root, "engine/tests/test_harness_baseline.py"), "def test_private_must_not_run():\n    raise AssertionError('private baseline executed')\n")
  const r = f.run(["--suite=public", "--keep-duplicates", "tests/test_harness_baseline.py"], 0, pythonBin())
  expect(r.exitCode).toBe(0)
  expect(r.stdout.toString()).toContain("1 passed")
  expect(r.stdout.toString()).not.toContain("private baseline executed")
})

test("未知或重复套件选择明确拒绝，零解释器调用", () => {
  for (const args of [["--suite=unknown"], ["--suite=public", "--suite=private"]]) {
    const f = fixture(); expect(f.run(args).exitCode).toBe(2)
    expect(existsSync(f.capture)).toBe(false)
  }
})
