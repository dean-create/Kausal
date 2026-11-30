import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import { startAdapter, type AdapterOptions } from "../src/server"
import { endpointId, type AdapterAccounting, type UpstreamRequestMeta, type UpstreamTerminal } from "../src/accounting"
import { BudgetOwner } from "../../../evals/runner/budget"

const ROOT = path.resolve(import.meta.dir, "../../.."), SECRET = "synthetic-guard-error-secret"
const services: { stop(force?: boolean): unknown }[] = [], owners: BudgetOwner[] = [], directories: string[] = []
afterEach(() => { for (const s of services.splice(0)) s.stop(true); for (const o of owners.splice(0)) o.close(); for (const d of directories.splice(0)) rmSync(d, { recursive: true, force: true }) })
const usage = { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, prompt_cache_hit_tokens: 2 }
const reply = () => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`)
function barrier() { let release!: () => void; const promise = new Promise<void>(resolve => release = resolve); return { promise, release } }
async function until(fn: () => boolean) { const at = Date.now(); while (!fn()) { if (Date.now() - at > 5000) throw Error("guard barrier timeout"); await Bun.sleep(5) } }
function fixture(hooks: { reserve?: () => void | Promise<void>; started?: () => void | Promise<void>; settled?: () => void; reply?: () => Response | Promise<Response> } = {}) {
  const order: string[] = [], received: { auth: string | null; body: any }[] = []
  const reservations: UpstreamRequestMeta[] = [], settlements: { meta: UpstreamRequestMeta; terminal: UpstreamTerminal }[] = [], starts: UpstreamRequestMeta[] = [], finishes: { meta: UpstreamRequestMeta; terminal: UpstreamTerminal }[] = []
  const reserveContexts: AdapterAccounting[] = [], settleContexts: AdapterAccounting[] = []
  const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { order.push("fetch"); received.push({ auth: req.headers.get("authorization"), body: await req.json() }); return hooks.reply?.() ?? reply() } }); services.push(fake)
  const baseURL = `http://127.0.0.1:${fake.port}/v1`, directory = mkdtempSync(path.join(ROOT, ".cache/request-guard-")); directories.push(directory)
  BudgetOwner.create(directory, { ownerId: "synthetic-guard-owner", limit: 1000 })
  const owner = BudgetOwner.open(directory, { expectedOwnerId: "synthetic-guard-owner", expectedLimit: 1000 }); owners.push(owner)
  owner.registerBatch({ batchId: "guard-batch", manifestSha256: "a".repeat(64), approvalRef: "synthetic-only", model: "fixed-model", endpointId: endpointId(baseURL), maxRequests: 10, maxInputBytes: 100000, maxOutputTokens: 32, reservationTokens: 80 })
  const accounting: AdapterAccounting = {
    maxOutputTokens: 32,
    reserve(meta) { reserveContexts.push(this); order.push("reserve"); reservations.push(meta); owner.reserve({ ...meta, maxOutputTokens: meta.maxOutputTokens!, batchId: "guard-batch", experimentId: "guard-experiment", role: "test" }); return hooks.reserve?.() },
    settle(meta, terminal) { settleContexts.push(this); order.push("settle"); settlements.push({ meta, terminal }); owner.settle(meta.requestId, terminal); hooks.settled?.() },
  }
  const upstream = { baseURL, apiKey: "synthetic-guard-upstream-key", model: "fixed-model", imageInput: false, maxTokensField: "max_tokens" as const, extraBody: { reasoning_split: true } }
  function start(guard?: () => unknown, extra: Partial<AdapterOptions> = {}) {
    const options = { resolve: () => upstream, accounting, requestGuard: guard, observe: {
      started(meta: UpstreamRequestMeta) { order.push("started"); starts.push(meta); return hooks.started?.() },
      finished(meta: UpstreamRequestMeta, terminal: UpstreamTerminal) { order.push("finished"); finishes.push({ meta, terminal }) },
    }, ...extra }
    const adapter = startAdapter(options as AdapterOptions); services.push(adapter)
    return `http://127.0.0.1:${adapter.port}/v1/responses`
  }
  const send = (url: string) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "client-model", input: [{ role: "user", content: "synthetic request" }], max_output_tokens: 7 }) })
  return { owner, accounting, order, received, reservations, settlements, reserveContexts, settleContexts, starts, finishes, start, send }
}
async function rejected(response: Response, code = "probe_target_changed") {
  expect(response.status).toBe(409)
  const text = await response.text(); expect(JSON.parse(text).error).toMatchObject({ type: code, code })
  expect(text).not.toContain(SECRET); expect(text).not.toContain("/synthetic/private")
  expect(text).not.toContain("response.completed")
}

test("前置guard只接受同步严格true；坏返回与抛错均0reserve/observe/fetch", async () => {
  for (const guard of [() => false, () => undefined, () => null, () => 0, () => 1, () => "true", () => ({}), () => Promise.resolve(true), () => { throw Error(SECRET + " /synthetic/private") }]) {
    const f = fixture(); await rejected(await f.send(f.start(guard)))
    expect(f.reservations).toHaveLength(0); expect(f.starts).toHaveLength(0); expect(f.finishes).toHaveLength(0); expect(f.received).toHaveLength(0); expect(f.settlements).toHaveLength(0)
    expect(f.owner.snapshot()).toMatchObject({ requestCount: 0, knownSpent: 0, outstandingReservation: 0, blocked: false })
  }
})
test("同步true紧邻两处检查，原wire/meta/accounting引用及已知账不变", async () => {
  const f = fixture(), guard = () => { f.order.push("guard"); return true }, response = await f.send(f.start(guard))
  expect(await response.text()).toContain("response.completed")
  expect(f.order).toEqual(["guard", "reserve", "started", "guard", "fetch", "settle", "finished"])
  expect(f.received).toEqual([{ auth: "Bearer synthetic-guard-upstream-key", body: { model: "fixed-model", messages: [{ role: "user", content: "synthetic request" }], stream: true, stream_options: { include_usage: true }, max_tokens: 7, reasoning_split: true } }])
  expect(f.reserveContexts).toEqual([f.accounting]); expect(f.reserveContexts[0]).toBe(f.accounting); expect(f.settleContexts[0]).toBe(f.accounting)
  expect(f.settlements).toHaveLength(1); expect(f.settlements[0]!.meta).toBe(f.reservations[0]); expect(f.finishes[0]!.meta).toBe(f.reservations[0])
  expect(f.owner.snapshot()).toMatchObject({ knownSpent: 14, outstandingReservation: 0, blocked: false })
})
test("未提供guard沿原Adapter路径，普通wire和结算不变", async () => {
  const f = fixture(), response = await f.send(f.start())
  expect(await response.text()).toContain("response.completed"); expect(f.received).toHaveLength(1)
  expect(f.order).toEqual(["reserve", "started", "fetch", "settle", "finished"])
  expect(f.owner.snapshot()).toMatchObject({ knownSpent: 14, outstandingReservation: 0, blocked: false })
})
for (const window of ["reserve", "started"] as const) test(`${window} await真窗口失效：原unknown结一次、0fetch、同ref重建仍halt`, async () => {
  const held = barrier(); let entered = false, current = true
  const f = fixture({ [window]: async () => { entered = true; await held.promise } })
  const pending = f.send(f.start(() => current))
  await until(() => entered)
  expect(f.received).toHaveLength(0); expect(f.reservations).toHaveLength(1); expect(f.owner.snapshot().outstandingReservation).toBe(80)
  current = false; held.release(); await rejected(await pending)
  expect(f.starts).toHaveLength(1); expect(f.received).toHaveLength(0); expect(f.reservations).toHaveLength(1); expect(f.settlements).toHaveLength(1); expect(f.finishes).toHaveLength(1)
  expect(f.settlements[0]!.meta).toBe(f.reservations[0]); expect(f.settleContexts[0]).toBe(f.accounting)
  expect(f.settlements[0]!.terminal).toEqual({ outcome: "unknown", reason: "target_changed_before_fetch" })
  expect(f.owner.snapshot()).toMatchObject({ knownSpent: 0, outstandingReservation: 80, blocked: true, availableTokens: null, requests: [{ status: "unknown", settlement: { outcome: "unknown", usage: null, reason: "target_changed_before_fetch" } }] })
  await rejected(await f.send(f.start(() => true)), "experiment_budget_blocked")
  expect(f.reservations).toHaveLength(1); expect(f.received).toHaveLength(0); expect(f.settlements).toHaveLength(1)
})
test("后置guard抛错与factory式unknown持久后抛错仍有限预算阻断", async () => {
  let checks = 0
  const f = fixture({ settled() { throw Error(SECRET + " /synthetic/private") } })
  const response = await f.send(f.start(() => { if (++checks === 1) return true; throw Error(SECRET + " guard") }))
  await rejected(response, "experiment_budget_blocked")
  expect(f.reservations).toHaveLength(1); expect(f.received).toHaveLength(0); expect(f.settlements).toHaveLength(1); expect(f.finishes).toHaveLength(1)
  expect(f.owner.snapshot()).toMatchObject({ outstandingReservation: 80, blocked: true, requests: [{ status: "unknown" }] })
  await rejected(await f.send(f.start(() => true)), "experiment_budget_blocked"); expect(f.reservations).toHaveLength(1)
})
test("started异常按原语义容错后仍重新guard，不越过第二窗口", async () => {
  let current = true
  const f = fixture({ started() { current = false; throw Error(SECRET) } })
  await rejected(await f.send(f.start(() => current)))
  expect(f.reservations).toHaveLength(1); expect(f.received).toHaveLength(0); expect(f.settlements).toHaveLength(1); expect(f.finishes).toHaveLength(1)
})
test("真实fetch后目标变化不再guard旧请求，合法usage仍结原账一次", async () => {
  const held = barrier(); let current = true, checks = 0
  const f = fixture({ async reply() { await held.promise; return reply() } }), url = f.start(() => { checks++; return current })
  const pending = f.send(url); await until(() => f.received.length === 1)
  const checksBeforeChange = checks; current = false; held.release()
  const text = await (await pending).text()
  expect(checksBeforeChange).toBe(2); expect(text).toContain("response.completed")
  expect(checks).toBe(2); expect(f.settlements).toHaveLength(1); expect(f.settlements[0]!.meta).toBe(f.reservations[0]); expect(f.settleContexts[0]).toBe(f.accounting)
  expect(f.owner.snapshot()).toMatchObject({ knownSpent: 14, outstandingReservation: 0, blocked: false })
  await rejected(await f.send(url)); expect(checks).toBe(3); expect(f.reservations).toHaveLength(1); expect(f.received).toHaveLength(1); expect(f.settlements).toHaveLength(1)
})
test("无accounting的目标后置失效也只关闭原observer，不伪造usage", async () => {
  let current = true
  const f = fixture({ started() { current = false } })
  await rejected(await f.send(f.start(() => current, { accounting: undefined })))
  expect(f.reservations).toHaveLength(0); expect(f.settlements).toHaveLength(0); expect(f.received).toHaveLength(0); expect(f.finishes).toHaveLength(1)
  expect(f.finishes[0]!.terminal).toEqual({ outcome: "unknown", reason: "target_changed_before_fetch" }); expect(f.owner.snapshot().requestCount).toBe(0)
})
test("误传async guard拒绝也不能留下secret原文的未处理rejection", async () => {
  const f = fixture()
  await rejected(await f.send(f.start(async () => { throw Error(SECRET + " /synthetic/private") })))
  expect(f.reservations).toHaveLength(0); expect(f.starts).toHaveLength(0); expect(f.received).toHaveLength(0)
})
test("非Promise thenable直接拒绝，不能执行then getter", async () => {
  let getterCalls = 0
  const value = Object.defineProperty({}, "then", { get() { getterCalls++; throw Error(SECRET) } }), f = fixture()
  await rejected(await f.send(f.start(() => value)))
  expect(getterCalls).toBe(0); expect(f.reservations).toHaveLength(0); expect(f.starts).toHaveLength(0); expect(f.received).toHaveLength(0)
})
