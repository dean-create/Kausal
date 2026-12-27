import { describe, expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { ReadonlyWorkerRequest, ReadonlyWorkerResponse } from "../src/readonly-python-pool"
import { computeReproCacheKey, ReproCache, type ReproCacheKeyInput } from "../src/repro-cache"
import { SpeculativePrefetcher } from "../src/speculative-prefetch"
import { TurnInProgressError, WorkspaceWorker } from "../src/worker"
import { createWorkspace } from "../src/workspaces"

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

describe("ReproCache", () => {
  test("hits on canonical equivalent keys, misses otherwise, and leaves no temp files", () => {
    const dir = makeTempDir("ks-repro-cache-")
    try {
      const cache = new ReproCache({ dir, maxEntries: 8, maxBytes: 1024 * 1024 })
      const k1: ReproCacheKeyInput = {
        kind: "report_export",
        inputHashes: { b: "hashB", a: "hashA" },
        scriptSha256: "script123",
        envFingerprint: "py312-v1",
        extra: { preset: "aer", cols: [1, 2] },
      }
      const k1Reordered: ReproCacheKeyInput = {
        kind: "report_export",
        inputHashes: { a: "hashA", b: "hashB" },
        scriptSha256: "script123",
        envFingerprint: "py312-v1",
        extra: { cols: [1, 2], preset: "aer" },
      }
      const k2: ReproCacheKeyInput = { ...k1, kind: "assess_l2" }

      expect(computeReproCacheKey(k1)).toBe(computeReproCacheKey(k1Reordered))
      expect(computeReproCacheKey(k1)).not.toBe(computeReproCacheKey(k2))
      expect(cache.get(k1)).toBeNull()

      expect(cache.set(k1, { files: ["table1.docx"], ok: true })).toBe(true)
      expect(cache.get(k1Reordered)).toEqual({ files: ["table1.docx"], ok: true })
      expect(cache.get(k2)).toBeNull()

      const names = readdirSync(dir)
      expect(names.some((n) => n.includes(".tmp"))).toBe(false)
      expect(names.length).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("evicts least recently used entry when maxEntries exceeded", () => {
    const dir = makeTempDir("ks-repro-lru-")
    try {
      const cache = new ReproCache({ dir, maxEntries: 2 })
      const mk = (id: string): ReproCacheKeyInput => ({
        kind: "assess_l2",
        inputHashes: [id],
        scriptSha256: "s",
        envFingerprint: "e",
      })
      const a = mk("a")
      const b = mk("b")
      const c = mk("c")
      cache.set(a, 1)
      cache.set(b, 2)
      // 访问 a 刷新 LRU 时间戳
      expect(cache.get(a)).toBe(1)
      cache.set(c, 3)
      expect(cache.get(a)).toBe(1)
      expect(cache.get(b)).toBeNull()
      expect(cache.get(c)).toBe(3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("auto-evicts corrupted JSON and symlink entries", () => {
    const root = makeTempDir("ks-repro-corrupt-")
    try {
      const dir = path.join(root, "cache")
      const cache = new ReproCache({ dir })
      const key: ReproCacheKeyInput = {
        kind: "report_export",
        inputHashes: ["x"],
        scriptSha256: "s",
        envFingerprint: "e",
      }
      cache.set(key, { ok: true })
      const entry = cache.entryPath(key)
      writeFileSync(entry, "{broken-json", "utf8")
      expect(cache.get(key)).toBeNull()
      expect(existsSync(entry)).toBe(false)

      const secret = path.join(root, "secret.json")
      writeFileSync(secret, JSON.stringify({ secret: true }), "utf8")
      symlinkSync(secret, entry)
      expect(cache.get(key)).toBeNull()
      expect(() => lstatSync(entry)).toThrow()
      expect(existsSync(secret)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("rejects research_deliver, unknown kinds, and illegal raw keys", () => {
    const dir = makeTempDir("ks-repro-reject-")
    try {
      const cache = new ReproCache({ dir })
      for (const badKind of ["research_deliver", "cold_replay", "", "../report_export"]) {
        const badInput = {
          kind: badKind,
          inputHashes: ["a"],
          scriptSha256: "s",
          envFingerprint: "e",
        } as unknown as ReproCacheKeyInput
        expect(() => computeReproCacheKey(badInput)).toThrow()
        expect(() => cache.set(badInput, { ok: true })).toThrow()
        expect(() => cache.get(badInput)).toThrow()
      }
      expect(() => cache.get("../escape")).toThrow()
      expect(() => cache.get("not-a-sha256")).toThrow()
      expect(() =>
        cache.set(
          { kind: "assess_l2", inputHashes: ["a"], scriptSha256: "s", envFingerprint: "e" },
          undefined,
        ),
      ).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("SpeculativePrefetcher", () => {
  test("deduplicates concurrent schedule by workspaceId and warms shadow parquet cache", async () => {
    const root = makeTempDir("ks-prefetch-")
    try {
      const csv = path.join(root, "panel.csv")
      const txt = path.join(root, "notes.txt")
      const shadowDir = path.join(root, "shadow")
      writeFileSync(csv, "id,y\n1,2\n", "utf8")
      writeFileSync(txt, "ignore me", "utf8")

      const calls: ReadonlyWorkerRequest[] = []
      let releasePing!: () => void
      const pingGate = new Promise<void>((r) => {
        releasePing = r
      })
      const prefetcher = new SpeculativePrefetcher({
        tableCacheDir: shadowDir,
        pool: {
          async call(req): Promise<ReadonlyWorkerResponse | null> {
            calls.push(req)
            if (req.op === "ping") await pingGate
            return { ok: true, result: {} }
          },
        },
      })

      expect(prefetcher.schedule("ws-1", [csv, csv, txt])).toBe(true)
      expect(prefetcher.schedule("ws-1", [csv])).toBe(false)
      const wait = prefetcher.waitFor("ws-1")
      releasePing()
      await wait

      expect(calls.map((c) => c.op)).toEqual(["ping", "data_profile"])
      expect(calls[1]?.env?.KAUSAL_TABLE_CACHE_DIR).toBe(path.resolve(shadowDir))
      expect(prefetcher.isScheduled("ws-1")).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("cancel prevents execution and suppresses remaining calls", async () => {
    const root = makeTempDir("ks-prefetch-cancel-")
    try {
      const f1 = path.join(root, "a.csv")
      writeFileSync(f1, "x\n1\n", "utf8")
      const calls: ReadonlyWorkerRequest[] = []
      const prefetcher = new SpeculativePrefetcher({
        pool: {
          async call(req): Promise<ReadonlyWorkerResponse | null> {
            calls.push(req)
            return { ok: true, result: {} }
          },
        },
      })

      expect(prefetcher.schedule("ws-cancel", [f1])).toBe(true)
      expect(prefetcher.cancel("ws-cancel")).toBe(true)
      expect(prefetcher.cancel("ws-cancel")).toBe(false)
      await new Promise((r) => setTimeout(r, 20))
      expect(calls.length).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("silently swallows synchronous throws and async rejections", async () => {
    const root = makeTempDir("ks-prefetch-err-")
    try {
      const f1 = path.join(root, "a.csv")
      writeFileSync(f1, "x\n1\n", "utf8")
      const syncThrow = new SpeculativePrefetcher({
        pool: {
          call() {
            throw new Error("sync boom")
          },
        },
      })
      expect(syncThrow.schedule("ws-sync", [f1])).toBe(true)
      await syncThrow.waitFor("ws-sync")

      let n = 0
      const asyncReject = new SpeculativePrefetcher({
        pool: {
          async call() {
            n += 1
            if (n === 1) return { ok: true, result: { pong: true } }
            throw new Error("async boom")
          },
        },
      })
      expect(asyncReject.schedule("ws-async", [f1])).toBe(true)
      await asyncReject.waitFor("ws-async")
      expect(n).toBe(2)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("WorkspaceWorker.archiveThread cancels pending speculative prefetch immediately and skips cancel on TurnInProgressError", async () => {
    const prevDataDir = process.env.KILLSTATA_DATA_DIR
    const dataDir = makeTempDir("ks-archive-prefetch-")
    const cancelSpy = spyOn(SpeculativePrefetcher.prototype, "cancel")
    try {
      process.env.KILLSTATA_DATA_DIR = dataDir
      const ws = createWorkspace("archive prefetch cancel")
      const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic" })
      const threadId = randomUUID()
      const events: string[] = []
      ;(worker as any).rpc = {
        async request(method: string, params: any) {
          events.push(`${method}:${params.threadId}`)
          // 归档 RPC 发出前就应已取消后台预热
          expect(cancelSpy).toHaveBeenCalledWith(ws.id)
          return {}
        },
      }
      ;(worker as any).loaded.add(threadId)

      // 1) 运行中的线程拒绝归档（409 TurnInProgressError），不触发预热取消
      ;(worker as any).active.set(threadId, "turn-1")
      await expect(worker.archiveThread(threadId)).rejects.toBeInstanceOf(TurnInProgressError)
      expect(cancelSpy).not.toHaveBeenCalled()
      expect(events).toEqual([])
      ;(worker as any).active.delete(threadId)

      // 2) 空闲线程归档立即取消该工作区预热并卸载线程
      await worker.archiveThread(threadId)
      expect(cancelSpy).toHaveBeenCalledTimes(1)
      expect(cancelSpy).toHaveBeenCalledWith(ws.id)
      expect(events).toEqual([`thread/archive:${threadId}`])
      expect((worker as any).loaded.has(threadId)).toBe(false)
    } finally {
      cancelSpy.mockRestore()
      if (prevDataDir === undefined) delete process.env.KILLSTATA_DATA_DIR
      else process.env.KILLSTATA_DATA_DIR = prevDataDir
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
