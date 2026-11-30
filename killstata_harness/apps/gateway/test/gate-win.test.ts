import { afterEach, describe, expect, test } from "bun:test"
import { gateDir, gateEnabled, hookCommandFor, quoteHookArg } from "../src/gate"
import type { WorkspacePaths } from "../src/workspaces"

const ENV_KEYS = ["KAUSAL_GATE", "KILLSTATA_GATE"] as const
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe("gate Windows cmd.exe /C 引号与 KAUSAL_GATE* 兼容", () => {
  test("quoteHookArg 在 win32 使用双引号并按 CommandLineToArgvW 转义末尾反斜杠，在 POSIX 保持单引号转义", () => {
    expect(quoteHookArg("C:\\Program Files\\Kausal\\bun.exe", "win32")).toBe('"C:\\Program Files\\Kausal\\bun.exe"')
    expect(quoteHookArg('C:\\a "quoted"\\b', "win32")).toBe('"C:\\a \\"quoted\\"\\b"')
    expect(quoteHookArg("C:\\Users\\alice\\gate\\", "win32")).toBe('"C:\\Users\\alice\\gate\\\\"')
    expect(quoteHookArg('C:\\a\\"b\\\\', "win32")).toBe('"C:\\a\\\\\\"b\\\\\\\\"')
    expect(quoteHookArg("/a'b/c", "darwin")).toBe("'/a'\\''b/c'")
  })

  test("hookCommandFor 在 win32 生成三个双引号参数以适配 cmd.exe /C", () => {
    const w = { codexHome: "C:\\Users\\Alice Smith\\.kausal\\workspaces\\1\\codex-home" } as WorkspacePaths
    const cmd = hookCommandFor(w, "win32", "C:\\Program Files\\Kausal\\bun.exe", "C:\\Program Files\\Kausal\\delivery-gate.ts")
    expect(cmd).toBe(
      `"C:\\Program Files\\Kausal\\bun.exe" "C:\\Program Files\\Kausal\\delivery-gate.ts" "${gateDir(w)}"`,
    )
    expect(cmd.startsWith('"')).toBe(true)
    expect(cmd.includes("'")).toBe(false)
  })

  test("gateEnabled 优先读取 KAUSAL_GATE 并回退到 KILLSTATA_GATE", () => {
    delete process.env.KAUSAL_GATE
    delete process.env.KILLSTATA_GATE
    expect(gateEnabled()).toBe(true)

    process.env.KILLSTATA_GATE = "off"
    expect(gateEnabled()).toBe(false)

    process.env.KAUSAL_GATE = "on"
    expect(gateEnabled()).toBe(true)

    process.env.KAUSAL_GATE = "off"
    process.env.KILLSTATA_GATE = "on"
    expect(gateEnabled()).toBe(false)
  })
})
