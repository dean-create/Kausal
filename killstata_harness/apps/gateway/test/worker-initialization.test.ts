// 真实锁定Codex只初始化；unknown getter/init错误是明确合成注入，不发模型turn。
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import path from "node:path"
import { CodexRpc, harnessRoot } from "../../../packages/codex-client/src/rpc"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace } from "../src/workspaces"
import * as home from "../src/codex-home"

const pinned = readFileSync(path.join(harnessRoot, "codex.lock"), "utf8").match(/^runtime=npm:@openai\/codex@([0-9.]+)$/m)![1]!
const SECRET = "synthetic-worker-init-secret", names = ["KILLSTATA_DATA_DIR", "KILLSTATA_GATE"]
const originalInit = CodexRpc.prototype.init, originalCall = CodexRpc.prototype.call, originalClose = CodexRpc.prototype.closeAndWait, originalSpawn = childProcess.spawn
let saved: Map<string, string | undefined>, modelRequests: number, spawnCount: number, failInit: boolean, unknownVersion: boolean
let canary: ReturnType<typeof Bun.serve>, rpcs: CodexRpc[], workers: WorkspaceWorker[], methods: string[], events: any[], prepare: ReturnType<typeof spyOn>, closes: CodexRpc[]
beforeEach(() => {
  saved = new Map(names.map(name => [name, process.env[name]])); process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(harnessRoot, ".cache/worker-init-")); process.env.KILLSTATA_GATE = "off"
  modelRequests = 0; spawnCount = 0; failInit = false; unknownVersion = false; rpcs = []; workers = []; methods = []; events = []; closes = []
  canary = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { modelRequests++; return new Response("unexpected initialization model request", { status: 500 }) } })
  spyOn(childProcess, "spawn").mockImplementation(((...args: any[]) => { spawnCount++; return (originalSpawn as any)(...args) }) as typeof childProcess.spawn)
  prepare = spyOn(home, "prepareCodexHome")
  spyOn(CodexRpc.prototype, "call").mockImplementation(function(this: CodexRpc, method, params, timeout) { methods.push(method); return originalCall.call(this, method, params, Math.min(timeout ?? 25000, 25000)) })
  spyOn(CodexRpc.prototype, "init").mockImplementation(async function(this: CodexRpc) { rpcs.push(this); if (unknownVersion) Object.defineProperty(this, "serverVersion", { get: () => null }); if (failInit) throw Error(SECRET + " /synthetic/private"); return originalInit.call(this) })
  spyOn(CodexRpc.prototype, "closeAndWait").mockImplementation(async function(this: CodexRpc, timeout) { closes.push(this); return originalClose.call(this, timeout) })
})
afterEach(async () => {
  // 原红/撤close变异也必须清掉本测试自己的真实child，不靠进程退出或60秒超时。
  for (const worker of workers) await worker.stopAndWait()
  for (const rpc of rpcs) await originalClose.call(rpc)
  canary.stop(true); mock.restore()
  for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value }
})
function fixture(expected: unknown = undefined, includeExpected = true) {
  const adapter = { url: `http://127.0.0.1:${canary.port}/v1`, token: "synthetic-worker-init-token", modelId: "synthetic-worker-init-model", ...(includeExpected ? { expectedCodexVersion: expected as string | undefined } : {}) }
  const worker = new WorkspaceWorker(createWorkspace("synthetic initialization").id, adapter); workers.push(worker); worker.subscribe(event => events.push(event))
  return worker
}
const exited = (rpc: CodexRpc) => rpc.child.exitCode !== null || rpc.child.signalCode !== null
async function failure(promise: Promise<unknown>, code: string) {
  const error = await promise.then(() => undefined, value => value)
  expect(error).toBeInstanceOf(Error)
  expect(error).toMatchObject({ name: "WorkerInitializationError", code })
  expect(String(error?.message)).not.toContain(SECRET); expect(String(error?.message)).not.toContain("/synthetic/private")
  expect(error).not.toHaveProperty("cause")
  return error
}
function noResearch(worker: WorkspaceWorker) {
  expect(methods.filter(method => /^(thread\/|turn\/|hooks\/|config\/batchWrite)/.test(method))).toEqual([])
  expect(modelRequests).toBe(0); expect((worker as any).rpc).toBeUndefined(); expect((worker as any).ticker).toBeUndefined()
  expect(worker.activeTurns()).toEqual([]); expect(events.some(event => event.type === "worker.status" && event.status === "ready")).toBe(false)
}

test("真实init同版本通过；并发ensure只spawn一次，初始化模型0", async () => {
  const worker = fixture(pinned), a = worker.ensure(), b = worker.ensure()
  expect(a).toBe(b); await Promise.all([a, b])
  expect(spawnCount).toBe(1); expect(prepare).toHaveBeenCalledTimes(1); expect(rpcs).toHaveLength(1); expect(rpcs[0]!.serverVersion).toBe(pinned)
  expect(methods[0]).toBe("initialize"); expect(methods.some(method => method.startsWith("thread/") || method.startsWith("turn/"))).toBe(false)
  expect(modelRequests).toBe(0); expect(events.some(event => event.type === "worker.status" && event.status === "ready")).toBe(true)
  await worker.stopAndWait(); expect(exited(rpcs[0]!)).toBe(true)
}, 30000)
test("真实init错版本在thread/hook前拒绝，局部child实际退出", async () => {
  const worker = fixture("0.0.0")
  await failure(worker.ensure(), "version_mismatch")
  expect(rpcs).toHaveLength(1); expect(exited(rpcs[0]!)).toBe(true); expect(closes).toEqual([rpcs[0]!]); noResearch(worker)
}, 15000)
test("getter合成unknown不能借initialize成功而通过，真实child已退出", async () => {
  unknownVersion = true
  const worker = fixture(pinned); await failure(worker.ensure(), "version_mismatch")
  expect(methods).toEqual(["initialize"]); expect(rpcs).toHaveLength(1); expect(exited(rpcs[0]!)).toBe(true); noResearch(worker)
}, 15000)
test("坏expected在prepare/spawn前真正拒绝且不回显输入", async () => {
  for (const value of [null, false, 166, {}, [], "", "0.166", "01.2.3", "v0.166.0", "0.166.0\n", SECRET, "x".repeat(5000), { toString() { throw Error(SECRET) } }]) {
    const worker = fixture(value); await failure(worker.ensure(), "invalid_expected_version"); noResearch(worker)
  }
  expect(spawnCount).toBe(0); expect(prepare).not.toHaveBeenCalled(); expect(rpcs).toHaveLength(0)
}, 15000)
test("init合成secret拒绝先关闭真实局部child，active pending不残留", async () => {
  failInit = true
  const worker = fixture(pinned)
  await failure(worker.startTurn("synthetic-thread-not-created", "must not reach turn"), "initialization_failed")
  expect(rpcs).toHaveLength(1); expect(exited(rpcs[0]!)).toBe(true); expect(closes).toEqual([rpcs[0]!]); noResearch(worker)
}, 15000)
test("并发错版本ensure共用一次失败；createThread未发出thread请求", async () => {
  const worker = fixture("0.0.0"), a = worker.ensure(), b = worker.ensure(), create = worker.createThread()
  expect(a).toBe(b)
  const errors = await Promise.all([a, b, create].map(promise => failure(promise, "version_mismatch")))
  expect(errors[0]).toBe(errors[1]); expect(errors[0]).toBe(errors[2]); expect(spawnCount).toBe(1); expect(rpcs).toHaveLength(1)
  expect(exited(rpcs[0]!)).toBe(true); noResearch(worker)
}, 15000)
test("ordinary省略/显式undefined仍接受unknown getter且沿原hook路径", async () => {
  unknownVersion = true
  for (const explicit of [false, true]) {
    const worker = fixture(undefined, explicit); await worker.ensure(); expect((worker as any).rpc).toBe(rpcs.at(-1)); await worker.stopAndWait()
    expect(exited(rpcs.at(-1)!)).toBe(true)
  }
  expect(spawnCount).toBe(2); expect(methods.filter(method => method === "hooks/list")).toHaveLength(2); expect(modelRequests).toBe(0)
}, 45000)
test("ordinary init失败保留原始错误对象并关闭局部child，stopAndWait也清理in-flight初始化进程", async () => {
  const originalError = Error("synthetic original ordinary failure")
  spyOn(CodexRpc.prototype, "init").mockImplementation(async function(this: CodexRpc) { rpcs.push(this); throw originalError })
  const worker = fixture(undefined, false)
  await expect(worker.ensure()).rejects.toBe(originalError)
  expect(rpcs).toHaveLength(1); expect(closes).toEqual([rpcs[0]!]); expect(exited(rpcs[0]!)).toBe(true); noResearch(worker); expect(modelRequests).toBe(0)

  // In-flight stopAndWait() while rpc.init() is still pending closes startingRpc and exits child
  let releaseInit!: () => void
  const initEntered = new Promise<void>(resolve => {
    spyOn(CodexRpc.prototype, "init").mockImplementation(async function(this: CodexRpc) {
      rpcs.push(this); resolve()
      await new Promise<void>(r => { releaseInit = r })
      throw Error("aborted in-flight")
    })
  })
  const inflightWorker = fixture(undefined, false)
  const pendingEnsure = inflightWorker.ensure().catch(err => err)
  await initEntered
  await inflightWorker.stopAndWait()
  releaseInit()
  await pendingEnsure
  expect(rpcs).toHaveLength(2); expect(closes).toContain(rpcs[1]!); expect(exited(rpcs[1]!)).toBe(true); noResearch(inflightWorker)
}, 15000)

test("真实CodexRpc在init未响应时被stopAndWait/closeProbeAndWait终止，立即拒绝且不产生unhandledRejection", async () => {
  const savedInitTimeout = process.env.KILLSTATA_CODEX_INIT_TIMEOUT_MS
  process.env.KILLSTATA_CODEX_INIT_TIMEOUT_MS = "300"
  const unhandled: unknown[] = []
  const onUnhandled = (err: unknown) => unhandled.push(err)
  process.on("unhandledRejection", onUnhandled)
  // Restore unmocked CodexRpc.prototype.call/init for this test while still recording spawned RPCs
  spyOn(CodexRpc.prototype, "call").mockImplementation(function(this: CodexRpc, method, params, timeout) {
    methods.push(method)
    return originalCall.call(this, method, params, timeout)
  })
  let writeHooked!: () => void
  spyOn(CodexRpc.prototype, "init").mockImplementation(async function(this: CodexRpc) {
    rpcs.push(this)
    const origWrite = this.child.stdin!.write.bind(this.child.stdin!)
    this.child.stdin!.write = ((chunk: any) => {
      if (String(chunk).includes('"initialize"')) return true
      return origWrite(chunk)
    }) as any
    writeHooked?.()
    return originalInit.call(this)
  })
  try {
    // 1) stopAndWait() mid-init() rejects ensure() promptly (<1s) without unhandledRejection
    let entered1 = new Promise<void>(r => { writeHooked = r })
    const w1 = fixture(undefined, false)
    const p1 = w1.ensure().then(() => "resolved", err => err)
    await entered1
    const t1 = Date.now()
    await w1.stopAndWait()
    const res1 = await p1
    expect(res1).toBeInstanceOf(Error)
    expect(Date.now() - t1).toBeLessThan(1000)
    expect(exited(rpcs[0]!)).toBe(true); noResearch(w1)

    // 2) closeProbeAndWait() mid-init() does not stall on pending init()
    let entered2 = new Promise<void>(r => { writeHooked = r })
    const w2 = fixture(undefined, false)
    const p2 = w2.ensure().then(() => "resolved", err => err)
    await entered2
    const t2 = Date.now()
    await w2.closeProbeAndWait()
    const res2 = await p2
    expect(res2).toBeInstanceOf(Error)
    expect(Date.now() - t2).toBeLessThan(1000)
    expect(exited(rpcs[1]!)).toBe(true); noResearch(w2)

    // 3) GET /events lazy-starts only when worker hasActive(); fire-and-forget void w.ensure() does not emit unhandledRejection when stopped mid-init
    const { startGateway } = await import("../src/http")
    const g = startGateway({ port: 0 })
    try {
      const base = `http://127.0.0.1:${g.server.port}`
      const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
      const wsId = (await (await fetch(`${base}/api/workspaces`, { method: "POST", headers, body: JSON.stringify({ name: "sse-init" }) })).json()).id as string
      const idleCtrl = new AbortController()
      const idleRes = await fetch(`${base}/api/workspaces/${wsId}/events`, { headers, signal: idleCtrl.signal })
      expect(idleRes.status).toBe(200)
      const gwWorker = g.workers.get(wsId)!
      expect(gwWorker.isRunning()).toBe(false)
      idleCtrl.abort()

      ;(gwWorker as any).active.set("synthetic-active-thread", "pending")
      let entered3 = new Promise<void>(r => { writeHooked = r })
      const ctrl = new AbortController()
      const sseRes = await fetch(`${base}/api/workspaces/${wsId}/events`, { headers, signal: ctrl.signal })
      expect(sseRes.status).toBe(200)
      await entered3
      await gwWorker.stopAndWait()
      ctrl.abort()
    } finally {
      await Promise.all([...g.workers.values()].map(w => w.stopAndWait().catch(() => {})))
      g.stop()
    }

    await Bun.sleep(450)
    expect(unhandled).toEqual([])
  } finally {
    process.off("unhandledRejection", onUnhandled)
    if (savedInitTimeout === undefined) delete process.env.KILLSTATA_CODEX_INIT_TIMEOUT_MS
    else process.env.KILLSTATA_CODEX_INIT_TIMEOUT_MS = savedInitTimeout
  }
}, 20000)
