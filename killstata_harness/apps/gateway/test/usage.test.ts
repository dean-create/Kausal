import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { ThreadUsageSnapshot, UsageTiming } from "../../../packages/contract/src"
import { UsageStore } from "../src/usage"

const ROOT = path.resolve(import.meta.dir, "../../..")
const fixture = () => mkdtempSync(path.join(ROOT, ".cache/usage-store-test-"))
const timing = (turnId = "u1", extra: Partial<UsageTiming> = {}): UsageTiming => ({ turnId, phase: "running", startedAt: 1000, phaseSince: 1000, activeMs: 0, waitingMs: 0, observedAt: 1000, ...extra })
const raw = (n = 107) => ({ total: { inputTokens: 100, outputTokens: 7, totalTokens: n, cachedInputTokens: 30 }, last: { inputTokens: 100, outputTokens: 7, totalTokens: n, cachedInputTokens: 30 }, modelContextWindow: 996147 })
const file = (root: string, threadId = "t1") => path.join(root, "usage", `${threadId}.json`)
const NULLS = { input: null, output: null, total: null, cachedInput: null }

function started() {
  const root = fixture(), changes: ThreadUsageSnapshot[] = []; let now = 1000
  const store = new UsageStore(root, (s) => changes.push(s), () => now)
  expect(store.beginTurn("t1", "u1", timing())).toBe(true)
  return { root, store, changes, advance: (n: number) => now += n }
}

describe("usage snapshot：来源与持久化", () => {
  test("从未观测的线程不造历史或目录", () => {
    const root = fixture(), store = new UsageStore(root)
    expect(store.read("t1")).toBeUndefined(); expect(store.list()).toEqual([])
    expect(existsSync(path.join(root, "usage"))).toBe(false)
  })
  test("原子0600文件/0700目录，callback与磁盘同内容；消费始终未知", () => {
    const { root, store, changes } = started(), snapshot = store.read("t1")!
    expect(snapshot).toMatchObject({ schema: "killstata_usage_snapshot", version: 1, revision: 1, availability: "available", consumption: { source: "unknown", complete: false, turnId: "u1", turn: NULLS, cumulative: NULLS } })
    expect(JSON.parse(readFileSync(file(root), "utf8"))).toEqual(snapshot)
    expect(changes).toEqual([snapshot])
    expect(lstatSync(file(root)).mode & 0o777).toBe(0o600)
    expect(lstatSync(path.join(root, "usage")).mode & 0o777).toBe(0o700)
    expect(readdirSync(path.join(root, "usage"))).toEqual(["t1.json"])
  })
  test("重复begin不重置；重复context不增revision或重复通知", () => {
    const { root, store, changes, advance } = started()
    expect(store.updateContext("t1", "u1", raw())).toBe(true)
    const bytes = readFileSync(file(root), "utf8"), count = changes.length
    advance(9000)
    expect(store.beginTurn("t1", "u1", timing("u1", { observedAt: 10000 }))).toBe(false)
    expect(store.updateContext("t1", "u1", raw())).toBe(false)
    expect(readFileSync(file(root), "utf8")).toBe(bytes); expect(changes).toHaveLength(count)
  })
  test("missing/null→null，实际present零保留，未知消费不使用context107", () => {
    const { store } = started()
    expect(store.updateContext("t1", "u1", { total: { inputTokens: 17, outputTokens: null }, last: { totalTokens: 0 }, modelContextWindow: null })).toBe(true)
    expect(store.read("t1")!.codexContext).toEqual({ turnId: "u1", total: { ...NULLS, input: 17 }, last: { ...NULLS, total: 0 }, modelContextWindow: null })
    expect(store.read("t1")!.consumption).toEqual({ source: "unknown", turnId: "u1", turn: NULLS, cumulative: NULLS, complete: false })
  })
  test("错误raw字段真拒绝，原文件与快照不变", () => {
    const { root, store, changes } = started(), before = readFileSync(file(root), "utf8")
    for (const invalid of [-1, "17", 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(store.updateContext("t1", "u1", { total: { inputTokens: invalid } })).toBe(false)
      expect(store.updateContext("t1", "u1", { last: { cachedInputTokens: invalid } })).toBe(false)
      expect(store.updateContext("t1", "u1", { modelContextWindow: invalid })).toBe(false)
    }
    for (const invalid of [null, [], "usage", { total: 17 }, { last: [] }, { total: { reasoningOutputTokens: -1 } }]) expect(store.updateContext("t1", "u1", invalid)).toBe(false)
    expect(readFileSync(file(root), "utf8")).toBe(before); expect(changes).toHaveLength(1)
  })
  test("compact重算total不等于input+output仍可保存，2085不成为消费", () => {
    const { store } = started()
    expect(store.updateContext("t1", "u1", { total: { totalTokens: 196, inputTokens: 180, outputTokens: 16 }, last: { totalTokens: 2085, inputTokens: 0, outputTokens: 0 } })).toBe(true)
    expect(store.read("t1")!.codexContext!.last.total).toBe(2085)
    expect(store.read("t1")!.consumption.turn).toEqual(NULLS)
  })
  test("多个线程各自revision，不跨线程累计；返回值不能被外部修改", () => {
    const { store } = started()
    expect(store.beginTurn("t2", "v1", timing("v1"))).toBe(true)
    expect(store.updateContext("t1", "u1", raw())).toBe(true)
    const list = store.list(); expect(list.map((s) => [s.threadId, s.revision])).toEqual([["t1", 2], ["t2", 1]])
    list[0]!.consumption.turn.input = 999
    expect(store.read("t1")!.consumption.turn).toEqual(NULLS)
  })
})

describe("usage snapshot：权威回合与时钟", () => {
  test("新turn后旧context/旧timing与旧observedAt都拒绝", () => {
    const { root, store } = started()
    store.updateContext("t1", "u1", raw())
    expect(store.beginTurn("t1", "u2", timing("u2", { startedAt: 2000, phaseSince: 2000, observedAt: 2000 }))).toBe(true)
    const before = readFileSync(file(root), "utf8")
    expect(store.updateContext("t1", "u1", raw(500))).toBe(false)
    expect(store.updateTiming("t1", timing("u1", { observedAt: 3000 }))).toBe(false)
    expect(store.updateTiming("t1", timing("u2", { observedAt: 1999 }))).toBe(false)
    expect(readFileSync(file(root), "utf8")).toBe(before)
    expect(store.updateContext("t1", "u2", raw(600))).toBe(true)
  })
  test("timing只存来源数值，不按now自行加时间；坏值/倒退拒绝", () => {
    const { store, advance } = started()
    advance(100000)
    expect(store.read("t1")!.timing).toEqual(timing())
    expect(store.updateTiming("t1", timing("u1", { phase: "waiting", phaseSince: 2000, activeMs: 1000, observedAt: 2000 }))).toBe(true)
    expect(store.updateTiming("t1", timing("u1", { activeMs: 999, observedAt: 3000 }))).toBe(false)
    expect(store.updateTiming("t1", timing("u1", { activeMs: -1, observedAt: 3000 }))).toBe(false)
    expect(store.updateTiming("t1", timing("u1", { observedAt: Number.MAX_SAFE_INTEGER + 1 }))).toBe(false)
    expect(store.read("t1")!.timing!.activeMs).toBe(1000)
  })
  test("重启running/waiting仅标unknown并持久revision，不加停机时间", () => {
    for (const phase of ["running", "waiting"] as const) {
      const { root, store } = started()
      store.updateTiming("t1", timing("u1", { phase, activeMs: 1500, waitingMs: 700, observedAt: 4000 }))
      const previous = store.read("t1")!.revision
      const reopened = new UsageStore(root, undefined, () => 1000000)
      const restored = reopened.read("t1")!
      expect(restored.revision).toBe(previous + 1)
      expect(restored.timing).toMatchObject({ turnId: "u1", phase: "unknown", phaseSince: null, activeMs: 1500, waitingMs: 700, observedAt: 1000000 })
      expect(new UsageStore(root, undefined, () => 2000000).read("t1")).toEqual(restored)
      expect(reopened.beginTurn("t1", "u1", timing())).toBe(false)
      expect(JSON.parse(readFileSync(file(root), "utf8"))).toEqual(restored)
    }
  })
  test("已结束记录跨重启不伪造新revision", () => {
    const { root, store } = started()
    store.updateTiming("t1", timing("u1", { phase: "ended", phaseSince: null, activeMs: 1500, observedAt: 2500 }))
    const saved = store.read("t1")!
    expect(new UsageStore(root, undefined, () => 900000).read("t1")).toEqual(saved)
    expect(store.updateTiming("t1", timing("u1", { observedAt: 3000, activeMs: 2000 }))).toBe(false)
  })
  test("context先到仍可接受同turn的第一次权威begin，随后重复不重置", () => {
    const store = new UsageStore(fixture())
    expect(store.updateContext("t1", "u1", raw())).toBe(true)
    expect(store.read("t1")!.timing).toBeNull()
    expect(store.beginTurn("t1", "u1", timing())).toBe(true)
    expect(store.read("t1")!.timing).toEqual(timing())
    expect(store.beginTurn("t1", "u1", timing("u1", { observedAt: 2000 }))).toBe(false)
    expect(store.read("t1")!.codexContext!.last.total).toBe(107)
  })
  test("恢复unknown首次写失败后重试不会被context重新带回running", () => {
    const { root } = started(), dir = path.join(root, "usage")
    const reopened = new UsageStore(root, undefined, () => 500000)
    chmodSync(dir, 0o500)
    try { expect(reopened.read("t1")!.availability).toBe("unavailable") }
    finally { chmodSync(dir, 0o700) }
    expect(reopened.updateContext("t1", "u1", raw())).toBe(true)
    expect(reopened.read("t1")!.timing!.phase).toBe("unknown")
    expect(reopened.read("t1")!.timing!.activeMs).toBe(0)
  })
})

describe("usage snapshot：保留坏历史且不影响研究", () => {
  test("坏JSON/版本/身份/消费伪造不覆盖、不静默变0", () => {
    for (const mutate of [(_: any) => "bad json", (x: any) => ({ ...x, version: 2 }), (x: any) => ({ ...x, threadId: "other" }), (x: any) => ({ ...x, revision: -1 }), (x: any) => ({ ...x, consumption: { ...x.consumption, source: "provider_reported", turn: { ...NULLS, total: 107 } } })]) {
      const { root } = started(), f = file(root), source = JSON.parse(readFileSync(f, "utf8")), bad = mutate(source)
      const bytes = typeof bad === "string" ? bad : JSON.stringify(bad)
      writeFileSync(f, bytes)
      const store = new UsageStore(root)
      expect(store.read("t1")).toMatchObject({ availability: "unavailable", consumption: { source: "unknown", turn: NULLS } })
      expect(store.beginTurn("t1", "u2", timing("u2"))).toBe(false)
      expect(store.updateContext("t1", "u1", raw())).toBe(false)
      expect(readFileSync(f, "utf8")).toBe(bytes)
    }
  })
  test("usage目录symlink与快照symlink拒绝，绝不写入目标", () => {
    const root = fixture(), outside = fixture(); writeFileSync(path.join(outside, "sentinel"), "keep")
    symlinkSync(outside, path.join(root, "usage"))
    const store = new UsageStore(root)
    expect(store.beginTurn("t1", "u1", timing())).toBe(false)
    expect(store.read("t1")!.availability).toBe("unavailable")
    expect(readdirSync(outside)).toEqual(["sentinel"])
    const other = fixture(); mkdirSync(path.join(other, "usage"))
    symlinkSync(path.join(outside, "sentinel"), file(other))
    const linked = new UsageStore(other)
    expect(linked.updateContext("t1", "u1", raw())).toBe(false)
    expect(lstatSync(file(other)).isSymbolicLink()).toBe(true)
    expect(readFileSync(path.join(outside, "sentinel"), "utf8")).toBe("keep")
  })
  test("写失败保留先前文件，返回unavailable且回调，不抛异常", () => {
    const { root, store, changes } = started(), before = readFileSync(file(root), "utf8"), dir = path.join(root, "usage")
    chmodSync(dir, 0o500)
    try {
      expect(() => expect(store.updateContext("t1", "u1", raw())).toBe(false)).not.toThrow()
      expect(readFileSync(file(root), "utf8")).toBe(before)
      expect(store.read("t1")!).toMatchObject({ availability: "unavailable", consumption: { source: "unknown", turn: NULLS } })
      expect(changes.at(-1)!.availability).toBe("unavailable")
      expect(readdirSync(dir)).toEqual(["t1.json"])
    } finally { chmodSync(dir, 0o700) }
  })
  test("非法ID/根symlink/被占用目录不写越界，不抛异常", () => {
    const root = fixture(), store = new UsageStore(root)
    for (const id of ["../escape", "a/b", "", ".", "x".repeat(100), "a\\b"]) { expect(store.beginTurn(id, "u1", timing())).toBe(false); expect(store.read(id)).toBeUndefined() }
    expect(existsSync(path.join(root, "usage"))).toBe(false)
    writeFileSync(path.join(root, "usage"), "original")
    expect(store.updateContext("t1", "u1", raw())).toBe(false)
    expect(readFileSync(path.join(root, "usage"), "utf8")).toBe("original")
    const base = fixture(), link = path.join(base, "link"); symlinkSync(root, link)
    expect(new UsageStore(link).beginTurn("t1", "u1", timing())).toBe(false)
  })
  test("dangling usage symlink不是从未观测，保留链接并报unavailable", () => {
    const root = fixture(), target = path.join(root, "missing-target")
    symlinkSync(target, path.join(root, "usage"))
    const store = new UsageStore(root)
    expect(store.read("t1")!.availability).toBe("unavailable")
    expect(store.beginTurn("t1", "u1", timing())).toBe(false)
    expect(lstatSync(path.join(root, "usage")).isSymbolicLink()).toBe(true)
    expect(existsSync(target)).toBe(false)
  })
  test("目录失效后list仍把已知线程投影为unavailable而不是悄悄消失", () => {
    const { root, store } = started()
    renameSync(path.join(root, "usage"), path.join(root, "usage-backup"))
    writeFileSync(path.join(root, "usage"), "blocked")
    expect(store.list()).toHaveLength(1)
    expect(store.list()[0]!).toMatchObject({ threadId: "t1", availability: "unavailable" })
    expect(JSON.parse(readFileSync(path.join(root, "usage-backup/t1.json"), "utf8")).revision).toBe(1)
  })
  test("订阅者异常不影响已持久化状态", () => {
    const root = fixture(), store = new UsageStore(root, () => { throw Error("subscriber failed") })
    expect(() => expect(store.beginTurn("t1", "u1", timing())).toBe(true)).not.toThrow()
    expect(JSON.parse(readFileSync(file(root), "utf8")).revision).toBe(1)
  })
  test("多回合遥测保留历史回合耗时、token 与 reasoningTokens 并在损坏 turns 时拒绝伪造", () => {
    const { root, store } = started()
    expect(store.updateTiming("t1", timing("u1", { phase: "ended", phaseSince: null, activeMs: 1200, waitingMs: 300, observedAt: 2500 }))).toBe(true)
    expect(store.beginTurn("t1", "u2", timing("u2", { startedAt: 3000, phaseSince: 3000, activeMs: 0, waitingMs: 0, observedAt: 3000 }))).toBe(true)
    expect(store.updateTiming("t1", timing("u2", { phase: "ended", phaseSince: null, activeMs: 850, waitingMs: 0, observedAt: 3850 }))).toBe(true)
    const snap = store.read("t1")!
    expect(snap.turns).toHaveLength(2)
    expect(snap.turns![0]).toMatchObject({ turnId: "u1", phase: "ended", elapsedMs: 1200, activeMs: 1200, waitingMs: 300 })
    expect(snap.turns![1]).toMatchObject({ turnId: "u2", phase: "ended", elapsedMs: 850, activeMs: 850, waitingMs: 0 })
    expect(store.readTurnTelemetry("t1").u1?.elapsedMs).toBe(1200)
    expect(store.readTurnTelemetry("t1").u2?.elapsedMs).toBe(850)

    const disk = JSON.parse(readFileSync(file(root), "utf8"))
    disk.turns[0].source = "unknown"
    disk.turns[0].totalTokens = 999
    writeFileSync(file(root), JSON.stringify(disk))
    expect(new UsageStore(root).read("t1")!.availability).toBe("unavailable")
  })
  test("reconcileTurns 在降级为 unknown 或 reasoningTokens=null 时清除旧 reasoningTokens，不损坏快照", () => {
    const { root, store } = started()
    const meta1 = {
      requestId: "req-1",
      threadId: "t1",
      turnId: "u1",
      model: "deepseek-reasoner",
      endpointId: "endpoint:" + "a".repeat(64),
      inputBytes: 120,
      maxOutputTokens: 4096,
      startedAt: 1100,
    }
    expect(store.requestStarted(meta1)).toBe(true)
    expect(store.requestFinished(meta1, {
      outcome: "completed",
      rawUsage: {
        prompt_tokens: 100,
        completion_tokens: 40,
        total_tokens: 140,
        completion_tokens_details: { reasoning_tokens: 25 },
      },
    })).toBe(true)
    const afterReasoning = store.read("t1")!
    expect(afterReasoning.turns?.[0]?.reasoningTokens).toBe(25)
    expect(afterReasoning.turns?.[0]?.source).toBe("provider_reported")

    // 同回合出现第二个未知用量请求：turnTelemetry 保留已结算下界并标 partial=true，严格 consumption 降为 unknown
    const meta2 = { ...meta1, requestId: "req-2", startedAt: 1200 }
    expect(store.requestStarted(meta2)).toBe(true)
    expect(store.requestFinished(meta2, { outcome: "unknown", reason: "stream_error" })).toBe(true)
    const afterPartial = store.read("t1")!
    expect(afterPartial.availability).toBe("available")
    expect(afterPartial.consumption.complete).toBe(false)
    expect(afterPartial.turns?.[0]?.source).toBe("provider_reported")
    expect(afterPartial.turns?.[0]?.partial).toBe(true)

    // 标记覆盖缺口导致降级为 unknown：不得保留旧数字 reasoningTokens 或 partial
    expect(store.markCoverageGap("t1")).toBe(true)
    const afterUnknown = store.read("t1")!
    expect(afterUnknown.availability).toBe("available")
    expect(afterUnknown.turns?.[0]?.source).toBe("unknown")
    expect(afterUnknown.turns?.[0]?.reasoningTokens).toBeUndefined()
    expect(afterUnknown.turns?.[0]?.partial).toBeUndefined()

    // 重新从磁盘加载必须保持 available，不得因残留 reasoningTokens 损坏
    const reloaded = new UsageStore(root).read("t1")!
    expect(reloaded.availability).toBe("available")
    expect(reloaded.turns?.[0]?.source).toBe("unknown")
    expect(reloaded.turns?.[0]?.reasoningTokens).toBeUndefined()
    expect(reloaded.turns?.[0]?.partial).toBeUndefined()
  })
})
