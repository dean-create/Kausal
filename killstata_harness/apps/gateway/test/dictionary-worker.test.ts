import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtempSync } from "node:fs"
import path from "node:path"
import { createWorkspace } from "../src/workspaces"
import { WorkspaceWorker, type DictionaryToolContext, type DictionaryToolHandler } from "../src/worker"

const originalData = process.env.KILLSTATA_DATA_DIR
const adapter = { url: "http://127.0.0.1:1/v1", token: "fake", modelId: "deepseek-flash", expectedCodexVersion: "0.166.0" }
afterEach(() => { if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = originalData })
function fixture(handler?: DictionaryToolHandler, probe = false) {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/dictionary-worker-"))
  const id = probe ? randomUUID() : createWorkspace("合成字典").id
  const worker = new WorkspaceWorker(id, adapter, { ...(probe ? { purpose: "probe" as const } : {}), dictionary: handler })
  const calls: { method: string; params: any }[] = [], replies: unknown[] = []
  const rpc = { async request(method: string, params: any) { calls.push({ method, params }); return { thread: { id: randomUUID() } } }, respond(id: unknown, body: unknown) { replies.push({ id, body }) } }
  ;(worker as any).rpc = rpc
  return { worker, calls, replies, rpc }
}

test("只有已连接的普通Web线程注册字典工具，CLI与probe保原池", async () => {
  const handler: DictionaryToolHandler = async () => ({ source: "model" })
  for (const [callback, probe, expected] of [[undefined, false, false], [handler, false, true], [handler, true, false]] as const) {
    const f = fixture(callback, probe); await f.worker.createThread()
    const tools = f.calls.find(c => c.method === "thread/start")!.params.dynamicTools.map((t: any) => t.name)
    expect(tools.includes("research_dictionary")).toBe(expected)
    expect(tools).toHaveLength(probe ? 0 : expected ? 5 : 4)
  }
})

test("真实回合不匹配时拒绝，await后旧结果不能写给新rpc", async () => {
  let release!: () => void, context: DictionaryToolContext | undefined, calls = 0
  const wait = new Promise<void>(resolve => { release = resolve })
  const f = fixture(async (_, ctx) => { calls++; context = ctx; await wait; return { source: "model" } })
  const threadId = randomUUID(), message = { id: 7, params: { tool: "research_dictionary", threadId, turnId: "turn-a", arguments: { action: "read", inputName: "data.csv" } } }
  await (f.worker as any).onDynamicTool(message)
  expect(calls).toBe(0); expect((f.replies[0] as any).body.success).toBe(false)
  f.replies.length = 0; (f.worker as any).active.set(threadId, "turn-a")
  const pending = (f.worker as any).onDynamicTool(message)
  expect(calls).toBe(1); expect(context!.isCurrent()).toBe(true)
  const newReplies: unknown[] = []; (f.worker as any).rpc = { respond(...args: unknown[]) { newReplies.push(args) } }
  release(); await pending
  expect(context!.isCurrent()).toBe(false); expect(f.replies).toEqual([]); expect(newReplies).toEqual([])
})

test("同rpc取消后context立即失效，成功回复不能越过结束边界", async () => {
  let release!: () => void, context: DictionaryToolContext | undefined
  const wait = new Promise<void>(resolve => { release = resolve })
  const f = fixture(async (_, ctx) => { context = ctx; await wait; return { source: "model" } }), threadId = randomUUID()
  ;(f.worker as any).active.set(threadId, "turn-a")
  const pending = (f.worker as any).onDynamicTool({ id: 8, params: { tool: "research_dictionary", threadId, turnId: "turn-a", arguments: {} } })
  ;(f.worker as any).active.delete(threadId); expect(context!.isCurrent()).toBe(false)
  release(); await pending
  expect((f.replies[0] as any).body.success).toBe(false)
})
