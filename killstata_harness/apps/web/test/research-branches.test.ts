import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ResearchBranchCandidate, ResearchBranchOrigin, ResearchBranchPreview, ResearchBranchRecord, ResearchBranchSource } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"

const a = api as any, savedAPI = { ...a }
afterEach(() => { for (const name of Object.keys(a)) if (!(name in savedAPI)) delete a[name]; Object.assign(a, savedAPI); setDemoReadOnly(false) })
const w = "11111111-1111-4111-8111-111111111111", t = "22222222-2222-4222-8222-222222222222", run = "33333333-3333-4333-8333-333333333333", child = "44444444-4444-4444-8444-444444444444", childThread = "55555555-5555-4555-8555-555555555555", branch = "66666666-6666-4666-8666-666666666666", sha = "a".repeat(64), basisSHA = "b".repeat(64)
const candidate: ResearchBranchCandidate = { runId: run, turnId: "original-turn", specId: "c".repeat(16), resultSHA256: sha, dependent: "y", explanatory: ["x"], controls: ["control"], fixedEffects: ["firm"], clusterBy: [], nobs: 48, eligible: true, reason: null }
const source: ResearchBranchSource = { workspaceId: w, threadId: t, turnId: candidate.turnId, runId: run, specId: candidate.specId, specRevision: 1, resultSHA256: sha }
const preview: ResearchBranchPreview = { basisSHA256: basisSHA, card: { title: "原完整主规格", rows: [{ label: "被解释变量", value: "y" }, { label: "样本范围", value: "保留原始行；不要缩尾" }, { label: "第四步单位", value: "<script>user_text()</script> 单位 x 0.001" }] }, basis: {
  schema: "killstata_branch_basis", version: 1, source, spec: { dependent: "y", explanatory: ["x"], controls: ["control"], sample: "原样本", fixedEffects: ["firm"], clusterBy: [], inference: "IID", identification: "未作因果承诺" },
  decision: { id: candidate.specId, at: 1, sha256: sha, binding: { preparedRunId: run, productDigest: sha, contextDigest: sha, baseInstructionsSHA256: sha, developerInstructionsSHA256: sha, conventionsSHA256: sha }, answers: [], answerEvidence: "unknown" },
  inputs: [{ name: "panel", inputName: "公开面板.csv", sha256: sha, bytes: 1234, confirmation: null, effectiveReadSHA256: sha }], processing: { planHash: sha, previewDigest: sha, previewSHA256: sha, prefixHashes: [sha], finalProof: { rows: 48 } },
  code: { digest: sha, files: [] }, product: { digest: sha, contextDigest: sha, baseInstructionsSHA256: sha, developerInstructionsSHA256: sha, conventionsSHA256: sha }, environment: { declared: { python: "3.12" }, previewPythonSHA256: sha, platform: null, effectiveEnv: null, cacheReusable: false }, artifacts: [{ path: "managed/original/model.result.json", sha256: sha, bytes: 100 }], sourceFiles: [],
} }
const makeRecord = (clientActionId: string): ResearchBranchRecord => ({ schema: "killstata_research_branch", version: 1, branchId: branch, clientActionId, createdAt: 1, source: { ...source }, child: { workspace: { id: child, name: "新设定", createdAt: 1 }, threadId: childThread }, basisSHA256: basisSHA, copySHA256: sha, templateEquivalent: true, creationGrantsExecution: false })
const historyEntry = (record: ResearchBranchRecord) => ({ clientActionId: record.clientActionId, at: 1, name: record.child.workspace.name, expectedResultSHA256: sha, expectedBasisSHA256: basisSHA, status: "created", record, error: null })
const nodes = (tree: any): any[] => Array.isArray(tree) ? tree.flatMap(nodes) : tree && typeof tree === "object" && tree.props ? [tree, ...nodes(tree.props.children)] : []
function deferred<T>() { let resolve!: (value: T) => void, reject!: (reason: unknown) => void; const promise = new Promise<T>((r, j) => { resolve = r; reject = j }); return { promise, resolve, reject } }
async function feature() { expect(existsSync(path.resolve(import.meta.dir, "../src/components/ResearchBranches.tsx")), "缺少研究分支界面").toBe(true); return import("../src/components/ResearchBranches") }
function defaults() {
  a.branchRuns = () => Promise.resolve({ runs: [candidate], nextOffset: null, unavailable: 0 }); a.branchBasis = () => Promise.resolve(preview)
  a.branchHistory = () => Promise.resolve({ entries: [], nextOffset: null }); a.branchOrigin = () => Promise.reject(Object.assign(Error("普通工作区"), { status: 404 }))
  a.createResearchBranch = () => { throw Error("not requested") }
}
function harness(Component: (props: any) => any) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE, cells: any[] = [], effects: any[] = [], opened: any[] = [], originals: any[] = []
  let cursor = 0, tree: any, props = { workspaceId: w, threadId: t, onOpenBranch: async (r: any) => { opened.push(r) }, onOpenSource: async (s: any) => { originals.push(s) } }
  const dispatcher = {
    useState(initial: any) { const i = cursor++; if (!(i in cells)) cells[i] = { value: typeof initial === "function" ? initial() : initial }; return [cells[i].value, (v: any) => { cells[i].value = typeof v === "function" ? v(cells[i].value) : v }] },
    useRef(initial: any) { const i = cursor++; return (cells[i] ??= { value: { current: initial } }).value },
    useEffect(effect: any, deps: any[]) { const i = cursor++, old = cells[i]; if (!old || deps.some((v, n) => !Object.is(v, old.deps[n]))) effects.push({ i, effect, deps }) },
  }
  const draw = () => { cursor = 0; const original = internal.H; internal.H = dispatcher; try { tree = Component(props) } finally { internal.H = original }; for (const next of effects.splice(0)) { cells[next.i]?.cleanup?.(); cells[next.i] = { deps: next.deps, cleanup: next.effect() } }; return tree }
  return { draw, opened, originals, all: () => nodes(tree), html: () => renderToStaticMarkup(tree), find: (label: string) => nodes(tree).find(n => n.props["aria-label"] === label),
    change: (next: Partial<typeof props>) => { props = { ...props, ...next }; draw(); draw() }, settle: async () => { await new Promise(resolve => setTimeout(resolve, 0)); draw(); draw() }, dispose: () => { for (const cell of cells) cell?.cleanup?.() },
  }
}
async function choose(ui: ReturnType<typeof harness>, index = 1) {
  const select = ui.find("父运行与结果版本"), options = nodes(select).filter(node => node.type === "option")
  select.props.onChange({ target: { value: options[index]!.props.value } }); ui.draw(); await ui.settle()
}

test("完整来源卡保留全部中文行、输入版本和未知，不将用户原文当HTML或child批准", async () => {
  const { BranchBasisView } = await feature(), html = renderToStaticMarkup(React.createElement(BranchBasisView, { preview }))
  for (const text of ["原完整主规格", "保留原始行；不要缩尾", "第四步单位", "公开面板.csv", "未知", run, sha, basisSHA]) expect(html).toContain(text)
  expect(html).toContain("&lt;script&gt;"); expect(html).not.toContain("<script>"); expect(html).not.toContain("你已批准")
  expect(html).toContain("min-w-0"); expect(html).toContain("break-all")
})

test("只有明确选择、完整预览和有效名称才可创建，同body不确定重试用同action且显式打开", async () => {
  const { ResearchBranches } = await feature(); defaults(); const calls: any[] = []
  a.createResearchBranch = (...args: any[]) => { calls.push(args); return calls.length === 1 ? Promise.reject(Error("网络未确认")) : Promise.resolve(makeRecord(args[3].clientActionId)) }
  const ui = harness(ResearchBranches)
  try {
    ui.draw(); await ui.settle(); expect(ui.find("创建独立分支").props.disabled).toBe(true); expect(calls).toHaveLength(0)
    await choose(ui); expect(ui.html()).toContain("原完整主规格")
    ui.find("分支名称").props.onChange({ target: { value: "   " } }); ui.draw(); await ui.find("创建独立分支").props.onClick(); await ui.settle(); expect(calls).toHaveLength(0)
    ui.find("分支名称").props.onChange({ target: { value: "新设定" } }); ui.draw(); await ui.find("创建独立分支").props.onClick(); await ui.settle()
    expect(calls[0].slice(0, 3)).toEqual([w, t, run]); expect(calls[0][3]).toMatchObject({ expectedResultSHA256: sha, expectedBasisSHA256: basisSHA, name: "新设定" })
    await ui.find("创建独立分支").props.onClick(); await ui.settle(); expect(calls[1][3]).toEqual(calls[0][3]); expect(ui.opened).toEqual([])
    await ui.find("打开新分支").props.onClick(); expect(ui.opened[0].creationGrantsExecution).toBe(false)
    ui.find("分支名称").props.onChange({ target: { value: "另一个名称" } }); ui.draw(); await ui.find("创建独立分支").props.onClick(); await ui.settle()
    expect(calls[2][3].clientActionId).not.toBe(calls[0][3].clientActionId)
  } finally { ui.dispose() }
})

test("workspace/thread与demo切换拒绝迟到catalog和origin，刷新/卸载会abort请求", async () => {
  const { ResearchBranches } = await feature(); defaults(); const catalogs: any[] = [], origins: any[] = []
  a.branchRuns = (...args: any[]) => { const gate = deferred<any>(); catalogs.push({ args, gate }); return gate.promise }
  a.branchOrigin = (...args: any[]) => { const gate = deferred<any>(); origins.push({ args, gate }); return gate.promise }
  const ui = harness(ResearchBranches)
  try {
    ui.draw(); ui.change({ workspaceId: child, threadId: childThread }); expect(catalogs[0].args[3].aborted).toBe(true); expect(origins[0].args[1].aborted).toBe(true)
    catalogs[1].gate.resolve({ runs: [], nextOffset: null, unavailable: 0 }); origins[1].gate.reject(Object.assign(Error("none"), { status: 404 })); await ui.settle()
    catalogs[0].gate.resolve({ runs: [candidate], nextOffset: null, unavailable: 0 }); origins[0].gate.resolve({ record: makeRecord("77777777-7777-4777-8777-777777777777"), preview }); await ui.settle()
    expect(ui.html()).not.toContain("原完整主规格"); expect(ui.find("父运行与结果版本").props.value).toBe("")
    ui.find("刷新分支").props.onClick(); ui.draw(); expect(catalogs).toHaveLength(3)
    setDemoReadOnly(true); ui.draw(); ui.draw(); expect(catalogs[2].args[3].aborted).toBe(true)
    expect(ui.html()).toContain("录制演示"); expect(ui.html()).not.toContain("<form")
    const count = catalogs.length; ui.dispose(); expect(catalogs).toHaveLength(count)
  } finally { ui.dispose() }
})

test("选择变化abort旧预览/历史/create并拒迟到结果，相同run换SHA也清掉旧选择", async () => {
  const { ResearchBranches } = await feature(); defaults(); const pages: any[] = [], bases: any[] = [], histories: any[] = [], creates: any[] = []
  a.branchRuns = (...args: any[]) => { const gate = deferred<any>(); pages.push({ args, gate }); return gate.promise }
  a.branchBasis = (...args: any[]) => { const gate = deferred<any>(); bases.push({ args, gate }); return gate.promise }
  a.branchHistory = (...args: any[]) => { const gate = deferred<any>(); histories.push({ args, gate }); return gate.promise }
  a.createResearchBranch = (...args: any[]) => { const gate = deferred<any>(); creates.push({ args, gate }); return gate.promise }
  const ui = harness(ResearchBranches)
  try {
    ui.draw(); pages[0].gate.resolve({ runs: [candidate], nextOffset: 20, unavailable: 0 }); await ui.settle(); await choose(ui)
    bases[0].gate.resolve(preview); histories[0].gate.resolve({ entries: [], nextOffset: null }); await ui.settle()
    ui.find("分支名称").props.onChange({ target: { value: "新设定" } }); ui.draw(); ui.find("创建独立分支").props.onClick(); ui.draw()
    ui.find("更多父运行").props.onClick(); pages[1].gate.resolve({ runs: [{ ...candidate, resultSHA256: "d".repeat(64) }], nextOffset: null, unavailable: 0 }); await ui.settle()
    expect(ui.find("父运行与结果版本").props.value).toBe(""); expect(creates[0].args[4].aborted).toBe(true); expect(bases[0].args[4].aborted).toBe(true); expect(histories[0].args[4].aborted).toBe(true)
    creates[0].gate.resolve(makeRecord(creates[0].args[3].clientActionId)); await ui.settle(); expect(ui.find("打开新分支")).toBeUndefined(); expect(ui.opened).toEqual([])
  } finally { ui.dispose() }
})

test("取消只声明请求，迟到create不成功；后台记录可显示已commit及保留失败历史", async () => {
  const { ResearchBranches } = await feature(); defaults(); const creates: any[] = [], histories: any[] = []
  a.branchHistory = (...args: any[]) => { const gate = deferred<any>(); histories.push({ args, gate }); return gate.promise }
  a.createResearchBranch = (...args: any[]) => { const gate = deferred<any>(); creates.push({ args, gate }); return gate.promise }
  const ui = harness(ResearchBranches)
  try {
    ui.draw(); await ui.settle(); await choose(ui); histories[0].gate.resolve({ entries: [], nextOffset: null }); await ui.settle()
    ui.find("分支名称").props.onChange({ target: { value: "新设定" } }); ui.draw(); ui.find("创建独立分支").props.onClick(); ui.draw()
    ui.find("取消创建请求").props.onClick(); ui.draw(); expect(creates[0].args[4].aborted).toBe(true); expect(ui.html()).toContain("已请求取消"); expect(ui.html()).not.toContain("进程已退出")
    const record = makeRecord(creates[0].args[3].clientActionId)
    creates[0].gate.resolve(record); await ui.settle(); expect(ui.find("打开新分支")).toBeUndefined()
    const failed = { ...historyEntry(record), clientActionId: "88888888-8888-4888-8888-888888888888", status: "failed", record: null, error: { code: "branch_changed", message: "原来源变化" } }
    histories.at(-1).gate.resolve({ entries: [historyEntry(record), failed], nextOffset: 20 }); await ui.settle()
    expect(ui.html()).toContain("已创建"); expect(ui.html()).toContain("原来源变化"); expect(ui.html()).toContain("创建失败")
    expect(ui.find("更多创建记录")).toBeDefined(); expect(ui.opened).toEqual([])
  } finally { ui.dispose() }
})

test("错scope/hash/clientAction、共享child身份与带批准的响应真正拒绝", async () => {
  const { ResearchBranches } = await feature(); defaults(); const calls: any[] = []
  const mutations = [(r: any) => r.source.threadId = childThread, (r: any) => r.source.resultSHA256 = "d".repeat(64), (r: any) => r.basisSHA256 = sha, (r: any) => r.clientActionId = branch, (r: any) => r.child.workspace.id = w, (r: any) => r.creationGrantsExecution = true]
  let mutation = mutations[0]
  a.createResearchBranch = (...args: any[]) => { calls.push(args); const record = makeRecord(args[3].clientActionId); mutation(record); return Promise.resolve(record) }
  const ui = harness(ResearchBranches)
  try {
    ui.draw(); await ui.settle(); await choose(ui); ui.find("分支名称").props.onChange({ target: { value: "新设定" } }); ui.draw()
    for (const change of mutations) { mutation = change; await ui.find("创建独立分支").props.onClick(); await ui.settle(); expect(ui.find("打开新分支")).toBeUndefined(); expect(ui.html()).toContain("归属或格式不一致") }
    expect(calls).toHaveLength(mutations.length); expect(ui.opened).toEqual([])
  } finally { ui.dispose() }
})

test("当前child来源详情无parent读取依赖，打开原研究失败仍保留固定卡和错误", async () => {
  const { ResearchBranches } = await feature(); defaults()
  const record = makeRecord("77777777-7777-4777-8777-777777777777"), origin: ResearchBranchOrigin = { record, preview }
  a.branchOrigin = () => Promise.resolve(origin)
  const ui = harness(ResearchBranches)
  try {
    ui.change({ workspaceId: child, threadId: childThread, onOpenSource: async () => { throw Error("原研究已移走") } }); await ui.settle()
    expect(ui.html()).toContain("此分支的原研究"); expect(ui.html()).toContain("保留原始行；不要缩尾")
    await ui.find("打开原研究").props.onClick(); await ui.settle()
    expect(ui.html()).toContain("原研究已移走"); expect(ui.html()).toContain("原完整主规格")
  } finally { ui.dispose() }
})

test("候选分页保留旧行及无法核对计数，迟到basis与坏card拒收，旧版不可创建", async () => {
  const { ResearchBranches } = await feature(); defaults()
  const otherRun = "99999999-9999-4999-8999-999999999999", oldRun = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", bases: any[] = [], pages: any[] = [], calls: any[] = []
  const other = { ...candidate, runId: otherRun, turnId: "other-turn", resultSHA256: "d".repeat(64) }
  a.branchRuns = (...args: any[]) => { pages.push(args); return Promise.resolve(args[2] ? { runs: [other, { ...candidate, runId: oldRun, eligible: false, reason: "旧版来源不足" }], nextOffset: null, unavailable: 2 } : { runs: [candidate], nextOffset: 20, unavailable: 2 }) }
  a.branchBasis = (...args: any[]) => { const gate = deferred<any>(); bases.push({ args, gate }); return gate.promise }
  a.createResearchBranch = (...args: any[]) => { calls.push(args); return Promise.resolve(null) }
  const ui = harness(ResearchBranches)
  try {
    ui.draw(); await ui.settle(); expect(ui.html()).toContain("本次有2份运行记录暂无法核对")
    await choose(ui); ui.find("更多父运行").props.onClick(); await ui.settle()
    expect(pages[1].slice(0, 3)).toEqual([w, t, 20]); expect(nodes(ui.find("父运行与结果版本")).filter(node => node.type === "option")).toHaveLength(4)
    await choose(ui, 2); expect(bases[0].args[4].aborted).toBe(true)
    bases[0].gate.resolve(preview); await ui.settle(); expect(ui.html()).not.toContain("原完整主规格")
    const bad = structuredClone(preview); bad.basis.source = { ...source, runId: otherRun, turnId: other.turnId, resultSHA256: other.resultSHA256 }; bad.card.rows[0]!.value = {} as any
    bases[1].gate.resolve(bad); await ui.settle(); expect(ui.html()).toContain("归属或格式不一致"); expect(ui.find("创建独立分支").props.disabled).toBe(true)
    await choose(ui, 3); expect(ui.html()).toContain("旧版来源不足"); expect(ui.find("创建独立分支").props.disabled).toBe(true); expect(bases).toHaveLength(2); expect(calls).toEqual([])
  } finally { ui.dispose() }
})

test("选择已切换但旧DOM尚未提交时，旧打开按钮也不能导航到旧分支", async () => {
  const { ResearchBranches } = await feature(); defaults()
  const other = { ...candidate, runId: "99999999-9999-4999-8999-999999999999" }
  a.branchRuns = () => Promise.resolve({ runs: [candidate, other], nextOffset: null, unavailable: 0 })
  a.createResearchBranch = (...args: any[]) => Promise.resolve(makeRecord(args[3].clientActionId))
  const ui = harness(ResearchBranches)
  try {
    ui.draw(); await ui.settle(); await choose(ui)
    await ui.find("创建独立分支").props.onClick(); await ui.settle()
    const opening = ui.find("打开新分支").props.onClick, select = ui.find("父运行与结果版本"), options = nodes(select).filter(node => node.type === "option")
    select.props.onChange({ target: { value: options[2].props.value } })
    await opening()
    expect(ui.opened).toEqual([])
  } finally { ui.dispose() }
})

test("同一父运行的不同基线预览不能替代当前分支的固定来源", async () => {
  const { ResearchBranches } = await feature(); defaults()
  const record = makeRecord("77777777-7777-4777-8777-777777777777"), wrong = structuredClone(preview)
  wrong.basisSHA256 = "d".repeat(64); wrong.card.title = "WRONG_SIBLING_BASELINE"
  a.branchOrigin = () => Promise.resolve({ record, preview: wrong })
  const ui = harness(ResearchBranches)
  try {
    ui.change({ workspaceId: child, threadId: childThread }); await ui.settle()
    expect(ui.html()).not.toContain("WRONG_SIBLING_BASELINE")
    expect(ui.html()).toContain("归属或格式不一致")
    expect(ui.find("打开原研究")).toBeUndefined()
  } finally { ui.dispose() }
})
