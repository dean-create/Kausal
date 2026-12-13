import { afterEach, describe, expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildAffectedPythonEnv, buildDependencyGraph, findAffectedTests, resolveAffectedPythonBin } from "./test-affected"

const tempDirs: string[] = []

function makeTempHarness(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "kausal-test-affected-"))
  tempDirs.push(dir)
  return dir
}

function put(root: string, rel: string, content: string): void {
  const full = path.join(root, rel)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(full, content, "utf8")
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("test-affected dependency graph & selector", () => {
  it("hits direct and transitive TS dependents while ignoring unrelated tests", () => {
    const root = makeTempHarness()
    put(root, "apps/gateway/src/lib/base.ts", "export const X = 1\n")
    put(root, "apps/gateway/src/mid.ts", 'import { X } from "./lib/base"\nexport const Y = X + 1\n')
    put(root, "apps/gateway/src/top.ts", 'export { Y } from "./mid"\n')
    put(root, "apps/gateway/test/direct.test.ts", 'import { X } from "../src/lib/base"\nconsole.log(X)\n')
    put(root, "apps/gateway/test/transitive.test.ts", 'import { Y } from "../src/top"\nconsole.log(Y)\n')
    put(root, "apps/gateway/test/unrelated.test.ts", "export const Z = 42\n")

    const graph = buildDependencyGraph(root)
    const res = findAffectedTests(["apps/gateway/src/lib/base.ts"], { harnessRoot: root, graph })
    expect(res.tsTests).toEqual([
      "apps/gateway/test/direct.test.ts",
      "apps/gateway/test/transitive.test.ts",
    ])
    expect(res.pyTests).toEqual([])
    expect(res.tsTests).not.toContain("apps/gateway/test/unrelated.test.ts")
  })

  it("hits direct and transitive Python dependents and ignores unrelated Python tests", () => {
    const root = makeTempHarness()
    put(root, "engine/src/killstata_econometrics_engine/__init__.py", "")
    put(root, "engine/src/killstata_econometrics_engine/core_math.py", "def add(a, b): return a + b\n")
    put(root, "engine/src/killstata_econometrics_engine/estimator.py", "from .core_math import add\ndef run(): return add(1, 2)\n")
    put(root, "engine/src/killstata_econometrics_engine/unrelated.py", "def noop(): return 0\n")
    put(root, "engine/tests/test_estimator.py", "from killstata_econometrics_engine.estimator import run\nassert run() == 3\n")
    put(root, "engine/tests/test_unrelated.py", "from killstata_econometrics_engine.unrelated import noop\nassert noop() == 0\n")

    const res = findAffectedTests(["killstata_harness/engine/src/killstata_econometrics_engine/core_math.py"], {
      harnessRoot: root,
    })
    expect(res.pyTests).toEqual(["engine/tests/test_estimator.py"])
    expect(res.pyTests).not.toContain("engine/tests/test_unrelated.py")
  })

  it("includes changed test files directly and does not false-trigger on unrelated files", () => {
    const root = makeTempHarness()
    put(root, "scripts/tool.ts", "export const ok = true\n")
    put(root, "scripts/tool.test.ts", 'import { ok } from "./tool"\nconsole.log(ok)\n')
    put(root, "scripts/other.test.ts", "export const v = 1\n")

    const res1 = findAffectedTests(["scripts/other.test.ts"], { harnessRoot: root })
    expect(res1.tsTests).toEqual(["scripts/other.test.ts"])

    const res2 = findAffectedTests(["README.md"], { harnessRoot: root })
    expect(res2.tsTests).toEqual([])
    expect(res2.pyTests).toEqual([])
  })

  it("CLI supports --files and --dry-run --json on the real workspace", () => {
    const harnessRoot = path.resolve(import.meta.dir, "..")
    const stdout = execFileSync(
      "bun",
      ["scripts/test-affected.ts", "--files", "apps/gateway/src/lib/builtin-mcp-base.ts", "--dry-run", "--json"],
      { cwd: harnessRoot, encoding: "utf8", timeout: 15_000 },
    )
    const parsed = JSON.parse(stdout) as { tsTests: string[]; pyTests: string[] }
    expect(parsed.tsTests).toContain("apps/gateway/test/stata-mcp.test.ts")
    expect(parsed.tsTests).toContain("apps/gateway/test/r-mcp-and-approval.test.ts")
    expect(parsed.pyTests).toEqual([])
  })

  it("resolves Python binary via env/managed runtime and injects engine/src into PYTHONPATH", () => {
    const root = makeTempHarness()
    const fakePy = path.join(root, "fake-python")
    writeFileSync(fakePy, "#!/bin/sh\n", "utf8")
    const prevKausal = process.env.KAUSAL_PYTHON
    const prevKill = process.env.KILLSTATA_PYTHON
    try {
      delete process.env.KAUSAL_PYTHON
      process.env.KILLSTATA_PYTHON = fakePy
      expect(resolveAffectedPythonBin(root)).toBe(fakePy)
    } finally {
      if (prevKausal === undefined) delete process.env.KAUSAL_PYTHON
      else process.env.KAUSAL_PYTHON = prevKausal
      if (prevKill === undefined) delete process.env.KILLSTATA_PYTHON
      else process.env.KILLSTATA_PYTHON = prevKill
    }

    const env1 = buildAffectedPythonEnv(root, {})
    expect(env1.PYTHONPATH).toBe(path.join(root, "engine/src"))
    const env2 = buildAffectedPythonEnv(root, { PYTHONPATH: "/existing/path" })
    expect(env2.PYTHONPATH).toBe(`${path.join(root, "engine/src")}${path.delimiter}/existing/path`)
  })
})
