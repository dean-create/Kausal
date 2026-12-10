import { afterAll, afterEach, expect, mock, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../..")
const originalEnv = new Map<string, string | undefined>()
const ENV_KEYS = [
  "KILLSTATA_DATA_DIR",
  "KILLSTATA_MODEL",
  "KILLSTATA_MODEL_CONTEXT",
  "KILLSTATA_MODEL_IMAGES",
  "UPSTREAM_BASE_URL",
  "DEEPSEEK_API_KEY",
  "SILICONFLOW_API_KEY",
] as const
for (const k of ENV_KEYS) {
  originalEnv.set(k, process.env[k])
  delete process.env[k]
}

const dataDirPath = mkdtempSync(path.join(root, ".cache/custom-providers-test-"))
process.env.KILLSTATA_DATA_DIR = dataDirPath

const seenRequests: Array<{ url: string; path: string; query: string; auth: string | null; xApiKey: string | null; anthropicVer: string | null; body?: any }> = []
let upstreamModelsMode: "openai" | "anthropic" = "openai"

const fakeUpstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const u = new URL(req.url)
    const entry: any = {
      url: req.url,
      path: u.pathname,
      query: u.search,
      auth: req.headers.get("authorization"),
      xApiKey: req.headers.get("x-api-key"),
      anthropicVer: req.headers.get("anthropic-version"),
    }
    if (u.pathname.endsWith("/models")) {
      seenRequests.push(entry)
      if (upstreamModelsMode === "anthropic") {
        if (entry.xApiKey !== "sk-CUSTOM-SECRET-9999" || entry.anthropicVer !== "2023-06-01") {
          return new Response("bad anthropic key", { status: 401 })
        }
        return Response.json({
          data: [
            {
              id: "claude-like-1",
              display_name: "Claude Like 1",
              max_input_tokens: 262144,
              max_tokens: 16384,
              capabilities: { image_input: { supported: true } },
            },
          ],
        })
      }
      return Response.json({
        data: [
          {
            id: "deepseek-v4-pro",
            name: "DeepSeek-V4-Pro",
            context_window: 1048576,
            max_output_tokens: 393216,
            effort: { supported_levels: ["low", "high", "max"], default_level: "high" },
          },
          {
            id: "tencent-only-ctx",
            name: "Tencent 256K",
            context_length: 256000,
            max_output_tokens: 32768,
          },
        ],
      })
    }
    entry.body = await req.json()
    seenRequests.push(entry)
    if (u.pathname.endsWith("/messages")) {
      const sse = [
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 12, output_tokens: 1 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "快速分析" } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-gw-test" } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Anthropic 端到端正常" } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 6 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join("")
      return new Response(sse, { headers: { "content-type": "text/event-stream" } })
    }
    return new Response("ok")
  },
})

const settingsMod = await import("../src/settings")
const providersMod = await import("../src/providers")
const redactMod = await import("../src/redact")
const probeTargetMod = await import("../src/probe-target")
const httpMod = await import("../src/http")

const gateway = httpMod.startGateway({ port: 0 })
const gwOrigin = `http://127.0.0.1:${gateway.server.port}`
const gwReq = (method: string, route: string, body?: unknown) =>
  fetch(gwOrigin + route, {
    method,
    headers: { origin: gwOrigin, cookie: `ks_session=${gateway.session}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

afterEach(() => {
  mock.restore()
  seenRequests.length = 0
  upstreamModelsMode = "openai"
})

afterAll(() => {
  gateway.stop()
  fakeUpstream.stop(true)
  rmSync(dataDirPath, { recursive: true, force: true })
  for (const [k, v] of originalEnv) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

test("冷启动不落盘任何设置/凭据/自定义厂商文件，内置列表含 26 家国内外主流与本机免密钥厂商且协议完整", () => {
  expect(providersMod.providers.map((p) => p.id)).toEqual([
    "deepseek",
    "agnes",
    "qwen",
    "volcengine",
    "zhipu",
    "moonshot",
    "minimax",
    "qianfan",
    "hunyuan",
    "stepfun",
    "mimo",
    "spark",
    "sensenova",
    "ollama",
    "openai",
    "anthropic",
    "gemini",
    "xai",
    "siliconflow",
    "modelscope",
    "scnet",
    "tencent-tokenhub",
    "infiniai",
    "ppio",
    "qiniu",
    "openrouter",
  ])
  const pub = settingsMod.publicSettings()
  expect(pub.providers.filter((p) => p.builtin)).toHaveLength(26)
  expect(pub.providers.filter((p) => p.category === "official")).toHaveLength(18)
  expect(pub.providers.filter((p) => p.category === "aggregator")).toHaveLength(8)
  expect(pub.providers.find((p) => p.id === "ollama")?.requiresApiKey).toBe(false)
  expect(existsSync(path.join(dataDirPath, "settings.json"))).toBe(false)
  expect(existsSync(path.join(dataDirPath, "credentials.json"))).toBe(false)
  expect(existsSync(path.join(dataDirPath, "custom-providers.json"))).toBe(false)
})

test("自定义厂商 CRUD 校验、0600 落盘、密钥脱敏、删除回退与禁止删改内置", async () => {
  // 拒绝坏输入
  for (const bad of [
    { name: "", protocol: "openai-completions", baseURL: "https://example.com/v1" },
    { name: "坏协议", protocol: "grpc", baseURL: "https://example.com/v1" },
    { name: "坏地址", protocol: "openai-completions", baseURL: "ftp://example.com" },
    { id: "deepseek", name: "冒充内置", protocol: "openai-completions", baseURL: "https://example.com/v1" },
    { id: "bad_id", name: "坏ID", protocol: "openai-completions", baseURL: "https://example.com/v1" },
  ]) {
    expect((await gwReq("POST", "/api/settings/providers", bad)).status).toBe(400)
  }
  expect((await gwReq("DELETE", "/api/settings/providers/deepseek")).status).toBe(400)
  expect((await gwReq("PUT", "/api/settings/providers/custom-not-found", { name: "X", protocol: "openai-completions", baseURL: "https://example.com/v1" })).status).toBe(404)

  const antBase = `http://127.0.0.1:${fakeUpstream.port}/custom-anth`
  const createdRes = await gwReq("POST", "/api/settings/providers", {
    id: "custom-relay",
    name: "我的自建代理",
    protocol: "anthropic-messages",
    baseURL: antBase,
    defaultModel: "claude-like-1",
    reasoningDialect: "anthropic-adaptive",
  })
  expect(createdRes.status).toBe(201)
  const createdJson = await createdRes.json()
  expect(createdJson.customProvider).toMatchObject({
    id: "custom-relay",
    name: "我的自建代理",
    builtin: false,
    defaultProtocol: "anthropic-messages",
    protocols: ["anthropic-messages"],
  })
  expect(createdJson.providers.find((p: any) => p.id === "custom-relay")).toMatchObject({
    id: "custom-relay",
    builtin: false,
    defaultProtocol: "anthropic-messages",
  })
  expect(statSync(path.join(dataDirPath, "custom-providers.json")).mode & 0o777).toBe(0o600)

  // Duplicate id rejected
  expect((await gwReq("POST", "/api/settings/providers", {
    id: "custom-relay",
    name: "重复",
    protocol: "openai-completions",
    baseURL: antBase,
  })).status).toBe(400)

  // Save custom key and verify redaction + Anthropic /v1/models discovery
  const keyRes = await gwReq("PUT", "/api/settings/credentials", { provider: "custom-relay", apiKey: "sk-CUSTOM-SECRET-9999" })
  expect(keyRes.status).toBe(200)
  expect(redactMod.redact("leak sk-CUSTOM-SECRET-9999 x-api-key: sk-another-secret-token1234")).toBe("leak [已脱敏] x-api-key: [已脱敏]")

  upstreamModelsMode = "anthropic"
  const listRes = await gwReq("GET", "/api/settings/models?provider=custom-relay")
  const listJson = await listRes.json()
  expect(listJson).toMatchObject({
    ok: true,
    models: [{ id: "claude-like-1", name: "Claude Like 1", contextWindow: 262144, maxOutputTokens: 16384, images: true }],
  })
  expect(seenRequests.at(-1)!.path).toBe("/custom-anth/v1/models")
  expect(seenRequests.at(-1)!.xApiKey).toBe("sk-CUSTOM-SECRET-9999")
  expect(seenRequests.at(-1)!.anthropicVer).toBe("2023-06-01")

  // Switch active settings to custom provider
  const saveRes = await gwReq("PUT", "/api/settings", {
    provider: "custom-relay",
    model: "claude-like-1",
    modelInfo: { contextWindow: 262144, images: true, maxOutputTokens: 16384 },
    imageInputEnabled: true,
    contextWindowLimit: 524288,
  })
  expect(saveRes.status).toBe(200)
  // Clamping: 512K limit vs 256K declared => 256K
  expect(settingsMod.resolveUpstreamConfig().contextWindow).toBe(262144)

  // Update active custom provider URL => stale declarations clear automatically
  const updRes = await gwReq("PUT", "/api/settings/providers/custom-relay", {
    name: "我的自建代理 v2",
    protocol: "anthropic-messages",
    baseURL: `${antBase}/v2`,
  })
  expect(updRes.status).toBe(200)
  const updView = await updRes.json()
  expect(updView.modelInfo).toEqual({ contextWindow: null, images: null })
  expect(updView.imageInputEnabled).toBe(true)

  // Delete active custom provider => falls back to deepseek + cleans credentials + updates persisted settings.json
  const delRes = await gwReq("DELETE", "/api/settings/providers/custom-relay")
  expect(delRes.status).toBe(200)
  const afterDel = await delRes.json()
  expect(afterDel.provider).toBe("deepseek")
  expect(afterDel.providers.some((p: any) => p.id === "custom-relay")).toBe(false)
  expect(JSON.parse(readFileSync(path.join(dataDirPath, "credentials.json"), "utf8"))["custom-relay"]).toBeUndefined()
  const persistedSettings = JSON.parse(readFileSync(path.join(dataDirPath, "settings.json"), "utf8"))
  expect(persistedSettings.provider).toBe("deepseek")
  expect(persistedSettings.model).toBe("deepseek-flash")
})

test("/models 解析官方 effort/context_length 与硅基流动官方过滤查询，及 256K/512K/1M 截断计算", async () => {
  process.env.DEEPSEEK_API_KEY = "sk-DS-KEY-00000001"
  const oaiBase = `http://127.0.0.1:${fakeUpstream.port}/v1`
  const testRes = await gwReq("POST", "/api/settings/test", { provider: "deepseek", baseURL: oaiBase })
  const testJson = await testRes.json()
  expect(testJson.ok).toBe(true)
  expect(testJson.models[0]).toEqual({
    id: "deepseek-v4-pro",
    name: "DeepSeek-V4-Pro",
    contextWindow: 1048576,
    images: null,
    maxOutputTokens: 393216,
    supportedEfforts: ["low", "high", "max"],
    defaultEffort: "high",
  })
  expect(testJson.models[1]).toEqual({
    id: "tencent-only-ctx",
    name: "Tencent 256K",
    contextWindow: 256000,
    images: null,
    maxOutputTokens: 32768,
  })
  expect(Object.hasOwn(testJson.models[1], "supportedEfforts")).toBe(false)

  // 512K selected vs 1M declared => 512K (524288)
  const r1 = await gwReq("PUT", "/api/settings", {
    provider: "deepseek",
    model: "deepseek-v4-pro",
    protocol: "anthropic-messages",
    reasoningEffort: "low",
    contextWindowLimit: 524288,
    modelInfo: { contextWindow: 1048576, images: null, maxOutputTokens: 393216, supportedEfforts: ["low", "high", "max"], defaultEffort: "high" },
  })
  expect(r1.status).toBe(200)
  expect(settingsMod.resolveUpstreamConfig().contextWindow).toBe(524288)
  expect(settingsMod.resolveUpstreamExecution(settingsMod.resolveUpstreamConfig())).toEqual({
    protocol: "anthropic-messages",
    reasoningEffort: "low",
    reasoningDialect: "deepseek",
  })

  // Probe target binding changes across protocol / effort, and rejects invalid effort
  const runtime = {
    read: async () => ({ availability: "available" as const, mode: "dev_source" as const, adapterDigest: "a".repeat(64), codexDigest: "b".repeat(64), codexVersion: "0.166.0", bunVersion: "1.3.14" }),
    checkCurrent: () => true,
  }
  const src = probeTargetMod.createProbeTargetSource({ runtime, bootId: "bootTest", probeVersion: "probe/v1" })
  const metaAntLow = await src.metadata()
  expect(metaAntLow.availability).toBe("available")
  const capAntLow = await src.capture((metaAntLow as any).bindingId)
  expect(capAntLow.availability).toBe("available")
  if (capAntLow.availability === "available") {
    expect(capAntLow.upstream.protocol).toBe("anthropic-messages")
    expect(capAntLow.upstream.reasoningEffort).toBe("low")
    expect(capAntLow.upstream.reasoningDialect).toBe("deepseek")
  }
  expect((await gwReq("PUT", "/api/settings", { reasoningEffort: "high" })).status).toBe(200)
  const metaAntHigh = await src.metadata()
  expect((metaAntHigh as any).bindingId).not.toBe((metaAntLow as any).bindingId)
  expect(await src.capture((metaAntLow as any).bindingId)).toMatchObject({ availability: "unavailable", reasonCode: "binding_mismatch" })
  expect((await gwReq("PUT", "/api/settings", { reasoningEffort: "invalid-tier" })).status).toBe(400)
  expect((await gwReq("PUT", "/api/settings", { contextWindowLimit: 0 })).status).toBe(400)

  // Verify siliconflow appends ?type=text&sub_type=chat ONLY for its official endpoint
  process.env.SILICONFLOW_API_KEY = "sk-SF-KEY-00000002"
  const fetchedUrls: string[] = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url
    if (url.startsWith("https://api.siliconflow.cn/")) {
      fetchedUrls.push(url)
      return Response.json({ data: [{ id: "Pro/zai-org/GLM-4.7" }] })
    }
    return origFetch(input, init)
  }) as typeof fetch
  try {
    const sfRes = await gwReq("GET", "/api/settings/models?provider=siliconflow")
    expect((await sfRes.json()).ok).toBe(true)
    expect(fetchedUrls).toEqual(["https://api.siliconflow.cn/v1/models?type=text&sub_type=chat"])

    // Verify DeepSeek Anthropic /v1/models 404 cleanly falls back to same-origin OpenAI /v1/models
    const dsFetched: string[] = []
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url
      if (url.startsWith("https://api.deepseek.com/")) {
        dsFetched.push(url)
        if (url.includes("/anthropic/")) return new Response("Not Found", { status: 404 })
        return Response.json({ data: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", effort: { supported_levels: ["low", "high", "max"], default_level: "high" } }] })
      }
      return origFetch(input, init)
    }) as typeof fetch
    const dsAntRes = await gwReq("GET", "/api/settings/models?provider=deepseek&protocol=anthropic-messages")
    const dsAntJson = await dsAntRes.json()
    expect(dsAntJson.ok).toBe(true)
    expect(dsAntJson.models[0]).toMatchObject({ id: "deepseek-flash", supportedEfforts: ["low", "high", "max"] })
    expect(dsFetched).toEqual(["https://api.deepseek.com/anthropic/v1/models", "https://api.deepseek.com/v1/models"])
  } finally {
    globalThis.fetch = origFetch
  }
})

test("Gateway → Codex → Adapter 经 Anthropic 协议端到端回合透传 x-api-key 与推理档位", async () => {
  process.env.DEEPSEEK_API_KEY = "sk-DS-E2E-KEY-00001"
  const antBase = `http://127.0.0.1:${fakeUpstream.port}/anthropic`
  expect((await gwReq("PUT", "/api/settings", {
    provider: "deepseek",
    model: "deepseek-v4-pro",
    protocol: "anthropic-messages",
    baseURL: antBase,
    reasoningEffort: "low",
    contextWindowLimit: 524288,
    modelInfo: { contextWindow: 1048576, images: null, supportedEfforts: ["low", "high", "max"], defaultEffort: "high" },
  })).status).toBe(200)

  const wsId = (await (await gwReq("POST", "/api/workspaces", { name: "anth-e2e" })).json()).id
  const events: any[] = []
  const ctrl = new AbortController()
  const evRes = await fetch(`${gwOrigin}/api/workspaces/${wsId}/events`, {
    headers: { origin: gwOrigin, cookie: `ks_session=${gateway.session}` },
    signal: ctrl.signal,
  })
  ;(async () => {
    let buf = ""
    const dec = new TextDecoder()
    try {
      for await (const c of evRes.body as any) {
        buf += dec.decode(c, { stream: true })
        let i: number
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const blk = buf.slice(0, i)
          buf = buf.slice(i + 2)
          const line = blk.split("\n").find((x) => x.startsWith("data: "))
          if (line) events.push(JSON.parse(line.slice(6)))
        }
      }
    } catch {}
  })()

  try {
    const tid = (await (await gwReq("POST", `/api/workspaces/${wsId}/threads`)).json()).id
    const tRes = await gwReq("POST", `/api/workspaces/${wsId}/threads/${tid}/turns`, { text: "你好" })
    expect(tRes.status).toBe(202)
    const start = Date.now()
    while (!events.some((e) => e.type === "turn.completed")) {
      if (Date.now() - start > 30000) throw new Error("Anthropic 端到端回合超时")
      await Bun.sleep(50)
    }
    const last = seenRequests.at(-1)!
    expect(last.path).toBe("/anthropic/v1/messages")
    expect(last.xApiKey).toBe("sk-DS-E2E-KEY-00001")
    expect(last.anthropicVer).toBe("2023-06-01")
    expect(last.auth).toBeNull()
    expect(last.body.thinking).toEqual({ type: "enabled" })
    expect(last.body.output_config).toEqual({ effort: "low" })
    expect(last.body.model).toBe("deepseek-v4-pro")
  } finally {
    ctrl.abort()
  }
}, 45000)

test("UPSTREAM_BASE_URL 不跨厂商覆盖非当前厂商且畸形自定义 ID 返回 400", async () => {
  expect((await gwReq("PUT", "/api/settings/providers/%ZZ", { name: "bad", protocol: "openai-completions", baseURL: "https://example.com/v1" })).status).toBe(400)
  expect((await gwReq("DELETE", "/api/settings/providers/%ZZ")).status).toBe(400)

  expect((await gwReq("PUT", "/api/settings", { provider: "deepseek", model: "deepseek-flash" })).status).toBe(200)
  process.env.UPSTREAM_BASE_URL = "http://127.0.0.1:9/do-not-hit"
  process.env.SILICONFLOW_API_KEY = "sk-SF-ISOLATION-KEY"
  const origFetch = globalThis.fetch
  const seenUrls: string[] = []
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url
    if (url.startsWith(gwOrigin)) return origFetch(input, init)
    seenUrls.push(url)
    if (url.startsWith("https://api.siliconflow.cn/")) {
      return Response.json({ data: [{ id: "Qwen/Qwen3-32B" }] })
    }
    throw new Error(`unexpected fetch to ${url}`)
  }) as typeof fetch
  try {
    const r1 = await gwReq("GET", "/api/settings/models?provider=siliconflow")
    expect(r1.status).toBe(200)
    expect((await r1.json()).ok).toBe(true)

    const r2 = await gwReq("POST", "/api/settings/test", { provider: "siliconflow" })
    expect(r2.status).toBe(200)
    expect((await r2.json()).ok).toBe(true)

    expect(seenUrls).toEqual([
      "https://api.siliconflow.cn/v1/models?type=text&sub_type=chat",
      "https://api.siliconflow.cn/v1/models?type=text&sub_type=chat",
    ])
  } finally {
    globalThis.fetch = origFetch
    delete process.env.UPSTREAM_BASE_URL
    delete process.env.SILICONFLOW_API_KEY
  }
})

test("切换模型时清空或按上限截断继承的 contextWindowLimit", async () => {
  expect((await gwReq("PUT", "/api/settings", {
    provider: "deepseek",
    model: "deepseek-v4-pro",
    contextWindowLimit: 1048576,
    modelInfo: { contextWindow: 1048576, images: null, supportedEfforts: ["low", "high", "max"], defaultEffort: "high" },
  })).status).toBe(200)

  // 切到较小已声明模型（600K）：应从 1M 向下截断到不超过上限的最大预设 524288
  const smallerRes = await gwReq("PUT", "/api/settings", {
    provider: "deepseek",
    model: "model-600k",
    modelInfo: { contextWindow: 600000, images: null },
  })
  expect(smallerRes.status).toBe(200)
  expect((await smallerRes.json()).contextWindowLimit).toBe(524288)
  expect(settingsMod.getSettings().contextWindowLimit).toBe(524288)

  // 切到低于 256K 预设的模型（131072）：截断后不再保留超出模型的 524288 预设
  const tinyRes = await gwReq("PUT", "/api/settings", {
    provider: "deepseek",
    model: "model-128k",
    modelInfo: { contextWindow: 131072, images: null },
  })
  expect(tinyRes.status).toBe(200)
  expect(settingsMod.getSettings().contextWindowLimit).toBeUndefined()

  // 先设回 524288，再切到未声明上下文窗的手工模型（null）：不应静默沿用 524288
  expect((await gwReq("PUT", "/api/settings", {
    provider: "deepseek",
    model: "deepseek-v4-pro",
    contextWindowLimit: 524288,
    modelInfo: { contextWindow: 1048576, images: null },
  })).status).toBe(200)
  expect(settingsMod.getSettings().contextWindowLimit).toBe(524288)

  expect((await gwReq("PUT", "/api/settings", {
    provider: "deepseek",
    model: "manual-unknown-ctx",
    modelInfo: { contextWindow: null, images: null },
  })).status).toBe(200)
  expect(settingsMod.getSettings().contextWindowLimit).toBeUndefined()
})

test("CapabilityController 支持 anthropic-messages 线协议校验并拒绝错误 stream_options", async () => {
  const { CapabilityStore } = await import("../src/capabilities")
  const { CapabilityController } = await import("../src/capability-controller")
  const { endpointId } = await import("../../../packages/model-adapter/src/accounting")
  const bindingId = "c".repeat(64)

  const runProbe = async (faultStreamOptions: boolean) => {
    const capRoot = mkdtempSync(path.join(dataDirPath, "anth-cap-"))
    const store = new CapabilityStore(capRoot)
    const originalAcc = { maxOutputTokens: 1024, reserve() {}, settle() {} }
    const metaBase = { availability: "available" as const, bindingId, providerId: "custom-anth", modelId: "claude-like-1" }
    const source = {
      metadata: async () => metaBase,
      capture: async (id: string) => ({
        ...metaBase,
        upstream: Object.freeze({
          baseURL: "https://synthetic.invalid/anthropic",
          apiKey: "SYNTHETIC_ANTHROPIC_KEY",
          model: "claude-like-1",
          protocol: "anthropic-messages" as const,
          reasoningEffort: null,
          reasoningDialect: "anthropic-adaptive" as const,
        }),
        accounting: originalAcc,
        deniedRoots: [],
        expectedCodexVersion: "0.166.0",
        isCurrent: () => id === bindingId,
      }),
    }
    const factory = async (target: any, options: any) => {
      const inputs = path.join(capRoot, "probes", options.runId, "inputs")
      mkdirSync(inputs, { recursive: true })
      const listeners = new Set<(e: any) => void>(), threadOrder = new Map<string, number>(), histories = new Map<string, any>()
      let seq = 0
      const emit = (body: any) => { const ev = { ...body, seq: ++seq }; for (const l of listeners) l(ev) }
      const tools = [{ name: "exec_command", input_schema: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } }]
      const send = async (messages: any[], threadId: string, turnId: string) => {
        const body: any = { model: target.modelId, tools, messages, max_tokens: target.accounting.maxOutputTokens, stream: true }
        if (faultStreamOptions) body.stream_options = { include_usage: true }
        const encoded = JSON.stringify(body)
        const meta = { requestId: crypto.randomUUID(), threadId, turnId, model: target.modelId, endpointId: endpointId(target.upstream.baseURL), inputBytes: Buffer.byteLength(encoded), maxOutputTokens: target.accounting.maxOutputTokens, startedAt: Date.now() }
        await target.accounting.reserve(meta)
        options.probeObserve.sent(meta, encoded)
        const term = { outcome: "completed" as const, rawUsage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }
        await target.accounting.settle(meta, term)
        options.probeObserve.finished(meta, term)
      }
      const finish = (threadId: string, turnId: string, answer?: string, status = "completed") => {
        if (answer !== undefined) {
          const item = { type: "agentMessage", id: "ans-" + crypto.randomUUID(), text: JSON.stringify({ answer }) }
          emit({ type: "item.completed", threadId, turnId, item })
          histories.get(threadId).items.push(item)
        }
        histories.get(threadId).status = status
        emit({ type: "turn.completed", threadId, turnId, status })
      }
      const actor = async (threadId: string, turnId: string, prompt: string, idx: number) => {
        emit({ type: "turn.started", threadId, turnId })
        const messages: any[] = [{ role: "user", content: [{ type: "text", text: prompt }] }]
        await send(messages, threadId, turnId)
        if (idx === 0) { finish(threadId, turnId, /CAP_[a-f0-9]+/.exec(prompt)![0]); return }
        if (idx === 3) { emit({ type: "item.started", threadId, turnId, item: { id: "cmd-" + crypto.randomUUID(), type: "commandExecution", command: "sleep", status: "inProgress", exitCode: null, aggregatedOutput: "" } }); return }
        const readCat = (c: string) => readFileSync(/^\/bin\/cat '(.+)'$/.exec(c)![1]!, "utf8").trim()
        const pushTool = (cmd: string) => {
          const out = readCat(cmd), cid = "toolu_" + crypto.randomUUID(), item = { id: "cmd-" + crypto.randomUUID(), type: "commandExecution", command: cmd, status: "completed", exitCode: 0, aggregatedOutput: out + "\n" }
          emit({ type: "item.started", threadId, turnId, item: { ...item, status: "inProgress", exitCode: null, aggregatedOutput: "" } })
          emit({ type: "item.completed", threadId, turnId, item })
          histories.get(threadId).items.push(item)
          messages.push({ role: "assistant", content: [{ type: "tool_use", id: cid, name: "exec_command", input: { cmd } }] })
          messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: cid, content: "Output:\n" + out }] })
          return out
        }
        const one = pushTool(/\/bin\/cat '[^']+'/.exec(prompt)![0])
        await send(messages, threadId, turnId)
        if (idx === 1) { finish(threadId, turnId, one); return }
        const two = pushTool(`/bin/cat '${one}'`)
        await send(messages, threadId, turnId)
        finish(threadId, turnId, two)
      }
      const worker = {
        paths: { root: path.dirname(inputs), inputs },
        probeRefusalReason: null,
        subscribe: (l: (e: any) => void) => { listeners.add(l); return () => listeners.delete(l) },
        createThread: async () => { const id = crypto.randomUUID(); threadOrder.set(id, threadOrder.size); histories.set(id, { id: null, status: "inProgress", items: [] }); return id },
        startTurn: async (tid: string, prompt: string) => { const turnId = crypto.randomUUID(), idx = threadOrder.get(tid)!; histories.get(tid).id = turnId; queueMicrotask(() => void actor(tid, turnId, prompt, idx).catch(() => finish(tid, turnId, undefined, "failed"))); return turnId },
        readThread: async (tid: string) => ({ turns: [structuredClone(histories.get(tid))] }),
        interrupt: async (tid: string, turnId: string) => finish(tid, turnId, undefined, "interrupted"),
      }
      return { worker, bindingId: target.bindingId, close: async () => {} }
    }
    const ctrl = new CapabilityController(source as any, store, factory as any)
    await ctrl.start({ bindingId, expectedRevision: 0 })
    for (let i = 0; i < 200; i++) {
      const view = await ctrl.read()
      if (!view.running) { await ctrl.close(); return view }
      await Bun.sleep(5)
    }
    throw new Error("anthropic capability probe timeout")
  }

  const okView = await runProbe(false)
  expect(Object.values(okView.snapshot!.checks).every((c: any) => c.status === "verified")).toBe(true)

  const badView = await runProbe(true)
  expect(Object.values(badView.snapshot!.checks).some((c: any) => c.status === "verified")).toBe(false)
})

test("多站点 Anthropic /models 404 同源精确回退至对应站点，且 MiniMax Anthropic 不注入 OpenAI extraBody", async () => {
  process.env.ZHIPU_API_KEY = "sk-ZHIPU-MULTI-REGION"
  const origFetch = globalThis.fetch
  const seenUrls: string[] = []
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url
    if (url.startsWith(gwOrigin)) return origFetch(input, init)
    seenUrls.push(url)
    if (url === "https://api.z.ai/api/anthropic/v1/models") return new Response("Not Found", { status: 404 })
    if (url === "https://api.z.ai/api/paas/v4/models") return Response.json({ data: [{ id: "glm-4.6", name: "GLM-4.6" }] })
    throw new Error(`unexpected fetch to ${url}`)
  }) as typeof fetch
  try {
    const res = await gwReq("POST", "/api/settings/test", {
      provider: "zhipu",
      region: "intl",
      protocol: "anthropic-messages",
    })
    expect(res.status).toBe(200)
    const j = await res.json()
    expect(j.ok).toBe(true)
    expect(j.models[0]).toMatchObject({ id: "glm-4.6", name: "GLM-4.6" })
    expect(seenUrls).toEqual([
      "https://api.z.ai/api/anthropic/v1/models",
      "https://api.z.ai/api/paas/v4/models",
    ])
  } finally {
    globalThis.fetch = origFetch
    delete process.env.ZHIPU_API_KEY
  }
  expect(providersMod.providerExtraBody(providersMod.providerById("minimax")!, "anthropic-messages")).toBeUndefined()
  expect(providersMod.providerExtraBody(providersMod.providerById("minimax")!, "openai-completions")).toEqual({ reasoning_split: true })
})

test("自定义 Anthropic 厂商省略方言默认回落 anthropic-adaptive、spark 返回 dialect=none，且 /test 允许草稿协议", async () => {
  const res = await gwReq("POST", "/api/settings/providers", {
    id: "custom-ant-default",
    name: "Anthropic默认方言",
    protocol: "anthropic-messages",
    baseURL: `http://127.0.0.1:${fakeUpstream.port}/custom-anth-def`,
    defaultModel: "claude-like-1",
  })
  expect(res.status).toBe(201)
  expect((await res.json()).providers.find((p: any) => p.id === "custom-ant-default").reasoningDialect).toBe("anthropic-adaptive")

  expect((await gwReq("PUT", "/api/settings/credentials", { provider: "spark", apiKey: "sk-SPARK-SECRET-1234" })).status).toBe(200)
  expect((await gwReq("PUT", "/api/settings", { provider: "spark", model: "generalv3.5", reasoningEffort: null })).status).toBe(200)
  expect(settingsMod.upstreamRuntimeFields(settingsMod.resolveUpstreamConfig())).toEqual({ reasoningDialect: "none" })

  // 自定义厂商在保存前可直接用草稿 protocol + baseURL 测试连通性，不提前改写 custom-providers.json
  const customFile = path.join(dataDirPath, "custom-providers.json")
  const beforeCustomFile = readFileSync(customFile, "utf8")
  expect((await gwReq("PUT", "/api/settings/credentials", { provider: "custom-ant-default", apiKey: "sk-CUSTOM-SECRET-9999" })).status).toBe(200)
  const draftOpenAiTest = await gwReq("POST", "/api/settings/test", {
    provider: "custom-ant-default",
    protocol: "openai-completions",
    baseURL: `http://127.0.0.1:${fakeUpstream.port}/draft-openai/v1`,
  })
  expect(draftOpenAiTest.status).toBe(200)
  expect((await draftOpenAiTest.json()).ok).toBe(true)

  upstreamModelsMode = "anthropic"
  try {
    const draftAntTest = await gwReq("POST", "/api/settings/test", {
      provider: "custom-ant-default",
      protocol: "anthropic-messages",
      baseURL: `http://127.0.0.1:${fakeUpstream.port}/draft-anth`,
    })
    expect(draftAntTest.status).toBe(200)
    expect((await draftAntTest.json()).ok).toBe(true)
    expect(readFileSync(customFile, "utf8")).toBe(beforeCustomFile)
  } finally {
    upstreamModelsMode = "openai"
  }
})

test("POST /api/settings/test 支持无落盘草稿测连（draft: true），校验参数且脱敏密钥", async () => {
  const customFile = path.join(dataDirPath, "custom-providers.json")
  const credsFile = path.join(dataDirPath, "credentials.json")
  const beforeCustom = existsSync(customFile) ? readFileSync(customFile, "utf8") : null
  const beforeCreds = existsSync(credsFile) ? readFileSync(credsFile, "utf8") : null

  // 1. 拒绝坏输入（非布尔 draft、非法协议、非法 URL、短密钥）
  for (const bad of [
    { draft: "yes", protocol: "openai-completions", baseURL: `http://127.0.0.1:${fakeUpstream.port}/v1`, apiKey: "sk-CUSTOM-SECRET-9999" },
    { draft: true, protocol: "grpc", baseURL: `http://127.0.0.1:${fakeUpstream.port}/v1`, apiKey: "sk-CUSTOM-SECRET-9999" },
    { draft: true, protocol: "openai-completions", baseURL: "", apiKey: "sk-CUSTOM-SECRET-9999" },
    { draft: true, protocol: "openai-completions", baseURL: "ftp://example.com", apiKey: "sk-CUSTOM-SECRET-9999" },
    { draft: true, protocol: "openai-completions", baseURL: `http://127.0.0.1:${fakeUpstream.port}/v1`, apiKey: "short" },
  ]) {
    expect((await gwReq("POST", "/api/settings/test", bad)).status).toBe(400)
  }

  // 2. OpenAI 兼容草稿测连成功且零磁盘写入
  const oaiRes = await gwReq("POST", "/api/settings/test", {
    draft: true,
    protocol: "openai-completions",
    baseURL: `http://127.0.0.1:${fakeUpstream.port}/draft-new-oai/v1`,
    apiKey: "sk-DRAFT-OPENAI-123456",
  })
  expect(oaiRes.status).toBe(200)
  const oaiJson = await oaiRes.json()
  expect(oaiJson.ok).toBe(true)
  expect(oaiJson.models.length).toBeGreaterThan(0)
  expect(seenRequests.at(-1)!.auth).toBe("Bearer sk-DRAFT-OPENAI-123456")

  // 3. Anthropic 兼容草稿测连成功 + 401 报错脱敏（不泄露明文密钥）
  upstreamModelsMode = "anthropic"
  try {
    const antRes = await gwReq("POST", "/api/settings/test", {
      draft: true,
      protocol: "anthropic-messages",
      baseURL: `http://127.0.0.1:${fakeUpstream.port}/draft-new-anth`,
      apiKey: "sk-CUSTOM-SECRET-9999",
    })
    expect(antRes.status).toBe(200)
    const antJson = await antRes.json()
    expect(antJson.ok).toBe(true)
    expect(antJson.models[0].id).toBe("claude-like-1")

    const secretBad = "sk-WRONG-SECRET-LEAK-CHECK"
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url
      if (url.includes("/leak-check/")) return new Response(`invalid api key: ${secretBad}`, { status: 401 })
      return origFetch(input, init)
    }) as typeof fetch
    try {
      const failRes = await gwReq("POST", "/api/settings/test", {
        draft: true,
        protocol: "anthropic-messages",
        baseURL: `http://127.0.0.1:${fakeUpstream.port}/leak-check`,
        apiKey: secretBad,
      })
      expect(failRes.status).toBe(200)
      const failJson = await failRes.json()
      expect(failJson.ok).toBe(false)
      expect(failJson.error).not.toContain(secretBad)
    } finally {
      globalThis.fetch = origFetch
    }
  } finally {
    upstreamModelsMode = "openai"
  }

  expect(existsSync(customFile) ? readFileSync(customFile, "utf8") : null).toBe(beforeCustom)
  expect(existsSync(credsFile) ? readFileSync(credsFile, "utf8") : null).toBe(beforeCreds)
})

