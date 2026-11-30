import { afterAll, expect, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { providers } from "../src/providers"
import { projectObservations } from "../src/observations"
import { ResearchStateError } from "../src/research-state"
const envNames = ["KILLSTATA_DATA_DIR", "UPSTREAM_BASE_URL", ...providers.flatMap(p => p.envKeys)]
const savedEnv = Object.fromEntries(envNames.map(k => [k, process.env[k]]))
const data = path.resolve(import.meta.dir, "../../../.cache/worker-observations-c1-tests")
process.env.KILLSTATA_DATA_DIR = data; for (const p of providers) for (const key of p.envKeys) process.env[key] = "SYNTHETIC_C1_KEY_123456789"; process.env.UPSTREAM_BASE_URL = "https://synthetic.invalid/v1"
afterAll(() => {
  for (const k of envNames) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k] }
  fs.rmSync(data, { recursive: true, force: true })
})
const { WorkspaceWorker } = await import("../src/worker")
const req = { action: "read", snapshotId: "1".repeat(64), refId: "2".repeat(64), expectedSHA256: "3".repeat(64) }, PRIVATE = "PRIVATE_MODEL_TEXT_CANARY"
async function fixture(handler: (raw: any, context: any, worker: any) => Promise<unknown>) {
  const thread = randomUUID(), id = randomUUID(); let active = "", calls = 0
  const w: any = new WorkspaceWorker(id, { url: "http://127.0.0.1:1/v1", token: "SYNTHETIC_ONLY" }, { researchState: async (raw, context) => { calls++; return handler(raw, context, w) } })
  for (const p of Object.values(w.paths) as string[]) fs.mkdirSync(p, { recursive: true, mode: 0o700 })
  const responses: any[] = [], rpc: any = { serverVersion: "0.166.0", respond(id: unknown, body: unknown) { responses.push({ id, body }) }, async request(method: string) { if (method === "turn/start") { active = randomUUID(); w.onNotification({ method: "turn/started", params: { threadId: thread, turn: { id: active } } }, rpc); return { turn: { id: active } } }; if (method === "turn/interrupt") return {}; throw Error("unexpected fake RPC") } }
  w.rpc = rpc; w.ensure = async () => {}; w.load = async () => {}; w.loaded.add(thread)
  const file = path.join(w.paths.root, "outcomes", thread + ".jsonl"), project = (turn?: string) => projectObservations(fs.readFileSync(file), thread, turn)
  return { w, id, thread, file, responses, project, calls: () => calls, start: async () => { await w.startTurn(thread, PRIVATE); return active }, finish: (status = "completed") => w.onNotification({ method: "turn/completed", params: { threadId: thread, turn: { id: active, status } } }, rpc), request: (requestId: number, raw: unknown) => w.onServerRequest({ id: requestId, method: "item/tool/call", params: { threadId: thread, turnId: active, callId: "state-" + requestId, tool: "research_state", arguments: raw } }) }
}
const response = (raw: any, context: any, w: any) => ({ schema: "killstata_research_state_text", version: 1, workspaceId: w.id, threadId: context.threadId, snapshotId: raw.snapshotId, refId: raw.refId, sha256: raw.expectedSHA256, format: "text", trust: "gateway_record", text: raw.offset === 2 ? "Q" : "😀A", offset: raw.offset ?? 0, nextOffset: raw.offset === 2 ? null : 2, totalChars: 3 })
test("真实Worker只计纯parse拒绝，Unicode实际读区间/不同RPC重复与HTTP隔离", async () => {
  const f = await fixture(async (raw, context, w) => { if (raw.action === "summary") return { schema: "killstata_research_state" }; if (raw.refId === "4".repeat(64)) throw new ResearchStateError("state_invalid"); return response(raw, context, w) }), turn = await f.start()
  await f.request(1, req); await f.request(1, req); await f.request(2, req); await f.request(3, { ...req, offset: 2 }); await f.request(4, { ...req, expectedSHA256: "5".repeat(64) }); await f.request(5, { action: "summary" })
  await f.w.researchStateView(f.thread, req)
  const before = f.calls(); await f.request(6, { action: "read", path: PRIVATE }); expect(f.calls()).toBe(before)
  await f.request(7, { ...req, refId: "4".repeat(64) }); f.finish()
  const p = f.project(turn); expect(p.counts).toMatchObject({ apiParameterRejects: 1, trustedStateReads: 4, repeatedTrustedStateReads: 1, upstreamOutputLimits: 0 }); expect(p.coverage).toBe("complete")
  const raw = fs.readFileSync(f.file, "utf8"); for (const secret of [PRIVATE, req.refId, req.expectedSHA256, "😀A"]) expect(raw).not.toContain(secret)
})
test("取消与旧turn迟到read不记成功或覆盖新turn", async () => {
  let entered!: () => void, release!: () => void; const ready = new Promise<void>(r => { entered = r }), gate = new Promise<void>(r => { release = r })
  const f = await fixture(async (raw, context, w) => { entered(); await gate; return response(raw, context, w) }), old = await f.start(), pending = f.request(1, req); await ready
  await f.w.interrupt(f.thread, old); f.finish("interrupted"); const next = await f.start(); release(); await pending; f.finish()
  expect(f.project(old).counts.trustedStateReads).toBe(0); expect(f.project(next).counts.trustedStateReads).toBe(0); expect(f.responses).toHaveLength(0)
})
test("缺usage仍记录可信incomplete一次，不凭cap或reason自述推截断", async () => {
  const f = await fixture(async () => ({})), turn = await f.start(), meta = { requestId: randomUUID(), threadId: f.thread, turnId: turn, model: PRIVATE, endpointId: "endpoint:" + "7".repeat(64), inputBytes: 1, maxOutputTokens: 256, startedAt: Date.now() }
  for (const phase of ["observed", "sent"] as const) f.w.observeUpstream(phase, meta)
  f.w.observeUpstream("terminal", meta, { outcome: "incomplete" }); f.w.observeUpstream("terminal", meta, { outcome: "incomplete" })
  const other = { ...meta, requestId: randomUUID() }; for (const phase of ["observed", "sent"] as const) f.w.observeUpstream(phase, other)
  f.w.observeUpstream("terminal", other, { outcome: "completed", rawUsage: { prompt_tokens: 1, completion_tokens: 256, total_tokens: 257 }, reason: "max_output_tokens" }); f.finish()
  expect(f.project(turn).counts.upstreamOutputLimits).toBe(1); expect(f.project(turn).reportedTokens).toBeNull(); expect(f.project(turn).counts.upstreamUnknown).toBe(1)
  const raw = fs.readFileSync(f.file, "utf8"); expect(raw).toContain('"responseOutcome":"incomplete"'); expect(raw).not.toContain(PRIVATE)
})
