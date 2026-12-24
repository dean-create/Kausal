import { afterEach, describe, expect, test } from "bun:test"
import { gateDir, gateEnabled, hookCommandFor, pretoolHookCommandFor, quoteHookArg } from "../src/gate"
import type { WorkspacePaths } from "../src/workspaces"

const ENV_KEYS = ["KAUSAL_GATE", "KILLSTATA_GATE"] as const
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe("gate Windows PowerShell 引号与 KAUSAL_GATE* 兼容", () => {
  test("PowerShell 使用调用运算符并按字面量传递含空格、引号与美元符号的路径", () => {
    const w = { codexHome: "C:\\Users\\Alice Smith\\.kausal" } as WorkspacePaths
    const exe = "C:\\Program Files\\Kausal\\bun.exe"
    const script = "C:\\O'Brien\\$test\\hook.ts"
    expect(quoteHookArg(script, "win32")).toBe("'C:\\O''Brien\\$test\\hook.ts'")
    const expected = "& 'C:\\Program Files\\Kausal\\bun.exe' 'C:\\O''Brien\\$test\\hook.ts'"
    expect(pretoolHookCommandFor("win32", exe, script)).toBe(expected)
    expect(quoteHookArg("O’Brien", "win32")).toBe("'O’’Brien'")
    expect(hookCommandFor(w, "win32", exe, script)).toBe(expected + " '" + gateDir(w) + "'")
    expect(quoteHookArg("/a'b/c", "darwin")).toBe("'/a'\\''b/c'")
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
