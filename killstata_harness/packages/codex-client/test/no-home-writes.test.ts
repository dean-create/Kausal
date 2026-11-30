// 边界：任何由本项目启动的 Codex 进程都不得在用户的 ~/.codex 下读写。
// 用一个不在系统临时目录下的假 HOME（Codex 拒绝在临时目录建辅助目录，沙箱也放行临时目录，都会让测试失真），
// 运行 doctor 和 app-server，再确认假 HOME 下没有出现 .codex。
import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { CodexRpc, harnessRoot } from "../src/rpc"
import { runtimeDir } from "../../../apps/gateway/src/env"

const fakeHome = path.join(harnessRoot, ".cache/no-home-writes/home")
const env = { ...process.env, HOME: fakeHome, KILLSTATA_RUNTIME_DIR: runtimeDir() }

describe("不写用户的 ~/.codex", () => {
  test("bun run doctor 不在 HOME 下创建 .codex", () => {
    rmSync(fakeHome, { recursive: true, force: true }); mkdirSync(fakeHome, { recursive: true })
    spawnSync("bun", [path.join(harnessRoot, "scripts/doctor.ts")], { env, encoding: "utf8" })
    expect(existsSync(path.join(fakeHome, ".codex"))).toBe(false)
  }, 60000)
  test("Gateway 使用的 app-server 不在 HOME 下创建 .codex", async () => {
    rmSync(fakeHome, { recursive: true, force: true }); mkdirSync(fakeHome, { recursive: true })
    const saved = process.env.HOME; process.env.HOME = fakeHome
    const home = path.join(harnessRoot, ".cache/no-home-writes/codex-home"); mkdirSync(home, { recursive: true })
    try { const rpc = new CodexRpc({}, home); await rpc.init(); rpc.close() } finally { process.env.HOME = saved }
    await Bun.sleep(300)
    expect(existsSync(path.join(fakeHome, ".codex"))).toBe(false)
    expect(existsSync(path.join(home, "tmp"))).toBe(true) // 对照：辅助目录确实建在了指定的 CODEX_HOME 下
  }, 60000)
})
