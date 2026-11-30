import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { DiagnosticsView } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"

const a = api as any, original = { ...a }, oldDocument = Object.getOwnPropertyDescriptor(globalThis, "document"), oldCreate = URL.createObjectURL, oldRevoke = URL.revokeObjectURL
afterEach(() => { Object.assign(a, original); setDemoReadOnly(false); URL.createObjectURL = oldCreate; URL.revokeObjectURL = oldRevoke; if (oldDocument) Object.defineProperty(globalThis, "document", oldDocument); else delete (globalThis as any).document })
const workspaceId = "11111111-1111-4111-8111-111111111111", threadId = "22222222-2222-4222-8222-222222222222", turnId = "33333333-3333-4333-8333-333333333333", other = "44444444-4444-4444-8444-444444444444"
function example(scope = { workspaceId, threadId, turnId: turnId as string | null }): DiagnosticsView {
  const counts = { input: 10, output: 2, total: 12, cachedInput: null }, versions = { productDigest: "a".repeat(64), instructionSource: "new_thread" as const, modelBinding: "recorded" as const, historicalRuntime: "unknown" as const }
  const coverage = Object.fromEntries(["outcomes", "usage", "instructions", "answers", "modelBinding"].map(k => [k, { status: k === "outcomes" ? "partial" : "complete", records: 1, invalidRows: k === "outcomes" ? 1 : 0, omitted: 0 }])) as DiagnosticsView["coverage"]
  const observed: DiagnosticsView["observed"] = { outcomeRecords: { turn_completed: 1, turn_halted: 0, delivery_created: 0, delivery_refused: 2 }, outcomeCounting: "record_rows", turn: scope.turnId ? { status: "failed", commands: 6, activeMs: 21000, waitingMs: null, contextTokens: 4096 } : null,
    usage: { source: "provider_snapshot", turn: scope.turnId ? counts : { input: null, output: null, total: null, cachedInput: null }, cumulative: counts, recordedComplete: false, rawRequestsVerified: false, knownRequests: null, unknownRequests: null, pendingRequests: null },
    answers: { received: 1, dispatched: 1, confirmedSpecs: 1, nativeAcknowledgement: "unknown" }, cpuMs: null, modelMs: null, networkMs: null, repeatedReads: null, apiUsageErrors: null, repairs: null }
  const candidateCauses: DiagnosticsView["candidateCauses"] = [{ code: "delivery_rework", evidenceLevel: "candidate" }, { code: "incomplete_records", evidenceLevel: "candidate" }]
  return { schema: "killstata_diagnostics", version: 1, ruleVersion: "s11-a@1", scope, snapshotId: "b".repeat(64), versions, coverage, observed, candidateCauses, reproducedEvidence: [], exportPreview: { schema: "killstata_diagnostics_export", version: 1, ruleVersion: "s11-a@1", selection: scope.turnId ? "turn" : "thread", modelAlias: "model-1", versions, coverage, observed, candidateCauses, reproducedEvidence: [], environment: { context: "current_gateway", platform: "darwin", arch: "arm64", bunVersion: "1.3.14" } } }
}
type Props = { workspaceId: string; threadId: string; turnId?: string | null }
test("结构化观察区分实发/观察/停止应答，缺失总量不补0", async () => {
  const { DiagnosticsView: View } = await feature(), view = example()
  view.observed.observations = { coverage: "partial", counting: "unique_observed_events", uniqueEvents: 5, duplicateRows: 2, conflicts: 1, invalidRows: 0,
    counts: { questions: 1, answersReceived: 1, localApprovals: 0, localRefusals: 0, gatewayTools: 1, gatewayToolFailures: 1, commands: null, failedCommands: null, cancelRequested: 1, cancelAcknowledged: 1, cancelCompleted: null, upstreamObserved: 1, upstreamAttempts: 0, upstreamKnown: 0, upstreamUnknown: 1, apiParameterRejects: 1, trustedStateReads: 2, repeatedTrustedStateReads: 1, upstreamOutputLimits: 1 },
    commandDurationMs: null, upstreamElapsedMs: null, reportedTokens: null, versions: { instructions: "unknown", runtime: "mixed", routing: "unknown" } }
  const html = renderToStaticMarkup(React.createElement(View, { title: "本轮排错日志", open: true, view }))
  for (const text of ["可去重的执行观察", "唯一事件 5", "重复行 2", "冲突 1", "上游观察 1", "实发尝试 0", "完成 未知", "上游报数 未知", "版本来源", "混合", "可信状态读取 2", "同范围重复读取 1", "受限参数拒绝 1", "输出限制 1"]) expect(html).toContain(text)
  expect(html).not.toContain("上游报数 0")
})
async function feature() { expect(existsSync(path.join(import.meta.dir, "../src/components/Diagnostics.tsx")), "诊断组件缺失").toBe(true); return import("../src/components/Diagnostics") }
function deferred<T>() { let resolve!: (v: T) => void, reject!: (e: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
function harness(Component: (props: Props) => any) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE, cells: any[] = [], effects = new Map<number, any>()
  let cursor = 0, tree: any, props: Props = { workspaceId, threadId, turnId }, disposed = false, afterDispose = 0
  const dispatcher = { useState(initial: any) { const i = cursor++; if (!(i in cells)) cells[i] = { value: typeof initial === "function" ? initial() : initial }; return [cells[i].value, (v: any) => { if (disposed) afterDispose++; cells[i].value = typeof v === "function" ? v(cells[i].value) : v }] },
    useRef(initial: any) { const i = cursor++; return (cells[i] ??= { value: { current: initial } }).value },
    useEffect(effect: any, deps: any[]) { const i = cursor++, old = cells[i]; if (!old || deps.some((v, n) => !Object.is(v, old.deps[n]))) effects.set(i, { i, effect, deps }) },
    useSyncExternalStore(_sub: any, getSnapshot: () => any) { return getSnapshot() } }
  const flush = () => { for (const next of effects.values()) { cells[next.i]?.cleanup?.(); cells[next.i] = { deps: next.deps, cleanup: next.effect() } }; effects.clear() }
  const draw = (runEffects = true) => { cursor = 0; const previous = internal.H; internal.H = dispatcher; try { tree = Component(props) } finally { internal.H = previous }; if (runEffects) flush(); return tree }
  return { draw, props: () => tree.props, html: () => renderToStaticMarkup(tree), flush,
    change(next: Partial<Props>, runEffects = true) { props = { ...props, ...next }; draw(runEffects); if (runEffects) draw() },
    settle: async () => { await Bun.sleep(0); draw(); draw() }, dispose: () => { disposed = true; for (const c of cells) c?.cleanup?.() }, afterDispose: () => afterDispose }
}
function downloads() {
  const blobs: Blob[] = [], links: any[] = [], revoked: string[] = []
  URL.createObjectURL = blob => { blobs.push(blob); return "blob:diagnostic-test" }; URL.revokeObjectURL = url => revoked.push(url)
  Object.defineProperty(globalThis, "document", { configurable: true, value: { body: { appendChild() {} }, createElement() { return { href: "", download: "", hidden: false, click() { links.push({ href: this.href, download: this.download }) }, remove() {} } } } })
  return { blobs, links, revoked }
}

test("显式读取、白名单预览与下载分开；不导出scope或未知私有字段", async () => {
  const { DiagnosticsPanel } = await feature(), d = downloads(), reads: any[] = [], exports: any[] = [], view = Object.assign(example(), { privateRaw: "PRIVATE_CANARY" })
  a.diagnostics = (...args: any[]) => { reads.push(args); return Promise.resolve(view) }; a.exportDiagnostics = (...args: any[]) => { exports.push(args); return Promise.resolve(view.exportPreview) }
  const ui = harness(DiagnosticsPanel)
  try {
    ui.draw(); expect(reads).toHaveLength(0); expect(ui.props().open).toBe(false); ui.props().onToggle(); ui.draw()
    await ui.props().onRead(); await ui.settle(); expect(reads[0].slice(0, 3)).toEqual([workspaceId, threadId, turnId]); expect(reads[0][3]).toBeInstanceOf(AbortSignal)
    expect(ui.props().title).toBe("本轮排错日志"); expect(exports).toHaveLength(0); expect(d.blobs).toHaveLength(0)
    ui.props().onPreview(); ui.draw(); expect(ui.html()).toContain("导出内容预览"); expect(ui.html()).not.toContain("PRIVATE_CANARY"); expect(ui.html()).not.toContain(workspaceId)
    await ui.props().onDownload(); await ui.settle(); expect(exports[0].slice(0, 4)).toEqual([workspaceId, threadId, { snapshotId: view.snapshotId }, turnId])
    expect(d.links).toEqual([{ href: "blob:diagnostic-test", download: "kausal-diagnostics.json" }]); expect(await d.blobs[0]!.text()).toBe(JSON.stringify(view.exportPreview, null, 2) + "\n"); expect(d.revoked).toEqual(["blob:diagnostic-test"])
  } finally { ui.dispose() }
})

test("workspace/thread/turn变动立即隐藏旧视图并abort，迟到GET和旧DOM动作均不回填", async () => {
  const { DiagnosticsPanel } = await feature()
  for (const next of [{ workspaceId: other }, { threadId: other }, { turnId: other }]) {
    const reads: any[] = []; a.diagnostics = (...args: any[]) => { const gate = deferred<DiagnosticsView>(); reads.push({ args, gate }); return gate.promise }
    const ui = harness(DiagnosticsPanel)
    try {
      ui.draw(); ui.props().onToggle(); ui.draw(); const pending = ui.props().onRead(), staleRead = ui.props().onRead
      ui.change(next, false); expect(ui.props().view).toBeUndefined(); expect(ui.props().open).toBe(false); await staleRead(); expect(reads).toHaveLength(1)
      ui.flush(); expect(reads[0].args[3].aborted).toBe(true); reads[0].gate.resolve(example()); await pending; await ui.settle(); expect(ui.props().view).toBeUndefined()
    } finally { ui.dispose() }
  }
})

test("导出409清预览并要求重读，不下载、不自动GET或重试", async () => {
  const { DiagnosticsPanel } = await feature(), d = downloads(); let reads = 0, exports = 0
  a.diagnostics = () => { reads++; return Promise.resolve(example()) }; a.exportDiagnostics = () => { exports++; return Promise.reject(Object.assign(Error("PRIVATE_PATH /secret/cell"), { status: 409 })) }
  const ui = harness(DiagnosticsPanel)
  try {
    ui.draw(); ui.props().onToggle(); ui.draw(); await ui.props().onRead(); await ui.settle(); ui.props().onPreview(); ui.draw()
    await ui.props().onDownload(); await ui.settle(); expect(ui.props().preview).toBe(false); expect(ui.props().view).toBeUndefined(); expect(ui.html()).toContain("重新读取")
    expect(ui.html()).not.toContain("PRIVATE_PATH"); expect(reads).toBe(1); expect(exports).toBe(1); expect(d.blobs).toHaveLength(0)
  } finally { ui.dispose() }
})

test("whole-thread不冒充最近turn，快照费用非核账；迟到导出/卸载不能生成下载", async () => {
  const { DiagnosticsPanel, DiagnosticsView: View } = await feature(), d = downloads(), gate = deferred<any>(), shared = example({ workspaceId, threadId, turnId: null })
  a.diagnostics = () => Promise.resolve(shared); a.exportDiagnostics = () => gate.promise
  const ui = harness(DiagnosticsPanel)
  try {
    ui.change({ turnId: null }); ui.props().onToggle(); ui.draw(); await ui.props().onRead(); await ui.settle(); expect(ui.props().title).toBe("运行排错日志")
    const html = renderToStaticMarkup(React.createElement(View, { title: "运行排错日志", open: true, view: shared }))
    for (const text of ["观察事实", "候选原因", "缺覆盖", "记录行数", "快照记录值", "未核账", "暂无原因复现证据", "未知"]) expect(html).toContain(text)
    expect(html).not.toContain(">原因已复现<"); ui.props().onPreview(); ui.draw(); const pending = ui.props().onDownload()
    ui.change({ threadId: other }); gate.resolve(shared.exportPreview); await pending; await ui.settle(); expect(d.blobs).toHaveLength(0)
    const reads: any[] = [], late = deferred<DiagnosticsView>(); a.diagnostics = (...args: any[]) => { reads.push(args); return late.promise }
    ui.props().onToggle(); ui.draw(); const reading = ui.props().onRead(); ui.dispose(); expect(reads[0][3].aborted).toBe(true); late.resolve(example()); await reading; expect(ui.afterDispose()).toBe(0)
  } finally { ui.dispose() }
})

test("错scope响应和改变预览内容的导出真正拒绝，不创建下载", async () => {
  const { DiagnosticsPanel } = await feature(), d = downloads()
  for (const changed of [{ workspaceId: other }, { threadId: other }, { turnId: other }]) {
    const bad = example(); Object.assign(bad.scope, changed); a.diagnostics = () => Promise.resolve(bad)
    const ui = harness(DiagnosticsPanel)
    try { ui.draw(); ui.props().onToggle(); ui.draw(); await ui.props().onRead(); await ui.settle(); expect(ui.props().view).toBeUndefined(); expect(ui.html()).toContain("归属或格式不一致") } finally { ui.dispose() }
  }
  const view = example(); a.diagnostics = () => Promise.resolve(view); a.exportDiagnostics = () => Promise.resolve({ ...view.exportPreview, modelAlias: null })
  const ui = harness(DiagnosticsPanel)
  try {
    ui.draw(); ui.props().onToggle(); ui.draw(); await ui.props().onRead(); await ui.settle(); ui.props().onPreview(); ui.draw(); await ui.props().onDownload(); await ui.settle()
    expect(ui.props().view).toBeUndefined(); expect(ui.props().preview).toBe(false); expect(d.blobs).toHaveLength(0)
  } finally { ui.dispose() }
})

test("card变体保持折叠与安全边界，GeneralSettings挂载Diagnostics而不自动请求，Canvas审计页不挂载Diagnostics", async () => {
  const { DiagnosticsView: View, DiagnosticsPanel, Diagnostics } = await feature()
  const cardHtml = renderToStaticMarkup(React.createElement(View, { title: "运行排错日志", variant: "card" }))
  expect(cardHtml).toContain("rounded-lg border border-line bg-card")
  expect(cardHtml).toContain('aria-expanded="false"')
  expect(cardHtml).toContain("运行排错日志")

  const reads: unknown[] = []
  a.diagnostics = (...args: unknown[]) => { reads.push(args); return Promise.resolve(example()) }
  const ui = harness((p: Props) => DiagnosticsPanel({ ...p, variant: "card" }))
  try {
    ui.draw(); expect(ui.props().variant).toBe("card"); expect(ui.props().open).toBe(false); expect(reads).toHaveLength(0)
  } finally { ui.dispose() }

  // Demo mode suppresses Diagnostics completely; GeneralSettings mounts it for live thread, Canvas Audit does not
  const prevRAF = globalThis.requestAnimationFrame, prevCAF = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = ((fn: FrameRequestCallback) => setTimeout(() => fn(0), 0) as unknown as number)
  globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id))
  const collectNodes = (root: any) => {
    const nodes: any[] = []
    const walk = (n: any) => { if (!n || typeof n !== "object") return; if (Array.isArray(n)) n.forEach(walk); else { nodes.push(n); walk(n.props?.children) } }
    walk(root)
    return nodes
  }
  try {
    const store = await import("../src/store")
    const { Canvas } = await import("../src/components/Canvas")
    const { GeneralSettings } = await import("../src/components/GeneralSettings")
    a.events = () => () => {}
    a.files = async () => ({ inputs: [], outputs: [] })
    a.threads = async () => [{ id: threadId, title: "t", createdAt: 0, updatedAt: 0 }]
    a.archivedThreads = async () => []
    a.readThread = async () => ({ turns: [] })
    a.state = async () => ({ pending: [], deliveries: [], active: [] })
    a.decisionReferences = async () => ({ schema: "killstata_decision_references", version: 1, workspaceId, entries: [] })
    await store.openWorkspace(workspaceId, { threadId })
    store.setCanvasTab("decisions")

    setDemoReadOnly(true)
    const demoDiag = harness(() => DiagnosticsPanel({ workspaceId, threadId, variant: "card" }))
    try { expect(demoDiag.draw(false)).toBeNull() } finally { demoDiag.dispose() }
    const demoSettings = harness(() => GeneralSettings())
    try {
      expect(collectNodes(demoSettings.draw(false)).some(n => n.type === Diagnostics)).toBe(false)
    } finally { demoSettings.dispose() }
    setDemoReadOnly(false)

    const liveDiag = harness(() => Diagnostics({ variant: "card" }))
    try {
      const el = liveDiag.draw(false)
      expect(el?.props).toMatchObject({ workspaceId, threadId, turnId: null, variant: "card" })
    } finally { liveDiag.dispose() }

    // GeneralSettings mounts <Diagnostics variant="card" /> without auto-fetching when a study is open
    const settingsUi = harness(() => GeneralSettings())
    try {
      const nodes = collectNodes(settingsUi.draw(false))
      expect(nodes.some(n => n.type === Diagnostics && n.props?.variant === "card")).toBe(true)
      expect(reads).toHaveLength(0)
    } finally { settingsUi.dispose() }

    // Canvas under 审计 ("decisions") tab does NOT mount Diagnostics
    const canvasUi = harness(() => Canvas({ onClose: () => {} }))
    try {
      const nodes = collectNodes(canvasUi.draw(false))
      expect(nodes.some(n => n.type === Diagnostics)).toBe(false)
      expect(reads).toHaveLength(0)
    } finally { canvasUi.dispose() }

    // GeneralSettings omits Diagnostics on empty home (no threadId)
    store.newThread("free")
    const emptySettings = harness(() => GeneralSettings())
    try {
      expect(collectNodes(emptySettings.draw(false)).some(n => n.type === Diagnostics)).toBe(false)
    } finally { emptySettings.dispose() }
  } finally {
    globalThis.requestAnimationFrame = prevRAF
    globalThis.cancelAnimationFrame = prevCAF
  }
})
