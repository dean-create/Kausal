import { describe, expect, test } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { CodexRpc } from "../src/rpc"

function makeMockChild(opts: { killEmitsExit?: boolean; killThrows?: boolean } = {}) {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough & { write: (...args: any[]) => any }
    stdout: PassThrough
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    killed: boolean
    kill: (sig?: NodeJS.Signals | number) => boolean
    killSignals: Array<NodeJS.Signals | number | undefined>
    written: string[]
  }
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const written: string[] = []
  const killSignals: Array<NodeJS.Signals | number | undefined> = []
  const origWrite = stdin.write.bind(stdin)
  stdin.write = ((chunk: any, ...rest: any[]) => {
    written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
    return origWrite(chunk, ...rest)
  }) as any
  proc.stdin = stdin as any
  proc.stdout = stdout
  proc.exitCode = null
  proc.signalCode = null
  proc.killed = false
  proc.killSignals = killSignals
  proc.written = written
  proc.kill = (sig?: NodeJS.Signals | number) => {
    killSignals.push(sig)
    if (opts.killThrows) throw new Error("ESRCH")
    proc.killed = true
    if (opts.killEmitsExit !== false) {
      proc.exitCode = 0
      queueMicrotask(() => proc.emit("exit", 0))
    }
    return true
  }
  return proc
}

describe("Wave 3 G-05/G-07: CodexRpc lifecycle & respond() error propagation", () => {
  test("G-05: closeAndWait() never hangs after child spawn error (before or during closeAndWait, plus real ENOENT)", async () => {
    // 1) child emits error BEFORE closeAndWait()
    const child1 = makeMockChild({ killEmitsExit: false })
    const rpc1 = new CodexRpc({}, undefined, undefined, 64, {
      spawnChild: () => child1 as unknown as ChildProcess,
    })
    const exits1: Array<number | null> = []
    rpc1.onExit = (code) => exits1.push(code)
    const pending1 = rpc1.request("ping/before", {}, 5_000)

    child1.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }))
    await expect(pending1).rejects.toThrow("ENOENT")
    expect(exits1).toEqual([null])
    expect(child1.killed).toBe(false)
    expect(rpc1.notes.some((n) => n?.params?.kind === "child_error")).toBe(true)

    // Subsequent exit event must not double-fire onExit
    child1.emit("exit", 1)
    expect(exits1).toEqual([null])

    // closeAndWait must resolve immediately without hanging
    const t0 = Date.now()
    await rpc1.closeAndWait(200)
    expect(Date.now() - t0).toBeLessThan(150)

    // 2) child emits error asynchronously AFTER closeAndWait() has started
    const child2 = makeMockChild({ killEmitsExit: false })
    const rpc2 = new CodexRpc({}, undefined, undefined, 64, {
      spawnChild: () => child2 as unknown as ChildProcess,
    })
    setTimeout(() => child2.emit("error", new Error("async spawn fail")), 20)
    const t1 = Date.now()
    await rpc2.closeAndWait(2_000)
    expect(Date.now() - t1).toBeLessThan(500)

    // 3) real Node/Bun spawn ENOENT binary
    const rpcReal = new CodexRpc({}, undefined, undefined, 64, {
      spawnChild: () => spawn("/definitely-missing-codex-binary-wave3", [], { stdio: ["pipe", "pipe", "ignore"] }),
    })
    const realExits: Array<number | null> = []
    rpcReal.onExit = (code) => realExits.push(code)
    const t2 = Date.now()
    await rpcReal.closeAndWait(1_000)
    expect(Date.now() - t2).toBeLessThan(500)
    expect(realExits.length).toBeLessThanOrEqual(1)
  })

  test("G-05: stdin error reliably rejects pending waiters and notifies onExit exactly once", async () => {
    const child = makeMockChild({ killEmitsExit: false })
    const rpc = new CodexRpc({}, undefined, undefined, 64, {
      spawnChild: () => child as unknown as ChildProcess,
    })
    const exits: Array<number | null> = []
    rpc.onExit = (code) => exits.push(code)

    const p1 = rpc.request("op/1", {}, 5_000).catch((e) => e)
    const p2 = rpc.request("op/2", {}, 5_000).catch((e) => e)
    child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))

    const [e1, e2] = await Promise.all([p1, p2])
    expect(e1).toBeInstanceOf(Error)
    expect((e1 as Error).message).toContain("EPIPE")
    expect(e2).toBeInstanceOf(Error)
    expect((e2 as Error).message).toContain("EPIPE")
    expect(exits).toEqual([null])
    expect(child.killed).toBe(true)
    expect(child.killSignals).toEqual(["SIGTERM"])
    expect(rpc.notes.some((n) => n?.params?.kind === "stdin_error")).toBe(true)

    // Subsequent child exit does not re-trigger onExit
    child.emit("exit", 0)
    expect(exits).toEqual([null])
  })

  test("G-07: respond() throws synchronously when closed, on sync stdin.write throw, and on sync callback error", async () => {
    // 1) Sync throw from stdin.write
    const child1 = makeMockChild({ killEmitsExit: false })
    const rpc1 = new CodexRpc({}, undefined, undefined, 64, {
      spawnChild: () => child1 as unknown as ChildProcess,
    })
    const exits1: Array<number | null> = []
    rpc1.onExit = (c) => exits1.push(c)
    const waiter1 = rpc1.request("inflight", {}, 5_000)
    child1.stdin.write = (() => {
      throw new Error("sync EPIPE write")
    }) as any

    expect(() => rpc1.respond(7, { decision: "accept" })).toThrow("sync EPIPE write")
    await expect(waiter1).rejects.toThrow("sync EPIPE write")
    expect(exits1).toEqual([null])
    expect(child1.killed).toBe(true)
    expect(child1.killSignals).toEqual(["SIGTERM"])
    expect(rpc1.notes.some((n) => n?.params?.kind === "stdin_write_error")).toBe(true)
    // Subsequent respond after closed also throws
    expect(() => rpc1.respond(8, { decision: "accept" })).toThrow(/codex rpc closed/)

    // 2) Sync error passed to stdin.write callback
    const child2 = makeMockChild({ killEmitsExit: false })
    const rpc2 = new CodexRpc({}, undefined, undefined, 64, {
      spawnChild: () => child2 as unknown as ChildProcess,
    })
    const exits2: Array<number | null> = []
    rpc2.onExit = (c) => exits2.push(c)
    child2.stdin.write = ((_chunk: any, cb?: any) => {
      if (typeof cb === "function") cb(new Error("cb EPIPE"))
      return false
    }) as any
    expect(() => rpc2.respond(9, { ok: true })).toThrow("cb EPIPE")
    expect(exits2).toEqual([null])
    expect(child2.killed).toBe(true)
    expect(child2.killSignals).toEqual(["SIGTERM"])

    // 3) Async callback error closes rpc, rejects waiters, fires onExit
    const child3 = makeMockChild({ killEmitsExit: false })
    const rpc3 = new CodexRpc({}, undefined, undefined, 64, {
      spawnChild: () => child3 as unknown as ChildProcess,
    })
    const exits3: Array<number | null> = []
    rpc3.onExit = (c) => exits3.push(c)
    const waiter3 = rpc3.request("inflight-async", {}, 5_000)
    child3.stdin.write = ((_chunk: any, cb?: any) => {
      queueMicrotask(() => cb?.(new Error("async EPIPE")))
      return true
    }) as any
    rpc3.respond(10, { ok: true })
    await expect(waiter3).rejects.toThrow("async EPIPE")
    expect(exits3).toEqual([null])
    expect(child3.killed).toBe(true)
    expect(child3.killSignals).toEqual(["SIGTERM"])
    expect(() => rpc3.respond(11, { ok: true })).toThrow(/codex rpc closed/)
  })

  test("G-07: JSON serialization failure in call() does not poison healthy RPC connection", async () => {
    const child = makeMockChild()
    const rpc = new CodexRpc({}, undefined, undefined, 64, {
      spawnChild: () => child as unknown as ChildProcess,
    })
    const cyclic: any = {}
    cyclic.self = cyclic
    await expect(rpc.call("bad/payload", cyclic)).rejects.toThrow()

    // Healthy call still works after cyclic serialization error
    const ok = rpc.request("good/ping", { ok: true }, 2_000)
    const sent = JSON.parse(child.written.at(-1)!)
    child.stdout.write(JSON.stringify({ id: sent.id, result: { pong: 1 } }) + "\n")
    await expect(ok).resolves.toEqual({ pong: 1 })
    await rpc.closeAndWait()
  })
})
