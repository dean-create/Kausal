import { afterEach, describe, expect, test } from "bun:test"
import type { ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { CodexRpc } from "../../../packages/codex-client/src/rpc"
import { toChatRequest } from "../../../packages/model-adapter/src/translate"
import { readAnswerReceipt } from "../src/answer-receipts"
import { generateThreadTitle } from "../src/auto-title"
import { startGateway } from "../src/http"
import { resolveUpstreamConfig, saveSettings, upstreamRuntimeFields } from "../src/settings"
import { TurnInProgressError, WorkspaceWorker } from "../src/worker"
import { createWorkspace } from "../src/workspaces"

const temps: string[] = []
const gateways: Array<{ stop(): void; stopAndWait(): Promise<void> }> = []
const servers: Array<{ stop(force?: boolean): unknown }> = []
const origDataDir = process.env.KILLSTATA_DATA_DIR
const origKey = process.env.DEEPSEEK_API_KEY
const origBase = process.env.UPSTREAM_BASE_URL

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function makeBrokenChild(throwMsg = "EPIPE broken pipe") {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough & { write: (...args: any[]) => any }
    stdout: PassThrough
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    kill: () => boolean
  }
  const stdin = new PassThrough()
  stdin.write = (() => {
    throw new Error(throwMsg)
  }) as any
  proc.stdin = stdin as any
  proc.stdout = new PassThrough()
  proc.exitCode = null
  proc.signalCode = null
  proc.kill = () => true
  return proc
}

afterEach(async () => {
  for (const g of gateways.splice(0)) {
    await g.stopAndWait().catch(() => g.stop())
  }
  for (const s of servers.splice(0)) s.stop(true)
  if (origDataDir === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = origDataDir
  if (origKey === undefined) delete process.env.DEEPSEEK_API_KEY
  else process.env.DEEPSEEK_API_KEY = origKey
  if (origBase === undefined) delete process.env.UPSTREAM_BASE_URL
  else process.env.UPSTREAM_BASE_URL = origBase
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch {}
  }
})

describe("Wave 3 G-07: real CodexRpc respond() error & async answer-receipts compliance", () => {
  test("real CodexRpc write failure triggers worker.reply catch and writes rpc.status=failed (never written)", async () => {
    process.env.KILLSTATA_DATA_DIR = makeTempDir("ks-w3-g07-sync-")
    const ws = createWorkspace("g07-sync")
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "tok" })
    const threadId = randomUUID()
    const turnId = randomUUID()
    const rpc = new CodexRpc({}, undefined, undefined, 64, {
      spawnChild: () => makeBrokenChild("EPIPE broken stdin") as unknown as ChildProcess,
    })
    rpc.onExit = () => {
      if ((worker as any).rpc === rpc) {
        ;(worker as any).rpc = undefined
        ;(worker as any).cleanup()
      }
    }
    ;(worker as any).rpc = rpc
    ;(worker as any).active.set(threadId, turnId)

    await (worker as any).onServerRequest({
      id: "rpc-q-1",
      method: "item/tool/requestUserInput",
      params: {
        threadId,
        turnId,
        questions: [{ id: "q1", header: "聚类", question: "按哪层聚类？", isOther: true, options: [{ label: "省份", description: "省级" }] }],
      },
    })
    const interaction = worker.pendingInteractions()[0]!
    expect(() => worker.reply(interaction.id, { kind: "answers", answers: { q1: ["省份"] } })).toThrow("EPIPE broken stdin")

    const receipt = readAnswerReceipt(worker.paths, threadId, interaction.id)
    expect(receipt).not.toBeNull()
    expect(receipt!.dispatch).not.toBeNull()
    expect(receipt!.dispatch!.gateway.status).toBe("returned")
    expect(receipt!.dispatch!.rpc.status).toBe("failed")
    expect(receipt!.outcome).toBe("rpc_write_failed")
  })

  test("async finish rejection preserves dispatch.json for both item/tool/call and non-tool question interactions", async () => {
    process.env.KILLSTATA_DATA_DIR = makeTempDir("ks-w3-g07-async-")
    const ws = createWorkspace("g07-async")
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "tok" })
    const threadId = randomUUID()
    const turnId = randomUUID()
    const sent: any[] = []
    const fakeRpc = {
      respond(id: unknown, body: unknown) { sent.push({ id, body }) },
    }
    ;(worker as any).rpc = fakeRpc
    ;(worker as any).active.set(threadId, turnId)

    // 1) item/tool/call async finish rejection -> sends structured error tool result and writes dispatch.json
    const toolInteractionId = randomUUID()
    ;(worker as any).addInteraction(
      { id: "tool-rpc-1", method: "item/tool/call", params: { threadId, turnId, tool: "research_deliver" } },
      {
        id: toolInteractionId,
        threadId,
        turnId,
        kind: "question",
        questions: [{ id: "confirm", header: "确认", question: "是否继续？", isOther: false, options: [{ label: "继续", description: "继续" }] }],
      },
      {
        finish: async () => { throw new Error("async finalize explosion") },
      },
    )
    worker.reply(toolInteractionId, { kind: "answers", answers: { confirm: ["继续"] } })
    await Promise.allSettled([...(worker as any).pendingOps])

    expect(sent).toHaveLength(1)
    expect(sent[0]!.body.success).toBe(false)
    expect(sent[0]!.body.contentItems[0].text).toContain("async finalize explosion")
    const toolReceipt = readAnswerReceipt(worker.paths, threadId, toolInteractionId)
    expect(toolReceipt?.dispatch).not.toBeNull()
    expect(toolReceipt!.dispatch!.gateway.status).toBe("returned")
    expect(toolReceipt!.dispatch!.rpc.status).toBe("written")
    expect(toolReceipt!.outcome).toBe("rpc_write_returned")

    // 2) non-tool interaction async finish rejection -> gateway_failed + rpc.status=not_attempted, NO rpc.respond
    const qInteractionId = randomUUID()
    ;(worker as any).addInteraction(
      { id: "q-rpc-2", method: "item/tool/requestUserInput", params: { threadId, turnId } },
      {
        id: qInteractionId,
        threadId,
        turnId,
        kind: "question",
        questions: [{ id: "q1", header: "问题", question: "请选择", isOther: false, options: [{ label: "A", description: "A" }] }],
      },
      {
        finish: async () => { throw new Error("async question failure") },
      },
    )
    worker.reply(qInteractionId, { kind: "answers", answers: { q1: ["A"] } })
    await Promise.allSettled([...(worker as any).pendingOps])

    expect(sent).toHaveLength(1) // no bogus RPC sent for non-tool interaction
    const qReceipt = readAnswerReceipt(worker.paths, threadId, qInteractionId)
    expect(qReceipt?.dispatch).not.toBeNull()
    expect(qReceipt!.dispatch!.gateway.status).toBe("failed")
    expect(qReceipt!.dispatch!.rpc.status).toBe("not_attempted")
    expect(qReceipt!.outcome).toBe("gateway_failed")
  })

  test("non-question approval reply sync respond() failure still emits interaction.resolved and clears pending", async () => {
    process.env.KILLSTATA_DATA_DIR = makeTempDir("ks-w3-g07-decision-")
    const ws = createWorkspace("g07-decision")
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "tok" })
    const threadId = randomUUID()
    const turnId = randomUUID()
    const brokenChild = makeBrokenChild("EPIPE broken decision stdin")
    const rpc = new CodexRpc({}, undefined, undefined, 64, {
      spawnChild: () => brokenChild as unknown as ChildProcess,
    })
    ;(worker as any).rpc = rpc
    ;(worker as any).active.set(threadId, turnId)

    const interactionId = randomUUID()
    ;(worker as any).addInteraction(
      { id: "dec-rpc-1", method: "item/commandExecution/requestApproval", params: { threadId, turnId } },
      {
        id: interactionId,
        threadId,
        turnId,
        kind: "command",
        title: "执行命令",
        detail: "python -c 1",
      },
    )
    const events: any[] = []
    const unsub = worker.subscribe((e) => events.push(e))
    try {
      expect(() => worker.reply(interactionId, { kind: "decision", approve: true })).toThrow("EPIPE broken decision stdin")
      expect(worker.pendingInteractions()).toHaveLength(0)
      expect(events.some((e) => e.type === "interaction.resolved" && e.interactionId === interactionId && e.threadId === threadId)).toBe(true)
    } finally {
      unsub()
    }
  })
})

describe("Wave 3 G-06: onSpec refuses cleanly in Plan mode (<2 cols and >=2 cols)", () => {
  test("Plan mode returns structured plan_mode_forbidden without running collinearity or popping spec card", async () => {
    process.env.KILLSTATA_DATA_DIR = makeTempDir("ks-w3-g06-")
    const ws = createWorkspace("g06-plan")
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "tok" })
    writeFileSync(path.join(worker.paths.inputs, "panel.csv"), "id,year,y,x1,x2\n1,2020,1,2,3\n1,2021,2,3,4\n")
    const threadId = randomUUID()
    const turnId = randomUUID()
    const replies: any[] = []
    let execCalls = 0
    const fakeRpc = {
      respond(id: unknown, body: unknown) { replies.push({ id, body }) },
      async request(method: string) {
        if (method === "command/exec") execCalls++
        return { exitCode: 0, stdout: "{}", stderr: "" }
      },
    }
    ;(worker as any).rpc = fakeRpc
    ;(worker as any).active.set(threadId, turnId)
    ;(worker as any).managedTurnContexts.set(threadId, { rpc: fakeRpc, turnId, mode: "plan", modeDeveloperInstructionsSHA256: "a" })

    // >= 2 explanatory/control columns (previously ran collinearity then returned silently, hanging turn)
    await (worker as any).onDynamicTool({
      id: 1,
      method: "item/tool/call",
      params: {
        tool: "research_spec",
        threadId,
        turnId,
        arguments: { dependent: "y", explanatory: ["x1"], controls: ["x2"], fixedEffects: ["id"], clusterBy: ["id"], sample: "panel.csv", inference: "cluster", identification: "did" },
      },
    })
    // < 2 columns (previously bypassed Plan mode and opened confirmation card!)
    await (worker as any).onDynamicTool({
      id: 2,
      method: "item/tool/call",
      params: {
        tool: "research_spec",
        threadId,
        turnId,
        arguments: { dependent: "y", explanatory: ["x1"], controls: [], fixedEffects: [], clusterBy: [], sample: "all", inference: "iid", identification: "ols" },
      },
    })

    expect(execCalls).toBe(0)
    expect(worker.pendingInteractions()).toHaveLength(0)
    expect(replies).toHaveLength(2)
    for (const r of replies) {
      expect(r.body.success).toBe(false)
      const parsed = JSON.parse(r.body.contentItems[0].text)
      expect(parsed.confirmed).toBe(false)
      expect(parsed.code).toBe("plan_mode_forbidden")
    }

    // Also verify persisted thread-modes.json Plan mode works even without managedTurnContexts
    ;(worker as any).managedTurnContexts.clear()
    ;(worker as any).setMode(threadId, "plan")
    await (worker as any).onDynamicTool({
      id: 3,
      method: "item/tool/call",
      params: {
        tool: "research_spec",
        threadId,
        turnId,
        arguments: { dependent: "y", explanatory: ["x1"], controls: [], fixedEffects: [], clusterBy: [], sample: "all", inference: "iid", identification: "ols" },
      },
    })
    expect(worker.pendingInteractions()).toHaveLength(0)
    expect(replies).toHaveLength(3)
    expect(JSON.parse(replies[2]!.body.contentItems[0].text).code).toBe("plan_mode_forbidden")
  })
})

describe("Wave 3 G-09: compact() 409 guard, dead code removal, and 4-map cache invalidation", () => {
  test("compactThread is removed; compact() rejects active/pending threads and clears all 4 first-injection caches", async () => {
    expect("compactThread" in WorkspaceWorker.prototype).toBe(false)
    process.env.KILLSTATA_DATA_DIR = makeTempDir("ks-w3-g09-")
    const ws = createWorkspace("g09-compact")
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "tok" })
    const threadId = randomUUID()
    const rpcCalls: string[] = []
    ;(worker as any).rpc = {
      async request(method: string) {
        rpcCalls.push(method)
        return {}
      },
    }
    ;(worker as any).loaded.add(threadId)

    // 1) Active turn -> rejects with TurnInProgressError without calling thread/compact/start
    ;(worker as any).active.set(threadId, "turn-active")
    await expect(worker.compact(threadId)).rejects.toBeInstanceOf(TurnInProgressError)
    expect(rpcCalls).toEqual([])
    ;(worker as any).active.delete(threadId)

    // 2) Populate all 4 first-injection deduplication maps
    ;(worker as any).threadConventionsHash.set(threadId, "h-conv")
    ;(worker as any).threadTypographySig.set(threadId, "sig-typo")
    ;(worker as any).threadStataGuidanceSig.set(threadId, "sig-stata")
    ;(worker as any).threadRGuidanceSig.set(threadId, "sig-r")

    // 3) Idle compact succeeds and clears all 4 caches
    await worker.compact(threadId)
    expect(rpcCalls).toEqual(["thread/compact/start"])
    expect((worker as any).threadConventionsHash.has(threadId)).toBe(false)
    expect((worker as any).threadTypographySig.has(threadId)).toBe(false)
    expect((worker as any).threadStataGuidanceSig.has(threadId)).toBe(false)
    expect((worker as any).threadRGuidanceSig.has(threadId)).toBe(false)

    // 4) Auto-compaction notification (item/completed contextCompaction) also clears all 4 caches
    ;(worker as any).threadConventionsHash.set(threadId, "h-conv-2")
    ;(worker as any).threadTypographySig.set(threadId, "sig-typo-2")
    ;(worker as any).threadStataGuidanceSig.set(threadId, "sig-stata-2")
    ;(worker as any).threadRGuidanceSig.set(threadId, "sig-r-2")
    ;(worker as any).onNotification({
      method: "item/completed",
      params: { threadId, turnId: "t-auto", item: { id: "c1", type: "contextCompaction" } },
    })
    expect((worker as any).threadConventionsHash.has(threadId)).toBe(false)
    expect((worker as any).threadTypographySig.has(threadId)).toBe(false)
    expect((worker as any).threadStataGuidanceSig.has(threadId)).toBe(false)
    expect((worker as any).threadRGuidanceSig.has(threadId)).toBe(false)
  })
})

describe("Wave 3 G-12: pendingOps tracking for repro/report/profile & preserve threadModelOverrides on idle reap", () => {
  test("execInRepro, renderReport, and profileDataInput block idle reap and config restart while running", async () => {
    process.env.KILLSTATA_DATA_DIR = makeTempDir("ks-w3-g12-ops-")
    const ws = createWorkspace("g12-ops")
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "tok" })

    const runWithGate = async (invoke: () => Promise<unknown>) => {
      let releaseExec!: () => void
      const execGate = new Promise<void>((r) => { releaseExec = r })
      let stopped = false
      ;(worker as any).rpc = {
        async request(method: string) {
          if (method === "command/exec") {
            await execGate
            return { exitCode: 0, stdout: '{"ok":true}', stderr: "" }
          }
          return {}
        },
        closeAndWait: async () => { stopped = true },
        close: () => { stopped = true },
      }
      const pending = invoke()
      await Bun.sleep(10)
      ;(worker as any).lastActivityAt = Date.now() - 60_000
      // Must NOT be idle while op is running
      expect(worker.isIdleForReap(Date.now(), 1_000)).toBe(false)
      expect(await worker.reapIfIdle(1_000)).toBe(false)
      expect(stopped).toBe(false)

      // Config hot refresh must wait for the running op instead of killing rpc mid-flight
      worker.markConfigChanged()
      const refreshPromise = (worker as any).refreshConfigIfNeeded()
      await Bun.sleep(10)
      expect(stopped).toBe(false)

      releaseExec()
      await pending
      await refreshPromise
      expect(stopped).toBe(true)
    }

    await runWithGate(() => worker.execInRepro(["python", "-c", "1"], worker.paths.repro, 5_000))
    await runWithGate(() => worker.renderReport(["python", "-c", "1"], worker.paths.repro, {}, 5_000))
    await runWithGate(() => worker.profileDataInput("a.csv", path.join(worker.paths.repro, "p.json")))
  })

  test("reapIfIdle preserves per-thread threadModelOverrides across idle worker recycle", async () => {
    process.env.KILLSTATA_DATA_DIR = makeTempDir("ks-w3-g12-override-")
    const ws = createWorkspace("g12-override")
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "tok" })
    const tid = randomUUID()
    let stopped = false
    ;(worker as any).rpc = {
      closeAndWait: async () => { stopped = true },
      close: () => { stopped = true },
    }
    const overrideSnapshot = {
      upstream: { baseURL: "https://api.deepseek.com/v1", apiKey: "sk-test-override", model: "deepseek-reasoner", reasoningDialect: "deepseek" as const },
      binding: { provider: "deepseek", model: "deepseek-reasoner" },
      storedSettings: { provider: "deepseek", model: "deepseek-reasoner" } as any,
    }
    worker.applyThreadSwitch(tid, overrideSnapshot)
    ;(worker as any).lastActivityAt = Date.now() - 60_000

    expect(await worker.reapIfIdle(1_000)).toBe(true)
    expect(stopped).toBe(true)
    expect(worker.activeUpstream(tid)?.model).toBe("deepseek-reasoner")
    expect(worker.activeBinding(tid)).toEqual({ provider: "deepseek", model: "deepseek-reasoner" })
    expect(worker.threadStoredSettings(tid)?.model).toBe("deepseek-reasoner")
  })

  test("P1 #2 deadlock regression: profileDataInput, bound renderReport, and execInRepro never deadlock against pending configRestart", async () => {
    process.env.KILLSTATA_DATA_DIR = makeTempDir("ks-w3-g12-deadlock-")
    const ws = createWorkspace("g12-deadlock")
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "tok" })

    let releaseOp1!: () => void
    const op1Gate = new Promise<void>((r) => { releaseOp1 = r })
    let execCount = 0
    let stopped = false
    const fakeRpc: any = {
      async request(method: string, params: any) {
        if (method === "command/exec") {
          execCount++
          if (params.command?.[0] === "op1-slow") await op1Gate
          return { exitCode: 0, stdout: '{"ok":true}', stderr: "" }
        }
        return {}
      },
      closeAndWait: async () => { stopped = true },
      close: () => { stopped = true },
    }
    ;(worker as any).rpc = fakeRpc

    // 1) Start op1 inside pendingOps, mark config dirty, kick off refreshConfigIfNeeded()
    const op1 = worker.execInRepro(["op1-slow"], worker.paths.repro, 5_000)
    await Bun.sleep(10)
    worker.markConfigChanged()
    const refresh = (worker as any).refreshConfigIfNeeded()
    await Bun.sleep(10)
    expect((worker as any).configRestart).toBeDefined()
    expect(stopped).toBe(false)

    // 2) Turn becomes active while refresh is waiting on op1; profileDataInput, bound renderReport, and execInRepro must all settle WITHOUT waiting for op1 or deadlocking
    const tid = randomUUID()
    ;(worker as any).active.set(tid, "turn-dl")
    const raceTimeout = (label: string) => new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`deadlock in ${label}`)), 1_000))

    const [profileRes, reportRes, reproRes] = await Promise.race([
      Promise.all([
        worker.profileDataInput("a.csv", path.join(worker.paths.repro, "p-dl.json")),
        worker.renderReport(["report-fast"], worker.paths.repro, {}, 5_000, { rpc: fakeRpc, isCurrent: () => true }),
        worker.execInRepro(["repro-fast"], worker.paths.repro, 5_000),
      ]),
      raceTimeout("active-turn concurrent ops"),
    ])
    expect(profileRes.exitCode).toBe(0)
    expect(reportRes.exitCode).toBe(0)
    expect(reproRes.exitCode).toBe(0)
    expect(execCount).toBe(4)

    // 3) Releasing op1 lets refreshConfigIfNeeded exit immediately (not stopping rpc while turn is active)
    releaseOp1()
    await Promise.race([Promise.all([op1, refresh]), raceTimeout("refresh exit while turn active")])
    expect(stopped).toBe(false)
    expect((worker as any).configRestart).toBeUndefined()

    // 4) Non-active case: op2 in pendingOps + refreshConfigIfNeeded waiting + bound renderReport -> still zero deadlock, then stops rpc once both finish
    ;(worker as any).active.delete(tid)
    let releaseOp2!: () => void
    const op2Gate = new Promise<void>((r) => { releaseOp2 = r })
    fakeRpc.request = async (method: string, params: any) => {
      if (method === "command/exec" && params.command?.[0] === "op2-slow") await op2Gate
      return { exitCode: 0, stdout: '{"ok":true}', stderr: "" }
    }
    const op2 = worker.execInRepro(["op2-slow"], worker.paths.repro, 5_000)
    await Bun.sleep(10)
    worker.markConfigChanged()
    const refresh2 = (worker as any).refreshConfigIfNeeded()
    await Bun.sleep(10)
    expect((worker as any).configRestart).toBeDefined()

    const boundRes = await Promise.race([
      worker.renderReport(["bound-idle"], worker.paths.repro, {}, 5_000, { rpc: fakeRpc, isCurrent: () => true }),
      raceTimeout("idle bound renderReport"),
    ])
    expect(boundRes.exitCode).toBe(0)
    expect(stopped).toBe(false)

    releaseOp2()
    await Promise.race([Promise.all([op2, refresh2]), raceTimeout("idle refresh completion")])
    expect(stopped).toBe(true)
  })
})

describe("Wave 3 F-12: http.ts revisit /?token= handling", () => {
  test("logged-in browser revisiting /?token=... redirects 302 to /; unauthenticated browser gets friendly 401 HTML; non-HTML gets 401 JSON", async () => {
    process.env.KILLSTATA_DATA_DIR = makeTempDir("ks-w3-f12-")
    const g = startGateway({ port: 0 })
    gateways.push(g)
    const base = `http://127.0.0.1:${g.server.port}`

    // 1) First visit with valid launch token sets session cookie and redirects to /
    const first = await fetch(g.launchUrl, { redirect: "manual" })
    expect(first.status).toBe(302)
    expect(first.headers.get("location")).toBe("/")
    const cookie = (first.headers.get("set-cookie") ?? "").split(";")[0]!
    expect(cookie).toContain("ks_session=")

    // 2) Logged-in browser revisiting used launchUrl OR arbitrary /?token= redirects 302 to / (strips token!)
    const revisitUsed = await fetch(g.launchUrl, { redirect: "manual", headers: { cookie, accept: "text/html" } })
    expect(revisitUsed.status).toBe(302)
    expect(revisitUsed.headers.get("location")).toBe("/")
    expect(revisitUsed.headers.get("cache-control")).toBe("no-store")

    const revisitStale = await fetch(`${base}/?token=stale-old-token`, { redirect: "manual", headers: { cookie, accept: "text/html" } })
    expect(revisitStale.status).toBe(302)
    expect(revisitStale.headers.get("location")).toBe("/")

    // 3) Unauthenticated browser (Accept: text/html) with used/bad token gets friendly 401 HTML (not raw JSON)
    const unauthHtml = await fetch(g.launchUrl, { redirect: "manual", headers: { accept: "text/html" } })
    expect(unauthHtml.status).toBe(401)
    expect(unauthHtml.headers.get("content-type")).toContain("text/html")
    expect(unauthHtml.headers.get("content-security-policy")).toContain("default-src 'none'")
    const htmlBody = await unauthHtml.text()
    expect(htmlBody).toContain("启动链接已失效")
    expect(htmlBody).not.toContain('{"error"')

    // 4) Unauthenticated non-HTML client still receives 401 JSON (compat with existing auth tests)
    const unauthApi = await fetch(g.launchUrl, { redirect: "manual" })
    expect(unauthApi.status).toBe(401)
    expect(await unauthApi.json()).toEqual({ error: "启动链接无效" })
  })
})

describe("Wave 3 G-15: settings.ts forwards reasoningDialect for auto-title and lightweight chat", () => {
  test("upstreamRuntimeFields always includes reasoningDialect when protocol=openai-completions and reasoningEffort=null", async () => {
    process.env.KILLSTATA_DATA_DIR = makeTempDir("ks-w3-g15-")

    saveSettings({ provider: "deepseek", model: "deepseek-chat", reasoningEffort: null })
    expect(upstreamRuntimeFields(resolveUpstreamConfig())).toEqual({ reasoningDialect: "deepseek" })

    saveSettings({ provider: "qwen", model: "qwen3-max", reasoningEffort: null })
    expect(upstreamRuntimeFields(resolveUpstreamConfig())).toEqual({ reasoningDialect: "dashscope" })

    saveSettings({ provider: "zhipu", model: "glm-4.5", reasoningEffort: null })
    expect(upstreamRuntimeFields(resolveUpstreamConfig())).toEqual({ reasoningDialect: "thinking-toggle" })

    saveSettings({ provider: "spark", model: "generalv3.5", reasoningEffort: null })
    expect(upstreamRuntimeFields(resolveUpstreamConfig())).toEqual({ reasoningDialect: "none" })

    // MiniMax DeepSeek-Flash defaults to reasoningEffort: "low" when unset; explicit override and other MiniMax models stay intact
    saveSettings({ provider: "minimax", model: "DeepSeek-Flash", reasoningEffort: null })
    expect(upstreamRuntimeFields(resolveUpstreamConfig())).toEqual({
      protocol: "openai-completions",
      reasoningEffort: "low",
      reasoningDialect: "openai-effort",
    })
    saveSettings({ provider: "minimax", model: "DeepSeek-Flash", reasoningEffort: "high" })
    expect(upstreamRuntimeFields(resolveUpstreamConfig())).toEqual({
      protocol: "openai-completions",
      reasoningEffort: "high",
      reasoningDialect: "openai-effort",
    })
    saveSettings({ provider: "minimax", model: "DeepSeek-Flash", reasoningEffort: "off" })
    expect(upstreamRuntimeFields(resolveUpstreamConfig())).toEqual({
      protocol: "openai-completions",
      reasoningEffort: "off",
      reasoningDialect: "openai-effort",
    })
    saveSettings({ provider: "deepseek", model: "DeepSeek-Flash", reasoningEffort: null })
    expect(upstreamRuntimeFields(resolveUpstreamConfig())).toEqual({ reasoningDialect: "deepseek" })
    saveSettings({ provider: "minimax", model: "MiniMax-M4", reasoningEffort: null })
    expect(upstreamRuntimeFields(resolveUpstreamConfig())).toEqual({ reasoningDialect: "openai-effort" })

    // Verify auto-title actually disables thinking using upstreamRuntimeFields output
    saveSettings({ provider: "deepseek", model: "deepseek-chat", reasoningEffort: null, fastModel: "auto" })
    const runtimeFields = upstreamRuntimeFields(resolveUpstreamConfig())
    const seenBodies: any[] = []
    await generateThreadTitle({
      prompt: "请基于 did.xlsx 做双向固定效应回归并汇报聚类标准误与平行趋势检验",
      upstream: { baseURL: "https://api.deepseek.com/v1", apiKey: "sk-test-g15", model: "deepseek-chat", ...runtimeFields },
      fetchImpl: (async (_u: any, init: any) => {
        seenBodies.push(JSON.parse(String(init.body)))
        return Response.json({ choices: [{ message: { content: "双向固定效应回归" } }] })
      }) as unknown as typeof fetch,
    })
    expect(seenBodies[0]?.thinking).toEqual({ type: "disabled" })

    // Verify lightweight chat disableReasoning produces thinking:{type:"disabled"} via toChatRequest
    const lightChat = toChatRequest(
      { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "你好" }] }] },
      { ...runtimeFields, reasoningEffort: "off" },
    ).chat
    expect(lightChat.thinking).toEqual({ type: "disabled" })
  })

  test("P1 #1: resolveScopedFastUpstream omits reasoning_effort for openai-effort/anthropic-adaptive fast models while disabling thinking for deepseek/dashscope/thinking-toggle", () => {
    process.env.KILLSTATA_DATA_DIR = makeTempDir("ks-w3-g15-dialect-")
    const ws = createWorkspace("g15-dialect")
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "tok" })
    const sampleBody = { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "你好" }] }] }

    // 1) OpenAI (openai-effort): neither null nor inherited "high" should send reasoning_effort ("none" or "high") to gpt-4o-mini
    for (const effort of [null, "high"] as const) {
      saveSettings({ provider: "openai", model: "gpt-4.1", reasoningEffort: effort, fastModel: "auto" })
      const runtime = upstreamRuntimeFields(resolveUpstreamConfig())
      const fast = (worker as any).resolveScopedFastUpstream(
        { baseURL: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-4.1", ...runtime },
        "openai",
        { disableReasoning: true },
      )
      expect(fast.model).toBe("gpt-4o-mini")
      expect(fast.reasoningEffort).toBeNull()
      const chat = toChatRequest(sampleBody, fast).chat
      expect("reasoning_effort" in chat).toBe(false)
      expect("thinking" in chat).toBe(false)
    }

    // 2) Moonshot & MiniMax (openai-effort): omit reasoning_effort on fast models
    for (const [provider, model, expectedFast] of [
      ["moonshot", "kimi-k2-0905-preview", "moonshot-v1-8k"],
      ["minimax", "MiniMax-M4", "MiniMax-M3.1-Flash"],
    ] as const) {
      saveSettings({ provider, model, reasoningEffort: "medium", fastModel: "auto" })
      const runtime = upstreamRuntimeFields(resolveUpstreamConfig())
      const fast = (worker as any).resolveScopedFastUpstream(
        { baseURL: "https://example.invalid/v1", apiKey: "sk-test", model, ...runtime },
        provider,
        { disableReasoning: true },
      )
      expect(fast.model).toBe(expectedFast)
      expect(fast.reasoningEffort).toBeNull()
      const chat = toChatRequest(sampleBody, fast).chat
      expect("reasoning_effort" in chat).toBe(false)
    }

    // 3) DeepSeek / Qwen (dashscope) / Zhipu (thinking-toggle): explicitly disable thinking via reasoningEffort: "off"
    saveSettings({ provider: "deepseek", model: "deepseek-reasoner", reasoningEffort: "high", fastModel: "auto" })
    const dsFast = (worker as any).resolveScopedFastUpstream(
      { baseURL: "https://api.deepseek.com/v1", apiKey: "sk-test", model: "deepseek-reasoner", ...upstreamRuntimeFields(resolveUpstreamConfig()) },
      "deepseek",
      { disableReasoning: true },
    )
    expect(dsFast.reasoningEffort).toBe("off")
    expect(toChatRequest(sampleBody, dsFast).chat.thinking).toEqual({ type: "disabled" })

    saveSettings({ provider: "qwen", model: "qwen3-max", reasoningEffort: null, fastModel: "auto" })
    const qwenFast = (worker as any).resolveScopedFastUpstream(
      { baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKey: "sk-test", model: "qwen3-max", ...upstreamRuntimeFields(resolveUpstreamConfig()) },
      "qwen",
      { disableReasoning: true },
    )
    expect(qwenFast.model).toBe("qwen-turbo")
    expect(qwenFast.reasoningEffort).toBe("off")
    expect(toChatRequest(sampleBody, qwenFast).chat.enable_thinking).toBe(false)

    saveSettings({ provider: "zhipu", model: "glm-4.6", reasoningEffort: null, fastModel: "auto" })
    const zhipuFast = (worker as any).resolveScopedFastUpstream(
      { baseURL: "https://open.bigmodel.cn/api/paas/v4", apiKey: "sk-test", model: "glm-4.6", ...upstreamRuntimeFields(resolveUpstreamConfig()) },
      "zhipu",
      { disableReasoning: true },
    )
    expect(zhipuFast.model).toBe("glm-4-flash")
    expect(zhipuFast.reasoningEffort).toBe("off")
    expect(toChatRequest(sampleBody, zhipuFast).chat.thinking).toEqual({ type: "disabled" })
  })
})

const HAS_LOCAL_CODEX_BIN = existsSync(path.resolve(import.meta.dir, "../../../.cache/npm-codex/node_modules/.bin/codex"))

describe("Wave 3 F-09 E2E: real Codex fast-fails on upstream HTTP 402 without multi-round retries", () => {
  test.skipIf(!HAS_LOCAL_CODEX_BIN)("upstream 402 hits upstream exactly once and finishes with insufficient_balance notice", async () => {
    process.env.KILLSTATA_DATA_DIR = makeTempDir("ks-w3-402-e2e-")
    process.env.DEEPSEEK_API_KEY = "sk-test-402-e2e-key"
    let upstreamHits = 0
    const fakeUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        upstreamHits++
        return new Response(JSON.stringify({ error: { message: "Insufficient Balance", code: "insufficient_balance_error" } }), {
          status: 402,
          headers: { "content-type": "application/json" },
        })
      },
    })
    servers.push(fakeUpstream)
    process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${fakeUpstream.port}/v1`

    const g = startGateway({ port: 0 })
    gateways.push(g)
    const base = `http://127.0.0.1:${g.server.port}`
    const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
    const ws = ((await (await fetch(`${base}/api/workspaces`, { method: "POST", headers, body: JSON.stringify({ name: "402-fast-fail" }) })).json()) as { id: string }).id
    const tid = ((await (await fetch(`${base}/api/workspaces/${ws}/threads`, { method: "POST", headers, body: "{}" })).json()) as { id: string }).id

    const events: any[] = []
    const unsub = g.workers.get(ws)!.subscribe((e) => events.push(e))
    try {
      const t0 = Date.now()
      const turnRes = await fetch(`${base}/api/workspaces/${ws}/threads/${tid}/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "测试 402 快速失败" }),
      })
      expect(turnRes.status).toBe(202)
      const deadline = Date.now() + 20_000
      while (!events.some((e) => e.type === "turn.completed" && e.threadId === tid)) {
        if (Date.now() > deadline) throw new Error("timeout waiting for turn.completed on 402")
        await Bun.sleep(40)
      }
      const completed = events.find((e) => e.type === "turn.completed" && e.threadId === tid)
      expect(upstreamHits).toBe(1)
      expect(Date.now() - t0).toBeLessThan(15_000)
      expect(completed.status).toBe("failed")
      expect(completed.errorMeta?.category).toBe("insufficient_balance")
      expect(completed.errorMeta?.retryable).toBe(false)
      expect(existsSync(path.join(process.env.KILLSTATA_DATA_DIR!, "workspaces", ws))).toBe(true)
      expect(readFileSync(path.join(process.env.KILLSTATA_DATA_DIR!, "workspaces", ws, "workspace.json"), "utf8")).toContain("402-fast-fail")
    } finally {
      unsub()
    }
  }, 30_000)
})
