import { afterEach, expect, test } from "bun:test"
import { startAdapter, type AdapterOptions, type ProbeWireObserver } from "../src/server"
import type { UpstreamRequestMeta, UpstreamTerminal } from "../src/accounting"

const services: { stop(force?: boolean): unknown }[] = []
afterEach(() => { for (const service of services.splice(0)) service.stop(true) })
const usage = { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
const reply = () => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`)
const body = { model: "client-model", input: [{ role: "user", content: "synthetic nonce" }], max_output_tokens: 7 }
function fixture(options: Partial<AdapterOptions> = {}) {
  const order: string[] = [], wires: { meta: UpstreamRequestMeta; encoded: string }[] = [], terminals: { meta: UpstreamRequestMeta; terminal: UpstreamTerminal }[] = [], calls: { url: string; init: RequestInit }[] = []
  const observer: ProbeWireObserver = { sent(meta, encoded) { order.push("sent"); wires.push({ meta, encoded }) }, finished(meta, terminal) { order.push("probe-finished"); terminals.push({ meta, terminal }) } }
  const opts: AdapterOptions = { upstreamBaseURL: "http://127.0.0.1:1/v1", model: "fixed-model", apiKey: () => "synthetic-observer-key",
    accounting: { maxOutputTokens: 32, reserve() { order.push("reserve") }, settle() { order.push("settle") } },
    observe: { started() { order.push("started") }, finished() { order.push("finished") } }, probeObserve: observer,
    fetchImpl: ((url: string, init: RequestInit) => { order.push("fetch"); calls.push({ url, init }); return Promise.resolve(reply()) }) as typeof fetch, ...options }
  const adapter = startAdapter(opts); services.push(adapter)
  const send = (signal?: AbortSignal) => fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal })
  return { opts, observer, send, order, wires, terminals, calls }
}
async function until(fn: () => boolean) { const start = Date.now(); while (!fn()) { if (Date.now() - start > 2000) throw Error("synthetic witness timeout"); await Bun.sleep(5) } }

test("actual fetch同步点sent绑定最终body，同一请求terminal只通知一次且原会计顺序不变", async () => {
  const f = fixture(), response = await f.send(); expect(await response.text()).toContain("response.completed")
  expect(f.wires).toHaveLength(1); expect(f.terminals).toHaveLength(1); expect(f.calls).toHaveLength(1)
  expect(f.order).toEqual(["reserve", "started", "fetch", "sent", "settle", "finished", "probe-finished"])
  expect(f.calls[0]!.init.body).toBe(f.wires[0]!.encoded)
  expect(f.wires[0]!.meta).toEqual(f.terminals[0]!.meta)
  expect(f.wires[0]!.meta.inputBytes).toBe(Buffer.byteLength(f.wires[0]!.encoded))
  expect(JSON.parse(f.wires[0]!.encoded)).toEqual({ model: "fixed-model", messages: [{ role: "user", content: "synthetic nonce" }], stream: true, stream_options: { include_usage: true }, max_tokens: 7 })
  expect(f.calls[0]!.init.headers).toEqual({ "content-type": "application/json", authorization: "Bearer synthetic-observer-key" })
  expect(f.wires[0]!.encoded).not.toContain("synthetic-observer-key"); expect(f.terminals[0]!.terminal).toEqual({ outcome: "completed", rawUsage: usage })
})

test("两个guard与reserve拒绝不能冒充sent，后置变化仍原unknown终态", async () => {
  for (const phase of ["first", "second", "reserve"] as const) {
    let checks = 0
    const f = fixture({ requestGuard: () => { checks++; return phase !== "first" && (phase !== "second" || checks === 1) },
      ...(phase === "reserve" ? { accounting: { maxOutputTokens: 32, reserve() { throw Error("synthetic denied") }, settle() { throw Error("unexpected settlement") } } } : {}) })
    const response = await f.send(); expect(response.status).toBe(409); await response.text()
    expect(f.calls).toHaveLength(0); expect(f.wires).toHaveLength(0)
    if (phase === "second") { expect(f.terminals).toHaveLength(1); expect(f.terminals[0]!.terminal).toEqual({ outcome: "unknown", reason: "target_changed_before_fetch" }) }
    else expect(f.terminals).toHaveLength(0)
  }
})

test("同步fetch抛错也只计实际尝试一次并fetch_failed结算，不漏terminal", async () => {
  for (const error of [Error("synthetic failure"), "synthetic non-error"]) {
    let calls = 0
    const f = fixture({ fetchImpl: (() => { calls++; throw error }) as unknown as typeof fetch }), response = await f.send()
    expect(response.status).toBe(502); await response.text(); expect(calls).toBe(1); expect(f.wires).toHaveLength(1); expect(f.terminals).toHaveLength(1)
    expect(f.terminals[0]!.terminal).toEqual({ outcome: "unknown", reason: "fetch_failed" }); expect(f.order.filter(n => n === "settle")).toHaveLength(1)
  }
})

test("hook异常隔离原响应/会计，无hook时上游wire逐字节相同", async () => {
  const normal = fixture({ probeObserve: undefined }); expect(await (await normal.send()).text()).toContain("response.completed")
  for (const phase of ["sent", "finished"] as const) {
    const observed: string[] = []
    const f = fixture({ probeObserve: { sent() { observed.push("sent"); if (phase === "sent") throw Error("synthetic observer failure") }, finished() { observed.push("finished"); if (phase === "finished") throw Error("synthetic observer failure") } } })
    expect(await (await f.send()).text()).toContain("response.completed"); expect(observed).toEqual(["sent", "finished"])
    expect(f.order).toEqual(["reserve", "started", "fetch", "settle", "finished"])
    expect(f.calls[0]!.init.body).toBe(normal.calls[0]!.init.body); expect(f.calls[0]!.init.headers).toEqual(normal.calls[0]!.init.headers)
  }
})

test("客户端abort与stream cancel竞态finished仍一次，unknown不能伪补usage", async () => {
  let cancelled = false
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('data: {"choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n')) }, cancel() { cancelled = true } })) } }); services.push(upstream)
  const f = fixture({ upstreamBaseURL: `http://127.0.0.1:${upstream.port}/v1`, fetchImpl: undefined })
  const control = new AbortController(), response = await f.send(control.signal), reader = response.body!.getReader(); await reader.read(); control.abort()
  await until(() => f.terminals.length === 1 && cancelled)
  await reader.cancel().catch(() => {}); reader.releaseLock()
  expect(f.wires).toHaveLength(1); expect(f.terminals).toHaveLength(1); expect(f.terminals[0]!.terminal.outcome).toBe("unknown"); expect(f.terminals[0]!.terminal.rawUsage).toBeUndefined()
  expect(f.order.filter(n => n === "settle")).toHaveLength(1)
})

test("observer元数据是副本，不能改会计已预留的requestId", async () => {
  let originalId = "", settledId = ""
  const f = fixture({ accounting: { maxOutputTokens: 32, reserve(meta) { originalId = meta.requestId }, settle(meta) { settledId = meta.requestId } },
    probeObserve: { sent(meta) { meta.requestId = "observer-mutated" }, finished(meta) { meta.requestId = "observer-finished-mutated" } } })
  expect(await (await f.send()).text()).toContain("response.completed"); expect(originalId).not.toBe(""); expect(settledId).toBe(originalId)
})

test("误传Promise只消纳失败，不执行thenable或改变响应/会计", async () => {
  let getters = 0
  const thenable = Object.defineProperty({}, "then", { get() { getters++; throw Error("then getter must not execute") } })
  for (const value of [() => Promise.reject(Error("synthetic async observer")), () => thenable]) {
    const f = fixture({ probeObserve: { sent: value as ProbeWireObserver["sent"], finished: value as ProbeWireObserver["finished"] } })
    expect(await (await f.send()).text()).toContain("response.completed"); expect(f.order.filter(n => n === "settle")).toHaveLength(1)
  }
  await Bun.sleep(0); expect(getters).toBe(0)
})
