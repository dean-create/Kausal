import { afterEach, expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtempSync } from "node:fs"
import path from "node:path"
import * as deliveries from "../src/delivery"
import { isDelivered } from "../src/gate"
import { createWorkspace } from "../src/workspaces"
import { WorkspaceWorker } from "../src/worker"
const originalData = process.env.KILLSTATA_DATA_DIR
const adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic" }
afterEach(() => { if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = originalData })
function fixture() {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/delivery-scope-"))
  const worker = new WorkspaceWorker(createWorkspace("delivery scope").id, adapter), thread = randomUUID(), turn = randomUUID(), replies: any[] = [], calls: any[] = [], events: any[] = []
  const rpc = { async request(method: string, params: any) { calls.push({ method, params }); return { exitCode: 0, stdout: "fixture", stderr: "" } }, respond(id: unknown, body: unknown) { replies.push({ id, body }) } }
  ;(worker as any).rpc = rpc; (worker as any).active.set(thread, turn); worker.syncLedger = async () => {}; worker.subscribe(e => events.push(e))
  const value: any = { id: randomUUID(), threadId: thread, title: "fixture", summary: "scope only", createdAt: 1, files: [], verification: "unverified", reproduction: { status: "not_requested", files: [], note: "fixture" }, inputs: [], environment: {} }
  const call = () => (worker as any).onDynamicTool({ id: 7, params: { tool: "research_deliver", threadId: thread, turnId: turn, arguments: { title: "fixture", summary: "scope", files: ["file.md"] } } })
  return { worker, rpc, thread, turn, replies, calls, events, value, call }
}
test("交付绑定原scope并以原rpc的repro执行，成功才mark", async () => {
  const f = fixture(); let scope: (() => boolean) | undefined
  const stub = spyOn(deliveries, "createDelivery").mockImplementation((async (_w: unknown, _thread: string, _args: unknown, exec: any, current: any) => { scope = current; await exec(["fixed"], f.worker.paths.repro, 50, { PYTHONPATH: "fixed-clone/src", PYTHONHASHSEED: "0" }); return f.value }) as any)
  try {
    await f.call(); expect(typeof scope).toBe("function"); expect(scope!()).toBe(true)
    expect(f.calls[0].params.permissionProfile).toBe("repro"); expect(f.calls[0].params.env.PYTHONPATH).toBe("fixed-clone/src"); expect(f.replies[0].body.success).toBe(true); expect(isDelivered(f.worker.paths, f.turn)).toBe(true)
  } finally { stub.mockRestore() }
})
test("停止发生在syncLedger等待中时不开始交付，Plan也拒绝", async () => {
  for (const plan of [false, true]) {
    const f = fixture(); let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve }), stub = spyOn(deliveries, "createDelivery").mockResolvedValue(f.value)
    if (plan) (f.worker as any).managedTurnContexts.set(f.thread, { mode: "plan" })
    else f.worker.syncLedger = async () => gate
    try {
      const pending = f.call(); if (!plan) await f.worker.interrupt(f.thread, f.turn); release?.(); await pending
      expect(stub).not.toHaveBeenCalled(); expect(isDelivered(f.worker.paths, f.turn)).toBe(false); expect(f.events.some(e => e.type === "delivery.created")).toBe(false)
    } finally { stub.mockRestore() }
  }
})
test("等待createDelivery后换RPC不回复新RPC、不发成功事件或mark", async () => {
  const f = fixture(); let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve }), newReplies: unknown[] = []
  const stub = spyOn(deliveries, "createDelivery").mockImplementation((async () => { await gate; return f.value }) as any)
  try {
    const pending = f.call(); await Promise.resolve(); (f.worker as any).rpc = { respond(...args: unknown[]) { newReplies.push(args) } }; release(); await pending
    expect(newReplies).toEqual([]); expect(f.replies).toEqual([]); expect(isDelivered(f.worker.paths, f.turn)).toBe(false); expect(f.events.some(e => e.type === "delivery.created")).toBe(false)
  } finally { stub.mockRestore() }
})
test("停止后迟到的复现Exec不发命令且scope失效", async () => {
  const f = fixture(); let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve }); let scope: (() => boolean) | undefined
  const stub = spyOn(deliveries, "createDelivery").mockImplementation((async (_w: unknown, _t: unknown, _a: unknown, exec: any, current: any) => { scope = current; await gate; await exec(["must-not-run"], f.worker.paths.repro, 50); return f.value }) as any)
  try {
    const pending = f.call(); await Promise.resolve(); await f.worker.interrupt(f.thread, f.turn); release(); await pending
    expect(typeof scope).toBe("function"); expect(scope!()).toBe(false); expect(f.calls.some(c => c.method === "command/exec")).toBe(false); expect(f.replies[0].body.success).toBe(false)
  } finally { stub.mockRestore() }
})
