import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as React from "react"
import { api, setDemoReadOnly } from "../src/api"
import * as storeMod from "../src/store"

const WS_ID = "11111111-1111-4111-8111-111111111111"
const THREAD_A = "22222222-2222-4222-8222-222222222222"
const savedAPI = { ...api }
const savedWindow = (globalThis as any).window
const savedRAF = globalThis.requestAnimationFrame
const savedCancel = globalThis.cancelAnimationFrame

function snapshot() {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const prev = internal.H
  internal.H = { useSyncExternalStore: (_sub: unknown, get: () => unknown) => get() }
  try {
    return storeMod.useStore((s) => s)
  } finally {
    internal.H = prev
  }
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
})

afterEach(async () => {
  storeMod.resetDemo()
  setDemoReadOnly(false)
  await new Promise((r) => setTimeout(r, 0))
  Object.assign(api, savedAPI)
  if (savedWindow === undefined) delete (globalThis as any).window
  else (globalThis as any).window = savedWindow
  globalThis.requestAnimationFrame = savedRAF
  globalThis.cancelAnimationFrame = savedCancel
})

describe("store.send() 自动提炼首条提示词标题", () => {
  test("新线程长提示词/多行提示词触发 autoTitleThread 并刷新列表；短单行提示词与已有线程续聊不触发；失败静默不影响主回合", async () => {
    const autoCalls: { ws: string; tid: string; text: string }[] = []
    let threadsFetches = 0
    let currentTitle = "原始长标题占位"
    let failAutoTitle = false

    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => {
      threadsFetches++
      return [{ id: THREAD_A, title: currentTitle, updatedAt: Date.now() }]
    }
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({ turns: [] })
    api.createThread = async () => ({ id: THREAD_A })
    api.startTurn = async () => ({ turnId: "turn-1" })
    api.autoTitleThread = async (ws, tid, text) => {
      autoCalls.push({ ws, tid, text })
      if (failAutoTitle) throw new Error("network blip")
      currentTitle = "双向FE双重差分回归"
      return { title: currentTitle }
    }

    await storeMod.openWorkspace(WS_ID, { freshThread: true })

    // 1. 新线程 + 长提示词 -> 异步触发 autoTitleThread 并刷新线程标题
    const beforeRefresh = threadsFetches
    await storeMod.send("请用 did.xlsx 做地区和年份双向固定效应双重差分回归，并按地区聚类标准误")
    await new Promise((r) => setTimeout(r, 15))
    expect(autoCalls).toHaveLength(1)
    expect(autoCalls[0]!.tid).toBe(THREAD_A)
    expect(threadsFetches).toBeGreaterThan(beforeRefresh + 1)
    expect(snapshot().threads.find((t) => t.id === THREAD_A)?.title).toBe("双向FE双重差分回归")

    // 2. 同一线程第二轮长提示词 -> 不再触发 autoTitleThread
    await storeMod.send("请再增加省份乘以年份固定效应和事前平行趋势检验的稳健性结果")
    await new Promise((r) => setTimeout(r, 15))
    expect(autoCalls).toHaveLength(1)

    // 3. 新线程 + 短单行提示词（≤14 字） -> 不触发 autoTitleThread
    storeMod.newThread()
    await storeMod.send("检查面板结构")
    await new Promise((r) => setTimeout(r, 15))
    expect(autoCalls).toHaveLength(1)

    // 4. 新线程 + 多行提示词且 autoTitleThread 报错 -> 触发但静默容错，主回合无错误 notice
    storeMod.newThread()
    failAutoTitle = true
    await storeMod.send("数据检查\n缺失值")
    await new Promise((r) => setTimeout(r, 15))
    expect(autoCalls).toHaveLength(2)
    expect(snapshot().notice).toBeUndefined()
  })
})
