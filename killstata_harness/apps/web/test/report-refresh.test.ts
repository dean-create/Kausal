// 真实store投影与React hook dispatcher；所有API均为合成替身，不启动浏览器或后端。
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Delivery, ReportRecord, ReportRequest } from "../../../packages/contract/src"

const savedWindow = (globalThis as any).window, savedRAF = globalThis.requestAnimationFrame, savedCancel = globalThis.cancelAnimationFrame
const appWindow: any = { location: { search: "?ks-replay=1" }, innerWidth: 1360 }
;(globalThis as any).window = appWindow
;(globalThis as any).requestAnimationFrame = () => 1
;(globalThis as any).cancelAnimationFrame = () => {}
const { api, setDemoReadOnly } = await import("../src/api"), a = api as any, original = { ...a }, fetchOriginal = globalThis.fetch
const store = await import("../src/store"), { ReportExport } = await import("../src/components/ReportExport")
function readDeliveries() {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const previous = internal.H
  internal.H = { useSyncExternalStore: (_: any, snap: any) => snap() }
  try { return store.useStore(s => s.deliveries) } finally { internal.H = previous }
}
const delivery = { id: "delivery-a", threadId: "thread-a", title: "冻结交付", summary: "默认解释" } as Delivery
const candidates: ReportRequest["models"] = [{ path: "model.json", label: "收入模型", role: "main" }]
function report(id: string, scope = delivery, workspaceId = "workspace-a"): ReportRecord {
  return { schema: "killstata_report", version: 1, id, workspaceId, deliveryId: scope.id, threadId: scope.threadId, createdAt: 1,
    rendererFingerprint: "a".repeat(64), options: { title: id, interpretation: "解释-"+id, limitations: "", precision: 3, uncertainty: "se", stars: true },
    models: [{ id: "m1", ...candidates[0]!, sha256: "b".repeat(64), bytes: 100 }], files: [{ path: "table.csv", sha256: "c".repeat(64), bytes: 10 }], notice: "尚未独立核验" }
}
function deferred<T>() { let resolve!: (v: T) => void, reject!: (e: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
type Props = { workspaceId: string; delivery: Delivery }
function harness(initial: Props = { workspaceId: "workspace-a", delivery }) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE, cells: any[] = [], effects = new Map<number, any>()
  let cursor = 0, tree: any, props = initial, disposed = false, afterDispose = 0
  const dispatcher = {
    useState(initial: any) { const i = cursor++; if (!(i in cells)) cells[i] = { value: typeof initial === "function" ? initial() : initial }; return [cells[i].value, (v: any) => { if (disposed) afterDispose++; cells[i].value = typeof v === "function" ? v(cells[i].value) : v }] },
    useRef(initial: any) { const i = cursor++; return (cells[i] ??= { value: { current: initial } }).value },
    useEffect(effect: any, deps: any[]) { const i = cursor++, old = cells[i]; if (!old || deps.length !== old.deps.length || deps.some((v, n) => !Object.is(v, old.deps[n]))) effects.set(i, { i, effect, deps }) },
    useSyncExternalStore(_subscribe: any, snapshot: any) { cursor++; return snapshot() },
  }
  const flush = () => { for (const next of effects.values()) { cells[next.i]?.cleanup?.(); cells[next.i] = { deps: next.deps, cleanup: next.effect() } }; effects.clear() }
  const draw = (runEffects = true) => { cursor = 0; const previous = internal.H; internal.H = dispatcher; try { tree = ReportExport(props) } finally { internal.H = previous }; if (runEffects) flush(); return tree }
  const all = (predicate: (node: any) => boolean) => { const found: any[] = []; const visit = (node: any) => { if (Array.isArray(node)) return node.forEach(visit); if (!node || typeof node !== "object") return; if (predicate(node)) found.push(node); visit(node.props?.children) }; visit(tree); return found }
  return { draw, flush, all, find: (predicate: (node: any) => boolean) => all(predicate)[0], html: () => renderToStaticMarkup(tree),
    change(next: Partial<Props>, effects = true) { props = { ...props, ...next }; draw(effects); if (effects) draw() },
    settle: async () => { await Bun.sleep(0); draw(); draw() }, dispose: () => { disposed = true; for (const cell of cells) cell?.cleanup?.() }, afterDispose: () => afterDispose,
    current: () => all(node => node.type?.name === "ReportLinks")[0]?.props.report as ReportRecord | undefined }
}
let subscriptions: { workspaceId: string; on: (event: any) => void; connected: (value: boolean) => void }[], reads: any[][], modelReads: any[][], posts: any[][], seq = 0
const finish = (threadId = delivery.threadId) => subscriptions.at(-1)!.on({ seq: ++seq, type: "turn.completed", threadId, turnId: "turn-"+seq, status: "completed" })
beforeEach(async () => {
  subscriptions = []; reads = []; modelReads = []; posts = []; setDemoReadOnly(false)
  globalThis.fetch = (async () => { throw Error("UNEXPECTED_FETCH") }) as unknown as typeof fetch
  a.events = (workspaceId: string, on: any, connected: any) => { subscriptions.push({ workspaceId, on, connected }); return () => {} }
  a.files = async () => ({ inputs: [], outputs: [] }); a.threads = async () => []; a.archivedThreads = async () => []
  a.state = async () => ({ pending: [], deliveries: [delivery], active: [], usage: [] })
  a.reportModelCandidates = (...args: any[]) => { modelReads.push(args); return Promise.resolve(structuredClone(candidates)) }
  a.reports = (...args: any[]) => { reads.push(args); return Promise.resolve([report("saved-new"), report("saved-old")]) }
  a.createReport = (...args: any[]) => { posts.push(args); return Promise.resolve(report("manual")) }
  await store.openWorkspace("workspace-a")
})
afterEach(() => { Object.assign(a, original); setDemoReadOnly(false); globalThis.fetch = fetchOriginal })
afterAll(() => {
  if (savedWindow === undefined) delete (globalThis as any).window; else (globalThis as any).window = savedWindow
  globalThis.requestAnimationFrame = savedRAF
  globalThis.cancelAnimationFrame = savedCancel
})

test("AR-F选择冻结主结果并生成专用报告，不呈现SE、星号或多模型选择", async () => {
  const arF = { ...delivery, environment: { ar_f: "killstata.ar_f@1" }, ledger: { managed: { runId: "run" } } } as Delivery
  a.reports = async () => []
  a.createReport = (...args: any[]) => { posts.push(args); return Promise.resolve({ ...report("ar-f", arF), resultKind: "arci" }) }
  const ui = harness({ workspaceId: "workspace-a", delivery: arF })
  try {
    ui.draw(); await ui.settle(); expect(modelReads).toHaveLength(1)
    const form = ui.find(n => n.type === "form"); expect(form).toBeDefined()
    const html = ui.html(); expect(html).toContain("生成置信集报告"); expect(html).not.toContain("显示显著性星号"); expect(html).not.toContain("标准误"); expect(html).not.toContain("选择和排列模型")
    form.props.onSubmit({ preventDefault() {} }); await ui.settle()
    expect(posts).toHaveLength(1); expect(posts[0]![2]).toMatchObject({ uncertainty: "ci", stars: false, models: candidates })
    expect(ui.current()?.resultKind).toBe("arci")
  } finally { ui.dispose() }
})

test("已挂载报告在所属typed完成后只GET列表，保留已填表单与有效已选版本", async () => {
  const ui = harness()
  try {
    ui.draw(); await ui.settle(); expect(reads).toHaveLength(1); expect(ui.current()?.id).toBe("saved-new")
    ui.find(n => n.props?.["aria-label"] === "已有表图版本").props.onChange({ target: { value: "saved-old" } }); ui.draw()
    ui.find(n => n.type === "input" && n.props.value === "saved-old").props.onChange({ target: { value: "我正在编辑标题" } })
    ui.all(n => n.type === "textarea")[0].props.onChange({ target: { value: "我正在编辑解释" } })
    ui.find(n => n.type === "input" && n.props.value === "收入模型").props.onChange({ target: { value: "自定义模型列名" } }); ui.draw()
    finish("other-thread"); ui.draw(); await ui.settle(); expect(reads).toHaveLength(1)
    a.reports = (...args: any[]) => { reads.push(args); return Promise.resolve([report("background"), report("saved-new"), report("saved-old")]) }
    const deliveries = readDeliveries()
    finish(); ui.draw(); await ui.settle()
    expect(reads).toHaveLength(2); expect(reads[1]!.slice(0, 2)).toEqual(["workspace-a", delivery.id]); expect(reads[1]![2]).toBeInstanceOf(AbortSignal)
    expect(modelReads).toHaveLength(1); expect(posts).toHaveLength(0); expect(ui.current()?.id).toBe("saved-old")
    const html = ui.html(); for (const text of ["我正在编辑标题", "我正在编辑解释", "自定义模型列名"]) expect(html).toContain(text)
    expect(ui.find(n => n.props?.["aria-label"] === "已有表图版本").props.children).toHaveLength(3)
    expect(readDeliveries()).toBe(deliveries)
  } finally { ui.dispose() }
})

test("多个报告按各自delivery thread刷新；空列表普通完成与resync重连均只重读", async () => {
  const second = { ...delivery, id: "delivery-b", threadId: "thread-b" }, first = harness(), other = harness({ workspaceId: "workspace-a", delivery: second })
  a.reports = (...args: any[]) => { reads.push(args); return Promise.resolve([]) }
  try {
    first.draw(); other.draw(); await first.settle(); await other.settle(); expect(reads).toHaveLength(2)
    finish(); first.draw(); other.draw(); await first.settle(); await other.settle(); expect(reads).toHaveLength(3); expect(reads[2]![1]).toBe(delivery.id)
    finish(second.threadId); first.draw(); other.draw(); await first.settle(); await other.settle(); expect(reads).toHaveLength(4); expect(reads[3]![1]).toBe(second.id)
    subscriptions.at(-1)!.on({ type: "resync", seq: ++seq }); first.draw(); other.draw(); await first.settle(); await other.settle(); expect(reads).toHaveLength(6)
    subscriptions.at(-1)!.connected(true); subscriptions.at(-1)!.connected(false); subscriptions.at(-1)!.connected(true)
    first.draw(); other.draw(); await first.settle(); await other.settle(); expect(reads).toHaveLength(8); expect(modelReads).toHaveLength(2); expect(posts).toHaveLength(0)
  } finally { first.dispose(); other.dispose() }
})

test("初始与刷新乱序、连续完成的旧响应和卸载不能回填", async () => {
  const gates: ReturnType<typeof deferred<ReportRecord[]>>[] = []
  a.reports = (...args: any[]) => { reads.push(args); const gate = deferred<ReportRecord[]>(); gates.push(gate); return gate.promise }
  const ui = harness()
  try {
    ui.draw(); finish(); ui.draw(); expect(reads).toHaveLength(2); expect((reads[0]![2] as AbortSignal).aborted).toBe(true)
    gates[1]!.resolve([report("latest-initial")]); await ui.settle(); gates[0]!.resolve([report("stale-initial")]); await ui.settle(); expect(ui.current()?.id).toBe("latest-initial")
    finish(); ui.draw(); finish(); ui.draw(); expect(reads).toHaveLength(4)
    gates[3]!.resolve([report("latest-refresh")]); await ui.settle(); gates[2]!.resolve([report("stale-refresh")]); await ui.settle(); expect(ui.current()?.id).toBe("latest-refresh")
    finish(); ui.draw(); ui.dispose(); expect((reads[4]![2] as AbortSignal).aborted).toBe(true); gates[4]!.resolve([report("after-dispose")]); await Bun.sleep(0); expect(ui.afterDispose()).toBe(0)
  } finally { ui.dispose() }
})

test("thread与workspace ABA包括未cleanup窗口；旧SSE和旧DOM动作不归属新scope", async () => {
  const ui = harness(), gates: ReturnType<typeof deferred<ReportRecord[]>>[] = []
  a.reports = (...args: any[]) => { reads.push(args); const gate = deferred<ReportRecord[]>(); gates.push(gate); return gate.promise }
  try {
    ui.draw(); gates[0]!.resolve([report("first-a")]); await ui.settle()
    const oldSubmit = ui.find(n => n.type === "form").props.onSubmit, second = { ...delivery, id: "delivery-b", threadId: "thread-b" }
    finish(); ui.draw(); ui.change({ delivery: second }, false); expect(ui.current()).toBeUndefined()
    gates[1]!.resolve([report("late-a")]); await Bun.sleep(0); ui.change({ delivery }, false); ui.flush(); ui.draw()
    expect(reads).toHaveLength(3); gates[2]!.resolve([report("new-a")]); await ui.settle(); expect(ui.current()?.id).toBe("new-a")
    finish(); ui.draw(); const previous = subscriptions.at(-1)!
    await store.openWorkspace("workspace-b"); await store.openWorkspace("workspace-a")
    const before = reads.length; previous.on({ seq: ++seq, type: "turn.completed", threadId: delivery.threadId, turnId: "stale-sse", status: "completed" })
    gates[3]!.resolve([report("late-before-workspace-aba")]); await Bun.sleep(0); oldSubmit({ preventDefault() {} }); expect(posts).toHaveLength(0)
    ui.draw(); expect(reads).toHaveLength(before + 1); expect(ui.current()).toBeUndefined(); gates[4]!.resolve([report("workspace-new-a")]); await ui.settle(); expect(ui.current()?.id).toBe("workspace-new-a")
  } finally { ui.dispose() }
})

test("自动刷新不取消用户POST；成功POST后旧列表与错误不覆盖当前记录", async () => {
  const ui = harness(), creating = deferred<ReportRecord>(), listing = deferred<ReportRecord[]>()
  try {
    ui.draw(); await ui.settle(); a.createReport = (...args: any[]) => { posts.push(args); return creating.promise }
    ui.find(n => n.type === "form").props.onSubmit({ preventDefault() {} }); expect(posts).toHaveLength(1)
    a.reports = (...args: any[]) => { reads.push(args); return listing.promise }; finish(); ui.draw(); expect((posts[0]![3] as AbortSignal).aborted).toBe(false)
    creating.resolve(report("manual")); await ui.settle(); expect(ui.current()?.id).toBe("manual"); expect((reads[1]![2] as AbortSignal).aborted).toBe(true)
    listing.resolve([]); await ui.settle(); expect(ui.current()?.id).toBe("manual")
    a.reports = (...args: any[]) => { reads.push(args); return Promise.reject(Error("PRIVATE_CANARY /secret")) }; finish(); ui.draw(); await ui.settle()
    expect(ui.current()?.id).toBe("manual"); expect(ui.html()).not.toContain("PRIVATE_CANARY"); expect(posts).toHaveLength(1)
  } finally { ui.dispose() }
})

test("demo与非受管AR-F不刷新或POST；SSR演示保持原边界", async () => {
  setDemoReadOnly(true)
  const readonly = harness()
  try { readonly.draw(); finish(); readonly.draw(); await readonly.settle(); expect(reads).toHaveLength(0); expect(readonly.html()).toContain("录制演示") } finally { readonly.dispose() }
  expect(renderToStaticMarkup(React.createElement(ReportExport, { workspaceId: "workspace-a", delivery }))).toContain("录制演示")
  setDemoReadOnly(false)
  const arci = harness({ workspaceId: "workspace-a", delivery: { ...delivery, environment: { ar_f: "experimental" } } })
  try { arci.draw(); finish(); arci.draw(); await arci.settle(); expect(arci.html()).toContain("AR-F"); expect(reads).toHaveLength(0); expect(modelReads).toHaveLength(0); expect(posts).toHaveLength(0) } finally { arci.dispose() }
})

test("受管交付初次读取论文表候选失败时仍保留下载复现包入口且不放入alert内", async () => {
  a.reportModelCandidates = () => Promise.reject(Error("读取候选失败"))
  const managed = { ...delivery, ledger: { managed: { runId: "run-1" } } } as Delivery
  const ui = harness({ workspaceId: "workspace-a", delivery: managed })
  try {
    ui.draw(); await ui.settle()
    const html = ui.html()
    expect(html).toContain("读取候选失败")
    expect(html).toContain("下载复现包")
    expect(html.match(/下载复现包/g)?.length).toBe(1)
    expect(html.match(/<div role="alert"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "").not.toContain("下载复现包")
  } finally { ui.dispose() }
})

test("已有 current 报告时更新失败仍展示错误横幅且不吞错；小数位数可清空重输不弹回0", async () => {
  const ui = harness()
  try {
    ui.draw(); await ui.settle()
    expect(ui.current()?.id).toBe("saved-new")

    // 清空小数位数后保持为空，不立刻弹回 "0"
    const precInput = () => ui.find(n => n.type === "input" && n.props.type === "number")
    expect(precInput()?.props.value).toBe("3")
    precInput().props.onChange({ target: { value: "" } }); ui.draw()
    expect(precInput()?.props.value).toBe("")
    // 再输入新数字 5
    precInput().props.onChange({ target: { value: "5" } }); ui.draw()
    expect(precInput()?.props.value).toBe("5")

    // 更新报告失败：即便 current 已存在，也必须渲染 role="alert" 错误横幅
    a.createReport = () => Promise.reject(Error("更新排版超时，请稍后重试"))
    ui.find(n => n.type === "form").props.onSubmit({ preventDefault() {} })
    await ui.settle()
    const html = ui.html()
    expect(ui.current()?.id).toBe("saved-new")
    expect(html).toContain('role="alert"')
    expect(html).toContain("更新排版超时，请稍后重试")
  } finally { ui.dispose() }
})
