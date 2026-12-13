import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"
import { ReadonlyPythonPool } from "../src/readonly-python-pool"

type FakeWorker = EventEmitter & {
  slotIdx: number
  stdin: PassThrough
  stdout: PassThrough
  killed: boolean
  killCount: number
  kill: () => boolean
}

function createFakeWorkerFactory(
  handler: (worker: FakeWorker, req: { id: string; op: string; args: Record<string, unknown> }) => void,
) {
  const workers: FakeWorker[] = []
  const spawnWorker = (): ChildProcess => {
    const proc = new EventEmitter() as FakeWorker
    proc.slotIdx = workers.length
    proc.stdin = new PassThrough()
    proc.stdout = new PassThrough()
    proc.killed = false
    proc.killCount = 0
    proc.kill = () => {
      proc.killed = true
      proc.killCount++
      queueMicrotask(() => proc.emit("exit", 0))
      return true
    }

    let buf = ""
    proc.stdin.on("data", (chunk: Buffer | string) => {
      buf += chunk.toString()
      let idx: number
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        const req = JSON.parse(line)
        handler(proc, req)
      }
    })

    workers.push(proc)
    queueMicrotask(() => {
      proc.stdout.write(JSON.stringify({ ready: true }) + "\n")
    })
    return proc as unknown as ChildProcess
  }
  return { workers, spawnWorker }
}

describe("ReadonlyPythonPool multi-slot isolation", () => {
  test("fast ping runs on sibling slot without blocking behind slow op", async () => {
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((r) => { releaseSlow = r })

    const { workers, spawnWorker } = createFakeWorkerFactory((w, req) => {
      if (req.op === "spec_curve") {
        void slowGate.then(() => {
          if (!w.killed) w.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { slow: true, slot: w.slotIdx } }) + "\n")
        })
        return
      }
      w.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { pong: true, slot: w.slotIdx } }) + "\n")
    })

    const pool = new ReadonlyPythonPool({ maxSlots: 3, idleTimeoutMs: 0, allowOnWindows: true, spawnWorker })
    try {
      const slowPromise = pool.call({ op: "spec_curve", args: {}, timeoutMs: 5_000 })
      const t0 = Date.now()
      const fastRes = await pool.call({ op: "ping", args: {}, timeoutMs: 1_000 })
      const elapsed = Date.now() - t0

      expect(fastRes).toEqual({ ok: true, result: { pong: true, slot: 1 } })
      expect(elapsed).toBeLessThan(500)
      expect(workers.length).toBe(2)

      releaseSlow()
      expect(await slowPromise).toEqual({ ok: true, result: { slow: true, slot: 0 } })
    } finally {
      pool.stop()
    }
  })

  test("timeout tears down ONLY the timed-out slot and never kills sibling slots", async () => {
    let releaseSibling!: () => void
    const siblingGate = new Promise<void>((r) => { releaseSibling = r })

    const { workers, spawnWorker } = createFakeWorkerFactory((w, req) => {
      if (req.op === "pdf_replication_extract") {
        // Deliberately hang forever to trigger timeout
        return
      }
      if (req.op === "tables_preview") {
        void siblingGate.then(() => {
          if (!w.killed) w.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { survived: true, slot: w.slotIdx } }) + "\n")
        })
      }
    })

    const pool = new ReadonlyPythonPool({ maxSlots: 3, idleTimeoutMs: 0, allowOnWindows: true, spawnWorker })
    try {
      const hangingPromise = pool.call({ op: "pdf_replication_extract", args: {}, timeoutMs: 80 })
      const siblingPromise = pool.call({ op: "tables_preview", args: {}, timeoutMs: 5_000 })

      const timedOutRes = await hangingPromise
      expect(timedOutRes).toBeNull()
      // Only slot 0 was killed; slot 1 is still alive!
      expect(workers[0]!.killed).toBe(true)
      expect(workers[1]!.killed).toBe(false)

      releaseSibling()
      const siblingRes = await siblingPromise
      expect(siblingRes).toEqual({ ok: true, result: { survived: true, slot: 1 } })
    } finally {
      pool.close()
    }
  })

  test("enforces maxBufferBytes and handles stdin EPIPE without crashing sibling slots", async () => {
    const { workers, spawnWorker } = createFakeWorkerFactory((w, req) => {
      if (req.op === "data_profile") {
        // Exceed 512-byte cap
        w.stdout.write("X".repeat(1024) + "\n")
        return
      }
      if (req.op === "inspect_tool") {
        w.stdin.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" }))
        return
      }
      w.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { healthy: true } }) + "\n")
    })

    const pool = new ReadonlyPythonPool({ maxSlots: 2, maxBufferBytes: 512, idleTimeoutMs: 0, allowOnWindows: true, spawnWorker })
    try {
      expect(await pool.call({ op: "data_profile", args: {}, timeoutMs: 1_000 })).toBeNull()
      expect(workers[0]!.killed).toBe(true)

      expect(await pool.call({ op: "inspect_tool", args: {}, timeoutMs: 1_000 })).toBeNull()
      expect(workers[1]!.killed).toBe(true)

      // Subsequent healthy call spawns a fresh slot and succeeds
      expect(await pool.call({ op: "ping", args: {}, timeoutMs: 1_000 })).toEqual({ ok: true, result: { healthy: true } })
    } finally {
      pool.close()
    }
  })

  test("idle TTL cleans up unused slots automatically", async () => {
    const { workers, spawnWorker } = createFakeWorkerFactory((w, req) => {
      w.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { pong: true } }) + "\n")
    })

    const pool = new ReadonlyPythonPool({ maxSlots: 2, idleTimeoutMs: 120, allowOnWindows: true, spawnWorker })
    try {
      expect(await pool.ping(1_000)).toBe(true)
      expect(pool.slotCount).toBe(1)
      await new Promise((r) => setTimeout(r, 260))
      expect(pool.slotCount).toBe(0)
      expect(workers[0]!.killed).toBe(true)
    } finally {
      pool.close()
    }
  })
})
