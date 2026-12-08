// H4：工具输出限长、同一线程连续请求的前缀稳定、缓存用量一路透传（真实 Codex + 真实 Gateway + 可控假模型）。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, readFileSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const envNames = ["KILLSTATA_DATA_DIR", "DEEPSEEK_API_KEY", "UPSTREAM_BASE_URL", "KILLSTATA_MODEL", "KILLSTATA_AUTO_COMPACT_TOKENS"]
const savedEnv = Object.fromEntries(envNames.map(k => [k, process.env[k]]))
const data = mkdtempSync(path.join(realpathSync(tmpdir()), "ks-h4-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake"; delete process.env.KILLSTATA_MODEL; delete process.env.KILLSTATA_AUTO_COMPACT_TOKENS
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const usage = (n: number, hit: number) => ({ choices: [], usage: { prompt_tokens: n, completion_tokens: 5, total_tokens: n + 5, prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: n - hit } })
const say = (t: string, n = 100, hit = 0) => sse(d({ content: t }), d({}, "stop"), usage(n, hit), "[DONE]")
const call = (cmd: string, n = 100, hit = 0) => sse(d({ tool_calls: [{ index: 0, id: "c" + Math.random().toString(36).slice(2, 8), type: "function", function: { name: "exec_command", arguments: JSON.stringify({ cmd, yield_time_ms: 20000 }) } }] }), d({}, "tool_calls"), usage(n, hit), "[DONE]")

let script: string[] = []; const bodies: any[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const body = await req.json(); bodies.push(body)
  return new Response(script.shift() ?? say("默认回复"), { headers: { "content-type": "text/event-stream" } })
} })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: "POST", headers, body: JSON.stringify(body) })
let ws: string; const events: any[] = []; const ctrl = new AbortController()
const waitFor = async (pred: (e: any) => boolean, from = 0, ms = 60000) => { const t = Date.now(); for (;;) { const e = events.slice(from).find(pred); if (e) return e; if (Date.now() - t > ms) throw new Error("超时：" + JSON.stringify(events.slice(from).map((x) => x.type))); await Bun.sleep(50) } }
const startThread = async () => (await (await post(`/api/workspaces/${ws}/threads`)).json()).id as string
const turn = async (thread: string, text: string) => { const from = events.length; await post(`/api/workspaces/${ws}/threads/${thread}/turns`, { text }); return from }
const outputs = () => path.join(data, "workspaces", ws, "outputs")
const toolMsgs = (b: any) => b.messages.filter((m: any) => m.role === "tool").map((m: any) => String(m.content))

beforeAll(async () => {
  ws = (await (await post("/api/workspaces", { name: "h4" })).json()).id
  const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
  ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data: ")); if (l) events.push(JSON.parse(l.slice(6))) } } } catch {} })()
  await waitFor((e) => e.type === "worker.status" && e.status === "ready")
})
afterAll(() => {
  ctrl.abort(); g.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true })
  for (const k of envNames) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k] }
})

describe("H4 工具输出限长", () => {
  test("配置里写入了 tool_output_token_limit", async () => {
    await startThread()
    const cfg = readFileSync(path.join(data, "workspaces", ws, "codex-home/config.toml"), "utf8")
    expect(cfg).toMatch(/^tool_output_token_limit = 4000$/m)
  })
  test("命令输出 20 万行：上游 tool 消息有体积上限并带截断提示，头尾保留；完整输出可经文件按行范围读取", async () => {
    const f = path.join(outputs(), "big.txt")
    script = [call(`seq 1 200000 > ${f} && cat ${f}`), call(`sed -n '150000,150002p' ${f}`), say("完成")]
    const t = await startThread(); const n = bodies.length; const from = await turn(t, "输出很多行")
    expect((await waitFor((e) => e.type === "turn.completed", from)).status).toBe("completed")
    const full = readFileSync(f, "utf8"); expect(full.split("\n").length).toBeGreaterThan(200000) // 完整输出确实在文件里
    const first = toolMsgs(bodies[n + 1])[0]!
    expect(first.length).toBeLessThan(36_000) // 8000 token ≈ 32KB + 头；默认的 10000 token（≈40KB）会超出，所以能区分；原始输出约 1.3MB
    expect(first).toMatch(/truncated output/i)
    expect(first).toContain("\n1\n"); expect(first).toContain("200000") // 头和尾都保留
    expect(toolMsgs(bodies[n + 2]).at(-1)).toContain("150000\n150001\n150002") // 按范围读取拿到原文
  }, 120000)
})

describe("H4 同一线程连续请求的前缀与缓存用量", () => {
  test("Codex→适配器翻译出的连续 Chat 请求：model/tools 不变，旧 messages 是新 messages 的逐字节前缀", async () => {
    script = [call("echo a", 100, 0), call("echo b", 200, 150), say("完成", 300, 250)]
    const t = await startThread(); const n = bodies.length; const from = await turn(t, "三步")
    await waitFor((e) => e.type === "turn.completed", from)
    const reqs = bodies.slice(n); expect(reqs.length).toBe(3)
    for (let i = 1; i < reqs.length; i++) {
      const a = reqs[i - 1], b = reqs[i]
      expect(JSON.stringify(b.tools)).toBe(JSON.stringify(a.tools)); expect(b.model).toBe(a.model)
      expect(JSON.stringify(b.messages).startsWith(JSON.stringify(a.messages).slice(0, -1))).toBe(true)
    }
  }, 120000)
  test("上游的缓存命中数一路透传到 Gateway 的用量事件", async () => {
    const ev = events.filter((e) => e.type === "thread.usage").at(-1)
    expect(ev).toBeDefined()
    expect(JSON.stringify(ev.usage)).toMatch(/"cached[A-Za-z]*":\s*(1[0-9]{2}|2[0-9]{2})/i)
  })
})
