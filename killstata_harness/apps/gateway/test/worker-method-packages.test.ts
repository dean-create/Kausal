import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtempSync } from "node:fs"
import path from "node:path"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace } from "../src/workspaces"

const original = process.env.KILLSTATA_DATA_DIR
afterEach(() => { if (original === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = original })
async function setup(mode: "default" | "plan" = "default", probe = false) {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/worker-methods-"))
  const calls: any[] = [], replies: any[] = []; let wait: Promise<void> | undefined, current: (() => boolean) | undefined, handled = 0
  const handler = async (raw: unknown, context: any) => { handled++; current = context.isCurrent; expect(current!()).toBe(true); if (wait) await wait; return { kind: "method_package_data", raw, grantsExecution: false } }
  const worker = new WorkspaceWorker(probe ? randomUUID() : createWorkspace("本地方法工具").id, { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.166.0" }, { methods: handler, ...(probe ? { purpose: "probe" } : {}) } as any)
  const rpc = { async request(method: string, params: any) { calls.push({ method, params }); if (method === "thread/start") return { thread: { id: randomUUID() } }; if (method === "turn/start") return { turn: { id: randomUUID() } }; return {} }, respond(id: unknown, result: unknown) { replies.push({ id, result }) } }
  ;(worker as any).rpc = rpc
  const thread = await worker.createThread(), turn = await worker.startTurn(thread, "synthetic", mode)
  const invoke = (threadId = thread, turnId = turn) => (worker as any).onDynamicTool({ id: "original-method-request", params: { tool: "research_methods", threadId, turnId, arguments: { action: "search", query: "panel", tags: [] } } })
  return { worker, rpc, thread, turn, calls, replies, invoke, get handled() { return handled }, get current() { return current }, gate(p: Promise<void>) { wait = p } }
}
test("new thread registers the actual schema and Plan can read without execution permission", async () => {
  const f = await setup("plan"), tools = f.calls.find(c => c.method === "thread/start").params.dynamicTools
  const tool = tools.find((t: any) => t.name === "research_methods"); expect(tool).toBeDefined()
  expect(JSON.stringify(tool.inputSchema)).not.toContain('"enable"'); expect(JSON.stringify(tool.inputSchema)).toContain('"materialize"')
  await f.invoke(); expect(f.handled).toBe(1); expect(f.replies[0].id).toBe("original-method-request"); expect(f.replies[0].result.success).toBe(true)
  expect(JSON.parse(f.replies[0].result.contentItems[0].text).grantsExecution).toBe(false)
  const p = await setup("default", true); expect(p.calls.find(c => c.method === "thread/start").params.dynamicTools).toEqual([])
})
test("ended scope, resolved request, changed RPC and late cancellation cannot publish method data", async () => {
  for (const kind of ["resolve", "turn", "rpc", "cancel"]) {
    const f = await setup(); let release!: () => void; f.gate(new Promise(r => release = r)); const pending = f.invoke()
    expect(f.handled).toBe(1)
    if (kind === "resolve") (f.worker as any).onNotification({ method: "serverRequest/resolved", params: { requestId: "original-method-request", threadId: f.thread } })
    if (kind === "turn") (f.worker as any).active.delete(f.thread)
    if (kind === "rpc") (f.worker as any).rpc = { respond() { throw Error("old request reached new RPC") } }
    if (kind === "cancel") (f.worker as any).managedCancellation.set(f.thread, f.turn)
    expect(f.current!()).toBe(false); release(); await pending; expect(f.replies).toEqual([])
  }
  const wrong = await setup(); await wrong.invoke(randomUUID()); expect(wrong.handled).toBe(0); expect(wrong.replies[0].result.success).toBe(false)
})
