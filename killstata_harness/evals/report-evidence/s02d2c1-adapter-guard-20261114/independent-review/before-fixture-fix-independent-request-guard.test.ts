import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import path from "node:path"
import { startAdapter, type AdapterOptions } from "../src/server"
import { endpointId, type AdapterAccounting, type UpstreamRequestMeta, type UpstreamTerminal } from "../src/accounting"
import { BudgetOwner } from "../../../evals/runner/budget"

const ROOT = path.resolve(import.meta.dir, "../../..")
const SECRET = "review-native-rejection-private-secret"
const servers: { stop(force?: boolean): unknown }[] = [], owners: BudgetOwner[] = []
afterEach(() => { for (const server of servers.splice(0)) server.stop(true); for (const owner of owners.splice(0)) owner.close() })
const usage = { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
const reply = () => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`)
function barrier() { let release!: () => void; const promise = new Promise<void>(resolve => release = resolve); return { promise, release } }
async function until(fn: () => boolean) { const start = Date.now(); while (!fn()) { if (Date.now() - start > 5000) throw Error("independent barrier timeout"); await Bun.sleep(5) } }
const send = (url: string) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "review-model", input: "synthetic-only", max_output_tokens: 7 }) })

test("独立反例：后置误传原生rejected Promise应有限拒绝且不留下未处理secret", async () => {
  let checks = 0, fetches = 0
  const reserved: UpstreamRequestMeta[] = [], settled: { meta: UpstreamRequestMeta; value: UpstreamTerminal }[] = []
  const accounting: AdapterAccounting = { maxOutputTokens: 32, reserve(meta) { reserved.push(meta) }, settle(meta, value) { settled.push({ meta, value }) } }
  const adapter = startAdapter({ upstreamBaseURL: "http://127.0.0.1:1/v1", apiKey: () => "synthetic-key", accounting,
    requestGuard: (() => ++checks === 1 ? true : Promise.reject(Error(SECRET))) as unknown as AdapterOptions["requestGuard"],
    fetchImpl: (async () => { fetches++; return reply() }) as typeof fetch,
  }); servers.push(adapter)
  const response = await send(`http://127.0.0.1:${adapter.port}/responses`), body = await response.text()
  expect(response.status).toBe(409); expect(JSON.parse(body).error.code).toBe("probe_target_changed")
  expect(body).not.toContain(SECRET); expect(fetches).toBe(0); expect(checks).toBe(2)
  expect(reserved).toHaveLength(1); expect(settled).toHaveLength(1); expect(settled[0]!.meta).toBe(reserved[0])
  expect(settled[0]!.value).toEqual({ outcome: "unknown", reason: "target_changed_before_fetch" })
  await Bun.sleep(10)
})

test("独立反例：另一个预留转unknown后旧fetch仍结原账，重开原账保留unknown预留与停排", async () => {
  const oldResponse = barrier(), secondReserve = barrier()
  let fetches = 0, current = true
  const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { fetches++; await oldResponse.promise; return reply() } }); servers.push(fake)
  const baseURL = `http://127.0.0.1:${fake.port}/v1`, directory = mkdtempSync(path.join(ROOT, ".cache/review-owner-"))
  BudgetOwner.create(directory, { ownerId: "review-owner", limit: 1000 })
  const owner = BudgetOwner.open(directory, { expectedOwnerId: "review-owner", expectedLimit: 1000 }); owners.push(owner)
  owner.registerBatch({ batchId: "review-batch", manifestSha256: "a".repeat(64), approvalRef: "synthetic-only", model: "review-model", endpointId: endpointId(baseURL), maxRequests: 10, maxInputBytes: 100000, maxOutputTokens: 32, reservationTokens: 80 })
  const reserved: UpstreamRequestMeta[] = [], settled: { meta: UpstreamRequestMeta; value: UpstreamTerminal }[] = [], refs: AdapterAccounting[] = []
  const accounting: AdapterAccounting = {
    maxOutputTokens: 32,
    reserve(meta) { refs.push(this); reserved.push(meta); owner.reserve({ ...meta, maxOutputTokens: meta.maxOutputTokens!, batchId: "review-batch", experimentId: "review-experiment", role: "review" }); if (reserved.length === 2) return secondReserve.promise },
    settle(meta, value) { refs.push(this); settled.push({ meta, value }); owner.settle(meta.requestId, value) },
  }
  const start = () => { const server = startAdapter({ upstreamBaseURL: baseURL, apiKey: () => "synthetic-key", accounting, requestGuard: () => current }); servers.push(server); return `http://127.0.0.1:${server.port}/responses` }
  const url = start(), first = send(url); await until(() => fetches === 1)
  const second = send(url); await until(() => reserved.length === 2)
  expect(owner.snapshot()).toMatchObject({ requestCount: 2, outstandingReservation: 160, knownSpent: 0 })
  current = false; secondReserve.release()
  const secondResult = await second
  expect(secondResult.status).toBe(409); expect((await secondResult.json()).error.code).toBe("probe_target_changed")
  expect(fetches).toBe(1); expect(settled).toHaveLength(1); expect(settled[0]!.meta).toBe(reserved[1])
  expect(owner.snapshot()).toMatchObject({ blocked: true, outstandingReservation: 160, knownSpent: 0 })
  oldResponse.release()
  expect(await (await first).text()).toContain("response.completed")
  expect(settled).toHaveLength(2); expect(settled[1]!.meta).toBe(reserved[0]); expect(settled[1]!.value.outcome).toBe("completed")
  for (const ref of refs) expect(ref).toBe(accounting)
  const expected = { requestCount: 2, knownSpent: 14, outstandingReservation: 80, blocked: true, availableTokens: null }
  expect(owner.snapshot()).toMatchObject(expected)
  current = true
  const blocked = await send(start())
  expect(blocked.status).toBe(409); expect((await blocked.json()).error.code).toBe("experiment_budget_blocked")
  expect(reserved).toHaveLength(2); expect(fetches).toBe(1)
  owner.close()
  const journal = readFileSync(path.join(directory, "ledger.jsonl"))
  const reopened = BudgetOwner.open(directory, { expectedOwnerId: "review-owner", expectedLimit: 1000 }); owners.push(reopened)
  expect(reopened.snapshot()).toMatchObject(expected)
  expect(reopened.snapshot().requests.map(row => row.status)).toEqual(["completed", "unknown"])
  expect(reopened.snapshot().requests[1]!.settlement).toMatchObject({ outcome: "unknown", usage: null, reason: "target_changed_before_fetch" })
  expect(readFileSync(path.join(directory, "ledger.jsonl"))).toEqual(journal)
  expect(() => reopened.reserve({ requestId: "extra", batchId: "review-batch", experimentId: "review-experiment", role: "review", model: "review-model", endpointId: endpointId(baseURL), inputBytes: 1, maxOutputTokens: 7 })).toThrow("unresolved")
})
