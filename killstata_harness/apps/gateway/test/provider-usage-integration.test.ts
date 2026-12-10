// S02c：实际Codex请求的raw usage归属/累计；fake上游不代表真实Provider能力。
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import type { ThreadUsageSnapshot } from "../../../packages/contract/src"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const root = path.resolve(import.meta.dir, "../../.."), data = mkdtempSync(path.join(root, ".cache/provider-usage-integration-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "synthetic-provider-usage"
type Reply = { input?: number; output?: number; cache?: number; reasoning?: number; delay?: number }
const replies = new Map<string, Reply[]>(), seen: string[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const encoded = JSON.stringify(await req.json()), threadId = [...replies.keys()].filter((id) => encoded.includes(`synthetic-thread:${id}`)).sort((a, b) => encoded.lastIndexOf(`synthetic-thread:${b}`) - encoded.lastIndexOf(`synthetic-thread:${a}`))[0]
  seen.push(threadId ?? "unmatched")
  const reply = replies.get(threadId ?? "")?.shift() ?? {}
  if (reply.delay) await Bun.sleep(reply.delay)
  const usage = reply.input === undefined ? undefined : { prompt_tokens: reply.input, completion_tokens: reply.output, total_tokens: reply.input + reply.output!,
    ...(reply.cache === undefined ? {} : { prompt_cache_hit_tokens: reply.cache }), ...(reply.reasoning === undefined ? {} : { completion_tokens_details: { reasoning_tokens: reply.reasoning } }) }
  const chunk = { choices: [{ index: 0, delta: { content: "synthetic reply" }, finish_reason: "stop" }], ...(usage ? { usage } : {}) }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
} })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
let gateway = startGateway({ port: 0 })
const origin = () => `http://127.0.0.1:${gateway.server.port}`
const request = (method: string, p: string, body?: unknown) => fetch(origin() + p, { method, headers: { origin: origin(), cookie: `ks_session=${gateway.session}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
async function state(ws: string) { return await (await request("GET", `/api/workspaces/${ws}/state`)).json() as { active: unknown[]; usage: ThreadUsageSnapshot[] } }
async function snapshot(ws: string, tid: string) { return (await state(ws)).usage.find((s) => s.threadId === tid)! }
async function create() {
  const ws = (await (await request("POST", "/api/workspaces", { name: "synthetic raw usage" })).json()).id as string
  const tid = (await (await request("POST", `/api/workspaces/${ws}/threads`)).json()).id as string
  return { ws, tid }
}
async function turn(ws: string, tid: string, reply: Reply) {
  replies.set(tid, [reply]); const response = await request("POST", `/api/workspaces/${ws}/threads/${tid}/turns`, { text: `synthetic-thread:${tid}` })
  expect(response.status).toBe(202); const id = (await response.json()).turnId as string
  const at = Date.now()
  while ((await state(ws)).active.length) { if (Date.now() - at > 30000) throw new Error("provider usage turn timeout"); await Bun.sleep(20) }
  return id
}
afterAll(() => { gateway.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true }) })

test("真实请求身份绑定消费，cache/reasoning子集不重复加；刷新与重启不翻倍", async () => {
  const { ws, tid } = await create(), id = await turn(ws, tid, { input: 100, output: 20, cache: 80, reasoning: 5 })
  const first = await snapshot(ws, tid)
  expect(seen.at(-1)).toBe(tid)
  expect(first.consumption).toEqual({ source: "provider_reported", turnId: id, turn: { input: 100, output: 20, total: 120, cachedInput: 80 }, cumulative: { input: 100, output: 20, total: 120, cachedInput: 80 }, complete: true })
  expect(first.timing?.phase).toBe("ended"); expect(await snapshot(ws, tid)).toEqual(first)
  const records = readFileSync(path.join(data, "workspaces", ws, "usage", `${tid}.provider.jsonl`), "utf8")
  expect(records).not.toContain("synthetic-provider-usage"); expect(records).not.toContain("synthetic reply")
  const count = seen.length; gateway.stop(); gateway = startGateway({ port: 0 })
  expect(await snapshot(ws, tid)).toEqual(first); expect(seen.length).toBe(count)
}, 60000)

test("缺usage保持未知，后续完整新turn可知但不能补签累计；fork从新请求独立计费", async () => {
  const { ws, tid } = await create(); await turn(ws, tid, { input: 7, output: 3 })
  expect((await snapshot(ws, tid)).consumption.turn).toEqual({ input: 7, output: 3, total: 10, cachedInput: null })
  await turn(ws, tid, {})
  expect((await snapshot(ws, tid)).consumption).toMatchObject({ complete: false, turn: { total: null }, cumulative: { total: null } })
  const id = await turn(ws, tid, { input: 11, output: 4, cache: 0 })
  expect((await snapshot(ws, tid)).consumption).toMatchObject({ source: "provider_reported", turnId: id, complete: false, turn: { total: 15, cachedInput: 0 }, cumulative: { total: null } })
  const fork = (await (await request("POST", `/api/workspaces/${ws}/threads/${tid}/fork`, {})).json()).id
  expect(typeof fork).toBe("string"); const forkTurn = await turn(ws, fork, { input: 6, output: 2 })
  expect((await snapshot(ws, fork)).consumption).toMatchObject({ turnId: forkTurn, complete: true, turn: { total: 8 }, cumulative: { total: 8 } })
  expect((await snapshot(ws, tid)).consumption.turn.total).toBe(15)
}, 90000)

test("两个workspace并发回包乱序仍按真实thread身份归属，不猜当前worker", async () => {
  const a = await create(), b = await create()
  const [ta, tb] = await Promise.all([turn(a.ws, a.tid, { input: 30, output: 9, cache: 10, delay: 150 }), turn(b.ws, b.tid, { input: 400, output: 25, cache: 100, delay: 5 })])
  expect((await snapshot(a.ws, a.tid)).consumption).toMatchObject({ turnId: ta, complete: true, turn: { total: 39 }, cumulative: { total: 39 } })
  expect((await snapshot(b.ws, b.tid)).consumption).toMatchObject({ turnId: tb, complete: true, turn: { total: 425 }, cumulative: { total: 425 } })
}, 90000)

// 认证后故意缺身份的注入反例；不声称固定Codex在正常流程实际漏过这些头。
async function unattributed(ws: string, tid: string, withThread: boolean) {
  const token = (gateway.workers.get(ws) as any).adapter.token
  replies.set(tid, [{ input: 3, output: 1 }])
  const response = await fetch(`http://127.0.0.1:${gateway.adapter.port}/v1/responses`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(withThread ? { "thread-id": tid } : {}) }, body: JSON.stringify({ model: "synthetic", input: [{ role: "user", content: `synthetic-thread:${tid}` }] }) })
  expect(response.status).toBe(200); expect(await response.text()).toContain("response.completed")
}
test("已知thread但缺turn的请求不能把漏账伪装成完整，缺口跨重启保留", async () => {
  const a = await create(), b = await create()
  await turn(a.ws, a.tid, { input: 9, output: 1 }); await turn(b.ws, b.tid, { input: 18, output: 2 })
  await unattributed(a.ws, a.tid, true)
  expect((await snapshot(a.ws, a.tid)).consumption).toMatchObject({ source: "unknown", complete: false, turn: { total: null }, cumulative: { total: null } })
  expect((await snapshot(b.ws, b.tid)).consumption).toMatchObject({ complete: true, cumulative: { total: 20 } })
  gateway.stop(); gateway = startGateway({ port: 0 })
  expect((await snapshot(a.ws, a.tid)).consumption.cumulative.total).toBeNull()
  await turn(a.ws, a.tid, { input: 4, output: 1 })
  expect((await snapshot(a.ws, a.tid)).consumption).toMatchObject({ source: "unknown", complete: false, cumulative: { total: null } })
}, 90000)

test("缺thread时只标观察覆盖不完整，不分摊消费；缺口后的新thread独立统计", async () => {
  const a = await create(), b = await create()
  await turn(a.ws, a.tid, { input: 9, output: 1 }); await turn(b.ws, b.tid, { input: 18, output: 2 })
  await unattributed(a.ws, a.tid, false)
  for (const record of [a, b]) expect((await snapshot(record.ws, record.tid)).consumption).toMatchObject({ source: "unknown", complete: false, cumulative: { total: null } })
  const fresh = await create(); await turn(fresh.ws, fresh.tid, { input: 6, output: 2 })
  expect((await snapshot(fresh.ws, fresh.tid)).consumption).toMatchObject({ source: "provider_reported", complete: true, cumulative: { total: 8 } })
}, 90000)
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
