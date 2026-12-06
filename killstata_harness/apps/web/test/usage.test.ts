import { describe, expect, test } from "bun:test"
import type { ThreadUsageSnapshot, TokenCounts, TurnTelemetry, UsageTiming } from "../../../packages/contract/src"
import { beginUsageRequest, emptyUsage, parseTurnLimits, parseTurnTelemetryEntry, parseUsageSnapshot, projectUsageTiming, receiveUsageEvent, receiveUsageState } from "../src/usage"

const unknown = (): TokenCounts => ({ input: null, output: null, total: null, cachedInput: null })
const counts = (): TokenCounts => ({ input: 100, output: 20, total: 120, cachedInput: 80 })
const timing = (phase: UsageTiming["phase"] = "running"): UsageTiming => ({ turnId: "turn-1", phase, startedAt: 100, phaseSince: 900, activeMs: 500, waitingMs: 200, observedAt: 1000 })
function snapshot(threadId = "thread-1", revision = 1): ThreadUsageSnapshot {
  return { schema: "killstata_usage_snapshot", version: 1, threadId, revision, updatedAt: 1000,
    availability: "available", codexContext: { turnId: "turn-1", total: counts(), last: counts(), modelContextWindow: 100_000 },
    consumption: { source: "unknown", turnId: "turn-1", turn: unknown(), cumulative: unknown(), complete: false }, timing: timing() }
}
function unavailable(threadId = "thread-1", revision = 1): ThreadUsageSnapshot { return { ...snapshot(threadId, revision), availability: "unavailable", warning: "统计文件无法读取" } }

describe("用量快照字段", () => {
  test("保留未知消费和独立上下文，不补缺字段、不重算上下文total", () => {
    const s = snapshot(); s.codexContext!.last = { input: 17, output: 0, total: 0, cachedInput: null }
    expect(parseUsageSnapshot(s)).toEqual(s)
    expect(parseUsageSnapshot(s)?.consumption.turn).toEqual(unknown())
    const parsed = parseUsageSnapshot(s)!; s.codexContext!.last.input = 999
    expect(parsed.codexContext!.last.input).toBe(17)
  })
  test("拒绝错误字段、负数、字符串、非有限、溢出和缺失字段", () => {
    const changes = [
      (s: any) => s.version = 2, (s: any) => s.threadId = "../bad", (s: any) => s.revision = -1,
      (s: any) => s.updatedAt = NaN, (s: any) => s.availability = "maybe", (s: any) => s.warning = {},
      (s: any) => s.codexContext.total.input = "100", (s: any) => s.codexContext.total.output = -1,
      (s: any) => s.codexContext.total.total = Number.MAX_SAFE_INTEGER + 1, (s: any) => delete s.codexContext.last.cachedInput,
      (s: any) => s.codexContext.modelContextWindow = Infinity, (s: any) => s.consumption.complete = "false",
      (s: any) => s.timing.activeMs = -1, (s: any) => s.timing.turnId = "other", (s: any) => s.timing.phaseSince = 1001,
      (s: any) => s.timing.startedAt = 1001, (s: any) => s.timing.observedAt = -1, (s: any) => s.timing.phase = "idle",
      (s: any) => s.timing.waitingMs = "0", (s: any) => s.consumption.turnId = null,
      (s: any) => s.codexContext.total.cachedInput = 101,
    ]
    for (const change of changes) { const s = snapshot(); change(s); expect(parseUsageSnapshot(s)).toBeUndefined() }
  })
  test("unknown来源不能夹带已知消费；provider_reported只保留报告值，cache不另加", () => {
    const s = snapshot(); s.consumption.turn.input = 12
    expect(parseUsageSnapshot(s)).toBeUndefined()
    s.consumption.turn = unknown(); s.consumption.complete = true
    expect(parseUsageSnapshot(s)).toBeUndefined()
    s.consumption = { source: "provider_reported", turnId: "turn-1", turn: counts(), cumulative: { input: 300, output: null, total: null, cachedInput: 200 }, complete: false }
    expect(parseUsageSnapshot(s)?.consumption).toEqual(s.consumption)
    expect(parseUsageSnapshot(s)?.consumption.turn.total).toBe(120)
    expect(parseUsageSnapshot(s)?.consumption.cumulative.total).toBeNull()
  })
  for (const field of ["turn", "cumulative"] as const) test(`拒绝已知${field}消费的错误总和`, () => {
    const s = snapshot()
    s.consumption = { source: "provider_reported", turnId: "turn-1", turn: counts(), cumulative: counts(), complete: true }
    s.consumption[field].total = 121
    expect(parseUsageSnapshot(s)).toBeUndefined()
  })
  test("消费总和一致时接受，缺字段不推算，Codex上下文重算仍可观察", () => {
    const s = snapshot()
    s.consumption = { source: "provider_reported", turnId: "turn-1", turn: counts(), cumulative: counts(), complete: true }
    s.codexContext!.last = { input: 17, output: 0, total: 0, cachedInput: null }
    expect(parseUsageSnapshot(s)?.codexContext!.last).toEqual(s.codexContext!.last)
    expect(parseUsageSnapshot(s)?.consumption.turn.total).toBe(120)
    s.consumption.turn.output = null; s.consumption.complete = false
    expect(parseUsageSnapshot(s)?.consumption.turn).toEqual({ input: 100, output: null, total: 120, cachedInput: 80 })
  })
  test("合法故障快照强制清空上下文和消费，并冻结计时阶段", () => {
    const s = unavailable(); s.consumption = { source: "provider_reported", turnId: "turn-1", turn: counts(), cumulative: counts(), complete: true }
    const value = parseUsageSnapshot(s)!
    expect(value.availability).toBe("unavailable"); expect(value.codexContext).toBeNull()
    expect(value.consumption).toEqual({ source: "unknown", turnId: "turn-1", turn: unknown(), cumulative: unknown(), complete: false })
    expect(value.timing?.phase).toBe("unknown"); expect(value.timing?.phaseSince).toBeNull()
  })
  test("回合限额只接受version1正数；错误值不作为限额显示", () => {
    const limits = { schema: "killstata_turn_limits", version: 1, tokens: 6_000_000, commands: 120, activeMs: 1_800_000, repeatErrors: 4, memoryMB: 8192 }
    expect(parseTurnLimits(limits)).toEqual(limits)
    for (const bad of [null, {}, { ...limits, version: 2 }, { ...limits, tokens: "100" }, { ...limits, commands: 0 }, { ...limits, activeMs: Infinity }, { ...limits, memoryMB: -1 }]) expect(parseTurnLimits(bad)).toBeUndefined()
  })
})

describe("请求代次与快照替换", () => {
  test("同一快照重复和低revision不累计；其他研究分开保存", () => {
    let s = receiveUsageEvent(emptyUsage(), snapshot("thread-1", 5))
    expect(receiveUsageEvent(s, snapshot("thread-1", 5))).toBe(s)
    expect(receiveUsageEvent(s, snapshot("thread-1", 4))).toBe(s)
    s = receiveUsageEvent(s, snapshot("thread-2", 1))
    expect(Object.keys(s.byThread).sort()).toEqual(["thread-1", "thread-2"])
    expect(s.byThread["thread-1"]!.revision).toBe(5)
    const next = snapshot("thread-1", 6); next.codexContext!.total.total = 17
    s = receiveUsageEvent(s, next)
    expect(s.byThread["thread-1"]!.codexContext!.total.total).toBe(17)
  })
  test("当前请求的低revision故障清空旧available", () => {
    const old = receiveUsageEvent(emptyUsage(), snapshot("thread-1", 50))
    const req = beginUsageRequest(old)
    const s = receiveUsageState(req.state, [unavailable("thread-1", 1)], req.token)
    expect(s.byThread["thread-1"]!.availability).toBe("unavailable")
    expect(s.byThread["thread-1"]!.revision).toBe(1)
    expect(s.byThread["thread-1"]!.codexContext).toBeNull()
  })
  test("当前流的低revision故障也清空旧available", () => {
    const old = receiveUsageEvent(emptyUsage(), snapshot("thread-1", 50))
    expect(receiveUsageEvent(old, unavailable("thread-1", 1)).byThread["thread-1"]!.availability).toBe("unavailable")
  })
  test("故障不降低revision高水位，旧available不能回流，重同步才清水位", () => {
    let s = receiveUsageEvent(emptyUsage(), snapshot("thread-1", 100))
    s = receiveUsageEvent(s, unavailable("thread-1", 1))
    expect(receiveUsageEvent(s, snapshot("thread-1", 99))).toBe(s)
    expect(receiveUsageEvent(s, snapshot("thread-1", 100))).toBe(s)
    const req = beginUsageRequest(s)
    expect(receiveUsageState(req.state, [snapshot("thread-1", 99)], req.token)).toBe(req.state)
    expect(receiveUsageEvent(s, snapshot("thread-1", 101)).byThread["thread-1"]!.availability).toBe("available")
    expect(receiveUsageEvent(emptyUsage(s.epoch + 1), snapshot("thread-1", 2)).byThread["thread-1"]!.revision).toBe(2)
  })
  test("请求后新SSE不能被迟到HTTP覆盖，其他研究的HTTP仍可接收", () => {
    const req = beginUsageRequest(emptyUsage())
    const streamed = receiveUsageEvent(req.state, snapshot("thread-1", 9))
    const s = receiveUsageState(streamed, [unavailable("thread-1", 1), snapshot("thread-2", 4)], req.token)
    expect(s.byThread["thread-1"]!.revision).toBe(9)
    expect(s.byThread["thread-1"]!.availability).toBe("available")
    expect(s.byThread["thread-2"]!.revision).toBe(4)
    expect(receiveUsageState(streamed, [snapshot("thread-1", 99)], req.token)).toBe(streamed)
  })
  test("新请求在SSE之后发起时，故障响应仍须覆盖", () => {
    const streamed = receiveUsageEvent(emptyUsage(), snapshot("thread-1", 9))
    const req = beginUsageRequest(streamed)
    expect(receiveUsageState(req.state, [unavailable("thread-1", 1)], req.token).byThread["thread-1"]!.availability).toBe("unavailable")
  })
  test("更早HTTP请求和旧workspace/重同步代次的响应均拒绝", () => {
    const first = beginUsageRequest(emptyUsage(3)), second = beginUsageRequest(first.state)
    expect(receiveUsageState(second.state, [snapshot()], first.token)).toBe(second.state)
    const changed = emptyUsage(second.state.epoch + 1)
    expect(receiveUsageState(changed, [snapshot()], second.token)).toBe(changed)
    const current = beginUsageRequest(changed)
    expect(receiveUsageState(current.state, [snapshot()], current.token).byThread["thread-1"]!.revision).toBe(1)
  })
  test("错误快照拒入，不写入任一研究", () => {
    const s = emptyUsage(), bad = { ...snapshot(), timing: { ...timing(), activeMs: "12" } }
    expect(receiveUsageEvent(s, bad)).toBe(s)
    const req = beginUsageRequest(s)
    expect(receiveUsageState(req.state, [bad], req.token)).toBe(req.state)
    expect(receiveUsageState(req.state, null, req.token)).toBe(req.state)
  })
  test("HTTP中的重复快照和坏字段不污染其他研究", () => {
    const req = beginUsageRequest(emptyUsage()), bad = snapshot("thread-2")
    ;(bad.consumption.turn as any).total = 0
    const s = receiveUsageState(req.state, [snapshot(), snapshot(), bad], req.token)
    expect(Object.keys(s.byThread)).toEqual(["thread-1"])
    expect(s.byThread["thread-1"]!.consumption.turn).toEqual(unknown())
  })
})

describe("计时只从后端observedAt外推", () => {
  test("running只增长活动，waiting只增长等待，重复读取不累计", () => {
    expect(projectUsageTiming(timing("running"), 1600)).toEqual({ phase: "running", activeMs: 1100, waitingMs: 200 })
    expect(projectUsageTiming(timing("waiting"), 1600)).toEqual({ phase: "waiting", activeMs: 500, waitingMs: 800 })
    expect(projectUsageTiming(timing("running"), 1600)).toEqual(projectUsageTiming(timing("running"), 1600))
  })
  test("unknown/ended冻结；空值不补0，时钟回退不扣减", () => {
    for (const phase of ["unknown", "ended"] as const) expect(projectUsageTiming(timing(phase), 999_999)).toEqual({ phase, activeMs: 500, waitingMs: 200 })
    expect(projectUsageTiming({ ...timing(), activeMs: null }, 1600)).toEqual({ phase: "running", activeMs: null, waitingMs: 200 })
    expect(projectUsageTiming(timing(), 500)).toEqual({ phase: "running", activeMs: 500, waitingMs: 200 })
    expect(projectUsageTiming(null, 1600)).toBeNull()
  })
  test("溢出外推不显示不精确时长", () => {
    expect(projectUsageTiming({ ...timing(), activeMs: Number.MAX_SAFE_INTEGER }, 1600)?.activeMs).toBeNull()
    expect(projectUsageTiming({ ...timing("waiting"), waitingMs: Number.MAX_SAFE_INTEGER }, 1600)?.waitingMs).toBeNull()
  })
})

describe("TurnTelemetry 单轮遥测解析", () => {
  const validTurn = (over: Partial<TurnTelemetry> = {}): TurnTelemetry => ({
    turnId: "turn-1",
    phase: "ended",
    elapsedMs: 1420,
    activeMs: 1400,
    waitingMs: 20,
    inputTokens: 320,
    outputTokens: 48,
    totalTokens: 368,
    cachedInputTokens: 0,
    reasoningTokens: 12,
    source: "provider_reported",
    ...over,
  })

  test("合法 turns 列表随快照保留，unavailable 快照不透出 turns", () => {
    const s = snapshot()
    s.turns = [validTurn(), validTurn({ turnId: "turn-2", inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, reasoningTokens: undefined, source: "unknown" })]
    const parsed = parseUsageSnapshot(s)
    expect(parsed?.turns).toEqual(s.turns)

    const unavail = { ...unavailable(), turns: [validTurn()] }
    expect(parseUsageSnapshot(unavail)?.turns).toBeUndefined()
  })

  test("拒绝非法 TurnTelemetry 条目与超长 turns 数组", () => {
    expect(parseTurnTelemetryEntry({ ...validTurn(), source: "unknown" })).toBeUndefined()
    expect(parseTurnTelemetryEntry({ ...validTurn(), totalTokens: 999 })).toBeUndefined()
    expect(parseTurnTelemetryEntry({ ...validTurn(), cachedInputTokens: 321 })).toBeUndefined()
    expect(parseTurnTelemetryEntry({ ...validTurn(), elapsedMs: -1 })).toBeUndefined()
    expect(parseTurnTelemetryEntry({ ...validTurn(), turnId: "../bad" })).toBeUndefined()

    const badSnap = snapshot()
    badSnap.turns = [validTurn({ totalTokens: 999 })]
    expect(parseUsageSnapshot(badSnap)).toBeUndefined()

    const overCap = snapshot()
    overCap.turns = Array.from({ length: 201 }, (_, idx) => validTurn({ turnId: `turn-${idx}` }))
    expect(parseUsageSnapshot(overCap)).toBeUndefined()
  })
})
