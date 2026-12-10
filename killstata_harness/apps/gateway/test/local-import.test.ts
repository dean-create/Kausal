// 从本机导入数据（接口层）：认证、禁区、导入结果、原文件不动。目录与文件规则的细节在 local-files.test.ts。
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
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
mkdirSync(path.join(src, "panels")); writeFileSync(path.join(src, "panels", "panel.csv"), "id,y\n1,2\n"); writeFileSync(path.join(src, "panels", "notes.exe"), "x")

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
    const again = (await call("POST", `/api/workspaces/${ws}/import`, { paths: [file, secret, path.join(src, "panels", "notes.exe")] })).json()
    expect(again.imported).toEqual([]); expect(again.failed.map((f: any) => f.error)).toEqual([expect.stringContaining("同名"), expect.stringContaining("不能导入"), expect.stringContaining("只能导入数据文件")])
    expect(readFileSync(stored, "utf8")).toBe("id,y\n1,2\n")
    expect(existsSync(path.join(data, "workspaces", ws, "inputs", "notes.exe"))).toBe(false)
    writeFileSync(path.join(src, "panels", "survey.sav"), "sav-bytes")
    writeFileSync(path.join(src, "panels", "ref.pdf"), "%PDF-1.4\n")
    writeFileSync(path.join(src, "panels", "ref.docx"), "PK\x03\x04")
    const m2Imp = (await call("POST", `/api/workspaces/${ws}/import`, { paths: [path.join(src, "panels", "survey.sav"), path.join(src, "panels", "ref.pdf"), path.join(src, "panels", "ref.docx")] })).json()
    expect(m2Imp.failed).toEqual([])
    expect(m2Imp.imported.map((i: any) => i.path)).toEqual(["survey.sav", "ref.pdf", "ref.docx"])
  })
  test("参数不合法（空、太多、不是字符串）：400；没有凭据：拒绝", async () => {
    const ws = (await call("POST", "/api/workspaces", { name: "参数测试" })).json().id
    expect((await call("POST", `/api/workspaces/${ws}/import`, { paths: [] })).status).toBe(400)
    expect((await call("POST", `/api/workspaces/${ws}/import`, { paths: Array.from({ length: 51 }, (_, i) => `/x/${i}.csv`) })).status).toBe(400)
    expect((await call("POST", `/api/workspaces/${ws}/import`, { paths: [1] })).status).toBe(400)
    expect((await call("POST", `/api/workspaces/${ws}/import`, { paths: [path.join(src, "panels", "panel.csv")] }, false)).status).toBeGreaterThanOrEqual(400)
  })
  test("POST /api/workspaces/from-local-dir：绑定为只读项目工作目录，不预先复制或读取任何 Excel 文件，支持按需预览与单文件载入", async () => {
    const folder = path.join(src, "实证面板目录")
    mkdirSync(folder, { recursive: true })
    const csvFile = path.join(folder, "main.csv")
    const fakeXlsx = path.join(folder, "panel_2024.xlsx")
    writeFileSync(csvFile, "id,y\n1,10\n2,20\n")
    writeFileSync(fakeXlsx, "not-even-parsed-on-open")
    writeFileSync(path.join(folder, "ignore.exe"), "bin")
    const before = statSync(csvFile).mtimeMs

    const res = await call("POST", "/api/workspaces/from-local-dir", { path: folder })
    expect(res.status).toBe(201)
    const body = res.json()
    expect(body.workspace.name).toBe("实证面板目录")
    expect(body.workspace.sourceDir).toBe(folder)
    // workspace.json 严格保持三字段（兼容 research-branches / method-packages）
    const wsJson = JSON.parse(readFileSync(path.join(data, "workspaces", body.workspace.id, "workspace.json"), "utf8"))
    expect(Object.keys(wsJson).sort()).toEqual(["createdAt", "id", "name"])

    // 打开文件夹时绝不复制文件到 inputs/，也不触发 .ks-meta Excel 解析
    const inputsDir = path.join(data, "workspaces", body.workspace.id, "inputs")
    expect(existsSync(path.join(inputsDir, "main.csv"))).toBe(false)
    expect(existsSync(path.join(inputsDir, "panel_2024.xlsx"))).toBe(false)
    expect(existsSync(path.join(inputsDir, ".ks-meta"))).toBe(false)
    expect(statSync(csvFile).mtimeMs).toBe(before)

    // GET /files 返回 inputs=[]，但通过纯元数据列出 sourceFiles（不含 .exe），不触发任何 Excel 读取
    const filesRes = await call("GET", `/api/workspaces/${body.workspace.id}/files`)
    expect(filesRes.status).toBe(200)
    const filesBody = filesRes.json()
    expect(filesBody.inputs).toEqual([])
    expect(filesBody.sourceDir).toBe(folder)
    expect(filesBody.sourceFiles.map((f: any) => f.path)).toEqual(["main.csv", "panel_2024.xlsx"])
    expect(existsSync(path.join(inputsDir, ".ks-meta"))).toBe(false)

    // 按需只读下载工作目录单文件，拒绝越界与不支持扩展名
    const dlRes = await fetch(`http://127.0.0.1:${g.server.port}/api/workspaces/${body.workspace.id}/files/source/main.csv`, {
      headers: { cookie: `ks_session=${g.session}` },
    })
    expect(dlRes.status).toBe(200)
    expect(await dlRes.text()).toBe("id,y\n1,10\n2,20\n")
    expect((await call("GET", `/api/workspaces/${body.workspace.id}/files/source/ignore.exe`)).status).toBe(415)
    expect((await call("GET", `/api/workspaces/${body.workspace.id}/files/source/..%2Fmain.csv`)).status).toBe(400)

    // 可按需单文件载入到 inputs/（仅复制该单文件）
    const stageRes = await call("POST", `/api/workspaces/${body.workspace.id}/source/stage`, { path: "main.csv" })
    expect(stageRes.status).toBe(201)
    expect(stageRes.json().path).toBe("main.csv")
    expect(readFileSync(path.join(inputsDir, "main.csv"), "utf8")).toBe("id,y\n1,10\n2,20\n")
    expect(statSync(path.join(inputsDir, "main.csv")).mode & 0o777).toBe(0o444)
    expect(existsSync(path.join(inputsDir, "panel_2024.xlsx"))).toBe(false)

    // 空目录也允许绑定为工作目录
    const emptyDir = path.join(src, "空白研究目录")
    mkdirSync(emptyDir, { recursive: true })
    const emptyRes = await call("POST", "/api/workspaces/from-local-dir", { path: emptyDir })
    expect(emptyRes.status).toBe(201)
    expect(emptyRes.json().workspace.name).toBe("空白研究目录")
    expect(emptyRes.json().workspace.sourceDir).toBe(emptyDir)

    // 禁区、文件、相对路径与无凭据均拒绝
    expect((await call("POST", "/api/workspaces/from-local-dir", { path: data })).status).toBe(403)
    expect((await call("POST", "/api/workspaces/from-local-dir", { path: csvFile })).status).toBe(400)
    expect((await call("POST", "/api/workspaces/from-local-dir", { path: "relative/dir" })).status).toBe(400)
    expect((await call("POST", "/api/workspaces/from-local-dir", { path: folder }, false)).status).toBeGreaterThanOrEqual(400)
  })
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
