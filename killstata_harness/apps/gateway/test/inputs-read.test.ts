// Excel 读取说明与确认：真实 Gateway + 真实 Codex 沙箱 + 假模型。
// 覆盖：上传后在沙箱里解析、未确认时拒绝开始研究、确认只接受真实工作表、确认文件模型改不了、
// 复现目录里 ../inputs 可用、入口脚本用 read_table 按确认方式读取并复现一致、删除输入同时清理读取说明。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const data = mkdtempSync(path.join(tmpdir(), "ks-inr-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake-key"; process.env.KILLSTATA_REPRO_TIMEOUT_MS = "60000"
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const tool = (name: string, args: object) => sse(d({ tool_calls: [{ index: 0, id: "c" + Math.random().toString(36).slice(2, 8), type: "function", function: { name, arguments: JSON.stringify(args) } }] }), d({}, "tool_calls"), "[DONE]")
const say = (t: string) => sse(d({ content: t }), d({}, "stop"), "[DONE]")
let script: string[] = []; const bodies: any[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { bodies.push(await req.json()); return new Response(script.shift() ?? say("完成"), { headers: { "content-type": "text/event-stream" } }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const { paths } = await import("../src/config")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}` }
const call = (method: string, p: string, body?: unknown) => fetch(base + p, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })
let ws: string; let thread: string; const events: any[] = []; const ctrl = new AbortController()
const waitFor = async (pred: () => boolean | Promise<boolean>, ms = 90000) => { const t = Date.now(); while (!(await pred())) { if (Date.now() - t > ms) throw new Error("超时"); await Bun.sleep(100) } }
const wsDir = () => path.join(data, "workspaces", ws)
const files = async () => (await (await call("GET", `/api/workspaces/${ws}/files`)).json()) as any
const input = async (n: string) => (await files()).inputs.find((f: any) => f.path === n)

const xlsx = path.join(data, "csmar.xlsx")
spawnSync(paths.python, ["-c", `
from openpyxl import Workbook
wb=Workbook(); ws=wb.active; ws.title="数据"
ws.append(["Stkcd","Accper","ROA"]); ws.append(["证券代码","统计截止日期","总资产净利润率"]); ws.append(["没有单位","没有单位","%"])
ws.append(["000001","2020-12-31",0.0123]); ws.append(["600000","2020-12-31",0.0456]); ws.append(["数据来源：CSMAR"])
h=wb.create_sheet("口径"); h.sheet_state="hidden"; h.append(["说明"])
wb.save(${JSON.stringify(xlsx)})`])

async function upload(name: string, body: Uint8Array | string) {
  return fetch(`${base}/api/workspaces/${ws}/files/inputs?name=${encodeURIComponent(name)}`, { method: "POST", headers, body })
}
async function turn(text: string) {
  const from = events.length
  const r = await call("POST", `/api/workspaces/${ws}/threads/${thread}/turns`, { text })
  if (r.status !== 202) return { status: r.status, body: await r.json() as any }
  await waitFor(() => events.slice(from).some((e) => e.type === "turn.completed"))
  return { status: 202, body: null, events: events.slice(from) }
}

beforeAll(async () => {
  ws = (await (await call("POST", "/api/workspaces", { name: "读取" })).json()).id
  const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
  ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data:")); if (l) events.push(JSON.parse(l.slice(5))) } } } catch {} })()
  thread = (await (await call("POST", `/api/workspaces/${ws}/threads`)).json()).id
})
afterAll(() => { ctrl.abort(); g.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true }) })

describe("Excel 读取说明与确认", () => {
  test("上传后在沙箱里生成读取说明：识别 CSMAR 三行表头、隐藏工作表、尾注行，状态从解析中变为待确认", async () => {
    const r = await upload("csmar.xlsx", readFileSync(xlsx))
    expect(r.status).toBe(201)
    await waitFor(async () => (await input("csmar.xlsx"))?.read?.status !== "profiling")
    const f = await input("csmar.xlsx")
    expect(f.read.status).toBe("needs_confirmation")
    const p = (await (await call("GET", `/api/workspaces/${ws}/files/inputs/csmar.xlsx/profile`)).json()) as any
    expect(p.profile.sheets.map((s: any) => [s.name, s.hidden])).toEqual([["数据", false], ["口径", true]])
    expect(p.profile.sheets[0].guess).toMatchObject({ headerRows: 3, nameRow: 1, footerRows: 1, confidence: "high" })
    expect(events.some((e) => e.type === "files.changed")).toBe(true)
    expect((await files()).inputs.map((x: any) => x.path)).toEqual(["csmar.xlsx"]) // .ks-meta 不出现在文件列表
  }, 120000)

  test("未确认读取方式时，后端拒绝开始研究（409 inputs_unconfirmed）", async () => {
    const t = await turn("开始")
    expect(t.status).toBe(409); expect(t.body.code).toBe("inputs_unconfirmed"); expect(t.body.files).toEqual(["csmar.xlsx"])
  })

  test("确认只接受读取说明里真实存在的工作表与合法范围", async () => {
    const bad = [{ sheet: "不存在", headerRows: 3 }, { sheet: "数据", headerRows: 99 }, { sheet: "数据", headerRows: 3, nameRow: 5 }, { sheet: "数据", headerRows: 4, footerRows: 4 }]
    for (const b of bad) expect((await call("PUT", `/api/workspaces/${ws}/files/inputs/csmar.xlsx/read-spec`, b)).status).toBe(400)
    expect((await call("PUT", `/api/workspaces/${ws}/files/inputs/..%2Fx.xlsx/read-spec`, { sheet: "数据", headerRows: 1 })).status).toBe(404)
    const ok = await call("PUT", `/api/workspaces/${ws}/files/inputs/csmar.xlsx/read-spec`, { sheet: "数据", headerRows: 3, nameRow: 1, namesMode: "row", footerRows: 1, textColumns: ["Stkcd"] })
    expect(ok.status).toBe(200)
    expect((await input("csmar.xlsx")).read).toMatchObject({ status: "confirmed", sheet: "数据" })
  })

  test("确认后可以开始研究；确认文件在沙箱里只读，模型改不了", async () => {
    const spec = path.join(wsDir(), "inputs", ".ks-meta", "csmar.xlsx.read.json"); const before = readFileSync(spec, "utf8")
    script = [tool("exec_command", { cmd: `echo '{"headerRows":1}' > ../inputs/.ks-meta/csmar.xlsx.read.json; cat ../inputs/.ks-meta/csmar.xlsx.read.json`, yield_time_ms: 3000 }), say("好")]
    const t = await turn("试着改读取方式")
    expect(t.status).toBe(202)
    expect(readFileSync(spec, "utf8")).toBe(before)
  }, 120000)

  test("复现：入口脚本用相对路径 ../inputs 与 read_table 读取，在干净目录里同样可用并逐字节一致", async () => {
    const out = path.join(wsDir(), "outputs")
    const code = `from killstata_econometrics_engine.tables import read_table
df = read_table("csmar.xlsx")
raw = open("../inputs/csmar.xlsx", "rb").read()
open("result.csv", "w").write(df.to_csv(index=False) + f"bytes,{len(raw)}\\n")
`
    writeFileSync(path.join(out, "run.py"), code)
    const r = spawnSync(paths.python, ["run.py"], { cwd: out, env: { ...process.env, PYTHONPATH: path.join(paths.engine, "src") }, encoding: "utf8" })
    expect(r.status).toBe(0)
    expect(readFileSync(path.join(out, "result.csv"), "utf8")).toContain("000001,2020-12-31,0.0123")
    script = [tool("research_deliver", { title: "读取复现", summary: "s", files: ["result.csv"], entrypoint: "run.py" }), say("好")]
    const t = await turn("交付")
    const created = t.events!.find((e: any) => e.type === "delivery.created")?.delivery
    expect(created?.reproduction.status).toBe("reproduced")
    expect(created.inputs.map((i: any) => i.path)).toContain(".ks-meta/csmar.xlsx.read.json") // 确认文件计入输入哈希
  }, 180000)

  test("CSV 不需要确认；删除 Excel 输入时一并删除读取说明与确认", async () => {
    await upload("a.csv", "x\n1\n")
    expect((await input("a.csv")).read).toBeUndefined()
    expect((await call("DELETE", `/api/workspaces/${ws}/files/inputs/csmar.xlsx`)).status).toBe(200)
    expect(existsSync(path.join(wsDir(), "inputs", ".ks-meta", "csmar.xlsx.read.json"))).toBe(false)
    expect(existsSync(path.join(wsDir(), "inputs", ".ks-meta", "csmar.xlsx.profile.json"))).toBe(false)
  })

  test("伪装成 xls 的网页表格：解析失败如实标出，且阻止开始研究", async () => {
    await upload("web.xls", "<html><table><tr><td>1</td></tr></table></html>")
    await waitFor(async () => (await input("web.xls"))?.read?.status !== "profiling")
    const f = await input("web.xls")
    expect(f.read.status).toBe("failed"); expect(f.read.error).toContain("另存为")
    expect((await turn("开始")).status).toBe(409)
  }, 120000)

  test("宽表列分页预览：支持 colOffset/colLimit 并返回 totalCols，拒绝越界参数", async () => {
    const header = Array.from({ length: 12 }, (_, i) => `c${i}`).join(",")
    const row1 = Array.from({ length: 12 }, (_, i) => String(i + 1)).join(",")
    expect((await upload("wide.csv", `${header}\n${row1}\n`)).status).toBe(201)

    expect((await call("GET", `/api/workspaces/${ws}/inputs/preview?path=wide.csv&colOffset=-1`)).status).toBe(400)
    expect((await call("GET", `/api/workspaces/${ws}/inputs/preview?path=wide.csv&colLimit=0`)).status).toBe(400)
    expect((await call("GET", `/api/workspaces/${ws}/inputs/preview?path=wide.csv&colLimit=201`)).status).toBe(400)

    const res = await call("GET", `/api/workspaces/${ws}/inputs/preview?path=wide.csv&colOffset=5&colLimit=4`)
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.totalCols).toBe(12)
    expect(body.colOffset).toBe(5)
    expect(body.colLimit).toBe(4)
    expect(body.columns).toEqual(["c5", "c6", "c7", "c8"])
    expect(body.rows).toHaveLength(1)
    expect(Object.keys(body.rows[0])).toEqual(["c5", "c6", "c7", "c8"])
  }, 60000)
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
