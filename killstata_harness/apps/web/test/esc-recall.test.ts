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
})
