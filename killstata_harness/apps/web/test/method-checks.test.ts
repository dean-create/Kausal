// 真实组件hooks/handler；只替换React dispatcher与API，无Native/Provider/Python。
import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { MethodCheckRecord, MethodChecksResponse, MethodPackageSummary } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"

const a = api as any, original = { ...a }
afterEach(() => { Object.assign(a, original); setDemoReadOnly(false) })
const workspaceId = "11111111-1111-4111-8111-111111111111", other = "22222222-2222-4222-8222-222222222222", packageId = "33333333-3333-4333-8333-333333333333", contentHash = "a".repeat(64)
const q = (selfCheck: MethodPackageSummary["qualification"]["selfCheck"] = "not_run") => ({ candidate: true as const, selfCheck, independent: "unverified" as const })
const record = (outcome: MethodCheckRecord["outcome"] = "passed"): MethodCheckRecord => ({ schema: "killstata_method_check", version: 1, checkId: other, workspaceId, packageId, contentHash, kind: "self_check", outcome,
  reasonCode: outcome === "passed" ? "script_completed" : outcome === "failed" ? "script_failed" : "cleanup_unconfirmed", exitCode: outcome === "passed" ? 0 : outcome === "failed" ? 1 : null,
  startedAt: 1, completedAt: 2, checkerSHA256: "b".repeat(64), environment: { fingerprint: "c".repeat(64), pythonVersion: "3.12.0", dependencies: [{ name: "pandas", declared: "2.2.3", actual: "2.2.3" }] } })
const response = (selfCheck: MethodPackageSummary["qualification"]["selfCheck"] = "not_run", records: MethodCheckRecord[] = []): MethodChecksResponse => ({ schema: "killstata_method_checks_response", version: 1, workspaceId, packageId, contentHash, qualification: q(selfCheck), records })
const summary = (selfCheck: MethodPackageSummary["qualification"]["selfCheck"] = "not_run"): MethodPackageSummary => ({ packageId, revision: 1, contentHash, name: "合成方法", description: "仅合成数据", tags: [], qualification: q(selfCheck) })
const nodes = (tree: any): any[] => Array.isArray(tree) ? tree.flatMap(nodes) : tree && typeof tree === "object" && tree.props ? [tree, ...nodes(tree.props.children)] : []
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
type Props = { workspaceId: string; packageId: string; contentHash: string; onChecked?: (packages: MethodPackageSummary[]) => void }
async function feature() { expect(existsSync(path.join(import.meta.dir, "../src/components/MethodChecks.tsx")), "缺少方法自检组件").toBe(true); return import("../src/components/MethodChecks") }
function defaults() { setDemoReadOnly(false); a.methodChecks = () => Promise.resolve(response()); a.createMethodCheck = () => Promise.resolve(record()); a.methodPackages = () => Promise.resolve([summary()]) }
function harness(Component: (props: Props) => any, onChecked?: Props["onChecked"]) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE, cells: any[] = [], effects: any[] = []
  let cursor = 0, tree: any, props: Props = { workspaceId, packageId, contentHash, onChecked }, disposed = false, updates = 0
  const dispatcher = {
    useState(initial: any) { const i = cursor++; if (!(i in cells)) cells[i] = { value: typeof initial === "function" ? initial() : initial }; return [cells[i].value, (v: any) => { if (disposed) updates++; cells[i].value = typeof v === "function" ? v(cells[i].value) : v }] },
    useRef(initial: any) { const i = cursor++; return (cells[i] ??= { value: { current: initial } }).value },
    useEffect(effect: any, deps: any[]) { const i = cursor++, old = cells[i]; if (!old || deps.some((v, n) => !Object.is(v, old.deps[n]))) effects.push({ i, effect, deps }) },
  }
  const draw = () => { cursor = 0; const old = internal.H; internal.H = dispatcher; try { tree = Component(props) } finally { internal.H = old }; for (const next of effects.splice(0)) { cells[next.i]?.cleanup?.(); cells[next.i] = { deps: next.deps, cleanup: next.effect() } }; return tree }
  return { draw, html: () => renderToStaticMarkup(tree), find: (label: string) => nodes(tree).find(n => n.props["aria-label"] === label),
    change: (next: Partial<Props>) => { props = { ...props, ...next }; draw(); draw() }, settle: async () => { await new Promise(resolve => setTimeout(resolve, 0)); draw(); draw() },
    dispose: () => { disposed = true; for (const cell of cells) cell?.cleanup?.() }, updates: () => updates }
}

test("initial read shows current backend qualification without executing or requiring enabled", async () => {
  const { MethodChecks } = await feature(); defaults(); const reads: any[] = [], creates: any[] = [], catalogs: any[] = []
  a.methodChecks = (...args: any[]) => { reads.push(args); return Promise.resolve(response()) }; a.createMethodCheck = (...args: any[]) => { creates.push(args); return Promise.resolve(record()) }; a.methodPackages = (...args: any[]) => { catalogs.push(args); return Promise.resolve([]) }
  const ui = harness(MethodChecks)
  try {
    ui.draw(); expect(ui.find("运行包内自检").props.disabled).toBe(true); await ui.settle()
    expect(reads[0].slice(0, 3)).toEqual([workspaceId, packageId, contentHash]); expect(reads[0][3]).toBeInstanceOf(AbortSignal)
    expect([creates.length, catalogs.length]).toEqual([0, 0]); expect(ui.find("运行包内自检").props.disabled).toBe(false)
    for (const text of ["自检未运行", "尚未独立核验", "脚本正常结束", "不代表方法正确"]) expect(ui.html()).toContain(text)
    expect(ui.html()).toContain("min-w-0"); expect(ui.html()).not.toContain("启用后")
  } finally { ui.dispose() }
})

test("独立动作提交确切版本并展示三组结果；旧通过记录不能覆盖已失效资格", async () => {
  const { MethodChecks } = await feature(); defaults(); const posts: any[][] = []; let phase = 0
  const attempted: MethodCheckRecord = { ...record(), kind: "independent", reasonCode: "comparison_matched", suite: { id: "ar-f-synthetic", version: "1",
    cases: [{ id: "bounded", status: "matched" }, { id: "two_rays", status: "matched" }, { id: "all_real", status: "matched" }] } }
  a.methodChecks = async () => ({ ...response("not_run", phase ? [attempted] : []), independentAvailable: true, qualification: { ...q(), independent: ["unverified", "passed", "stale"][phase] } })
  a.createMethodCheck = async (...args: any[]) => { posts.push(args); phase = 1; return attempted }
  a.methodPackages = async () => [{ ...summary(), qualification: { ...q(), independent: "passed" } }]
  const ui = harness(MethodChecks)
  try {
    ui.draw(); await ui.settle(); expect(posts).toHaveLength(0); ui.find("运行独立核验").props.onClick(); await ui.settle()
    expect(posts).toHaveLength(1); expect(posts[0]!.slice(0, 4)).toEqual([workspaceId, packageId, contentHash, { kind: "independent" }])
    expect(ui.html()).toContain("包外合成核验通过"); expect(ui.html()).toContain("有界区间匹配 · 双尾区间匹配 · 全实数匹配")
    phase = 2; ui.find("刷新自检记录").props.onClick(); ui.draw(); await ui.settle()
    expect(ui.html()).toContain("独立资格已失效"); expect(ui.html()).toContain("三组参考均匹配"); expect(ui.html()).not.toContain("包外合成核验通过")
  } finally { ui.dispose() }
})

test("same DOM double click sends one explicit POST and HTTP201 failed remains failed", async () => {
  const { MethodChecks } = await feature(); defaults(); const gate = deferred<MethodCheckRecord>(), creates: any[] = [], callbacks: any[] = []; let reads = 0
  a.methodChecks = () => Promise.resolve(++reads === 1 ? response() : response("failed", [record("failed")]))
  a.createMethodCheck = (...args: any[]) => { creates.push(args); return gate.promise }; a.methodPackages = () => Promise.resolve([summary("failed")])
  const ui = harness(MethodChecks, packages => callbacks.push(packages))
  try {
    ui.draw(); await ui.settle(); const click = ui.find("运行包内自检").props.onClick, first = click(), second = click()
    expect(creates).toHaveLength(1); expect(creates[0].slice(0, 4)).toEqual([workspaceId, packageId, contentHash, { kind: "self_check" }]); expect(creates[0][4]).toBeInstanceOf(AbortSignal)
    gate.resolve(record("failed")); await Promise.all([first, second]); await ui.settle()
    expect(reads).toBe(2); expect(callbacks).toEqual([[summary("failed")]]); expect(ui.html()).toContain("包内自检失败"); expect(ui.html()).toContain("退出码 1"); expect(ui.html()).not.toContain("包内自检通过")
  } finally { ui.dispose() }
})

test("only refreshed current qualification can pass; stale history never claims current pass", async () => {
  const { MethodChecks } = await feature(); defaults(); let phase = 0
  a.methodChecks = () => Promise.resolve(phase === 0 ? response() : response(phase === 1 ? "passed" : "stale", [record()]))
  a.createMethodCheck = () => { phase = 1; return Promise.resolve(record()) }; a.methodPackages = () => Promise.resolve([summary("passed")])
  const ui = harness(MethodChecks)
  try {
    ui.draw(); await ui.settle(); await ui.find("运行包内自检").props.onClick(); await ui.settle(); expect(ui.html()).toContain("包内自检通过")
    phase = 2; ui.find("刷新自检记录").props.onClick(); ui.draw(); await ui.settle()
    expect(ui.html()).toContain("包内自检已失效"); expect(ui.html()).toContain("历史尝试"); expect(ui.html()).toContain("脚本正常结束"); expect(ui.html()).not.toContain("包内自检通过")
  } finally { ui.dispose() }
})

test("invalid response scope, schema, qualification, passed exit and oversized history are rejected", async () => {
  const { MethodChecks } = await feature()
  const invalid: any[] = [{ ...response(), schema: "wrong" }, { ...response(), workspaceId: other }, { ...response(), packageId: other }, { ...response(), contentHash: "d".repeat(64) }, { ...response(), qualification: { ...q("passed"), independent: "passed" } }, { ...response(), qualification: { ...q(), candidate: false } }, response("passed", [{ ...record(), exitCode: null }]), response("passed", [{ ...record(), exitCode: 2 }]), response("passed", [{ ...record(), checkerSHA256: "bad" }]), response("passed", [{ ...record(), environment: null }]), response("passed", [{ ...record(), environment: { ...record().environment!, dependencies: [{ name: "pandas", declared: "2", actual: "1" }] } }]), response("passed", Array.from({ length: 201 }, () => record()))]
  for (const value of invalid) {
    defaults(); a.methodChecks = () => Promise.resolve(value); const ui = harness(MethodChecks)
    try { ui.draw(); await ui.settle(); expect(ui.html()).toContain("归属或格式不一致"); expect(ui.html()).not.toContain("包内自检通过"); expect(ui.find("运行包内自检").props.disabled).toBe(true) } finally { ui.dispose() }
  }
})

test("bad POST receipts cannot pass or refresh parent even when later GET says passed", async () => {
  const { MethodChecks } = await feature()
  for (const invalid of [{ ...record(), workspaceId: other }, { ...record(), schema: "wrong" }, { ...record(), contentHash: "d".repeat(64) }, { ...record(), outcome: "unknown" }, { ...record(), exitCode: null }, { ...record(), exitCode: 7 }, { ...record(), exitCode: NaN }]) {
    defaults(); let reads = 0, catalogs = 0; const callbacks: any[] = []
    a.methodChecks = () => Promise.resolve(++reads === 1 ? response() : response("passed", [record()])); a.createMethodCheck = () => Promise.resolve(invalid); a.methodPackages = () => { catalogs++; return Promise.resolve([summary("passed")]) }
    const ui = harness(MethodChecks, values => callbacks.push(values))
    try { ui.draw(); await ui.settle(); await ui.find("运行包内自检").props.onClick(); await ui.settle(); expect(reads).toBe(2); expect(catalogs).toBe(1); expect(callbacks).toEqual([]); expect(ui.html()).toContain("归属或格式不一致"); expect(ui.html()).not.toContain("包内自检通过") } finally { ui.dispose() }
  }
})

test("POST errors refresh failed attempts and catalog, preserve unknown exit and hide arbitrary errors", async () => {
  const { MethodChecks } = await feature(); defaults(); let reads = 0; const callbacks: any[] = []
  a.methodChecks = () => Promise.resolve(++reads === 1 ? response() : response("unavailable", [record("unavailable")]))
  a.createMethodCheck = () => Promise.reject(Object.assign(Error("PRIVATE_CANARY /private/secret.py <script>bad()</script>"), { status: 503 }))
  a.methodPackages = () => Promise.resolve([summary("unavailable")]); const ui = harness(MethodChecks, values => callbacks.push(values))
  try {
    ui.draw(); await ui.settle(); await ui.find("运行包内自检").props.onClick(); await ui.settle()
    expect(reads).toBe(2); expect(callbacks).toEqual([[summary("unavailable")]])
    for (const text of ["不可用", "退出码未知", "清理未确认"]) expect(ui.html()).toContain(text)
    for (const text of ["PRIVATE_CANARY", "/private/secret.py", "<script>", "退出码 0", "包内自检通过"]) expect(ui.html()).not.toContain(text)
  } finally { ui.dispose() }
})

test("workspace/package/hash switch aborts pending work and stale DOM never posts or updates parent", async () => {
  const { MethodChecks } = await feature()
  for (const next of [{ workspaceId: other }, { packageId: other }, { contentHash: "d".repeat(64) }]) {
    defaults(); const gate = deferred<MethodCheckRecord>(), requests: any[] = [], callbacks: any[] = []
    a.createMethodCheck = (...args: any[]) => { requests.push(args); return gate.promise }
    const ui = harness(MethodChecks, values => callbacks.push(values))
    try {
      ui.draw(); await ui.settle(); const stale = ui.find("运行包内自检").props.onClick, pending = stale()
      ui.change(next); expect(requests[0][4].aborted).toBe(true); await stale(); expect(requests).toHaveLength(1)
      gate.resolve(record()); await pending; await ui.settle(); expect(callbacks).toEqual([]); expect(ui.html()).not.toContain("包内自检通过")
    } finally { ui.dispose() }
  }
})

test("cancel, demo and unmount abort both reads and mutations and ignore late successes", async () => {
  const { MethodChecks } = await feature()
  for (const action of ["cancel", "demo", "unmount"] as const) {
    defaults(); const gate = deferred<MethodCheckRecord>(), calls: any[] = [], callbacks: any[] = []
    a.createMethodCheck = (...args: any[]) => { calls.push(args); return gate.promise }
    const ui = harness(MethodChecks, values => callbacks.push(values))
    try {
      ui.draw(); await ui.settle(); const click = ui.find("运行包内自检").props.onClick, pending = click(); ui.draw()
      if (action === "cancel") ui.find("取消自检").props.onClick()
      if (action === "demo") { setDemoReadOnly(true); ui.draw(); ui.draw() }
      if (action === "unmount") ui.dispose()
      expect(calls[0][4].aborted).toBe(true); gate.resolve(record()); await pending
      if (action !== "unmount") await ui.settle()
      await click(); expect(calls).toHaveLength(1); expect(callbacks).toEqual([]); expect(ui.html()).not.toContain("包内自检通过"); expect(ui.updates()).toBe(0)
    } finally { if (action !== "unmount") ui.dispose() }
  }
  for (const action of ["scope", "demo", "unmount"] as const) {
    defaults(); const read = deferred<MethodChecksResponse>(), reads: any[] = []; a.methodChecks = (...args: any[]) => { reads.push(args); return read.promise }
    const ui = harness(MethodChecks)
    ui.draw()
    if (action === "scope") ui.change({ workspaceId: other })
    if (action === "demo") { setDemoReadOnly(true); ui.draw(); ui.draw() }
    if (action === "unmount") ui.dispose()
    expect(reads[0][3].aborted).toBe(true); read.resolve(response("passed", [record()])); await new Promise(resolve => setTimeout(resolve, 0))
    if (action !== "unmount") { await ui.settle(); expect(ui.html()).not.toContain("包内自检通过"); ui.dispose() }
    expect(ui.updates()).toBe(0)
  }
})

test("history is bounded in the view and invalid catalog cannot reach parent or show success", async () => {
  const { MethodChecks } = await feature(); defaults()
  const records = Array.from({ length: 25 }, (_, i) => ({ ...record(), checkId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, startedAt: i, completedAt: i + 1 }))
  a.methodChecks = () => Promise.resolve(response("stale", records)); const ui = harness(MethodChecks)
  try { ui.draw(); await ui.settle(); expect((ui.html().match(/历史尝试 ·/g) ?? []).length).toBe(20); expect(ui.html()).toContain("25"); expect(ui.html()).not.toContain("包内自检通过") } finally { ui.dispose() }
  defaults(); let reads = 0; const callbacks: any[] = []
  a.methodChecks = () => Promise.resolve(++reads === 1 ? response() : response("passed", [record()])); a.methodPackages = () => Promise.resolve([summary(), summary()])
  const bad = harness(MethodChecks, values => callbacks.push(values))
  try { bad.draw(); await bad.settle(); await bad.find("运行包内自检").props.onClick(); await bad.settle(); expect(callbacks).toEqual([]); expect(bad.html()).toContain("归属或格式不一致"); expect(bad.html()).not.toContain("包内自检通过") } finally { bad.dispose() }
})
