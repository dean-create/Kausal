// 通知注入反例；不假称Codex运行版实际发送过乱序/重复通知。
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import path from "node:path"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const data = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/usage-order-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "synthetic-order-no-model"
const { createWorkspace } = await import("../src/workspaces")
const { WorkspaceWorker } = await import("../src/worker")
const { TurnMonitor } = await import("../src/circuit")
afterAll(() => rmSync(data, { recursive: true, force: true }))
const THREAD_ID = "00000000-0000-4000-8000-000000000001"
function fixture() {
  let now = 0
  const worker: any = new WorkspaceWorker(createWorkspace("synthetic order").id, { url: "http://127.0.0.1:1", token: "synthetic" })
  worker.monitor = new TurnMonitor(() => {}, () => now)
  const notify = (method: string, id: string) => worker.onNotification({ method, params: { threadId: THREAD_ID, turn: { id, status: "interrupted" } } })
  return { worker, at: (n: number) => now = n, start: (id: string) => notify("turn/started", id), end: (id: string) => notify("turn/completed", id) }
}
test("旧u1完成不能结束正在运行的u2或结算u2计时", () => {
  const f = fixture(); f.start("u1"); f.at(100); f.end("u1"); f.at(200); f.start("u2"); f.at(300); f.end("u1")
  expect(f.worker.activeTurns()).toEqual([{ threadId: THREAD_ID, turnId: "u2" }])
  expect(f.worker.usageSnapshots()[0].timing).toMatchObject({ turnId: "u2", phase: "running", activeMs: 100 })
})
test("已结束u1的重复started不能复活active或monitor", () => {
  const f = fixture(); f.start("u1"); f.at(100); f.end("u1"); f.at(200); f.start("u1")
  expect(f.worker.activeTurns()).toEqual([]); expect(f.worker.monitor.has(THREAD_ID)).toBe(false)
  expect(f.worker.usageSnapshots()[0].timing.phase).toBe("ended")
})
test("cleanup终结的回合也不能被旧started复活", () => {
  const f = fixture(); f.start("u1"); f.at(100); f.worker.cleanup(); f.at(200); f.start("u1")
  expect(f.worker.activeTurns()).toEqual([]); expect(f.worker.usageSnapshots()[0].timing.phase).toBe("unknown")
})
test("RPC响应先填active，首次started通知仍必须建立计时与快照", async () => {
  const f = fixture(); f.worker.rpc = { request: async () => ({ turn: { id: "u1" } }) }; f.worker.loaded.add(THREAD_ID)
  expect(await f.worker.startTurn(THREAD_ID, "synthetic")).toBe("u1")
  expect(f.worker.monitor.has(THREAD_ID)).toBe(false)
  f.at(100); f.start("u1")
  expect(f.worker.monitor.has(THREAD_ID)).toBe(true)
  expect(f.worker.usageSnapshots()[0].timing).toMatchObject({ turnId: "u1", phase: "running", startedAt: 100 })
})
test("ACK与完成在同次stdio派发，await恢复后不能复活已完成回合", async () => {
  const f = fixture(); f.worker.loaded.add(THREAD_ID)
  f.worker.rpc = { request(method: string) {
    if (method === "thread/read") return Promise.resolve({ thread: { turns: [] } })
    if (method !== "turn/start") throw new Error("unexpected synthetic RPC")
    return new Promise((resolve) => { f.start("u1"); resolve({ turn: { id: "u1" } }); f.at(100); f.end("u1") })
  } }
  expect(await f.worker.startTurn(THREAD_ID, "synthetic")).toBe("u1")
  expect(f.worker.activeTurns()).toEqual([])
  expect(f.worker.monitor.has(THREAD_ID)).toBe(false)
  expect(f.worker.usageSnapshots()[0].timing.phase).toBe("ended")
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
