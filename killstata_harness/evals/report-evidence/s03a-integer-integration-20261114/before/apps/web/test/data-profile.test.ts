import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { DataProfile, DataProfileResponse } from "../../../packages/contract/src"
import fixtures from "./fixtures/data-profile.json"
import { setDemoReadOnly } from "../src/api"

const full = fixtures.full as DataProfile, sample = fixtures.sample as DataProfile
const originalFetch = globalThis.fetch, originalTimeout = globalThis.setTimeout, originalClear = globalThis.clearTimeout
afterEach(() => { globalThis.fetch = originalFetch; globalThis.setTimeout = originalTimeout; globalThis.clearTimeout = originalClear; setDemoReadOnly(false) })
const ready = (profile = full, jobId = "job-1"): Extract<DataProfileResponse, { status: "ready" }> => ({ schema: "killstata_data_profile_response", version: 1, jobId,
  binding: { workspaceId: "w", inputName: "panel.csv", inputSHA256: profile.inputSHA256, confirmationSHA256: null, calculatorFingerprint: "c".repeat(64), readSpecHash: profile.readSpecHash }, status: "ready", profile })
const pending = (): DataProfileResponse => { const r = ready(); return { schema: r.schema, version: r.version, jobId: r.jobId, binding: { ...r.binding, readSpecHash: null }, status: "pending" } }
const flush = async () => { await Promise.resolve(); await new Promise<void>(resolve => originalTimeout(resolve, 0)) }
async function feature() {
  expect(existsSync(path.resolve(import.meta.dir, "../src/components/DataProfile.tsx")), "DataProfile card is missing").toBe(true)
  expect(existsSync(path.resolve(import.meta.dir, "../src/data-profile.ts")), "profile request lifecycle is missing").toBe(true)
  return { view: await import("../src/components/DataProfile"), request: await import("../src/data-profile") }
}
function fakeTimers() {
  const queued = new Map<number, () => void>(), delays: number[] = []; let serial = 0
  globalThis.setTimeout = ((f: () => void, ms: number) => { delays.push(ms); const id = ++serial; queued.set(id, f); return id }) as any
  globalThis.clearTimeout = ((id: number) => queued.delete(id)) as any
  return { queued, delays, run() { const first = queued.entries().next().value; expect(first).toBeDefined(); queued.delete(first![0]); first![1]() } }
}

test("full与sample卡保留实际统计范围、候选键边界及来源未知", async () => {
  const { view } = await feature()
  const html = renderToStaticMarkup(createElement(view.DataProfileView, { state: { kind: "ready", response: ready() } }))
  expect(html).toContain("48 行"); expect(html).toContain("3 列"); expect(html).toContain("全量统计")
  expect(html).toContain("来源尚未独立核对"); expect(html).toContain("读取方式未由你确认")
  expect(html).toContain("全表值唯一"); expect(html).toContain("变量含义和单位仍待确认")
  const sampled = renderToStaticMarkup(createElement(view.DataProfileView, { state: { kind: "ready", response: ready(sample) } }))
  expect(sampled).toContain("抽样统计"); expect(sampled).toContain("10 / 48 行")
  expect(sampled).toContain("仅抽样，未确认全表唯一"); expect(sampled).not.toContain("全表值唯一")
  expect(sampled).toContain("读取诊断（全表）")
})

test("视图显示数值分布与保留前导零，null不补0，原文转义与路径卫生", async () => {
  const { view } = await feature(), profile = structuredClone(full)
  const col = profile.columns.find(c => c.numeric)!
  col.name = '<img src=x onerror="leak()">'; col.numeric!.std = null
  profile.readDiagnostics.warnings = ["/Users/test/.killstata-harness/workspaces/11111111-1111-1111-1111-111111111111/inputs/source.csv"]
  const html = renderToStaticMarkup(createElement(view.DataProfileView, { state: { kind: "ready", response: ready(profile) } }))
  expect(html).toContain("保留前导零"); expect(html).toContain("中位数"); expect(html).toContain("标准差")
  expect(html).toContain("未知"); expect(html).toContain("&lt;img"); expect(html).not.toContain('<img src="x"')
  expect(html).not.toContain("/Users/test/"); expect(html).toContain("输入目录/source.csv")
  expect(profile.columns.find(c => c.numeric)!.numeric!.std).toBeNull()
})

test("静态状态可供Gallery复用且不发请求，失败与待确认动作不同", async () => {
  const { view } = await feature(); let calls = 0
  globalThis.fetch = (async () => { calls++; throw Error("static view fetched") }) as unknown as typeof fetch
  for (const [state, text] of [[{ kind: "pending" }, "正在生成数据画像"], [{ kind: "failed", message: "生成超时" }, "生成超时"],
    [{ kind: "needs_confirmation" }, "先确认读取方式"], [{ kind: "unsupported" }, "暂不支持"], [{ kind: "demo" }, "录制演示"]] as const) {
    const html = renderToStaticMarkup(createElement(view.DataProfileView, { state: state as any, onRetry() {}, onConfirm() {} }))
    expect(html).toContain(text)
    if (state.kind === "needs_confirmation") expect(html).toContain("确认读取方式")
  }
  expect(calls).toBe(0)
})

test("每次新打开先refresh，pending串行按同job轮询，ready不再轮询", async () => {
  const { request } = await feature(), timers = fakeTimers(), calls: { url: URL; signal?: AbortSignal | null }[] = [], seen: string[] = [], errors: unknown[] = []
  const replies = [pending(), ready()]
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => { calls.push({ url: new URL(String(input), "http://localhost"), signal: init?.signal }); return Response.json(replies.shift()) }) as unknown as typeof fetch
  const cancel = request.watchDataProfile({ workspaceId: "w", inputName: "panel.csv", isCurrent: () => true, onResponse: r => seen.push(r.status), onError: e => errors.push(e) })
  await flush()
  expect(calls.length).toBe(1); expect(calls[0]!.url.searchParams.get("refresh")).toBe("1")
  expect(timers.queued.size).toBe(1); expect(timers.delays).toEqual([1000])
  timers.run(); await flush()
  expect(calls[1]!.url.searchParams.get("jobId")).toBe("job-1"); expect(calls[1]!.url.searchParams.has("refresh")).toBe(false)
  expect(seen).toEqual(["pending", "ready"]); expect(errors).toEqual([]); expect(timers.queued.size).toBe(0)
  cancel(); expect(calls[0]!.signal?.aborted).toBe(true)
})

test("切列重用当前job且独立编码列名，不重新计算", async () => {
  const { request } = await feature(); const urls: URL[] = []
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => { urls.push(new URL(String(input), "http://localhost")); return Response.json(ready()) }) as unknown as typeof fetch
  const cancel = request.watchDataProfile({ workspaceId: "w", inputName: "panel.csv", jobId: "job-1", columns: ["收入,元"], isCurrent: () => true, onResponse() {}, onError() {} })
  await flush(); expect(urls[0]!.searchParams.get("jobId")).toBe("job-1"); expect(urls[0]!.searchParams.has("refresh")).toBe(false)
  expect(urls[0]!.searchParams.getAll("column")).toEqual(["收入,元"]); cancel()
})

test("关闭或代次变化后迟到结果不能提交，取消信号不代表后端已停止", async () => {
  const { request } = await feature(); const seen: unknown[] = [], errors: unknown[] = []; let resolve!: (r: Response) => void, signal: AbortSignal | null | undefined
  globalThis.fetch = ((_: Parameters<typeof fetch>[0], init?: RequestInit) => { signal = init?.signal; return new Promise<Response>(r => resolve = r) }) as unknown as typeof fetch
  const cancel = request.watchDataProfile({ workspaceId: "w", inputName: "panel.csv", isCurrent: () => true, onResponse: r => seen.push(r), onError: e => errors.push(e) })
  cancel(); resolve(Response.json(ready())); await flush()
  expect(signal?.aborted).toBe(true); expect(seen).toEqual([]); expect(errors).toEqual([])
  let current = true
  const cancel2 = request.watchDataProfile({ workspaceId: "w", inputName: "panel.csv", isCurrent: () => current, onResponse: r => seen.push(r), onError: e => errors.push(e) })
  current = false; resolve(Response.json(ready())); await flush()
  expect(seen).toEqual([]); expect(errors).toEqual([]); cancel2()
})

test("pending后文件代次已换时不再发下一次poll", async () => {
  const { request } = await feature(), timers = fakeTimers(); let current = true, calls = 0
  globalThis.fetch = (async () => { calls++; return Response.json(pending()) }) as unknown as typeof fetch
  const cancel = request.watchDataProfile({ workspaceId: "w", inputName: "panel.csv", isCurrent: () => current, onResponse() {}, onError() {} })
  await flush(); current = false; timers.run(); await flush()
  expect(calls).toBe(1); expect(timers.queued.size).toBe(0); cancel()
})

test("错workspace/name/job/source/readSpec及sample冒充full均拒绝ready", async () => {
  const { request } = await feature()
  const mutations = [
    (r: any) => r.binding.workspaceId = "other", (r: any) => r.binding.inputName = "other.csv",
    (r: any) => r.jobId = "other-job", (r: any) => r.binding.inputSHA256 = "e".repeat(64),
    (r: any) => r.binding.readSpecHash = "e".repeat(64), (r: any) => r.profile = null,
    (r: any) => r.profile.scope.observedRows = 1, (r: any) => r.profile.evidence.sourceAuthentication = "verified",
  ]
  for (const mutate of mutations) {
    const r: any = structuredClone(ready()); mutate(r); const seen: unknown[] = [], errors: unknown[] = []
    globalThis.fetch = (async () => Response.json(r)) as unknown as typeof fetch
    const cancel = request.watchDataProfile({ workspaceId: "w", inputName: "panel.csv", jobId: "job-1", isCurrent: () => true, onResponse: r => seen.push(r), onError: e => errors.push(e) })
    await flush(); expect(seen.length).toBe(0); expect(errors.length).toBe(1); cancel()
  }
})

test("409、failed与坏JSON均停止，不自动重试或遗留timer", async () => {
  const { request } = await feature(), timers = fakeTimers(); let calls = 0
  const failures = [Response.json({ error: "先确认读取方式", code: "inputs_unconfirmed" }, { status: 409 }), new Response("not json")]
  for (const response of failures) {
    const seen: unknown[] = [], errors: any[] = []
    globalThis.fetch = (async () => { calls++; return response }) as unknown as typeof fetch
    const cancel = request.watchDataProfile({ workspaceId: "w", inputName: "panel.csv", isCurrent: () => true, onResponse: r => seen.push(r), onError: e => errors.push(e) })
    await flush(); expect(seen).toEqual([]); expect(errors.length).toBe(1); expect(timers.queued.size).toBe(0); cancel()
  }
  const failed: any = pending(); failed.status = "failed"; failed.code = "profile_timeout"; failed.message = "生成超时"
  const seen: string[] = []
  globalThis.fetch = (async () => { calls++; return Response.json(failed) }) as unknown as typeof fetch
  const cancel = request.watchDataProfile({ workspaceId: "w", inputName: "panel.csv", isCurrent: () => true, onResponse: r => seen.push(r.status), onError() {} })
  await flush(); expect(seen).toEqual(["failed"]); expect(calls).toBe(3); expect(timers.queued.size).toBe(0); cancel()
})

test("演示及非当前请求保持零fetch", async () => {
  const { request } = await feature(); let calls = 0
  globalThis.fetch = (async () => { calls++; return Response.json(ready()) }) as unknown as typeof fetch
  setDemoReadOnly(true)
  const cancel = request.watchDataProfile({ workspaceId: "w", inputName: "panel.csv", isCurrent: () => true, onResponse() {}, onError() {} })
  await flush(); cancel(); expect(calls).toBe(0)
  setDemoReadOnly(false)
  const cancel2 = request.watchDataProfile({ workspaceId: "w", inputName: "panel.csv", isCurrent: () => false, onResponse() {}, onError() {} })
  await flush(); cancel2(); expect(calls).toBe(0)
})

test("抽样视图即使收到错误全表唯一标签也不提升证明", async () => {
  const { view } = await feature(), p = structuredClone(sample)
  for (const key of p.keyCandidates) key.fullTableUnique = true
  const html = renderToStaticMarkup(createElement(view.DataProfileView, { state: { kind: "ready", response: ready(p) } }))
  expect(html).not.toContain("全表值唯一"); expect(html).toContain("仅抽样，未确认全表唯一")
})

test("会使视图崩溃的嵌套字段及sample伪全表标签在ready前拒绝", async () => {
  const { request } = await feature()
  for (const mutate of [
    (r: any) => r.profile.columns[0].topValues = {},
    (r: any) => r.profile.keyCandidates[0].columns = "unit_id",
    (r: any) => { r.profile.readDiagnostics.warnings = ["warning"]; r.profile.readDiagnostics.warningSummary = null },
    (r: any) => { r.profile.scope = structuredClone(sample.scope); for (const k of r.profile.keyCandidates) k.fullTableUnique = true },
  ]) {
    const r: any = structuredClone(ready()); mutate(r); const seen: unknown[] = [], errors: unknown[] = []
    globalThis.fetch = (async () => Response.json(r)) as unknown as typeof fetch
    const cancel = request.watchDataProfile({ workspaceId: "w", inputName: "panel.csv", isCurrent: () => true, onResponse: r => seen.push(r), onError: e => errors.push(e) })
    await flush(); expect(seen).toEqual([]); expect(errors.length).toBe(1); cancel()
  }
})

test("合法安全整数行数、年份和取值完整显示，不按连续数值精度合并", async () => {
  const { view } = await feature(), profile = structuredClone(sample)
  profile.table.rows = 1_000_001; profile.scope.populationRows = 1_000_001; profile.readDiagnostics.fullReadRows = 1_000_001
  const col = profile.columns.find(c => c.numeric)!
  col.topValues = [{ type: "number", value: 1_000_000, count: 1, truncated: false }, { type: "number", value: 1_000_001, count: 1, truncated: false }]
  const html = renderToStaticMarkup(createElement(view.DataProfileView, { state: { kind: "ready", response: ready(profile) } }))
  expect(html).toContain("1,000,001 行 ×"); expect(html).toContain("10 / 1,000,001 行")
  expect(html).toContain("1,000,000"); expect(html).toContain("1,000,001")
})

test("读取人确认和全读行数须与后端绑定相符，矛盾ready拒绝", async () => {
  const { request } = await feature()
  for (const mutate of [
    (r: any) => r.profile.readDiagnostics.confirmedByUser = true,
    (r: any) => r.binding.confirmationSHA256 = "d".repeat(64),
    (r: any) => r.profile.readDiagnostics.fullReadRows++,
  ]) {
    const r: any = structuredClone(ready()); mutate(r); const seen: unknown[] = [], errors: unknown[] = []
    globalThis.fetch = (async () => Response.json(r)) as unknown as typeof fetch
    const cancel = request.watchDataProfile({ workspaceId: "w", inputName: "panel.csv", isCurrent: () => true, onResponse: value => seen.push(value), onError: error => errors.push(error) })
    await flush(); expect(seen).toEqual([]); expect(errors.length).toBe(1); cancel()
  }
})
