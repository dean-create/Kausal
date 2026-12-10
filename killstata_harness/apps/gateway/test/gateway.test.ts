// 集成测试：真实 Codex + 真实 Gateway + 假模型。只验证链路，不涉及研究业务。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const envNames = ["KILLSTATA_DATA_DIR", "DEEPSEEK_API_KEY", "UPSTREAM_BASE_URL", "KILLSTATA_MODEL", "KILLSTATA_AUTO_COMPACT_TOKENS"] as const
const savedEnv = Object.fromEntries(envNames.map((k) => [k, process.env[k]]))
const data = mkdtempSync(path.join(tmpdir(), "ks-gateway-"))
process.env.KILLSTATA_DATA_DIR = data
process.env.DEEPSEEK_API_KEY = "fake-key"
delete process.env.KILLSTATA_MODEL
delete process.env.KILLSTATA_AUTO_COMPACT_TOKENS
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const call = (name: string, args: object, id = "c" + Math.random().toString(36).slice(2, 8)) =>
  sse(d({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }), d({}, "tool_calls"), "[DONE]")
const say = (t: string) => sse(d({ content: t }), d({}, "stop"), "[DONE]")

// 假模型按脚本逐次回复；bodies 记录上游收到的请求。
let script: string[] = []; const bodies: any[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  bodies.push(await req.json()); return new Response(script.shift() ?? say("完成"), { headers: { "content-type": "text/event-stream" } })
} })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const api = (p: string, init: any = {}) => fetch(base + p, { ...init, headers: { ...headers, ...init.headers } })
const post = (p: string, body: unknown) => api(p, { method: "POST", body: JSON.stringify(body) })

let ws: string; const events: any[] = []; const ctrl = new AbortController()
const waitFor = async (pred: (e: any) => boolean, ms = 30000) => { const t = Date.now(); for (;;) { const e = events.find(pred); if (e) return e; if (Date.now() - t > ms) throw new Error("超时：" + JSON.stringify(events.map((x) => x.type))); await Bun.sleep(50) } }
const turn = async (text: string) => { const n = events.length; const t = (await (await post(`/api/workspaces/${ws}/threads`, {})).json()).id; const r = await (await post(`/api/workspaces/${ws}/threads/${t}/turns`, { text })).json(); return { thread: t, turn: r.turnId, from: n } }

beforeAll(async () => {
  ws = (await (await post("/api/workspaces", { name: "测试" })).json()).id
  const res = await api(`/api/workspaces/${ws}/events`, { signal: ctrl.signal })
  ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data: ")); if (l) events.push(JSON.parse(l.slice(6))) } } } catch {} })()
  await waitFor((e) => e.type === "worker.status" && e.status === "ready")
})
afterAll(() => {
  ctrl.abort(); g.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true })
  for (const k of envNames) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k] }
})

describe("认证与边界", () => {
  test("无会话 401；错误 Host/Origin 403；错误启动令牌 401；正确令牌发 HttpOnly cookie", async () => {
    expect((await fetch(base + "/api/health")).status).toBe(401)
    expect((await fetch(base + "/api/workspaces", { method: "POST", headers: { cookie: headers.cookie, origin: "http://evil.test" }, body: "{}" })).status).toBe(403)
    expect((await fetch(base + "/api/workspaces", { method: "POST", headers: { cookie: headers.cookie }, body: "{}" })).status).toBe(403)
    expect((await fetch(base + "/?token=bad", { redirect: "manual" })).status).toBe(401)
    const ok = await fetch(g.launchUrl, { redirect: "manual" })
    expect(ok.status).toBe(302); expect(ok.headers.get("set-cookie")).toContain("HttpOnly")
  })
  test("健康信息不含密钥；非法工作区 404", async () => {
    const t = await (await api("/api/health")).text(); expect(t).not.toContain("fake-key"); expect(JSON.parse(t).modelConfigured).toBe(true)
    expect((await api("/api/workspaces/not-a-workspace")).status).toBe(404)
  })
})

describe("文件", () => {
  test("上传只进输入目录、只读、不可覆盖；路径穿越文件名被清洗", async () => {
    const up = (n: string) => api(`/api/workspaces/${ws}/files/inputs?name=${encodeURIComponent(n)}`, { method: "POST", body: "a\n1\n" })
    expect((await up("data.csv")).status).toBe(201); expect((await up("data.csv")).status).toBe(409)
    expect((await up("../../evil.csv")).status).toBe(201)
    const f = await (await api(`/api/workspaces/${ws}/files`)).json()
    expect(f.inputs.map((x: any) => x.path).sort()).toEqual(["data.csv", "evil.csv"])
    expect((await up(".hidden")).status).toBe(400)
  })
  test("下载不能越出输出目录", async () => {
    expect((await api(`/api/workspaces/${ws}/files/outputs/..%2Fworkspace.json`)).status).toBe(404)
  })
})

describe("回合与交互", () => {
  test("工作区配置：Skills 注入、research_deliver 可见、无 AGENTS 与内置技能，密钥不外泄给 Codex 配置", async () => {
    script = [say("你好")]
    const { from } = await turn("打个招呼")
    await waitFor((e) => e.type === "turn.completed" && events.indexOf(e) >= from)
    const b = bodies.at(-1); const all = JSON.stringify(b.messages)
    expect(b.model).toBe("deepseek-flash")
    expect(b.tools.map((t: any) => t.function.name)).toContain("research_deliver")
    expect(all).toContain("panel-fe"); expect(all).toContain("你是 Kausal"); expect(all).not.toContain("imagegen"); expect(all).not.toContain("AGENTS.md instructions")
    const cfg = readFileSync(path.join(data, "workspaces", ws, "codex-home/config.toml"), "utf8")
    expect(cfg).not.toContain("fake-key")
  }, 60000)

  test("流式文本经 SSE 到达，turn.completed 带状态", async () => {
    script = [sse(d({ content: "第一段" }), d({ content: "第二段" }), d({}, "stop"), "[DONE]")]
    const { from } = await turn("流式")
    const done = await waitFor((e) => e.type === "turn.completed" && events.indexOf(e) >= from)
    expect(done.status).toBe("completed")
    expect(events.slice(from).filter((e) => e.type === "item.delta" && e.kind === "text").map((e) => e.delta).join("")).toBe("第一段第二段")
  }, 60000)

  test("提问转到 Web，回答回到模型；重复回答被拒绝", async () => {
    script = [call("request_user_input", { questions: [{ id: "q1", header: "聚类", question: "按什么聚类？", options: [{ label: "地区", description: "地区层" }, { label: "省份", description: "省份层" }] }] }), say("收到")]
    const { from } = await turn("需要问我")
    const req = await waitFor((e) => e.type === "interaction.requested" && events.indexOf(e) >= from)
    expect(req.interaction.kind).toBe("question")
    expect((await api(`/api/workspaces/${ws}/state`).then((r) => r.json())).pending).toHaveLength(1)
    const url = `/api/workspaces/${ws}/interactions/${req.interaction.id}`
    expect((await post(url, { kind: "decision", approve: true })).status).toBe(400) // 错误类型（answer_invalid）
    expect((await post(url, { kind: "answers", answers: { q1: ["地区"] } })).status).toBe(200)
    expect((await post(url, { kind: "answers", answers: { q1: ["省份"] } })).status).toBe(409)
    await waitFor((e) => e.type === "turn.completed" && events.indexOf(e) >= from)
    expect(JSON.stringify(bodies.at(-1).messages.filter((m: any) => m.role === "tool"))).toContain("地区")
  }, 60000)

  test("交付：真实文件被记录哈希；越界路径与不存在文件被拒绝", async () => {
    const outputs = path.join(data, "workspaces", ws, "outputs")
    writeFileSync(path.join(outputs, "report.md"), "报告")
    script = [call("research_deliver", { title: "t", summary: "s", files: ["../workspace.json"] }), call("research_deliver", { title: "t", summary: "s", files: ["nope.md"] }), call("research_deliver", { title: "t", summary: "s", files: ["report.md"] }), say("已交付")]
    const { from } = await turn("交付")
    await waitFor((e) => e.type === "delivery.created" && events.indexOf(e) >= from)
    await waitFor((e) => e.type === "turn.completed" && events.indexOf(e) >= from)
    const tools = bodies.slice(-3).map((b) => b.messages.filter((m: any) => m.role === "tool").at(-1)?.content)
    expect(tools[0]).toContain("交付被拒绝"); expect(tools[1]).toContain("交付被拒绝")
    const st = await api(`/api/workspaces/${ws}/state`).then((r) => r.json())
    expect(st.deliveries).toHaveLength(1); expect(st.deliveries[0].verification).toBe("unverified"); expect(st.deliveries[0].files[0].path).toBe("report.md")
    expect(existsSync(path.join(data, "workspaces", ws, "deliveries"))).toBe(true)
  }, 60000)

  test("执行审批：拒绝后命令不执行，回答发回原请求", async () => {
    const { readDefaultApprovalPolicy } = await import("../src/approval-policy")
    expect(readDefaultApprovalPolicy()).toBe("auto")
    const marker = path.join(data, "workspaces", ws, "outputs", "approved.txt")
    script = [call("exec_command", { cmd: `touch ${marker}`, sandbox_permissions: "require_escalated", justification: "需要提权", yield_time_ms: 1000 }), say("已停止")]
    const { from } = await turn("提权")
    const req = await waitFor((e) => e.type === "interaction.requested" && events.indexOf(e) >= from)
    expect(req.interaction.kind).toBe("command"); expect(req.interaction.command).toContain("touch")
    expect((await post(`/api/workspaces/${ws}/interactions/${req.interaction.id}`, { kind: "decision", approve: false })).status).toBe(200)
    await waitFor((e) => e.type === "turn.completed" && events.indexOf(e) >= from)
    expect(existsSync(marker)).toBe(false)
  }, 60000)

  test("中断：待答回合可中断，状态如实为 interrupted", async () => {
    script = [call("request_user_input", { questions: [{ id: "q", header: "h", question: "q?", options: [{ label: "a", description: "a" }, { label: "b", description: "b" }] }] })]
    const { from, thread, turn: tid } = await turn("等待")
    await waitFor((e) => e.type === "interaction.requested" && events.indexOf(e) >= from)
    expect((await post(`/api/workspaces/${ws}/threads/${thread}/interrupt`, { turnId: tid })).status).toBe(200)
    const done = await waitFor((e) => e.type === "turn.completed" && events.indexOf(e) >= from)
    expect(done.status).toBe("interrupted")
  }, 60000)

  test("进程退出：待答请求作废；重启后线程可恢复并继续", async () => {
    script = [say("第一轮")]
    const { from, thread } = await turn("记住")
    await waitFor((e) => e.type === "turn.completed" && events.indexOf(e) >= from)
    const w = g.workers.get(ws)!; w.stop()
    await Bun.sleep(300)
    script = [say("第二轮")]
    const n = events.length
    const r = await post(`/api/workspaces/${ws}/threads/${thread}/turns`, { text: "继续" })
    expect(r.status).toBe(202)
    await waitFor((e) => e.type === "turn.completed" && events.indexOf(e) >= n)
    const roles = JSON.stringify(bodies.at(-1).messages)
    expect(roles).toContain("记住"); expect(roles).toContain("第一轮")
    const hist = await (await api(`/api/workspaces/${ws}/threads/${thread}`)).json()
    expect(hist.turns).toHaveLength(2)
  }, 60000)

  test("耦合：工作区沙箱内 python、引擎与 Skills 文件可用，输入只读", async () => {
    const skill = path.join(data, "workspaces", ws, "codex-home/skills/panel-fe/SKILL.md")
    const inputs = path.join(data, "workspaces", ws, "inputs")
    const cmd = `python -c "import killstata_econometrics_engine as k, pyfixest; print('engine-ok', k.__name__)" && test -r ${skill} && echo skill-ok; echo x >> ${inputs}/data.csv || echo write-denied`
    script = [call("exec_command", { cmd, yield_time_ms: 15000 }), say("完成")]
    const { from } = await turn("检查环境")
    await waitFor((e) => e.type === "turn.completed" && events.indexOf(e) >= from)
    const out = bodies.at(-1).messages.filter((m: any) => m.role === "tool").at(-1).content
    expect(out).toContain("engine-ok"); expect(out).toContain("skill-ok"); expect(out).toContain("write-denied")
  }, 60000)

  test("中断待答后进程退出：残留请求被作废", async () => {
    script = [call("request_user_input", { questions: [{ id: "q", header: "h", question: "q?", options: [{ label: "a", description: "a" }, { label: "b", description: "b" }] }] })]
    const { from } = await turn("等待2")
    const req = await waitFor((e) => e.type === "interaction.requested" && events.indexOf(e) >= from)
    g.workers.get(ws)!.stop()
    await waitFor((e) => e.type === "interaction.resolved" && e.interactionId === req.interaction.id)
    expect((await post(`/api/workspaces/${ws}/interactions/${req.interaction.id}`, { kind: "answers", answers: { q: ["a"] } })).status).toBe(409)
    expect((await api(`/api/workspaces/${ws}/state`).then((r) => r.json())).pending).toHaveLength(0)
  }, 60000)

  test("模型目录：无回退元数据警告，apply_patch 可见并能经适配层执行", async () => {
    const outputs = path.join(data, "workspaces", ws, "outputs")
    const patch = "*** Begin Patch\n*** Add File: patched.txt\n+hello\n*** End Patch"
    script = [sse(d({ tool_calls: [{ index: 0, id: "pp", type: "function", function: { name: "apply_patch", arguments: JSON.stringify({ input: patch }) } }] }), d({}, "tool_calls"), "[DONE]"), say("已打补丁")]
    const { from } = await turn("打补丁")
    await waitFor((e) => e.type === "turn.completed" && events.indexOf(e) >= from)
    expect(bodies.at(-2).tools.map((t: any) => t.function.name)).toContain("apply_patch")
    expect(events.slice(from).some((e) => e.type === "notice" && /metadata/i.test(e.message))).toBe(false)
    expect(readFileSync(path.join(outputs, "patched.txt"), "utf8")).toBe("hello\n")
  }, 60000)

  test("SSE 重连：旧 boot 的 Last-Event-ID 收到 resync", async () => {
    const c = new AbortController()
    const r = await api(`/api/workspaces/${ws}/events?last=oldboot:5`, { signal: c.signal })
    const { value } = await r.body!.getReader().read(); c.abort()
    expect(new TextDecoder().decode(value)).toContain("resync")
  })
})
