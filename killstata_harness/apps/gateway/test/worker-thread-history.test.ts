// 固定Native已实测legacy+真实name可保存空线程；本文件只做合成RPC边界回归。
import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync } from "node:fs"
import path from "node:path"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace } from "../src/workspaces"
import { paths } from "../src/config"

const AREA = path.join(paths.harnessRoot, ".cache/s09-native-history-20261115/revision-03"), originalData = process.env.KILLSTATA_DATA_DIR
afterEach(() => { if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = originalData })
const empty = (id: string) => Error(`thread/read: thread ${id} is not materialized yet; includeTurns is unavailable before first user message`)
const metadata = (id: string) => ({ id, historyMode: "legacy", name: "original title", turns: [], arbitraryMetadata: { kept: true } })
type Handler = (method: string, params: any) => unknown | Promise<unknown>
function fixture(handler: Handler) {
  const dir = path.join(AREA, "fixtures"); mkdirSync(dir, { recursive: true })
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(dir, "history-"))
  const worker = new WorkspaceWorker(createWorkspace("history only").id, { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic" })
  const calls: { method: string; params: any }[] = []
  const rpc = { async request(method: string, params: any) { calls.push({ method, params }); return await handler(method, params) } }
  ;(worker as any).rpc = rpc
  const context = (id: string, isCurrent: () => boolean = () => true) => (worker as any).researchStateContext(rpc, id, null, isCurrent, "http")
  return { worker, rpc, calls, context }
}

test("new thread explicitly chooses legacy history while original permissions, instructions and tools stay intact", async () => {
  const id = randomUUID(), f = fixture(() => ({ thread: { id } }))
  expect(await f.worker.createThread()).toBe(id)
  expect(f.calls).toHaveLength(1); expect(f.calls[0]!.method).toBe("thread/start")
  const params = f.calls[0]!.params
  expect(params.historyMode).toBe("legacy"); expect(params.permissions).toBe("research"); expect(params.approvalPolicy).toBe("on-request"); expect(params.cwd).toBe(f.worker.paths.outputs)
  expect(typeof params.baseInstructions).toBe("string"); expect(typeof params.developerInstructions).toBe("string")
  expect(params.dynamicTools.map((tool: any) => tool.name)).toEqual(["research_deliver", "research_spec", "research_preflight", "research_spec_curve"])
  expect(Object.keys(params).sort()).toEqual(["approvalPolicy", "baseInstructions", "cwd", "developerInstructions", "dynamicTools", "historyMode", "permissions"])
})

test("successful full history keeps original params, metadata, exact user text and complete tool fields", async () => {
  const id = randomUUID(), turns = [{ id: "original-turn", status: "completed", error: null, items: [{ id: "user", type: "userMessage", content: [{ type: "text", text: "  original\r\n " }] }, { id: "tool", type: "commandExecution", command: "synthetic", aggregatedOutput: "FULL\nOUTPUT", exitCode: 17, extra: { kept: true } }] }]
  const full = { ...metadata(id), turns }, f = fixture(() => ({ thread: full }))
  expect(await f.worker.readThread(id)).toEqual({ turns })
  expect(await f.context(id).readThread()).toEqual(full)
  expect(f.calls).toEqual(Array.from({ length: 2 }, () => ({ method: "thread/read", params: { threadId: id, includeTurns: true } })))
})

test("only same-ID includeTurns before-first-message fact allows metadata-backed empty history", async () => {
  const id = randomUUID(), m = metadata(id), f = fixture((method, params) => {
    expect(method).toBe("thread/read")
    if (params.includeTurns) throw empty(id)
    return { thread: m }
  })
  expect(await f.worker.readThread(id)).toEqual({ turns: [] })
  expect(await f.context(id).readThread()).toEqual(m)
  expect(f.calls).toEqual(Array.from({ length: 2 }, () => [
    { method: "thread/read", params: { threadId: id, includeTurns: true } },
    { method: "thread/read", params: { threadId: id, includeTurns: false } },
  ]).flat())
})

test("unsupported and foreign empty errors are not swallowed; invalid or nonempty metadata is rejected", async () => {
  const id = randomUUID()
  for (const error of [Error("thread/read: list_turns is not supported yet"), empty(randomUUID()), Error(empty(id).message + " extra"), Error("synthetic unrelated failure")]) {
    const f = fixture(() => { throw error })
    await expect(f.worker.readThread(id)).rejects.toBe(error)
    expect(f.calls).toEqual([{ method: "thread/read", params: { threadId: id, includeTurns: true } }])
  }
  for (const thread of [{ ...metadata(randomUUID()) }, { id, turns: [{ id: "existing-turn", items: [] }] }, { id }, { id, turns: null }, null]) {
    const f = fixture((_, params) => { if (params.includeTurns) throw empty(id); return { thread } })
    await expect(f.worker.readThread(id)).rejects.toThrow("研究记录协议无效")
    expect(f.calls).toEqual([
      { method: "thread/read", params: { threadId: id, includeTurns: true } },
      { method: "thread/read", params: { threadId: id, includeTurns: false } },
    ])
  }
})

test("successful, failed and empty-history awaits never cross original RPC or fact scope", async () => {
  const id = randomUUID()
  for (const change of ["rpc", "scope"]) for (const boundary of ["full-success", "full-empty", "metadata-success", "metadata-error"]) {
    let current = true, switched = false, foreignCalls = 0, f: ReturnType<typeof fixture>
    const next = { async request() { foreignCalls++; return {} } }
    f = fixture((_, params) => {
      const stage = params.includeTurns ? boundary === "full-success" ? "full-success" : "full-empty" : boundary
      if (stage === boundary && !switched) { switched = true; if (change === "rpc") (f.worker as any).rpc = next; else current = false }
      if (params.includeTurns) { if (boundary === "full-success") return { thread: metadata(id) }; throw empty(id) }
      if (boundary === "metadata-error") throw Error("synthetic old RPC failure")
      return { thread: metadata(id) }
    })
    await expect(f.context(id, () => current).readThread()).rejects.toMatchObject({ code: "state_changed" })
    expect(switched).toBe(true); expect(foreignCalls).toBe(0)
  }
  const f = fixture(() => ({ thread: metadata(id) })); let callsOnNew = 0
  const request = (f.rpc as any).request
  ;(f.rpc as any).request = async (...args: any[]) => { const r = await request(...args); (f.worker as any).rpc = { request() { callsOnNew++; return {} } }; return r }
  await expect(f.worker.readThread(id)).rejects.toMatchObject({ code: "state_changed" }); expect(callsOnNew).toBe(0)
})
