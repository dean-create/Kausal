// 列表读取只返回声明；错误配置在研究前拒绝，不写坏设置。
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../.."), data = mkdtempSync(path.join(root, ".cache/model-declarations-"))
const names = ["KILLSTATA_DATA_DIR", "DEEPSEEK_API_KEY", "UPSTREAM_BASE_URL", "KILLSTATA_MODEL", "KILLSTATA_MODEL_CONTEXT", "KILLSTATA_MODEL_IMAGES"]
const original = new Map(names.map((name) => [name, process.env[name]]))
for (const name of names) delete process.env[name]
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "synthetic-declaration-key"
let declarations: unknown = [], chats = 0, modelRequests = 0
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) { if (!new URL(req.url).pathname.endsWith("/models")) { chats++; return new Response("unexpected model call", { status: 400 }) }; modelRequests++; return Response.json({ data: declarations }) } })
const baseURL = `http://127.0.0.1:${upstream.port}/v1`
process.env.UPSTREAM_BASE_URL = baseURL
const { startGateway } = await import("../src/http")
const gateway = startGateway({ port: 0 }), origin = `http://127.0.0.1:${gateway.server.port}`
const request = (method: string, p: string, body?: unknown) => fetch(origin + p, { method, headers: { origin, cookie: `ks_session=${gateway.session}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
afterAll(() => { gateway.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true }); for (const [name, value] of original) { if (value === undefined) delete process.env[name]; else process.env[name] = value } })

test("冷配置只说明未知声明，默认支持发送图片，无模型聊天", async () => {
  const response = await request("GET", "/api/settings"), view = await response.json()
  expect(response.status).toBe(200); expect(view.modelInfo).toEqual({ contextWindow: null, images: null }); expect(view.imageInputEnabled).toBe(true)
  expect(chats).toBe(0); expect(JSON.stringify(view)).not.toContain("synthetic-declaration-key")
})
test("models200不将缺失/坏声明补成容量或图片支持", async () => {
  declarations = [{ id: "missing" }, { id: "bad", context_window: "32768", input_modalities: "image" }, { id: "known", context_window: 32768, input_modalities: ["text"] }]
  const response = await request("POST", "/api/settings/test", { provider: "deepseek", baseURL }), result = await response.json()
  expect(response.status).toBe(200); expect(result.ok).toBe(true)
  expect(result.models[0]).toMatchObject({ id: "missing", contextWindow: null, images: null })
  expect(result.models[1]).toMatchObject({ id: "bad", contextWindow: null, images: null })
  expect(result.models[2]).toMatchObject({ id: "known", contextWindow: 32768, images: false })
  expect(chats).toBe(0); expect(JSON.stringify(result)).not.toContain("synthetic-declaration-key")
})
test("非法声明/运行开关为400且设置原字节不变，合法unknown可保存", async () => {
  const good = { provider: "deepseek", model: "manual-model", baseURL, modelInfo: { contextWindow: null, images: null }, imageInputEnabled: false }
  expect((await request("PUT", "/api/settings", good)).status).toBe(200)
  const before = readFileSync(path.join(data, "settings.json"))
  for (const patch of [{ modelInfo: { contextWindow: -1, images: null } }, { modelInfo: { contextWindow: true, images: null } }, { modelInfo: { contextWindow: 1.5, images: null } }, { modelInfo: { contextWindow: null, images: "true" } }, { imageInputEnabled: "true" }, { model: "" }, { baseURL: "not-a-url" }]) {
    expect((await request("PUT", "/api/settings", { ...good, ...patch })).status).toBe(400)
    expect(readFileSync(path.join(data, "settings.json"))).toEqual(before)
  }
  expect(chats).toBe(0)
})
test("显式清空自定义地址能返回站点默认值，不被undefined补丁吞掉", async () => {
  const good = { provider: "deepseek", model: "manual-model", baseURL, modelInfo: { contextWindow: null, images: null }, imageInputEnabled: false }
  expect((await request("PUT", "/api/settings", good)).status).toBe(200)
  const cleared = await request("PUT", "/api/settings", { ...good, baseURL: "" })
  expect(cleared.status).toBe(200); expect((await cleared.json()).baseURL).toBeUndefined(); expect(chats).toBe(0)
})
test("坏模型标识拒绝为格式失败，不创造undefined模型", async () => {
  declarations = [{ id: null }, { id: "bad\nmodel" }]
  const result = await (await request("POST", "/api/settings/test", { provider: "deepseek", baseURL })).json()
  expect(result.ok).toBe(false); expect(result.models).toBeUndefined(); expect(chats).toBe(0)
})
test("清空地址后读取所选站点列表，不沿用已保存的自定义地址", async () => {
  const { providerById } = await import("../src/providers"), region = providerById("deepseek")!.regions[0]!
  const oldRegion = region.baseURL, oldOverride = process.env.UPSTREAM_BASE_URL
  const custom = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ data: [{ id: "saved-custom" }] }) })
  region.baseURL = baseURL; delete process.env.UPSTREAM_BASE_URL; declarations = [{ id: "selected-default" }]
  try {
    expect((await request("PUT", "/api/settings", { provider: "deepseek", model: "manual-model", baseURL: `http://127.0.0.1:${custom.port}/v1` })).status).toBe(200)
    const result = await (await request("POST", "/api/settings/test", { provider: "deepseek", region: region.id, baseURL: "" })).json()
    expect(result.ok).toBe(true); expect(result.models[0].id).toBe("selected-default"); expect(chats).toBe(0)
  } finally { region.baseURL = oldRegion; if (oldOverride === undefined) delete process.env.UPSTREAM_BASE_URL; else process.env.UPSTREAM_BASE_URL = oldOverride; custom.stop(true) }
})
test("缺失列表不是成功的空列表，明确空数组仍可读取", async () => {
  declarations = null
  const missing = await (await request("POST", "/api/settings/test", { provider: "deepseek", baseURL })).json()
  expect(missing.ok).toBe(false)
  declarations = []
  const empty = await (await request("POST", "/api/settings/test", { provider: "deepseek", baseURL })).json()
  expect(empty).toMatchObject({ ok: true, models: [] }); expect(chats).toBe(0)
})

test("GET /api/settings/models 拉取并缓存显示名，/api/health 同步带出 modelName 且换密钥失效", async () => {
  process.env.DEEPSEEK_API_KEY = "synthetic-models-cache-key"
  try {
    expect((await request("PUT", "/api/settings", { provider: "deepseek", model: "deepseek-flash", baseURL })).status).toBe(200)
    declarations = [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576, input_modalities: ["text", "image"] }, { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", input_modalities: ["text"] }]
    const beforeCalls = modelRequests
    const first = await (await request("GET", "/api/settings/models")).json()
    expect(first).toMatchObject({ ok: true, models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash" }, { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro" }] })
    expect(modelRequests).toBe(beforeCalls + 1)

    const second = await (await request("GET", "/api/settings/models")).json()
    expect(second.ok).toBe(true)
    expect(modelRequests).toBe(beforeCalls + 1) // 命中内存缓存

    const health = await (await request("GET", "/api/health")).json()
    expect(health).toMatchObject({ model: "deepseek-flash", modelName: "DeepSeek-V4.1-Flash", modelConfigured: true, contextWindow: 1048576 })
    expect(JSON.stringify(first)).not.toContain("synthetic-models-cache-key")

    // 更换 env 密钥后，重新读取列表应跳过旧密钥缓存
    process.env.DEEPSEEK_API_KEY = "synthetic-rotated-key"
    declarations = [{ id: "deepseek-flash", name: "DeepSeek-V4.2-Flash" }]
    const rotated = await (await request("GET", "/api/settings/models")).json()
    expect(rotated.models[0].name).toBe("DeepSeek-V4.2-Flash")
    expect(modelRequests).toBe(beforeCalls + 2)
  } finally {
    process.env.DEEPSEEK_API_KEY = "synthetic-declaration-key"
  }
})

test("GET /api/settings/models 拒绝带首尾空白的 ID 并清洗显示名，PUT /api/settings/credentials 畸形 JSON 返回 400", async () => {
  const badCred = await fetch(origin + "/api/settings/credentials", {
    method: "PUT",
    headers: { origin, cookie: `ks_session=${gateway.session}`, "content-type": "application/json" },
    body: "{not-json",
  })
  expect(badCred.status).toBe(400)

  process.env.DEEPSEEK_API_KEY = "synthetic-clean-name-key"
  try {
    expect((await request("PUT", "/api/settings", { provider: "deepseek", model: "deepseek-flash", baseURL })).status).toBe(200)
    declarations = [{ id: "  padded-id  ", name: "Bad" }]
    const badList = await (await request("GET", "/api/settings/models")).json()
    expect(badList).toMatchObject({ ok: false, error: "模型列表格式无效" })

    declarations = [{ id: "deepseek-flash", name: "  DeepSeek V4.1  " }, { id: "plain-id", name: "bad\nname" }]
    const cleaned = await (await request("GET", "/api/settings/models")).json()
    expect(cleaned).toMatchObject({
      ok: true,
      models: [
        { id: "deepseek-flash", name: "DeepSeek V4.1" },
        { id: "plain-id", name: "plain-id" },
      ],
    })
  } finally {
    process.env.DEEPSEEK_API_KEY = "synthetic-declaration-key"
  }
})

test("GET /api/settings/models?provider=<id> 支持按厂商查询与缓存，并拒绝未知厂商", async () => {
  const unknown = await request("GET", "/api/settings/models?provider=unknown")
  expect(unknown.status).toBe(400)

  const unconfigured = await (await request("GET", "/api/settings/models?provider=moonshot")).json()
  expect(unconfigured).toMatchObject({ ok: false, error: "尚未配置该厂商的密钥" })

  process.env.DEEPSEEK_API_KEY = "synthetic-provider-query-key"
  try {
    expect((await request("PUT", "/api/settings", { provider: "deepseek", model: "deepseek-flash", baseURL })).status).toBe(200)
    declarations = [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }]
    const beforeCalls = modelRequests
    const first = await (await request("GET", "/api/settings/models?provider=deepseek")).json()
    expect(first).toMatchObject({ ok: true, models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash" }] })
    expect(modelRequests).toBe(beforeCalls + 1)

    const cached = await (await request("GET", "/api/settings/models?provider=deepseek")).json()
    expect(cached.ok).toBe(true)
    expect(modelRequests).toBe(beforeCalls + 1)
    expect(JSON.stringify(first)).not.toContain("synthetic-provider-query-key")
  } finally {
    process.env.DEEPSEEK_API_KEY = "synthetic-declaration-key"
  }
})
