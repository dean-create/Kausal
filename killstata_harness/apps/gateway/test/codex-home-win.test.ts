import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { buildExecutionPath, materializeProductSkills, reproEnv, systemFontDirs, windowsSandboxToml } from "../src/codex-home"
import { captureProductSnapshot } from "../src/execution-snapshot"
import { createWorkspace, workspacePaths } from "../src/workspaces"

const CACHE_BASE = path.resolve(import.meta.dir, "../../../.cache")
const tempDirs: string[] = []
const prevData = process.env.KAUSAL_DATA_DIR
const prevLegacyData = process.env.KILLSTATA_DATA_DIR

afterEach(() => {
  if (prevData === undefined) delete process.env.KAUSAL_DATA_DIR
  else process.env.KAUSAL_DATA_DIR = prevData
  if (prevLegacyData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = prevLegacyData
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe("codex-home Windows 兼容配置", () => {
  test("systemFontDirs 在 win32 返回 SystemRoot\\Fonts，在 POSIX 保持不变", () => {
    expect(systemFontDirs("win32", { SystemRoot: "D:\\Win" })).toEqual(["D:\\Win\\Fonts"])
    expect(systemFontDirs("win32", { WINDIR: "E:\\Windows" })).toEqual(["E:\\Windows\\Fonts"])
    expect(systemFontDirs("win32", {})).toEqual(["C:\\Windows\\Fonts"])
    expect(systemFontDirs("darwin")).toEqual([
      "/System/Library/Fonts",
      "/System/Library/Fonts/Supplemental",
      "/Library/Fonts",
      "/usr/share/fonts",
    ])
  })

  test("buildExecutionPath 在 win32 使用分号并保留 System32/SystemRoot/Wbem", () => {
    expect(
      buildExecutionPath("C:\\kausal\\runtime\\venv\\Scripts\\python.exe", "win32", { SystemRoot: "C:\\Windows" }),
    ).toBe("C:\\kausal\\runtime\\venv\\Scripts;C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem")
    expect(buildExecutionPath("/opt/rt/venv/bin/python", "darwin", {})).toBe("/opt/rt/venv/bin:/usr/bin:/bin")
  })

  test("windowsSandboxToml 默认省略 [windows] sandbox，仅显式配置合法值时输出", () => {
    expect(windowsSandboxToml("win32", {})).toBe("")
    expect(windowsSandboxToml("win32", { KAUSAL_WINDOWS_SANDBOX: "unelevated" })).toBe('[windows]\nsandbox = "unelevated"\n')
    expect(windowsSandboxToml("win32", { KILLSTATA_WINDOWS_SANDBOX: "elevated" })).toBe('[windows]\nsandbox = "elevated"\n')
    expect(windowsSandboxToml("win32", { KAUSAL_WINDOWS_SANDBOX: "mxc", KILLSTATA_WINDOWS_SANDBOX: "unelevated" })).toBe(
      '[windows]\nsandbox = "mxc"\n',
    )
    expect(windowsSandboxToml("win32", { KAUSAL_WINDOWS_SANDBOX: "invalid" })).toBe("")
    expect(windowsSandboxToml("darwin", { KAUSAL_WINDOWS_SANDBOX: "unelevated" })).toBe("")
  })

  test("reproEnv 在 win32 使用分号 PATH 并透传系统核心环境变量（不透传密钥）", () => {
    const winEnv = reproEnv("win32", {
      SystemRoot: "C:\\Windows",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      TEMP: "C:\\Users\\a\\AppData\\Local\\Temp",
      DEEPSEEK_API_KEY: "must-not-forward",
    })
    expect(winEnv.PATH).toContain(";C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem")
    expect(winEnv.SystemRoot).toBe("C:\\Windows")
    expect(winEnv.ComSpec).toBe("C:\\Windows\\System32\\cmd.exe")
    expect(winEnv.TEMP).toBeTruthy()
    expect(winEnv.TEMP).not.toBe("C:\\Users\\a\\AppData\\Local\\Temp")
    expect(winEnv.TMP).toBe(winEnv.TEMP)
    expect(winEnv.DEEPSEEK_API_KEY).toBeUndefined()
    expect(winEnv.PYTHONHASHSEED).toBe("0")
    expect(winEnv.PYTHONIOENCODING).toBe("utf-8")
    expect(winEnv.PYTHONUTF8).toBe("1")
  })

  test("materializeProductSkills 可清理上次物化的只读(0444)技能目录而不报权限错", () => {
    mkdirSync(CACHE_BASE, { recursive: true })
    const dir = mkdtempSync(path.join(CACHE_BASE, "codex-home-win-ro-"))
    tempDirs.push(dir)
    const prodDir = path.join(dir, "prod")
    const skillsSrc = path.join(dir, "skills-src")
    mkdirSync(path.join(skillsSrc, "research-workflow"), { recursive: true })
    writeFileSync(path.join(dir, "base.md"), "BASE\n")
    writeFileSync(path.join(dir, "compact.md"), "COMPACT\n")
    writeFileSync(path.join(skillsSrc, "research-workflow", "SKILL.md"), "---\nname: research-workflow\ndescription: rw\n---\n")
    const snap = captureProductSnapshot(prodDir, {
      baseInstructions: path.join(dir, "base.md"),
      compactPrompt: path.join(dir, "compact.md"),
      skills: skillsSrc,
    })

    process.env.KAUSAL_DATA_DIR = path.join(dir, "data")
    const ws = createWorkspace("ro-skills", { directory: snap.directory, expectedDigest: snap.digest })
    const w = workspacePaths(ws.id)
    const first = materializeProductSkills(w, { explicitNames: ["research-workflow"] })
    expect(first.materializedSkills).toEqual(["research-workflow"])

    const skillFile = path.join(w.codexHome, "skills", "research-workflow", "SKILL.md")
    chmodSync(skillFile, 0o444)
    const second = materializeProductSkills(w, { explicitNames: ["research-workflow"] })
    expect(second.materializedSkills).toEqual(["research-workflow"])
    expect(readFileSync(skillFile, "utf8")).toContain("research-workflow")
  })
})
