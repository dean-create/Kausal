import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { GatewayEvent, Interaction, ThreadUsageSnapshot, TurnTelemetry } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"
import {
  displayCommand,
  Md,
  normalizeLineEndings,
  Pre,
  reasoningText,
  StepGroup,
  toolCallDetails,
  toolFailureDetail,
} from "../src/components/Items"
import {
  collectArchivedThreadIds,
  filterActivePending,
  filterActiveThreadIds,
  maybeSendDesktopNotify,
  parseKsProgress,
  syncTitleForPending,
} from "../src/lib/turn-notify"
import { setPrefs } from "../src/prefs"
import * as storeMod from "../src/store"

const WS_A = "11111111-1111-4111-8111-111111111111"
const WS_B = "22222222-2222-4222-8222-222222222222"
const THREAD_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const THREAD_ARCHIVED = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
const THREAD_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const THREAD_NEW = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"

const savedAPI = { ...api }
const origWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
const origDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
const origNotification = Object.getOwnPropertyDescriptor(globalThis, "Notification")
const origRAF = globalThis.requestAnimationFrame
const origCancel = globalThis.cancelAnimationFrame

function restoreGlobal(key: "window" | "document" | "Notification", desc: PropertyDescriptor | undefined) {
  if (desc) Object.defineProperty(globalThis, key, desc)
  else delete (globalThis as Record<string, unknown>)[key]
}

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function withStoreHooks<T>(fn: () => T): T {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const prev = internal.H
  internal.H = { useSyncExternalStore: (_sub: unknown, get: () => unknown) => get() }
  try {
    return fn()
  } finally {
    internal.H = prev
  }
}

function snapshot() {
  return withStoreHooks(() => storeMod.useStore((s) => s))
}

function makeInteraction(id: string, threadId: string, turnId = "turn-1"): Interaction {
  return {
    id,
    threadId,
    turnId,
    kind: "command",
    command: "python run.py",
    reason: "需要确认",
  }
}

let fakeDoc: {
  title: string
  hidden: boolean
  documentElement: { setAttribute: () => void; removeAttribute: () => void; style: { setProperty: () => void } }
}
let desktopNotices: Array<{ title: string; body?: string; tag?: string }>

beforeEach(() => {
  fakeDoc = {
    title: "Kausal",
    hidden: true,
    documentElement: { setAttribute: () => {}, removeAttribute: () => {}, style: { setProperty: () => {} } },
  }
  desktopNotices = []
  class FakeNotification {
    static permission: NotificationPermission = "granted"
    onclick: (() => void) | null = null
    constructor(title: string, opts?: { body?: string; tag?: string }) {
      desktopNotices.push({ title, body: opts?.body, tag: opts?.tag })
    }
    close() {}
  }
  Object.defineProperty(globalThis, "document", { value: fakeDoc, configurable: true })
  Object.defineProperty(globalThis, "Notification", { value: FakeNotification, configurable: true })
  Object.defineProperty(globalThis, "window", {
    value: {
      innerWidth: 1360,
      location: { search: "" },
      focus: () => {},
      matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    configurable: true,
  })
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0) as unknown as number
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
  setDemoReadOnly(false)
  setPrefs({ desktopNotify: true })
  storeMod.clearReadConfirmPrompted()
  storeMod.clearAllComposerDrafts()
})

afterEach(async () => {
  storeMod.resetDemo()
  storeMod.clearSelectedWorkspace()
  setDemoReadOnly(false)
  setPrefs({ desktopNotify: false })
  storeMod.clearReadConfirmPrompted()
  storeMod.clearAllComposerDrafts()
  await new Promise((r) => setTimeout(r, 0))
  Object.assign(api, savedAPI)
  restoreGlobal("window", origWindow)
  restoreGlobal("document", origDocument)
  restoreGlobal("Notification", origNotification)
  globalThis.requestAnimationFrame = origRAF
  globalThis.cancelAnimationFrame = origCancel
})

describe("#72139 归档线程不计入待办/提醒与桌面通知", () => {
  test("turn-notify 归档过滤纯函数与 desktopNotify archived 门禁", () => {
    const ids = collectArchivedThreadIds([{ id: THREAD_ARCHIVED }], new Set(["extra-1"]))
    expect(ids.has(THREAD_ARCHIVED)).toBe(true)
    expect(ids.has("extra-1")).toBe(true)

    const items = [makeInteraction("i1", THREAD_A), makeInteraction("i2", THREAD_ARCHIVED)]
    expect(filterActivePending(items, ids).map((x) => x.id)).toEqual(["i1"])
    expect(filterActiveThreadIds([THREAD_A, THREAD_ARCHIVED], ids)).toEqual([THREAD_A])

    expect(maybeSendDesktopNotify({ enabled: true, archived: true, title: "Kausal", body: "不应弹出" })).toBe(false)
    expect(desktopNotices).toHaveLength(0)

    syncTitleForPending("Kausal", 0, 1)
    expect(fakeDoc.title).toBe("[待确认] Kausal")
    syncTitleForPending("Kausal", 1, 0)
    expect(fakeDoc.title).toBe("Kausal")
  })

  test("已归档线程的 interaction.requested / turn.started / turn.completed 不入待办、不改页签标题、不弹桌面通知", async () => {
    let onEvent!: (e: GatewayEvent) => void
    api.events = (_ws, on) => { onEvent = on; return () => {} }
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: THREAD_A, title: "活跃研究", updatedAt: 2 }]
    api.archivedThreads = async () => [{ id: THREAD_ARCHIVED, title: "已归档研究", updatedAt: 1 }]
    api.state = async () => ({
      pending: [makeInteraction("i-arch-state", THREAD_ARCHIVED)],
      deliveries: [],
      active: [{ threadId: THREAD_ARCHIVED, turnId: "turn-arch" }],
      usage: [],
    })
    api.readThread = async () => ({ turns: [] })

    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    await new Promise((r) => setTimeout(r, 15))

    // 后端 state 中混入的已归档待办与运行态在 refreshArchived 后被完全排除，页签标题保持空闲
    expect(snapshot().pending).toEqual([])
    expect(snapshot().runningIds).toEqual([])
    expect(fakeDoc.title).toBe("Kausal")

    // 后台已归档线程推送 interaction.requested：完全忽略，不弹通知、不改标题
    onEvent({ seq: 1, type: "interaction.requested", interaction: makeInteraction("i-arch-sse", THREAD_ARCHIVED) })
    expect(snapshot().pending).toEqual([])
    expect(fakeDoc.title).toBe("Kausal")
    expect(desktopNotices).toHaveLength(0)

    // 后台已归档线程推送 turn.started / turn.completed：不入 runningIds、不改标题、不弹通知
    onEvent({ seq: 2, type: "turn.started", threadId: THREAD_ARCHIVED, turnId: "t-arch-1" })
    expect(snapshot().runningIds).toEqual([])
    onEvent({ seq: 3, type: "turn.completed", threadId: THREAD_ARCHIVED, turnId: "t-arch-1", status: "completed" })
    expect(fakeDoc.title).toBe("Kausal")
    expect(desktopNotices).toHaveLength(0)

    // 对照：未归档线程正常触发待确认、页签标题与桌面通知；另一活跃线程 turn.completed 不得把 [待确认] 覆盖成 [已完成]
    onEvent({ seq: 4, type: "interaction.requested", interaction: makeInteraction("i-live", THREAD_A) })
    expect(snapshot().pending.map((p) => p.id)).toEqual(["i-live"])
    expect(fakeDoc.title).toBe("[待确认] Kausal")
    expect(desktopNotices).toHaveLength(1)

    onEvent({ seq: 5, type: "turn.completed", threadId: THREAD_A, turnId: "t-live-1", status: "completed" })
    expect(fakeDoc.title).toBe("[待确认] Kausal")

    // 归档该线程后：待办立即清空，标题立即复位回 Kausal
    let archivedList = [{ id: THREAD_ARCHIVED, title: "已归档研究", updatedAt: 1 }]
    api.archiveThread = async (_ws, id) => {
      archivedList = [...archivedList, { id, title: "活跃研究", updatedAt: 3 }]
      return {}
    }
    api.threads = async () => []
    api.archivedThreads = async () => archivedList
    await storeMod.archiveThread(THREAD_A)
    expect(snapshot().pending).toEqual([])
    expect(snapshot().threadId).toBeUndefined()
    expect(fakeDoc.title).toBe("Kausal")
  })

  test("archiveThread 飞行期拦截新到 interaction；若后端 409 拒绝归档则恢复真实待办", async () => {
    let onEvent!: (e: GatewayEvent) => void
    const archiveReq = deferred<unknown>()
    const livePending = makeInteraction("i-409", THREAD_A)
    let statePending: Interaction[] = []

    api.events = (_ws, on) => { onEvent = on; return () => {} }
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: THREAD_A, title: "活跃研究", updatedAt: 2 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: statePending, deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({ turns: [] })
    api.archiveThread = async () => archiveReq.promise

    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    const archiving = storeMod.archiveThread(THREAD_A)

    // 归档请求飞行期间，SSE 到达的该线程交互被拦截，不弹通知不改标题
    onEvent({ seq: 1, type: "interaction.requested", interaction: livePending })
    expect(snapshot().pending).toEqual([])
    expect(fakeDoc.title).toBe("Kausal")
    expect(desktopNotices).toHaveLength(0)

    // 后端 409 拒绝归档 -> refreshState 自动恢复真实未归档待办与 [待确认] 标题
    statePending = [livePending]
    archiveReq.reject(Object.assign(new Error("待确认期间不可归档"), { status: 409 }))
    await archiving
    await new Promise((r) => setTimeout(r, 15))
    expect(snapshot().pending.map((p) => p.id)).toEqual(["i-409"])
    expect(fakeDoc.title).toBe("[待确认] Kausal")
  })

  test("deleteThread 飞行期拦截新到 interaction；后端 409 拒删后先释放拦截并经 refreshState 恢复待办与 [待确认] 标题", async () => {
    let onEvent!: (e: GatewayEvent) => void
    const delReq = deferred<{ ok: true }>()
    const livePending = makeInteraction("i-del-409", THREAD_A)
    let statePending: Interaction[] = []

    api.events = (_ws, on) => { onEvent = on; return () => {} }
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: THREAD_A, title: "活跃研究", updatedAt: 2 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: statePending, deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({ turns: [] })
    api.deleteThread = async () => delReq.promise

    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    const deleting = storeMod.deleteThread(THREAD_A)

    // 删除请求飞行期间，SSE 到达的该线程交互被拦截，不弹通知不改标题
    onEvent({ seq: 1, type: "interaction.requested", interaction: livePending })
    expect(snapshot().pending).toEqual([])
    expect(fakeDoc.title).toBe("Kausal")
    expect(desktopNotices).toHaveLength(0)

    // 后端 409 拒绝删除 -> 立即移除 archivingThreads 标记、触发 refreshState 恢复待办，并向上抛出错误供弹窗展示
    statePending = [livePending]
    delReq.reject(Object.assign(new Error("待确认期间不可删除"), { status: 409 }))
    await expect(deleting).rejects.toThrow("待确认期间不可删除")
    await new Promise((r) => setTimeout(r, 15))
    expect(snapshot().pending.map((p) => p.id)).toEqual(["i-del-409"])
    expect(fakeDoc.title).toBe("[待确认] Kausal")
  })

  test("archiveThread 飞行期 openWorkspace 与 loadAllWorkspaceThreads 回退分支同步过滤正在归档的线程", async () => {
    const archiveReq = deferred<unknown>()
    let wsBFallbackCalls = 0
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async (ws) => {
      if (ws === WS_B) {
        wsBFallbackCalls++
        return [{ id: THREAD_A, title: "归档中研究", updatedAt: 2 }, { id: THREAD_NEW, title: "B保留研究", updatedAt: 1 }]
      }
      return [{ id: THREAD_A, title: "归档中研究", updatedAt: 2 }, { id: THREAD_B, title: "A保留研究", updatedAt: 1 }]
    }
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({ turns: [] })
    api.archiveThread = async () => archiveReq.promise
    api.workspaceThreadsSummary = async () => { throw new Error("fallback") }
    api.health = async () => ({ ok: true, version: "0.2.18", model: "m", modelConfigured: true })
    api.workspaces = async () => [{ id: WS_A, name: "A", createdAt: 1 }, { id: WS_B, name: "B", createdAt: 2 }]

    await storeMod.boot()
    const archiving = storeMod.archiveThread(THREAD_A)

    // 1. 飞行期 loadAllWorkspaceThreads 走逐工作区回退分支拉取尚未缓存的 WS_B，必须过滤掉正在归档的 THREAD_A
    await storeMod.loadAllWorkspaceThreads()
    expect(wsBFallbackCalls).toBe(1)
    expect((snapshot().threadsByWorkspace[WS_B] ?? []).map((t) => t.id)).toEqual([THREAD_NEW])

    // 2. 飞行期重新 openWorkspace(WS_A) 也必须过滤掉正在归档的 THREAD_A
    await storeMod.openWorkspace(WS_A, { freshThread: true })
    expect(snapshot().threads.map((t) => t.id)).toEqual([THREAD_B])

    archiveReq.resolve({})
    await archiving
  })
})

describe("#72788 命令输出兼容 Windows \\r\\n 与孤立 \\r 换行防错位", () => {
  test("normalizeLineEndings 对无 \\r 文本零分配原样返回，对 \\r\\n 与孤立 \\r 精确归一化", () => {
    const unix = "line1\nline2\n"
    expect(normalizeLineEndings(unix)).toBe(unix)
    expect(normalizeLineEndings("a\r\nb\r\nc")).toBe("a\nb\nc")
    expect(normalizeLineEndings("step 1\rstep 2\rstep 3")).toBe("step 1\nstep 2\nstep 3")
    expect(normalizeLineEndings("col1  col2\r\n1.23  4.56\r7.89  0.12\n")).toBe("col1  col2\n1.23  4.56\n7.89  0.12\n")
  })

  test("Pre 渲染 Windows \\r\\n 与孤立 \\r 输出零 \\r 残留，且超过 15 行准确显示总行数", () => {
    const crlfRows = Array.from({ length: 16 }, (_, i) => `row_${i + 1}  0.${i}`).join("\r\n")
    const crlfHtml = renderToStaticMarkup(createElement(Pre, { text: crlfRows }))
    expect(crlfHtml).not.toContain("\r")
    expect(crlfHtml).toContain("row_1  0.0\nrow_2  0.1")
    expect(crlfHtml).toContain("共 16 行，在框内滚动查看")

    const loneCrRows = Array.from({ length: 17 }, (_, i) => `progress ${i + 1}/17`).join("\r")
    const loneCrHtml = renderToStaticMarkup(createElement(Pre, { text: loneCrRows }))
    expect(loneCrHtml).not.toContain("\r")
    expect(loneCrHtml).toContain("progress 1/17\nprogress 2/17")
    expect(loneCrHtml).toContain("共 17 行，在框内滚动查看")
  })

  test("toolCallDetails / toolFailureDetail / displayCommand / reasoningText / Md / parseKsProgress 均兼容 Windows \\r\\n 与孤立 \\r", () => {
    // 构造 8000 字符截断边界正好落在 \r\n 中间的 Windows 输出
    const boundaryWin = `${"a".repeat(7999)}\r\nTAIL_AFTER_BOUNDARY`
    const detail = toolCallDetails({
      id: "d-win",
      type: "dynamicToolCall",
      tool: "research_inspect",
      success: true,
      contentItems: [{ type: "inputText", text: boundaryWin }],
    })
    expect(detail.resultText).toBeDefined()
    expect(detail.resultText!).not.toContain("\r")
    expect(detail.resultText!).toContain("…（内容较长，已截断）")

    const failText = toolFailureDetail({
      id: "d-fail",
      type: "dynamicToolCall",
      tool: "research_run",
      success: false,
      contentItems: [{ type: "inputText", text: "Error line 1\r\nError line 2\rError line 3" }],
    })
    expect(failText).toBe("Error line 1\nError line 2\nError line 3")

    expect(displayCommand("/bin/zsh -lc 'echo 1\r\necho 2'")).toBe("echo 1\necho 2")
    expect(reasoningText({ id: "r1", type: "reasoning", liveReasoning: "第一行\r\n第二行\r第三行" })).toBe("第一行\n第二行\n第三行")

    // Md（含触发引用链接回退分支的 Windows CRLF 表格与代码块）渲染零 \r 残留且表格列不错位
    const winMd = "[ref]: https://example.com\r\n\r\n| 变量 | 系数 |\r\n| --- | --- |\r\n| treat | 0.420 |\r\n\r\n```py\r\nx = 1\r\ny = 2\r\n```"
    const mdHtml = renderToStaticMarkup(createElement(Md, { text: winMd }))
    expect(mdHtml).not.toContain("\r")
    expect(mdHtml).toContain('<td style="text-align:right" class="num">0.420</td>')
    expect(mdHtml).toContain("x = 1\ny = 2")

    // StepGroup 与 parseKsProgress 兼容孤立 \r 进度行
    const loneCrProg = 'KS_PROGRESS {"stage":"mc","label":"蒙特卡洛","current":10,"total":50}\rKS_PROGRESS {"stage":"mc","label":"蒙特卡洛","current":25,"total":50,"eta_s":6}'
    expect(parseKsProgress(loneCrProg)).toEqual({ stage: "mc", label: "蒙特卡洛", current: 25, total: 50, etaSeconds: 6 })
    const stepHtml = renderToStaticMarkup(
      createElement(StepGroup, {
        live: true,
        items: [{ id: "cmd-1", type: "commandExecution", status: "inProgress", command: "python sim.py", aggregatedOutput: loneCrProg }],
      }),
    )
    expect(stepHtml).toContain("蒙特卡洛 · 25 / 50（约 6 秒）")

    // Step agentMessage 含孤立 \r 时拆取首行并允许展开（不粘成单行）
    setPrefs({ steps: "detailed" })
    const crAgentHtml = renderToStaticMarkup(
      createElement(StepGroup, {
        live: false,
        items: [
          { id: "m-cr", type: "agentMessage", text: "第一阶段\r第二阶段" },
          { id: "c-cr", type: "commandExecution", status: "completed", exitCode: 0, command: "python a.py", aggregatedOutput: "ok\r\ndone" },
        ],
      }),
    )
    expect(crAgentHtml).toContain("第一阶段")
    expect(crAgentHtml).toContain('aria-expanded="false"')
    expect(crAgentHtml).not.toContain("\r")
    setPrefs({ steps: "standard" })
  })
})

describe("#72241 配额错误（429 / 402）保真前端已采集用量窗口与单轮遥测", () => {
  test("已采集 codexContext、历史 turns 与 turnTelemetry 在 429/402 错误、partial 快照与静默重读后全部保真", async () => {
    let onEvent!: (e: GatewayEvent) => void
    const turn1Tel: TurnTelemetry = {
      turnId: "turn-1",
      phase: "ended",
      elapsedMs: 2400,
      activeMs: 2300,
      waitingMs: 100,
      inputTokens: 1000,
      outputTokens: 200,
      totalTokens: 1200,
      cachedInputTokens: 400,
      source: "provider_reported",
    }
    const turn2Partial: TurnTelemetry = {
      turnId: "turn-2",
      phase: "ended",
      elapsedMs: 1500,
      activeMs: 1500,
      waitingMs: 0,
      inputTokens: 600,
      outputTokens: 100,
      totalTokens: 700,
      cachedInputTokens: 0,
      partial: true,
      source: "provider_reported",
    }
    const snap1: ThreadUsageSnapshot = {
      schema: "killstata_usage_snapshot",
      version: 1,
      threadId: THREAD_A,
      revision: 1,
      updatedAt: 2000,
      availability: "available",
      codexContext: {
        turnId: "turn-1",
        total: { input: 1000, output: 200, total: 1200, cachedInput: 400 },
        last: { input: 1000, output: 200, total: 1200, cachedInput: 400 },
        modelContextWindow: 128_000,
      },
      consumption: {
        source: "provider_reported",
        turnId: "turn-1",
        turn: { input: 1000, output: 200, total: 1200, cachedInput: 400 },
        cumulative: { input: 1000, output: 200, total: 1200, cachedInput: 400 },
        complete: true,
      },
      timing: { turnId: "turn-1", phase: "ended", startedAt: 1000, phaseSince: 2000, activeMs: 2300, waitingMs: 100, observedAt: 2000 },
      turns: [turn1Tel],
    }
    const snapAfter429: ThreadUsageSnapshot = {
      ...snap1,
      revision: 2,
      updatedAt: 3500,
      consumption: {
        source: "unknown",
        turnId: "turn-2",
        turn: { input: null, output: null, total: null, cachedInput: null },
        cumulative: { input: null, output: null, total: null, cachedInput: null },
        complete: false,
      },
      timing: { turnId: "turn-2", phase: "ended", startedAt: 2500, phaseSince: 3500, activeMs: 1500, waitingMs: 0, observedAt: 3500 },
      turns: [turn1Tel, turn2Partial],
    }

    let currentSnap: ThreadUsageSnapshot = snap1
    let omitTurnTelemetryOnRead = false
    api.events = (_ws, on) => { onEvent = on; return () => {} }
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: THREAD_A, title: "用量测试", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [currentSnap] })
    api.readThread = async () => ({
      turns: [
        {
          id: "turn-1",
          status: "completed",
          items: [{ id: "u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }],
          ...(omitTurnTelemetryOnRead ? {} : { telemetry: turn1Tel }),
        },
      ],
    })

    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    expect(snapshot().usage.byThread[THREAD_A]?.codexContext?.modelContextWindow).toBe(128_000)
    expect(snapshot().usage.byThread[THREAD_A]?.consumption.cumulative.total).toBe(1200)
    expect(snapshot().turnTelemetry["turn-1"]?.totalTokens).toBe(1200)

    // 1. 429 限流 notice（重试中与终态）不得清空已采集用量窗口与单轮遥测
    onEvent({
      seq: 1,
      type: "notice",
      threadId: THREAD_A,
      level: "warning",
      message: "请求过于频繁（429），正在自动重试",
      willRetry: true,
      meta: { category: "rate_limited", title: "触发模型限流", detail: "稍后自动重试", retryable: true },
    })
    expect(snapshot().usage.byThread[THREAD_A]?.codexContext?.total.total).toBe(1200)
    expect(snapshot().usage.byThread[THREAD_A]?.turns).toEqual([turn1Tel])
    expect(snapshot().turnTelemetry["turn-1"]?.totalTokens).toBe(1200)

    // 2. 402 余额不足 turn.completed 失败 + 后端推送带 partial 下界的快照：保留上下文窗口、历史轮与本轮已确认下界
    currentSnap = snapAfter429
    onEvent({ seq: 2, type: "thread.usage.snapshot", snapshot: snapAfter429 })
    onEvent({
      seq: 3,
      type: "turn.completed",
      threadId: THREAD_A,
      turnId: "turn-2",
      status: "failed",
      error: "模型账户余额不足（402）",
      errorMeta: { category: "insufficient_balance", title: "账户余额不足", detail: "请充值或切换模型", retryable: false },
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(snapshot().notice?.meta?.category).toBe("insufficient_balance")
    expect(snapshot().usage.byThread[THREAD_A]?.codexContext?.modelContextWindow).toBe(128_000)
    expect(snapshot().usage.byThread[THREAD_A]?.codexContext?.last.total).toBe(1200)
    expect(snapshot().usage.byThread[THREAD_A]?.turns).toEqual([turn1Tel, turn2Partial])
    expect(snapshot().turnTelemetry["turn-1"]?.totalTokens).toBe(1200)

    // 3. send() 请求阶段返回 429/402 也不得清空已采集用量窗口
    api.startTurn = async () => { throw Object.assign(new Error("模型服务返回 402"), { status: 402 }) }
    await expect(storeMod.send("再试一次")).rejects.toThrow("402")
    expect(snapshot().usage.byThread[THREAD_A]?.codexContext?.modelContextWindow).toBe(128_000)
    expect(snapshot().usage.byThread[THREAD_A]?.turns).toEqual([turn1Tel, turn2Partial])
    expect(snapshot().turnTelemetry["turn-1"]?.totalTokens).toBe(1200)

    // 4. 静默对账 openThread(quiet) 时若单轮响应缺 telemetry 字段，保留本地已采集的 turnTelemetry
    omitTurnTelemetryOnRead = true
    await storeMod.openThread(THREAD_A, { quiet: true })
    expect(snapshot().turnTelemetry["turn-1"]?.totalTokens).toBe(1200)
  })
})

describe("#72755 切换工作区/线程前彻底退订旧 SSE / 监听与并发世代守卫防串台", () => {
  test("切换工作区前严格先退订旧 SSE，清零 archived/reconcile/标题，且延迟旧 SSE 回调与 ABA 切回均零串台", async () => {
    const lifecycle: string[] = []
    const handlers = new Map<string, { on: (e: GatewayEvent) => void; onState: (ok: boolean) => void; onResume?: () => void }>()
    let subSeq = 0

    api.events = (ws, on, onState, onResume) => {
      const tag = `${ws}#${++subSeq}`
      lifecycle.push(`sub:${tag}`)
      handlers.set(tag, { on, onState, onResume })
      return () => { lifecycle.push(`unsub:${tag}`) }
    }
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async (ws) => [{ id: ws === WS_A ? THREAD_A : THREAD_B, title: ws === WS_A ? "研究A" : "研究B", updatedAt: 1 }]
    api.archivedThreads = async (ws) => (ws === WS_A ? [{ id: THREAD_ARCHIVED, title: "A的归档", updatedAt: 1 }] : [])
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({ turns: [] })

    // 1. 进入 WS_A，制造 [待确认] 标题、已归档列表与断线重连 reconcile 状态
    let readThreadCallsB = 0
    api.readThread = async (ws) => { if (ws === WS_B) readThreadCallsB++; return { turns: [] } }
    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    await new Promise((r) => setTimeout(r, 10))
    const subA1 = handlers.get(`${WS_A}#1`)!
    subA1.on({ seq: 1, type: "interaction.requested", interaction: makeInteraction("i-a", THREAD_A) })
    // 触发 WS_A 断线后重连，置 reconcile = true
    subA1.onState(true)
    subA1.onState(false)
    subA1.onState(true)
    expect(snapshot().archived.map((t) => t.id)).toEqual([THREAD_ARCHIVED])
    expect(fakeDoc.title).toBe("[待确认] Kausal")

    // 2. 切到 WS_B：验证严格先 unsub:WS_A#1 再 sub:WS_B#2，且 archived 与标题瞬间清零
    const archivedB = deferred<{ id: string; title: string; updatedAt: number }[]>()
    api.archivedThreads = async () => archivedB.promise
    const openB = storeMod.openWorkspace(WS_B, { threadId: THREAD_B })
    expect(lifecycle).toEqual([`sub:${WS_A}#1`, `unsub:${WS_A}#1`, `sub:${WS_B}#2`])
    expect(snapshot().archived).toEqual([])
    expect(fakeDoc.title).toBe("Kausal")
    archivedB.resolve([])
    await openB
    // WS_B 收到 turn.completed 时不得因 WS_A 残留的 reconcile=true 触发额外 readThread
    const readsBAfterOpen = readThreadCallsB
    handlers.get(`${WS_B}#2`)!.on({ seq: 1, type: "turn.completed", threadId: THREAD_B, turnId: "tb-1", status: "completed" })
    await new Promise((r) => setTimeout(r, 10))
    expect(readThreadCallsB).toBe(readsBAfterOpen)
    expect(fakeDoc.title).toBe("[已完成] Kausal")
    // 回到前台复位标题后再验证旧工作区 SSE 零篡改
    fakeDoc.title = "Kausal"

    // 3. 人为触发旧订阅 WS_A#1 的迟到 SSE 回调（onEvent / onState / onResume）：必须全部丢弃，零污染 WS_B
    const noticesBefore = desktopNotices.length
    subA1.on({ seq: 2, type: "interaction.requested", interaction: makeInteraction("i-stale", THREAD_A) })
    subA1.on({ seq: 3, type: "notice", level: "error", message: "来自旧工作区 A 的报错" })
    subA1.onState(false)
    subA1.onResume?.()
    expect(snapshot().workspaceId).toBe(WS_B)
    expect(snapshot().connected).toBe(true)
    expect(snapshot().pending).toEqual([])
    expect(snapshot().notice).toBeUndefined()
    expect(fakeDoc.title).toBe("Kausal")
    expect(desktopNotices.length).toBe(noticesBefore)

    // 4. ABA 切回 WS_A：生成新世代 WS_A#3，最老的 WS_A#1 回调依然不得写入新 WS_A
    api.archivedThreads = async () => []
    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    expect(lifecycle).toEqual([`sub:${WS_A}#1`, `unsub:${WS_A}#1`, `sub:${WS_B}#2`, `unsub:${WS_B}#2`, `sub:${WS_A}#3`])
    subA1.on({ seq: 4, type: "notice", level: "error", message: "ABA 过期事件" })
    expect(snapshot().notice).toBeUndefined()
  })

  test("旧工作区挂起的 archive/unarchive/answer/cancelInteraction/stop/stageSourceFile/compact 切走后不得污染新工作区", async () => {
    const archiveDef = deferred<unknown>()
    const unarchiveDef = deferred<unknown>()
    const replyDef = deferred<unknown>()
    const interruptDef = deferred<unknown>()
    const stageDef = deferred<{ path: string; size: number }>()
    const compactDef = deferred<any>()

    let filesCallsB = 0
    let threadsCallsB = 0
    api.events = () => () => {}
    api.files = async (ws) => { if (ws === WS_B) filesCallsB++; return { inputs: [], outputs: [] } }
    api.threads = async (ws) => { if (ws === WS_B) threadsCallsB++; return [{ id: ws === WS_A ? THREAD_A : THREAD_B, title: "t", updatedAt: 1 }] }
    api.archivedThreads = async () => []
    api.state = async (ws) => ({
      pending: ws === WS_A ? [makeInteraction("i-old", THREAD_A, "turn-old")] : [],
      deliveries: [],
      active: ws === WS_A ? [{ threadId: THREAD_A, turnId: "turn-old" }] : [],
      usage: [],
    })
    api.readThread = async () => ({ turns: [] })
    api.archiveThread = async () => archiveDef.promise
    api.unarchiveThread = async () => unarchiveDef.promise
    api.reply = async () => replyDef.promise
    api.interrupt = async () => interruptDef.promise
    api.stageSourceFile = async () => stageDef.promise
    api.compactThread = async () => compactDef.promise

    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    const pArchive = storeMod.archiveThread(THREAD_A)
    const pUnarchive = storeMod.unarchiveThread(THREAD_ARCHIVED)
    const pAnswer = storeMod.answer("i-old", { kind: "decision", decision: "accept" })
    const pCancel = storeMod.cancelInteraction({ id: "i-old", threadId: THREAD_A, turnId: "turn-old" })
    const pStop = storeMod.stop()
    const pStage = storeMod.stageSourceFile("raw.csv")
    // 发起 compact 前先清空 turnId 让其进入 API 挂起
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    await storeMod.openThread(THREAD_A, { quiet: true })
    const pCompact = storeMod.compactCurrentThread()

    // 切到 WS_B
    await storeMod.openWorkspace(WS_B, { threadId: THREAD_B })
    const filesBefore = filesCallsB
    const threadsBefore = threadsCallsB

    // 旧工作区挂起操作全部以错误或成功收尾
    archiveDef.reject(new Error("WS_A 归档失败"))
    unarchiveDef.reject(new Error("WS_A 恢复失败"))
    replyDef.reject(Object.assign(new Error("WS_A 404"), { status: 404 }))
    interruptDef.reject(new Error("WS_A 中断失败"))
    stageDef.resolve({ path: "raw.csv", size: 10 })
    compactDef.reject(new Error("WS_A 压缩失败"))

    await Promise.allSettled([pArchive, pUnarchive, pAnswer, pCancel, pStop, pStage, pCompact])
    await new Promise((r) => setTimeout(r, 15))

    expect(snapshot().workspaceId).toBe(WS_B)
    expect(snapshot().threadId).toBe(THREAD_B)
    expect(snapshot().notice).toBeUndefined()
    expect(snapshot().compactingThreadId).toBeUndefined()
    expect(filesCallsB).toBe(filesBefore)
    expect(threadsCallsB).toBe(threadsBefore)
  })

  test("readState 首页请求挂起期间 send() 创建新线程：迟到首页 state 不得覆盖新线程工作流健康态", async () => {
    const staleHomeState = deferred<Awaited<ReturnType<typeof api.state>>>()
    let stateCalls = 0

    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => []
    api.archivedThreads = async () => []
    api.state = async (_ws, tid) => {
      stateCalls++
      if (stateCalls === 1 && tid === undefined) return staleHomeState.promise
      return { pending: [], deliveries: [], active: [], usage: [] }
    }
    api.createThread = async () => ({ id: THREAD_NEW, profile: "free" })
    api.startTurn = async () => ({ turnId: "turn-new" })

    const opening = storeMod.openWorkspace(WS_A, { freshThread: true })
    await new Promise((r) => setTimeout(r, 10))
    // 首页 api.state 尚未返回时，用户直接发送消息创建新线程
    await storeMod.send("开始分析")
    expect(snapshot().threadId).toBe(THREAD_NEW)

    // 迟到的首页 api.state 返回过期 workflowStage，必须被 state.threadId !== threadId 丢弃
    staleHomeState.resolve({
      pending: [],
      deliveries: [],
      active: [],
      usage: [],
      workflowStage: "intake",
    })
    await opening
    expect(snapshot().threadId).toBe(THREAD_NEW)
    expect(snapshot().workflowStage).toBeUndefined()
  })
})
