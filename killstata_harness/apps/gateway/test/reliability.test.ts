// G4：重启恢复、进程崩溃、并发保护、流式上传。真实 Codex + 真实 Gateway + 可控假模型。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const data = mkdtempSync(path.join(tmpdir(), "ks-rel-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake-key"
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const say = (t: string) => sse(d({ content: t }), d({}, "stop"), "[DONE]")
const ask = () => sse(d({ tool_calls: [{ index: 0, id: "q1", type: "function", function: { name: "request_user_input", arguments: JSON.stringify({ questions: [{ id: "q", header: "h", question: "继续吗？", options: [{ label: "是", description: "是" }, { label: "否", description: "否" }] }] }) } }] }), d({}, "tool_calls"), "[DONE]")

// 假模型：队列里的 "HANG" 表示挂起直到释放
let script: string[] = []; const bodies: any[] = []; let release = () => {}
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
  bodies.push(await req.json()); const next = script.shift() ?? say("默认")
  if (next !== "HANG") return new Response(next, { headers: { "content-type": "text/event-stream" } })
  const gate = new Promise<void>((r) => (release = r)); const enc = new TextEncoder()
  return new Response(new ReadableStream({ async start(c) { c.enqueue(enc.encode(sse(d({ content: "开头" })))); await gate; c.enqueue(enc.encode(say("结尾"))); c.close() } }), { headers: { "content-type": "text/event-stream" } })
} })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")

type G = ReturnType<typeof startGateway>
class Client {
  events: any[] = []; ctrl = new AbortController(); base: string; headers: Record<string, string>
  constructor(public g: G) { this.base = `http://127.0.0.1:${g.server.port}`; this.headers = { origin: this.base, cookie: `ks_session=${g.session}`, "content-type": "application/json" } }
  call = async (method: string, p: string, body?: unknown) => { const r = await fetch(this.base + p, { method, headers: this.headers, body: body === undefined ? undefined : JSON.stringify(body) }); const t = await r.text(); return { status: r.status, json: () => JSON.parse(t), text: t } }
  async listen(ws: string) {
    const res = await fetch(`${this.base}/api/workspaces/${ws}/events`, { headers: this.headers, signal: this.ctrl.signal })
    ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data: ")); if (l) this.events.push(JSON.parse(l.slice(6))) } } } catch {} })()
  }
  async waitFor(pred: (e: any) => boolean, from = 0, ms = 40000) { const t = Date.now(); for (;;) { const e = this.events.slice(from).find(pred); if (e) return e; if (Date.now() - t > ms) throw new Error("超时：" + JSON.stringify(this.events.slice(from).map((x) => x.type))); await Bun.sleep(40) } }
  close() { this.ctrl.abort(); this.g.stop() }
}
afterAll(() => { upstream.stop(true); rmSync(data, { recursive: true, force: true }) })

describe("Gateway 重启后恢复", () => {
  test("工作区、线程、历史都在；继续对话时模型看到此前的内容", async () => {
    const a = new Client(startGateway({ port: 0 }))
    const ws = (await a.call("POST", "/api/workspaces", { name: "重启" })).json().id
    await a.listen(ws)
    const t = (await a.call("POST", `/api/workspaces/${ws}/threads`)).json().id
    script = [say("已记住：蓝色")]
    let from = a.events.length; await a.call("POST", `/api/workspaces/${ws}/threads/${t}/turns`, { text: "请记住：我喜欢蓝色" })
    await a.waitFor((e) => e.type === "turn.completed", from); a.close()

    const b = new Client(startGateway({ port: 0 }))
    try {
      expect((await b.call("GET", "/api/workspaces")).json().map((w: any) => w.id)).toContain(ws)
      const threads = (await b.call("GET", `/api/workspaces/${ws}/threads`)).json(); expect(threads.map((x: any) => x.id)).toContain(t)
      const hist = (await b.call("GET", `/api/workspaces/${ws}/threads/${t}`)).json(); expect(hist.turns).toHaveLength(1)
      expect(JSON.stringify(hist.turns)).toContain("请记住：我喜欢蓝色")
      await b.listen(ws); script = [say("好的")]; const n = bodies.length; from = b.events.length
      expect((await b.call("POST", `/api/workspaces/${ws}/threads/${t}/turns`, { text: "我喜欢什么颜色？" })).status).toBe(202)
      await b.waitFor((e) => e.type === "turn.completed", from)
      expect(JSON.stringify(bodies.slice(n).map((x) => x.messages))).toContain("请记住：我喜欢蓝色")
    } finally { b.close() }
  }, 120000)
})

describe("进程崩溃与并发", () => {
  let c: Client; let ws: string; let thread: string
  beforeAll(async () => {
    c = new Client(startGateway({ port: 0 })); ws = (await c.call("POST", "/api/workspaces", { name: "崩溃" })).json().id; await c.listen(ws)
    thread = (await c.call("POST", `/api/workspaces/${ws}/threads`)).json().id
  })
  afterAll(() => c.close())
  const send = (t: string, text: string) => c.call("POST", `/api/workspaces/${ws}/threads/${t}/turns`, { text })

  test("同一线程不能并发提交：同时两次只有一次成功，运行中再发被 409 拒绝，完成后可再发", async () => {
    script = ["HANG"]; const from = c.events.length
    const [r1, r2] = await Promise.all([send(thread, "甲"), send(thread, "乙")])
    expect([r1.status, r2.status].sort()).toEqual([202, 409])
    expect([r1, r2].find((r) => r.status === 409)!.json().code).toBe("turn_in_progress")
    await c.waitFor((e) => e.type === "item.delta", from)
    expect((await send(thread, "丙")).status).toBe(409)
    const st = (await c.call("GET", `/api/workspaces/${ws}/state`)).json(); expect(st.active).toEqual([expect.objectContaining({ threadId: thread })])
    release(); await c.waitFor((e) => e.type === "turn.completed", from)
    expect((await c.call("GET", `/api/workspaces/${ws}/state`)).json().active).toEqual([])
    script = [say("再来")]; const f2 = c.events.length; expect((await send(thread, "丁")).status).toBe(202); await c.waitFor((e) => e.type === "turn.completed", f2)
  }, 90000)

  test("运行中进程被强制终止：回合如实失败、待答请求作废，之后可以继续", async () => {
    script = [ask()]; const from = c.events.length
    await send(thread, "会提问")
    const req = await c.waitFor((e) => e.type === "interaction.requested", from)
    ;((c.g.workers.get(ws) as any).rpc.child as { kill(s: string): void }).kill("SIGKILL")
    const done = await c.waitFor((e) => e.type === "turn.completed", from)
    expect(done.status).toBe("failed"); expect(done.error).toContain("意外退出")
    await c.waitFor((e) => e.type === "interaction.resolved" && e.interactionId === req.interaction.id, from)
    await c.waitFor((e) => e.type === "worker.status" && e.status === "exited", from)
    expect((await c.call("POST", `/api/workspaces/${ws}/interactions/${req.interaction.id}`, { kind: "answers", answers: { q: ["是"] } })).status).toBe(409)
    script = [say("恢复了")]; const f2 = c.events.length
    expect((await send(thread, "继续")).status).toBe(202)
    expect((await c.waitFor((e) => e.type === "turn.completed", f2)).status).toBe("completed")
  }, 90000)
})

describe("流式上传", () => {
  let c: Client; let ws: string; let inputs: string
  beforeAll(async () => { c = new Client(startGateway({ port: 0 })); ws = (await c.call("POST", "/api/workspaces", { name: "上传" })).json().id; inputs = path.join(data, "workspaces", ws, "inputs") })
  afterAll(() => { delete process.env.KILLSTATA_MAX_UPLOAD; c.close() })
  const url = (name: string) => `${c.base}/api/workspaces/${ws}/files/inputs?name=${encodeURIComponent(name)}`
  const leftovers = () => readdirSync(inputs).filter((n) => n.startsWith(".upload-"))

  test("160MB 流式写入：大小一致，内存增长远小于文件大小", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(97); const total = 160
    const body = new ReadableStream<Uint8Array>({ async pull(ctl) { if (sent >= total) return ctl.close(); sent++; ctl.enqueue(chunk) } }); let sent = 0
    Bun.gc(true); const before = process.memoryUsage().rss; let peak = before
    const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss) }, 20)
    const r = await fetch(url("big.csv"), { method: "POST", headers: { origin: c.base, cookie: c.headers.cookie! }, body, duplex: "half" } as any)
    clearInterval(timer)
    expect(r.status).toBe(201); expect((await r.json()).size).toBe(total * 1024 * 1024)
    expect(statSync(path.join(inputs, "big.csv")).size).toBe(total * 1024 * 1024)
    expect(peak - before).toBeLessThan(90 * 1024 * 1024)
    expect(leftovers()).toEqual([])
  }, 120000)

  test("声明长度与实际不符（连接中断）：返回错误，不留下半个文件或临时文件", async () => {
    await new Promise<void>((resolve) => {
      const u = new URL(url("cut.csv"))
      const req = httpRequest({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: "POST", headers: { origin: c.base, cookie: c.headers.cookie!, "content-length": "100000" } })
      req.on("error", () => {}); req.write(Buffer.alloc(5000, 98)); setTimeout(() => { req.destroy(); resolve() }, 200)
    })
    await Bun.sleep(400)
    expect(existsSync(path.join(inputs, "cut.csv"))).toBe(false); expect(leftovers()).toEqual([])
  })

  test("超过上限：413，且不留下文件；同名并发上传只有一个成功", async () => {
    process.env.KILLSTATA_MAX_UPLOAD = "1000"
    const over = await fetch(url("over.csv"), { method: "POST", headers: { origin: c.base, cookie: c.headers.cookie! }, body: new Uint8Array(5000) })
    expect(over.status).toBe(413); expect(existsSync(path.join(inputs, "over.csv"))).toBe(false); expect(leftovers()).toEqual([])
    delete process.env.KILLSTATA_MAX_UPLOAD
    const up = () => fetch(url("same.csv"), { method: "POST", headers: { origin: c.base, cookie: c.headers.cookie! }, body: new Uint8Array(2000).fill(99) })
    const rs = await Promise.all([up(), up()]); expect(rs.map((r) => r.status).sort()).toEqual([201, 409])
    expect(readFileSync(path.join(inputs, "same.csv")).length).toBe(2000); expect(leftovers()).toEqual([])
  })
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
