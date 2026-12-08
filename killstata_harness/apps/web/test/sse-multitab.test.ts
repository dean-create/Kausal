import { afterEach, describe, expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { SavedResult } from "../../../packages/contract/src"
import { api } from "../src/api"
import { ResultCard } from "../src/components/Results"

class MockEventSource {
  static CLOSED = 2
  static instances: MockEventSource[] = []
  readyState = 0
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) {
    MockEventSource.instances.push(this)
  }
  emitOpen() {
    this.readyState = 1
    this.onopen?.()
  }
  close() {
    this.closed = true
    this.readyState = MockEventSource.CLOSED
  }
}

class MockBroadcastChannel {
  static channels = new Map<string, Set<MockBroadcastChannel>>()
  onmessage: ((ev: MessageEvent) => void) | null = null
  closed = false
  constructor(public name: string) {
    let set = MockBroadcastChannel.channels.get(name)
    if (!set) {
      set = new Set()
      MockBroadcastChannel.channels.set(name, set)
    }
    set.add(this)
  }
  postMessage(data: unknown) {
    if (this.closed) return
    const set = MockBroadcastChannel.channels.get(this.name)
    if (!set) return
    for (const peer of set) {
      if (peer !== this && !peer.closed) {
        peer.onmessage?.({ data } as MessageEvent)
      }
    }
  }
  close() {
    this.closed = true
    MockBroadcastChannel.channels.get(this.name)?.delete(this)
  }
}

const origEventSource = globalThis.EventSource
const origBroadcastChannel = globalThis.BroadcastChannel
const origDocument = globalThis.document
const origWindow = globalThis.window

function setupMockEnv(initialHidden = false) {
  MockEventSource.instances = []
  MockBroadcastChannel.channels.clear()
  let hidden = initialHidden
  let focused = true
  const docListeners = new Map<string, Set<() => void>>()
  const winListeners = new Map<string, Set<() => void>>()

  const add = (map: Map<string, Set<() => void>>, type: string, fn: () => void) => {
    let set = map.get(type)
    if (!set) { set = new Set(); map.set(type, set) }
    set.add(fn)
  }
  const remove = (map: Map<string, Set<() => void>>, type: string, fn: () => void) => {
    map.get(type)?.delete(fn)
  }
  const emit = (map: Map<string, Set<() => void>>, type: string) => {
    for (const fn of [...(map.get(type) ?? [])]) fn()
  }

  ;(globalThis as { EventSource: unknown }).EventSource = MockEventSource
  ;(globalThis as { BroadcastChannel: unknown }).BroadcastChannel = MockBroadcastChannel
  ;(globalThis as { document: unknown }).document = {
    get hidden() { return hidden },
    hasFocus: () => focused,
    addEventListener: (type: string, fn: () => void) => add(docListeners, type, fn),
    removeEventListener: (type: string, fn: () => void) => remove(docListeners, type, fn),
  }
  ;(globalThis as { window: unknown }).window = {
    location: { search: "" },
    addEventListener: (type: string, fn: () => void) => add(winListeners, type, fn),
    removeEventListener: (type: string, fn: () => void) => remove(winListeners, type, fn),
  }

  return {
    setHidden(next: boolean) {
      hidden = next
      emit(docListeners, "visibilitychange")
    },
    setFocused(next: boolean) {
      focused = next
      if (next) emit(winListeners, "focus")
    },
    docListenerCount: (type: string) => docListeners.get(type)?.size ?? 0,
    winListenerCount: (type: string) => winListeners.get(type)?.size ?? 0,
  }
}

afterEach(() => {
  ;(globalThis as { EventSource: unknown }).EventSource = origEventSource
  ;(globalThis as { BroadcastChannel: unknown }).BroadcastChannel = origBroadcastChannel
  ;(globalThis as { document: unknown }).document = origDocument
  ;(globalThis as { window: unknown }).window = origWindow
})

describe("G1: api.events 多标签页 SSE 管理", () => {
  test("后台延时关流（默认 45s 宽限不断流），超时关流不触发 onState(false)，切回前台带 since 重连并回调 onResume", async () => {
    const env = setupMockEnv(false)
    const states: boolean[] = []
    let resumed = 0

    // 默认 45s 宽限期：短暂切后台（100ms）不应关闭 SSE
    const unsubDefault = api.events("ws-default", () => {}, () => {})
    const defaultEs = MockEventSource.instances[0]!
    defaultEs.emitOpen()
    env.setHidden(true)
    await new Promise((r) => setTimeout(r, 100))
    expect(defaultEs.closed).toBe(false)
    env.setHidden(false)
    unsubDefault()

    // 使用可注入 hideDelayMs 验证后台超时关流与带 since 重连
    MockEventSource.instances = []
    const unsub = api.events("ws-1", () => {}, (open) => states.push(open), () => { resumed++ }, { hideDelayMs: 60 })
    expect(MockEventSource.instances.length).toBe(1)
    const firstEs = MockEventSource.instances[0]!
    firstEs.emitOpen()
    firstEs.onmessage?.({ data: JSON.stringify({ seq: 42, type: "files.changed" }) })
    expect(states).toEqual([true])
    expect(resumed).toBe(0)

    // 切到后台：短时间内不立即关闭，超过 hideDelayMs 后关闭且不触发 onState(false)
    env.setHidden(true)
    expect(firstEs.closed).toBe(false)
    await new Promise((r) => setTimeout(r, 120))
    expect(firstEs.closed).toBe(true)
    expect(states).toEqual([true])

    // 切回前台：立即带 ?since=42 重新连接，打开后回调 onResume
    env.setHidden(false)
    expect(MockEventSource.instances.length).toBe(2)
    const secondEs = MockEventSource.instances[1]!
    expect(secondEs.closed).toBe(false)
    expect(secondEs.url).toBe("/api/workspaces/ws-1/events?since=42")
    secondEs.emitOpen()
    expect(states).toEqual([true, true])
    expect(resumed).toBe(1)

    unsub()
    expect(secondEs.closed).toBe(true)
    expect(env.docListenerCount("visibilitychange")).toBe(0)
    expect(env.winListenerCount("focus")).toBe(0)
    expect(MockBroadcastChannel.channels.get("ks.sse-pool")?.size ?? 0).toBe(0)
  })

  test("同源 visible SSE 超过 4 条时最老的非聚焦标签页主动暂停", async () => {
    const env = setupMockEnv(false)
    env.setFocused(false)
    const unsubs: (() => void)[] = []
    const states: boolean[] = []

    for (let i = 0; i < 5; i++) {
      const u = api.events(`ws-${i}`, () => {}, (open) => states.push(open))
      MockEventSource.instances.at(-1)!.emitOpen()
      unsubs.push(u)
      await new Promise((r) => setTimeout(r, 5))
    }

    const activeCount = MockEventSource.instances.filter((es) => !es.closed).length
    expect(activeCount).toBeLessThanOrEqual(4)
    expect(MockEventSource.instances[0]!.closed).toBe(true)
    expect(states.includes(false)).toBe(false)

    for (const u of unsubs) u()
  })
})

describe("G5-ui: ResultCard keyStats 展示", () => {
  test("keyStats 非空时拼入 facts 摘要行", () => {
    const result: SavedResult = {
      id: "res-1",
      threadId: "th-1",
      path: "outputs/main.json",
      modifiedAt: 1,
      summary: {
        label: "主回归",
        dependent: "y",
        library: "pyfixest",
        modelClass: "Feols",
        vcovType: "CRV1",
        nobs: 1200,
        clusters: { variables: [], counts: {} },
        fixedEffects: ["firm", "year"],
        termCount: 1,
        terms: [{ name: "treat", estimate: 0.42, stdError: 0.11, p: 0.0002 }],
        keyStats: [
          { label: "R²", value: "0.712" },
          { label: "第一阶段 F", value: "28.4" },
        ],
      } as SavedResult["summary"],
    }

    const html = renderToStaticMarkup(createElement(ResultCard, { r: result }))
    expect(html).toContain("R² 0.712")
    expect(html).toContain("第一阶段 F 28.4")
    expect(html).toContain("因变量 y")
  })
})
