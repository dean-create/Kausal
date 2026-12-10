// W5–W7：方案模式（collaborationMode plan）、实时模型结果（save_result → result.saved）、分叉（thread/fork）。
// 真实 Codex + 真实 Gateway + 可控假模型。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { summarize } from "../src/results"
import { classifyNotice, humanizeNotice, PLAN_MODE_INSTRUCTIONS, stripInternalAdapterNoise } from "../src/worker"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const data = mkdtempSync(path.join(tmpdir(), "ks-agent-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake"
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const say = (t: string) => sse(d({ content: t }), d({}, "stop"), "[DONE]")
const callTool = (name: string, args: object) => sse(d({ tool_calls: [{ index: 0, id: "c" + Math.random().toString(36).slice(2, 8), type: "function", function: { name, arguments: JSON.stringify(args) } }] }), d({}, "tool_calls"), "[DONE]")
const exec = (cmd: string) => callTool("exec_command", { cmd, yield_time_ms: 20000 })

let script: string[] = []; const bodies: any[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  bodies.push(await req.json()); const next = script.shift()
  if (next === "__500__") return new Response(JSON.stringify({ error: { message: "Internal error" } }), { status: 500 })
  return new Response(next ?? say("默认回复"), { headers: { "content-type": "text/event-stream" } })
} })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: "POST", headers, body: JSON.stringify(body) })
const get = async (p: string) => (await fetch(base + p, { headers })).json() as Promise<any>
let ws: string; let outputs: string; const events: any[] = []; const ctrl = new AbortController()
const waitFor = async (pred: (e: any) => boolean, from = 0, ms = 60000) => {
  const t = Date.now()
  for (;;) { const e = events.slice(from).find(pred); if (e) return e; if (Date.now() - t > ms) throw new Error("超时：" + JSON.stringify(events.slice(from).map((x) => x.type))); await Bun.sleep(50) }
}
const startThread = async () => (await (await post(`/api/workspaces/${ws}/threads`)).json()).id as string
const turn = async (t: string, body: object) => {
  const from = events.length; const r = await post(`/api/workspaces/${ws}/threads/${t}/turns`, body); expect(r.status).toBe(202)
  const { turnId } = await r.json(); const done = await waitFor((e) => e.type === "turn.completed" && e.turnId === turnId, from)
  await Bun.sleep(100)
  return { from, turnId, done }
}
const text = (b: any) => JSON.stringify(b.messages)

beforeAll(async () => {
  ws = (await (await post("/api/workspaces", { name: "agent" })).json()).id
  outputs = path.join(data, "workspaces", ws, "outputs")
  const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
  ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data: ")); if (l) events.push(JSON.parse(l.slice(6))) } } } catch {} })()
  await waitFor((e) => e.type === "worker.status" && e.status === "ready")
}, 60000)
afterAll(() => { ctrl.abort(); g.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true }) })

describe("W5 方案模式", () => {
  test("mode=plan：上游收到方案模式说明；<proposed_plan> 变成 plan 条目并有 plan 增量；回到默认模式时说明切回执行", async () => {
    const t = await startThread()
    script = [say("先看了数据。\n<proposed_plan>\n## 研究问题\nPLAN-BODY-MARK\n</proposed_plan>\n")]
    const n = bodies.length; const { from } = await turn(t, { text: "先给方案", mode: "plan" })
    expect(text(bodies[n])).toContain("先出方案")
    const planItem = events.slice(from).find((e) => e.type === "item.completed" && e.item.type === "plan")
    expect(planItem?.item.text).toContain("PLAN-BODY-MARK")
    expect(events.slice(from).some((e) => e.type === "item.delta" && e.kind === "plan")).toBe(true)
    const msg = events.slice(from).find((e) => e.type === "item.completed" && e.item.type === "agentMessage")
    expect(msg?.item.text ?? "").not.toContain("PLAN-BODY-MARK")
    script = [say("执行中")]
    const m = bodies.length; await turn(t, { text: "按此执行" })
    expect(text(bodies[m])).toContain("当前是执行模式")
  }, 120000)

  test("默认模式线程的请求带执行模式说明、不带方案模式说明", async () => {
    const t = await startThread(); script = [say("好")]
    const n = bodies.length; await turn(t, { text: "普通问题" })
    expect(text(bodies[n])).not.toContain(PLAN_MODE_INSTRUCTIONS.slice(0, 12)); expect(text(bodies[n])).toContain("当前是执行模式")
  }, 60000)

  test("非法 mode 被拒绝", async () => {
    const t = await startThread()
    const r = await post(`/api/workspaces/${ws}/threads/${t}/turns`, { text: "x", mode: "yolo" }); expect(r.status).toBe(400)
  })
})

const RESULT = (label: string) => JSON.stringify({ schema_version: 1, label, library: "pyfixest", model_class: "Feols", spec: "y ~ x | id", dependent: "y",
  coefficients: { names: ["x", "z"], estimate: [0.5, -1.25], std_error: [0.1, 0.4], p: [0.001, 0.2] }, vcov: { type: "CRV1" }, nobs: 120,
  clusters: { variables: ["id"], counts: { id: 30 } }, fixed_effects: ["id"] })

describe("W6 实时模型结果", () => {
  test("结果归属：result.saved 带上写出它的命令条目 ID；两条命令各写一个文件，各归各的", async () => {
    const t = await startThread()
    script = [exec(`mkdir -p prov && printf '%s' '${RESULT("甲")}' > prov/a.json && echo a`), exec(`printf '%s' '${RESULT("乙")}' > prov/b.json && echo b`), say("完成")]
    const { from } = await turn(t, { text: "分两步各写一个结果" })
    const done = events.slice(from).filter((x) => x.type === "item.completed" && x.item.type === "commandExecution").map((x) => x.item)
    expect(done.length).toBe(2)
    const byPath = Object.fromEntries(events.slice(from).filter((x) => x.type === "result.saved").map((x) => [x.result.path, x.result]))
    expect(byPath["prov/a.json"].itemId).toBe(done.find((d) => String(d.command).includes("a.json"))!.id)
    expect(byPath["prov/b.json"].itemId).toBe(done.find((d) => String(d.command).includes("b.json"))!.id)
    const st = await get(`/api/workspaces/${ws}/state`)
    expect(st.results.find((r: any) => r.path === "prov/a.json").itemId).toBe(byPath["prov/a.json"].itemId) // 刷新后仍在
  }, 120000)

  test("命令写出 save_result 结果文件后推送 result.saved，摘要字段完整；/state 可恢复；同一内容不重复推送", async () => {
    const t = await startThread()
    script = [exec(`mkdir -p res && printf '%s' '${RESULT("基准")}' > res/m1.json && echo ok`), say("完成")]
    const { from } = await turn(t, { text: "跑模型" })
    const e = events.slice(from).find((x) => x.type === "result.saved")
    expect(e).toBeDefined(); expect(e.result.threadId).toBe(t); expect(e.result.path).toBe("res/m1.json")
    const s = e.result.summary
    expect(s).toMatchObject({ label: "基准", dependent: "y", vcovType: "CRV1", nobs: 120, fixedEffects: ["id"], termCount: 2 })
    expect(s.clusters.counts.id).toBe(30); expect(s.terms[1]).toEqual({ name: "z", estimate: -1.25, stdError: 0.4, p: 0.2 })
    expect(events.slice(from).filter((x) => x.type === "result.saved").length).toBe(1) // 命令完成与回合结束各扫一次，只推一次
    const st = await get(`/api/workspaces/${ws}/state`)
    expect(st.results.some((r: any) => r.threadId === t && r.path === "res/m1.json")).toBe(true)
  }, 120000)

  test("真实引擎 save_result（pyfixest，合成数据）写出的文件能被识别", async () => {
    const t = await startThread()
    const py = "import numpy as np, pandas as pd, pyfixest as pf; from killstata_econometrics_engine.save_result import save_result; rng=np.random.default_rng(0); df=pd.DataFrame({'id':np.repeat(range(10),5),'x':rng.normal(size=50)}); df['y']=df.x+rng.normal(size=50); m=pf.feols('y ~ x | id', data=df, vcov={'CRV1':'id'}); save_result(m,'real.json',data=df,cluster='id',label='合成')"
    script = [exec(`python -c "${py}" && echo ok`), say("完成")]
    const { from } = await turn(t, { text: "真实引擎" })
    const e = events.slice(from).find((x) => x.type === "result.saved")
    expect(e?.result.summary.label).toBe("合成"); expect(e?.result.summary.library).toBe("pyfixest"); expect(e?.result.summary.nobs).toBe(50)
    expect(e?.result.summary.terms[0].name).toBe("x")
  }, 180000)

  test("反例：普通 JSON、超大文件、符号链接（文件与目录）都不产生结果事件", async () => {
    const outside = mkdtempSync(path.join(tmpdir(), "ks-outside-")); writeFileSync(path.join(outside, "r.json"), RESULT("外部"))
    mkdirSync(path.join(outside, "d"), { recursive: true }); writeFileSync(path.join(outside, "d", "r2.json"), RESULT("外部目录"))
    const t = await startThread()
    mkdirSync(path.join(outputs, "neg"), { recursive: true })
    symlinkSync(path.join(outside, "r.json"), path.join(outputs, "neg", "link.json"))
    symlinkSync(path.join(outside, "d"), path.join(outputs, "neg", "dirlink"))
    script = [exec(`cd neg && printf '{"a":1}' > plain.json && python -c "open('big.json','w').write('{\\"schema_version\\":1,\\"coefficients\\":{\\"names\\":[\\"a\\"],\\"estimate\\":[1]},\\"pad\\":\\"' + 'x'*2200000 + '\\"}')" && touch link.json dirlink/r2.json 2>/dev/null; echo ok`), say("完成")]
    const from = events.length
    await turn(t, { text: "写些别的文件" })
    expect(events.slice(from).filter((x) => x.type === "result.saved")).toEqual([])
    rmSync(outside, { recursive: true, force: true })
  }, 120000)

  test("summarize：不是 save_result 的结构返回 null，只取前 12 个系数，非有限数记为 null", () => {
    expect(summarize({ coefficients: { names: ["a"], estimate: [1] } })).toBeNull()
    expect(summarize({ schema_version: 1 })).toBeNull()
    const names = Array.from({ length: 20 }, (_, i) => "v" + i)
    const s = summarize({ schema_version: 1, coefficients: { names, estimate: names.map(() => 1), std_error: ["x"], p: [] } })!
    expect(s.terms.length).toBe(12); expect(s.termCount).toBe(20); expect(s.terms[0]!.stdError).toBeNull(); expect(s.vcovType).toBeNull()
  })
})

describe("W7 分叉", () => {
  test("从第一回合分叉：新研究只含第一回合，原研究不变；继承厂商绑定与交付工具；列表标出来源", async () => {
    const t = await startThread()
    script = [say("回答一 FORK-A")]; const a = await turn(t, { text: "第一问 FORK-Q1" })
    script = [say("回答二 FORK-B")]; await turn(t, { text: "第二问 FORK-Q2" })
    const r = await post(`/api/workspaces/${ws}/threads/${t}/fork`, { lastTurnId: a.turnId }); expect(r.status).toBe(201)
    const nid = (await r.json()).id as string; expect(nid).not.toBe(t)
    const listedNow = await get(`/api/workspaces/${ws}/threads`)
    expect(listedNow.find((x: any) => x.id === nid)?.forkedFrom).toBe(t) // 刚分叉、还没跑回合时就能在列表里看到
    expect(listedNow.find((x: any) => x.id === nid)?.title).toMatch(/（分叉）$/)
    const forked = await get(`/api/workspaces/${ws}/threads/${nid}`); const orig = await get(`/api/workspaces/${ws}/threads/${t}`)
    expect(forked.turns.length).toBe(1); expect(JSON.stringify(forked.turns)).toContain("FORK-Q1"); expect(JSON.stringify(forked.turns)).not.toContain("FORK-Q2")
    expect(orig.turns.length).toBe(2)
    const bindings = JSON.parse(await Bun.file(path.join(data, "workspaces", ws, "thread-bindings.json")).text())
    expect(bindings[nid]).toEqual(bindings[t])
    script = [say("分叉后继续")]; const n = bodies.length; await turn(nid, { text: "换个设定 FORK-Q3" })
    const req = bodies[n]
    expect(text(req)).toContain("FORK-Q1"); expect(text(req)).not.toContain("FORK-Q2")
    expect((req.tools ?? []).some((x: any) => (x.function?.name ?? x.name) === "research_deliver")).toBe(true)
    const list = await get(`/api/workspaces/${ws}/threads`)
    expect(list.find((x: any) => x.id === nid)?.forkedFrom).toBe(t)
  }, 180000)

  test("原研究运行中分叉 → 409；回合号不存在 → 409", async () => {
    const t = await startThread()
    script = [exec("sleep 3"), say("完成")]
    const from = events.length; const r0 = await post(`/api/workspaces/${ws}/threads/${t}/turns`, { text: "慢" }); const { turnId } = await r0.json()
    await waitFor((e) => e.type === "item.started" && e.item.type === "commandExecution", from)
    const busy = await post(`/api/workspaces/${ws}/threads/${t}/fork`, {}); expect(busy.status).toBe(409); expect((await busy.json()).code).toBe("turn_in_progress")
    await waitFor((e) => e.type === "turn.completed" && e.turnId === turnId, from)
    const bad = await post(`/api/workspaces/${ws}/threads/${t}/fork`, { lastTurnId: "no-such-turn" }); expect(bad.status).toBe(409); expect((await bad.json()).code).toBe("turn_not_found")
  }, 120000)

  test("Turn-1 分叉（lastTurnId: null / beforeTurnId）创建 0 回合分叉、保附件且不自动启动新回合；非法参数返回 400", async () => {
    const t = await startThread()
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
    script = [say("第一轮原始回答")]
    const a = await turn(t, { text: "第一轮带图提问", images: [png] })
    script = [say("第二轮原始回答")]
    await turn(t, { text: "第二轮提问" })

    expect((await post(`/api/workspaces/${ws}/threads/${t}/fork`, { lastTurnId: 123 })).status).toBe(400)
    expect((await post(`/api/workspaces/${ws}/threads/${t}/fork`, { images: ["data:text/html;base64,AAAA"] })).status).toBe(400)
    expect((await post(`/api/workspaces/${ws}/threads/${t}/fork`, { lastTurnId: a.turnId, beforeTurnId: a.turnId })).status).toBe(400)

    const beforeCount = bodies.length
    const rNull = await post(`/api/workspaces/${ws}/threads/${t}/fork`, { lastTurnId: null, editPrompt: "修改首轮问题" })
    expect(rNull.status).toBe(201)
    const fork1 = await rNull.json()
    expect(fork1.id).not.toBe(t)
    expect(fork1.editPrompt).toBe("修改首轮问题")
    expect(fork1.images).toEqual([png])
    expect(fork1.truncatedBeforeTurn1).toBe(true)
    expect(bodies.length).toBe(beforeCount) // 严禁在 /fork 内自动发起模型请求
    const fork1Hist = await get(`/api/workspaces/${ws}/threads/${fork1.id}`)
    expect(fork1Hist.turns).toEqual([])

    const rBeforeFirst = await post(`/api/workspaces/${ws}/threads/${t}/fork`, { beforeTurnId: a.turnId })
    expect(rBeforeFirst.status).toBe(201)
    const forkBefore = await rBeforeFirst.json()
    expect(forkBefore.truncatedBeforeTurn1).toBe(true)
    expect((await get(`/api/workspaces/${ws}/threads/${forkBefore.id}`)).turns).toEqual([])
  }, 120000)

  test("beforeTurnId / lastTurnId / lastTurnId: null / 显式 images: [] / 空对象 {} 分叉均按预期保留或覆盖附件", async () => {
    const t = await startThread()
    const png1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
    const gif2 = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
    script = [say("首轮回答")]
    const t1 = await turn(t, { text: "首轮附图", images: [png1] })
    script = [say("次轮回答")]
    const t2 = await turn(t, { text: "次轮附图", images: [gif2] })

    // 1. beforeTurnId 指向 Turn 2（未传 images）→ 保留 Turn 2 附件且仅含 Turn 1
    const rBefore2 = await post(`/api/workspaces/${ws}/threads/${t}/fork`, { beforeTurnId: t2.turnId })
    expect(rBefore2.status).toBe(201)
    const fBefore2 = await rBefore2.json()
    expect(fBefore2.images).toEqual([gif2])
    expect((await get(`/api/workspaces/${ws}/threads/${fBefore2.id}`)).turns).toHaveLength(1)

    // 2. lastTurnId 指向 Turn 1（未传 images）→ 保留紧随其后的 Turn 2 附件且仅含 Turn 1
    const rAfter1 = await post(`/api/workspaces/${ws}/threads/${t}/fork`, { lastTurnId: t1.turnId })
    expect(rAfter1.status).toBe(201)
    const fAfter1 = await rAfter1.json()
    expect(fAfter1.images).toEqual([gif2])
    expect((await get(`/api/workspaces/${ws}/threads/${fAfter1.id}`)).turns).toHaveLength(1)

    // 3. lastTurnId: null（未传 images）→ 保留 Turn 1 附件且为 0 回合分叉
    const rNull = await post(`/api/workspaces/${ws}/threads/${t}/fork`, { lastTurnId: null })
    expect(rNull.status).toBe(201)
    const fNull = await rNull.json()
    expect(fNull.images).toEqual([png1])
    expect(fNull.truncatedBeforeTurn1).toBe(true)
    expect((await get(`/api/workspaces/${ws}/threads/${fNull.id}`)).turns).toEqual([])

    // 4. 显式传入 images: [] 覆盖 → 不继承附件且仍截断至 Turn 1
    const rClear = await post(`/api/workspaces/${ws}/threads/${t}/fork`, { lastTurnId: t1.turnId, images: [] })
    expect(rClear.status).toBe(201)
    const fClear = await rClear.json()
    expect(fClear.images).toBeUndefined()
    expect((await get(`/api/workspaces/${ws}/threads/${fClear.id}`)).turns).toHaveLength(1)

    // 5. 空对象 {} 全量分叉 → 不报错、不带 images 字段且保留全部 2 轮
    const rPlain = await post(`/api/workspaces/${ws}/threads/${t}/fork`, {})
    expect(rPlain.status).toBe(201)
    const fPlain = await rPlain.json()
    expect(fPlain.images).toBeUndefined()
    expect((await get(`/api/workspaces/${ws}/threads/${fPlain.id}`)).turns).toHaveLength(2)
  }, 180000)
})

describe("提示文字改写（Codex 英文提示 → 用户可读的中文）", () => {
  test("humanizeNotice：开发期警告不显示；重试与常见错误改写为中文；未知英文保留原文并加前缀", () => {
    expect(humanizeNotice("Under-development features enabled: default_mode_request_user_input. ...", false)).toBeNull()
    expect(humanizeNotice("Reconnecting... 2/5", false)).toBe("模型服务暂时没有响应，正在自动重试（2/5）")
    expect(humanizeNotice("We’re currently experiencing high demand, which may cause temporary errors.", true)).toContain("自动重试后仍然失败")
    expect(humanizeNotice("401 Unauthorized", true)).toContain("密钥")
    expect(humanizeNotice("该研究绑定的厂商与当前设置不同", true)).toBe("该研究绑定的厂商与当前设置不同")
    expect(humanizeNotice("something odd happened", true)).toBe("模型服务报错：something odd happened")
    expect(humanizeNotice("", true)).toBe("运行出错")
    expect(humanizeNotice('模型服务返回 400：{"error":{"message":"unknown variant `image_url`, expected `text`"}}', true)).toContain("当前模型不支持图片理解")
    expect(humanizeNotice("Invalid content type. image_url is only supported by certain models", true)).toContain("当前模型不支持图片理解")
    expect(humanizeNotice('模型服务返回 400：{"error":{"message":"messages.0.content.1: image blocks are not supported"}}', true)).toContain("当前模型不支持图片理解")
    expect(humanizeNotice("Model deepseek-chat does not support vision", true)).toContain("当前模型不支持图片理解")
    expect(humanizeNotice("This model only supports text input", true)).toContain("当前模型不支持图片理解")
    expect(humanizeNotice('unknown variant `image`, expected `text`', true)).toContain("当前模型不支持图片理解")
    expect(humanizeNotice("data did not match any variant of untagged enum ChatCompletionRequestContent", true)).toContain("当前模型不支持图片理解")
    // 非图片能力拒收（401、限流、非图片参数限制、单图超限）不得被误判成非多模态模型
    expect(humanizeNotice("401 Unauthorized for model gpt-4-vision", true)).toContain("密钥")
    expect(humanizeNotice("429 Too Many Requests on vision endpoint", true)).toContain("限流")
    expect(humanizeNotice("reasoning_effort is only supported by certain models", true)).not.toContain("当前模型不支持图片理解")
    expect(humanizeNotice("Invalid image_url: image exceeds 5MB limit", true)).not.toContain("当前模型不支持图片理解")
  })

  test("classifyNotice：精准识别 402 余额不足、404 模型不可用与断网异常，彻底剥离 127.0.0.1 URL 与裸 JSON", async () => {
    const raw402 =
      'unexpected status 402 Payment Required: 模型服务返回 402：{"error":{"message":"Insufficient Balance (request_id: 7778b9b9-216d-4083-9d83-a2e5a147484e)","type":"insufficient_balance_error","param":null,"code":"insufficient_balance_error"}}, url: http://127.0.0.1:64146/v1/responses'
    const c402 = classifyNotice(raw402, true, { provider: "deepseek", model: "deepseek-flash" })
    expect(c402).not.toBeNull()
    expect(c402!.meta.category).toBe("insufficient_balance")
    expect(c402!.meta.retryable).toBe(false)
    expect(c402!.meta.title).toContain("DeepSeek")
    expect(c402!.meta.title).toContain("余额不足")
    expect(c402!.message).not.toContain("127.0.0.1")
    expect(c402!.message).not.toContain("request_id")
    expect(c402!.message).not.toContain("{")

    const c404 = classifyNotice("unexpected status 404 Not Found: model_not_found, url: http://127.0.0.1:51234/v1/responses", true, { provider: "openai", model: "gpt-99" })
    expect(c404!.meta.category).toBe("model_unavailable")
    expect(c404!.meta.retryable).toBe(false)
    expect(c404!.meta.title).toContain("gpt-99")

    const cNet = classifyNotice("unexpected status 502 Bad Gateway: 无法连接模型服务：Unable to connect. ENOTFOUND api.deepseek.com, url: http://127.0.0.1:51234/v1/responses", true, { provider: "deepseek", model: "deepseek-chat" })
    expect(cNet!.meta.category).toBe("network_unreachable")
    expect(cNet!.meta.retryable).toBe(true)
    expect(cNet!.message).not.toContain("127.0.0.1")

    const stripped = stripInternalAdapterNoise('unexpected status 418 I am a teapot: {"error":{"message":"Custom upstream msg (request_id: req-1)"}}, url: http://127.0.0.1:60000/v1/responses')
    expect(stripped).toBe("Custom upstream msg")

    const raw400 =
      '模型服务返回 400：{"error":{"message":"Invalid request parameters. Please check the request parameters.","type":"invalid_request_error","param":null,"code":"10013"},"request_id":"e2d1d55effbd5c60-20261206122846126"}'
    const c400 = classifyNotice(raw400, true, { provider: "scnet", model: "GLM-5.3-Flash" })
    expect(c400).not.toBeNull()
    expect(c400!.meta.category).toBe("invalid_request")
    expect(c400!.meta.retryable).toBe(true)
    expect(c400!.meta.title).toContain("400")
    expect(c400!.message).not.toContain('{"error"')
    expect(c400!.message).not.toContain("request_id")

    const { formatProviderHttpError } = await import("../src/http")
    const scnet431 = '{"error":{"message":"Account Suspension (request_id: ee28445eda6d050a-20261206195217718)","type":"invalid_request_error","param":null,"code":"431"},"request_id":"ee28445eda6d050a-20261206195217718"}'
    const f431 = formatProviderHttpError(431, scnet431, ["sk-secret-1234567890"])
    expect(f431).toContain("账号已暂停或额度不足")
    expect(f431).not.toContain('{"error"')
    expect(f431).not.toContain("request_id")
    expect(formatProviderHttpError(401, '{"error":{"message":"Incorrect API key sk-secret-1234567890"}}', ["sk-secret-1234567890"])).toBe("API 密钥无效或已过期，请检查密钥后重试。")
    expect(formatProviderHttpError(429, '{"error":{"message":"Rate limit reached"}}')).toBe("请求过于频繁，请稍后重试。")
    expect(formatProviderHttpError(502, "<html><body>Bad Gateway</body></html>")).toBe("模型服务暂时不可用（HTTP 502），请稍后重试。")
    const c431 = classifyNotice(`模型服务返回 431：${scnet431}`, true, { provider: "scnet", model: "GLM-5.3-Flash" })
    expect(c431!.meta.category).toBe("insufficient_balance")
    expect(c431!.message).not.toContain('{"error"')

    const { isLightweightChatTurn } = await import("../src/worker")
    const baseInput = {
      text: "你好啊",
      profile: "free" as const,
      mode: "default" as const,
      hasImages: false,
      hasMentions: false,
      hasExplicitSkills: false,
      isGrillMe: false,
      asksQuestionCard: false,
      hasInputFiles: false,
      hasSourceFiles: false,
    }
    expect(isLightweightChatTurn(baseInput)).toBe(true)
    expect(isLightweightChatTurn({ ...baseInput, text: "什么是交错 DID 平行趋势检验？" })).toBe(true)
    expect(isLightweightChatTurn({ ...baseInput, hasInputFiles: true })).toBe(false)
    expect(isLightweightChatTurn({ ...baseInput, hasSourceFiles: true })).toBe(false)
    expect(isLightweightChatTurn({ ...baseInput, hasExistingResearchState: true })).toBe(false)
    expect(isLightweightChatTurn({ ...baseInput, profile: "managed" })).toBe(false)
    expect(isLightweightChatTurn({ ...baseInput, mode: "plan" })).toBe(false)
    expect(isLightweightChatTurn({ ...baseInput, hasImages: true })).toBe(false)
    expect(isLightweightChatTurn({ ...baseInput, hasMentions: true })).toBe(false)
    expect(isLightweightChatTurn({ ...baseInput, hasExplicitSkills: true })).toBe(false)
    expect(isLightweightChatTurn({ ...baseInput, isGrillMe: true })).toBe(false)
    expect(isLightweightChatTurn({ ...baseInput, asksQuestionCard: true })).toBe(false)
    expect(isLightweightChatTurn({ ...baseInput, text: "帮我跑回归分析 did.xlsx" })).toBe(false)
    expect(isLightweightChatTurn({ ...baseInput, text: "请分析一下这份数据并导出三线表" })).toBe(false)
    expect(isLightweightChatTurn({ ...baseInput, text: "a".repeat(121) })).toBe(false)
    expect(isLightweightChatTurn({ ...baseInput, text: "   " })).toBe(false)

    const { normalizeUserInputQuestions } = await import("../src/worker")
    const normalized = normalizeUserInputQuestions([{
      id: "q_energy",
      header: "能耗口径",
      question: "能耗用哪个定义？",
      options: [
        { label: "ln(折算成统一标准煤)（推荐）", description: "总能耗" },
        { label: "ln(能耗强度 E/Y)（推荐）", description: "单位产出能耗" },
        { label: "两者同时入模 (Recommended)", description: "并列" },
      ],
    }])
    expect(normalized[0]!.options.map((o) => o.label)).toEqual([
      "ln(折算成统一标准煤)（推荐）",
      "ln(能耗强度 E/Y)",
      "两者同时入模",
    ])
  })

  test("上游一直返回 500：没有开发期警告、重试提示与最终错误都是中文，回合以 failed 结束", async () => {
    const t = await startThread()
    script = Array.from({ length: 40 }, () => "__500__")
    const from = events.length
    const r = await post(`/api/workspaces/${ws}/threads/${t}/turns`, { text: "出错测试" }); const { turnId } = await r.json()
    const done = await waitFor((e) => e.type === "turn.completed" && e.turnId === turnId, from, 120000)
    script = []
    const notices = events.slice(from).filter((e) => e.type === "notice" && e.threadId === t)
    expect(done.status).toBe("failed"); expect(done.error).toContain("自动重试后仍然失败")
    expect(notices.some((n) => /正在自动重试（1\/\d+）/.test(n.message))).toBe(true)
    expect(notices.every((n) => /[\u4e00-\u9fff]/.test(n.message))).toBe(true)
    expect(notices.some((n) => /Under-development|Reconnecting/.test(n.message))).toBe(false)
  }, 150000)
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
