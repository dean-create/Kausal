// H3：运行中追加输入（turn/steer）。真实 Codex + 真实 Gateway + 可控假模型。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const data = mkdtempSync(path.join(tmpdir(), "ks-steer-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake"
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const say = (t: string) => sse(d({ content: t }), d({}, "stop"), "[DONE]")
const callTool = (name: string, args: object) => sse(d({ tool_calls: [{ index: 0, id: "c" + Math.random().toString(36).slice(2, 8), type: "function", function: { name, arguments: JSON.stringify(args) } }] }), d({}, "tool_calls"), "[DONE]")
const slowCmd = (sec: number) => callTool("exec_command", { cmd: `sleep ${sec}`, yield_time_ms: 30000 })

let script: string[] = []; const bodies: any[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  bodies.push(await req.json()); return new Response(script.shift() ?? say("默认回复"), { headers: { "content-type": "text/event-stream" } })
} })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: "POST", headers, body: JSON.stringify(body) })
let ws: string; const events: any[] = []; const ctrl = new AbortController()
const waitFor = async (pred: (e: any) => boolean, from = 0, ms = 60000) => { const t = Date.now(); for (;;) { const e = events.slice(from).find(pred); if (e) return e; if (Date.now() - t > ms) throw new Error("超时：" + JSON.stringify(events.slice(from).map((x) => x.type))); await Bun.sleep(30) } }
const startThread = async () => (await (await post(`/api/workspaces/${ws}/threads`)).json()).id as string
const begin = async (t: string, text: string) => { const from = events.length; const r = await (await post(`/api/workspaces/${ws}/threads/${t}/turns`, { text })).json(); return { from, turnId: r.turnId as string } }
const steer = (t: string, body: object) => post(`/api/workspaces/${ws}/threads/${t}/steer`, body)
const count = (b: any, needle: string) => JSON.stringify(b.messages).split(needle).length - 1

beforeAll(async () => {
  ws = (await (await post("/api/workspaces", { name: "steer" })).json()).id
  const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
  ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data: ")); if (l) events.push(JSON.parse(l.slice(6))) } } } catch {} })()
  await waitFor((e) => e.type === "worker.status" && e.status === "ready")
})
afterAll(() => { ctrl.abort(); g.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true }) })

describe("H3 运行中补充", () => {
  test("回合进行中补充一句：下一次上游请求能看到，且只出现一次；重复提交（同一 clientRequestId）不重复", async () => {
    script = [slowCmd(3), say("看到补充了")]
    const t = await startThread(); const n = bodies.length; const { from, turnId } = await begin(t, "开始")
    await waitFor((e) => e.type === "item.started" && e.item.type === "commandExecution", from)
    const a = await steer(t, { text: "STEER-MARK-1 改按省份聚类", turnId, clientRequestId: "req-1" }); expect(a.status).toBe(202)
    const b = await steer(t, { text: "STEER-MARK-1 改按省份聚类", turnId, clientRequestId: "req-1" }); expect(b.status).toBe(202)
    expect((await b.json()).deduped).toBe(true)
    expect((await waitFor((e) => e.type === "turn.completed", from)).status).toBe("completed")
    const last = bodies.slice(n).at(-1)
    expect(count(last, "STEER-MARK-1")).toBe(1)
    expect(bodies.slice(n).slice(0, -1).every((x) => count(x, "STEER-MARK-1") === 0)).toBe(true) // 之前的请求没有
  }, 120000)

  test("回合结束后补充 / 对另一个空闲线程补充 / 回合号对不上：都被拒绝并给出明确错误码", async () => {
    script = [slowCmd(3), say("完成")]
    const a = await startThread(); const b = await startThread()
    const { from, turnId } = await begin(a, "A 开始")
    await waitFor((e) => e.type === "item.started" && e.item.type === "commandExecution", from)
    const other = await steer(b, { text: "给 B", turnId }); expect(other.status).toBe(409); expect((await other.json()).code).toBe("no_active_turn")
    const wrong = await steer(a, { text: "错的回合", turnId: "not-the-turn" }); expect(wrong.status).toBe(409); expect((await wrong.json()).code).toBe("turn_mismatch")
    await waitFor((e) => e.type === "turn.completed", from)
    const late = await steer(a, { text: "太晚了", turnId }); expect(late.status).toBe(409); expect((await late.json()).code).toBe("no_active_turn")
    expect((await steer(a, { text: "  " })).status).toBe(400)
  }, 120000)

  test("有待回答的提问时拒绝补充（必须先处理卡片）", async () => {
    script = [callTool("request_user_input", { questions: [{ id: "q", header: "决定", question: "按哪层聚类？", options: [{ label: "地区", description: "d" }, { label: "省份", description: "d" }] }] }), say("已记录")]
    const t = await startThread(); const { from, turnId } = await begin(t, "需要提问")
    const ask = await waitFor((e) => e.type === "interaction.requested", from)
    const r = await steer(t, { text: "不理卡片", turnId }); expect(r.status).toBe(409); expect((await r.json()).code).toBe("interaction_pending")
    await post(`/api/workspaces/${ws}/interactions/${ask.interaction.id}`, { kind: "answers", answers: { q: ["地区"] } })
    expect((await waitFor((e) => e.type === "turn.completed", from)).status).toBe("completed")
  }, 120000)
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
