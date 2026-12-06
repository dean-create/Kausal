// 回归测试：公开静态像素鲨鱼图标、真实 .ico 二进制头、HEAD 放行与 Cache-Control 边界。
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const envNames = ["KILLSTATA_DATA_DIR", "DEEPSEEK_API_KEY"] as const
const savedEnv = Object.fromEntries(envNames.map((k) => [k, process.env[k]]))
const data = mkdtempSync(path.join(tmpdir(), "ks-favicon-"))
process.env.KILLSTATA_DATA_DIR = data
process.env.DEEPSEEK_API_KEY = "fake-key"

const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`

afterAll(() => {
  g.stop()
  rmSync(data, { recursive: true, force: true })
  for (const k of envNames) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

test("GET /favicon.ico 返回真实 ICO 魔数与 image/x-icon，且公开图标不含 no-store", async () => {
  const ico = await fetch(`${base}/favicon.ico`)
  expect(ico.status).toBe(200)
  expect(ico.headers.get("content-type")).toContain("image/x-icon")
  const cc = ico.headers.get("cache-control") ?? ""
  expect(cc).not.toContain("no-store")
  expect(cc).toContain("max-age=")
  const bytes = new Uint8Array(await ico.arrayBuffer())
  expect(bytes.length).toBeGreaterThan(64)
  // ICO header: reserved=0x0000, type=0x0001 (icon)
  expect(Array.from(bytes.slice(0, 4))).toEqual([0, 0, 1, 0])

  const png512 = await fetch(`${base}/kausal-shark-icon-512.png`)
  expect(png512.status).toBe(200)
  expect(png512.headers.get("cache-control") ?? "").not.toContain("no-store")
})

test("HEAD 公开图标返回 200，非公开路由无 Origin 的 HEAD 与伪造 Host 严格拒绝 403", async () => {
  const headIco = await fetch(`${base}/favicon.ico`, { method: "HEAD" })
  expect(headIco.status).toBe(200)
  expect(headIco.headers.get("content-type")).toContain("image/x-icon")
  expect(Number(headIco.headers.get("content-length"))).toBeGreaterThan(64)

  const head512 = await fetch(`${base}/kausal-shark-icon-512.png`, { method: "HEAD" })
  expect(head512.status).toBe(200)

  const badHeadApi = await fetch(`${base}/api/health`, { method: "HEAD" })
  expect(badHeadApi.status).toBe(403)

  const badHost = await fetch(`${base}/favicon.ico`, { headers: { host: "evil.example" } })
  expect(badHost.status).toBe(403)
})

test("已认证 GET / 返回 index.html 且严格携带 no-store 避免旧 HTML 缓存", async () => {
  const indexRes = await fetch(`${base}/`, { headers: { cookie: `ks_session=${g.session}` } })
  expect(indexRes.status).toBe(200)
  expect(indexRes.headers.get("cache-control") ?? "").toContain("no-store")
  const html = await indexRes.text()
  expect(html).toContain("./favicon.ico")
  expect(html).toContain("./kausal-shark-icon-512.png")
})
