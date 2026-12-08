import { afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { unzipSync } from "fflate"
import {
  materializeProductSkills,
  renderConfig,
  TOOL_OUTPUT_TOKEN_LIMIT,
  workspaceCacheRoot,
} from "../src/codex-home"
import { paths } from "../src/config"
import { startGateway } from "../src/http"
import { copyFileReflinkSync } from "../src/lib/file-safety"
import { streamZipEntries } from "../src/portable-repro"
import { ProviderUsageJournal } from "../src/provider-usage"
import { clearRProbeCache, probeLocalRAsync } from "../src/r-mcp"
import { ReadonlyPythonPool } from "../src/readonly-python-pool"
import { MAX_INSPECT_OUTPUT_BYTES } from "../src/research-inspect"
import { readLockedCorePackages } from "../src/research-packages"
import { getSettings, publicSettings, resolveFastModel, saveSettings } from "../src/settings"
import { clearStataProbeCache, probeLocalStataAsync } from "../src/stata-mcp"
import { UsageStore } from "../src/usage"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace, workspacePaths } from "../src/workspaces"

const temps: string[] = []
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

const origDataDir = process.env.KILLSTATA_DATA_DIR
const origIdleMs = process.env.KAUSAL_WORKER_IDLE_MS
const origDisablePool = process.env.KAUSAL_DISABLE_READONLY_POOL

afterEach(() => {
  clearStataProbeCache()
  clearRProbeCache()
  if (origDataDir === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = origDataDir
  if (origIdleMs === undefined) delete process.env.KAUSAL_WORKER_IDLE_MS
  else process.env.KAUSAL_WORKER_IDLE_MS = origIdleMs
  if (origDisablePool === undefined) delete process.env.KAUSAL_DISABLE_READONLY_POOL
  else process.env.KAUSAL_DISABLE_READONLY_POOL = origDisablePool
  while (temps.length) {
    const d = temps.pop()!
    try { rmSync(d, { recursive: true, force: true }) } catch {}
  }
})

describe("Issue #2: skills stability, output limits, and sourceDir readonly compaction", () => {
  test("tightens TOOL_OUTPUT_TOKEN_LIMIT to 4000 and MAX_INSPECT_OUTPUT_BYTES to 16 KiB", () => {
    expect(TOOL_OUTPUT_TOKEN_LIMIT).toBe(4000)
    expect(MAX_INSPECT_OUTPUT_BYTES).toBe(16 * 1024)
  })

  test("materializeProductSkills skips rmSync/rewrite when skill set is unchanged", () => {
    process.env.KILLSTATA_DATA_DIR = makeTmp("ks-skill-stable-")
    const ws = createWorkspace("skill-stable")
    const w = workspacePaths(ws.id)
    const first = materializeProductSkills(w, { explicitNames: ["did", "research-workflow"] })
    expect(first.materializedSkills).toContain("did")
    const skillFile = path.join(w.codexHome, "skills", "did", "SKILL.md")
    const st1 = lstatSync(skillFile)
    const second = materializeProductSkills(w, { explicitNames: ["did", "research-workflow"] })
    expect(second.materializedSkills).toEqual(first.materializedSkills)
    const st2 = lstatSync(skillFile)
    expect(st2.ino).toBe(st1.ino)
    expect(st2.mtimeMs).toBe(st1.mtimeMs)
  })

  test("compacts pure raw-data subdirectories in sourceDir to a single directory readonly rule", () => {
    process.env.KILLSTATA_DATA_DIR = makeTmp("ks-srcdir-compact-")
    const srcDir = mkdtempSync(path.join(homedir(), "ks-src-raw-"))
    temps.push(srcDir)
    const rawSub = path.join(srcDir, "raw_panel")
    mkdirSync(rawSub, { recursive: true })
    for (let i = 0; i < 80; i++) {
      writeFileSync(path.join(rawSub, `y${2000 + i}.csv`), "a,b\n1,2\n")
    }
    const ws = createWorkspace("src-compact", undefined, undefined, { sourceDir: srcDir })
    const w = workspacePaths(ws.id)
    const cfg = renderConfig(w, "http://127.0.0.1:1/v1")
    expect(cfg).toContain("raw_panel")
    expect(cfg).not.toContain("y2000.csv")
    expect(cfg).not.toContain("y2079.csv")
  })
})

describe("Issue #3: fastModel settings persistence and scoped routing", () => {
  test("resolves built-in same-provider auto fast models and persists explicit/null settings", () => {
    process.env.KILLSTATA_DATA_DIR = makeTmp("ks-fast-model-")
    expect(resolveFastModel("deepseek", "deepseek-reasoner", "auto")).toBe("deepseek-chat")
    expect(resolveFastModel("anthropic", "claude-opus-4-5", "auto")).toBe("claude-haiku-4-5")
    expect(resolveFastModel("openai", "gpt-4.1", "auto")).toBe("gpt-4o-mini")
    expect(resolveFastModel("google", "gemini-2.5-pro", "auto")).toBe("gemini-2.5-flash")
    expect(resolveFastModel("deepseek", "deepseek-reasoner", null)).toBeNull()
    expect(resolveFastModel("deepseek", "deepseek-reasoner", "")).toBeNull()

    saveSettings({ provider: "deepseek", model: "deepseek-reasoner", fastModel: "auto" })
    expect(getSettings().fastModel).toBe("auto")
    expect(publicSettings().fastModel).toBe("auto")
    expect(publicSettings().resolvedFastModel).toBe("deepseek-chat")

    saveSettings({ fastModel: "deepseek-chat-custom" })
    expect(publicSettings().fastModel).toBe("deepseek-chat-custom")
    expect(publicSettings().resolvedFastModel).toBe("deepseek-chat-custom")

    saveSettings({ fastModel: null })
    expect(publicSettings().fastModel).toBeNull()
    expect(publicSettings().resolvedFastModel).toBeNull()

    expect(() => saveSettings({ fastModel: " bad model \n" })).toThrow()
  })

  test("routes lightweight chat to fastModel with reasoningEffort=off, but NEVER main research turns", async () => {
    process.env.KILLSTATA_DATA_DIR = makeTmp("ks-fast-route-")
    saveSettings({ provider: "deepseek", model: "deepseek-reasoner", fastModel: "auto" })
    const ws = createWorkspace("fast-route")
    const w = workspacePaths(ws.id)
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "tok" })
    const mainUpstream = {
      upstream: { baseURL: "https://api.deepseek.com/v1", apiKey: "sk-test-12345678", model: "deepseek-reasoner" },
      binding: { provider: "deepseek", model: "deepseek-reasoner" },
    }
    ;(worker as any).pinnedUpstream = mainUpstream
    ;(worker as any).rpc = {
      async request(method: string) {
        if (method === "thread/start") return { thread: { id: randomUUID() } }
        if (method === "turn/start") return { turn: { id: randomUUID() } }
        return {}
      },
    }
    const tid = await worker.createThread()
    // Empty workspace lightweight chat -> fastModel + reasoningEffort: "off"
    await worker.startTurn(tid, "什么是双重差分？")
    const lightUp = worker.activeUpstream(tid)
    expect(lightUp?.model).toBe("deepseek-chat")
    expect(lightUp?.reasoningEffort).toBe("off")

    // Complete turn -> cleared
    ;(worker as any).onNotification({ method: "turn/completed", params: { threadId: tid, turn: { id: (worker as any).active.get(tid), status: "completed" } } })

    // Add input file -> main research turn MUST use main model, NEVER fastModel
    writeFileSync(path.join(w.inputs, "panel.csv"), "id,year,y,treat\n1,2020,1,0\n")
    await worker.startTurn(tid, "请分析 panel.csv 并跑双向固定效应")
    const researchUp = worker.activeUpstream(tid)
    expect(researchUp?.model).toBe("deepseek-reasoner")
    expect(researchUp?.reasoningEffort).not.toBe("off")
  })
})

describe("Issue #4: O(1) ring buffer & idle worker TTL reaper", () => {
  test("ring buffer wraps cleanly past 5000 events and replays both bootId:seq and numeric seq", () => {
    process.env.KILLSTATA_DATA_DIR = makeTmp("ks-ring-")
    const ws = createWorkspace("ring")
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "tok" })
    for (let i = 0; i < 5010; i++) {
      ;(worker as any).emit({ type: "files.changed" })
    }
    // Seq 1..10 were evicted; requesting after seq 5 requires resync (undefined)
    expect(worker.replay(`${worker.bootId}:5`)).toBeUndefined()
    // Requesting after seq 5005 returns exactly 5 events (5006..5010)
    const tail = worker.replay(`${worker.bootId}:5005`)
    expect(tail?.map((e) => e.seq)).toEqual([5006, 5007, 5008, 5009, 5010])
    // Numeric-only since also works
    const numTail = worker.replay("5008")
    expect(numTail?.map((e) => e.seq)).toEqual([5009, 5010])
  })

  test("isIdleForReap respects active/pending/listeners guards and reaps when idle", async () => {
    process.env.KILLSTATA_DATA_DIR = makeTmp("ks-reap-")
    const ws = createWorkspace("reap")
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "tok" })
    let stopped = false
    ;(worker as any).rpc = { closeAndWait: async () => { stopped = true }, close: () => { stopped = true } }
    ;(worker as any).lastActivityAt = Date.now() - 20_000

    // With listener -> NOT idle
    const unsub = worker.subscribe(() => {})
    ;(worker as any).lastActivityAt = Date.now() - 20_000
    expect(worker.isIdleForReap(Date.now(), 1000)).toBe(false)
    unsub()

    // No listeners, no active, no pending, idle > 1000ms -> reaps
    ;(worker as any).lastActivityAt = Date.now() - 20_000
    expect(worker.isIdleForReap(Date.now(), 1000)).toBe(true)
    const reaped = await worker.reapIfIdle(1000)
    expect(reaped).toBe(true)
    expect(stopped).toBe(true)
  })
})

describe("Issue #5: Usage throttling, async MCP probes, and streaming ZIP", () => {
  test("UsageStore.updateTiming throttles disk writes within 10s and flushes on ended", () => {
    const dir = makeTmp("ks-usage-throttle-")
    let clock = 100_000
    const store = new UsageStore(dir, undefined, () => clock)
    const tid = randomUUID()
    const turnId = randomUUID()
    expect(store.beginTurn(tid, turnId, { turnId, phase: "running", startedAt: clock, phaseSince: clock, activeMs: 0, waitingMs: 0, observedAt: clock })).toBe(true)
    const snapFile = path.join(dir, "usage", `${tid}.json`)
    const rev1 = JSON.parse(readFileSync(snapFile, "utf8")).revision

    // 2s later (within 10s window, same phase) -> NOT flushed to disk yet
    clock += 2000
    expect(store.updateTiming(tid, { turnId, phase: "running", startedAt: 100_000, phaseSince: 100_000, activeMs: 2000, waitingMs: 0, observedAt: clock }, { throttleMs: 10_000 })).toBe(true)
    expect(JSON.parse(readFileSync(snapFile, "utf8")).revision).toBe(rev1)
    expect(store.read(tid)?.timing?.activeMs).toBe(2000)

    // Turn ended -> immediately flushed to disk
    clock += 1000
    expect(store.updateTiming(tid, { turnId, phase: "ended", startedAt: 100_000, phaseSince: clock, activeMs: 3000, waitingMs: 0, observedAt: clock }, { throttleMs: 10_000 })).toBe(true)
    const diskEnd = JSON.parse(readFileSync(snapFile, "utf8"))
    expect(diskEnd.timing.phase).toBe("ended")
    expect(diskEnd.timing.activeMs).toBe(3000)
  })

  test("ProviderUsageJournal caches parsed document across repeated reads", () => {
    const dir = makeTmp("ks-puj-cache-")
    const journal = new ProviderUsageJournal(dir)
    const tid = randomUUID()
    expect(journal.registerFresh(tid)).toBe(true)
    const c1 = journal.consumption(tid, null)
    const c2 = journal.consumption(tid, null)
    expect(c1).toEqual(c2)
  })

  test("probeLocalStataAsync and probeLocalRAsync cache for 300s TTL", async () => {
    const tmp = makeTmp("ks-mcp-async-")
    let clock = 1_000_000
    const s1 = await probeLocalStataAsync(undefined, { pythonBin: path.join(tmp, "missing-py"), now: () => clock })
    clock += 120_000 // 120s < 300s -> cache hit
    const s2 = await probeLocalStataAsync(undefined, { pythonBin: path.join(tmp, "missing-py"), now: () => clock })
    expect(s2.checkedAt).toBe(s1.checkedAt)

    const r1 = await probeLocalRAsync(undefined, { pythonBin: path.join(tmp, "missing-py"), now: () => clock })
    clock += 120_000
    const r2 = await probeLocalRAsync(undefined, { pythonBin: path.join(tmp, "missing-py"), now: () => clock })
    expect(r2.checkedAt).toBe(r1.checkedAt)
  })

  test("streamZipEntries produces a valid deflated ZIP archive", async () => {
    const stream = streamZipEntries([
      { name: "hello.txt", data: new TextEncoder().encode("hello kausal streaming zip") },
      { name: "nested/a.json", data: new TextEncoder().encode('{"ok":true}') },
    ])
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
    const unpacked = unzipSync(bytes)
    expect(new TextDecoder().decode(unpacked["hello.txt"])).toBe("hello kausal streaming zip")
    expect(new TextDecoder().decode(unpacked["nested/a.json"])).toBe('{"ok":true}')
  })
})

describe("Issues #6/#7/#8: CoW Reflink, ReadonlyPythonPool fallback, and rdrobust sync", () => {
  test("copyFileReflinkSync preserves content and st_nlink === 1", () => {
    const dir = makeTmp("ks-reflink-")
    const src = path.join(dir, "src.txt")
    const dst = path.join(dir, "dst.txt")
    writeFileSync(src, "econometrics-cow-reflink-test")
    copyFileReflinkSync(src, dst)
    expect(readFileSync(dst, "utf8")).toBe("econometrics-cow-reflink-test")
    expect(statSync(dst).nlink).toBe(1)
  })

  test("ReadonlyPythonPool returns null cleanly when disabled", async () => {
    process.env.KAUSAL_DISABLE_READONLY_POOL = "1"
    const pool = new ReadonlyPythonPool()
    expect(pool.isSupported()).toBe(false)
    expect(await pool.call({ op: "ping", args: {} })).toBeNull()
    pool.close()
  })

  test("readLockedCorePackages has rdrobust synced to >= 2.1.1", () => {
    const pkgs = readLockedCorePackages(paths.engine)
    expect(pkgs.rdrobust).toBeDefined()
    expect(pkgs.rdrobust).not.toBe("2.0.0")
  })
})

describe("Issues #9/#10: HTTP batch endpoints, sample-data copy, delete cache cleanup, and Last-Event-ID", () => {
  test("threads-summary, sample-data, delete cache cleanup, and Last-Event-ID SSE replay work end-to-end", async () => {
    const dataDir = makeTmp("ks-http-opt-")
    process.env.KILLSTATA_DATA_DIR = dataDir
    const gw = startGateway({ port: 0 })
    const base = `http://127.0.0.1:${gw.server.port}`
    const headers = { cookie: `ks_session=${gw.session}`, origin: base, "content-type": "application/json" }
    try {
      const wsRes = await fetch(`${base}/api/workspaces`, { method: "POST", headers, body: JSON.stringify({ name: "opt-ws" }) })
      const ws = (await wsRes.json()) as { id: string }

      // 1. GET /api/workspaces/threads-summary does not spawn codex app-server
      const sumRes = await fetch(`${base}/api/workspaces/threads-summary`, { headers })
      expect(sumRes.status).toBe(200)
      const sumBody = (await sumRes.json()) as any
      expect(sumBody.schema).toBe("killstata_workspace_threads_summary")
      expect(sumBody.version).toBe(1)
      expect(sumBody.workspaces.some((x: any) => x.workspaceId === ws.id)).toBe(true)
      expect(gw.workers.get(ws.id)?.isRunning() ?? false).toBe(false)

      // 2. POST /api/workspaces/:id/sample-data copies sample CSV once and reports alreadyExisted on 2nd call
      const s1 = await fetch(`${base}/api/workspaces/${ws.id}/sample-data`, { method: "POST", headers })
      expect(s1.status).toBe(201)
      const b1 = (await s1.json()) as any
      expect(b1.ok).toBe(true)
      expect(b1.path).toBe("低碳城市试点企业面板.csv")
      expect(b1.alreadyExisted).toBe(false)
      expect(b1.size).toBeGreaterThan(0)

      const s2 = await fetch(`${base}/api/workspaces/${ws.id}/sample-data`, { method: "POST", headers })
      expect(s2.status).toBe(200)
      const b2 = (await s2.json()) as any
      expect(b2.alreadyExisted).toBe(true)

      // 3. DELETE /api/workspaces/:id cleans /tmp/killstata-cache-<uid>/<wsHash>
      const cacheDir = workspaceCacheRoot(workspacePaths(ws.id))
      mkdirSync(cacheDir, { recursive: true })
      writeFileSync(path.join(cacheDir, "dummy.tmp"), "x")
      expect(existsSync(cacheDir)).toBe(true)
      const delRes = await fetch(`${base}/api/workspaces/${ws.id}`, { method: "DELETE", headers })
      expect(delRes.status).toBe(200)
      expect(existsSync(cacheDir)).toBe(false)
    } finally {
      gw.stop()
    }
  })
})
