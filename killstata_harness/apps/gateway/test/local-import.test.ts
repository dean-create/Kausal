// 从本机导入数据（接口层）：认证、禁区、导入结果、原文件不动。目录与文件规则的细节在 local-files.test.ts。
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const data = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-imp-data-"))); const src = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-imp-src-")))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake-key"
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const call = async (method: string, p: string, body?: unknown, auth = true) => {
  const r = await fetch(base + p, { method, headers: auth ? headers : { origin: base }, body: body === undefined ? undefined : JSON.stringify(body) }); const t = await r.text()
  return { status: r.status, json: () => JSON.parse(t) }
}
afterAll(() => { g.stop(); rmSync(data, { recursive: true, force: true }); rmSync(src, { recursive: true, force: true }) })
mkdirSync(path.join(src, "panels")); writeFileSync(path.join(src, "panels", "panel.csv"), "id,y\n1,2\n"); writeFileSync(path.join(src, "panels", "notes.docx"), "x")

describe("浏览本机目录", () => {
  test("没有会话凭据：拒绝", async () => { expect((await call("GET", `/api/local/browse?path=${encodeURIComponent(src)}`, undefined, false)).status).toBeGreaterThanOrEqual(400) })
  test("列出目录和数据文件，不列其他文件", async () => {
    const r = await call("GET", `/api/local/browse?path=${encodeURIComponent(path.join(src, "panels"))}`)
    expect(r.status).toBe(200); expect(r.json().entries).toEqual([{ name: "panel.csv", kind: "file", size: 9 }])
  })
  test("我们自己的数据目录、/etc、相对路径、不存在的路径：拒绝", async () => {
    const q = (p: string) => call("GET", `/api/local/browse?path=${encodeURIComponent(p)}`)
    expect((await q(data)).status).toBe(403); expect((await q("/etc")).status).toBe(403)
    expect((await q("panels")).status).toBe(400); expect((await q(path.join(src, "nope"))).status).toBe(404)
  })
})

describe("导入进工作区", () => {
  test("复制进输入目录：内容一致、只读、原文件不变；再导入同名文件失败且不覆盖；禁区里的文件失败", async () => {
    const ws = (await call("POST", "/api/workspaces", { name: "导入测试" })).json().id
    const file = path.join(src, "panels", "panel.csv"); const before = statSync(file).mtimeMs
    const r = await call("POST", `/api/workspaces/${ws}/import`, { paths: [file] })
    expect(r.status).toBe(200); expect(r.json().imported).toEqual([{ path: "panel.csv", size: 9 }]); expect(r.json().failed).toEqual([])
    const stored = path.join(data, "workspaces", ws, "inputs", "panel.csv")
    expect(readFileSync(stored, "utf8")).toBe("id,y\n1,2\n"); expect(statSync(stored).mode & 0o777).toBe(0o444)
    expect(statSync(file).mtimeMs).toBe(before); expect(readFileSync(file, "utf8")).toBe("id,y\n1,2\n")
    const files = (await call("GET", `/api/workspaces/${ws}/files`)).json(); expect(files.inputs.map((f: any) => f.path)).toContain("panel.csv")
    const secret = path.join(data, "secret.csv"); writeFileSync(secret, "k")
    const again = (await call("POST", `/api/workspaces/${ws}/import`, { paths: [file, secret, path.join(src, "panels", "notes.docx")] })).json()
    expect(again.imported).toEqual([]); expect(again.failed.map((f: any) => f.error)).toEqual([expect.stringContaining("同名"), expect.stringContaining("不能导入"), expect.stringContaining("只能导入数据文件")])
    expect(readFileSync(stored, "utf8")).toBe("id,y\n1,2\n")
    expect(existsSync(path.join(data, "workspaces", ws, "inputs", "notes.docx"))).toBe(false)
  })
  test("参数不合法（空、太多、不是字符串）：400；没有凭据：拒绝", async () => {
    const ws = (await call("POST", "/api/workspaces", { name: "参数测试" })).json().id
    expect((await call("POST", `/api/workspaces/${ws}/import`, { paths: [] })).status).toBe(400)
    expect((await call("POST", `/api/workspaces/${ws}/import`, { paths: Array.from({ length: 51 }, (_, i) => `/x/${i}.csv`) })).status).toBe(400)
    expect((await call("POST", `/api/workspaces/${ws}/import`, { paths: [1] })).status).toBe(400)
    expect((await call("POST", `/api/workspaces/${ws}/import`, { paths: [path.join(src, "panels", "panel.csv")] }, false)).status).toBeGreaterThanOrEqual(400)
  })
})
