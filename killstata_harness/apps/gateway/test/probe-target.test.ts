import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import * as settings from "../src/settings"
import { providers, providerById } from "../src/providers"
import { createProbeTargetSource } from "../src/probe-target"
import type { RuntimeIdentity } from "../src/runtime-identity"
import type { GatewayExperiment } from "../src/gateway-experiment"
import type { GatewayExperiment as OriginalExport } from "../src/http"
import { endpointId } from "../../../packages/model-adapter/src/accounting"
import { toChatRequest } from "../../../packages/model-adapter/src/translate"

const ROOT = path.resolve(import.meta.dir, "../../.."), SECRET = "synthetic-target-key-A", OTHER = "synthetic-target-key-B"
const ENV = ["KILLSTATA_DATA_DIR", "KILLSTATA_MODEL", "KILLSTATA_MODEL_CONTEXT", "KILLSTATA_MODEL_IMAGES", "UPSTREAM_BASE_URL", ...providers.flatMap(p => p.envKeys)]
let saved: Record<string, string | undefined>, directory: string, bodyDescriptor: PropertyDescriptor | undefined, maxField: string
beforeEach(() => {
  saved = Object.fromEntries(ENV.map(k => [k, process.env[k]])); for (const k of ENV) delete process.env[k]
  directory = fs.mkdtempSync(path.join(ROOT, ".cache/probe-target-")); process.env.KILLSTATA_DATA_DIR = directory
  settings.saveSettings({ provider: "deepseek", model: "Model-A", baseURL: "http://127.0.0.1:9/v1?tenant=A", imageInputEnabled: false }); settings.saveApiKey("deepseek", SECRET)
  const p = providerById("deepseek")!; bodyDescriptor = Object.getOwnPropertyDescriptor(p, "extraBody"); maxField = p.maxTokensField
})
afterEach(() => {
  mock.restore(); const p = providerById("deepseek")!
  if (bodyDescriptor) Object.defineProperty(p, "extraBody", bodyDescriptor); else delete p.extraBody
  p.maxTokensField = maxField as typeof p.maxTokensField
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
})
function runtime() {
  const facts: Extract<RuntimeIdentity, { availability: "available" }> = { availability: "available", mode: "dev_source", adapterDigest: "a".repeat(64), codexDigest: "b".repeat(64), codexVersion: "0.166.0", bunVersion: "1.3.14" }
  const state = { current: true, facts }
  return { state, read: async (): Promise<RuntimeIdentity> => structuredClone(state.facts), checkCurrent: () => state.current }
}
function normal(r = runtime(), bootId = "bootA", probeVersion = "probe/v1") { return { r, source: createProbeTargetSource({ runtime: r, bootId, probeVersion }) } }
async function ready(source: ReturnType<typeof createProbeTargetSource>) { const info = await source.metadata(); expect(info.availability).toBe("available"); if (info.availability !== "available") throw Error("expected ready fixture"); return info }
async function captured(source: ReturnType<typeof createProbeTargetSource>) { const info = await ready(source), target = await source.capture(info.bindingId); expect(target.availability).toBe("available"); if (target.availability !== "available") throw Error("expected captured fixture"); return target }
function experiment() {
  const accounting = { maxOutputTokens: 32, reserve() {}, settle() {} }
  const exp: OriginalExport = { accounting, upstream: { baseURL: "http://127.0.0.1:8/v1?approved=A", apiKey: OTHER, model: "Approved-Model", extraBody: { z: 1, a: { beta: 2, alpha: 3 } } }, controlDir: "/synthetic-approved-control" }
  const typed: GatewayExperiment = exp
  return { exp: typed, accounting }
}

test("normal metadata只用无key config/info，有限字段不泄key/URL/gen", async () => {
  const { source } = normal(), captureSpy = spyOn(settings, "captureProbeCredential"), normalKey = spyOn(settings, "apiKeyFor"), oldResolve = spyOn(settings, "resolveUpstream"), config = spyOn(settings, "resolveUpstreamConfig"), info = spyOn(settings, "probeCredentialInfo")
  const meta = await ready(source)
  expect(Object.keys(meta).sort()).toEqual(["availability", "bindingId", "modelId", "providerId"])
  expect(meta.bindingId).toMatch(/^[a-f0-9]{64}$/); expect(meta).toMatchObject({ providerId: "deepseek", modelId: "Model-A" })
  expect(JSON.stringify(meta)).not.toContain(SECRET); expect(JSON.stringify(meta)).not.toContain("http://"); expect(meta).not.toHaveProperty("generation")
  expect(captureSpy).not.toHaveBeenCalled(); expect(normalKey).not.toHaveBeenCalled(); expect(oldResolve).not.toHaveBeenCalled(); expect(config).toHaveBeenCalled(); expect(info).toHaveBeenCalled()
})
test("wrong binding和Runtime坏时都不显式捕获key", async () => {
  const { source, r } = normal(), meta = await ready(source), secret = spyOn(settings, "captureProbeCredential")
  expect((await source.capture("0".repeat(64))).availability).toBe("unavailable"); expect((await source.capture("bad")).availability).toBe("unavailable")
  r.state.current = false; expect((await source.capture(meta.bindingId)).availability).toBe("unavailable"); expect(secret).not.toHaveBeenCalled()
})
test("explicit capture持有冻结Upstream/预期版本，普通wire与原配置完全相同", async () => {
  const p = providerById("deepseek")!; p.extraBody = { z: 1, a: { beta: 2, alpha: 3 } }
  const { source } = normal(), secret = spyOn(settings, "captureProbeCredential"), target = await captured(source)
  expect(secret).toHaveBeenCalledTimes(1); expect(target.upstream.apiKey).toBe(SECRET); expect(target.expectedCodexVersion).toBe("0.166.0"); expect(target.deniedRoots).toEqual([])
  expect(target.isCurrent()).toBe(true); expect(Object.isFrozen(target.upstream)).toBe(true); expect(Object.isFrozen(target.upstream.extraBody)).toBe(true)
  expect(Object.keys(target.upstream.extraBody!)).toEqual(["z", "a"]); expect(Object.keys((target.upstream.extraBody as any).a)).toEqual(["beta", "alpha"])
  expect(() => { (target.upstream.extraBody as any).a.beta = 99 }).toThrow()
  const u = settings.resolveUpstream(), original = { baseURL: u.baseURL, apiKey: u.apiKey, model: u.settings.model, imageInput: u.images, maxTokensField: u.provider.maxTokensField, extraBody: u.provider.extraBody, ...settings.upstreamRuntimeFields(u) }
  expect(Object.keys(target.upstream)).toEqual(Object.keys(original)); expect(target.upstream).toEqual(original)
  expect(JSON.stringify(toChatRequest({ input: [], max_output_tokens: 7 }, target.upstream).chat)).toBe(JSON.stringify(toChatRequest({ input: [], max_output_tokens: 7 }, original).chat))
})
test("query不能用budget endpointId抹掉，原endpoint和model精确绑定", async () => {
  const { source } = normal(), a = await ready(source)
  expect(endpointId("http://127.0.0.1:9/v1?tenant=A")).toBe(endpointId("http://127.0.0.1:9/v1?tenant=B"))
  settings.saveSettings({ baseURL: "http://127.0.0.1:9/v1?tenant=B" }); const b = await ready(source); expect(b.bindingId).not.toBe(a.bindingId)
  settings.saveSettings({ model: "model-a" }); expect((await ready(source)).bindingId).not.toBe(b.bindingId)
  const target = await captured(source); expect(target.upstream.baseURL).toBe("http://127.0.0.1:9/v1?tenant=B")
})
test("protocol/image/extraBody改变binding，canonical只忽略对象键顺序", async () => {
  const { source } = normal(), p = providerById("deepseek")!, a = await ready(source)
  p.maxTokensField = "max_completion_tokens"; const b = await ready(source); expect(b.bindingId).not.toBe(a.bindingId)
  process.env.KILLSTATA_MODEL_IMAGES = "true"; const c = await ready(source); expect(c.bindingId).not.toBe(b.bindingId)
  p.extraBody = { beta: 2, alpha: { y: 4, x: 3 } }; const d = await ready(source); expect(d.bindingId).not.toBe(c.bindingId)
  p.extraBody = { alpha: { x: 3, y: 4 }, beta: 2 }; expect((await ready(source)).bindingId).toBe(d.bindingId)
})
test("全部Runtime事实和probeVersion进入binding", async () => {
  const first = await ready(normal().source)
  for (const [key, value] of [["mode", "release_bundle"], ["adapterDigest", "c".repeat(64)], ["codexDigest", "d".repeat(64)], ["codexVersion", "0.167.0"], ["bunVersion", "1.3.15"]]) {
    const r = runtime(); (r.state.facts as any)[key!] = value; expect((await ready(normal(r).source)).bindingId).not.toBe(first.bindingId)
  }
  expect((await ready(normal(runtime(), "bootA", "probe/v2").source)).bindingId).not.toBe(first.bindingId)
})
test("normal文件代次/route/runtime观察变化后旧capture粘性false", async () => {
  for (const change of ["route", "credential", "runtime"] as const) {
    settings.saveSettings({ model: "Model-A" }); settings.saveApiKey("deepseek", SECRET)
    const { source, r } = normal(), target = await captured(source)
    if (change === "route") settings.saveSettings({ model: "Model-B" })
    if (change === "credential") settings.saveApiKey("deepseek", OTHER)
    if (change === "runtime") r.state.current = false
    expect(target.isCurrent()).toBe(false)
    settings.saveSettings({ model: "Model-A" }); settings.saveApiKey("deepseek", SECRET); r.state.current = true
    expect(target.isCurrent()).toBe(false)
  }
})
test("metadata hash不含key；env同boot换值不宣称代次变化", async () => {
  process.env.DEEPSEEK_API_KEY = SECRET
  const { source } = normal(), a = await ready(source)
  process.env.DEEPSEEK_API_KEY = OTHER
  expect((await ready(source)).bindingId).toBe(a.bindingId); expect((await captured(source)).upstream.apiKey).toBe(OTHER)
})
test("metadata后capture途中credential/config/runtime失配丢弃key", async () => {
  const { source } = normal(), meta = await ready(source), original = settings.captureProbeCredential
  spyOn(settings, "captureProbeCredential").mockImplementation((provider, boot) => { const value = original(provider, boot); settings.saveApiKey("deepseek", OTHER); return value })
  const value = await source.capture(meta.bindingId)
  expect(value.availability).toBe("unavailable"); expect(value).not.toHaveProperty("upstream"); expect(JSON.stringify(value)).not.toContain(SECRET)
})
test("无key/坏凭据/非法normal配置为有限unavailable，不捕key", async () => {
  settings.deleteApiKey("deepseek"); const secret = spyOn(settings, "captureProbeCredential"), source = normal().source
  expect((await source.metadata()).availability).toBe("unavailable")
  fs.writeFileSync(path.join(directory, "credentials.json"), "{bad"); expect((await source.metadata()).availability).toBe("unavailable")
  process.env.KILLSTATA_MODEL_CONTEXT = "0"; expect((await source.metadata()).availability).toBe("unavailable")
  expect(secret).not.toHaveBeenCalled()
})
test("userinfo与坏protocol/受控extraBody字段拒绝，不改变普通resolver", async () => {
  expect(() => settings.saveSettings({ baseURL: "http://user:password@127.0.0.1:9/v1" })).toThrow("用户名或密码")
  process.env.UPSTREAM_BASE_URL = "http://user:password@127.0.0.1:9/v1"
  try {
    expect((await normal().source.metadata()).availability).toBe("unavailable")
    expect(settings.resolveUpstream().baseURL).toContain("user:password")
  } finally {
    delete process.env.UPSTREAM_BASE_URL
  }
  settings.saveSettings({ baseURL: "http://127.0.0.1:9/v1" })
  const p = providerById("deepseek")!, secret = spyOn(settings, "captureProbeCredential")
  for (const key of ["model", "messages", "tools", "tool_choice", "stream", "stream_options", "max_tokens", "max_completion_tokens", "max_output_tokens", "apiKey", "authorization", "__proto__"]) {
    p.extraBody = JSON.parse(JSON.stringify({ [key]: "synthetic" })); expect((await normal().source.metadata()).availability).toBe("unavailable")
  }
  (p as any).maxTokensField = "invalid"; expect((await normal().source.metadata()).availability).toBe("unavailable"); expect(secret).not.toHaveBeenCalled()
})
test("extraBody只收有界原生有限JSON，不调用getter/toJSON", async () => {
  const p = providerById("deepseek")!; let calls = 0; const getter = Object.defineProperty({}, "x", { enumerable: true, get() { calls++; return 1 } }), cycle: any = {}; cycle.self = cycle
  for (const value of [null, [], new Date(), new Map(), { value: undefined }, { value: NaN }, { value: Infinity }, { value: 1n }, { value: () => 1 }, { value: "x".repeat(16385) }, { toJSON() { calls++; return {} } }, getter, cycle]) {
    p.extraBody = value as any; expect((await normal().source.metadata()).availability).toBe("unavailable")
  }
  expect(calls).toBe(0)
})
test("experiment first：normal配置/凭据读取全0，accounting严格同ref/deniedRoots保scope", async () => {
  const { exp, accounting } = experiment(), r = runtime()
  const forbidden = [spyOn(settings, "resolveUpstreamConfig").mockImplementation(() => { throw Error("normal route forbidden") }), spyOn(settings, "probeCredentialInfo").mockImplementation(() => { throw Error("normal meta forbidden") }), spyOn(settings, "captureProbeCredential").mockImplementation(() => { throw Error("normal capture forbidden") }), spyOn(settings, "apiKeyFor").mockImplementation(() => { throw Error("normal key forbidden") })]
  const source = createProbeTargetSource({ runtime: r, bootId: "bootA", probeVersion: "probe/v1", experiment: exp }), target = await captured(source)
  expect(target.providerId).toBe("deepseek"); expect(target.modelId).toBe("Approved-Model"); expect(target.accounting).toBe(accounting); expect(Object.isFrozen(accounting)).toBe(false)
  expect(target.deniedRoots).toEqual([exp.controlDir]); expect(target.upstream.apiKey).toBe(OTHER); expect(target.isCurrent()).toBe(true)
  expect(Object.hasOwn(target.upstream, "imageInput")).toBe(false); expect(Object.hasOwn(target.upstream, "maxTokensField")).toBe(false)
  expect(JSON.stringify(toChatRequest({ input: [], max_output_tokens: 7 }, target.upstream).chat)).toBe(JSON.stringify(toChatRequest({ input: [], max_output_tokens: 7 }, exp.upstream).chat))
  for (const fn of forbidden) expect(fn).not.toHaveBeenCalled()
})
test("experiment缺省image=true/max_tokens只用于binding，不改原字段/键序", async () => {
  const { exp } = experiment(), r = runtime(), make = () => createProbeTargetSource({ runtime: r, bootId: "bootA", probeVersion: "probe/v1", experiment: exp })
  const a = await ready(make()); exp.upstream.imageInput = true; exp.upstream.maxTokensField = "max_tokens"; expect((await ready(make())).bindingId).toBe(a.bindingId)
  exp.upstream.imageInput = false; expect((await ready(make())).bindingId).not.toBe(a.bindingId)
  const target = await captured(make()); expect(Object.keys(target.upstream)).toEqual(Object.keys(exp.upstream)); expect(Object.keys(target.upstream.extraBody!)).toEqual(["z", "a"])
})
test("experiment key/Upstream/accounting/controlDir改动后source不在同boot认新context", async () => {
  for (const kind of ["key", "upstream", "accounting", "control"] as const) {
    const { exp } = experiment(), old = { ...exp }, originalUpstream = exp.upstream, source = createProbeTargetSource({ runtime: runtime(), bootId: "bootA", probeVersion: "probe/v1", experiment: exp }), target = await captured(source)
    if (kind === "key") exp.upstream.apiKey = SECRET
    if (kind === "upstream") exp.upstream = { ...exp.upstream }
    if (kind === "accounting") exp.accounting = { ...exp.accounting }
    if (kind === "control") exp.controlDir = "/different-control"
    expect(target.isCurrent()).toBe(false); expect((await source.metadata()).availability).toBe("unavailable")
    exp.upstream = originalUpstream; exp.upstream.apiKey = OTHER; exp.accounting = old.accounting; exp.controlDir = old.controlDir
    expect(target.isCurrent()).toBe(false); expect((await source.metadata()).availability).toBe("unavailable")
  }
})
test("注入experiment无效也不fallback normal；类型模块转译无runtime imports", async () => {
  const normalRead = spyOn(settings, "resolveUpstreamConfig")
  for (const experiment of [null, {}, { upstream: {} }]) expect((await createProbeTargetSource({ runtime: runtime(), bootId: "bootA", probeVersion: "probe/v1", experiment: experiment as any }).metadata()).availability).toBe("unavailable")
  expect(normalRead).not.toHaveBeenCalled()
  const output = new Bun.Transpiler({ loader: "ts" }).transformSync(fs.readFileSync(path.join(ROOT, "apps/gateway/src/gateway-experiment.ts"), "utf8"))
  expect(output).not.toContain("from "); expect(output).not.toContain("startGateway")
})

test("capture凭据异常仅返回有限失败，不能透出secret或原error", async () => {
  const { source } = normal(), meta = await ready(source)
  spyOn(settings, "captureProbeCredential").mockImplementation(() => { throw Error(SECRET + " http://private/path") })
  const value = await source.capture(meta.bindingId)
  expect(value.availability).toBe("unavailable"); expect(Object.keys(value).sort()).toEqual(["availability", "reasonCode"])
  expect(JSON.stringify(value)).not.toContain(SECRET); expect(JSON.stringify(value)).not.toContain("http://")
})
test("provider extraBody accessor拒绝，不能在验证之前执行getter", async () => {
  const p = providerById("deepseek")!; let calls = 0
  Object.defineProperty(p, "extraBody", { configurable: true, enumerable: true, get() { calls++; return { reasoning_split: true } } })
  expect((await normal().source.metadata()).availability).toBe("unavailable"); expect(calls).toBe(0)
})
test("metadata观察失配使旧capture永久失效，恢复路由也不能复活", async () => {
  const { source } = normal(), target = await captured(source)
  settings.saveSettings({ model: "Model-B" }); await ready(source)
  settings.saveSettings({ model: "Model-A" }); expect(target.isCurrent()).toBe(false)
})
test("实验原始extraBody与会计成员改动都粘性失效，冻结副本不跟随变动", async () => {
  for (const kind of ["body", "cap", "reserve", "settle"] as const) {
    const { exp } = experiment(), source = createProbeTargetSource({ runtime: runtime(), bootId: "bootA", probeVersion: "probe/v1", experiment: exp }), target = await captured(source)
    const original = { body: (exp.upstream.extraBody as any).a.beta, cap: exp.accounting.maxOutputTokens, reserve: exp.accounting.reserve, settle: exp.accounting.settle }
    if (kind === "body") (exp.upstream.extraBody as any).a.beta = 99
    if (kind === "cap") exp.accounting.maxOutputTokens = 64
    if (kind === "reserve") exp.accounting.reserve = () => {}
    if (kind === "settle") exp.accounting.settle = () => {}
    expect(target.isCurrent()).toBe(false); expect((target.upstream.extraBody as any).a.beta).toBe(2)
    ;(exp.upstream.extraBody as any).a.beta = original.body; exp.accounting.maxOutputTokens = original.cap; exp.accounting.reserve = original.reserve; exp.accounting.settle = original.settle
    expect((await source.metadata()).availability).toBe("unavailable"); expect(target.isCurrent()).toBe(false)
  }
})
test("extraBody深度/节点/字节和非原生属性真的拒绝，JSON数组合法", async () => {
  const p = providerById("deepseek")!, { source } = normal()
  p.extraBody = { reasoning: { enabled: false, values: [null, true, 3, "text"] } }; await ready(source)
  let deep: any = {}; for (let i = 0; i < 18; i++) deep = { next: deep }
  const symbol = { value: true, [Symbol("private")]: 1 }, hidden = Object.defineProperty({}, "hidden", { value: 1 })
  const sparse = Array(3)
  for (const value of [deep, { values: Array(4096).fill(1) }, { ["x".repeat(16385)]: true }, symbol, hidden, { sparse }]) {
    p.extraBody = value; expect((await source.metadata()).availability).toBe("unavailable")
  }
})
test("extraBody数组子类不能用继承的toJSON改变原生wire", async () => {
  const p = providerById("deepseek")!; let calls = 0
  class CustomArray extends Array { toJSON() { calls++; return "changed-wire" } }
  const values = new CustomArray(); values.push(1, 2); p.extraBody = { values }
  expect((await normal().source.metadata()).availability).toBe("unavailable"); expect(calls).toBe(0)
})
test("可选experiment显式undefined沿普通目标，null仍不fallback", async () => {
  const source = createProbeTargetSource({ runtime: runtime(), bootId: "bootA", probeVersion: "probe/v1", experiment: undefined })
  expect((await ready(source)).modelId).toBe("Model-A")
})
test("已配置凭据作为不透明非空原值捕获，不额外trim或重定义格式", async () => {
  const opaque = " synthetic opaque key "
  process.env.DEEPSEEK_API_KEY = opaque
  const target = await captured(normal().source)
  expect(target.upstream.apiKey).toBe(opaque)
})
test("GLM实验metadata/provider binding精确，accounting保同ref且无normal读取", async () => {
  const { exp, accounting } = experiment(); (exp as any).providerId = "zhipu"; exp.upstream.model = "GLM-5.3-Flash"
  const forbidden = spyOn(settings, "resolveUpstreamConfig").mockImplementation(() => { throw Error("normal route forbidden") })
  const make = () => createProbeTargetSource({ runtime: runtime(), bootId: "bootA", probeVersion: "probe/v1", experiment: exp })
  const meta = await ready(make()), target = await captured(make())
  expect(meta).toMatchObject({ providerId: "zhipu", modelId: "GLM-5.3-Flash" }); expect(Object.keys(meta).sort()).toEqual(["availability", "bindingId", "modelId", "providerId"])
  expect(target.accounting).toBe(accounting); expect(target.upstream).toEqual(exp.upstream); expect(target.isCurrent()).toBe(true)
  delete (exp as any).providerId; expect((await ready(make())).bindingId).not.toBe(meta.bindingId); expect(forbidden).not.toHaveBeenCalled()
})
test("实验provider旋转后恢复也使capture永久false，非法provider不fallback", async () => {
  const { exp } = experiment(), source = createProbeTargetSource({ runtime: runtime(), bootId: "bootA", probeVersion: "probe/v1", experiment: exp }), target = await captured(source)
  ;(exp as any).providerId = "zhipu"; expect(target.isCurrent()).toBe(false); expect((await source.metadata()).availability).toBe("unavailable")
  delete (exp as any).providerId; expect(target.isCurrent()).toBe(false)
  for (const providerId of [null, "", "glm", "unregistered", 1]) {
    const invalid = { ...experiment().exp, providerId } as any
    const value = await createProbeTargetSource({ runtime: runtime(), bootId: "bootA", probeVersion: "probe/v1", experiment: invalid }).metadata()
    expect(value.availability).toBe("unavailable"); expect(Object.keys(value).sort()).toEqual(["availability", "reasonCode"])
  }
})

for (const providerId of ["qwen", "moonshot", "minimax"] as const) test(`${providerId} 实验Target固定真实厂商/会计且旋转后不复活`, async () => {
  const { exp, accounting } = experiment(); exp.providerId = providerId
  exp.upstream.model = { qwen: "Qwen-synthetic", moonshot: "Kimi-synthetic", minimax: "MiniMax-synthetic" }[providerId]
  const forbidden = spyOn(settings, "resolveUpstreamConfig").mockImplementation(() => { throw Error("normal route forbidden") })
  const source = createProbeTargetSource({ runtime: runtime(), bootId: "bootA", probeVersion: "probe/v1", experiment: exp })
  const metadata = await ready(source), target = await captured(source)
  expect(metadata).toMatchObject({ providerId, modelId: exp.upstream.model })
  expect(target.providerId).toBe(providerId); expect(target.accounting).toBe(accounting)
  expect(target.upstream).toEqual(exp.upstream); expect(target.isCurrent()).toBe(true)
  exp.providerId = "deepseek"; expect(target.isCurrent()).toBe(false)
  expect((await source.metadata()).availability).toBe("unavailable")
  exp.providerId = providerId; expect(target.isCurrent()).toBe(false)
  expect((await source.metadata()).availability).toBe("unavailable")
  expect(forbidden).not.toHaveBeenCalled()
})
