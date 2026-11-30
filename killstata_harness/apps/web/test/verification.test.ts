import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { VERIFICATION_CHECKS, type VerificationCandidate, type VerificationRecord, type VerificationSummary } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"

const originalFetch = globalThis.fetch
const sha = "a".repeat(64), otherSHA = "b".repeat(64)
afterEach(() => { globalThis.fetch = originalFetch; setDemoReadOnly(false) })
const candidate: VerificationCandidate = { runId: "run-1", turnId: "turn-1", specId: "spec-1", resultSHA256: sha, dependent: "y", explanatory: ["x"], fixedEffects: ["firm"], clusterBy: [], nobs: 48, eligible: true, reason: null }
const record: VerificationRecord = { createdAt: 1, reportSHA256: otherSHA, bytes: 1234, checks: [], report: {
  schema: "killstata_verification", version: 1, verificationId: "verify-1", workspaceId: "w", threadId: "t", runId: candidate.runId, resultSHA256: sha, specSHA256: sha,
  sampleProof: { physicalCount: 48, statisticalNobs: 48, orderedHash: sha, setHash: sha, matrixHash: sha },
  verifier: { name: "statsmodels_explicit_design", version: 1, codeSHA256: sha, libraries: { statsmodels: "0.14.5", numpy: "2.3.4", pandas: "2.3.3", scipy: "1.16.3" } }, oracle: { id: "builtin-ols-fe-v1", version: 1, sha256: sha },
  executionOutcome: "completed", items: ["matched", "different", "not_comparable", "not_applicable", "unknown"].map((status, index) => ({ name: index ? `check-${index}` : '<img src=x onerror="leak()">', scope: "coefficient", applicable: true, status: status as any, expected: 2.5, observed: 2.4, error: { absolute: 0.1, relative: 0.04 }, tolerance: { atol: 1e-10, rtol: 1e-8 }, reason: index === 2 ? "两库自由度口径不同" : "原始说明 <script>leak()</script>" })),
  diagnostics: [{ modelId: "model-1", runId: "run-1", sampleSetHash: sha, name: "residualized_rank", statistic: 1, df: null, p: null, applicable: true, status: "matched", reason: null, details: { rankD: 4, rankDX: 5, numericTerms: 1, condition: 2, threshold: 1e-10 } }],
} }
const summary: VerificationSummary = { verificationId: "verify-1", runId: candidate.runId, resultSHA256: sha, createdAt: 1, checks: [], executionOutcome: "completed", counts: { matched: 1, different: 1, not_comparable: 1, not_applicable: 1, unknown: 1 } }
async function feature() {
  expect(existsSync(path.resolve(import.meta.dir, "../src/components/Verification.tsx")), "缺少独立复算界面").toBe(true)
  return import("../src/components/Verification")
}

function nodes(tree: any): any[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes)
  if (!tree || typeof tree !== "object" || !tree.props) return []
  return [tree, ...nodes(tree.props.children)]
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }

// 沿用现有离线组件检查方式；真实组件回调与effect运行，仅替换React的hook dispatcher。
function harness(Component: (props: { workspaceId: string; threadId: string }) => any) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: any[] = [], effects: any[] = []
  let cursor = 0, tree: any, props = { workspaceId: "w", threadId: "t" }
  const dispatcher = {
    useState(initial: any) { const i = cursor++; if (!(i in cells)) cells[i] = { value: typeof initial === "function" ? initial() : initial }; return [cells[i].value, (v: any) => { cells[i].value = typeof v === "function" ? v(cells[i].value) : v }] },
    useRef(initial: any) { const i = cursor++; return (cells[i] ??= { value: { current: initial } }).value },
    useEffect(effect: any, deps: any[]) { const i = cursor++, old = cells[i]; if (!old || deps.some((v, n) => !Object.is(v, old.deps[n]))) effects.push({ i, effect, deps }) },
  }
  const draw = () => {
    cursor = 0; const original = internal.H; internal.H = dispatcher
    try { tree = Component(props) } finally { internal.H = original }
    for (const next of effects.splice(0)) { cells[next.i]?.cleanup?.(); cells[next.i] = { deps: next.deps, cleanup: next.effect() } }
    return tree
  }
  return { draw, all: () => nodes(tree), find: (label: string) => nodes(tree).find(n => n.props["aria-label"] === label),
    change: (next: typeof props) => { props = next; draw(); draw() },
    settle: async () => { await new Promise(resolve => setTimeout(resolve, 0)); draw(); draw() },
    dispose: () => { for (const cell of cells) cell?.cleanup?.() },
  }
}

test("独立复算逐项呈现五种状态、参考/原值/误差与样本版本，不把用户文本当HTML", async () => {
  const { VerificationReportView } = await feature()
  const html = renderToStaticMarkup(React.createElement(VerificationReportView, { record }))
  for (const label of ["匹配", "差异", "不可比", "不适用", "未知", "参考值", "原值", "绝对误差", "两库自由度口径不同", "统计 N", "实际行数", "run-1", "0.14.5", "2.3.4", "秩诊断"]) expect(html).toContain(label)
  expect(html).toContain("&lt;img"); expect(html).toContain("&lt;script&gt;"); expect(html).not.toContain('<img src="x"'); expect(html).not.toContain("科学通过")
  expect(html).toContain("overflow-x-auto"); expect(html).toContain("min-w-0"); expect(html).toContain("不代表研究识别成立")
})

test("API仅调用后端候选与精确run历史/详情/create，保signal与显式body；demo全拒", async () => {
  const a = api as any
  for (const method of ["verificationRuns", "verifications", "verification", "createVerification"]) expect(typeof a[method]).toBe("function")
  const calls: { url: string; init?: RequestInit }[] = [], controller = new AbortController()
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => { calls.push({ url: String(url), init }); return Response.json(record) }) as typeof fetch
  const body = { expectedResultSHA256: sha, checks: ["ols_scale"] }
  await a.verificationRuns("w", "t/a", 20, controller.signal)
  await a.verifications("w", "t/a", "r/a", controller.signal)
  await a.verification("w", "t/a", "r/a", "v/a", controller.signal)
  await a.createVerification("w", "t/a", "r/a", body, controller.signal)
  expect(calls.map(c => c.url)).toEqual(["/api/workspaces/w/threads/t%2Fa/verification-runs?offset=20", "/api/workspaces/w/threads/t%2Fa/runs/r%2Fa/verifications", "/api/workspaces/w/threads/t%2Fa/runs/r%2Fa/verifications/v%2Fa", "/api/workspaces/w/threads/t%2Fa/runs/r%2Fa/verifications"])
  for (const call of calls) expect(call.init?.signal).toBe(controller.signal)
  expect(calls[3]?.init?.method).toBe("POST"); expect(JSON.parse(String(calls[3]?.init?.body))).toEqual(body)
  setDemoReadOnly(true)
  await expect(a.verificationRuns("w", "t")).rejects.toThrow("录制演示")
  await expect(a.verifications("w", "t", "r")).rejects.toThrow("录制演示")
  await expect(a.verification("w", "t", "r", "v")).rejects.toThrow("录制演示")
  await expect(a.createVerification("w", "t", "r", body)).rejects.toThrow("录制演示")
  const { Verification } = await feature(), html = renderToStaticMarkup(React.createElement(Verification, { workspaceId: "w", threadId: "t" }))
  expect(html).toContain("录制演示"); expect(html).not.toContain("<form"); expect(calls).toHaveLength(4)
})

test("候选分页只信后端，切workspace/thread后abort并拒绝迟到列表，必须显式选择eligible run/hash", async () => {
  const { Verification } = await feature(), a = api as any, saved = { ...a }, queries: any[] = [], histories: any[] = [], creates: any[] = []
  a.verificationRuns = (...args: any[]) => { const gate = deferred<any>(); queries.push({ args, gate }); return gate.promise }
  a.verifications = (...args: any[]) => { histories.push(args); return Promise.resolve([]) }
  a.createVerification = (...args: any[]) => { creates.push(args); return Promise.resolve(record) }
  const ui = harness(Verification)
  try {
    ui.draw(); ui.draw(); expect(queries[0].args.slice(0, 3)).toEqual(["w", "t", 0])
    ui.change({ workspaceId: "w2", threadId: "t2" }); expect(queries[0].args[3].aborted).toBe(true)
    queries[1].gate.resolve({ runs: [{ ...candidate, eligible: false, reason: "无完整样本来源" }], nextOffset: 20 }); await ui.settle()
    expect(ui.find("原运行与结果版本").props.value).toBe(""); expect(creates).toHaveLength(0)
    queries[0].gate.resolve({ runs: [{ ...candidate, runId: "late-thread" }], nextOffset: null }); await ui.settle()
    expect(ui.all().some(n => n.props.value?.includes?.("late-thread"))).toBe(false)
    ui.find("更多原运行").props.onClick(); expect(queries[2].args.slice(0, 3)).toEqual(["w2", "t2", 20])
    queries[2].gate.resolve({ runs: [{ ...candidate, runId: "run-2", resultSHA256: otherSHA }], nextOffset: null }); await ui.settle()
    const select = ui.find("原运行与结果版本"), options = nodes(select).filter(n => n.type === "option")
    expect(options).toHaveLength(3)
    select.props.onChange({ target: { value: options[1].props.value } }); await ui.settle()
    expect(ui.find("开始独立复算").props.disabled).toBe(true)
    ui.find("开始独立复算").props.onClick(); expect(creates).toHaveLength(0)
    expect(ui.all().some(n => n.props.children === "无完整样本来源")).toBe(true)
    ui.find("原运行与结果版本").props.onChange({ target: { value: options[2].props.value } }); await ui.settle()
    expect(histories.at(-1).slice(0, 3)).toEqual(["w2", "t2", "run-2"])
    expect(ui.find("开始独立复算").props.disabled).toBe(false); expect(creates).toHaveLength(0)
  } finally { ui.dispose(); Object.assign(a, saved) }
})

test("真实handler绑定原SHA/checks，选择变化取消create，历史/报告跨scope或schema错拒收，取消后迟到不覆盖", async () => {
  const { Verification, VerificationReportView } = await feature(), a = api as any, saved = { ...a }, creations: any[] = [], reads: any[] = [], histories: any[] = []
  a.verificationRuns = () => Promise.resolve({ runs: [candidate, { ...candidate, runId: "run-2", resultSHA256: otherSHA }], nextOffset: null })
  a.verifications = (...args: any[]) => { const gate = deferred<any>(); histories.push({ args, gate }); return gate.promise }
  a.verification = (...args: any[]) => { const gate = deferred<any>(); reads.push({ args, gate }); return gate.promise }
  a.createVerification = (...args: any[]) => { const gate = deferred<any>(); creations.push({ args, gate }); return gate.promise }
  const ui = harness(Verification), view = () => ui.all().find(n => n.type === VerificationReportView)
  const choose = async (index: number) => { const options = nodes(ui.find("原运行与结果版本")).filter(n => n.type === "option"); ui.find("原运行与结果版本").props.onChange({ target: { value: options[index].props.value } }); await ui.settle() }
  try {
    ui.draw(); await ui.settle(); await choose(1); histories[0].gate.resolve([summary]); await ui.settle()
    expect(creations).toHaveLength(0)
    ui.find("读取复算报告 verify-1").props.onClick(); expect(reads[0].args.slice(0, 4)).toEqual(["w", "t", "run-1", "verify-1"])
    reads[0].gate.resolve({ ...record, report: { ...record.report, threadId: "foreign" } }); await ui.settle()
    expect(view()).toBeUndefined(); expect(ui.all().some(n => n.props.role === "alert")).toBe(true)
    ui.find("读取复算报告 verify-1").props.onClick()
    reads[1].gate.resolve({ ...record, report: { ...record.report, schema: "forged" } }); await ui.settle(); expect(view()).toBeUndefined()
    ui.find("读取复算报告 verify-1").props.onClick(); reads[2].gate.resolve(record); await ui.settle(); expect(view()?.props.record.report.runId).toBe("run-1")
    ui.find("ols_scale").props.onChange({ target: { checked: true } }); ui.draw()
    ui.find("开始独立复算").props.onClick(); expect(creations[0].args[3]).toEqual({ expectedResultSHA256: sha, checks: ["ols_scale"] })
    await choose(2); expect(creations[0].args[4].aborted).toBe(true)
    histories[1].gate.resolve([summary]); await ui.settle(); expect(ui.all().some(n => n.props.role === "alert")).toBe(true)
    creations[0].gate.resolve({ ...record, checks: ["ols_scale"] }); await ui.settle(); expect(view()).toBeUndefined()
    await choose(1); histories[2].gate.resolve([]); await ui.settle()
    ui.find("开始独立复算").props.onClick(); ui.draw()
    ui.find("取消复算请求").props.onClick(); expect(creations[1].args[4].aborted).toBe(true); ui.draw()
    expect(ui.all().some(n => typeof n.props.children === "string" && n.props.children.includes("已请求取消"))).toBe(true)
    creations[1].gate.resolve(record); await ui.settle(); expect(view()).toBeUndefined()
    ui.find("开始独立复算").props.onClick(); ui.draw()
    creations[2].gate.resolve({ ...record, report: { ...record.report, resultSHA256: otherSHA } }); await ui.settle()
    expect(view()).toBeUndefined(); expect(ui.all().some(n => n.props.role === "alert")).toBe(true)
    expect(VERIFICATION_CHECKS).toHaveLength(4)
  } finally { ui.dispose(); Object.assign(a, saved) }
})

test("报告原文中的对象原型键仍是文本，不能使状态页崩溃或替换标签", async () => {
  const { VerificationReportView } = await feature(), malicious = structuredClone(record)
  malicious.report.items[0]!.name = "__proto__"; malicious.report.items[0]!.reason = "constructor"
  const html = renderToStaticMarkup(React.createElement(VerificationReportView, { record: malicious }))
  expect(html).toContain("__proto__"); expect(html).toContain("constructor"); expect(html).not.toContain("[object Object]")
})

test("候选相同run的SHA改变立即清掉旧选择并abort旧历史/create，迟到记录拒收", async () => {
  const { Verification, VerificationReportView } = await feature(), a = api as any, saved = { ...a }, pages: any[] = [], creates: any[] = [], histories: any[] = []
  a.verificationRuns = (...args: any[]) => { const gate = deferred<any>(); pages.push({ args, gate }); return gate.promise }
  a.verifications = (...args: any[]) => { const gate = deferred<any>(); histories.push({ args, gate }); return gate.promise }
  a.createVerification = (...args: any[]) => { const gate = deferred<any>(); creates.push({ args, gate }); return gate.promise }
  const ui = harness(Verification)
  try {
    ui.draw(); pages[0].gate.resolve({ runs: [candidate], nextOffset: 20 }); await ui.settle()
    const option = nodes(ui.find("原运行与结果版本")).find(n => n.type === "option" && n.props.value)
    ui.find("原运行与结果版本").props.onChange({ target: { value: option.props.value } }); await ui.settle()
    ui.find("开始独立复算").props.onClick(); ui.draw(); ui.find("更多原运行").props.onClick()
    pages[1].gate.resolve({ runs: [{ ...candidate, resultSHA256: otherSHA }], nextOffset: null }); await ui.settle()
    expect(ui.find("原运行与结果版本").props.value).toBe(""); expect(ui.find("开始独立复算").props.disabled).toBe(true)
    expect(creates[0].args[4].aborted).toBe(true); expect(histories[0].args[3].aborted).toBe(true)
    creates[0].gate.resolve(record); histories[0].gate.resolve([summary]); await ui.settle()
    expect(ui.all().find(n => n.type === VerificationReportView)).toBeUndefined()
  } finally { ui.dispose(); Object.assign(a, saved) }
})
