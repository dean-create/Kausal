// H5：研究计划（update_plan → turn/plan/updated → plan.updated 事件与 /state 快照）。真实 Codex + 真实 Gateway + 假模型。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { normalizePlan } from "../src/plans"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const data = mkdtempSync(path.join(tmpdir(), "ks-plan-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake"
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const say = (t: string) => sse(d({ content: t }), d({}, "stop"), "[DONE]")
const callTool = (name: string, args: object) => sse(d({ tool_calls: [{ index: 0, id: "c" + Math.random().toString(36).slice(2, 8), type: "function", function: { name, arguments: JSON.stringify(args) } }] }), d({}, "tool_calls"), "[DONE]")
let script: string[] = []; const bodies: any[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { bodies.push(await req.json()); return new Response(script.shift() ?? say("默认回复"), { headers: { "content-type": "text/event-stream" } }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: "POST", headers, body: JSON.stringify(body) })
let ws: string; const events: any[] = []; const ctrl = new AbortController()
const waitFor = async (pred: (e: any) => boolean, from = 0, ms = 60000) => { const t = Date.now(); for (;;) { const e = events.slice(from).find(pred); if (e) return e; if (Date.now() - t > ms) throw new Error("超时：" + JSON.stringify(events.slice(from).map((x) => x.type))); await Bun.sleep(30) } }
const plan = (steps: [string, string][], explanation?: string) => callTool("update_plan", { explanation, plan: steps.map(([step, status]) => ({ step, status })) })
beforeAll(async () => {
  ws = (await (await post("/api/workspaces", { name: "plan" })).json()).id
  const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
  ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data: ")); if (l) events.push(JSON.parse(l.slice(6))) } } } catch {} })()
  await waitFor((e) => e.type === "worker.status" && e.status === "ready")
})
afterAll(() => { ctrl.abort(); g.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true }) })

describe("H5 研究计划", () => {
  test("模型能看到 update_plan 工具，基础指令里要求多步研究先给计划", async () => {
    script = [say("你好")]
    const t = (await (await post(`/api/workspaces/${ws}/threads`)).json()).id; const n = bodies.length; const from = events.length
    await post(`/api/workspaces/${ws}/threads/${t}/turns`, { text: "你好" }); await waitFor((e) => e.type === "turn.completed", from)
    expect((bodies[n].tools as any[]).map((x) => x.function.name)).toContain("update_plan")
    expect(JSON.stringify(bodies[n].messages)).toContain("`update_plan` 给出计划")
  }, 90000)
  test("两次 update_plan（状态推进）→ 两条 plan.updated，/state 只保留最新一份；没有计划的线程没有快照", async () => {
    script = [plan([["检查数据", "in_progress"], ["基准回归", "pending"], ["交付", "pending"]], "先看数据"), plan([["检查数据", "completed"], ["基准回归", "in_progress"], ["交付", "pending"]]), say("完成")]
    const t = (await (await post(`/api/workspaces/${ws}/threads`)).json()).id; const other = (await (await post(`/api/workspaces/${ws}/threads`)).json()).id
    const from = events.length; await post(`/api/workspaces/${ws}/threads/${t}/turns`, { text: "做研究" })
    await waitFor((e) => e.type === "turn.completed", from)
    const ups = events.slice(from).filter((e) => e.type === "plan.updated")
    expect(ups.length).toBe(2); expect(ups[0].threadId).toBe(t)
    expect(ups[0].plan.map((s: any) => s.status)).toEqual(["inProgress", "pending", "pending"]); expect(ups[0].explanation).toBe("先看数据")
    expect(ups[1].plan.map((s: any) => s.status)).toEqual(["completed", "inProgress", "pending"])
    const st = await (await fetch(`${base}/api/workspaces/${ws}/state`, { headers })).json()
    const mine = st.plans.filter((p: any) => p.threadId === t); expect(mine.length).toBe(1)
    expect(mine[0].plan.map((s: any) => s.status)).toEqual(["completed", "inProgress", "pending"])
    expect(st.plans.some((p: any) => p.threadId === other)).toBe(false)
  }, 120000)
})

describe("计划快照的清洗", () => {
  test("状态归一、文字与数量封顶、非法结构被丢弃、线程 ID 不能带路径", () => {
    const p = normalizePlan({ threadId: "abc-1", turnId: "t", plan: [{ step: "x".repeat(1000), status: "in_progress" }, { step: "", status: "completed" }, { step: "y", status: "weird" }] })!
    expect(p.plan.length).toBe(2); expect(p.plan[0]!.step.length).toBe(300); expect(p.plan.map((s) => s.status)).toEqual(["inProgress", "pending"])
    expect(normalizePlan({ threadId: "../evil", plan: [{ step: "a", status: "pending" }] })).toBeUndefined()
    expect(normalizePlan({ threadId: "a", plan: [] })).toBeUndefined(); expect(normalizePlan(null)).toBeUndefined()
    expect(normalizePlan({ threadId: "a", plan: Array.from({ length: 80 }, (_, i) => ({ step: "s" + i, status: "pending" })) })!.plan.length).toBe(30)
  })
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
