// 固定Target与真实Codex init；仅127假上游，计费只用合成owner。
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import * as adapterModule from "../../../packages/model-adapter/src/server"
import type { AdapterAccounting, UpstreamRequestMeta, UpstreamTerminal } from "../../../packages/model-adapter/src/accounting"
import { endpointId } from "../../../packages/model-adapter/src/accounting"
import { BudgetOwner } from "../../../evals/runner/budget"
import { CodexRpc, harnessRoot } from "../../../packages/codex-client/src/rpc"
import { createProbeTargetSource } from "../src/probe-target"
import { startProbeWorker } from "../src/probe-worker"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace, listWorkspaces } from "../src/workspaces"
import * as settings from "../src/settings"
import type { RuntimeIdentity } from "../src/runtime-identity"
const pinned = fs.readFileSync(path.join(harnessRoot, "codex.lock"), "utf8").match(/^runtime=npm:@openai\/codex@([0-9.]+)$/m)![1]!
const originalAdapter = adapterModule.startAdapter, originalInit = CodexRpc.prototype.init, originalCall = CodexRpc.prototype.call, originalClose = CodexRpc.prototype.closeAndWait
const SECRET = "synthetic-factory-secret"
type Handle = Awaited<ReturnType<typeof startProbeWorker>>
let directory: string, saved: string | undefined, rpcs: CodexRpc[], handles: Handle[], adapters: { options: adapterModule.AdapterOptions; server: ReturnType<typeof originalAdapter>; url: string }[], services: { stop(force?: boolean): unknown }[], owners: BudgetOwner[], methods: string[], initGate: ReturnType<typeof barrier> | undefined, initEntered: boolean, failInit: boolean
function barrier() { let release!: () => void; const promise = new Promise<void>(r => release = r); return { promise, release } }
async function until(f: () => boolean, ms = 10000) { const at = Date.now(); while (!f()) { if (Date.now() - at > ms) throw Error("synthetic factory wait exceeded"); await Bun.sleep(5) } }
const exited = (r: CodexRpc) => r.child.exitCode !== null || r.child.signalCode !== null
beforeEach(() => {
  saved = process.env.KILLSTATA_DATA_DIR; directory = fs.mkdtempSync(path.join(harnessRoot, ".cache/probe-factory-test-")); process.env.KILLSTATA_DATA_DIR = directory
  rpcs = []; handles = []; adapters = []; services = []; owners = []; methods = []; initGate = undefined; initEntered = false; failInit = false
  spyOn(adapterModule, "startAdapter").mockImplementation(options => { const server = originalAdapter(options); adapters.push({ options, server, url: `http://127.0.0.1:${server.port}/v1/responses` }); return server })
  spyOn(CodexRpc.prototype, "init").mockImplementation(async function(this: CodexRpc) { rpcs.push(this); if (failInit) throw Error(SECRET + " http://private/path"); const result = await originalInit.call(this); initEntered = true; await initGate?.promise; return result })
  spyOn(CodexRpc.prototype, "call").mockImplementation(function(this: CodexRpc, method, params, timeout) { methods.push(method); return originalCall.call(this, method, params, Math.min(timeout ?? 10000, 10000)) })
})
afterEach(async () => {
  initGate?.release()
  for (const h of handles) await h.close().catch(() => {})
  for (const r of rpcs) await originalClose.call(r)
  for (const a of adapters) await a.server.stop(true)
  for (const s of services) await s.stop(true)
  for (const o of owners) o.close()
  mock.restore(); if (saved === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = saved
})
const reply = () => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "synthetic factory ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\ndata: [DONE]\n\n`)
async function fixture(hooks: { reserve?: () => void | Promise<void>; reply?: () => Response | Promise<Response>; version?: string; ordinary?: boolean } = {}) {
  const received: { url: string; auth: string | null; body: any }[] = [], reservations: UpstreamRequestMeta[] = [], settlements: { meta: UpstreamRequestMeta; terminal: UpstreamTerminal }[] = [], contexts: AdapterAccounting[] = []
  const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { received.push({ url: req.url, auth: req.headers.get("authorization"), body: await req.json() }); return hooks.reply?.() ?? reply() } }); services.push(fake)
  const baseURL = `http://127.0.0.1:${fake.port}/v1`, controlDir = path.join(directory, randomUUID()); fs.mkdirSync(controlDir)
  BudgetOwner.create(controlDir, { ownerId: "synthetic-factory-owner", limit: null })
  const owner = BudgetOwner.open(controlDir, { expectedOwnerId: "synthetic-factory-owner", expectedLimit: null }); owners.push(owner)
  owner.registerBatch({ batchId: "factory-batch", manifestSha256: "a".repeat(64), approvalRef: "synthetic-only", model: "Fixed-Factory-Model", endpointId: endpointId(baseURL), maxRequests: 10, maxInputBytes: 500000, maxOutputTokens: 32, reservationTokens: 80 })
  const accounting: AdapterAccounting = { maxOutputTokens: 32,
    reserve(meta) { contexts.push(this); reservations.push(meta); owner.reserve({ ...meta, maxOutputTokens: meta.maxOutputTokens!, batchId: "factory-batch", experimentId: "synthetic-factory", role: "test" }); return hooks.reserve?.() },
    settle(meta, terminal) { contexts.push(this); settlements.push({ meta, terminal }); owner.settle(meta.requestId, terminal) },
  }
  const runtimeState = { current: true }, runtime = { read: async (): Promise<RuntimeIdentity> => ({ availability: "available", mode: "dev_source", adapterDigest: "a".repeat(64), codexDigest: "b".repeat(64), codexVersion: hooks.version ?? pinned, bunVersion: Bun.version }), checkCurrent: () => runtimeState.current }
  const experiment = { providerId: "zhipu" as const, upstream: { baseURL, apiKey: SECRET, model: "Fixed-Factory-Model", imageInput: false, maxTokensField: "max_completion_tokens" as const, extraBody: { reasoning_split: true } }, accounting, controlDir }
  if (hooks.ordinary) { settings.saveSettings({ provider: "deepseek", model: "Fixed-Factory-Model", baseURL }); settings.saveApiKey("deepseek", SECRET) }
  const capture = async () => { const source = createProbeTargetSource({ runtime, bootId: "factoryBoot", probeVersion: "factory/v1", ...(hooks.ordinary ? {} : { experiment }) }); const meta = await source.metadata(); if (meta.availability !== "available") throw Error("synthetic metadata unavailable"); const target = await source.capture(meta.bindingId); if (target.availability !== "available") throw Error("synthetic capture unavailable"); return target }
  return { target: await capture(), capture, runtimeState, experiment, accounting, owner, received, reservations, settlements, contexts }
}
function send(a = adapters.at(-1)!) { return fetch(a.url, { method: "POST", headers: { authorization: `Bearer ${a.options.requireToken}`, "content-type": "application/json" }, body: JSON.stringify({ model: "caller-model", input: [{ role: "user", content: "synthetic factory request" }], max_output_tokens: 7 }) }) }
async function start(target: Awaited<ReturnType<typeof fixture>>["target"], options: Parameters<typeof startProbeWorker>[1] = {}) { const h = await startProbeWorker(target, options); handles.push(h); return h }
async function failure(p: Promise<unknown>, code: string) { const error = await p.then(() => undefined, e => e); expect(error).toMatchObject({ name: "ProbeWorkerError", code }); expect(String(error.message)).not.toContain(SECRET); expect(String(error.message)).not.toContain("http://"); expect(String(error.message)).not.toContain(directory); expect(error).not.toHaveProperty("cause"); return error }
async function stopped(a = adapters.at(-1)!) { expect(await fetch(a.url, { keepalive: false }).then(() => false, () => true)).toBe(true) }
function noResearch() { expect(methods.some(m => m.startsWith("thread/") || m.startsWith("turn/"))).toBe(false) }

test("旧目标/预取消/坏model在资源前拒绝，无Adapter或child及配置凭据重读", async () => {
  const f = await fixture(), reads = [spyOn(settings, "resolveUpstream"), spyOn(settings, "resolveUpstreamConfig"), spyOn(settings, "captureProbeCredential"), spyOn(settings, "apiKeyFor")]
  f.runtimeState.current = false; await failure(start(f.target), "target_changed")
  f.runtimeState.current = true; const fresh = await f.capture(), signal = AbortSignal.abort(); await failure(start(fresh, { signal }), "cancelled")
  await failure(start({ ...fresh, modelId: "different-model" }), "invalid_target")
  expect(adapters).toHaveLength(0); expect(rpcs).toHaveLength(0); expect(fs.existsSync(path.join(directory, "probes"))).toBe(false); for (const read of reads) expect(read).not.toHaveBeenCalled()
})
test("真实capture到init只创建私有Worker；固定引用/provider/scope/版本且模型0", async () => {
  const f = await fixture(), reads = [spyOn(settings, "resolveUpstream"), spyOn(settings, "resolveUpstreamConfig"), spyOn(settings, "captureProbeCredential"), spyOn(settings, "apiKeyFor")], h = await start(f.target), a = adapters[0]!
  expect(Object.keys(h).sort()).toEqual(["bindingId", "close", "worker"]); expect(h.bindingId).toBe(f.target.bindingId); expect(a.options.resolve!()).toBe(f.target.upstream); expect(a.options.accounting).toBe(f.accounting); expect(a.options.requestGuard!()).toBe(true)
  expect(f.target.providerId).toBe("zhipu"); expect((h.worker as any).adapter).toMatchObject({ modelId: f.target.modelId, expectedCodexVersion: pinned, deniedRoots: [f.experiment.controlDir] }); expect((h.worker as any).probe).toBe(true)
  expect(h.worker.paths.root).toBe(path.join(directory, "probes", h.worker.id)); expect(listWorkspaces()).toEqual([]); expect(rpcs[0]!.serverVersion).toBe(pinned); expect(f.received).toHaveLength(0); noResearch(); for (const read of reads) expect(read).not.toHaveBeenCalled()
  await h.close(); expect(exited(rpcs[0]!)).toBe(true); await stopped(a)
}, 15000)
test("异步init期间外层target变更不换upstream/accounting/function/binding/version或scope", async () => {
  const f = await fixture(); initGate = barrier(); const original = { upstream: f.target.upstream, accounting: f.target.accounting, bindingId: f.target.bindingId, modelId: f.target.modelId, roots: [...f.target.deniedRoots] }, pending = start(f.target)
  await until(() => initEntered); const oldCurrent = f.target.isCurrent; f.target.upstream = { baseURL: "http://127.0.0.1:1", apiKey: "replaced", model: "replaced" }; f.target.accounting = { ...f.accounting }; f.target.isCurrent = () => false; f.target.bindingId = "0".repeat(64); f.target.modelId = "replaced"; f.target.expectedCodexVersion = "0.0.0"; f.target.deniedRoots = []
  initGate.release(); const h = await pending; expect(h.bindingId).toBe(original.bindingId); expect(adapters[0]!.options.resolve!()).toBe(original.upstream); expect(adapters[0]!.options.accounting).toBe(original.accounting); expect(adapters[0]!.options.requestGuard!()).toBe(oldCurrent()); expect((h.worker as any).adapter).toMatchObject({ modelId: original.modelId, expectedCodexVersion: pinned, deniedRoots: original.roots })
}, 15000)
test("普通用户capture无accounting也能init，不创建实验会计", async () => { const f = await fixture({ ordinary: true }), h = await start(f.target); expect(f.target.accounting).toBeUndefined(); expect(adapters[0]!.options.accounting).toBeUndefined(); expect(f.reservations).toEqual([]); noResearch(); await h.close() }, 15000)
test("真实Codex假上游短回合：实际wire固定、原会计this、无Domain工具", async () => {
  const f = await fixture(), h = await start(f.target), events: any[] = []; h.worker.subscribe(e => events.push(e)); const thread = await h.worker.createThread(); await h.worker.startTurn(thread, "synthetic factory: reply ok")
  await until(() => events.some(e => e.type === "turn.completed" && e.threadId === thread)); expect(events.find(e => e.type === "turn.completed").status).toBe("completed"); expect(f.received).toHaveLength(1)
  const wire = f.received[0]!; expect(wire.url).toBe(f.experiment.upstream.baseURL + "/chat/completions"); expect(wire.auth).toBe(`Bearer ${SECRET}`); expect(wire.body).toMatchObject({ model: f.target.modelId, stream: true, stream_options: { include_usage: true }, max_completion_tokens: 32, reasoning_split: true }); expect(wire.body).not.toHaveProperty("max_tokens")
  const tools = wire.body.tools.map((t: any) => t.function.name); expect(tools).toContain("exec_command"); expect(tools).not.toContain("research_spec"); expect(tools).not.toContain("research_deliver"); expect(f.contexts).toHaveLength(2); for (const c of f.contexts) expect(c).toBe(f.accounting); expect(f.settlements[0]!.meta).toBe(f.reservations[0]); expect(f.owner.snapshot()).toMatchObject({ knownSpent: 14, outstandingReservation: 0 }); expect(listWorkspaces()).toEqual([])
}, 20000)
for (const kind of ["version", "init", "changed", "cancelled"] as const) test(`${kind}初始化失败终态：child真实退出、Adapter关闭且无thread/model`, async () => {
  const f = await fixture({ version: kind === "version" ? "0.0.0" : pinned }), controller = new AbortController(); if (kind === "init") failInit = true; if (kind === "changed" || kind === "cancelled") initGate = barrier()
  const pending = start(f.target, { signal: controller.signal }); if (initGate) { await until(() => initEntered); if (kind === "changed") f.runtimeState.current = false; else controller.abort(); expect(exited(rpcs[0]!)).toBe(false); initGate.release() }
  await failure(pending, kind === "changed" ? "target_changed" : kind === "cancelled" ? "cancelled" : "initialization_failed"); expect(rpcs).toHaveLength(1); expect(exited(rpcs[0]!)).toBe(true); expect(f.received).toHaveLength(0); noResearch(); await stopped()
}, 15000)
test("已有run和非法run拒绝不覆盖原字节；已创建Adapter关闭且spawn0", async () => {
  const f = await fixture(), runId = randomUUID(), dir = path.join(directory, "probes", runId); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "keep"), SECRET)
  await failure(start(f.target, { runId }), "initialization_failed"); expect(fs.readFileSync(path.join(dir, "keep"), "utf8")).toBe(SECRET); expect(rpcs).toHaveLength(0); await stopped()
  await failure(start(f.target, { runId: "../invalid" }), "initialization_failed"); expect(rpcs).toHaveLength(0); await stopped()
})
test("并发close共享promise，先封guard，等Worker退出再停Adapter；不杀ordinary", async () => {
  const f = await fixture(), h = await start(f.target), a = adapters[0]!, gate = barrier(), originalStop = h.worker.stopAndWait.bind(h.worker), order: string[] = []
  const ordinary = new WorkspaceWorker(createWorkspace("ordinary").id, { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "ordinary", expectedCodexVersion: pinned }); await ordinary.ensure(); const ordinaryRpc = rpcs[1]!
  const stop = spyOn(h.worker, "stopAndWait").mockImplementation(async () => { order.push("worker"); await gate.promise; await originalStop(); order.push("exited") })
  const rawStop = a.server.stop.bind(a.server); spyOn(a.server, "stop").mockImplementation(async force => { order.push("adapter"); return rawStop(force) })
  const first = h.close(), second = h.close(); expect(first).toBe(second); expect(a.options.requestGuard!()).toBe(false); expect((await send(a)).status).toBe(409); expect(order).toEqual(["worker"]); gate.release(); await first; expect(stop).toHaveBeenCalledTimes(1); expect(order).toEqual(["worker", "exited", "adapter"]); expect(exited(ordinaryRpc)).toBe(false); await ordinary.stopAndWait(); await stopped(a)
}, 20000)
test("目标变化后旧已fetch请求仍known结原账，新请求0reserve/0fetch", async () => {
  const gate = barrier(), f = await fixture({ reply: async () => { await gate.promise; return reply() } }), h = await start(f.target), pending = send()
  try { await until(() => f.received.length === 1); f.runtimeState.current = false; gate.release(); expect(await (await pending).text()).toContain("response.completed"); expect((await send()).status).toBe(409); expect(f.received).toHaveLength(1); expect(f.reservations).toHaveLength(1); expect(f.settlements).toHaveLength(1); expect(f.settlements[0]!.meta).toBe(f.reservations[0]); expect(f.contexts.every(x => x === f.accounting)).toBe(true); expect(f.owner.snapshot()).toMatchObject({ knownSpent: 14, outstandingReservation: 0 }); await h.close() } finally { gate.release() }
}, 15000)
test("reserve期间失效保unknown预留，重建factory同accounting在reserve前halt", async () => {
  const gate = barrier(); let entered = false; const f = await fixture({ reserve: async () => { entered = true; await gate.promise } }), h = await start(f.target), pending = send()
  try { await until(() => entered); f.runtimeState.current = false; gate.release(); expect((await pending).status).toBe(409); expect(f.received).toHaveLength(0); expect(f.settlements).toHaveLength(1); expect(f.settlements[0]!.terminal).toEqual({ outcome: "unknown", reason: "target_changed_before_fetch" }); expect(f.owner.snapshot()).toMatchObject({ knownSpent: 0, outstandingReservation: 80, blocked: true }); await h.close(); f.runtimeState.current = true; await start(await f.capture()); const response = await send(); expect(response.status).toBe(409); expect(await response.text()).toContain("experiment_budget_blocked"); expect(f.reservations).toHaveLength(1); expect(f.received).toHaveLength(0); expect(adapters[1]!.options.accounting).toBe(f.accounting) } finally { gate.release() }
}, 20000)
test("active signal取消关闭真实child/listener，重复close不新spawn且unknown仍原账", async () => {
  const gate = barrier(), f = await fixture({ reply: async () => { await gate.promise; return reply() } }), signal = new AbortController(), h = await start(f.target, { signal: signal.signal }), thread = await h.worker.createThread(); await h.worker.startTurn(thread, "synthetic wait")
  try { await until(() => f.received.length === 1); signal.abort(); await h.close(); expect(exited(rpcs[0]!)).toBe(true); await stopped(); expect(rpcs).toHaveLength(1); expect(f.settlements).toHaveLength(1); expect(f.settlements[0]!.terminal.outcome).toBe("unknown"); expect(f.contexts.every(x => x === f.accounting)).toBe(true); expect(f.owner.snapshot()).toMatchObject({ outstandingReservation: 80, blocked: true }); await h.close(); expect(rpcs).toHaveLength(1) } finally { gate.release() }
}, 20000)
for (const [name, guard] of [["undefined", () => undefined], ["null", () => null], ["number", () => 1], ["string", () => "true"], ["resolvedPromise", () => Promise.resolve(true)], ["rejectedPromise", () => Promise.reject(Error(SECRET))]] as const) test(`入口isCurrent严格true，坏返回${name}在资源前拒绝`, async () => {
  const f = await fixture(); f.target.isCurrent = guard as any
  await failure(start(f.target), "target_changed"); expect(adapters).toHaveLength(0); expect(rpcs).toHaveLength(0)
})
test("捕获current以原receiver执行；抛secret也只有限拒绝", async () => {
  const f = await fixture(), target = { ...f.target, isCurrent() { expect(this).toBe(target); return true } }, h = await start(target); await h.close()
  await failure(start({ ...f.target, isCurrent() { throw Error(SECRET + " http://private/path") } }), "target_changed"); expect(adapters).toHaveLength(1)
}, 15000)
test("关闭无法确认不报成功，有限错误且仍停Adapter，共用失败promise", async () => {
  const f = await fixture(), h = await start(f.target), stop = h.worker.stopAndWait.bind(h.worker), hook = spyOn(h.worker, "stopAndWait").mockImplementation(async () => { await stop(); throw Error(SECRET + " http://private/path") })
  const a = h.close(), b = h.close(); expect(a).toBe(b); await failure(a, "cleanup_unconfirmed"); expect(exited(rpcs[0]!)).toBe(true); await stopped(); expect(hook).toHaveBeenCalledTimes(1); hook.mockRestore()
}, 15000)
test("close摘除signal listener；close后的abort不新增清理或spawn", async () => {
  const f = await fixture(), controller = new AbortController(), add = spyOn(controller.signal, "addEventListener"), remove = spyOn(controller.signal, "removeEventListener"), h = await start(f.target, { signal: controller.signal }), stop = spyOn(h.worker, "stopAndWait")
  expect(add).toHaveBeenCalledTimes(1); const listener = add.mock.calls[0]![1]; await h.close(); expect(remove.mock.calls[0]).toEqual(["abort", listener]); controller.abort(); await h.close(); expect(stop).toHaveBeenCalledTimes(1); expect(rpcs).toHaveLength(1)
}, 15000)
test("同步退出事件重入close仍共享一次清理，Adapter只能在child退出后停止", async () => {
  const f = await fixture(), h = await start(f.target), a = adapters[0]!, rawStop = a.server.stop.bind(a.server), stoppedAfterExit: boolean[] = []; let nested: Promise<void> | undefined
  h.worker.subscribe(e => { if (e.type === "worker.status" && e.status === "exited") nested = h.close() })
  spyOn(a.server, "stop").mockImplementation(async force => { stoppedAfterExit.push(exited(rpcs[0]!)); return rawStop(force) })
  const first = h.close(); await first; expect(stoppedAfterExit).toEqual([true]); expect(nested).toBe(first); await stopped(a)
}, 15000)
test("最终current同步检查中触发取消也不能返回已关闭Worker", async () => {
  const f = await fixture(), controller = new AbortController(), original = f.target.isCurrent; let checks = 0
  f.target.isCurrent = function() { if (++checks === 2) controller.abort(); return original.call(this) }
  await failure(start(f.target, { signal: controller.signal }), "cancelled"); expect(checks).toBe(2); expect(exited(rpcs[0]!)).toBe(true); noResearch(); expect(f.received).toHaveLength(0); await stopped()
}, 15000)
for (const action of ["close", "abort"] as const) test(`${action}终态后raw probe Worker ensure/createThread真拒，0新增spawn`, async () => {
  const f = await fixture(), controller = new AbortController(), h = await start(f.target, { signal: controller.signal })
  if (action === "abort") controller.abort(); await h.close(); expect(exited(rpcs[0]!)).toBe(true)
  const error = await h.worker.ensure().then(() => undefined, e => e); expect(rpcs).toHaveLength(1); expect(error).toMatchObject({ code: "initialization_failed" }); await expect(h.worker.createThread()).rejects.toMatchObject({ code: "initialization_failed" }); await expect(h.worker.startTurn("synthetic-closed", "must not send")).rejects.toMatchObject({ code: "initialization_failed" }); expect(h.worker.activeTurns()).toEqual([]); expect(rpcs).toHaveLength(1); expect(f.received).toHaveLength(0); noResearch(); await stopped()
}, 15000)
test("ordinary Worker stopAndWait后仍可ensure重开，probe terminal不扩散普通研究", async () => {
  const worker = new WorkspaceWorker(createWorkspace("restartable ordinary").id, { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "ordinary", expectedCodexVersion: pinned })
  await worker.ensure(); const first = rpcs[0]!; await worker.stopAndWait(); expect(exited(first)).toBe(true); await worker.ensure(); expect(rpcs).toHaveLength(2); expect(exited(rpcs[1]!)).toBe(false); await worker.stopAndWait(); expect(exited(rpcs[1]!)).toBe(true)
}, 15000)
for (const action of ["close", "abort"] as const) test(`${action}同步封住已退出RPC的late ensure，不等清理微任务才标终态`, async () => {
  const f = await fixture(), controller = new AbortController(), h = await start(f.target, { signal: controller.signal }); await h.worker.stopAndWait(); expect(exited(rpcs[0]!)).toBe(true)
  if (action === "abort") controller.abort(); const closing = h.close(), late = h.worker.ensure().then(() => undefined, e => e); await closing; const error = await late
  expect(rpcs).toHaveLength(1); expect(error).toMatchObject({ code: "initialization_failed" }); noResearch(); expect(f.received).toHaveLength(0); await stopped()
}, 15000)
