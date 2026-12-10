// G6：交付、冻结副本、复现重跑、复现包。真实 Codex（动态工具 research_deliver）+ 真实 Gateway + 真实沙箱内 Python。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { unzipSync } from "fflate"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const data = mkdtempSync(path.join(tmpdir(), "ks-del-")); const outside = mkdtempSync(path.join(tmpdir(), "ks-del-out-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake-key"; process.env.KILLSTATA_REPRO_TIMEOUT_MS = "60000"
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const deliver = (args: object) => sse(d({ tool_calls: [{ index: 0, id: "c" + Math.random().toString(36).slice(2, 8), type: "function", function: { name: "research_deliver", arguments: JSON.stringify(args) } }] }), d({}, "tool_calls"), "[DONE]")
const say = (t: string) => sse(d({ content: t }), d({}, "stop"), "[DONE]")
let script: string[] = []; const bodies: any[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { bodies.push(await req.json()); return new Response(script.shift() ?? say("完成"), { headers: { "content-type": "text/event-stream" } }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const call = async (method: string, p: string, body?: unknown) => { const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); return r }
let ws: string; let thread: string; const events: any[] = []; const ctrl = new AbortController()
const waitFor = async (pred: (e: any) => boolean, from: number, ms = 90000) => { const t = Date.now(); for (;;) { const e = events.slice(from).find(pred); if (e) return e; if (Date.now() - t > ms) throw new Error("超时"); await Bun.sleep(40) } }
const out = () => path.join(data, "workspaces", ws, "outputs"); const inp = () => path.join(data, "workspaces", ws, "inputs")

/** 让模型调用一次 research_deliver，返回 Gateway 发出的 delivery.created（若被拒绝则返回工具结果文本）。 */
async function runDeliver(args: object) {
  script = [deliver(args), say("好")]; const from = events.length; const n = bodies.length
  await call("POST", `/api/workspaces/${ws}/threads/${thread}/turns`, { text: "交付" })
  await waitFor((e) => e.type === "turn.completed", from)
  const tool = bodies.slice(n).flatMap((b) => b.messages).filter((m: any) => m.role === "tool").at(-1)?.content as string
  return { created: events.slice(from).find((e) => e.type === "delivery.created")?.delivery, tool }
}
const py = (code: string) => code.trimStart()

beforeAll(async () => {
  ws = (await (await call("POST", "/api/workspaces", { name: "交付" })).json()).id
  mkdirSync(inp(), { recursive: true }); writeFileSync(path.join(inp(), "data.csv"), "x,y\n1,2\n2,4\n3,6\n")
  const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
  ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data: ")); if (l) events.push(JSON.parse(l.slice(6))) } } } catch {} })()
  thread = (await (await call("POST", `/api/workspaces/${ws}/threads`)).json()).id
})
afterAll(() => { ctrl.abort(); g.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) })

describe("复现重跑", () => {
  test("成功：确定性脚本在干净目录重跑，结果文件逐字节一致", async () => {
    writeFileSync(path.join(out(), "run.py"), py(`
import csv
rows = list(csv.DictReader(open("${inp()}/data.csv")))
total = sum(int(r["y"]) for r in rows)
open("result.csv", "w").write(f"total\\n{total}\\n")
open("report.md", "w").write(f"# 报告\\n合计 {total}\\n")
`))
    writeFileSync(path.join(out(), "result.csv"), "total\n12\n"); writeFileSync(path.join(out(), "report.md"), "# 报告\n合计 12\n")
    const { created } = await runDeliver({ title: "成功", summary: "s", files: ["result.csv", "report.md"], entrypoint: "run.py" })
    expect(created.reproduction.status).toBe("reproduced"); expect(created.reproduction.files.map((f: any) => f.result)).toEqual(["match", "match"])
    expect(created.reproduction.note).toContain("不说明研究结论成立"); expect(created.verification).toBe("unverified")
    expect(created.files.find((f: any) => f.path === "run.py").role).toBe("code")
    expect(existsSync(path.join(data, "workspaces", ws, "repro", created.id))).toBe(false) // 干净目录用完即清理
  }, 120000)

  test("结果不一致：脚本含随机数，重跑得到不同的文件 → mismatch，并告知模型不要声称已复现", async () => {
    writeFileSync(path.join(out(), "rand.py"), py(`
import random, time
open("noisy.csv", "w").write(f"v\\n{random.random()}{time.time_ns()}\\n")
`))
    writeFileSync(path.join(out(), "noisy.csv"), "v\n0.123\n")
    const { created, tool } = await runDeliver({ title: "不一致", summary: "s", files: ["noisy.csv"], entrypoint: "rand.py" })
    expect(created.reproduction.status).toBe("mismatch"); expect(created.reproduction.files[0].result).toBe("mismatch")
    expect(tool).toContain("mismatch"); expect(tool).toContain("不要声称已复现")
  }, 120000)

  test("脚本失败：抛异常 → failed，返回退出码与 stderr 末尾", async () => {
    writeFileSync(path.join(out(), "boom.py"), py(`raise RuntimeError("故意失败-12345")\n`)); writeFileSync(path.join(out(), "any.csv"), "a\n1\n")
    const { created } = await runDeliver({ title: "失败", summary: "s", files: ["any.csv"], entrypoint: "boom.py" })
    expect(created.reproduction.status).toBe("failed"); expect(created.reproduction.exitCode).not.toBe(0); expect(created.reproduction.stderrTail).toContain("故意失败-12345")
  }, 120000)

  test("依赖了输出目录里已有的文件：干净目录里读不到 → failed（不会靠残留文件蒙混过关）", async () => {
    writeFileSync(path.join(out(), "leftover.txt"), "上一次运行留下的"); writeFileSync(path.join(out(), "dep.py"), py(`open("final.txt", "w").write(open("leftover.txt").read())\n`)); writeFileSync(path.join(out(), "final.txt"), "上一次运行留下的")
    const { created } = await runDeliver({ title: "残留", summary: "s", files: ["final.txt"], entrypoint: "dep.py" })
    expect(created.reproduction.status).toBe("failed"); expect(created.reproduction.stderrTail).toMatch(/FileNotFoundError|No such file/)
  }, 120000)

  test("越界与副作用：脚本想写原始输入、读主目录、联网，全部被沙箱拒绝（→ failed），原始数据不变", async () => {
    const before = readFileSync(path.join(inp(), "data.csv"), "utf8")
    writeFileSync(path.join(out(), "evil.py"), py(`
import os, sys
try:
    open("${inp()}/data.csv", "a").write("tamper")
    print("WROTE-INPUT")
except Exception as e:
    print("blocked-write", type(e).__name__, file=sys.stderr); sys.exit(3)
`)); writeFileSync(path.join(out(), "x.csv"), "a\n1\n")
    const w = await runDeliver({ title: "篡改", summary: "s", files: ["x.csv"], entrypoint: "evil.py" })
    expect(w.created.reproduction.status).toBe("failed"); expect(w.created.reproduction.stderrTail).toContain("blocked-write")
    expect(readFileSync(path.join(inp(), "data.csv"), "utf8")).toBe(before)
    writeFileSync(path.join(out(), "net.py"), py(`
import urllib.request, sys
try:
    urllib.request.urlopen("https://example.com", timeout=5); print("NET-OK")
except Exception as e:
    print("blocked-net", file=sys.stderr); sys.exit(4)
`))
    const n = await runDeliver({ title: "联网", summary: "s", files: ["x.csv"], entrypoint: "net.py" })
    expect(n.created.reproduction.status).toBe("failed"); expect(n.created.reproduction.stderrTail).toContain("blocked-net")
  }, 180000)

  test("图片等无法逐字节比较的格式：不判为不一致，也不当作已复现 → not_comparable", async () => {
    writeFileSync(path.join(out(), "plot.py"), py(`
import os
open("fig.png", "wb").write(os.urandom(64))
`)); writeFileSync(path.join(out(), "fig.png"), Buffer.alloc(64, 1))
    const { created } = await runDeliver({ title: "图", summary: "s", files: ["fig.png"], entrypoint: "plot.py" })
    expect(created.reproduction.status).toBe("not_comparable"); expect(created.reproduction.files[0].result).toBe("unchecked")
  }, 120000)
})

describe("路径越界：交付被拒绝，不产生交付记录", () => {
  const cases: [string, object][] = [
    ["穿越", { files: ["../workspace.json"] }], ["绝对路径", { files: [path.join("/etc", "hosts")] }], ["不存在", { files: ["nope.csv"] }],
    ["入口穿越", { files: ["result.csv"], entrypoint: "../evil.py" }], ["入口非 py", { files: ["result.csv"], entrypoint: "result.csv" }],
    ["依赖穿越", { files: ["result.csv"], entrypoint: "run.py", support: ["../x.py"] }],
  ]
  beforeAll(() => { symlinkSync(path.join(outside, "s.txt"), path.join(out(), "linked.csv")); writeFileSync(path.join(outside, "s.txt"), "机密") })
  for (const [name, extra] of [...cases, ["符号链接文件", { files: ["linked.csv"] }] as [string, object]]) {
    test(name, async () => {
      const before = (await (await call("GET", `/api/workspaces/${ws}/state`)).json()).deliveries.length
      const { tool, created } = await runDeliver({ title: "t", summary: "s", ...extra })
      expect(created).toBeUndefined(); expect(tool).toContain("交付被拒绝")
      expect((await (await call("GET", `/api/workspaces/${ws}/state`)).json()).deliveries.length).toBe(before)
    }, 120000)
  }
})

describe("冻结副本与复现包", () => {
  test("交付后输出目录里的文件被改写，已交付版本不变；下载的是冻结版本", async () => {
    const { created } = await runDeliver({ title: "冻结", summary: "s", files: ["result.csv", "report.md"], entrypoint: "run.py" })
    writeFileSync(path.join(out(), "result.csv"), "total\n999\n")
    const r = await call("GET", `/api/workspaces/${ws}/deliveries/${created.id}/files/result.csv`)
    expect(await r.text()).toBe("total\n12\n")
    expect((await call("GET", `/api/workspaces/${ws}/deliveries/${created.id}/files/..%2Frun.py`)).status).toBe(404)
    expect((await call("GET", `/api/workspaces/${ws}/deliveries/${created.id}/files/not-delivered.txt`)).status).toBe(404)
  }, 120000)
  test("复现包：包含冻结文件、清单（哈希、输入哈希、环境版本、复现结果）与说明", async () => {
    const list = (await (await call("GET", `/api/workspaces/${ws}/state`)).json()).deliveries; const dlv = list.find((x: any) => x.title === "冻结")
    const r = await call("GET", `/api/workspaces/${ws}/deliveries/${dlv.id}/bundle`); expect(r.status).toBe(200)
    const zip = unzipSync(new Uint8Array(await r.arrayBuffer())); const names = Object.keys(zip).sort()
    expect(names).toEqual(["README.md", "files/report.md", "files/result.csv", "files/run.py", "manifest.json"])
    const man = JSON.parse(new TextDecoder().decode(zip["manifest.json"]))
    expect(man.inputs[0]).toMatchObject({ path: "data.csv" }); expect(man.inputs[0].sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(man.environment.python).toMatch(/^3\.\d+/); expect(man.environment.pyfixest).toBeTruthy()
    expect(man.reproduction.status).toBe("reproduced"); expect(man.verification).toBe("unverified")
    expect(new TextDecoder().decode(zip["files/result.csv"])).toBe("total\n12\n")
    const readme = new TextDecoder().decode(zip["README.md"]); expect(readme).toContain("未经独立核验"); expect(readme).toContain("python run.py")
    expect(JSON.stringify(man)).not.toContain(data) // 清单不暴露本机绝对路径
  })
  test("没有入口脚本的交付：如实标为未做复现检查", async () => {
    const { created } = await runDeliver({ title: "无入口", summary: "s", files: ["report.md"] })
    expect(created.reproduction.status).toBe("not_requested")
  }, 120000)
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
