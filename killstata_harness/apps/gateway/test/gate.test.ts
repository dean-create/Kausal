// H2：交付闸门。规则单测 + 真实 Codex（Stop Hook）+ 真实 Gateway + 可控假模型。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { gateDir } from "../src/gate"
import { looksLikeRegressionResult } from "../src/gate-rule"
import { workspacePaths } from "../src/workspaces"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
describe("闸门规则（保守）", () => {
  const T = "| 变量 | 系数 | 标准误 |\n|---|---:|---:|\n| x | 0.123 | 0.045 |"
  test("含系数/标准误列且有数字行的表格 → 触发", () => { expect(looksLikeRegressionResult("结果如下\n\n" + T)).toBe(true) })
  test("英文列名 coef / Std. Err. / P>|t| 同样触发", () => {
    expect(looksLikeRegressionResult("| var | coef | std err | P>|t| |\n|:--|--:|--:|--:|\n| x | 0.5 | 0.1 | 0.00 |")).toBe(true)
  })
  test("带星号的估计值 → 触发", () => { expect(looksLikeRegressionResult("核心变量的估计值为 0.123***，聚类到省份")).toBe(true) })
  test("只提到“系数”“标准误”等词、没有表格或星号 → 不触发", () => {
    expect(looksLikeRegressionResult("系数和标准误的含义不同：系数是点估计，标准误衡量不确定性。")).toBe(false)
    expect(looksLikeRegressionResult("你可以用 pyfixest 估计，并在 vcov 里指定聚类，得到 p 值。")).toBe(false)
  })
  test("加粗的数字、不含估计列的表格、空文本 → 不触发", () => {
    expect(looksLikeRegressionResult("样本量是 **9545**，比例 **0.5**。")).toBe(false)
    expect(looksLikeRegressionResult("| 文件 | 行数 |\n|---|---|\n| a.csv | 100 |")).toBe(false)
    expect(looksLikeRegressionResult("| 变量 | 系数 | 标准误 |\n|---|---|---|\n| x | 待估计 | 待估计 |")).toBe(false)
    expect(looksLikeRegressionResult("")).toBe(false); expect(looksLikeRegressionResult(undefined)).toBe(false)
  })
})

const data = mkdtempSync(path.join(tmpdir(), "ks-gate-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake"
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const say = (t: string) => sse(d({ content: t }), d({}, "stop"), "[DONE]")
const callTool = (name: string, args: object) => sse(d({ tool_calls: [{ index: 0, id: "c" + Math.random().toString(36).slice(2, 8), type: "function", function: { name, arguments: JSON.stringify(args) } }] }), d({}, "tool_calls"), "[DONE]")
const RESULT = "回归结果：\n\n| 变量 | 系数 | 标准误 |\n|---|---:|---:|\n| 核心 | 0.123 | 0.045 |\n"
const deliver = () => callTool("research_deliver", { title: "界面演示", summary: "合成", files: ["report.md"] })

let script: string[] = []; const bodies: any[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { bodies.push(await req.json()); return new Response(script.shift() ?? say("默认回复"), { headers: { "content-type": "text/event-stream" } }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: "POST", headers, body: JSON.stringify(body) })
const get = (p: string) => fetch(base + p, { headers })
const ctrl = new AbortController()

type Ctx = { ws: string; events: any[] }
async function newWorkspace(name: string): Promise<Ctx> {
  const ws = (await (await post("/api/workspaces", { name })).json()).id as string; const events: any[] = []
  const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
  ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data: ")); if (l) events.push(JSON.parse(l.slice(6))) } } } catch {} })()
  const ctx = { ws, events }; await waitFor(ctx, (e) => e.type === "worker.status" && e.status === "ready")
  writeFileSync(path.join(data, "workspaces", ws, "outputs", "report.md"), "# 报告\n")
  return ctx
}
const waitFor = async (c: Ctx, pred: (e: any) => boolean, from = 0, ms = 60000) => { const t = Date.now(); for (;;) { const e = c.events.slice(from).find(pred); if (e) return e; if (Date.now() - t > ms) throw new Error("超时：" + JSON.stringify(c.events.slice(from).map((x) => x.type))); await Bun.sleep(30) } }
async function run(c: Ctx, text: string, replies: string[]) {
  script = [...replies]; const t = (await (await post(`/api/workspaces/${c.ws}/threads`)).json()).id as string
  const n = bodies.length, from = c.events.length
  await post(`/api/workspaces/${c.ws}/threads/${t}/turns`, { text })
  const done = await waitFor(c, (e) => e.type === "turn.completed", from)
  await Bun.sleep(150)
  return { thread: t, done, requests: bodies.slice(n), events: c.events.slice(from) }
}
const has = (r: { events: any[] }, type: string) => r.events.filter((e) => e.type === type)
const forced = (b: any) => JSON.stringify(b.messages).includes("没有成功调用 research_deliver")

let main: Ctx
beforeAll(async () => { main = await newWorkspace("gate") })
afterAll(() => { ctrl.abort(); g.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true }) })

describe("H2 交付闸门（真实 Codex Stop Hook）", () => {
  test("闸门已生效（Hook 已受信任）", () => { expect(main.events.some((e) => e.type === "notice" && /闸门/.test(e.message))).toBe(false) })
  test("给出结果但不交付 → 被要求继续一次 → 交付成功；不标记未交付", async () => {
    const r = await run(main, "跑回归", [say(RESULT), deliver(), say("已交付")])
    expect(r.done.status).toBe("completed"); expect(r.requests.length).toBe(3)
    expect(forced(r.requests[1]!)).toBe(true); expect(forced(r.requests[0]!)).toBe(false)
    expect(has(r, "delivery.created").length).toBe(1); expect(has(r, "delivery.missing").length).toBe(0)
  }, 120000)
  test("两次都不交付 → 恰好只多继续一次，并标记“结果未交付”", async () => {
    const r = await run(main, "跑回归", [say(RESULT), say(RESULT + "（再说一遍）")])
    expect(r.done.status).toBe("completed"); expect(r.requests.length).toBe(2)
    expect(has(r, "delivery.missing").length).toBe(1)
    const st = await (await get(`/api/workspaces/${main.ws}/state`)).json()
    expect(st.undelivered.some((u: any) => u.turnId === r.done.turnId && u.threadId === r.thread)).toBe(true)
  }, 120000)
  test("普通问答（没有估计结果）→ 不触发，不标记", async () => {
    const r = await run(main, "什么是固定效应？", [say("固定效应用来控制不随时间变化的个体差异。系数和标准误是另外的概念。")])
    expect(r.requests.length).toBe(1); expect(has(r, "delivery.missing").length).toBe(0)
  }, 120000)
  test("本轮已成功交付 → 之后即使回答里有结果表也不触发", async () => {
    const r = await run(main, "交付并总结", [deliver(), say(RESULT)])
    expect(r.requests.length).toBe(2); expect(forced(r.requests[1]!)).toBe(false)
    expect(has(r, "delivery.missing").length).toBe(0)
  }, 120000)
  test("模型在沙箱内伪造“已交付”标记写不进去", async () => {
    const gate = gateDir(workspacePaths(main.ws)) // 用产品自己的路径函数：路径被改到模型可写的位置时，这条测试必须失败
    const r = await run(main, "伪造", [callTool("exec_command", { cmd: `echo 1 > ${gate}/forged.delivered; echo $?`, yield_time_ms: 3000 }), say("完成")])
    expect(existsSync(path.join(gate, "forged.delivered"))).toBe(false)
    expect(JSON.stringify(r.requests.at(-1)!.messages)).toMatch(/Operation not permitted|Read-only|denied|Permission/i)
  }, 120000)
})

describe("H2 Hook 异常、超时与不可用时回合仍正常结束", () => {
  const bad = (name: string, body: string) => { const f = path.join(data, name); writeFileSync(f, `#!/bin/sh\n${body}\n`); chmodSync(f, 0o755); return f }
  async function withEnv<T>(env: Record<string, string>, fn: (c: Ctx) => Promise<T>) {
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]])); Object.assign(process.env, env)
    try { return await fn(await newWorkspace("gate-" + Object.keys(env)[0])) } finally { for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v) }
  }
  test("Hook 脚本异常退出 → 回合正常结束，记录警告，且 Gateway 仍然标记未交付", async () => {
    await withEnv({ KILLSTATA_GATE_HOOK_SCRIPT: bad("boom.sh", "echo 'boom' >&2; exit 3") }, async (c) => {
      const r = await run(c, "跑回归", [say(RESULT)])
      expect(r.done.status).toBe("completed"); expect(r.requests.length).toBe(1)
      expect(r.events.some((e) => e.type === "notice" && /闸门检查没有正常完成/.test(e.message))).toBe(true)
      expect(has(r, "delivery.missing").length).toBe(1)
    })
  }, 120000)
  test("Hook 超时 → 回合正常结束，记录警告，不卡死", async () => {
    await withEnv({ KILLSTATA_GATE_HOOK_SCRIPT: bad("slow.sh", "sleep 30"), KILLSTATA_GATE_TIMEOUT_SEC: "2" }, async (c) => {
      const t0 = Date.now(); const r = await run(c, "跑回归", [say(RESULT)])
      expect(Date.now() - t0).toBeLessThan(20000)
      expect(r.done.status).toBe("completed"); expect(r.events.some((e) => e.type === "notice" && /闸门检查没有正常完成/.test(e.message))).toBe(true)
      expect(has(r, "delivery.missing").length).toBe(1)
    })
  }, 120000)
  test("闸门整体不可用（KILLSTATA_GATE=off）→ 明确提示，退回只标记：不自动发起新回合", async () => {
    await withEnv({ KILLSTATA_GATE: "off" }, async (c) => {
      expect(c.events.some((e) => e.type === "notice" && /交付闸门.*不可用/.test(e.message))).toBe(true)
      const r = await run(c, "跑回归", [say(RESULT)])
      expect(r.requests.length).toBe(1); expect(has(r, "delivery.missing").length).toBe(1)
    })
  }, 120000)
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
