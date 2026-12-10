// 协议覆盖矩阵暴露的缺口：模型正在向用户提问（待答请求）时用户点“停止”，
// Codex 会撤销这条请求（serverRequest/resolved）。Gateway 不能继续把它当作待答，否则界面上留着一张已经没用的提问卡。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const data = mkdtempSync(path.join(tmpdir(), "ks-intpend-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake"
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const say = (t: string) => sse(d({ content: t }), d({}, "stop"), "[DONE]")
const ask = sse(d({ tool_calls: [{ index: 0, id: "cq1", type: "function", function: { name: "request_user_input", arguments: JSON.stringify({ questions: [{ id: "q", header: "确认", question: "选哪个？", options: [{ label: "甲", description: "甲" }, { label: "乙", description: "乙" }] }] }) } }] }), d({}, "tool_calls"), "[DONE]")

let script: string[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { await req.json(); return new Response(script.shift() ?? say("默认回复"), { headers: { "content-type": "text/event-stream" } }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: "POST", headers, body: JSON.stringify(body) })
const get = (p: string) => fetch(base + p, { headers })
let ws: string; const events: any[] = []; const ctrl = new AbortController()
const waitFor = async (pred: (e: any) => boolean, from = 0, ms = 60000) => { const t = Date.now(); for (;;) { const e = events.slice(from).find(pred); if (e) return e; if (Date.now() - t > ms) throw new Error("超时：" + JSON.stringify(events.slice(from).map((x) => x.type))); await Bun.sleep(40) } }

beforeAll(async () => {
  ws = (await (await post("/api/workspaces", { name: "intpend" })).json()).id
  const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
  ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const line = b.split("\n").find((l) => l.startsWith("data: ")); if (line) events.push(JSON.parse(line.slice(6))) } } } catch { /* 结束 */ } })()
  await waitFor((e) => e.type === "worker.status" && e.status === "ready")
})
afterAll(() => { ctrl.abort(); g.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true }) })

let voidedId = ""
describe("提问期间停止", () => {
  test("待答请求在回合被中断后立即作废：state 不再返回，并发出 interaction.resolved", async () => {
    script = [ask]
    const t = (await (await post(`/api/workspaces/${ws}/threads`)).json()).id as string
    const from = events.length
    const r = await (await post(`/api/workspaces/${ws}/threads/${t}/turns`, { text: "问我一个问题" })).json()
    const req = await waitFor((e) => e.type === "interaction.requested", from)
    voidedId = req.interaction.id
    expect(((await (await get(`/api/workspaces/${ws}/state`)).json()) as any).pending.length).toBe(1)
    expect((await post(`/api/workspaces/${ws}/threads/${t}/interrupt`, { turnId: r.turnId })).status).toBe(200)
    expect((await waitFor((e) => e.type === "turn.completed", from)).status).toBe("interrupted")
    await waitFor((e) => e.type === "interaction.resolved" && e.interactionId === req.interaction.id, from, 5000)
    expect(((await (await get(`/api/workspaces/${ws}/state`)).json()) as any).pending.length).toBe(0)
  }, 120000)

  test("作废后再回答这条请求：明确 409，不会报成功", async () => {
    const stale = await post(`/api/workspaces/${ws}/interactions/${voidedId}`, { kind: "answers", answers: { q: ["甲"] } })
    expect(voidedId).not.toBe(""); expect(stale.status).toBe(409)
  })
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
