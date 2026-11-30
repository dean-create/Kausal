import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import { AUTO_TITLE_MAX_CHARS, cleanGeneratedTitle, generateThreadTitle, shouldAutoTitle } from "../src/auto-title"

describe("shouldAutoTitle 触发边界", () => {
  test("空串与单行 ≤14 字返回 false；≥15 字或含换行返回 true", () => {
    expect(shouldAutoTitle("")).toBe(false)
    expect(shouldAutoTitle("   \t  ")).toBe(false)
    expect(shouldAutoTitle("检查面板结构")).toBe(false)
    expect(shouldAutoTitle("基准回归口径")).toBe(false)
    expect(shouldAutoTitle("请概要查看当前研究数据")).toBe(false)
    expect(shouldAutoTitle("用量测试，请先问我聚类层级。")).toBe(false) // 14 字
    expect(shouldAutoTitle("请结合附图分析")).toBe(false)

    expect(shouldAutoTitle("请用这份数据做一个双向固定效应回归")).toBe(true) // 17 字
    expect(shouldAutoTitle("一二三四五六七八九十甲乙丙丁戊")).toBe(true) // 15 字
    expect(shouldAutoTitle("数据检查\n缺失值")).toBe(true) // 虽短但含换行
    expect(shouldAutoTitle("Run a two-way fixed effects regression")).toBe(true)
  })
})

describe("cleanGeneratedTitle 输出清洗与防注入", () => {
  test("剥离思维链、Markdown、前缀、多层引号、控制字符与末尾标点并限长", () => {
    expect(cleanGeneratedTitle("<think>先思考一下\n这是DID</think>\n《绿色金融与企业TFP双向FE回归》。")).toBe("绿色金融与企业TFP双向FE回归")
    expect(cleanGeneratedTitle("<think>未闭合思维链")).toBeNull()
    expect(cleanGeneratedTitle("## **标题：「DID 政策效应与平行趋势检验」**！\n第二行忽略")).toBe("DID 政策效应与平行趋势检验")
    expect(cleanGeneratedTitle('Title: "TWFE Baseline Regression."')).toBe("TWFE Baseline Regression")
    expect(cleanGeneratedTitle("`面板结构\x00与\x07缺失检查`；")).toBe("面板结构与缺失检查")
    expect(cleanGeneratedTitle("   ")).toBeNull()
    expect(cleanGeneratedTitle("a")).toBeNull()
    const longTitle = "甲".repeat(60)
    expect([...cleanGeneratedTitle(longTitle)!].length).toBe(AUTO_TITLE_MAX_CHARS)
  })
})

describe("generateThreadTitle 协议适配与异常容错", () => {
  const longPrompt = "请将 gf.xlsx 和 test_datasets.xlsx 按企业代码和年份合并，做双向固定效应回归并聚类标准误"

  test("OpenAI 兼容：deepseek-chat 关闭思考、dashscope 传 enable_thinking=false、reasoner 省略 temperature 并放宽 max_tokens", async () => {
    const calls: { url: string; headers: Record<string, string>; body: any }[] = []
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")),
      })
      return Response.json({ choices: [{ message: { content: "“绿色金融与TFP双向FE回归”。" } }] })
    }) as unknown as typeof fetch

    const t1 = await generateThreadTitle({
      prompt: longPrompt,
      upstream: { baseURL: "https://api.deepseek.com/v1/", apiKey: "sk-test-secret", model: "deepseek-chat", reasoningDialect: "deepseek" },
      fetchImpl: mockFetch,
    })
    expect(t1).toBe("绿色金融与TFP双向FE回归")
    expect(calls[0]!.url).toBe("https://api.deepseek.com/v1/chat/completions")
    expect(calls[0]!.headers.authorization).toBe("Bearer sk-test-secret")
    expect(calls[0]!.body.stream).toBe(false)
    expect(calls[0]!.body.thinking).toEqual({ type: "disabled" })
    expect(calls[0]!.body.max_tokens).toBe(64)
    expect(calls[0]!.body.temperature).toBe(0.2)
    expect(calls[0]!.body.messages[1].content).toContain("<user_prompt>")

    await generateThreadTitle({
      prompt: longPrompt,
      upstream: { baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKey: "sk-dash", model: "qwen3-max", reasoningDialect: "dashscope" },
      fetchImpl: mockFetch,
    })
    expect(calls[1]!.body.enable_thinking).toBe(false)
    expect(calls[1]!.body.max_tokens).toBe(64)

    await generateThreadTitle({
      prompt: longPrompt,
      upstream: { baseURL: "https://api.deepseek.com/v1", apiKey: "sk-r", model: "deepseek-reasoner", reasoningDialect: "deepseek" },
      fetchImpl: mockFetch,
    })
    expect(calls[2]!.body.max_tokens).toBe(512)
    expect(calls[2]!.body.temperature).toBeUndefined()
    expect(calls[2]!.body.thinking).toBeUndefined()

    await generateThreadTitle({
      prompt: longPrompt,
      upstream: { baseURL: "https://api.scnet.cn/api/llm/v1", apiKey: "sk-r1", model: "DeepSeek-R1", reasoningDialect: "openai-effort" },
      fetchImpl: mockFetch,
    })
    expect(calls[3]!.body.max_tokens).toBe(512)
    expect(calls[3]!.body.temperature).toBeUndefined()

    await generateThreadTitle({
      prompt: longPrompt,
      upstream: { baseURL: "https://api.example.com/v1", apiKey: "sk-o3", model: "o3-mini", maxTokensField: "max_completion_tokens", reasoningDialect: "openai-effort" },
      fetchImpl: mockFetch,
    })
    expect(calls[4]!.body.max_completion_tokens).toBe(512)
    expect(calls[4]!.body.temperature).toBeUndefined()
  })

  test("Anthropic 兼容：走 anthropicMessagesURL 且忽略 thinking 块仅取 text 块", async () => {
    let seenUrl = "", seenHeaders: Record<string, string> = {}, seenBody: any
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(input)
      seenHeaders = (init?.headers ?? {}) as Record<string, string>
      seenBody = JSON.parse(String(init?.body ?? "{}"))
      return Response.json({
        content: [
          { type: "thinking", thinking: "内部思考" },
          { type: "text", text: "标题：绿色金融面板双向固定效应" },
        ],
      })
    }) as unknown as typeof fetch

    const title = await generateThreadTitle({
      prompt: longPrompt,
      upstream: { baseURL: "https://api.anthropic.com", apiKey: "sk-ant-test", model: "claude-sonnet-4", protocol: "anthropic-messages" },
      fetchImpl: mockFetch,
    })
    expect(title).toBe("绿色金融面板双向固定效应")
    expect(seenUrl).toBe("https://api.anthropic.com/v1/messages")
    expect(seenHeaders["x-api-key"]).toBe("sk-ant-test")
    expect(seenHeaders["anthropic-version"]).toBe("2023-06-01")
    expect(seenBody.thinking).toBeUndefined()
    expect(typeof seenBody.system).toBe("string")
  })

  test("兼容忽略 stream=false 返回 text/event-stream 的代理，以及 HTTP 错误/超时/Abort 静默返回 null", async () => {
    const sseFetch = (async () =>
      new Response(
        'data: {"choices":[{"delta":{"content":"政策评估"}}]}\n\ndata: {"choices":[{"delta":{"content":"双重差分"}}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      )) as unknown as typeof fetch
    const sseTitle = await generateThreadTitle({
      prompt: longPrompt,
      upstream: { baseURL: "http://127.0.0.1:9999/v1", apiKey: "sk-sse", model: "deepseek-chat" },
      fetchImpl: sseFetch,
    })
    expect(sseTitle).toBe("政策评估双重差分")

    const errTitle = await generateThreadTitle({
      prompt: longPrompt,
      upstream: { baseURL: "http://127.0.0.1:9999/v1", apiKey: "sk-err", model: "deepseek-chat" },
      fetchImpl: (async () => new Response("rate limit", { status: 429 })) as unknown as typeof fetch,
    })
    expect(errTitle).toBeNull()

    const ac = new AbortController()
    ac.abort()
    let fetched = 0
    const aborted = await generateThreadTitle({
      prompt: longPrompt,
      upstream: { baseURL: "http://127.0.0.1:9999/v1", apiKey: "sk-abort", model: "deepseek-chat" },
      signal: ac.signal,
      fetchImpl: (async () => { fetched++; return Response.json({}) }) as unknown as typeof fetch,
    })
    expect(aborted).toBeNull()
    expect(fetched).toBe(0)
  })
})

describe("Gateway HTTP /auto-title 集成、竞态与边界测试", () => {
  const root = path.resolve(import.meta.dir, "../../..")
  const data = mkdtempSync(path.join(root, ".cache/auto-title-http-"))
  const prevData = process.env.KILLSTATA_DATA_DIR
  const prevBase = process.env.UPSTREAM_BASE_URL
  const prevKey = process.env.DEEPSEEK_API_KEY
  process.env.KILLSTATA_DATA_DIR = data
  process.env.DEEPSEEK_API_KEY = "sk-auto-title-integration"

  let titleCalls = 0
  let delayMs = 0
  let nextTitle = "绿色金融双向FE基准回归"
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as any
      const isTitleReq = body?.stream === false && Array.isArray(body?.messages) && String(body.messages[0]?.content ?? "").includes("标题提炼器")
      if (isTitleReq) {
        titleCalls++
        if (delayMs > 0) await Bun.sleep(delayMs)
        return Response.json({ choices: [{ message: { content: nextTitle } }] })
      }
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"好的"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`

  let gateway: any
  let expGateway: any

  afterAll(async () => {
    if (gateway) {
      await Promise.all([...gateway.workers.values()].map((w: any) => w.stopAndWait().catch(() => {})))
      gateway.stop()
    }
    if (expGateway) {
      await Promise.all([...expGateway.workers.values()].map((w: any) => w.stopAndWait().catch(() => {})))
      expGateway.stop()
    }
    upstream.stop(true)
    if (prevData === undefined) delete process.env.KILLSTATA_DATA_DIR
    else process.env.KILLSTATA_DATA_DIR = prevData
    if (prevBase === undefined) delete process.env.UPSTREAM_BASE_URL
    else process.env.UPSTREAM_BASE_URL = prevBase
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevKey
    rmSync(data, { recursive: true, force: true })
  })

  test("新线程提炼并持久化标题、至多一次、手动改名/分叉绝不被覆盖、experiment 跳过、非法输入 400", async () => {
    const { startGateway } = await import("../src/http")
    gateway = startGateway({ port: 0 })
    const origin = `http://127.0.0.1:${gateway.server.port}`
    const call = (method: string, p: string, body?: unknown) =>
      fetch(origin + p, {
        method,
        headers: { origin, cookie: `ks_session=${gateway.session}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })

    const ws = ((await (await call("POST", "/api/workspaces", { name: "自动标题测试" })).json()) as { id: string }).id
    const tid = ((await (await call("POST", `/api/workspaces/${ws}/threads`)).json()) as { id: string }).id

    // 1. 输入校验拒绝错误请求
    expect((await call("POST", `/api/workspaces/${ws}/threads/${tid}/auto-title`, { text: "   " })).status).toBe(400)
    expect((await call("POST", `/api/workspaces/${ws}/threads/${tid}/auto-title`, { text: "x".repeat(8001) })).status).toBe(400)
    expect((await call("POST", `/api/workspaces/${ws}/threads/${tid}/auto-title`, ["bad"])).status).toBe(400)

    // 2. 首次长提示词自动提炼并落盘到 Codex 线程名
    const prompt = "请使用 did.xlsx 的 Data_可读 工作表，做地区和年份双向固定效应 DID 回归并按地区聚类标准误"
    const res1 = await call("POST", `/api/workspaces/${ws}/threads/${tid}/auto-title`, { text: prompt })
    expect(res1.status).toBe(200)
    expect(await res1.json()).toEqual({ title: "绿色金融双向FE基准回归" })
    expect(titleCalls).toBe(1)

    const listed = (await (await call("GET", `/api/workspaces/${ws}/threads`)).json()) as { id: string; title: string }[]
    expect(listed.find((x) => x.id === tid)?.title).toBe("绿色金融双向FE基准回归")

    // 3. 同一线程二次调用不重复请求上游
    const res2 = await call("POST", `/api/workspaces/${ws}/threads/${tid}/auto-title`, { text: prompt })
    expect(res2.status).toBe(200)
    expect(await res2.json()).toEqual({ title: null })
    expect(titleCalls).toBe(1)

    // 4. 在途自动标题期间用户手动重命名 → 手动改名胜出，不被覆盖
    const tid2 = ((await (await call("POST", `/api/workspaces/${ws}/threads`)).json()) as { id: string }).id
    delayMs = 250
    nextTitle = "不应覆盖的自动标题"
    const inFlight = call("POST", `/api/workspaces/${ws}/threads/${tid2}/auto-title`, { text: prompt })
    await Bun.sleep(40)
    expect((await call("PATCH", `/api/workspaces/${ws}/threads/${tid2}`, { name: "用户手动标题" })).status).toBe(200)
    const inFlightBody = await (await inFlight).json()
    expect(inFlightBody).toEqual({ title: null })
    const listed2 = (await (await call("GET", `/api/workspaces/${ws}/threads`)).json()) as { id: string; title: string }[]
    expect(listed2.find((x) => x.id === tid2)?.title).toBe("用户手动标题")
    delayMs = 0

    // 5. 分叉出的线程不被自动标题覆盖
    const forkedId = ((await (await call("POST", `/api/workspaces/${ws}/threads/${tid}/fork`, {})).json()) as { id: string }).id
    const beforeForkCalls = titleCalls
    const resFork = await call("POST", `/api/workspaces/${ws}/threads/${forkedId}/auto-title`, { text: prompt })
    expect(await resFork.json()).toEqual({ title: null })
    expect(titleCalls).toBe(beforeForkCalls)

    // 6. experiment 模式下零上游调用直接跳过
    const controlDir = path.join(data, "control")
    mkdirSync(controlDir, { recursive: true })
    expGateway = startGateway({
      port: 0,
      experiment: {
        upstream: { baseURL: `http://127.0.0.1:${upstream.port}/v1`, apiKey: "sk-exp", model: "deepseek-chat" },
        controlDir,
      },
    })
    const expOrigin = `http://127.0.0.1:${expGateway.server.port}`
    const beforeExpCalls = titleCalls
    const expRes = await fetch(`${expOrigin}/api/workspaces/${ws}/threads/${tid}/auto-title`, {
      method: "POST",
      headers: { origin: expOrigin, cookie: `ks_session=${expGateway.session}`, "content-type": "application/json" },
      body: JSON.stringify({ text: prompt }),
    })
    expect(expRes.status).toBe(200)
    expect(await expRes.json()).toEqual({ title: null, skipped: true })
    expect(titleCalls).toBe(beforeExpCalls)
  }, 60_000)
})
