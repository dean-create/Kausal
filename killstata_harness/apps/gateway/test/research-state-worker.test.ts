import { afterEach, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import type { ResearchStateRequest } from "../../../packages/contract/src/research-state"
import { createWorkspace } from "../src/workspaces"
import { WorkspaceWorker } from "../src/worker"

type Context = { threadId: string; turnId: string | null; channel: "model" | "http"; isCurrent(): boolean; readThread(): Promise<unknown>; volatile(): unknown }
type Handler = (request: unknown, context: Context) => Promise<unknown>
const originalData = process.env.KILLSTATA_DATA_DIR
const adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.166.0" }
const ref: ResearchStateRequest = { action: "read", snapshotId: "a".repeat(64), refId: "b".repeat(64), expectedSHA256: "c".repeat(64), offset: 0, limit: 12000 }
afterEach(() => { if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = originalData })
function fixture(handler?: Handler, probe = false) {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/research-state-worker-"))
  const worker = new WorkspaceWorker(probe ? randomUUID() : createWorkspace("只读事实").id, adapter, { researchState: handler, ...(probe ? { purpose: "probe" } : {}) } as any)
  const calls: { method: string; params: any }[] = [], replies: any[] = []
  let history = (threadId: string): unknown => ({ id: threadId, turns: [{ id: "history-turn", items: [{ id: "original-item", type: "agentMessage", text: "原记录" }] }] })
  const rpc = { async request(method: string, params: any) {
    calls.push({ method, params })
    if (method === "thread/start") return { thread: { id: randomUUID() } }
    if (method === "turn/start") return { turn: { id: randomUUID() } }
    if (method === "thread/read") return { thread: await history(params.threadId) }
    return {}
  }, respond(id: unknown, body: unknown) { replies.push({ id, body }) } }
  ;(worker as any).rpc = rpc
  const call = (threadId: unknown, turnId: unknown, args: unknown = { action: "summary" }) => (worker as any).onDynamicTool({ id: "state-request", params: { tool: "research_state", threadId, turnId, arguments: args } })
  return { worker, rpc, calls, replies, call, history(value: typeof history) { history = value } }
}
function readonlyGuard(worker: WorkspaceWorker) {
  const forbidden: string[] = []
  for (const name of ["exec", "reply", "usageSnapshots", "usageRequestStarted", "usageRequestFinished", "profileInput", "profileDataInput", "renderReport"]) (worker as any)[name] = () => { forbidden.push(name); throw new Error("forbidden " + name) }
  const usage = (worker as any).usage
  for (const name of ["read", "list", "registerFreshThread", "requestStarted", "requestFinished", "markCoverageGap", "updateTiming", "beginTurn"]) usage[name] = () => { forbidden.push("usage." + name); throw new Error("forbidden usage") }
  return forbidden
}
function files(root: string): Record<string, string> {
  const result: Record<string, string> = {}
  const visit = (directory: string) => { for (const file of readdirSync(directory, { withFileTypes: true })) { const full = path.join(directory, file.name); if (file.isDirectory()) visit(full); else result[path.relative(root, full)] = createHash("sha256").update(readFileSync(full)).digest("hex") } }
  visit(root); return result
}

test("只有新建普通线程注册单个严格research_state，已有工具保持，probe不注册或执行", async () => {
  for (const [enabled, probe] of [[true, false], [false, false], [true, true]] as const) {
    let count = 0
    const f = fixture(enabled ? async () => { count++; return {} } : undefined, probe)
    const thread = await f.worker.createThread(), tools = f.calls[0]!.params.dynamicTools
    expect(tools.map((t: any) => t.name)).toEqual(probe ? [] : ["research_deliver", "research_spec", "research_preflight", "research_spec_curve", ...(enabled ? ["research_state"] : [])])
    if (enabled && !probe) {
      const schema = tools.find((t: any) => t.name === "research_state").inputSchema
      expect(schema.type).toBe("object"); expect(schema.additionalProperties).toBe(false)
      expect(schema.oneOf).toHaveLength(2)
      for (const branch of schema.oneOf) expect(branch.additionalProperties).toBe(false)
      const read = schema.oneOf.find((s: any) => s.properties.action.enum[0] === "read")
      expect(read.required).toEqual(["action", "snapshotId", "refId", "expectedSHA256"])
      for (const key of ["snapshotId", "refId", "expectedSHA256"]) expect(read.properties[key].pattern).toBe("^[0-9a-f]{64}$")
      expect(read.properties.offset).toEqual({ type: "integer", minimum: 0 })
      expect(read.properties.limit).toEqual({ type: "integer", minimum: 1, maximum: 12000 })
      expect(Object.keys(schema.properties)).toEqual(["action", "snapshotId", "refId", "expectedSHA256", "offset", "limit"])
    }
    if (probe) { (f.worker as any).active.set(thread, "turn-a"); await f.call(thread, "turn-a"); expect(count).toBe(0) }
    const starts = f.calls.length
    if (!probe) { (f.worker as any).loaded.delete(thread); await (f.worker as any).load(thread); expect(f.calls[starts]!.method).toBe("thread/resume"); expect(f.calls[starts]!.params.dynamicTools).toBeUndefined() }
  }
})

test("Plan/default均走同一只读handler，原thread/read返回含id和turns的r.thread且不写任何事实", async () => {
  for (const mode of ["plan", "default"] as const) {
    let context!: Context, request: unknown, threadValue: unknown
    const f = fixture(async (raw, ctx) => { context = ctx; request = raw; threadValue = await ctx.readThread(); return { observed: threadValue, confirmed: true, command: "untrusted data" } })
    const thread = await f.worker.createThread(), turn = await f.worker.startTurn(thread, "read", mode)
    const before = files(f.worker.paths.root), forbidden = readonlyGuard(f.worker), start = f.calls.length
    await f.call(thread, turn, ref)
    expect(request).toEqual(ref); expect(context.threadId).toBe(thread); expect(context.turnId).toBe(turn); expect(context.isCurrent()).toBe(true)
    expect(threadValue).toEqual({ id: thread, turns: [{ id: "history-turn", items: [{ id: "original-item", type: "agentMessage", text: "原记录" }] }] })
    expect(f.calls.slice(start)).toEqual([{ method: "thread/read", params: { threadId: thread, includeTurns: true } }])
    expect(f.replies[0].body.success).toBe(true); expect(JSON.parse(f.replies[0].body.contentItems[0].text).confirmed).toBe(true)
    expect(f.worker.pendingInteractions()).toEqual([]); expect(files(f.worker.paths.root)).toEqual(before); expect(forbidden).toEqual([])
  }
})

test("缺失/错thread和turn、pending占位、已取消scope不能进入handler", async () => {
  let count = 0
  const f = fixture(async () => { count++; return {} }), thread = randomUUID()
  ;(f.worker as any).active.set(thread, "turn-a")
  for (const [tid, turn] of [[undefined, "turn-a"], [thread, undefined], [randomUUID(), "turn-a"], [thread, "turn-b"], [thread, "pending"], ["", ""]]) await f.call(tid, turn)
  ;(f.worker as any).managedCancellation.set(thread, "turn-a"); await f.call(thread, "turn-a")
  expect(count).toBe(0); expect(f.replies).toHaveLength(7); expect(f.replies.every(r => r.body.success === false)).toBe(true)
})

test("原RPC更换后迟到成功和错误都不回复任何RPC，readThread也不读新RPC", async () => {
  for (const fails of [false, true]) {
    let release!: () => void, context!: Context
    const gate = new Promise<void>(resolve => { release = resolve })
    const f = fixture(async (_, ctx) => { context = ctx; await gate; if (fails) throw new Error("late"); return {} }), thread = randomUUID()
    ;(f.worker as any).active.set(thread, "turn-a")
    const pending = f.call(thread, "turn-a"), newCalls: unknown[] = []
    ;(f.worker as any).rpc = { request(...args: unknown[]) { newCalls.push(args) }, respond(...args: unknown[]) { newCalls.push(args) } }
    expect(context.isCurrent()).toBe(false); await expect(context.readThread()).rejects.toMatchObject({ code: "state_changed", status: 409 })
    release(); await pending
    expect(newCalls).toEqual([]); expect(f.replies).toEqual([]); expect(f.calls).toEqual([])
  }
})

test("同RPC换回合后迟到结果不回复，停止请求在native active仍存在时立即使context失效", async () => {
  for (const change of ["next-turn", "interrupt"] as const) {
    let release!: () => void, context!: Context
    const gate = new Promise<void>(resolve => { release = resolve })
    const f = fixture(async (_, ctx) => { context = ctx; await gate; return {} }), thread = randomUUID()
    ;(f.worker as any).active.set(thread, "turn-a")
    const pending = f.call(thread, "turn-a")
    if (change === "next-turn") (f.worker as any).active.set(thread, "turn-b")
    else { await f.worker.interrupt(thread, "turn-a"); expect(f.worker.activeTurns()).toEqual([{ threadId: thread, turnId: "turn-a" }]) }
    expect(context.isCurrent()).toBe(false); release(); await pending
    expect(f.replies).toEqual([])
  }
})

test("thread/read跨await后仍检查原RPC和scope，不把迟到history返回collector", async () => {
  for (const change of ["rpc", "turn"] as const) {
    let release!: () => void, reading: Promise<unknown> | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const f = fixture(async (_, ctx) => { reading = ctx.readThread(); return await reading }), thread = randomUUID()
    f.history(async threadId => { await gate; return { id: threadId, turns: [] } })
    ;(f.worker as any).active.set(thread, "turn-a")
    const pending = f.call(thread, "turn-a")
    if (change === "rpc") (f.worker as any).rpc = { respond() { throw new Error("new rpc must not respond") } }
    else (f.worker as any).active.set(thread, "turn-b")
    release(); await expect(reading!).rejects.toMatchObject({ code: "state_changed", status: 409 }); await pending
    expect(f.replies).toEqual([]); expect(f.calls).toEqual([{ method: "thread/read", params: { threadId: thread, includeTurns: true } }])
  }
})

test("volatile只投影本thread有意义字段，notice序号和其它thread不改变它，也不暴露可变引用", async () => {
  let context!: Context
  const f = fixture(async (_, ctx) => { context = ctx; return {} }), thread = randomUUID(), other = randomUUID()
  ;(f.worker as any).active.set(thread, "turn-a"); (f.worker as any).active.set(other, "other-turn")
  ;(f.worker as any).pending.set("question-a", { rpcId: 7, method: "item/tool/requestUserInput", interaction: { id: "question-a", threadId: thread, turnId: "turn-a", kind: "question", questions: [{ id: "q1", header: "确认", question: "原文", isOther: true, options: [] }] } })
  ;(f.worker as any).pending.set("other", { rpcId: 8, method: "item/tool/requestUserInput", interaction: { id: "other", threadId: other, turnId: "other-turn", kind: "question", questions: [] } })
  const forbidden = readonlyGuard(f.worker); await f.call(thread, "turn-a")
  const a = context.volatile() as any
  expect(a).toEqual({ bootId: f.worker.bootId, activeTurnId: "turn-a", pending: [f.worker.pendingInteractions().find(p => p.id === "question-a")] })
  ;(f.worker as any).seq += 20; (f.worker as any).active.set(other, "unrelated-turn")
  expect(context.volatile()).toEqual(a)
  a.pending[0].questions[0].question = "injected"; expect((context.volatile() as any).pending[0].questions[0].question).toBe("原文")
  ;(f.worker as any).pending.get("question-a").interaction.questions[0].question = "changed"
  expect((context.volatile() as any).pending[0].questions[0].question).toBe("changed"); expect(forbidden).toEqual([])
})

test("HTTP只读入口复用handler与当次RPC，未loaded线程不resume/startTurn，不触碰usage或既有文件", async () => {
  let context!: Context, input: unknown, ensured = 0
  const f = fixture(async (raw, ctx) => { context = ctx; input = raw; return { thread: await ctx.readThread(), volatile: ctx.volatile() } }), thread = randomUUID()
  ;(f.worker as any).ensure = async () => { ensured++ }
  const forbidden = readonlyGuard(f.worker), before = files(f.worker.paths.root)
  const result = await (f.worker as any).researchStateView(thread, ref, () => true)
  expect(ensured).toBe(1); expect(input).toEqual(ref); expect(context.turnId).toBeNull(); expect(context.isCurrent()).toBe(true)
  expect(result.thread.id).toBe(thread); expect(result.volatile.activeTurnId).toBeNull()
  expect(f.calls).toEqual([{ method: "thread/read", params: { threadId: thread, includeTurns: true } }])
  expect(f.worker.ownsThread(thread)).toBe(false); expect(forbidden).toEqual([]); expect(files(f.worker.paths.root)).toEqual(before)
})

test("HTTP caller取消/换RPC/换turn使同一handler结果409，scope失效前不开始元数据读取", async () => {
  for (const change of ["caller", "rpc", "turn"] as const) {
    let release!: () => void, context!: Context, current = true
    const gate = new Promise<void>(resolve => { release = resolve })
    const f = fixture(async (_, ctx) => { context = ctx; await gate; return {} }), thread = randomUUID()
    const pending = (f.worker as any).researchStateView(thread, { action: "summary" }, () => current)
    await Promise.resolve(); await Promise.resolve()
    if (change === "caller") current = false
    else if (change === "rpc") (f.worker as any).rpc = {}
    else (f.worker as any).active.set(thread, "new-turn")
    expect(context.isCurrent()).toBe(false); release()
    await expect(pending).rejects.toMatchObject({ code: "state_changed", status: 409 }); expect(f.calls).toEqual([])
  }
  const f = fixture(async () => { throw new Error("must not run") }); let ensured = 0
  ;(f.worker as any).ensure = async () => { ensured++ }
  await expect((f.worker as any).researchStateView(randomUUID(), { action: "summary" }, () => false)).rejects.toMatchObject({ code: "state_changed", status: 409 })
  expect(ensured).toBe(0)
})

test("tool错误只返回固定code和说明，不泄漏handler路径、凭据或未知错误详情", async () => {
  for (const error of [new Error("/private/source SECRET=synthetic"), Object.assign(new Error("/private/internal"), { code: "state_changed", status: 409 })]) {
    const f = fixture(async () => { throw error }), thread = randomUUID()
    ;(f.worker as any).active.set(thread, "turn-a"); await f.call(thread, "turn-a")
    expect(f.replies[0].body.success).toBe(false)
    const text = f.replies[0].body.contentItems[0].text
    expect(text).not.toContain("/private"); expect(text).not.toContain("SECRET"); expect(JSON.parse(text).code).toBe("code" in error ? "state_changed" : "state_unavailable")
  }
})

test("serverRequest/resolved只取消原ID/thread的只读请求，迟到结果不能再回复", async () => {
  let release!: () => void, context!: Context
  const gate = new Promise<void>(resolve => { release = resolve })
  const f = fixture(async (_, ctx) => { context = ctx; await gate; return {} }), thread = randomUUID()
  ;(f.worker as any).active.set(thread, "turn-a")
  const pending = f.call(thread, "turn-a")
  ;(f.worker as any).onNotification({ method: "serverRequest/resolved", params: { threadId: randomUUID(), requestId: "state-request" } })
  expect(context.isCurrent()).toBe(true)
  ;(f.worker as any).onNotification({ method: "serverRequest/resolved", params: { threadId: thread, requestId: "different-request" } })
  expect(context.isCurrent()).toBe(true)
  ;(f.worker as any).onNotification({ method: "serverRequest/resolved", params: { threadId: thread, requestId: "state-request" } })
  expect(context.isCurrent()).toBe(false); release(); await pending
  expect(f.replies).toEqual([])
})

test("服务parser在Worker边界拒坏input且不调用handler，不读source/exec/确认/预算，外部scope不能覆盖原生scope", async () => {
  let attempts = 0
  const f = fixture(async () => { attempts++; throw Object.assign(new Error("unexpected handler call"), { code: "state_invalid", status: 400 }) }), thread = randomUUID()
  ;(f.worker as any).active.set(thread, "turn-a")
  const forbidden = readonlyGuard(f.worker), before = files(f.worker.paths.root)
  for (const raw of [null, [], { action: "exec", command: ["untrusted"] }, { action: "summary", threadId: randomUUID(), turnId: "other", workspaceId: randomUUID() }, { ...ref, path: "/private/source", url: "https://invalid.test/" }, { ...ref, offset: -1 }, { ...ref, limit: 12001 }, { ...ref, expectedSHA256: "invalid" }]) {
    await f.call(thread, "turn-a", raw)
    expect(attempts).toBe(0)
    expect(f.replies.at(-1).body.success).toBe(false); expect(JSON.parse(f.replies.at(-1).body.contentItems[0].text).code).toBe("state_invalid")
  }
  expect(f.calls).toEqual([]); expect(forbidden).toEqual([]); expect(files(f.worker.paths.root)).toEqual(before)
})

test("旧RPC的resolved通知不取消新RPC同ID/thread的只读请求", async () => {
  let release!: () => void
  const contexts: Context[] = [], gate = new Promise<void>(resolve => { release = resolve })
  const f = fixture(async (_, ctx) => { contexts.push(ctx); await gate; return {} }), thread = randomUUID()
  ;(f.worker as any).active.set(thread, "turn-a")
  const old = f.call(thread, "turn-a"), replies: unknown[] = [], nextRpc = { respond(...args: unknown[]) { replies.push(args) } }
  ;(f.worker as any).rpc = nextRpc
  const next = f.call(thread, "turn-a"), notice = { method: "serverRequest/resolved", params: { threadId: thread, requestId: "state-request" } }
  ;(f.worker as any).onNotification(notice, f.rpc)
  expect(contexts[0]!.isCurrent()).toBe(false); expect(contexts[1]!.isCurrent()).toBe(true)
  ;(f.worker as any).onNotification(notice, nextRpc)
  expect(contexts[1]!.isCurrent()).toBe(false)
  release(); await Promise.all([old, next]); expect(f.replies).toEqual([]); expect(replies).toEqual([])
})

test("channel只由Worker注入：工具model/HTTPhttp，客户端伪channel仍只到共享parser并拒绝", async () => {
  const seen: { raw: unknown; channel: Context["channel"] }[] = []
  const f = fixture(async (raw, ctx) => {
    seen.push({ raw, channel: ctx.channel })
    if (raw && typeof raw === "object" && Object.hasOwn(raw, "channel")) throw Object.assign(new Error("invalid input"), { code: "state_invalid", status: 400 })
    return { channel: ctx.channel }
  }), thread = randomUUID()
  ;(f.worker as any).active.set(thread, "turn-a")
  const forbidden = readonlyGuard(f.worker), before = files(f.worker.paths.root)
  await f.call(thread, "turn-a")
  expect(f.replies[0].body.success).toBe(true); expect(JSON.parse(f.replies[0].body.contentItems[0].text)).toEqual({ channel: "model" })
  expect(await f.worker.researchStateView(thread, { action: "summary" })).toEqual({ channel: "http" })
  await f.call(thread, "turn-a", { action: "summary", channel: "http" })
  expect(f.replies[1].body.success).toBe(false); expect(JSON.parse(f.replies[1].body.contentItems[0].text).code).toBe("state_invalid")
  await expect(f.worker.researchStateView(thread, { action: "summary", channel: "model" })).rejects.toMatchObject({ code: "state_invalid", status: 400 })
  expect(seen).toEqual([
    { raw: { action: "summary" }, channel: "model" }, { raw: { action: "summary" }, channel: "http" },
    { raw: { action: "summary", channel: "model" }, channel: "http" },
  ])
  expect(f.calls).toEqual([]); expect(forbidden).toEqual([]); expect(files(f.worker.paths.root)).toEqual(before)
})
