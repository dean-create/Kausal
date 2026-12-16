import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"
import { CodexRpc } from "../../../packages/codex-client/src/rpc"

function makeMockChild() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough & { write: (...args: any[]) => any }
    stdout: PassThrough
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    killed: boolean
    kill: (sig?: NodeJS.Signals | number) => boolean
    written: string[]
  }
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const written: string[] = []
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
  proc.written = written
  proc.kill = () => {
    proc.killed = true
    proc.exitCode = 0
    queueMicrotask(() => proc.emit("exit", 0))
    return true
  }
  return proc
}

describe("CodexRpc resilience & crash protection", () => {
  test("survives non-JSON and non-object stdout lines, records diagnostic notes, and keeps processing valid RPC", async () => {
    const child = makeMockChild()
    const rpc = new CodexRpc({}, undefined, undefined, 64, {
      spawnChild: () => child as unknown as ChildProcess,
    })
    const seenNotifs: any[] = []
    rpc.onNotification = (m) => seenNotifs.push(m)

    const pending = rpc.request("ping/test", { x: 1 }, 2_000)
    child.stdout.write("[WARN] rust diagnostic banner not json\n")
    child.stdout.write("null\n")
    child.stdout.write("[1, 2, 3]\n")
    child.stdout.write(JSON.stringify({ method: "custom/event", params: { ok: true } }) + "\n")
    child.stdout.write(JSON.stringify({ id: 1, result: { pong: true } }) + "\n")

    const res = await pending
    expect(res).toEqual({ pong: true })
    expect(seenNotifs).toEqual([{ method: "custom/event", params: { ok: true } }])
    expect(rpc.notes.some((n) => n?.method === "codex/diagnostic" && n?.params?.kind === "malformed_json_line")).toBe(true)
    expect(rpc.notes.some((n) => n?.method === "codex/diagnostic" && n?.params?.kind === "non_object_json_line")).toBe(true)
    rpc.close()
  })

  test("handles stdin EPIPE error without uncaught exception and rejects pending waiters", async () => {
    const child = makeMockChild()
    const rpc = new CodexRpc({}, undefined, undefined, 64, {
      spawnChild: () => child as unknown as ChildProcess,
    })

    const pending = rpc.request("slow/op", {}, 5_000)
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" })
    child.stdin.emit("error", epipe)

    await expect(pending).rejects.toThrow("EPIPE")
    expect(rpc.notes.some((n) => n?.method === "codex/diagnostic" && n?.params?.kind === "stdin_error")).toBe(true)

    // Subsequent respond/request/init after close must fail explicitly rather than fabricating written
    expect(() => rpc.respond(42, { ok: true })).toThrow(/codex rpc closed/)
    await expect(rpc.request("after/close", {})).rejects.toThrow(/codex rpc closed/)
    await expect(rpc.init()).rejects.toThrow(/codex rpc closed/)
  })

  test("guards respond() and init() against synchronous stdin.write throws", async () => {
    const child = makeMockChild()
    const rpc = new CodexRpc({}, undefined, undefined, 64, {
      spawnChild: () => child as unknown as ChildProcess,
    })

    // First allow initialize call to succeed, then make stdin.write throw on "initialized" notification
    let writeCount = 0
    child.stdin.write = ((chunk: any, cb?: any) => {
      writeCount++
      if (writeCount === 1) {
        const msg = JSON.parse(String(chunk))
        queueMicrotask(() => {
          child.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "killstata/0.166.0 (test)" } }) + "\n")
        })
        if (typeof cb === "function") cb(null)
        return true
      }
      throw new Error("EPIPE sync throw")
    }) as any

    await expect(rpc.init()).resolves.toBeUndefined()
    expect(rpc.serverVersion).toBe("0.166.0")
    expect(rpc.notes.some((n) => n?.method === "codex/diagnostic" && n?.params?.kind === "stdin_write_error")).toBe(true)
    expect(() => rpc.respond(99, { decision: "decline" })).toThrow(/codex rpc closed|EPIPE/)
  })

  test("caps unbounded stdout buffer growth and recovers cleanly on the next newline", async () => {
    const child = makeMockChild()
    const rpc = new CodexRpc({}, undefined, undefined, 64, {
      maxBufferBytes: 256,
      spawnChild: () => child as unknown as ChildProcess,
    })

    const pending = rpc.request("after/overflow", {}, 2_000)
    // Stream 600 bytes with no newline -> triggers overflow drop mode
    child.stdout.write("A".repeat(300))
    child.stdout.write("B".repeat(300))
    // End the oversized garbage line, then emit a valid JSON-RPC response
    child.stdout.write("C".repeat(50) + "\n")
    child.stdout.write(JSON.stringify({ id: 1, result: { recovered: true } }) + "\n")

    await expect(pending).resolves.toEqual({ recovered: true })
    expect(rpc.notes.some((n) => n?.method === "codex/diagnostic" && n?.params?.kind === "stdout_buffer_overflow")).toBe(true)
    rpc.close()
  })
})
