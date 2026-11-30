import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import { configuredDataDir, pythonBin, pythonBinFor, resolveDataDir, runtimeDir } from "../src/env"

const ENV_KEYS = [
  "KAUSAL_DATA_DIR",
  "KILLSTATA_DATA_DIR",
  "KAUSAL_RUNTIME_DIR",
  "KILLSTATA_RUNTIME_DIR",
  "KAUSAL_PYTHON",
  "KILLSTATA_PYTHON",
] as const

const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
const tempDirs: string[] = []
const CACHE_BASE = path.resolve(import.meta.dir, "../../../.cache")

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("env Windows 与 KAUSAL_* 优先级", () => {
  test("pythonBinFor 在 win32 返回 venv\\Scripts\\python.exe，在 POSIX 返回 venv/bin/python", () => {
    expect(pythonBinFor("C:\\Users\\a\\.kausal\\runtime", "win32")).toBe(
      "C:\\Users\\a\\.kausal\\runtime\\venv\\Scripts\\python.exe",
    )
    expect(pythonBinFor("/home/a/.killstata-harness/runtime", "darwin")).toBe(
      "/home/a/.killstata-harness/runtime/venv/bin/python",
    )
    expect(pythonBinFor("/opt/kausal/runtime", "linux")).toBe("/opt/kausal/runtime/venv/bin/python")
  })

  test("KAUSAL_* 覆盖 KILLSTATA_*，未设置 KAUSAL_* 时回退到 KILLSTATA_*", () => {
    const dirA = mkdtempSync(path.join(CACHE_BASE, "env-win-a-"))
    const dirB = mkdtempSync(path.join(CACHE_BASE, "env-win-b-"))
    tempDirs.push(dirA, dirB)

    process.env.KILLSTATA_DATA_DIR = dirB
    process.env.KILLSTATA_RUNTIME_DIR = "/rt/killstata"
    process.env.KILLSTATA_PYTHON = "/py/killstata"
    delete process.env.KAUSAL_DATA_DIR
    delete process.env.KAUSAL_RUNTIME_DIR
    delete process.env.KAUSAL_PYTHON

    expect(configuredDataDir()).toBe(dirB)
    expect(resolveDataDir()).toBe(dirB)
    expect(runtimeDir()).toBe("/rt/killstata")
    expect(pythonBin()).toBe("/py/killstata")

    process.env.KAUSAL_DATA_DIR = dirA
    process.env.KAUSAL_RUNTIME_DIR = "/rt/kausal"
    process.env.KAUSAL_PYTHON = "/py/kausal"

    expect(configuredDataDir()).toBe(dirA)
    expect(resolveDataDir()).toBe(dirA)
    expect(runtimeDir()).toBe("/rt/kausal")
    expect(pythonBin()).toBe("/py/kausal")
  })

  test("KAUSAL_DATA_DIR 为空串时仍被 resolveDataDir 拒绝（不静默回退）", () => {
    process.env.KILLSTATA_DATA_DIR = "/tmp"
    process.env.KAUSAL_DATA_DIR = ""
    expect(() => resolveDataDir()).toThrow("数据目录")
  })

  test("无 env 时默认 ~/.kausal*；无新目录且旧 ~/.killstata-harness* 存在时回退旧目录；共存优先 ~/.kausal*", () => {
    const home = mkdtempSync(path.join(CACHE_BASE, "env-home-"))
    tempDirs.push(home)
    const envModule = path.resolve(import.meta.dir, "../src/env.ts")
    const probe = () => {
      const r = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "-e",
          `import { configuredDataDir, runtimeDir, browsersDir } from ${JSON.stringify(envModule)}; console.log(JSON.stringify({ data: configuredDataDir(), runtime: runtimeDir(), browsers: browsersDir() }));`,
        ],
        {
          env: { PATH: "/usr/bin:/bin", HOME: home },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      expect(r.exitCode, r.stderr.toString()).toBe(0)
      return JSON.parse(r.stdout.toString().trim()) as { data: string; runtime: string; browsers: string }
    }

    // 1. 全新 HOME：默认 ~/.kausal, ~/.kausal/runtime, ~/.kausal/browsers
    expect(probe()).toEqual({
      data: path.join(home, ".kausal"),
      runtime: path.join(home, ".kausal", "runtime"),
      browsers: path.join(home, ".kausal", "browsers"),
    })

    // 2. 仅存在旧目录 ~/.killstata-harness* 时：自动回退旧目录
    mkdirSync(path.join(home, ".killstata-harness", "runtime"), { recursive: true })
    mkdirSync(path.join(home, ".killstata-harness", "browsers"), { recursive: true })
    expect(probe()).toEqual({
      data: path.join(home, ".killstata-harness"),
      runtime: path.join(home, ".killstata-harness", "runtime"),
      browsers: path.join(home, ".killstata-harness", "browsers"),
    })

    // 3. 新旧并存时：优先 ~/.kausal*
    mkdirSync(path.join(home, ".kausal", "runtime"), { recursive: true })
    mkdirSync(path.join(home, ".kausal", "browsers"), { recursive: true })
    expect(probe()).toEqual({
      data: path.join(home, ".kausal"),
      runtime: path.join(home, ".kausal", "runtime"),
      browsers: path.join(home, ".kausal", "browsers"),
    })
  })
})
