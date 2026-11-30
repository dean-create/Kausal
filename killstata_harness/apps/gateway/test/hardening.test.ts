// 加固：Codex 进程启动后不应在后台联网同步插件市场（会在 CODEX_HOME/.tmp 下建 plugins-clone-* 并起 git 进程）。
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const data = mkdtempSync(path.join(tmpdir(), "ks-hard-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake"
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
afterAll(() => { g.stop(); rmSync(data, { recursive: true, force: true }) })

describe("加固：关闭 Codex 的插件市场后台同步", () => {
  test("配置里 plugins = false；进程启动并空闲数秒后，CODEX_HOME 下没有插件克隆目录", async () => {
    const ws = (await (await fetch(base + "/api/workspaces", { method: "POST", headers, body: JSON.stringify({ name: "h" }) })).json()).id as string
    const home = path.join(data, "workspaces", ws, "codex-home")
    for (let i = 0; i < 100 && !g.workers.get(ws); i++) await Bun.sleep(50)
    await fetch(`${base}/api/workspaces/${ws}/state`, { headers }); await fetch(`${base}/api/workspaces/${ws}/threads`, { headers }) // 触发进程启动
    await Bun.sleep(5000)
    expect(readFileSync(path.join(home, "config.toml"), "utf8")).toMatch(/^plugins = false$/m)
    const tmp = path.join(home, ".tmp"); const entries = existsSync(tmp) ? readdirSync(tmp) : []
    expect(entries.filter((n) => n.startsWith("plugins-clone"))).toEqual([])
    expect(existsSync(path.join(home, "plugins"))).toBe(false)
  }, 60000)
})
