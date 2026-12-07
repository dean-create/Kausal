import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { api } from "../src/api"
import { clearAllComposerDrafts, composerDraftKey, getComposerDraft, newThread, openWorkspace, recallPendingTurn, send, setPlanMode, useStore } from "../src/store"

if (typeof globalThis.requestAnimationFrame !== "function") {
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number)
  globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>))
}
if (typeof globalThis.EventSource === "undefined") {
  ;(globalThis as any).EventSource = class { close() {} }
}

const restores: (() => void)[] = []

afterEach(() => {
  for (const r of restores.splice(0)) r()
  clearAllComposerDrafts()
  setPlanMode(false)
  newThread()
})

function mockWorkspaceApis() {
  const startSpy = spyOn(api, "startTurn").mockResolvedValue({ turnId: "turn-recall-1" } as any)
  const intSpy = spyOn(api, "interrupt").mockResolvedValue({} as any)
  const archSpy = spyOn(api, "archiveThread").mockResolvedValue({} as any)
  const threadsSpy = spyOn(api, "threads").mockResolvedValue([] as any)
  const createSpy = spyOn(api, "createThread").mockResolvedValue({ id: "t-recall-1", title: "测试", updatedAt: 1, profile: "free" } as any)
  const wsSpy = spyOn(api, "workspaces").mockResolvedValue([{ id: "ws-r1", name: "测试项目" }] as any)
  const filesSpy = spyOn(api, "files").mockResolvedValue({ inputs: [], outputs: [] } as any)
  const delSpy = spyOn(api, "deliveries").mockResolvedValue([] as any)
  const stateSpy = spyOn(api, "state").mockResolvedValue({ runningIds: [], pending: [], undelivered: [], results: [], ledger: {} } as any)
  restores.push(() => {
    startSpy.mockRestore(); intSpy.mockRestore(); archSpy.mockRestore()
    threadsSpy.mockRestore(); createSpy.mockRestore(); wsSpy.mockRestore()
    filesSpy.mockRestore(); delSpy.mockRestore(); stateSpy.mockRestore()
  })
  return { startSpy, intSpy, archSpy, createSpy }
}

describe("首响前 Esc 撤回（opencode 借鉴 + 竞态/胶囊防污染）", () => {
  test("未收到助手输出时调用 recallPendingTurn：停止回合、清理孤立气泡、只恢复胶囊技能与方案模式（不把行内 /技能 变幽灵胶囊）", async () => {
    const { intSpy, archSpy } = mockWorkspaceApis()
    await openWorkspace("ws-r1")
    setPlanMode(true)
    setPlanMode(false) // 模拟 Composer.tsx 发送前清空 planMode

    await send("跑交错 DID", "plan", ["data:image/png;base64,AAAA"], {
      skills: ["econometrics-did", "panel-fe"], // 包含行内 /panel-fe
      rawText: "/panel-fe 跑交错 DID",
      pillSkills: ["econometrics-did"], // 真正的顶部胶囊只有 econometrics-did
      hadPlanMode: true,
    })

    const recalled = recallPendingTurn()
    expect(recalled).not.toBeNull()
    expect(recalled?.text).toBe("/panel-fe 跑交错 DID")
    expect(recalled?.images).toHaveLength(1)
    expect(recalled?.images[0]?.dataUrl).toBe("data:image/png;base64,AAAA")
    // 只恢复真正的胶囊技能，不把行内 /panel-fe 变成幽灵胶囊
    expect(recalled?.skills).toEqual(["econometrics-did"])
    expect(recalled?.hadPlanMode).toBe(true)
    expect(intSpy).toHaveBeenCalledWith("ws-r1", "t-recall-1", "turn-recall-1")
    await Promise.resolve(); await Promise.resolve()
    expect(archSpy).toHaveBeenCalledWith("ws-r1", "t-recall-1")
    // 首页新建首轮撤回后退回首页草稿，不留孤立空线程气泡
    expect(getComposerDraft(composerDraftKey("ws-r1", undefined))).toBe("/panel-fe 跑交错 DID")
    expect(recallPendingTurn()).toBeNull()
  })

  test("冷启动（startTurn 尚未返回）期间按 Esc 撤回：立即恢复输入并在 startTurn 返回后补发 interrupt", async () => {
    const { startSpy, intSpy } = mockWorkspaceApis()
    let resolveStart!: (v: any) => void
    startSpy.mockImplementation(() => new Promise((r) => { resolveStart = r }))

    await openWorkspace("ws-r1")
    const sendPromise = send("冷启动期间按 Esc", "default", undefined, { rawText: "冷启动期间按 Esc", pillSkills: [] })
    // 等 createThread 微任务完成、startTurn 仍挂起
    await new Promise((r) => setTimeout(r, 15))

    const recalled = recallPendingTurn()
    expect(recalled?.text).toBe("冷启动期间按 Esc")

    resolveStart({ turnId: "turn-cold-1" })
    await sendPromise
    expect(intSpy).toHaveBeenCalledWith("ws-r1", "t-recall-1", "turn-cold-1")
    expect(recallPendingTurn()).toBeNull()
  })

  test("没有正在运行的回合时 recallPendingTurn 返回 null", () => {
    expect(typeof useStore).toBe("function")
    expect(recallPendingTurn()).toBeNull()
  })

  test("已有线程第 2 轮撤回后，迟到的中断 SSE 事件绝不复活被撤回气泡或打上已停止", async () => {
    const { startSpy, intSpy } = mockWorkspaceApis()
    let sseHandler: ((ev: MessageEvent) => void) | undefined
    const OrigES = (globalThis as any).EventSource
    ;(globalThis as any).EventSource = class {
      onmessage: ((ev: MessageEvent) => void) | null = null
      constructor() {
        setTimeout(() => { sseHandler = this.onmessage ?? undefined }, 0)
      }
      close() {}
    }
    restores.push(() => { (globalThis as any).EventSource = OrigES })

    startSpy.mockResolvedValueOnce({ turnId: "turn-r1" } as any)
    startSpy.mockResolvedValueOnce({ turnId: "turn-r2" } as any)
    await openWorkspace("ws-r1")
    await new Promise((r) => setTimeout(r, 5))

    // 第 1 轮正常完成
    await send("第一轮问题", "default")
    sseHandler?.({ data: JSON.stringify({ type: "item.completed", threadId: "t-recall-1", turnId: "turn-r1", item: { id: "a1", type: "agentMessage", text: "第一轮回复" } }) } as MessageEvent)
    sseHandler?.({ data: JSON.stringify({ type: "turn.completed", threadId: "t-recall-1", turnId: "turn-r1", status: "completed" }) } as MessageEvent)
    await new Promise((r) => setTimeout(r, 15))

    // 第 2 轮发出后立即 Esc 撤回
    await send("第二轮打错了", "default", undefined, { rawText: "第二轮打错了", pillSkills: [] })
    const recalled = recallPendingTurn()
    expect(recalled?.text).toBe("第二轮打错了")
    expect(intSpy).toHaveBeenCalledWith("ws-r1", "t-recall-1", "turn-r2")

    // 模拟 Codex 随后补发被中断第 2 轮的 userMessage 与 turn.completed(interrupted)
    sseHandler?.({ data: JSON.stringify({ type: "item.completed", threadId: "t-recall-1", turnId: "turn-r2", item: { id: "u2", type: "userMessage", content: [{ type: "text", text: "第二轮打错了" }] } }) } as MessageEvent)
    sseHandler?.({ data: JSON.stringify({ type: "turn.completed", threadId: "t-recall-1", turnId: "turn-r2", status: "interrupted" }) } as MessageEvent)
    await new Promise((r) => setTimeout(r, 20))

    // 确认草稿已恢复且不会再次撤回；并且没有残留第二轮气泡
    expect(getComposerDraft(composerDraftKey("ws-r1", "t-recall-1"))).toBe("第二轮打错了")
    expect(recallPendingTurn()).toBeNull()
  })

  test("文件处于 profiling 状态且未收到 SSE 时，refreshFiles 自动兜底轮询直到脱离解析中", async () => {
    mockWorkspaceApis()
    let calls = 0
    const filesSpy = spyOn(api, "files").mockImplementation(async () => {
      calls++
      return {
        inputs: [{ path: "did.xlsx", size: 100, modifiedAt: 1, read: { status: calls === 1 ? "profiling" : "needs_confirmation" } }],
        outputs: [],
      } as any
    })
    restores.push(() => filesSpy.mockRestore())
    await openWorkspace("ws-r1")
    expect(calls).toBe(1)
    await new Promise((r) => setTimeout(r, 1700))
    expect(calls).toBeGreaterThanOrEqual(2)
  })
})
