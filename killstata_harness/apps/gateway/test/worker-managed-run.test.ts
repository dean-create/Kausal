import { afterEach, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync } from "node:fs"
import path from "node:path"
import { createWorkspace } from "../src/workspaces"
import { WorkspaceWorker } from "../src/worker"

const originalData = process.env.KILLSTATA_DATA_DIR
const adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.166.0" }
type Handler = (id: string, context: any, exec: any) => Promise<unknown>
afterEach(() => { if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = originalData })
function fixture(handler?: Handler, probe = false) {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/managed-run-worker-"))
  const worker = new WorkspaceWorker(probe ? randomUUID() : createWorkspace("fixed run").id, adapter, { managedRun: handler, ...(probe ? { purpose: "probe" as const } : {}) })
  const calls: { method: string; params: any }[] = [], replies: any[] = []
  let early: ((threadId: string, turnId: string) => Promise<void>) | undefined
  const rpc = { async request(method: string, params: any) {
    calls.push({ method, params })
    if (method === "thread/start") return { thread: { id: randomUUID() } }
    if (method === "turn/start") { const turnId = randomUUID(); if (early) await early(params.threadId, turnId); return { turn: { id: turnId } } }
    return { exitCode: 0, stdout: "synthetic", stderr: "" }
  }, respond(id: unknown, body: unknown) { replies.push({ id, body }) } }
  ;(worker as any).rpc = rpc
  const call = (threadId: string, turnId: string, args: unknown = { specId: "a".repeat(16) }) => (worker as any).onDynamicTool({ id: "run-request", params: { threadId, turnId, tool: "research_run", arguments: args } })
  return { worker, calls, replies, rpc, call, setEarly(callback: typeof early) { early = callback } }
}

test("只有注入服务的managed线程注册research_run，free、CLI与probe不暴露受管执行", async () => {
  for (const [enabled, probe, profile, expected] of [
    [true, false, "managed", true],
    [true, false, "free", false],
    [false, false, "managed", false],
    [true, true, "free", false],
  ] as const) {
    const f = fixture(enabled ? async () => ({}) : undefined, probe), thread = await f.worker.createThread({ profile })
    const tools = f.calls[0]!.params.dynamicTools
    const names = tools.map((t: any) => t.name)
    expect(names.includes("research_run")).toBe(expected)
    expect(names).toHaveLength(probe ? 0 : profile === "managed" ? (expected ? 3 : 2) : 4)
    if (!probe) {
      const specTool = tools.find((t: any) => t.name === "research_spec")
      expect("execution" in specTool.inputSchema.properties).toBe(false)
      await f.worker.startTurn(thread, "synthetic")
      expect(!!f.calls.find(c => c.method === "turn/start")!.params.collaborationMode).toBe(enabled)
    }
  }
})

test("上下文SHA来自真实发送的mode文本，固定Exec仅使用repro档案", async () => {
  let context: any
  const f = fixture(async (id, ctx, exec) => { context = ctx; await exec(["synthetic-fixed-command"], f.worker.paths.repro, { PYTHONPATH: "fixed-code/src", PYTHONDONTWRITEBYTECODE: "1" }, 1234); return { specId: id } })
  const thread = await f.worker.createThread({ profile: "managed" }), turn = await f.worker.startTurn(thread, "run")
  await f.call(thread, turn)
  const wire = f.calls.find(c => c.method === "turn/start")!.params.collaborationMode
  expect(context.mode).toBe("default"); expect(context.modeDeveloperInstructionsSHA256).toBe(createHash("sha256").update(wire.settings.developer_instructions).digest("hex"))
  expect(context.isCurrent()).toBe(true)
  const command = f.calls.find(c => c.method === "command/exec")!.params
  expect(command.permissionProfile).toBe("repro"); expect(command.env.PYTHONPATH).toBe("fixed-code/src"); expect(command.command).toEqual(["synthetic-fixed-command"])
  expect(f.replies[0].body.success).toBe(true)
})

test("Plan和模型额外参数在服务前真实拒绝", async () => {
  let count = 0; const f = fixture(async () => { count++; return {} }), thread = await f.worker.createThread({ profile: "managed" })
  const turn = await f.worker.startTurn(thread, "plan", "plan"); await f.call(thread, turn)
  expect(count).toBe(0); expect(f.replies[0].body.success).toBe(false)
  ;(f.worker as any).onNotification({ method: "turn/completed", params: { threadId: thread, turn: { id: turn, status: "interrupted" } } })
  const next = await f.worker.startTurn(thread, "default")
  for (const args of [{ specId: "bad" }, { specId: "a".repeat(16), command: ["untrusted"] }, { specId: "a".repeat(16), binding: {} }]) await f.call(thread, next, args)
  expect(count).toBe(0); expect(f.calls.some(c => c.method === "command/exec")).toBe(false)
})

test("停止请求立即阻断后续Exec而保原native active", async () => {
  let release!: () => void, context: any
  const gate = new Promise<void>(resolve => { release = resolve })
  const f = fixture(async (_, ctx, exec) => { context = ctx; await gate; await exec(["must-not-run"], f.worker.paths.repro, {}, 10); return {} })
  const thread = await f.worker.createThread({ profile: "managed" }), turn = await f.worker.startTurn(thread, "run"), request = f.call(thread, turn)
  expect(context.isCurrent()).toBe(true); await f.worker.interrupt(thread, turn); expect(context.isCurrent()).toBe(false)
  release(); await request
  expect(f.calls.some(c => c.method === "command/exec")).toBe(false); expect(f.worker.activeTurns()).toEqual([{ threadId: thread, turnId: turn }]); expect(f.replies[0].body.success).toBe(false)
})

test("started通知可早于start回复，旧RPC结果不交新RPC", async () => {
  let observed = false
  const f = fixture(async (_, ctx) => { observed = ctx.isCurrent(); return {} }), thread = await f.worker.createThread({ profile: "managed" })
  f.setEarly(async (id, turnId) => { (f.worker as any).onNotification({ method: "turn/started", params: { threadId: id, turn: { id: turnId } } }); await f.call(id, turnId) })
  await f.worker.startTurn(thread, "early"); expect(observed).toBe(true); expect(f.replies[0].body.success).toBe(true)
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve }), late = fixture(async () => { await gate; return {} })
  const t = await late.worker.createThread({ profile: "managed" }), turn = await late.worker.startTurn(t, "late"), request = late.call(t, turn)
  const newReplies: unknown[] = []; (late.worker as any).rpc = { respond(...args: unknown[]) { newReplies.push(args) } }; release(); await request
  expect(newReplies).toEqual([]); expect(late.replies).toEqual([])
})

test("direct-locators：tool说明可直接引用result/artifacts且候选/Plan边界保持", async () => {
  const f = fixture(async () => ({ kind: "candidate_run", status: "experimental", independent: "unverified" })), thread = await f.worker.createThread({ profile: "managed" })
  const tool = f.calls[0]!.params.dynamicTools.find((item: any) => item.name === "research_run")
  for (const text of ["result", "artifacts", "research_deliver", "experimental", "Plan 模式不能执行"]) expect(tool.description).toContain(text)
  expect(tool.inputSchema.required).toEqual(["specId"]); expect(Object.keys(tool.inputSchema.properties)).toEqual(["specId"])
  const turn = await f.worker.startTurn(thread, "candidate"); await f.call(thread, turn)
  const body = JSON.parse(f.replies[0].body.contentItems[0].text)
  expect(body.status).toBe("experimental"); expect(body.independent).toBe("unverified"); expect(body).not.toHaveProperty("artifacts")
  let count = 0
  const plan = fixture(async () => { count++; return { status: "completed", artifacts: [] } }), planThread = await plan.worker.createThread({ profile: "managed" }), planTurn = await plan.worker.startTurn(planThread, "plan", "plan")
  await plan.call(planThread, planTurn); expect(count).toBe(0); expect(plan.replies[0].body.success).toBe(false)
  expect(JSON.parse(plan.replies[0].body.contentItems[0].text)).not.toHaveProperty("artifacts")
})
