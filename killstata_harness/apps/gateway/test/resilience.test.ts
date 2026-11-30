// 适配层与 Codex 的重试、压缩语义（真实 Codex + 真实 Gateway + 可控假模型）。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const envNames = ["KILLSTATA_DATA_DIR", "DEEPSEEK_API_KEY", "KILLSTATA_AUTO_COMPACT_TOKENS", "KILLSTATA_MODEL", "UPSTREAM_BASE_URL"] as const
const savedEnv = Object.fromEntries(envNames.map((k) => [k, process.env[k]]))
const data = mkdtempSync(path.join(tmpdir(), "ks-res-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake"; process.env.KILLSTATA_AUTO_COMPACT_TOKENS = "5000"; delete process.env.KILLSTATA_MODEL
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const usage = (n: number) => ({ choices: [], usage: { prompt_tokens: n, completion_tokens: 5, total_tokens: n + 5 } })
const say = (t: string, tokens = 20) => sse(d({ content: t }), d({}, "stop"), usage(tokens), "[DONE]")
const call = (cmd: string, tokens = 20) => sse(d({ tool_calls: [{ index: 0, id: "c" + Math.random().toString(36).slice(2, 8), type: "function", function: { name: "exec_command", arguments: JSON.stringify({ cmd, yield_time_ms: 2000 }) } }] }), d({}, "tool_calls"), usage(tokens), "[DONE]")

type Reply = string | Response | ((body: any) => string | Response)
let script: Reply[] = []; const bodies: any[] = []; let summaryText = "SUMMARY-OF-WORK：已完成前序步骤。"
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const body = await req.json(); bodies.push(body)
  const isCompaction = JSON.stringify(body.messages.at(-1)).includes("CONTEXT CHECKPOINT COMPACTION")
  if (isCompaction) return new Response(say(summaryText), { headers: { "content-type": "text/event-stream" } })
  const next = script.shift() ?? say("默认回复"); const r = typeof next === "function" ? next(body) : next
  return typeof r === "string" ? new Response(r, { headers: { "content-type": "text/event-stream" } }) : r
} })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: "POST", headers, body: JSON.stringify(body) })
let ws: string; const events: any[] = []; const ctrl = new AbortController()
const waitFor = async (pred: (e: any) => boolean, from = 0, ms = 40000) => { const t = Date.now(); for (;;) { const e = events.slice(from).find(pred); if (e) return e; if (Date.now() - t > ms) throw new Error("超时：" + JSON.stringify(events.slice(from).map((x) => x.type + (x.item ? ":" + x.item.type : "")))); await Bun.sleep(50) } }
const startThread = async () => (await (await post(`/api/workspaces/${ws}/threads`)).json()).id as string
const turn = async (thread: string, text: string) => { const from = events.length; await post(`/api/workspaces/${ws}/threads/${thread}/turns`, { text }); return from }
const outputs = () => path.join(data, "workspaces", ws, "outputs")
const countLines = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).length : 0)

beforeAll(async () => {
  ws = (await (await post("/api/workspaces", { name: "res" })).json()).id
  const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
  ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data: ")); if (l) events.push(JSON.parse(l.slice(6))) } } } catch {} })()
  await waitFor((e) => e.type === "worker.status" && e.status === "ready")
}, 30_000)
afterAll(async () => {
  ctrl.abort()
  await Promise.all([...g.workers.values()].map((w) => w.stopAndWait().catch(() => {})))
  g.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true })
  for (const k of envNames) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k] }
}, 30_000)

describe("错误语义：重试不会重复执行工具", () => {
  for (const [name, status] of [["429", 429], ["500", 500], ["503", 503]] as const) {
    test(`上游 ${name} 一次后恢复：回合完成，命令只执行一次`, async () => {
      const f = path.join(outputs(), `once-${name}.log`)
      script = [new Response("busy", { status, headers: status === 429 ? { "retry-after": "0" } : {} }), call(`echo run >> ${f}`), say("完成")]
      const t = await startThread(); const n = bodies.length; const from = await turn(t, "执行")
      const done = await waitFor((e) => e.type === "turn.completed", from)
      expect(done.status).toBe("completed"); expect(countLines(f)).toBe(1)
      expect(bodies.length - n).toBe(3) // 失败的一次 + 重试 + 工具结果之后的收尾
    }, 90000)
  }
  test("流在输出中途中断：Codex 重试并最终完成，命令只执行一次", async () => {
    const f = path.join(outputs(), "once-cut.log")
    script = [sse(d({ content: "半句话" })), call(`echo run >> ${f}`), say("完成")]
    const t = await startThread(); const n = bodies.length; const from = await turn(t, "执行")
    const done = await waitFor((e) => e.type === "turn.completed", from)
    expect(done.status).toBe("completed"); expect(countLines(f)).toBe(1)
    expect(bodies.length - n).toBe(3)
  }, 90000)
  test("持续 401：回合以失败结束并带可读错误，不无限重试", async () => {
    script = Array.from({ length: 12 }, () => new Response("bad key", { status: 401 }))
    const t = await startThread(); const from = await turn(t, "x")
    const done = await waitFor((e) => e.type === "turn.completed", from, 60000)
    expect(done.status).toBe("failed"); expect(String(done.error)).toMatch(/401|模型服务|unauthor/i)
  }, 90000)
})

const SECTIONS = ["## 1. 研究问题", "## 2. 数据", "## 3. 样本定义与筛选条件", "## 4. 变量", "## 5. 估计设定", "## 6. 用户的选择（原文）", "## 7. 用户明确给出的口径要求（原文）", "## 8. 试过并放弃的设定", "## 9. 已交付内容", "## 10. 已生成的文件", "## 11. 尚未完成的步骤"]
const compactionRequests = () => bodies.filter((b) => JSON.stringify(b.messages.at(-1)).includes("CONTEXT CHECKPOINT COMPACTION"))
describe("H1 研究专用压缩模板", () => {
  test("手动与自动压缩发给上游的都是研究模板（含全部小节与“未确定”规则），而不是默认的编程交接模板", async () => {
    const before = compactionRequests().length
    script = [say("第一轮完成", 30)]
    const t = await startThread(); let from = await turn(t, "第一轮")
    await waitFor((e) => e.type === "turn.completed", from)
    from = events.length; await post(`/api/workspaces/${ws}/threads/${t}/compact`)
    await waitFor((e) => e.type === "item.completed" && e.item.type === "contextCompaction", from)
    await waitFor((e) => e.type === "turn.completed" && e.threadId === t, from)
    script = [say("很长的一轮", 9000)]; from = await turn(t, "第二轮"); await waitFor((e) => e.type === "turn.completed", from)
    script = [say("第三轮完成", 9000)]; from = await turn(t, "第三轮"); await waitFor((e) => e.type === "turn.completed", from)
    const reqs = compactionRequests().slice(before)
    expect(reqs.length).toBeGreaterThanOrEqual(2) // 一次手动 + 至少一次自动
    for (const r of reqs) {
      const prompt = String(JSON.stringify(r.messages.at(-1)))
      expect(prompt).toContain("KILLSTATA-RESEARCH-COMPACTION")
      for (const sec of SECTIONS) expect(prompt).toContain(sec)
      expect(prompt).toContain("未确定"); expect(prompt).toContain("逐字照录")
      expect(prompt).not.toContain("Be concise, structured, and focused on helping the next LLM")
    }
  }, 120000)
  test("压缩后的下一次请求带着摘要的各小节，并且还能继续调用工具", async () => {
    const SUMMARY = SECTIONS.map((s) => `${s}\n内容-${s.slice(3, 5)}`).join("\n")
    const f = path.join(outputs(), "h1-after.log")
    script = [say("第一轮完成", 30)]
    const t = await startThread(); let from = await turn(t, "第一轮")
    await waitFor((e) => e.type === "turn.completed", from)
    summaryText = SUMMARY
    from = events.length; await post(`/api/workspaces/${ws}/threads/${t}/compact`)
    await waitFor((e) => e.type === "item.completed" && e.item.type === "contextCompaction", from)
    await waitFor((e) => e.type === "turn.completed" && e.threadId === t, from)
    summaryText = "SUMMARY-OF-WORK：已完成前序步骤。"
    script = [call(`echo run >> ${f}`, 30), say("压缩后完成", 30)]
    const n = bodies.length; from = await turn(t, "继续")
    expect((await waitFor((e) => e.type === "turn.completed", from)).status).toBe("completed")
    expect(countLines(f)).toBe(1)
    const next = JSON.stringify(bodies[n].messages)
    for (const sec of SECTIONS) expect(next).toContain(sec.slice(3))
  }, 120000)
})

describe("上下文压缩", () => {
  test("手动压缩：摘要经适配器生成，压缩后仍能继续并调用工具", async () => {
    const f = path.join(outputs(), "after-compact.log")
    script = [say("第一轮完成", 30)]
    const t = await startThread(); let from = await turn(t, "第一轮")
    await waitFor((e) => e.type === "turn.completed", from)
    from = events.length
    expect((await post(`/api/workspaces/${ws}/threads/${t}/compact`)).status).toBe(202)
    await waitFor((e) => e.type === "item.completed" && e.item.type === "contextCompaction", from)
    await waitFor((e) => e.type === "turn.completed" && e.threadId === t, from)
    script = [call(`echo run >> ${f}`, 30), say("压缩后完成", 30)]
    const n = bodies.length; from = await turn(t, "继续")
    expect((await waitFor((e) => e.type === "turn.completed", from)).status).toBe("completed")
    expect(countLines(f)).toBe(1)
    expect(JSON.stringify(bodies.slice(n).map((b) => b.messages))).toContain("SUMMARY-OF-WORK")
  }, 90000)
  test("自动压缩：用量超过阈值后自动压缩，且对话继续", async () => {
    script = [say("很长的一轮", 9000)]
    const t = await startThread(); let from = await turn(t, "第一轮")
    await waitFor((e) => e.type === "turn.completed", from)
    script = [say("第二轮完成", 9000)]
    const n = bodies.length; from = await turn(t, "第二轮")
    expect((await waitFor((e) => e.type === "turn.completed", from)).status).toBe("completed")
    expect(events.slice(from).some((e) => e.type === "item.completed" && e.item.type === "contextCompaction")).toBe(true)
    expect(JSON.stringify(bodies.slice(n).map((b) => b.messages))).toContain("SUMMARY-OF-WORK")
  }, 90000)
})
