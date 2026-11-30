// 工厂真实源码＋有限Worker替身；回环监听真实，Native/模型/Python均禁止。
import { afterEach, expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import * as childProcess from "node:child_process"
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import path from "node:path"
import vm from "node:vm"
import { harnessRoot } from "../../../packages/codex-client/src/rpc"
import { parseCodexServerVersion } from "../../../packages/codex-client/src/identity"
import { WorkspaceWorker } from "../src/worker"

const file = path.join(import.meta.dir, "../src/method-check-worker.ts"), originalData = process.env.KILLSTATA_DATA_DIR
const lock = readFileSync(path.join(harnessRoot, "codex.lock"), "utf8"), pinned = lock.match(/^runtime=npm:@openai\/codex@([^\r\n]+)$/m)![1]!
const handles: { close(): Promise<void> }[] = [], listeners: ReturnType<typeof Bun.serve>[] = [], restore: (() => void)[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close().catch(() => {})
  for (const server of listeners.splice(0)) await server.stop(true)
  for (const callback of restore.splice(0)) callback()
  if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = originalData
})
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => resolve = yes); return { promise, resolve } }
async function tick() { for (let i = 0; i < 8; i++) await Promise.resolve() }
async function setup(options: { lock?: string; readFailure?: unknown; constructFailure?: unknown; closeFailure?: unknown; stopFailure?: unknown; reenter?: () => void } = {}) {
  expect(existsSync(file), "method check worker factory is missing").toBe(true)
  const source = readFileSync(file, "utf8"), allowed = ["node:crypto", "node:fs", "node:path", "../../../packages/codex-client/src/rpc", "../../../packages/codex-client/src/identity", "./worker"]
  for (const match of source.matchAll(/^import .* from "([^"]+)"/gm)) expect(allowed).toContain(match[1]!)
  const order: string[] = [], workers: FakeWorker[] = [], reads: string[] = [], servers: { port: number; stop(force?: boolean): Promise<void> }[] = []
  let ensures = 0, outbound = 0
  class FakeWorker {
    closed = false; starting?: Promise<void>
    constructor(readonly id: string, readonly adapter: any, readonly options: any) { workers.push(this); if (setupOptions.constructFailure) throw setupOptions.constructFailure }
    ensure() { ensures++; return this.starting ?? Promise.resolve() }
    async closeProbeAndWait() { this.closed = true; order.push("worker-closing"); setupOptions.reenter?.(); try { await this.starting } catch {}; order.push("worker-exited"); if (setupOptions.closeFailure) throw setupOptions.closeFailure }
    createThread() { throw Error("factory must not create a thread") }
    startTurn() { throw Error("factory must not create a turn") }
  }
  const setupOptions = options
  const context = vm.createContext({ path, harnessRoot, randomUUID, parseCodexServerVersion, WorkspaceWorker: FakeWorker, Response, Error, AggregateError, Promise,
    readFileSync(name: string) { reads.push(name); if (options.readFailure) throw options.readFailure; expect(name).toBe(path.join(harnessRoot, "codex.lock")); return options.lock ?? lock },
    fetch() { outbound++; throw Error("factory must not fetch") },
    Bun: { serve(config: Parameters<typeof Bun.serve>[0]) {
      const server = Bun.serve(config); listeners.push(server)
      const wrapper = { port: server.port!, async stop(force?: boolean) { order.push("listener-stopping"); await server.stop(force); order.push("listener-stopped"); if (options.stopFailure) throw options.stopFailure } }
      servers.push(wrapper); return wrapper
    } },
  })
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source.replace(/^import .*\n/gm, "").replaceAll("export ", ""))
  const start = new vm.Script(js + "\nstartMethodCheckWorker", { filename: file }).runInContext(context) as (id: string, deniedRoots: readonly string[]) => Promise<any>
  const begin = async (id = randomUUID(), deniedRoots: readonly string[] = [path.join(harnessRoot, ".cache/synthetic-research")]) => { const handle = await start(id, deniedRoots); handles.push(handle); return handle }
  return { begin, start, workers, servers, reads, order, get ensures() { return ensures }, get outbound() { return outbound } }
}
async function stopped(url: string) { expect(await fetch(url, { keepalive: false }).then(() => false, () => true)).toBe(true) }

test("factory captures probe/local model/locked version without ensure, thread, turn or Provider", async () => {
  const f = await setup(), id = randomUUID(), roots = [path.join(harnessRoot, ".cache/synthetic-original")], handle = await f.begin(id, roots)
  expect(Object.keys(handle).sort()).toEqual(["assertNoModelRequests", "close", "worker"])
  expect(handle.worker.id).toBe(id); expect(handle.worker.options).toEqual({ purpose: "probe" })
  expect(handle.worker.adapter).toMatchObject({ modelId: "local-method-check", expectedCodexVersion: pinned, deniedRoots: roots })
  expect(handle.worker.adapter.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  expect(typeof handle.worker.adapter.token).toBe("string"); expect(handle.worker.adapter.token.length).toBeGreaterThan(0)
  roots.push("/synthetic-late-change"); expect(handle.worker.adapter.deniedRoots).toHaveLength(1)
  expect(f.ensures).toBe(0); expect(f.outbound).toBe(0); expect(f.reads).toEqual([path.join(harnessRoot, "codex.lock")])
  expect(() => handle.assertNoModelRequests()).not.toThrow()
  await handle.close(); expect(f.order).toEqual(["worker-closing", "worker-exited", "listener-stopping", "listener-stopped"])
  await stopped(handle.worker.adapter.url)
})

test("every loopback request is rejected, counted permanently and never resolved upstream", async () => {
  const f = await setup(), handle = await f.begin(), endpoint = handle.worker.adapter.url
  for (const method of ["GET", "HEAD", "POST", "PUT", "DELETE"]) {
    const response = await fetch(endpoint + "/responses?model=PRIVATE_CANARY", { method, body: method === "POST" ? "PRIVATE_CANARY" : undefined })
    expect(response.status).toBe(503); expect(await response.text()).not.toContain("PRIVATE_CANARY")
    expect(() => handle.assertNoModelRequests()).toThrow(expect.objectContaining({ code: "method_check_model_request" }))
  }
  expect(f.outbound).toBe(0); expect(f.ensures).toBe(0)
  await handle.close(); expect(() => handle.assertNoModelRequests()).toThrow(expect.objectContaining({ code: "method_check_model_request" }))
  await stopped(endpoint)
})

test("bad IDs/roots and missing/duplicate/invalid lock reject before worker or listener", async () => {
  const f = await setup()
  for (const id of ["../escape", "", "-".repeat(36)]) await expect(f.start(id, [])).rejects.toHaveProperty("code", "method_check_invalid")
  for (const roots of [null, "relative", ["relative"], ["/synthetic\nprivate"], [1]]) await expect(f.start(randomUUID(), roots as any)).rejects.toHaveProperty("code", "method_check_invalid")
  expect(f.workers).toEqual([]); expect(f.servers).toEqual([])
  for (const value of ["", "runtime=other", "runtime=npm:@openai/codex@0.1", lock + "\nruntime=npm:@openai/codex@0.166.0\n", lock + "\nruntime=other\n"]) {
    const broken = await setup({ lock: value }); await expect(broken.begin()).rejects.toHaveProperty("code", "method_check_unavailable"); expect(broken.servers).toEqual([]); expect(broken.workers).toEqual([])
  }
  const unreadable = await setup({ readFailure: Error("PRIVATE_CANARY /private/path") }), error = await unreadable.begin().catch(e => e)
  expect(error).toHaveProperty("code", "method_check_unavailable"); expect(String(error)).not.toContain("PRIVATE_CANARY"); expect(String(error)).not.toContain("/private/path")
})

test("constructor failure waits for listener cleanup and preserves the original error", async () => {
  const original = Error("synthetic constructor failure"), f = await setup({ constructFailure: original }), error = await f.begin().catch(e => e)
  expect(error).toBe(original); expect(f.order).toEqual(["listener-stopping", "listener-stopped"])
  await stopped(`http://127.0.0.1:${f.servers[0]!.port}/v1`)
  const cleanup = Error("synthetic listener failure"), both = await setup({ constructFailure: original, stopFailure: cleanup }), failure = await both.begin().catch(e => e)
  expect(failure).toBeInstanceOf(AggregateError); expect(failure.errors).toEqual([original, cleanup])
  await stopped(`http://127.0.0.1:${both.servers[0]!.port}/v1`)
})

test("close shares its promise, seals probe immediately and awaits initialization before listener stop", async () => {
  const gate = deferred(), f = await setup(), handle = await f.begin(), initialization = deferred()
  handle.worker.starting = initialization.promise
  const original = handle.worker.closeProbeAndWait.bind(handle.worker)
  handle.worker.closeProbeAndWait = async () => { await original(); await gate.promise }
  const first = handle.close(), second = handle.close()
  expect(first).toBe(second); expect(handle.worker.closed).toBe(true); expect(f.order).toEqual(["worker-closing"])
  const response = await fetch(handle.worker.adapter.url); expect(response.status).toBe(503)
  initialization.resolve(); await tick(); expect(f.order).toEqual(["worker-closing", "worker-exited"])
  gate.resolve(); await first; expect(f.order).toEqual(["worker-closing", "worker-exited", "listener-stopping", "listener-stopped"])
})

test("initialization failure remains the caller's original error while close confirms cleanup", async () => {
  const original = Error("synthetic initialization failure"), f = await setup(), handle = await f.begin(), gate = deferred()
  const initialization = gate.promise.then(() => { throw original }); handle.worker.starting = initialization
  const pending = handle.worker.ensure().catch((error: unknown) => error), closing = handle.close()
  expect(f.order).toEqual(["worker-closing"]); gate.resolve()
  expect(await pending).toBe(original); await closing
  expect(f.order).toEqual(["worker-closing", "worker-exited", "listener-stopping", "listener-stopped"])
  await stopped(handle.worker.adapter.url)
})

test("cleanup failure never reports success, still stops its listener and retains all failures", async () => {
  const child = Error("synthetic child cleanup failure"), listener = Error("synthetic listener cleanup failure")
  for (const options of [{ closeFailure: child }, { stopFailure: listener }, { closeFailure: child, stopFailure: listener }]) {
    const f = await setup(options), handle = await f.begin(), first = handle.close(), second = handle.close()
    expect(first).toBe(second); const failure = await first.catch((e: unknown) => e)
    if (options.closeFailure && options.stopFailure) { expect(failure).toBeInstanceOf(AggregateError); expect(failure.errors).toEqual([child, listener]) }
    else expect(failure).toBe(options.closeFailure ?? options.stopFailure)
    expect(f.order).toContain("listener-stopped"); await stopped(handle.worker.adapter.url)
  }
})

test("synchronous close reentry shares one cleanup and other local listeners stay alive", async () => {
  let handle: any, nested: Promise<void> | undefined
  const f = await setup({ reenter() { nested = handle.close() } }); handle = await f.begin()
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { return new Response("unrelated") } }); listeners.push(other)
  const first = handle.close(); await first; expect(nested).toBe(first)
  expect(f.order).toEqual(["worker-closing", "worker-exited", "listener-stopping", "listener-stopped"])
  expect(await (await fetch(`http://127.0.0.1:${other.port}`)).text()).toBe("unrelated")
})

test("actual Worker construction uses private probe paths without Native, Python or early initialization", async () => {
  const directory = mkdtempSync(path.join(harnessRoot, ".cache/method-check-worker-")); process.env.KILLSTATA_DATA_DIR = directory
  let commands = 0
  const poison = () => { commands++; throw Error("UNEXPECTED_PROCESS") }
  for (const hook of [spyOn(childProcess, "spawn").mockImplementation(poison), spyOn(Bun, "spawn").mockImplementation(poison), spyOn(Bun, "spawnSync").mockImplementation(poison), spyOn(WorkspaceWorker.prototype, "ensure").mockImplementation(poison)]) restore.push(() => hook.mockRestore())
  const { startMethodCheckWorker } = await import("../src/method-check-worker"), id = randomUUID(), roots = [path.join(directory, "synthetic-original")]
  const handle = await startMethodCheckWorker(id, roots); handles.push(handle)
  expect(handle.worker.paths.root).toBe(path.join(directory, "probes", id)); expect(existsSync(path.join(directory, "workspaces"))).toBe(false)
  expect((handle.worker as any).probe).toBe(true); expect((handle.worker as any).adapter).toMatchObject({ modelId: "local-method-check", expectedCodexVersion: pinned, deniedRoots: roots })
  expect(existsSync(path.join(handle.worker.paths.codexHome, "config.toml"))).toBe(false); expect(commands).toBe(0)
  expect(typeof handle.worker.runVerificationCommand).toBe("function"); handle.assertNoModelRequests(); await handle.close(); expect(commands).toBe(0)
})

test("constructor cleanup uncertainty has a trusted code and preserves both original errors", async () => {
  const original = Error("synthetic constructor failure"), cleanup = Error("synthetic endpoint cleanup failure")
  const f = await setup({ constructFailure: original, stopFailure: cleanup }), failure = await f.begin().catch(error => error)
  expect(failure).toBeInstanceOf(AggregateError)
  expect(failure.code).toBe("method_check_cleanup_unconfirmed")
  expect(failure.errors).toHaveLength(2); expect(failure.errors[0]).toBe(original); expect(failure.errors[1]).toBe(cleanup)
  expect(failure.message).toBe("方法检查创建失败，清理未确认。")
  expect(f.ensures).toBe(0); expect(f.outbound).toBe(0)
  await stopped(`http://127.0.0.1:${f.servers[0]!.port}/v1`)
})
