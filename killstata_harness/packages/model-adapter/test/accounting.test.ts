import { afterEach, expect, test } from "bun:test"
import { closeSync, mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import { startAdapter } from "../src/server"
import { endpointId, type AdapterAccounting, type UpstreamRequestMeta } from "../src/accounting"
import { BudgetOwner } from "../../../evals/runner/budget"

const root = path.resolve(import.meta.dir, "../../.."), dirs: string[] = [], services: { stop(force?: boolean): unknown }[] = [], owners: BudgetOwner[] = []
afterEach(() => { for (const s of services.splice(0)) s.stop(true); for (const o of owners.splice(0)) o.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const frame = (usage?: unknown) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], ...(usage === undefined ? {} : { usage }) })}\n\ndata: [DONE]\n\n`
const known = { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, prompt_cache_hit_tokens: 2 }
async function until(fn: () => boolean, ms = 5000) { const at = Date.now(); while (!fn()) { if (Date.now() - at > ms) throw new Error("accounting barrier timeout"); await Bun.sleep(5) } }
function fixture(reply: () => Response = () => new Response(frame(known)), limit = 1000) {
  let calls = 0, finalBody: any
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { calls++; finalBody = await req.json(); return reply() } }); services.push(upstream)
  const baseURL = `http://127.0.0.1:${upstream.port}/v1`, id = endpointId(baseURL)
  const dir = mkdtempSync(path.join(root, ".cache/adapter-budget-")); dirs.push(dir)
  BudgetOwner.create(dir, { ownerId: "synthetic", limit }); const owner = BudgetOwner.open(dir, { expectedOwnerId: "synthetic", expectedLimit: limit }); owners.push(owner)
  owner.registerBatch({ batchId: "batch", manifestSha256: "a".repeat(64), approvalRef: "synthetic-approval-not-human", model: "fake-model", endpointId: id, maxRequests: 10, maxInputBytes: 100000, maxOutputTokens: 32, reservationTokens: 80 })
  const accounting: AdapterAccounting = { maxOutputTokens: 32, reserve(meta) { owner.reserve({ ...meta, maxOutputTokens: meta.maxOutputTokens!, batchId: "batch", experimentId: "experiment", role: "test" }) }, settle(meta, terminal) { owner.settle(meta.requestId, terminal) } }
  const start = (extra: Record<string, unknown> = {}) => { const a = startAdapter({ upstreamBaseURL: baseURL, apiKey: () => "synthetic-experiment-key-not-public", model: "fake-model", accounting, ...extra } as any); services.push(a); return `http://127.0.0.1:${a.port}/v1/responses` }
  const send = (url: string, body: unknown = {}, signal?: AbortSignal) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "fake-model", input: [{ role: "user", content: "synthetic" }], ...body as any }), signal })
  return { owner, accounting, start, send, baseURL, calls: () => calls, body: () => finalBody }
}

test("真实fetch前reserve返回，结算前不发送最终completed，输出cap实际注入", async () => {
  const f = fixture(), order: string[] = []; let releaseReserve!: () => void, releaseSettle!: () => void
  const reserveBarrier = new Promise<void>((r) => releaseReserve = r), settleBarrier = new Promise<void>((r) => releaseSettle = r)
  const seen: UpstreamRequestMeta[] = []
  const accounting: AdapterAccounting = { maxOutputTokens: 32, async reserve(meta) { seen.push(meta); order.push("reserve-wait"); await reserveBarrier; f.accounting.reserve(meta); order.push("reserve-durable") }, async settle(meta, terminal) { order.push("settle-wait"); await settleBarrier; f.accounting.settle(meta, terminal); order.push("settle-durable") } }
  const pending = f.send(f.start({ accounting }))
  await until(() => order.includes("reserve-wait")); expect(f.calls()).toBe(0)
  releaseReserve(); const response = await pending; let text = ""
  const done = (async () => { for await (const chunk of response.body!) text += new TextDecoder().decode(chunk) })()
  await until(() => order.includes("settle-wait")); expect(f.calls()).toBe(1); expect(text).not.toContain("response.completed")
  expect(f.owner.snapshot().outstandingReservation).toBe(80); expect(f.body().max_tokens).toBe(32)
  releaseSettle(); await done
  expect(text).toContain("response.completed"); expect(f.owner.snapshot()).toMatchObject({ knownSpent: 14, outstandingReservation: 0, blocked: false })
  expect(order).toEqual(["reserve-wait", "reserve-durable", "settle-wait", "settle-durable"])
  expect(seen[0]).toMatchObject({ model: "fake-model", endpointId: endpointId(f.baseURL), maxOutputTokens: 32, threadId: null, turnId: null })
})

test("认证、批准范围与extraBody最终cap/stream错误均在上游前拒绝", async () => {
  const f = fixture()
  const denied = await f.send(f.start({ requireToken: "local-only" })); expect(denied.status).toBe(401)
  for (const extraBody of [{ max_tokens: 999 }, { max_completion_tokens: 999 }, { max_tokens: 10, max_completion_tokens: 10 }, { stream: false }, { stream_options: { include_usage: false } }]) {
    const url = f.start({ resolve: () => ({ baseURL: f.baseURL, apiKey: "synthetic-experiment-key-not-public", model: "fake-model", extraBody }) })
    const response = await f.send(url); expect(response.status).toBe(400)
  }
  expect(f.calls()).toBe(0); expect(f.owner.snapshot().requestCount).toBe(0)
})

test("缺/partial/坏total/坏JSON流均保留预留并阻止后续实际fetch", async () => {
  for (const reply of [() => new Response(frame()), () => new Response(frame({ prompt_tokens: 17 })), () => new Response(frame({ ...known, total_tokens: 99 })), () => new Response("data: {bad-json}\n\n")]) {
    const f = fixture(reply), url = f.start(); await (await f.send(url)).text()
    expect(f.owner.snapshot()).toMatchObject({ blocked: true, outstandingReservation: 80, knownSpent: 0 })
    const next = await f.send(url); expect(next.status).toBe(409); expect(f.calls()).toBe(1)
  }
})

test("HTTP429/402及发出后的网络错误未知，不把错误当免费重试", async () => {
  for (const status of [429, 402, 503]) {
    const f = fixture(() => new Response("synthetic-provider-error", { status, headers: { "retry-after": "2" } })), url = f.start()
    const response = await f.send(url); expect(response.status).toBe(status); expect(response.headers.get("retry-after")).toBe("2")
    expect(f.owner.snapshot()).toMatchObject({ blocked: true, outstandingReservation: 80 }); expect((await f.send(url)).status).toBe(409); expect(f.calls()).toBe(1)
  }
  const f = fixture(), url = f.start({ fetchImpl: async () => { throw new Error("network synthetic-experiment-key-not-public") } })
  const response = await f.send(url); expect(response.status).toBe(502); expect(await response.text()).not.toContain("synthetic-experiment-key-not-public")
  expect(f.owner.snapshot()).toMatchObject({ blocked: true, outstandingReservation: 80 })
})

test("预算已耗尽时不同Adapter/experiment不能获得第二份额度", async () => {
  const f = fixture(() => new Response(frame({ prompt_tokens: 70, completion_tokens: 10, total_tokens: 80 })), 100)
  await (await f.send(f.start())).text(); expect(f.owner.snapshot().knownSpent).toBe(80)
  const other: AdapterAccounting = { ...f.accounting, reserve(meta) { f.owner.reserve({ ...meta, maxOutputTokens: meta.maxOutputTokens!, batchId: "batch", experimentId: "different", role: "proposal" }) } }
  expect((await f.send(f.start({ accounting: other }))).status).toBe(409); expect(f.calls()).toBe(1)
})

test("预留写失败0fetch；结算写失败不发送最终completed", async () => {
  const before = fixture(); closeSync((before.owner as any).fd)
  expect((await before.send(before.start())).status).toBe(409); expect(before.calls()).toBe(0); expect(before.owner.snapshot().blocked).toBe(true)
  const after = fixture(); let settlements = 0
  const accounting: AdapterAccounting = { ...after.accounting, settle(meta, terminal) { settlements++; closeSync((after.owner as any).fd); after.accounting.settle(meta, terminal) } }
  const text = await (await after.send(after.start({ accounting }))).text()
  expect(text).toContain("response.failed"); expect(text).not.toContain("response.completed"); expect(settlements).toBe(1)
  expect(after.owner.snapshot()).toMatchObject({ blocked: true, knownSpent: 0, outstandingReservation: 80 })
})
test("异步结算回调在记账前失败，同policy新Adapter也不能继续fetch", async () => {
  const f = fixture()
  const accounting: AdapterAccounting = { ...f.accounting, async settle() { throw new Error("settlement-callback-failed") } }
  const text = await (await f.send(f.start({ accounting }))).text()
  expect(text).toContain("response.failed"); expect(text).not.toContain("response.completed")
  expect(f.owner.snapshot()).toMatchObject({ knownSpent: 0, outstandingReservation: 80 })
  expect((await f.send(f.start({ accounting }))).status).toBe(409); expect(f.calls()).toBe(1)
})

test("早期usage不是失败流最终账，只有finish后合法终态可结算", async () => {
  const data = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }], usage: known })}\n\n`
  for (const ending of ["", "data: {bad-json}\n\n"]) {
    const f = fixture(() => new Response(data + ending)), text = await (await f.send(f.start())).text()
    expect(text).toContain("response.failed"); expect(f.owner.snapshot()).toMatchObject({ blocked: true, knownSpent: 0, outstandingReservation: 80 })
  }
  const f = fixture(() => new Response(frame({ ...known, completion_tokens_details: { reasoning_tokens: 3 } }).replace('"stop"', '"length"')))
  expect(await (await f.send(f.start())).text()).toContain("response.incomplete")
  expect(f.owner.snapshot()).toMatchObject({ knownSpent: 14, outstandingReservation: 0, blocked: false })
})
test("中间usage之后继续输出，结束无usage不能少记为已知账", async () => {
  const first = JSON.stringify({ choices: [{ index: 0, delta: { content: "first" }, finish_reason: null }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } })
  const last = JSON.stringify({ choices: [{ index: 0, delta: { content: "more output" }, finish_reason: "stop" }] })
  const f = fixture(() => new Response(`data: ${first}\n\ndata: ${last}\n\ndata: [DONE]\n\n`)), url = f.start()
  await (await f.send(url)).text()
  expect(f.owner.snapshot()).toMatchObject({ knownSpent: 0, outstandingReservation: 80, blocked: true })
  expect((await f.send(url)).status).toBe(409); expect(f.calls()).toBe(1)
})
test("finish后的usage-only块是可结算的终态字段", async () => {
  const stop = JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] })
  const usage = JSON.stringify({ choices: [], usage: known })
  const f = fixture(() => new Response(`data: ${stop}\n\ndata: ${usage}\n\ndata: [DONE]\n\n`))
  await (await f.send(f.start())).text(); expect(f.owner.snapshot()).toMatchObject({ knownSpent: 14, outstandingReservation: 0, blocked: false })
})
test("结束标记之后继续正文，旧usage不能替后续生成结算", async () => {
  const stop = JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }], usage: known })
  const more = JSON.stringify({ choices: [{ index: 0, delta: { content: "unexpected continuation" }, finish_reason: null }] })
  const f = fixture(() => new Response(`data: ${stop}\n\ndata: ${more}\n\ndata: [DONE]\n\n`))
  const response = await f.send(f.start()); expect(await response.text()).toContain("response.failed")
  expect(f.owner.snapshot()).toMatchObject({ knownSpent: 0, outstandingReservation: 80, blocked: true })
})

test("客户端中断在途响应，保留未知预留并停止新增请求", async () => {
  let cancelled = false
  const f = fixture(() => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "started" }, finish_reason: null }] })}\n\n`)) }, cancel() { cancelled = true } })))
  const url = f.start(), ctrl = new AbortController(), response = await f.send(url, {}, ctrl.signal)
  const reader = response.body!.getReader(); await reader.read(); ctrl.abort()
  await until(() => f.owner.snapshot().blocked); expect(f.owner.snapshot().outstandingReservation).toBe(80)
  expect((await f.send(url)).status).toBe(409); expect(f.calls()).toBe(1)
  await until(() => cancelled)
  await reader.cancel().catch(() => {}); reader.releaseLock()
})

test("普通观察不成为预算门禁；原始字段与权威header身份完整到达", async () => {
  const f = fixture(() => new Response(frame({ prompt_tokens: 17 }))), observed: any[] = []
  const url = f.start({ accounting: undefined, observe: { started(meta: any) { observed.push({ start: meta }) }, finished(meta: any, terminal: any) { observed.push({ meta, terminal }); throw new Error("ordinary-stat-write-failed") } } })
  const threadId = "12345678-1234-1234-1234-123456789abc", turnId = "abcdef12-1234-1234-1234-123456789abc"
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "thread-id": threadId, "x-codex-turn-metadata": JSON.stringify({ turn_id: turnId }) }, body: JSON.stringify({ model: "fake-model", input: [], ownerId: "forged", experimentId: "forged" }) })
  expect(await response.text()).toContain("response.completed"); expect(f.calls()).toBe(1); expect(f.owner.snapshot().requestCount).toBe(0)
  expect(observed).toHaveLength(2); expect(observed[0].start).toMatchObject({ threadId, turnId }); expect(observed[1].terminal.rawUsage).toEqual({ prompt_tokens: 17 })
  expect(observed[0].start).not.toHaveProperty("ownerId"); expect(observed[0].start).not.toHaveProperty("experimentId")
})
test("实验endpoint重定向不能把已批请求发送到另一地址", async () => {
  let redirected = 0
  const target = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { redirected++; return new Response(frame(known)) } }); services.push(target)
  const f = fixture(() => new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${target.port}/unapproved` } }))
  const response = await f.send(f.start()); await response.text()
  expect(redirected).toBe(0); expect(response.status).toBe(307)
  expect(f.owner.snapshot()).toMatchObject({ blocked: true, outstandingReservation: 80 })
})
