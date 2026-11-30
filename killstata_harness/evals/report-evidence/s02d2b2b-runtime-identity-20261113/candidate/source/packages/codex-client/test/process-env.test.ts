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
