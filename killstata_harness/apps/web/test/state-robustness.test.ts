import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { GatewayEvent, Interaction } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"
import { App } from "../src/App"
import { Composer } from "../src/components/Composer"
import { InteractionCard, isEditableKeyboardTarget } from "../src/components/Interaction"
import { isNumericCell, Md } from "../src/components/Items"
import { Notice } from "../src/components/Thread"
import * as storeMod from "../src/store"

const WS_A = "11111111-1111-4111-8111-111111111111"
const WS_B = "22222222-2222-4222-8222-222222222222"
const THREAD_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const THREAD_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const THREAD_NEW = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"

const savedAPI = { ...api }
const savedWindow = (globalThis as any).window
const savedLocalStorage = (globalThis as any).localStorage
const savedRAF = globalThis.requestAnimationFrame
const savedCancel = globalThis.cancelAnimationFrame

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

beforeEach(() => {
  ;(globalThis as any).window = {
    innerWidth: 1360,
    location: { search: "" },
    matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0) as unknown as number
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
  setDemoReadOnly(false)
  storeMod.clearReadConfirmPrompted()
  storeMod.clearAllComposerDrafts()
})

afterEach(async () => {
  storeMod.resetDemo()
  setDemoReadOnly(false)
  storeMod.clearReadConfirmPrompted()
  storeMod.clearAllComposerDrafts()
  await new Promise((r) => setTimeout(r, 0))
  Object.assign(api, savedAPI)
  if (savedWindow === undefined) delete (globalThis as any).window
  else (globalThis as any).window = savedWindow
  if (savedLocalStorage === undefined) delete (globalThis as any).localStorage
  else (globalThis as any).localStorage = savedLocalStorage
  globalThis.requestAnimationFrame = savedRAF
  globalThis.cancelAnimationFrame = savedCancel
})

describe("1. SSE 重连和解 + refreshState 同步活跃回合", () => {
  test("断线期间回合已结束：重连后立即清掉卡住的 turnId 并重读线程内容，清掉过期 retrying 提示", async () => {
    let onEvent!: (e: GatewayEvent) => void
    let onConn!: (ok: boolean) => void
    let activeList: { threadId: string; turnId: string }[] = [{ threadId: THREAD_A, turnId: "turn-1" }]
    let readThreadCalls = 0
    let turnsData: { id: string; status: string; items: any[] }[] = [
      { id: "turn-1", status: "inProgress", items: [{ id: "u1", type: "userMessage", content: [{ type: "text", text: "跑回归" }] }] },
    ]

    api.events = (_ws, on, conn) => { onEvent = on; onConn = conn; return () => {} }
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: THREAD_A, title: "研究 A", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: activeList, usage: [] })
    api.readThread = async () => { readThreadCalls++; return { turns: turnsData } }

    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    onConn(true)
    expect(snapshot().turnId).toBe("turn-1")
    expect(snapshot().runningIds).toEqual([THREAD_A])

    // 模拟限流重试提示随后断线
    onEvent({ seq: 1, type: "notice", threadId: THREAD_A, level: "warning", message: "正在自动重试", willRetry: true })
    expect(snapshot().notice?.retrying).toBe(true)
    onConn(false)
    expect(snapshot().connected).toBe(false)

    // 断线期间后端回合完成，不再处于 active
    activeList = []
    turnsData = [
      {
        id: "turn-1",
        status: "completed",
        items: [
          { id: "u1", type: "userMessage", content: [{ type: "text", text: "跑回归" }] },
          { id: "a1", type: "agentMessage", text: "断线期间完成的最终回答" },
        ],
      },
    ]
    const readsBefore = readThreadCalls
    onConn(true)
    await new Promise((r) => setTimeout(r, 20))

    expect(snapshot().connected).toBe(true)
    expect(snapshot().turnId).toBeUndefined()
    expect(snapshot().runningIds).toEqual([])
    expect(snapshot().notice).toBeUndefined()
    expect(readThreadCalls).toBeGreaterThan(readsBefore)
    expect(snapshot().items.some((i) => i.id === "a1" && i.text === "断线期间完成的最终回答")).toBe(true)
  })

  test("反例：旧 refreshState 在新 turn.started 之后迟到返回 active=[]，不得把新 turnId 清掉", async () => {
    let onEvent!: (e: GatewayEvent) => void
    let onConn!: (ok: boolean) => void
    const staleState = deferred<Awaited<ReturnType<typeof api.state>>>()
    let interceptState = false

    api.events = (_ws, on, conn) => { onEvent = on; onConn = conn; return () => {} }
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: THREAD_A, title: "研究 A", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.readThread = async () => ({ turns: [] })
    api.state = async () => interceptState ? staleState.promise : { pending: [], deliveries: [], active: [], usage: [] }

    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    onConn(true)
    onConn(false)

    // 重连发出 refreshState（挂起），期间收到新回合 turn.started
    interceptState = true
    onConn(true)
    onEvent({ seq: 2, type: "turn.started", threadId: THREAD_A, turnId: "turn-fresh" })
    expect(snapshot().turnId).toBe("turn-fresh")

    staleState.resolve({ pending: [], deliveries: [], active: [], usage: [] })
    await new Promise((r) => setTimeout(r, 15))
    expect(snapshot().turnId).toBe("turn-fresh")
  })
})

describe("2. send() 竞态防护", () => {
  test("createThread 进行中切换到其他研究：不覆盖新研究 threadId，不发起旧研究 startTurn，并清理空线程", async () => {
    const creating = deferred<{ id: string }>()
    const started: string[] = []
    const archived: string[] = []

    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: THREAD_B, title: "研究 B", updatedAt: 2 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({ turns: [{ id: "tb-1", status: "completed", items: [{ id: "ub1", type: "userMessage", content: [{ type: "text", text: "B 的问题" }] }] }] })
    api.createThread = async () => creating.promise
    api.startTurn = async (_ws, tid) => { started.push(tid); return { turnId: "turn-should-not-start" } }
    api.archiveThread = async (_ws, tid) => { archived.push(tid); return {} }

    await storeMod.openWorkspace(WS_A, { freshThread: true })
    const sending = storeMod.send("旧研究新问题")
    await storeMod.openThread(THREAD_B)
    expect(snapshot().threadId).toBe(THREAD_B)

    creating.resolve({ id: THREAD_NEW })
    await sending

    expect(snapshot().threadId).toBe(THREAD_B)
    expect(snapshot().turnId).toBeUndefined()
    expect(started).toEqual([])
    expect(archived).toEqual([THREAD_NEW])
  })

  test("startTurn 进行中切换到研究 B：成功不污染 B 的 turnId；失败不误删 B 的本地消息也不在 B 上弹错误", async () => {
    const startA = deferred<{ turnId: string }>()
    const startB = deferred<{ turnId: string }>()

    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [
      { id: THREAD_A, title: "研究 A", updatedAt: 2 },
      { id: THREAD_B, title: "研究 B", updatedAt: 1 },
    ]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({ turns: [] })
    api.startTurn = async (_ws, tid) => (tid === THREAD_A ? startA.promise : startB.promise)

    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    const sendA = storeMod.send("发给 A 的消息").catch(() => "failed-A")

    // 切到 B 并在 B 里发送消息
    await storeMod.openThread(THREAD_B)
    const sendB = storeMod.send("发给 B 的消息")
    const bLocalItems = snapshot().items
    expect(bLocalItems).toHaveLength(1)
    expect(bLocalItems[0]!.content[0].text).toBe("发给 B 的消息")

    // A 的 startTurn 失败：不得误删 B 的乐观消息，不得在 B 弹出错误提示
    startA.reject(new Error("A 失败"))
    expect(await sendA).toBe("failed-A")
    expect(snapshot().threadId).toBe(THREAD_B)
    expect(snapshot().items).toHaveLength(1)
    expect(snapshot().items[0]!.content[0].text).toBe("发给 B 的消息")
    expect(snapshot().notice).toBeUndefined()

    // B 正常完成
    startB.resolve({ turnId: "turn-B" })
    await sendB
    expect(snapshot().turnId).toBe("turn-B")
  })

  test("startTurn 成功但已切到研究 B：不把 A 的 turnId 写进 B，仅把 A 标为后台运行", async () => {
    const startA = deferred<{ turnId: string }>()
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [
      { id: THREAD_A, title: "研究 A", updatedAt: 2 },
      { id: THREAD_B, title: "研究 B", updatedAt: 1 },
    ]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({ turns: [] })
    api.startTurn = async () => startA.promise

    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    const sendA = storeMod.send("发给 A")
    await storeMod.openThread(THREAD_B)
    startA.resolve({ turnId: "turn-A" })
    await sendA

    expect(snapshot().threadId).toBe(THREAD_B)
    expect(snapshot().turnId).toBeUndefined()
    expect(snapshot().runningIds).toContain(THREAD_A)
  })

  test("双向竞态方向 A：openThread(quiet) 挂起期间发起新 send()/steer()，静默重读迟到不得抹掉新回合与乐观消息", async () => {
    const staleRead = deferred<{ turns: any[] }>()
    let interceptRead = false
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: THREAD_A, title: "研究 A", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => interceptRead
      ? staleRead.promise
      : { turns: [{ id: "t0", status: "completed", items: [{ id: "u0", type: "userMessage", content: [{ type: "text", text: "旧问题" }] }] }] }
    api.startTurn = async () => ({ turnId: "turn-new" })

    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    expect(snapshot().items).toHaveLength(1)

    // 启动静默重读并挂起
    interceptRead = true
    const quietOpen = storeMod.openThread(THREAD_A, { quiet: true })

    // 期间发起新回合 send()
    await storeMod.send("刚发起的新问题")
    expect(snapshot().turnId).toBe("turn-new")
    expect(snapshot().items.some((i) => i.optimistic && i.content?.[0]?.text === "刚发起的新问题")).toBe(true)

    // 静默重读迟到返回旧历史（不含新问题且 active=[]）
    staleRead.resolve({ turns: [{ id: "t0", status: "completed", items: [{ id: "u0", type: "userMessage", content: [{ type: "text", text: "旧问题" }] }] }] })
    await quietOpen

    // 新回合与乐观消息均必须保留
    expect(snapshot().turnId).toBe("turn-new")
    expect(snapshot().items.some((i) => i.optimistic && i.content?.[0]?.text === "刚发起的新问题")).toBe(true)
  })

  test("双向竞态方向 B：send()/steer() 在途期间触发 openThread(quiet)，不打断在途发送/补充及其错误处理与降级", async () => {
    const startPending = deferred<{ turnId: string }>()
    const steerPending = deferred<unknown>()
    const fallbackStart = deferred<{ turnId: string }>()
    const startedTexts: string[] = []

    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: THREAD_A, title: "研究 A", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({
      turns: [{ id: "t0", status: "completed", items: [{ id: "u0", type: "userMessage", content: [{ type: "text", text: "M1" }] }] }],
    })
    api.startTurn = async (_ws, _tid, text) => {
      startedTexts.push(text)
      return text === "M2" ? startPending.promise : fallbackStart.promise
    }
    api.steer = async () => steerPending.promise

    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })

    // 1. send("M2") 在途期间触发静默重读并先返回：既不抹掉乐观消息，也不误判为切走研究
    const sendM2 = storeMod.send("M2")
    await storeMod.openThread(THREAD_A, { quiet: true })
    expect(snapshot().items.some((i) => i.optimistic && i.content?.[0]?.text === "M2")).toBe(true)

    startPending.resolve({ turnId: "turn-M2" })
    await sendM2
    expect(snapshot().turnId).toBe("turn-M2")

    // 2. steer("补充") 在途期间触发静默重读，随后 steer 返回 no_active_turn 仍能正常移除乐观补充并降级为 send()
    const steerOp = storeMod.steer("补充意见")
    await storeMod.openThread(THREAD_A, { quiet: true })
    expect(snapshot().items.some((i) => i.optimistic && i.steer && i.content?.[0]?.text === "补充意见")).toBe(true)

    const err = Object.assign(new Error("回合已结束"), { code: "no_active_turn" })
    steerPending.reject(err)
    fallbackStart.resolve({ turnId: "turn-fallback" })
    await steerOp
    expect(startedTexts).toEqual(["M2", "补充意见"])
    expect(snapshot().turnId).toBe("turn-fallback")
  })
})

describe("3. Notice.retryable 范围与 newThread 传参修复", () => {
  test("仅真实回合/发送失败带 retryable=true；普通操作失败（上传/删除/归档）为 false 且不渲染重试按钮", async () => {
    let onEvent!: (e: GatewayEvent) => void
    api.events = (_ws, on) => { onEvent = on; return () => {} }
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: THREAD_A, title: "研究 A", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({
      turns: [{ id: "t0", status: "completed", items: [{ id: "u0", type: "userMessage", content: [{ type: "text", text: "已有提问" }] }] }],
    })
    api.upload = async () => { throw new Error("上传失败") }
    api.startTurn = async () => { throw new Error("发送失败") }

    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })

    // 1. 上传失败 -> retryable 为 false，Notice 不显示“重试”按钮
    await storeMod.upload([new File(["a"], "bad.xlsx")])
    expect(snapshot().notice?.level).toBe("error")
    expect(snapshot().notice?.retryable).toBe(false)
    const uploadNoticeHtml = renderToStaticMarkup(createElement(Notice))
    expect(uploadNoticeHtml).toContain("上传失败")
    expect(uploadNoticeHtml).not.toContain(">重试<")

    // 2. 已有已完成轮 M1 时，M2 的 send() 请求阶段失败 -> 原文恢复回输入框、乐观消息已移除，retryable 必须为 false（绝不提供重发 M1 的重试）
    await expect(storeMod.send("再次发送 M2")).rejects.toThrow("发送失败")
    expect(snapshot().notice?.level).toBe("error")
    expect(snapshot().notice?.retryable).toBe(false)
    const sendNoticeHtml = renderToStaticMarkup(createElement(Notice))
    expect(sendNoticeHtml).toContain("发送失败")
    expect(sendNoticeHtml).not.toContain(">重试<")

    // 2b. 运行中 steer() 请求阶段失败 -> 同样不设 retryable=true
    api.steer = async () => { throw new Error("补充失败") }
    onEvent({ seq: 0, type: "turn.started", threadId: THREAD_A, turnId: "t-steer" })
    await expect(storeMod.steer("运行中补充")).rejects.toThrow("补充失败")
    expect(snapshot().notice?.level).toBe("error")
    expect(snapshot().notice?.retryable).toBe(false)
    onEvent({ seq: 0, type: "turn.completed", threadId: THREAD_A, turnId: "t-steer", status: "completed" })

    // 3. 活跃线程 turn.completed 带错 -> retryable 为 true
    onEvent({ seq: 1, type: "turn.completed", threadId: THREAD_A, turnId: "t1", status: "failed", error: "模型超时" })
    expect(snapshot().notice?.retryable).toBe(true)
    expect(renderToStaticMarkup(createElement(Notice))).toContain(">重试<")

    // 4. Gateway error notice (非自动重试) -> retryable 为 true；warning 或 willRetry -> false
    onEvent({ seq: 2, type: "notice", threadId: THREAD_A, level: "error", message: "服务端报错" })
    expect(snapshot().notice?.retryable).toBe(true)
    onEvent({ seq: 3, type: "notice", threadId: THREAD_A, level: "warning", message: "只是提醒" })
    expect(snapshot().notice?.retryable).toBe(false)
    expect(renderToStaticMarkup(createElement(Notice))).not.toContain(">重试<")
    onEvent({ seq: 4, type: "notice", threadId: THREAD_A, level: "error", message: "正在自动重试", willRetry: true })
    expect(snapshot().notice?.retryable).toBe(false)

    // 5. “请新建研究” 提示按钮回调不把事件对象误传为 profile
    onEvent({ seq: 5, type: "notice", threadId: THREAD_A, level: "warning", message: "上下文异常，请新建研究" })
    const tree = withStoreHooks(() => Notice())
    expect(tree).not.toBeNull()
    const action = (tree as any).props.action
    expect(action.label).toBe("新建研究")
    // 模拟 React onClick 传入 SyntheticEvent 对象
    action.run({ type: "click", preventDefault: () => {} })
    expect(snapshot().threadId).toBeUndefined()
    expect(snapshot().pendingThreadProfile).toBe("free")
  })
})

describe("4 & 10. Composer 阻塞 3 态、失败文件按钮脱敏与 ks-composer-input", () => {
  test("profiling / failed / needs_confirmation 独立占位提示，failed 为按钮且脱敏，textarea 带 ks-composer-input", async () => {
    api.events = () => () => {}
    api.threads = async () => []
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })

    // profiling 状态
    api.files = async () => ({ inputs: [{ path: "raw.xlsx", size: 100, modifiedAt: 10, read: { status: "profiling" } }], outputs: [] })
    await storeMod.openWorkspace(WS_A, { freshThread: true })
    const htmlProfiling = renderToStaticMarkup(createElement(Composer))
    expect(htmlProfiling).toContain("ks-composer-input")
    expect(htmlProfiling).toContain("正在解析数据…")

    // failed 状态：可点击按钮 + tidyPaths 脱敏
    api.files = async () => ({
      inputs: [{
        path: "broken.xlsx",
        size: 100,
        modifiedAt: 20,
        read: { status: "failed", error: `Cannot open /tmp/workspaces/${WS_A}/inputs/broken.xlsx` },
      }],
      outputs: [],
    })
    await storeMod.refreshFiles()
    const htmlFailed = renderToStaticMarkup(createElement(Composer))
    expect(htmlFailed).toContain("数据解析失败，点击上方标红文件查看原因或移除")
    expect(htmlFailed).toContain("<button")
    expect(htmlFailed).toContain("无法读取")
    expect(htmlFailed).toContain("输入目录/broken.xlsx")
    expect(htmlFailed).not.toContain(WS_A)

    // needs_confirmation 状态
    api.files = async () => ({ inputs: [{ path: "csmar.xlsx", size: 100, modifiedAt: 30, read: { status: "needs_confirmation" } }], outputs: [] })
    await storeMod.refreshFiles()
    const htmlConfirm = renderToStaticMarkup(createElement(Composer))
    expect(htmlConfirm).toContain("先确认数据读取方式")
  })
})

describe("5. ReadConfirm 按 workspaceId:path:modifiedAt 去重与重传复弹", () => {
  test("同工作区同文件同修改时间去重；删后重传（modifiedAt 变化）或跨工作区重新弹出", () => {
    expect(storeMod.readConfirmKey(WS_A, "did.xlsx", 1000)).toBe(`${WS_A}:did.xlsx:1000`)
    expect(storeMod.hasPromptedReadConfirm(WS_A, "did.xlsx", 1000)).toBe(false)

    storeMod.markReadConfirmPrompted(WS_A, "did.xlsx", 1000)
    expect(storeMod.hasPromptedReadConfirm(WS_A, "did.xlsx", 1000)).toBe(true)

    // 跨工作区同名文件不互相阻塞
    expect(storeMod.hasPromptedReadConfirm(WS_B, "did.xlsx", 1000)).toBe(false)
    // 同工作区重传同名文件（modifiedAt 变化）再次允许自动弹出
    expect(storeMod.hasPromptedReadConfirm(WS_A, "did.xlsx", 2000)).toBe(false)

    storeMod.clearReadConfirmPrompted()
    expect(storeMod.hasPromptedReadConfirm(WS_A, "did.xlsx", 1000)).toBe(false)
  })
})

describe("6. 按研究隔离的内存草稿（不写 localStorage）", () => {
  test("切换研究 A -> B -> A 草稿互不串味，新研究按 __new__:workspaceId 隔离，且零写入 localStorage", async () => {
    let storageWrites = 0
    ;(globalThis as any).localStorage = {
      getItem: () => null,
      setItem: () => { storageWrites++ },
      removeItem: () => { storageWrites++ },
    }

    const keyNewA = storeMod.composerDraftKey(WS_A, undefined)
    const keyNewB = storeMod.composerDraftKey(WS_B, undefined)
    const keyThreadA = storeMod.composerDraftKey(WS_A, THREAD_A)
    const keyThreadB = storeMod.composerDraftKey(WS_A, THREAD_B)

    expect(keyNewA).toBe(`__new__:${WS_A}`)
    expect(keyNewB).toBe(`__new__:${WS_B}`)
    expect(keyThreadA).toBe(THREAD_A)

    storeMod.saveComposerDraft(keyThreadA, "研究 A 的草稿")
    storeMod.saveComposerDraft(keyThreadB, "研究 B 的草稿")
    storeMod.saveComposerDraft(keyNewA, "项目 A 新研究草稿")

    expect(storeMod.getComposerDraft(keyThreadA)).toBe("研究 A 的草稿")
    expect(storeMod.getComposerDraft(keyThreadB)).toBe("研究 B 的草稿")
    expect(storeMod.getComposerDraft(keyNewA)).toBe("项目 A 新研究草稿")
    expect(storeMod.getComposerDraft(keyNewB)).toBe("")

    storeMod.clearComposerDraft(keyThreadA)
    expect(storeMod.getComposerDraft(keyThreadA)).toBe("")
    expect(storeMod.getComposerDraft(keyThreadB)).toBe("研究 B 的草稿")
    expect(storageWrites).toBe(0)

    // 归档线程顺带清理草稿
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: THREAD_B, title: "B", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.archiveThread = async () => ({})
    await storeMod.openWorkspace(WS_A, { freshThread: true })
    await storeMod.archiveThread(THREAD_B)
    expect(storeMod.getComposerDraft(keyThreadB)).toBe("")

    // 删除工作区顺带清理该工作区的新研究草稿、子线程草稿与 readConfirmPrompted，且不波及其他工作区
    storeMod.saveComposerDraft(keyNewA, "待删项目新草稿")
    storeMod.saveComposerDraft(keyThreadA, "待删项目线程 A 草稿")
    storeMod.saveComposerDraft(keyThreadB, "待删项目线程 B 草稿")
    storeMod.saveComposerDraft(keyNewB, "保留项目 B 草稿")
    storeMod.saveComposerDraft(THREAD_NEW, "保留项目 B 线程草稿")
    storeMod.markReadConfirmPrompted(WS_A, "a.xlsx", 100)
    storeMod.markReadConfirmPrompted(WS_A, "b.xlsx", 200)
    storeMod.markReadConfirmPrompted(WS_B, "keep.xlsx", 300)

    api.threads = async () => [{ id: THREAD_A, title: "A", updatedAt: 2 }, { id: THREAD_B, title: "B", updatedAt: 1 }]
    api.workspaces = async () => [{ id: WS_A, name: "A", createdAt: 1 }, { id: WS_B, name: "B", createdAt: 2 }]
    api.deleteWorkspace = async () => ({ ok: true })
    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    await storeMod.deleteWorkspace(WS_A)

    expect(storeMod.getComposerDraft(keyNewA)).toBe("")
    expect(storeMod.getComposerDraft(keyThreadA)).toBe("")
    expect(storeMod.getComposerDraft(keyThreadB)).toBe("")
    expect(storeMod.hasPromptedReadConfirm(WS_A, "a.xlsx", 100)).toBe(false)
    expect(storeMod.hasPromptedReadConfirm(WS_A, "b.xlsx", 200)).toBe(false)
    expect(storeMod.getComposerDraft(keyNewB)).toBe("保留项目 B 草稿")
    expect(storeMod.getComposerDraft(THREAD_NEW)).toBe("保留项目 B 线程草稿")
    expect(storeMod.hasPromptedReadConfirm(WS_B, "keep.xlsx", 300)).toBe(true)
  })
})

describe("7. Interaction 数字键输入态守卫与多卡防抢", () => {
  test("拒绝所有文本输入态（INPUT text/search/number/password、TEXTAREA、SELECT、contentEditable、输入 ARIA role），允许 radio/checkbox 与非输入元素", () => {
    const mk = (tagName: string, opts: { type?: string; editable?: boolean; attrs?: Record<string, string | null>; closestHit?: boolean } = {}) => ({
      tagName,
      type: opts.type ?? "",
      isContentEditable: !!opts.editable,
      getAttribute: (k: string) => opts.attrs?.[k] ?? (k === "type" ? (opts.type ?? null) : null),
      closest: () => (opts.closestHit ? {} : null),
    }) as unknown as EventTarget

    expect(isEditableKeyboardTarget(mk("INPUT"))).toBe(true)
    expect(isEditableKeyboardTarget(mk("INPUT", { type: "text" }))).toBe(true)
    expect(isEditableKeyboardTarget(mk("INPUT", { type: "search" }))).toBe(true)
    expect(isEditableKeyboardTarget(mk("INPUT", { type: "number" }))).toBe(true)
    expect(isEditableKeyboardTarget(mk("INPUT", { type: "password" }))).toBe(true)
    expect(isEditableKeyboardTarget(mk("TEXTAREA"))).toBe(true)
    expect(isEditableKeyboardTarget(mk("SELECT"))).toBe(true)
    expect(isEditableKeyboardTarget(mk("DIV", { editable: true }))).toBe(true)
    expect(isEditableKeyboardTarget(mk("DIV", { attrs: { contenteditable: "" } }))).toBe(true)
    expect(isEditableKeyboardTarget(mk("SPAN", { closestHit: true }))).toBe(true)
    expect(isEditableKeyboardTarget(mk("DIV", { attrs: { role: "textbox" } }))).toBe(true)
    expect(isEditableKeyboardTarget(mk("DIV", { attrs: { role: "searchbox" } }))).toBe(true)
    expect(isEditableKeyboardTarget(mk("DIV", { attrs: { role: "combobox" } }))).toBe(true)
    expect(isEditableKeyboardTarget(mk("DIV", { attrs: { role: "spinbutton" } }))).toBe(true)

    // 单选/复选按钮不是文本输入，点选后按 Enter 提交或按 1-9 切换应保持可用
    expect(isEditableKeyboardTarget(mk("INPUT", { type: "radio" }))).toBe(false)
    expect(isEditableKeyboardTarget(mk("INPUT", { type: "checkbox" }))).toBe(false)
    expect(isEditableKeyboardTarget(null)).toBe(false)
    expect(isEditableKeyboardTarget(mk("BODY"))).toBe(false)
    expect(isEditableKeyboardTarget(mk("DIV"))).toBe(false)
    expect(isEditableKeyboardTarget(mk("DIV", { attrs: { contenteditable: "false" } }))).toBe(false)
  })

  test("多条待处理 Interaction：仅 keyboard=true 首卡展示数字快捷键提示，且可滚动卡片具备 tabIndex=0", () => {
    const q: Interaction = {
      id: "int-1",
      threadId: THREAD_A,
      turnId: "t1",
      kind: "question",
      questions: [{
        id: "q1",
        header: "确认",
        question: "选择口径",
        isOther: true,
        card: { title: "主规格卡", rows: [{ label: "被解释变量", value: "y" }] },
        options: [{ label: "选项一", description: "" }, { label: "选项二", description: "" }],
      }],
    }
    const firstHtml = renderToStaticMarkup(createElement(InteractionCard, { i: q, keyboard: true }))
    const secondHtml = renderToStaticMarkup(createElement(InteractionCard, { i: q, keyboard: false }))
    expect(firstHtml).toContain("<kbd")
    expect(firstHtml).toContain('<dl tabindex="0"')
    expect(secondHtml).not.toContain("<kbd")
  })

  test("审批卡排在提问卡上方时，Thread 仍为第一张提问卡开启 keyboard 快捷键", async () => {
    const { Thread } = await import("../src/components/Thread")
    const approval: Interaction = {
      id: "appr-1",
      threadId: THREAD_A,
      turnId: "t1",
      kind: "command",
      command: "python run.py",
      reason: "需要权限",
    }
    const q1: Interaction = {
      id: "q-1",
      threadId: THREAD_A,
      turnId: "t1",
      kind: "question",
      questions: [{ id: "k1", header: "首问", question: "问题一", isOther: true, options: [{ label: "甲", description: "" }, { label: "乙", description: "" }] }],
    }
    const q2: Interaction = {
      id: "q-2",
      threadId: THREAD_A,
      turnId: "t1",
      kind: "question",
      questions: [{ id: "k2", header: "次问", question: "问题二", isOther: true, options: [{ label: "丙", description: "" }] }],
    }

    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: THREAD_A, title: "A", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.readThread = async () => ({ turns: [] })
    api.state = async () => ({ pending: [approval, q1, q2], deliveries: [], active: [], usage: [] })

    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    const html = renderToStaticMarkup(createElement(Thread))
    // 第一张提问卡（排在审批卡之后）必须带 1、2 键帽，第二张提问卡不带键帽
    const q1Idx = html.indexOf("问题一")
    const q2Idx = html.indexOf("问题二")
    expect(q1Idx).toBeGreaterThan(-1)
    expect(q2Idx).toBeGreaterThan(q1Idx)
    expect(html.slice(q1Idx, q2Idx)).toContain("<kbd")
    expect(html.slice(q2Idx)).not.toContain("<kbd")
  })
})

describe("8. boot() 异常可恢复界面", () => {
  test("boot() 失败记录 bootError 并渲染带重试按钮的恢复界面，重试成功后清除 bootError", async () => {
    api.health = async () => { throw new Error(`网关未就绪 /tmp/workspaces/${WS_A}/inputs/a.csv`) }
    api.workspaces = async () => []

    await storeMod.boot()
    expect(snapshot().booted).toBe(true)
    expect(snapshot().bootError).toContain("网关未就绪")

    const errHtml = renderToStaticMarkup(createElement(App))
    expect(errHtml).toContain("无法连接本地服务")
    expect(errHtml).toContain("输入目录/a.csv")
    expect(errHtml).not.toContain(WS_A)
    expect(errHtml).toContain(">重试<")

    // 重试成功
    api.health = async () => ({ ok: true, version: "1.0.0", model: "deepseek-chat", modelConfigured: true })
    api.workspaces = async () => [{ id: WS_A, name: "默认项目", createdAt: 1 }]
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => []
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })

    await storeMod.boot()
    expect(snapshot().booted).toBe(true)
    expect(snapshot().bootError).toBeUndefined()
    expect(snapshot().workspaceId).toBe(WS_A)
  })
})

describe("9. 上传跨项目隔离、Md 纯数值右对齐与 forkAt 防双击重入", () => {
  test("上传中切换工作区：旧工作区失败不写入新工作区 notice，也不继续上传剩余文件", async () => {
    const firstUpload = deferred<{ path: string }>()
    const uploadedTargets: string[] = []

    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => []
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.upload = async (ws, f) => {
      uploadedTargets.push(`${ws}:${f.name}`)
      if (f.name === "a.csv") return firstUpload.promise
      return { path: f.name }
    }

    await storeMod.openWorkspace(WS_A, { freshThread: true })
    const uploading = storeMod.upload([new File(["1"], "a.csv"), new File(["2"], "b.csv")])
    expect(snapshot().uploading).toEqual(["a.csv", "b.csv"])

    // 切到 WS_B
    await storeMod.openWorkspace(WS_B, { freshThread: true })
    expect(snapshot().uploading).toEqual([])

    firstUpload.reject(new Error("WS_A 上传断开"))
    await uploading

    expect(snapshot().workspaceId).toBe(WS_B)
    expect(snapshot().notice).toBeUndefined()
    expect(snapshot().uploading).toEqual([])
    expect(uploadedTargets).toEqual([`${WS_A}:a.csv`])
  })

  test("Md 表格仅对纯数值单元格右对齐，文本列保持左对齐", () => {
    expect(isNumericCell("1.234")).toBe(true)
    expect(isNumericCell("-0.452 (0.112)")).toBe(true)
    expect(isNumericCell("−0.05")).toBe(true)
    expect(isNumericCell("1,234.56%")).toBe(true)
    expect(isNumericCell("3.2e-4")).toBe(true)
    expect(isNumericCell("地区固定效应")).toBe(false)
    expect(isNumericCell("OLS")).toBe(false)
    expect(isNumericCell("2020-2023")).toBe(false)
    expect(isNumericCell("N = 4709")).toBe(false)

    const md = "| 变量 | 方法 | 系数 |\n|---|---|---|\n| gdp | OLS | -0.452 (0.112) |\n| 固定效应 | 是 | 1,234 |"
    const html = renderToStaticMarkup(createElement(Md, { text: md }))
    expect(html).toContain('<td style="text-align:right" class="num">-0.452 (0.112)</td>')
    expect(html).toContain('<td style="text-align:right" class="num">1,234</td>')
    expect(html).toContain("<td>OLS</td>")
    expect(html).toContain("<td>是</td>")
  })

  test("forkAt 并发双击防重入：前一次分叉未结束时忽略重复调用", async () => {
    const forking = deferred<{ id: string }>()
    let forkCalls = 0
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: THREAD_A, title: "A", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({
      turns: [
        { id: "turn-1", status: "completed", items: [{ id: "u1", type: "userMessage", content: [{ type: "text", text: "第一问" }] }] },
        { id: "turn-2", status: "completed", items: [{ id: "u2", type: "userMessage", content: [{ type: "text", text: "第二问" }] }] },
      ],
    })
    api.fork = async () => { forkCalls++; return forking.promise }

    await storeMod.openWorkspace(WS_A, { threadId: THREAD_A })
    const p1 = storeMod.forkAt("turn-2", "第二问")
    const p2 = storeMod.forkAt("turn-2", "第二问")
    forking.resolve({ id: THREAD_NEW })
    await Promise.all([p1, p2])
    expect(forkCalls).toBe(1)
  })
})
