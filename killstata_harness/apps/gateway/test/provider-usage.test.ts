import { describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { UpstreamRequestMeta, UpstreamTerminal } from "../../../packages/model-adapter/src/accounting"
import type { UsageTiming } from "../../../packages/contract/src"
import { UsageStore } from "../src/usage"

const ROOT = path.resolve(import.meta.dir, "../../.."), NULLS = { input: null, output: null, total: null, cachedInput: null }
const timing = (turnId = "u1"): UsageTiming => ({ turnId, phase: "running", startedAt: 1000, phaseSince: 1000, activeMs: 0, waitingMs: 0, observedAt: 1000 })
const meta = (requestId = "r1", turnId = "u1"): UpstreamRequestMeta => ({ requestId, threadId: "t1", turnId, model: "synthetic-model-not-persisted", endpointId: "endpoint:" + "a".repeat(64), inputBytes: 100, maxOutputTokens: 1000, startedAt: 1000 })
const completed = (rawUsage: unknown = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_cache_hit_tokens: 80, completion_tokens_details: { reasoning_tokens: 5 } }): UpstreamTerminal => ({ outcome: "completed", rawUsage })
function fixture(fresh = true) {
  const root = mkdtempSync(path.join(ROOT, ".cache/provider-usage-test-")), store = new UsageStore(root)
  if (fresh) expect(store.registerFreshThread("t1")).toBe(true)
  expect(store.beginTurn("t1", "u1", timing())).toBe(true)
  return { root, store, snapshot: path.join(root, "usage/t1.json"), journal: path.join(root, "usage/t1.provider.jsonl") }
}
const report = (store: UsageStore, request = meta(), terminal = completed()) => { expect(store.requestStarted(request)).toBe(true); expect(store.requestFinished(request, terminal)).toBe(true) }

describe("普通研究raw消费事实", () => {
  test("100+20只计120，cache/reason是子项；仅合法终态成为已报消费", () => {
    const f = fixture()
    expect(f.store.requestStarted(meta())).toBe(true)
    expect(f.store.read("t1")!.consumption).toMatchObject({ source: "unknown", turn: NULLS, complete: false })
    expect(f.store.requestFinished(meta(), completed())).toBe(true)
    expect(f.store.read("t1")!.consumption).toEqual({ source: "provider_reported", turnId: "u1", turn: { input: 100, output: 20, total: 120, cachedInput: 80 }, cumulative: { input: 100, output: 20, total: 120, cachedInput: 80 }, complete: true })
    const bytes = readFileSync(f.journal, "utf8")
    expect(bytes).not.toContain("synthetic-model-not-persisted"); expect(bytes).not.toContain("prompt_tokens")
  })
  test("多个请求聚合，任一cache缺失只令cache未知；incomplete仍按合法报数计", () => {
    const { store } = fixture(); report(store)
    report(store, meta("r2"), { ...completed({ prompt_tokens: 10, completion_tokens: 5 }), outcome: "incomplete" })
    expect(store.read("t1")!.consumption).toMatchObject({ source: "provider_reported", turn: { input: 110, output: 25, total: 135, cachedInput: null }, cumulative: { total: 135, cachedInput: null }, complete: true })
  })
  test("重复start/finish不倍增、不增revision；冲突后不能用原报告恢复已知", () => {
    const { store } = fixture(); report(store)
    const previous = store.read("t1")!
    expect(store.requestStarted(meta())).toBe(false); expect(store.requestFinished(meta(), completed())).toBe(false)
    expect(store.read("t1")).toEqual(previous)
    expect(store.requestFinished(meta(), completed({ prompt_tokens: 101, completion_tokens: 20 }))).toBe(true)
    expect(store.read("t1")!.consumption).toMatchObject({ source: "unknown", turn: NULLS, cumulative: NULLS, complete: false })
    store.requestFinished(meta(), completed())
    expect(store.read("t1")!.consumption.turn).toEqual(NULLS)
  })
  test("partial/坏usage/stream未知均不补0，错误reason正文不进入journal", () => {
    for (const terminal of [completed({ prompt_tokens: 100 }), completed({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 999 }), { outcome: "unknown", rawUsage: completed().rawUsage, reason: "sensitive-should-not-write" } as UpstreamTerminal]) {
      const f = fixture(); report(f.store, meta(), terminal)
      expect(f.store.read("t1")!.consumption).toMatchObject({ source: "unknown", turn: NULLS, complete: false })
      expect(readFileSync(f.journal, "utf8")).not.toContain("sensitive-should-not-write")
    }
  })
  test("重启pending持久变unknown，不把停机当免费，也不接受迟到finish补已知", () => {
    const f = fixture(); report(f.store); expect(f.store.requestStarted(meta("r2"))).toBe(true)
    expect(f.store.read("t1")!.consumption.turn).toEqual(NULLS)
    const reopened = new UsageStore(f.root)
    expect(reopened.read("t1")!.consumption).toMatchObject({ source: "unknown", turn: NULLS, cumulative: NULLS, complete: false })
    reopened.requestFinished(meta("r2"), completed())
    expect(reopened.read("t1")!.consumption.turn).toEqual(NULLS)
    expect(readFileSync(f.journal, "utf8")).toContain("unknown")
  })
  test("legacy本轮可知但历史累计未知，不能事后注册fresh洗掉历史缺口", () => {
    const { store } = fixture(false); report(store)
    expect(store.read("t1")!.consumption).toMatchObject({ source: "provider_reported", turn: { total: 120 }, cumulative: NULLS, complete: false })
    expect(store.registerFreshThread("t1")).toBe(false)
    expect(store.read("t1")!.consumption.cumulative).toEqual(NULLS)
  })
  test("旧turn晚finish只补累计，不改Core当前turn；context/timing/new turn不擦累计", () => {
    const { store } = fixture(); expect(store.requestStarted(meta())).toBe(true)
    expect(store.beginTurn("t1", "u2", timing("u2"))).toBe(true)
    report(store, meta("r2", "u2"), completed({ prompt_tokens: 20, completion_tokens: 10 }))
    expect(store.read("t1")!.consumption).toMatchObject({ turnId: "u2", turn: { total: 30 }, cumulative: NULLS })
    expect(store.requestFinished(meta(), completed())).toBe(true)
    expect(store.read("t1")!.consumption).toMatchObject({ turnId: "u2", turn: { total: 30 }, cumulative: { total: 150 } })
    store.updateContext("t1", "u2", { total: { totalTokens: 999 }, last: {} })
    store.updateTiming("t1", { ...timing("u2"), observedAt: 1100, activeMs: 100 })
    expect(store.read("t1")!.consumption.cumulative.total).toBe(150)
    store.beginTurn("t1", "u3", timing("u3"))
    expect(store.read("t1")!.consumption).toMatchObject({ turnId: "u3", cumulative: { total: 150 } })
  })
  test("finish没有start拒绝，null归属不生成记录；meta冲突标unknown", () => {
    const f = fixture(), before = readFileSync(f.snapshot, "utf8")
    expect(f.store.requestFinished(meta(), completed())).toBe(false)
    expect(readFileSync(f.snapshot, "utf8")).toBe(before)
    expect(f.store.requestStarted({ ...meta(), threadId: null })).toBe(false)
    expect(f.store.requestStarted({ ...meta(), turnId: null })).toBe(false)
    expect(f.store.requestStarted(meta())).toBe(true)
    expect(f.store.requestStarted({ ...meta(), maxOutputTokens: 999 })).toBe(true)
    f.store.requestFinished(meta(), completed())
    expect(f.store.read("t1")!.consumption.turn).toEqual(NULLS)
  })
  test("raw先于Core begin不能自行选择当前turn；Core到达后投影正确", () => {
    const root = mkdtempSync(path.join(ROOT, ".cache/provider-usage-order-")), store = new UsageStore(root)
    expect(store.registerFreshThread("t1")).toBe(true); report(store)
    expect(store.read("t1")!.consumption).toMatchObject({ turnId: null, turn: NULLS, cumulative: { total: 120 } })
    expect(store.beginTurn("t1", "u1", timing())).toBe(true)
    expect(store.read("t1")!.consumption).toMatchObject({ turnId: "u1", turn: { total: 120 }, cumulative: { total: 120 } })
  })
  test("Core fork成功前继承context先到，不使新thread变成legacy，保留context", () => {
    const root = mkdtempSync(path.join(ROOT, ".cache/provider-usage-fork-context-")), store = new UsageStore(root)
    expect(store.updateContext("t1", "inherited-turn", { total: { inputTokens: 999, outputTokens: 1, totalTokens: 1000 }, last: {} })).toBe(true)
    const inherited = store.read("t1")!
    expect(store.registerFreshThread("t1")).toBe(true)
    expect(store.read("t1")!.codexContext).toEqual(inherited.codexContext)
    expect(store.read("t1")!.revision).toBeGreaterThan(inherited.revision)
    store.beginTurn("t1", "u1", timing())
    report(store, meta(), completed({ prompt_tokens: 10, completion_tokens: 4 }))
    expect(store.read("t1")!.consumption).toMatchObject({ complete: true, turn: { total: 14 }, cumulative: { total: 14 } })
    expect(store.read("t1")!.codexContext!.total.total).toBe(1000)
  })
  test("fresh不提升已有Core/raw/gap或坏历史，也不接受无context既存快照", () => {
    for (const kind of ["core", "raw", "gap", "broken", "empty"]) {
      const root = mkdtempSync(path.join(ROOT, ".cache/provider-usage-register-")), store = new UsageStore(root)
      if (kind === "raw" || kind === "gap") store.updateContext("t1", "inherited-turn", { total: {}, last: {} })
      if (kind === "core") store.beginTurn("t1", "u1", timing())
      if (kind === "raw") store.requestStarted(meta())
      if (kind === "gap") store.markCoverageGap("t1")
      if (kind === "broken" || kind === "empty") {
        store.updateContext("t1", "inherited-turn", { total: {}, last: {} })
        const file = path.join(root, "usage/t1.json"), saved = JSON.parse(readFileSync(file, "utf8"))
        writeFileSync(file, kind === "broken" ? "bad-json" : JSON.stringify({ ...saved, codexContext: null }))
      }
      expect(store.registerFreshThread("t1")).toBe(false)
    }
  })
  test("错thread的finish不填另一个thread，也不消费原request的完成权", () => {
    const { store } = fixture()
    store.registerFreshThread("t2"); store.beginTurn("t2", "v1", timing("v1"))
    expect(store.requestStarted(meta())).toBe(true)
    expect(store.requestFinished({ ...meta(), threadId: "t2", turnId: "v1" }, completed())).toBe(false)
    expect(store.read("t2")!.consumption).toMatchObject({ source: "unknown", cumulative: NULLS })
    expect(store.requestFinished(meta(), completed())).toBe(true)
    expect(store.read("t1")!.consumption.cumulative.total).toBe(120)
    report(store, { ...meta("r2", "v1"), threadId: "t2" }, completed({ prompt_tokens: 10, completion_tokens: 5 }))
    expect(store.read("t2")!.consumption.cumulative.total).toBe(15)
    expect(store.read("t1")!.consumption.cumulative.total).toBe(120)
  })
  test("coverage gap不可被重启、新turn或后续known报告洗掉，但保留计时", () => {
    const f = fixture(); report(f.store)
    const previousTiming = f.store.read("t1")!.timing
    expect(f.store.markCoverageGap("t1")).toBe(true)
    const lost = f.store.read("t1")!
    expect(lost.consumption).toMatchObject({ source: "unknown", turn: NULLS, cumulative: NULLS, complete: false })
    expect(lost.timing).toEqual(previousTiming)
    expect(f.store.markCoverageGap("t1")).toBe(false)
    expect(f.store.read("t1")!.revision).toBe(lost.revision)
    const reopened = new UsageStore(f.root)
    reopened.beginTurn("t1", "u2", timing("u2")); report(reopened, meta("r2", "u2"))
    reopened.updateTiming("t1", { ...timing("u2"), phase: "waiting", activeMs: 50, observedAt: 1050, phaseSince: 1050 })
    expect(reopened.read("t1")!.consumption).toMatchObject({ source: "unknown", turn: NULLS, cumulative: NULLS, complete: false })
    expect(reopened.read("t1")!.timing).toMatchObject({ phase: "waiting", activeMs: 50 })
    reopened.registerFreshThread("t8"); reopened.beginTurn("t8", "u8", timing("u8"))
    report(reopened, { ...meta("r8", "u8"), threadId: "t8" }, completed({ prompt_tokens: 5, completion_tokens: 3 }))
    expect(reopened.read("t8")!.consumption).toMatchObject({ source: "provider_reported", cumulative: { total: 8 }, complete: true })
  })
})

describe("raw历史文件边界", () => {
  test("真实不可写目录保留journal和snapshot原字节，只返回unavailable", () => {
    const f = fixture(); report(f.store)
    const original = readFileSync(f.snapshot), journal = readFileSync(f.journal), directory = path.join(f.root, "usage")
    chmodSync(directory, 0o500)
    try {
      expect(() => expect(f.store.requestStarted(meta("r2"))).toBe(false)).not.toThrow()
      expect(f.store.read("t1")!.availability).toBe("unavailable")
      expect(readFileSync(f.snapshot)).toEqual(original); expect(readFileSync(f.journal)).toEqual(journal)
    } finally { chmodSync(directory, 0o700) }
  })
  test("gap append不可写时unavailable，两个原文件均不改变", () => {
    const f = fixture(); report(f.store)
    const snapshot = readFileSync(f.snapshot), journal = readFileSync(f.journal), directory = path.join(f.root, "usage")
    chmodSync(directory, 0o500)
    try {
      expect(f.store.markCoverageGap("t1")).toBe(false)
      expect(f.store.read("t1")!.availability).toBe("unavailable")
      expect(readFileSync(f.snapshot)).toEqual(snapshot); expect(readFileSync(f.journal)).toEqual(journal)
    } finally { chmodSync(directory, 0o700) }
  })
  test("坏行/未知版本/超限/符号链接不跳过补0，保留原文件", () => {
    for (const kind of ["line", "version", "size", "symlink"]) {
      const f = fixture(); report(f.store)
      let original: string
      if (kind === "line") original = readFileSync(f.journal, "utf8") + "bad-json\n"
      else if (kind === "version") original = readFileSync(f.journal, "utf8").replace('"version":1', '"version":999')
      else if (kind === "size") original = "x".repeat(16 * 1024 * 1024 + 1)
      else { original = "outside"; const outside = path.join(f.root, "outside"); writeFileSync(outside, original); const moved = f.journal + ".old"; renameSync(f.journal, moved); symlinkSync(outside, f.journal) }
      if (kind !== "symlink") writeFileSync(f.journal, original)
      const reopened = new UsageStore(f.root)
      expect(reopened.read("t1")!.availability).toBe("unavailable")
      expect(readFileSync(f.journal, "utf8")).toBe(original)
    }
  })
  test("读后文件被同字节新inode替换时不追加到替代文件", () => {
    const f = fixture(); f.store.requestStarted(meta())
    const original = readFileSync(f.journal), saved = f.journal + ".saved"; let replaced = false
    const raw = { get prompt_tokens() { if (!replaced) { replaced = true; renameSync(f.journal, saved); writeFileSync(f.journal, original) } return 100 }, completion_tokens: 20 }
    expect(f.store.requestFinished(meta(), completed(raw))).toBe(false)
    expect(f.store.read("t1")!.availability).toBe("unavailable")
    expect(readFileSync(f.journal)).toEqual(original); expect(readFileSync(saved)).toEqual(original)
  })
  test("坏raw文件反复读取不泄漏FD，原bytes保留", () => {
    const f = fixture(); report(f.store); writeFileSync(f.journal, "bad-json\n")
    const store = new UsageStore(f.root); store.read("t1")
    const before = readdirSync("/dev/fd").length
    for (let i = 0; i < 30; i++) expect(store.read("t1")!.availability).toBe("unavailable")
    expect(readdirSync("/dev/fd").length).toBeLessThanOrEqual(before)
    expect(readFileSync(f.journal, "utf8")).toBe("bad-json\n")
  })
  test("中断回合 turnTelemetry 返回已确认下界并标 partial=true，严格 consumption 口径保持 unknown/complete=false", () => {
    const f = fixture()
    // 2 次已完成请求（合计 12,000 tokens）+ 1 次被停止中断的 unknown 请求
    const m1 = meta("req-1", "u1")
    const m2 = meta("req-2", "u1")
    const m3 = meta("req-3", "u1")
    expect(f.store.requestStarted(m1)).toBe(true)
    expect(f.store.requestFinished(m1, completed({ prompt_tokens: 5000, completion_tokens: 1000 }))).toBe(true)
    expect(f.store.requestStarted(m2)).toBe(true)
    expect(f.store.requestFinished(m2, completed({ prompt_tokens: 4500, completion_tokens: 1500 }))).toBe(true)
    expect(f.store.requestStarted(m3)).toBe(true)
    expect(f.store.requestFinished(m3, { outcome: "unknown", reason: "client_aborted" })).toBe(true)
    f.store.updateTiming("t1", { turnId: "u1", phase: "ended", startedAt: 1000, phaseSince: 5000, activeMs: 4000, waitingMs: 0, observedAt: 5000 })

    const snap = f.store.read("t1")!
    expect(snap.consumption.complete).toBe(false)
    expect(snap.consumption.turn.total).toBeNull()
    const tel = f.store.readTurnTelemetry("t1")["u1"]!
    expect(tel.source).toBe("provider_reported")
    expect(tel.totalTokens).toBe(12000)
    expect(tel.inputTokens).toBe(9500)
    expect(tel.outputTokens).toBe(2500)
    expect(tel.partial).toBe(true)
  })
})
