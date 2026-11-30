import { expect, test } from "bun:test"
import path from "node:path"
import { codexProcessEnv } from "../src/identity"

test("SDK环境生成与原RPC literal顺序/值等价，默认不继承宿主key", () => {
  const before = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = "synthetic-host-secret"
  try {
    const home = "/synthetic home/中文", extra: Record<string, string> = { PATH: "synthetic-extra", HOME: "/override", EXTRA: "value" }
    expect(codexProcessEnv(home, extra)).toEqual({ PATH: process.env.PATH ?? "", HOME: path.join(home, "home"), CODEX_HOME: home, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", ...extra })
    expect(Object.keys(codexProcessEnv(home, extra))).toEqual(["PATH", "HOME", "CODEX_HOME", "NO_PROXY", "no_proxy", "EXTRA"])
    expect(Object.keys(codexProcessEnv(home))).toEqual(["PATH", "HOME", "CODEX_HOME", "NO_PROXY", "no_proxy"])
    expect(JSON.stringify(codexProcessEnv(home))).not.toContain("synthetic-host-secret")
    expect(codexProcessEnv(home)).not.toHaveProperty("DEEPSEEK_API_KEY")
  } finally { if (before === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = before }
})

test("win32 下 codexProcessEnv 保留安全系统环境变量并过滤宿主密钥", () => {
  const env = codexProcessEnv("C:\\Users\\Alice\\.kausal\\workspaces\\w1\\codex-home", {}, {
    platform: "win32",
    hostEnv: {
      PATH: "C:\\Windows\\System32",
      SystemRoot: "C:\\Windows",
      WINDIR: "C:\\Windows",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      TEMP: "C:\\Users\\Alice\\AppData\\Local\\Temp",
      DEEPSEEK_API_KEY: "secret-key",
      CUSTOM_SECRET_TOKEN: "secret-token",
    },
  })
  expect(env.SystemRoot).toBe("C:\\Windows")
  expect(env.WINDIR).toBe("C:\\Windows")
  expect(env.ComSpec).toBe("C:\\Windows\\System32\\cmd.exe")
  expect(env.TEMP).toBe("C:\\Users\\Alice\\AppData\\Local\\Temp")
  expect(env.HOME).toBe("C:\\Users\\Alice\\.kausal\\workspaces\\w1\\codex-home\\home")
  expect(env.CODEX_HOME).toBe("C:\\Users\\Alice\\.kausal\\workspaces\\w1\\codex-home")
  expect(env.DEEPSEEK_API_KEY).toBeUndefined()
  expect(env.CUSTOM_SECRET_TOKEN).toBeUndefined()
})
