import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { BudgetOwner } from "../../../evals/runner/budget"
import { endpointId, type AdapterAccounting } from "../../../packages/model-adapter/src/accounting"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const root = path.resolve(import.meta.dir, "../../.."), data = mkdtempSync(path.join(root, ".cache/experiment-gateway-")), control = mkdtempSync(path.join(root, ".cache/experiment-control-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = ""
const model = "approved-synthetic-model", bodies: any[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { bodies.push(await req.json()); return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "synthetic completed" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }) } })
const baseURL = `http://127.0.0.1:${upstream.port}/v1`
process.env.UPSTREAM_BASE_URL = baseURL
BudgetOwner.create(control, { ownerId: "synthetic-plan", limit: 1000 }); const owner = BudgetOwner.open(control, { expectedOwnerId: "synthetic-plan", expectedLimit: 1000 })
owner.registerBatch({ batchId: "batch", manifestSha256: "a".repeat(64), approvalRef: "synthetic-fixture-not-human", model, endpointId: endpointId(baseURL), maxRequests: 1, maxInputBytes: 100000, maxOutputTokens: 32, reservationTokens: 80 })
const accounting: AdapterAccounting = { maxOutputTokens: 32, reserve(meta) { owner.reserve({ ...meta, maxOutputTokens: meta.maxOutputTokens!, batchId: "batch", experimentId: "experiment", role: "test" }) }, settle(meta, terminal) { owner.settle(meta.requestId, terminal) } }
const { startGateway } = await import("../src/http")
const gateway = startGateway({ port: 0, experiment: { accounting, upstream: { baseURL, apiKey: "synthetic-explicit-key", model }, controlDir: control } } as any)
const origin = `http://127.0.0.1:${gateway.server.port}`, headers = { origin, cookie: `ks_session=${gateway.session}`, "content-type": "application/json" }
let phase = "setup", requestNo = 0
const pendingHTTP = new Map<number, { method: string; path: string }>()
const request = async (method: string, p: string, body?: unknown) => {
  const id = ++requestNo; pendingHTTP.set(id, { method, path: p })
  try { return await fetch(origin + p, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }) }
  finally { pendingHTTP.delete(id) }
}
async function until(test: () => Promise<boolean>, ms = 15000) { const at = Date.now(); while (!(await test())) { if (Date.now() - at > ms) throw new Error("experiment gateway timeout"); await Bun.sleep(20) } }
afterAll(() => {
  if (phase !== "done") {
    const budget = owner.snapshot()
    console.error("EXPERIMENT_TEST_DIAGNOSTICS", JSON.stringify({ phase, pendingHTTP: [...pendingHTTP.values()], upstreamCalls: bodies.length, budget: { knownSpent: budget.knownSpent, outstandingReservation: budget.outstandingReservation, blocked: budget.blocked }, workers: [...gateway.workers.values()].map((w) => { const rpc = (w as any).rpc; return { starting: !!(w as any).starting, active: w.activeTurns(), pid: rpc?.child.pid, exitCode: rpc?.child.exitCode, signalCode: rpc?.child.signalCode, pendingRPC: rpc?.waiters.size, recentMethods: rpc?.notes.slice(-20).map((m: any) => m.method) } }) }))
  }
  gateway.stop(); upstream.stop(true); owner.close(); rmSync(data, { recursive: true, force: true }); rmSync(control, { recursive: true, force: true })
})

test("可信实验上游/模型/凭据只在后端生效，实际Codex请求全部扣同owner", async () => {
  phase = "create-workspace"
  const ws = (await (await request("POST", "/api/workspaces", { name: "experiment fixture" })).json()).id
  phase = "create-thread"
  const thread = (await (await request("POST", `/api/workspaces/${ws}/threads`)).json()).id
  phase = "health-and-config"
  const health = await (await request("GET", "/api/health")).json()
  expect(health).toMatchObject({ model, modelConfigured: true }); expect(JSON.stringify(health)).not.toContain("synthetic-explicit-key")
  const config = readFileSync(path.join(data, "workspaces", ws, "codex-home/config.toml"), "utf8")
  expect(config).toContain(`model = "${model}"`); expect(config).toContain(control)
  const catalog = JSON.parse(readFileSync(path.join(data, "workspaces", ws, "codex-home/model-catalog.json"), "utf8"))
  expect(JSON.stringify(catalog)).toContain(model)
  phase = "first-turn-post"
  const first = await request("POST", `/api/workspaces/${ws}/threads/${thread}/turns`, { text: "synthetic", ownerId: "forged", experimentId: "forged" })
  expect(first.status).toBe(202)
  phase = "first-turn-and-settlement"
  await until(async () => { const s = await (await request("GET", `/api/workspaces/${ws}/state`)).json(); return !s.active.length && owner.snapshot().knownSpent === 14 })
  expect(bodies).toHaveLength(1); expect(bodies[0].model).toBe(model); expect(bodies[0].max_tokens).toBe(32)
  expect(owner.snapshot().requests[0]).toMatchObject({ experimentId: "experiment", role: "test" })
  phase = "second-turn-post"
  expect((await request("POST", `/api/workspaces/${ws}/threads/${thread}/turns`, { text: "cannot extend approved request count" })).status).toBe(202)
  phase = "second-turn-ended"
  await until(async () => !(await (await request("GET", `/api/workspaces/${ws}/state`)).json()).active.length)
  expect(bodies).toHaveLength(1); expect(owner.snapshot().requestCount).toBe(1)
  phase = "done"
}, 60000)
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
