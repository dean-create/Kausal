// G3：模型设置、凭据、线程绑定、密钥不外泄。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { providers } from "../src/providers"
import { isolateGatewayTestEnv } from "../../../scripts/test-env-isolation"

const envNames = ["KAUSAL_DATA_DIR", "KILLSTATA_DATA_DIR", "UPSTREAM_BASE_URL", "KAUSAL_MODEL", "KILLSTATA_MODEL", ...providers.flatMap(p => p.envKeys)]
const data = mkdtempSync(path.join(realpathSync(tmpdir()), "ks-set-"))
isolateGatewayTestEnv({ KILLSTATA_DATA_DIR: data }, { clearKeys: envNames })
const SECRET_FILE = "sk-FILE-SECRET-1234567890"; const SECRET_ENV = "sk-ENV-SECRET-0987654321"
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })

const seen: { path: string; auth: string | null; body: any }[] = []
let chatResponder: ((entry: { path: string; auth: string | null; body: any }) => Promise<Response> | Response) | undefined
const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const u = new URL(req.url); const auth = req.headers.get("authorization")
  if (u.pathname.endsWith("/models")) {
    if (auth !== `Bearer ${SECRET_FILE}` && auth !== `Bearer ${SECRET_ENV}`) return new Response(`invalid key ${auth}`, { status: 401 })
    return Response.json({ data: [{ id: "m-a", name: "模型A", context_window: 131072, input_modalities: ["text", "image"] }, { id: "m-b", input_modalities: ["text"] }] })
  }
  const body = await req.json()
  const entry = { path: u.pathname, auth, body }
  seen.push(entry)
  if (chatResponder) return await chatResponder(entry)
  return new Response(sse(d({ content: "好" }), d({}, "stop"), "[DONE]"), { headers: { "content-type": "text/event-stream" } })
} })
const fakeBase = `http://127.0.0.1:${fake.port}/v1`

const logs: string[] = []; const origLog = console.log, origErr = console.error
console.log = (...a: any[]) => { logs.push(a.join(" ")); origLog(...a) }; console.error = (...a: any[]) => { logs.push(a.join(" ")); origErr(...a) }
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const bodies: string[] = []
const call = async (method: string, p: string, body?: unknown) => { const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); const t = await r.text(); bodies.push(t); return { status: r.status, json: () => JSON.parse(t), text: t } }
let ws: string; const events: any[] = []; const ctrl = new AbortController()
const waitFor = async (pred: (e: any) => boolean, from: number, ms = 40000) => { const t = Date.now(); for (;;) { const e = events.slice(from).find(pred); if (e) return e; if (Date.now() - t > ms) throw new Error("超时"); await Bun.sleep(50) } }
const turn = async (thread: string, text: string) => { const from = events.length; const r = await call("POST", `/api/workspaces/${ws}/threads/${thread}/turns`, { text }); return { from, status: r.status, r } }

beforeAll(async () => {
  ws = (await call("POST", "/api/workspaces", { name: "设置" })).json().id
  const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
  ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { const chunk = dec.decode(c, { stream: true }); bodies.push(chunk); buf += chunk; let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data: ")); if (l) events.push(JSON.parse(l.slice(6))) } } } catch {} })()
})
afterAll(async () => {
  console.log = origLog; console.error = origErr; ctrl.abort(); await g.stopAndWait(); fake.stop(true); rmSync(data, { recursive: true, force: true })
})

describe("凭据存储", () => {
  test("保存密钥：文件 0600，接口只返回已配置与来源，不回传密钥", async () => {
    const r = await call("PUT", "/api/settings/credentials", { provider: "moonshot", apiKey: SECRET_FILE })
    expect(r.status).toBe(200); expect(r.text).not.toContain(SECRET_FILE)
    const ms = r.json().providers.find((p: any) => p.id === "moonshot"); expect(ms).toMatchObject({ configured: true, source: "file" })
    expect(statSync(path.join(data, "credentials.json")).mode & 0o777).toBe(0o600)
    expect((await call("GET", "/api/settings")).text).not.toContain(SECRET_FILE)
  })
  test("本地凭据文件优先于环境变量；删除本地密钥后回退环境变量", async () => {
    process.env.MOONSHOT_API_KEY = SECRET_ENV
    try {
      const msFile = (await call("GET", "/api/settings")).json().providers.find((p: any) => p.id === "moonshot")
      expect(msFile.source).toBe("file")
      await call("DELETE", "/api/settings/credentials?provider=moonshot")
      const msEnv = (await call("GET", "/api/settings")).json().providers.find((p: any) => p.id === "moonshot")
      expect(msEnv).toMatchObject({ configured: true, source: "env" })
      await call("PUT", "/api/settings/credentials", { provider: "moonshot", apiKey: SECRET_FILE })
    } finally {
      delete process.env.MOONSHOT_API_KEY
    }
  })
  test("格式不合法的密钥被拒绝；删除后变为未配置", async () => {
    expect((await call("PUT", "/api/settings/credentials", { provider: "moonshot", apiKey: "短" })).status).toBe(400)
    expect((await call("PUT", "/api/settings/credentials", { provider: "unknown", apiKey: SECRET_FILE })).status).toBe(400)
    await call("PUT", "/api/settings/credentials", { provider: "kimi-temp-not-real", apiKey: SECRET_FILE })
    const r = await call("DELETE", "/api/settings/credentials?provider=moonshot")
    expect(r.json().providers.find((p: any) => p.id === "moonshot").configured).toBe(false)
    await call("PUT", "/api/settings/credentials", { provider: "moonshot", apiKey: SECRET_FILE })
  })
})

describe("连通测试与模型列表", () => {
  test("读取 /models：返回模型与图片能力；失败信息脱敏；拒绝向未保存域名外发已存密钥", async () => {
    const blocked = await call("POST", "/api/settings/test", { provider: "moonshot", baseURL: "https://evil.example/v1" })
    expect(blocked.status).toBe(400)
    await call("PUT", "/api/settings", { provider: "moonshot", model: "kimi-x", baseURL: fakeBase })
    const ok = await call("POST", "/api/settings/test", { provider: "moonshot", baseURL: fakeBase })
    expect(ok.json()).toMatchObject({ ok: true }); expect(ok.json().models[0]).toMatchObject({ id: "m-a", images: true, contextWindow: 131072 }); expect(ok.text).not.toContain(SECRET_FILE)
    await call("PUT", "/api/settings/credentials", { provider: "moonshot", apiKey: "sk-WRONG-KEY-00000000" })
    const bad = await call("POST", "/api/settings/test", { provider: "moonshot", baseURL: fakeBase })
    expect(bad.json().ok).toBe(false); expect(bad.text).not.toContain("sk-WRONG-KEY-00000000")
    await call("PUT", "/api/settings/credentials", { provider: "moonshot", apiKey: SECRET_FILE })
  })
  test("没有密钥时明确说明，不发起请求", async () => {
    const n = seen.length
    const r = await call("POST", "/api/settings/test", { provider: "minimax", baseURL: fakeBase })
    expect(r.json()).toMatchObject({ ok: false }); expect(seen.length).toBe(n)
  })
})

describe("切换厂商与模型：无需重启，支持已有研究无缝续聊", () => {
  let first: string
  test("在 DeepSeek 下创建研究后切换到 Kimi：新研究使用 Kimi 的密钥、模型与字段", async () => {
    const prevDeepseekKey = process.env.DEEPSEEK_API_KEY
    process.env.DEEPSEEK_API_KEY = SECRET_ENV
    try {
      await call("PUT", "/api/settings", { provider: "deepseek", model: "ds-x", baseURL: fakeBase })
      const cr = await call("POST", `/api/workspaces/${ws}/threads`); if (cr.status !== 201) throw new Error("创建线程失败 " + cr.status + " " + cr.text); first = cr.json().id
      const t1 = await turn(first, "你好"); expect(t1.status).toBe(202); await waitFor((e) => e.type === "turn.completed", t1.from)
      expect(seen.at(-1)!.auth).toBe(`Bearer ${SECRET_ENV}`); expect(seen.at(-1)!.body.model).toBe("ds-x")
      await call("PUT", "/api/settings", { provider: "moonshot", model: "kimi-x", baseURL: fakeBase, modelInfo: { contextWindow: 131072, images: false } })
      await Bun.sleep(300)
      const second = (await call("POST", `/api/workspaces/${ws}/threads`)).json().id
      const t2 = await turn(second, "你好"); expect(t2.status).toBe(202); await waitFor((e) => e.type === "turn.completed", t2.from)
      expect(seen.at(-1)!.auth).toBe(`Bearer ${SECRET_FILE}`); expect(seen.at(-1)!.body.model).toBe("kimi-x")
    } finally {
      if (prevDeepseekKey === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = prevDeepseekKey
    }
  }, 120000)
  test("切换到通义千问、智谱、MiniMax：各自新研究的请求带对应密钥与模型；只有 MiniMax 带 reasoning_split", async () => {
    for (const id of ["qwen", "zhipu", "minimax"]) {
      await call("PUT", "/api/settings/credentials", { provider: id, apiKey: SECRET_FILE })
      await call("PUT", "/api/settings", { provider: id, model: `${id}-x`, baseURL: fakeBase, modelInfo: { contextWindow: 131072, images: false } })
      await Bun.sleep(300)
      const th = (await call("POST", `/api/workspaces/${ws}/threads`)).json().id
      const t = await turn(th, "你好"); expect(t.status).toBe(202); await waitFor((e) => e.type === "turn.completed", t.from)
      const last = seen.at(-1)!
      expect(last.auth).toBe(`Bearer ${SECRET_FILE}`); expect(last.body.model).toBe(`${id}-x`)
      expect(last.body.reasoning_split).toBe(id === "minimax" ? true : undefined)
    }
  }, 180000)
  test("原在 DeepSeek 下运行过的研究在切换至 MiniMax 后可直接继续发送，继承完整历史与新厂商路由", async () => {
    const r = await turn(first, "继续跨厂商分析"); expect(r.status).toBe(202)
    await waitFor((e) => e.type === "turn.completed" && e.threadId === first, r.from)
    const last = seen.at(-1)!
    expect(last.auth).toBe(`Bearer ${SECRET_FILE}`)
    expect(last.body.model).toBe("minimax-x")
    expect(last.body.reasoning_split).toBe(true)
    expect(JSON.stringify(last.body.messages)).toContain("你好")
    expect(JSON.stringify(last.body.messages)).toContain("继续跨厂商分析")
  }, 120000)

  test("回合运行中切换厂商与模型不分裂当前工具循环，下一次对话再无缝生效", async () => {
    await call("DELETE", "/api/settings/credentials?provider=moonshot")
    process.env.MOONSHOT_API_KEY = SECRET_ENV
    try {
      await call("PUT", "/api/settings", { provider: "moonshot", model: "kimi-pin", baseURL: fakeBase, modelInfo: { contextWindow: 131072, images: false } })
      const pinnedThread = (await call("POST", `/api/workspaces/${ws}/threads`)).json().id as string
      const bindingsFile = path.join(data, "workspaces", ws, "thread-bindings.json")
      let step = 0
      let req1Arrived = () => {}, releaseReq1 = () => {}
      const req1ArrivedPromise = new Promise<void>((r) => { req1Arrived = r })
      const req1Gate = new Promise<void>((r) => { releaseReq1 = r })
      const startIdx = seen.length
      chatResponder = async () => {
        if (step++ === 0) {
          req1Arrived()
          await req1Gate
          return new Response(
            sse(
              d({ tool_calls: [{ index: 0, id: "call_pin_1", type: "function", function: { name: "exec_command", arguments: JSON.stringify({ cmd: "echo ok", yield_time_ms: 5000 }) } }] }),
              d({}, "tool_calls"),
              "[DONE]",
            ),
            { headers: { "content-type": "text/event-stream" } },
          )
        }
        return new Response(sse(d({ content: "同回合仍用旧上游" }), d({}, "stop"), "[DONE]"), { headers: { "content-type": "text/event-stream" } })
      }
      const t1 = await turn(pinnedThread, "运行中锁上游")
      expect(t1.status).toBe(202)
      await req1ArrivedPromise

      // 运行中切换为 MiniMax：此时正在执行的工具循环仍锁定 Moonshot，重提交也被 409 拒绝且不改写绑定
      expect((await call("PUT", "/api/settings", { provider: "minimax", model: "minimax-next", baseURL: fakeBase, modelInfo: { contextWindow: 131072, images: false } })).status).toBe(200)
      const dup = await turn(pinnedThread, "并发重复提交")
      expect(dup.status).toBe(409)
      expect(JSON.parse(readFileSync(bindingsFile, "utf8"))[pinnedThread]).toEqual({ provider: "moonshot", model: "kimi-pin" })

      releaseReq1()
      await waitFor((e) => e.type === "turn.completed" && e.threadId === pinnedThread, t1.from)
      const duringTurn = seen.slice(startIdx)
      expect(duringTurn.length).toBeGreaterThanOrEqual(2)
      for (const req of duringTurn) {
        expect(req.auth).toBe(`Bearer ${SECRET_ENV}`)
        expect(req.body.model).toBe("kimi-pin")
        expect(req.body.reasoning_split).toBeUndefined()
      }

      chatResponder = undefined
      const t2 = await turn(pinnedThread, "下一次对话切到新厂商")
      expect(t2.status).toBe(202)
      await waitFor((e) => e.type === "turn.completed" && e.threadId === pinnedThread, t2.from)
      const nextReq = seen.at(-1)!
      expect(nextReq.auth).toBe(`Bearer ${SECRET_FILE}`)
      expect(nextReq.body.model).toBe("minimax-next")
      expect(nextReq.body.reasoning_split).toBe(true)
      expect(JSON.stringify(nextReq.body.messages)).toContain("运行中锁上游")
      expect(JSON.stringify(nextReq.body.messages)).toContain("下一次对话切到新厂商")
    } finally {
      chatResponder = undefined
      delete process.env.MOONSHOT_API_KEY
    }
  }, 120000)
})

const scan = () => {
  const secrets = [SECRET_FILE, SECRET_ENV, "sk-WRONG-KEY-00000000"]
  const found: string[] = []
  const hit = (label: string, text: string) => { for (const s of secrets) if (text.includes(s)) found.push(label) }
  hit("HTTP 响应与事件流", bodies.join("\n")); hit("日志", logs.join("\n"))
  const walk = (dir: string, cb: (f: string) => void) => { for (const n of readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, n.name); n.isDirectory() ? walk(f, cb) : cb(f) } }
  let scanned = 0
  walk(path.join(data, "workspaces"), (f) => { if (statSync(f).size < 5_000_000 && !f.endsWith(".sqlite") && !/sqlite-(wal|shm)$/.test(f)) { scanned++; hit(path.relative(data, f), readFileSync(f, "utf8")) } })
  const dist = path.resolve(import.meta.dir, "../../web/dist"); if (existsSync(dist)) walk(dist, (f) => { scanned++; hit("前端构建 " + path.basename(f), readFileSync(f, "utf8")) })
  return { found, scanned }
}
describe("密钥不出现在任何外部可见位置", () => {
  test("扫描器自检：故意放入带密钥的文件必须被发现（否则下面的“无泄露”没有意义）", () => {
    const canary = path.join(data, "workspaces", ws, "outputs", "canary.txt")
    Bun.write(canary, "leak " + SECRET_ENV); const r = scan()
    rmSync(canary); expect(r.found.some((f) => f.includes("canary.txt"))).toBe(true); expect(r.scanned).toBeGreaterThan(5)
  })
  test("响应、事件流、日志、工作区文件、前端构建产物都不含密钥", () => {
    const r = scan(); expect(r.found).toEqual([]); expect(existsSync(path.join(data, "credentials.json"))).toBe(true)
  })
})

describe("输入字符校验（model / defaultModel / baseURL 拒绝控制字符与孤立代理）", () => {
  test("PUT /api/settings 拒绝 model 与 baseURL 中的控制字符和孤立代理且不持久化", async () => {
    const settingsFile = path.join(data, "settings.json")
    const before = existsSync(settingsFile) ? readFileSync(settingsFile, "utf8") : null
    for (const badModel of ["deepseek\nchat", "deepseek\x00chat", "deepseek\x7fchat", "deepseek\uD800chat"]) {
      const r = await call("PUT", "/api/settings", { model: badModel })
      expect(r.status).toBe(400)
    }
    for (const badUrl of ["https://api.example.com/\x00v1", "https://api.example.com/\nv1", "https://api.example.com/\x7fv1", "https://api.example.com/\uD800v1"]) {
      const r = await call("PUT", "/api/settings", { baseURL: badUrl })
      expect(r.status).toBe(400)
    }
    expect(existsSync(settingsFile) ? readFileSync(settingsFile, "utf8") : null).toBe(before)

    // 合法 http/https URL 与含合法代理对的展示名仍可正常保存
    const ok = await call("PUT", "/api/settings", { model: "ds-valid", baseURL: "  https://api.example.com/v1  " })
    expect(ok.status).toBe(200)
    expect(ok.json().baseURL).toBe("https://api.example.com/v1")
  })

  test("POST /api/settings/providers 拒绝 defaultModel 中的控制字符与孤立代理", async () => {
    for (const badModel of ["bad\nmodel\x00", "bad\x7fmodel", "bad\uD800model"]) {
      const r = await call("POST", "/api/settings/providers", {
        name: "BadProv",
        protocol: "openai-completions",
        baseURL: "https://api.example.com/v1",
        defaultModel: badModel,
      })
      expect(r.status).toBe(400)
    }
  })
})

describe("maxOutputTokens 校验、模型上限截断与等待交互期切模", () => {
  test("maxOutputTokens 边界校验（0/-50/1.5/99999999/'max' -> 400；1 -> 200；null 清空；按 modelInfo.maxOutputTokens 截断）", async () => {
    for (const bad of [0, -50, 1.5, 99_999_999, "max"]) {
      expect((await call("PUT", "/api/settings", { maxOutputTokens: bad })).status).toBe(400)
    }
    const minOk = await call("PUT", "/api/settings", { maxOutputTokens: 1 })
    expect(minOk.status).toBe(200)
    expect(minOk.json().maxOutputTokens).toBe(1)

    const { resolveEffectiveMaxOutputTokens, resolveUpstreamConfig } = await import("../src/settings")
    expect((await call("PUT", "/api/settings", {
      provider: "openai",
      model: "gpt-4o",
      baseURL: fakeBase,
      maxOutputTokens: 8192,
      modelInfo: { contextWindow: 128000, images: true, maxOutputTokens: 4096 },
    })).status).toBe(200)
    expect(resolveEffectiveMaxOutputTokens(resolveUpstreamConfig())).toBe(4096)

    const cleared = await call("PUT", "/api/settings", { maxOutputTokens: null })
    expect(cleared.status).toBe(200)
    expect(cleared.json().maxOutputTokens ?? null).toBeNull()

    const prevEnvBase = process.env.UPSTREAM_BASE_URL
    process.env.UPSTREAM_BASE_URL = `${fakeBase}/v1`
    try {
      const envOverrideSaved = await call("PUT", "/api/settings", {
        provider: "anthropic",
        model: "claude-3-7-sonnet",
        baseURL: fakeBase,
        protocol: "anthropic-messages",
        maxOutputTokens: 2048,
      })
      expect(envOverrideSaved.status).toBe(200)
      expect(envOverrideSaved.json().maxOutputTokens).toBe(2048)
      expect(resolveEffectiveMaxOutputTokens(resolveUpstreamConfig())).toBe(2048)
    } finally {
      if (prevEnvBase === undefined) delete process.env.UPSTREAM_BASE_URL
      else process.env.UPSTREAM_BASE_URL = prevEnvBase
    }
  })

  test("等待交互时支持 PUT /threads/:tid/model 与 PUT /api/settings 即时切模，工具运行中返回 409 turn_in_progress", async () => {
    await call("PUT", "/api/settings/credentials", { provider: "deepseek", apiKey: SECRET_FILE })
    await call("PUT", "/api/settings", {
      provider: "deepseek",
      model: "deepseek-chat",
      baseURL: fakeBase,
      reasoningEffort: "low",
      maxOutputTokens: 2048,
    })
    const tid = (await call("POST", `/api/workspaces/${ws}/threads`)).json().id as string

    let phase = 0
    let runningEntered = () => {}
    let releaseRunning = () => {}
    const runningPromise = new Promise<void>((r) => { runningEntered = r })
    const runningGate = new Promise<void>((r) => { releaseRunning = r })
    chatResponder = async () => {
      phase++
      if (phase === 1) {
        return new Response(
          sse(
            d({ tool_calls: [{ index: 0, id: "call_ask_switch", type: "function", function: { name: "request_user_input", arguments: JSON.stringify({ questions: [{ id: "q1", header: "确认", question: "继续？", isOther: false, options: [{ label: "是", description: "继续" }] }] }) } }] }),
            d({}, "tool_calls"),
            "[DONE]",
          ),
          { headers: { "content-type": "text/event-stream" } },
        )
      }
      if (phase === 2) {
        runningEntered()
        await runningGate
        return new Response(sse(d({ content: "切换完成" }), d({}, "stop"), "[DONE]"), { headers: { "content-type": "text/event-stream" } })
      }
      return new Response(sse(d({ content: "完成" }), d({}, "stop"), "[DONE]"), { headers: { "content-type": "text/event-stream" } })
    }

    try {
      const t = await turn(tid, "等待中切模测试")
      expect(t.status).toBe(202)
      const reqEv = await waitFor((e) => e.type === "interaction.requested" && e.interaction?.threadId === tid, t.from)
      expect(seen.at(-1)!.body.model).toBe("deepseek-chat")
      expect(seen.at(-1)!.body.max_tokens).toBe(2048)

      const sw = await call("PUT", `/api/workspaces/${ws}/threads/${tid}/model`, {
        model: "deepseek-reasoner",
        reasoningEffort: "high",
        maxOutputTokens: 1024,
      })
      expect(sw.status).toBe(200)
      expect(sw.json()).toMatchObject({ ok: true, model: "deepseek-reasoner", reasoningEffort: "high", maxOutputTokens: 1024 })

      const replyIdx = seen.length
      expect((await call("POST", `/api/workspaces/${ws}/interactions/${reqEv.interaction.id}`, { kind: "answers", answers: { q1: ["是"] } })).status).toBe(200)
      await runningPromise
      const busySw = await call("PUT", `/api/workspaces/${ws}/threads/${tid}/model`, { model: "deepseek-chat" })
      expect(busySw.status).toBe(409)
      expect(busySw.json().code).toBe("turn_in_progress")

      releaseRunning()
      await waitFor((e) => e.type === "turn.completed" && e.threadId === tid, t.from)
      expect(seen[replyIdx]!.body.model).toBe("deepseek-reasoner")
      expect(seen[replyIdx]!.body.reasoning_effort).toBe("high")
      expect(seen[replyIdx]!.body.max_tokens).toBe(1024)
    } finally {
      chatResponder = undefined
    }
  }, 120000)

  test("并发活跃线程锁旧上游时等待线程切模：旧线程全循环保持原样，同线程下一轮保持新模型，且不覆写全局 settings.json 或影响新线程", async () => {
    await call("PUT", "/api/settings/credentials", { provider: "deepseek", apiKey: SECRET_FILE })
    await call("PUT", "/api/settings", {
      provider: "deepseek",
      model: "deepseek-chat",
      baseURL: fakeBase,
      reasoningEffort: "low",
      maxOutputTokens: 1024,
    })
    const settingsFile = path.join(data, "settings.json")
    const settingsBeforeSwitch = readFileSync(settingsFile, "utf8")
    const t2 = (await call("POST", `/api/workspaces/${ws}/threads`)).json().id as string
    const t1 = (await call("POST", `/api/workspaces/${ws}/threads`)).json().id as string

    let t1Entered = () => {}
    let releaseT1 = () => {}
    const t1EnteredPromise = new Promise<void>((r) => { t1Entered = r })
    const t1Gate = new Promise<void>((r) => { releaseT1 = r })
    let t2Step = 0
    let t1Step = 0
    const t1Reqs: Array<{ model: string; max_tokens: number; reasoning_effort: string }> = []
    const t2ResumeReqs: Array<{ model: string; max_tokens: number; reasoning_effort: string }> = []

    chatResponder = async (entry) => {
      const msgDump = JSON.stringify(entry.body.messages ?? [])
      if (msgDump.includes("T1_CONCURRENT_LOOP")) {
        t1Reqs.push({ model: entry.body.model, max_tokens: entry.body.max_tokens, reasoning_effort: entry.body.reasoning_effort })
        if (t1Step++ === 0) {
          return new Response(
            sse(
              d({ tool_calls: [{ index: 0, id: "call_t1_exec", type: "function", function: { name: "exec_command", arguments: JSON.stringify({ cmd: "echo t1", yield_time_ms: 5000 }) } }] }),
              d({}, "tool_calls"),
              "[DONE]",
            ),
            { headers: { "content-type": "text/event-stream" } },
          )
        }
        t1Entered()
        await t1Gate
        return new Response(sse(d({ content: "T1 完成" }), d({}, "stop"), "[DONE]"), { headers: { "content-type": "text/event-stream" } })
      }
      if (msgDump.includes("T2_WAITING_SWITCH")) {
        if (t2Step++ === 0) {
          return new Response(
            sse(
              d({ tool_calls: [{ index: 0, id: "call_t2_ask", type: "function", function: { name: "request_user_input", arguments: JSON.stringify({ questions: [{ id: "q1", header: "确认", question: "继续？", isOther: false, options: [{ label: "是", description: "继续" }] }] }) } }] }),
              d({}, "tool_calls"),
              "[DONE]",
            ),
            { headers: { "content-type": "text/event-stream" } },
          )
        }
        t2ResumeReqs.push({ model: entry.body.model, max_tokens: entry.body.max_tokens, reasoning_effort: entry.body.reasoning_effort })
        return new Response(sse(d({ content: "T2 回复完成" }), d({}, "stop"), "[DONE]"), { headers: { "content-type": "text/event-stream" } })
      }
      return new Response(sse(d({ content: "后续回合完成" }), d({}, "stop"), "[DONE]"), { headers: { "content-type": "text/event-stream" } })
    }

    try {
      const rT2 = await turn(t2, "T2_WAITING_SWITCH")
      expect(rT2.status).toBe(202)
      const reqEv = await waitFor((e) => e.type === "interaction.requested" && e.interaction?.threadId === t2, rT2.from)

      const rT1 = await turn(t1, "T1_CONCURRENT_LOOP")
      expect(rT1.status).toBe(202)
      await t1EnteredPromise

      const busyT1 = await call("PUT", `/api/workspaces/${ws}/threads/${t1}/model`, { model: "deepseek-reasoner" })
      expect(busyT1.status).toBe(409)
      expect(busyT1.json().code).toBe("turn_in_progress")

      const swT2 = await call("PUT", `/api/workspaces/${ws}/threads/${t2}/model`, {
        model: "deepseek-reasoner",
        reasoningEffort: "high",
        maxOutputTokens: 2048,
      })
      expect(swT2.status).toBe(200)

      expect((await call("POST", `/api/workspaces/${ws}/interactions/${reqEv.interaction.id}`, { kind: "answers", answers: { q1: ["是"] } })).status).toBe(200)
      await waitFor((e) => e.type === "turn.completed" && e.threadId === t2, rT2.from)

      releaseT1()
      await waitFor((e) => e.type === "turn.completed" && e.threadId === t1, rT1.from)

      expect(t2ResumeReqs).toEqual([{ model: "deepseek-reasoner", max_tokens: 2048, reasoning_effort: "high" }])
      expect(t1Reqs.length).toBeGreaterThanOrEqual(2)
      for (const req of t1Reqs) {
        expect(req).toEqual({ model: "deepseek-chat", max_tokens: 1024, reasoning_effort: "low" })
      }

      chatResponder = undefined
      const rT2Next = await turn(t2, "T2 第二轮应保持新模型")
      expect(rT2Next.status).toBe(202)
      await waitFor((e) => e.type === "turn.completed" && e.threadId === t2, rT2Next.from)
      expect(seen.at(-1)!.body).toMatchObject({ model: "deepseek-reasoner", max_tokens: 2048, reasoning_effort: "high" })

      expect(readFileSync(settingsFile, "utf8")).toBe(settingsBeforeSwitch)

      const t3 = (await call("POST", `/api/workspaces/${ws}/threads`)).json().id as string
      const rT3 = await turn(t3, "T3 新线程应保持全局默认模型")
      expect(rT3.status).toBe(202)
      await waitFor((e) => e.type === "turn.completed" && e.threadId === t3, rT3.from)
      expect(seen.at(-1)!.body).toMatchObject({ model: "deepseek-chat", max_tokens: 1024, reasoning_effort: "low" })
    } finally {
      chatResponder = undefined
    }
  }, 120000)

  test("PUT /threads/:tid/model 对空 tid 或未知 tid 返回 404，不拉起 Codex 也不修改 settings/bindings", async () => {
    const freshWs = (await call("POST", "/api/workspaces", { name: "未知线程校验" })).json().id as string
    const settingsFile = path.join(data, "settings.json")
    const beforeSettings = existsSync(settingsFile) ? readFileSync(settingsFile, "utf8") : null
    const freshBindingsFile = path.join(data, "workspaces", freshWs, "thread-bindings.json")
    const beforeFreshBindings = existsSync(freshBindingsFile) ? readFileSync(freshBindingsFile, "utf8") : null

    expect((await call("PUT", `/api/workspaces/${freshWs}/threads//model`, { model: "deepseek-reasoner" })).status).toBe(404)
    const unknownFresh = await call("PUT", `/api/workspaces/${freshWs}/threads/00000000-0000-0000-0000-000000000000/model`, { model: "deepseek-reasoner" })
    expect(unknownFresh.status).toBe(404)
    expect(unknownFresh.json().code).toBe("thread_not_found")
    expect(existsSync(path.join(data, "workspaces", freshWs, "codex-home", "sessions"))).toBe(false)
    expect(existsSync(settingsFile) ? readFileSync(settingsFile, "utf8") : null).toBe(beforeSettings)
    expect(existsSync(freshBindingsFile) ? readFileSync(freshBindingsFile, "utf8") : null).toBe(beforeFreshBindings)

    const wsBindingsFile = path.join(data, "workspaces", ws, "thread-bindings.json")
    const beforeWsBindings = existsSync(wsBindingsFile) ? readFileSync(wsBindingsFile, "utf8") : null
    const unknownExisting = await call("PUT", `/api/workspaces/${ws}/threads/00000000-0000-0000-0000-000000000000/model`, { model: "deepseek-chat" })
    expect(unknownExisting.status).toBe(404)
    expect(unknownExisting.json().code).toBe("thread_not_found")
    expect(existsSync(settingsFile) ? readFileSync(settingsFile, "utf8") : null).toBe(beforeSettings)
    expect(existsSync(wsBindingsFile) ? readFileSync(wsBindingsFile, "utf8") : null).toBe(beforeWsBindings)
  }, 60000)
})
