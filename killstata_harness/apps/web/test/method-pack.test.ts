import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { MethodDraftCandidate, MethodDraftPreview, MethodPackageDraft, MethodPackageSelection, MethodPackageSummary, MethodPackageVersion } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"

const a = api as any, originalAPI = { ...a }
afterEach(() => { for (const key of Object.keys(a)) if (!(key in originalAPI)) delete a[key]; Object.assign(a, originalAPI); setDemoReadOnly(false) })
const w = "11111111-1111-4111-8111-111111111111", w2 = "22222222-2222-4222-8222-222222222222", id = "33333333-3333-4333-8333-333333333333", id2 = "44444444-4444-4444-8444-444444444444"
const sha = "a".repeat(64), oldSHA = "b".repeat(64), draftSHA = "c".repeat(64), nextSHA = "d".repeat(64)
const draft: MethodPackageDraft = {
  schema: "killstata_method_draft", version: 1, name: "示例方法 <script>leak()</script>", description: "保存后仍需判断适用性", tags: ["面板"],
  inputContract: { description: "每行一条记录", requiredColumns: ["y", "x"], uniqueKeys: [["firm", "year"]] },
  parameters: { outcome: { type: "column", required: true, default: null, enum: null, minimum: null, maximum: null } },
  entrypoint: "method.py", resultAdapter: { kind: "json", path: null }, dependencies: { pandas: "2.3.3" }, syntheticExample: "example.py", selfCheck: "check.py", validatorRef: null,
  applicability: "仅公开合成样本", limitations: ["尚无独立核验", `<img src=x onerror="leak()"> /private/data/workspaces/${w}/outputs/draft.json`],
  files: ["method.py", "example.py", "check.py"].map(name => ({ path: name, sha256: draftSHA, bytes: 10 })),
}
const preview: MethodDraftPreview = { draft, contentHash: nextSHA, files: 3, bytes: 30 }
const version = (hash = sha, revision = 2, packageId = id): MethodPackageVersion => ({ schema: "killstata_method_package", version: 1, packageId, revision, contentHash: hash, createdAt: 1, draft: structuredClone(draft) })
const summary: MethodPackageSummary = { packageId: id, revision: 2, contentHash: sha, name: draft.name, description: draft.description, tags: draft.tags, qualification: { candidate: true, selfCheck: "not_run", independent: "unverified" } }
const drafts: MethodDraftCandidate[] = [{ path: "candidate/draft.json", sha256: draftSHA, bytes: 500 }, { path: "other.json", sha256: oldSHA, bytes: 600 }]
const selection = (revision = 0, packages: MethodPackageSelection["packages"] = [], workspaceId = w): MethodPackageSelection => ({ schema: "killstata_method_selection", version: 1, workspaceId, revision, updatedAt: revision ? 1 : null, packages })
const nodes = (tree: any): any[] => Array.isArray(tree) ? tree.flatMap(nodes) : tree && typeof tree === "object" && tree.props ? [tree, ...nodes(tree.props.children)] : []
function deferred<T>() { let resolve!: (value: T) => void, reject!: (reason: unknown) => void; const promise = new Promise<T>((r, j) => { resolve = r; reject = j }); return { promise, resolve, reject } }
async function feature() { expect(existsSync(path.resolve(import.meta.dir, "../src/components/MethodPackages.tsx")), "缺少本地方法包面板").toBe(true); return import("../src/components/MethodPackages") }
function defaults() {
  a.methodPackages = () => Promise.resolve([structuredClone(summary)])
  a.methodDrafts = () => Promise.resolve(structuredClone(drafts))
  a.methodSelection = (workspaceId: string) => Promise.resolve(selection(0, [], workspaceId))
  a.methodVersions = (packageId: string) => Promise.resolve([version(sha, 2, packageId), version(oldSHA, 1, packageId)])
  a.methodVersion = (packageId: string, hash: string) => Promise.resolve(version(hash, hash === oldSHA ? 1 : 2, packageId))
  a.previewMethodDraft = () => Promise.resolve(structuredClone(preview))
  a.saveMethodVersion = (_w: string, body: any) => Promise.resolve(version(nextSHA, body.expectedRevision + 1, body.packageId ?? id2))
  a.selectMethodVersions = (workspaceId: string, body: any) => Promise.resolve(selection(body.expectedRevision + 1, body.packages, workspaceId))
}
// 沿用既有离线组件测试：运行真实组件handler/effect，仅替换React hook dispatcher与网络边界。
function harness(Component: (props: { workspaceId: string }) => any) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE, cells: any[] = [], effects: any[] = []
  let cursor = 0, tree: any, props = { workspaceId: w }, disposed = false, updatesAfterDispose = 0
  const dispatcher = {
    useState(initial: any) { const i = cursor++; if (!(i in cells)) cells[i] = { value: typeof initial === "function" ? initial() : initial }; return [cells[i].value, (v: any) => { if (disposed) updatesAfterDispose++; cells[i].value = typeof v === "function" ? v(cells[i].value) : v }] },
    useRef(initial: any) { const i = cursor++; return (cells[i] ??= { value: { current: initial } }).value },
    useEffect(effect: any, deps: any[]) { const i = cursor++, old = cells[i]; if (!old || deps.some((v, n) => !Object.is(v, old.deps[n]))) effects.push({ i, effect, deps }) },
  }
  const draw = () => { cursor = 0; const original = internal.H; internal.H = dispatcher; try { tree = Component(props) } finally { internal.H = original }; for (const next of effects.splice(0)) { cells[next.i]?.cleanup?.(); cells[next.i] = { deps: next.deps, cleanup: next.effect() } }; return tree }
  return { draw, all: () => nodes(tree), html: () => renderToStaticMarkup(tree), find: (label: string) => nodes(tree).find(n => n.props["aria-label"] === label),
    change: (workspaceId: string) => { props = { workspaceId }; draw(); draw() }, settle: async () => { await new Promise(resolve => setTimeout(resolve, 0)); draw(); draw() }, updatesAfterDispose: () => updatesAfterDispose, dispose: () => { disposed = true; for (const cell of cells) cell?.cleanup?.() },
  }
}
async function chooseDraft(ui: ReturnType<typeof harness>, index = 1) { const input = ui.find("方法草稿"), options = nodes(input).filter(n => n.type === "option"); input.props.onChange({ target: { value: options[index].props.value } }); ui.draw(); await ui.settle() }
async function choosePackage(ui: ReturnType<typeof harness>) { ui.find(`选择方法包 ${id}`).props.onClick(); ui.draw(); await ui.settle() }
async function chooseVersion(ui: ReturnType<typeof harness>, hash = sha) { ui.find("方法包版本").props.onChange({ target: { value: hash } }); ui.draw(); await ui.settle() }
async function prepare(ui: ReturnType<typeof harness>) { await chooseDraft(ui); await ui.find("预览方法草稿").props.onClick(); await ui.settle() }

test("预览元数据完整显示限制/资源数量且文字转义和路径卫生，不展开源码或伪造检查", async () => {
  const { MethodPackageDetails } = await feature(), html = renderToStaticMarkup(React.createElement(MethodPackageDetails, { draft, contentHash: nextSHA }))
  for (const label of ["仅公开合成样本", "尚无独立核验", "3 个文件", "30 B", "pandas", "2.3.3", "每行一条记录", "firm", "outcome", "method.py", "check.py", nextSHA]) expect(html).toContain(label)
  expect(html).toContain("&lt;script&gt;"); expect(html).toContain("&lt;img"); expect(html).toContain("输出目录/draft.json")
  expect(html).not.toContain("/private/data/workspaces"); expect(html).not.toContain("<script>"); expect(html).not.toContain("def run"); expect(html).not.toContain("检查通过")
  expect(html).toContain("min-w-0"); expect(html).toContain("break-all")
})

test("读取目录不自动预览/保存/启用，禁用按钮的真实handler不发请求", async () => {
  const { MethodPackages } = await feature(); defaults(); const previews: any[] = [], saves: any[] = [], writes: any[] = []
  a.previewMethodDraft = (...args: any[]) => { previews.push(args); return Promise.resolve(preview) }; a.saveMethodVersion = (...args: any[]) => { saves.push(args); return Promise.resolve(version()) }; a.selectMethodVersions = (...args: any[]) => { writes.push(args); return Promise.resolve(selection()) }
  const ui = harness(MethodPackages)
  try {
    ui.draw(); await ui.settle(); expect(ui.html()).toContain("实验候选"); expect(ui.html()).toContain("自检未运行"); expect(ui.html()).toContain("尚未独立核验")
    for (const label of ["预览方法草稿", "保存方法包", "启用所选版本", "禁用此方法包"]) { expect(ui.find(label).props.disabled).toBe(true); await ui.find(label).props.onClick() }
    expect([previews.length, saves.length, writes.length]).toEqual([0, 0, 0]); expect(ui.html()).not.toContain("开始检查")
  } finally { ui.dispose() }
})

test("草稿预览绑定目录SHA，切换立即abort且迟到/资源计数坏响应拒绝", async () => {
  const { MethodPackages } = await feature(); defaults(); const calls: any[] = []
  a.previewMethodDraft = (...args: any[]) => { const gate = deferred<any>(); calls.push({ args, gate }); return gate.promise }
  const ui = harness(MethodPackages)
  try {
    ui.draw(); await ui.settle(); await chooseDraft(ui); ui.find("预览方法草稿").props.onClick()
    expect(calls[0].args.slice(0, 2)).toEqual([w, { draftPath: drafts[0]!.path, expectedDraftSHA256: draftSHA }])
    await chooseDraft(ui, 2); expect(calls[0].args[2].aborted).toBe(true); calls[0].gate.resolve(preview); await ui.settle()
    expect(ui.html()).not.toContain("仅公开合成样本"); expect(ui.find("保存方法包").props.disabled).toBe(true)
    ui.find("预览方法草稿").props.onClick(); calls[1].gate.resolve({ ...preview, files: 99 }); await ui.settle()
    expect(ui.html()).toContain("格式不一致"); expect(ui.find("保存方法包").props.disabled).toBe(true)
  } finally { ui.dispose() }
})

test("保存新包与追加版本均用明确CAS，保存成功不自动启用", async () => {
  const { MethodPackages } = await feature(); defaults(); const saves: any[] = [], writes: any[] = []
  a.saveMethodVersion = (...args: any[]) => { saves.push(args); return Promise.resolve(version(nextSHA, args[1].expectedRevision + 1, args[1].packageId ?? id2)) }
  a.selectMethodVersions = (...args: any[]) => { writes.push(args); return Promise.resolve(selection()) }
  const ui = harness(MethodPackages)
  try {
    ui.draw(); await ui.settle(); await prepare(ui); await ui.find("保存方法包").props.onClick(); await ui.settle()
    expect(saves[0].slice(0, 2)).toEqual([w, { draftPath: drafts[0]!.path, expectedDraftSHA256: draftSHA, packageId: null, expectedRevision: 0, expectedContentHash: null }])
    expect(ui.html()).toContain("已保存"); expect(writes).toHaveLength(0)
    ui.find("保存位置").props.onChange({ target: { value: id } }); ui.draw(); await ui.find("保存方法包").props.onClick(); await ui.settle()
    expect(saves[1][1]).toMatchObject({ packageId: id, expectedRevision: 2, expectedContentHash: sha }); expect(writes).toHaveLength(0)
    expect(saves.every(call => call[2] instanceof AbortSignal)).toBe(true)
  } finally { ui.dispose() }
})

test("幂等保存当前同hash接受原版本回执，保留包head与工作区选择", async () => {
  const { MethodPackages } = await feature(); defaults(); const saves: any[] = [], writes: any[] = []
  a.methodSelection = () => Promise.resolve(selection(7, [{ packageId: id, contentHash: sha }]))
  a.previewMethodDraft = () => Promise.resolve({ ...structuredClone(preview), contentHash: sha })
  a.saveMethodVersion = (...args: any[]) => { saves.push(args); return Promise.resolve(version(sha, 2)) }
  a.selectMethodVersions = (...args: any[]) => { writes.push(args); return Promise.resolve(selection()) }
  const ui = harness(MethodPackages)
  try {
    ui.draw(); await ui.settle(); await choosePackage(ui); await chooseVersion(ui); await prepare(ui)
    ui.find("保存位置").props.onChange({ target: { value: id } }); ui.draw(); await ui.find("保存方法包").props.onClick(); await ui.settle()
    expect(saves[0][1]).toMatchObject({ packageId: id, expectedRevision: 2, expectedContentHash: sha })
    expect(ui.html()).toContain("已存在版本 2"); expect(ui.html()).toContain("工作区选择未变"); expect(ui.html()).not.toContain("归属或格式不一致")
    const target = nodes(ui.find("保存位置")).find(n => n.type === "option" && n.props.value === id)
    expect(target.props.children.at(-1)).toBe(2); expect(ui.find("方法包版本").props.value).toBe(sha); expect(ui.find("禁用此方法包").props.disabled).toBe(false)
    expect(ui.find("保存方法包").props.disabled).toBe(true); expect(writes).toHaveLength(0)
  } finally { ui.dispose() }
})

test("幂等保存旧hash接受旧immutable回执，不把包head或工作区伪回滚", async () => {
  const { MethodPackages } = await feature(); defaults(); const saves: any[] = [], writes: any[] = [], reads: any[] = []
  a.methodSelection = () => Promise.resolve(selection(7, [{ packageId: id, contentHash: sha }]))
  a.previewMethodDraft = () => Promise.resolve({ ...structuredClone(preview), contentHash: oldSHA })
  a.methodVersion = (...args: any[]) => { reads.push(args); return Promise.resolve(version(sha, 2)) }
  a.saveMethodVersion = (...args: any[]) => { saves.push(args); return Promise.resolve(version(oldSHA, 1)) }
  a.selectMethodVersions = (...args: any[]) => { writes.push(args); return Promise.resolve(selection()) }
  const ui = harness(MethodPackages)
  try {
    ui.draw(); await ui.settle(); await choosePackage(ui); await chooseVersion(ui); await prepare(ui)
    ui.find("保存位置").props.onChange({ target: { value: id } }); ui.draw(); await ui.find("保存方法包").props.onClick(); await ui.settle()
    expect(saves[0][1]).toMatchObject({ packageId: id, expectedRevision: 2, expectedContentHash: sha })
    expect(ui.html()).toContain("已存在版本 1"); expect(ui.html()).toContain("工作区选择未变"); expect(ui.html()).not.toContain("归属或格式不一致")
    const target = nodes(ui.find("保存位置")).find(n => n.type === "option" && n.props.value === id)
    expect(target.props.children.at(-1)).toBe(2); expect(ui.find("方法包版本").props.value).toBe(sha); expect(ui.find("禁用此方法包").props.disabled).toBe(false)
    expect(reads).toHaveLength(1); expect(writes).toHaveLength(0)
  } finally { ui.dispose() }
})

test("CAS冲突保留本地选择且阻断重复覆盖，只有显式刷新后才能重选", async () => {
  const { MethodPackages } = await feature(); defaults(); const saves: any[] = []
  a.saveMethodVersion = (...args: any[]) => { saves.push(args); return Promise.reject(Object.assign(Error("版本已变化"), { status: 409, code: "method_conflict" })) }
  const ui = harness(MethodPackages)
  try {
    ui.draw(); await ui.settle(); await prepare(ui); const chosen = ui.find("方法草稿").props.value
    await ui.find("保存方法包").props.onClick(); await ui.settle(); expect(ui.html()).toContain("刷新"); expect(ui.find("方法草稿").props.value).toBe(chosen)
    expect(ui.find("保存方法包").props.disabled).toBe(true); await ui.find("保存方法包").props.onClick(); expect(saves).toHaveLength(1)
    ui.find("刷新方法包").props.onClick(); ui.draw(); await ui.settle(); expect(ui.find("方法草稿").props.value).toBe("")
  } finally { ui.dispose() }
})

test("保存目标切换尚未提交DOM时，旧新建按钮不能写入错误目标", async () => {
  const { MethodPackages } = await feature(); defaults(); const calls: any[] = []
  a.saveMethodVersion = (...args: any[]) => { calls.push(args); return Promise.resolve(version(nextSHA, 1, id2)) }
  const ui = harness(MethodPackages)
  try {
    ui.draw(); await ui.settle(); await prepare(ui)
    const oldSave = ui.find("保存方法包").props.onClick
    ui.find("保存位置").props.onChange({ target: { value: id } }); await oldSave()
    expect(calls).toHaveLength(0)
  } finally { ui.dispose() }
})

test("保存回执错hash/revision/id不列为成功，选择回执错revision/内容也不启用", async () => {
  const { MethodPackages } = await feature()
  for (const invalid of [version(sha, 1, id2), version(nextSHA, 2, id2), version(nextSHA, 1, id)]) {
    defaults(); a.saveMethodVersion = () => Promise.resolve(invalid)
    const ui = harness(MethodPackages)
    try { ui.draw(); await ui.settle(); await prepare(ui); await ui.find("保存方法包").props.onClick(); await ui.settle(); expect(ui.html()).toContain("归属或格式不一致"); expect(ui.html()).not.toContain("已保存版本") } finally { ui.dispose() }
  }
  for (const invalid of [selection(0, [{ packageId: id, contentHash: sha }]), selection(1, [{ packageId: id, contentHash: oldSHA }]), selection(1, [])]) {
    defaults(); a.selectMethodVersions = () => Promise.resolve(invalid)
    const ui = harness(MethodPackages)
    try { ui.draw(); await ui.settle(); await choosePackage(ui); await chooseVersion(ui); await ui.find("启用所选版本").props.onClick(); await ui.settle(); expect(ui.html()).toContain("归属或格式不一致"); expect(ui.find("禁用此方法包").props.disabled).toBe(true) } finally { ui.dispose() }
  }
})

test("启用必须选确切hash，回滚旧版写新selection修订，禁用不执行代码", async () => {
  const { MethodPackages } = await feature(); defaults(); const reads: any[] = [], writes: any[] = []
  a.methodVersion = (...args: any[]) => { reads.push(args); return Promise.resolve(version(args[1], args[1] === oldSHA ? 1 : 2, args[0])) }
  a.selectMethodVersions = (...args: any[]) => { writes.push(args); return Promise.resolve(selection(args[1].expectedRevision + 1, args[1].packages)) }
  const ui = harness(MethodPackages)
  try {
    ui.draw(); await ui.settle(); await choosePackage(ui); expect(ui.find("启用所选版本").props.disabled).toBe(true); expect(writes).toHaveLength(0)
    await chooseVersion(ui); expect(reads[0].slice(0, 2)).toEqual([id, sha]); await ui.find("启用所选版本").props.onClick(); await ui.settle()
    expect(writes[0].slice(0, 2)).toEqual([w, { expectedRevision: 0, packages: [{ packageId: id, contentHash: sha }] }])
    expect(ui.find("启用所选版本").props.disabled).toBe(true); await ui.find("启用所选版本").props.onClick(); expect(writes).toHaveLength(1)
    await chooseVersion(ui, oldSHA); expect(ui.html()).toContain("旧版本"); await ui.find("启用所选版本").props.onClick(); await ui.settle()
    expect(writes[1][1]).toEqual({ expectedRevision: 1, packages: [{ packageId: id, contentHash: oldSHA }] })
    await ui.find("禁用此方法包").props.onClick(); await ui.settle(); expect(writes[2][1]).toEqual({ expectedRevision: 2, packages: [] })
    expect(ui.html()).toContain("不授予执行权限"); expect(ui.html()).toContain("尚未独立核验")
  } finally { ui.dispose() }
})

test("分享与方法检查使用不同的组件标识，目录回读后仍各一份", async () => {
  const { MethodPackages } = await feature(); defaults(); const ui = harness(MethodPackages)
  const panels = () => ui.all().filter(element => ["MethodShare", "MethodChecks"].includes(element.type?.name))
  try {
    ui.draw(); await ui.settle(); await choosePackage(ui); await chooseVersion(ui)
    const first = panels(); expect(first).toHaveLength(2); expect(new Set(first.map(element => element.key)).size).toBe(2)
    first.find(element => element.type.name === "MethodChecks")!.props.onChecked([{ ...summary, qualification: { ...summary.qualification, independent: "passed" } }]); await ui.settle()
    expect(panels().map(element => element.key)).toEqual(first.map(element => element.key))
  } finally { ui.dispose() }
})

test("错误版本或跨workspace选择响应真正拒绝，不能标为已启用", async () => {
  const { MethodPackages } = await feature(); defaults(); let badVersion = true
  a.methodVersion = () => Promise.resolve(version(badVersion ? oldSHA : sha, badVersion ? 1 : 2))
  a.selectMethodVersions = (_w: string, body: any) => Promise.resolve(selection(body.expectedRevision + 1, body.packages, w2))
  const ui = harness(MethodPackages)
  try {
    ui.draw(); await ui.settle(); await choosePackage(ui); await chooseVersion(ui); expect(ui.find("启用所选版本").props.disabled).toBe(true); expect(ui.html()).toContain("归属或格式不一致")
    badVersion = false; await chooseVersion(ui, oldSHA); await chooseVersion(ui); await ui.find("启用所选版本").props.onClick(); await ui.settle()
    expect(ui.html()).toContain("归属或格式不一致"); expect(ui.find("禁用此方法包").props.disabled).toBe(true)
  } finally { ui.dispose() }
})

test("版本切换当场废弃旧DOM启用handler并abort迟到读回与写回", async () => {
  const { MethodPackages } = await feature(); defaults(); const reads: any[] = [], writes: any[] = []
  const ui = harness(MethodPackages)
  try {
    ui.draw(); await ui.settle(); await choosePackage(ui); await chooseVersion(ui)
    a.selectMethodVersions = (...args: any[]) => { const gate = deferred<any>(); writes.push({ args, gate }); return gate.promise }
    const staleEnable = ui.find("启用所选版本").props.onClick
    ui.find("方法包版本").props.onChange({ target: { value: oldSHA } }); await staleEnable(); expect(writes).toHaveLength(0); ui.draw(); await ui.settle()
    ui.find("启用所选版本").props.onClick(); ui.draw(); ui.find("方法包版本").props.onChange({ target: { value: sha } }); expect(writes[0].args[2].aborted).toBe(true)
    writes[0].gate.resolve(selection(1, [{ packageId: id, contentHash: oldSHA }])); ui.draw(); await ui.settle(); expect(ui.find("禁用此方法包").props.disabled).toBe(true)
    a.methodVersion = (...args: any[]) => { const gate = deferred<any>(); reads.push({ args, gate }); return gate.promise }
    await chooseVersion(ui, oldSHA); await chooseVersion(ui); expect(reads[0].args[2].aborted).toBe(true)
    reads[0].gate.resolve(version(oldSHA, 1)); await ui.settle(); expect(ui.find("启用所选版本").props.disabled).toBe(true)
  } finally { ui.dispose() }
})

test("workspace/demo/卸载均abort并拒绝迟到目录和保存，旧handler不写旧scope", async () => {
  const { MethodPackages } = await feature(); defaults(); const catalogs: any[] = [], saves: any[] = []
  a.methodPackages = (...args: any[]) => { const gate = deferred<any>(); catalogs.push({ args, gate }); return gate.promise }
  const ui = harness(MethodPackages)
  try {
    ui.draw(); ui.change(w2); expect(catalogs[0].args[0].aborted).toBe(true)
    catalogs[1].gate.resolve([]); await ui.settle(); catalogs[0].gate.resolve([summary]); await ui.settle(); expect(ui.find(`选择方法包 ${id}`)).toBeUndefined()
    await prepare(ui); a.saveMethodVersion = (...args: any[]) => { const gate = deferred<any>(); saves.push({ args, gate }); return gate.promise }
    ui.find("保存方法包").props.onClick(); ui.draw(); setDemoReadOnly(true); ui.draw(); ui.draw(); expect(saves[0].args[2].aborted).toBe(true)
    saves[0].gate.resolve(version(nextSHA, 1, id2)); await ui.settle(); expect(ui.html()).toContain("录制演示"); expect(ui.html()).not.toContain("已保存")
    setDemoReadOnly(false); ui.draw(); catalogs[2].gate.resolve([]); await ui.settle(); await prepare(ui)
    const staleSave = ui.find("保存方法包").props.onClick; ui.dispose(); await staleSave(); expect(saves).toHaveLength(1); expect(ui.updatesAfterDispose()).toBe(0)
  } finally { ui.dispose() }
})

test("带重复包/伪资格或坏目录SHA的数据不接受，选择版本目录跨包也拒收", async () => {
  const { MethodPackages } = await feature(); defaults()
  const badInputs = [
    () => { a.methodPackages = () => Promise.resolve([summary, summary]) },
    () => { a.methodPackages = () => Promise.resolve([{ ...summary, qualification: { candidate: false, selfCheck: "passed", independent: "passed" } }]) },
    () => { a.methodDrafts = () => Promise.resolve([{ ...drafts[0], sha256: "wrong" }]) },
    () => { a.methodSelection = () => Promise.resolve(selection(0, [], w2)) },
  ]
  for (const change of badInputs) {
    defaults(); change(); const ui = harness(MethodPackages)
    try { ui.draw(); await ui.settle(); expect(ui.html()).toContain("归属或格式不一致"); expect(ui.find(`选择方法包 ${id}`)).toBeUndefined() } finally { ui.dispose() }
  }
  defaults(); a.methodVersions = () => Promise.resolve([version(sha, 2, id2)])
  const ui = harness(MethodPackages)
  try { ui.draw(); await ui.settle(); await choosePackage(ui); expect(ui.html()).toContain("归属或格式不一致"); expect(ui.find("启用所选版本").props.disabled).toBe(true) } finally { ui.dispose() }
})

test("api.scaffoldMethodDraft 正常调用且演示模式拒绝；交付卡精简后不再暴露生成方法包草稿入口", async () => {
  const originalFetch = globalThis.fetch
  const prevRAF = globalThis.requestAnimationFrame, prevCAF = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = ((fn: FrameRequestCallback) => setTimeout(() => fn(0), 0) as unknown as number)
  globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id))
  try {
    const fetchCalls: { url: string; init?: RequestInit }[] = []
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), init })
      return Response.json({ schema: "killstata_method_draft_scaffold", version: 1, workspaceId: w, deliveryId: id, draftPath: "method-drafts/delivery-33333333/draft.json", sha256: draftSHA, bytes: 200, draft })
    }) as typeof fetch
    const scaffolded = await api.scaffoldMethodDraft(w, { deliveryId: id })
    expect(scaffolded.draftPath).toBe("method-drafts/delivery-33333333/draft.json")
    expect(fetchCalls[0]?.url).toBe(`/api/workspaces/${w}/method-packages/scaffold`)
    expect(fetchCalls[0]?.init?.method).toBe("POST")
    expect(JSON.parse(String(fetchCalls[0]?.init?.body))).toEqual({ deliveryId: id })

    setDemoReadOnly(true)
    await expect(api.scaffoldMethodDraft(w, { deliveryId: id })).rejects.toThrow("录制演示")
    setDemoReadOnly(false)

    // Canvas 产物页签中 DeliveryPanelCard 不再暴露「生成方法包草稿」按钮或跨页签跳转到「本地方法」，也不重复渲染账本摘要
    const store = await import("../src/store"), { Canvas } = await import("../src/components/Canvas")
    const scaffolds: any[] = [], saves: any[] = [], selects: any[] = []
    a.events = () => () => {}
    a.files = async () => ({ inputs: [], outputs: [] })
    a.threads = async () => [{ id: id2, title: "t", createdAt: 0, updatedAt: 0 }]
    a.archivedThreads = async () => []
    a.readThread = async () => ({ turns: [] })
    a.state = async () => ({
      pending: [],
      deliveries: [{
        id, threadId: id2, title: "基准回归交付", summary: "ok", createdAt: 1,
        files: [{ path: "main_result.json", size: 100, sha256: sha, role: "result" }],
        verification: "unverified",
        reproduction: { status: "reproduced", reason: "ok", files: [], note: "n" },
        ledger: { estimation: true, decisions: [], checks: [] },
        inputs: [], environment: {},
      }],
      active: [],
    })
    a.scaffoldMethodDraft = async (...args: any[]) => { scaffolds.push(args); return scaffolded }
    a.saveMethodVersion = async (...args: any[]) => { saves.push(args); return version() }
    a.selectMethodVersions = async (...args: any[]) => { selects.push(args); return selection() }
    await store.openWorkspace(w, { threadId: id2 })
    store.setCanvasTab("delivery")

    const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const cells: any[] = []
    let cursor = 0
    const dispatcher = {
      useState(initial: any) { const i = cursor++; if (!(i in cells)) cells[i] = { value: typeof initial === "function" ? initial() : initial }; return [cells[i].value, (v: any) => { cells[i].value = typeof v === "function" ? v(cells[i].value) : v }] },
      useRef(initial: any) { const i = cursor++; return (cells[i] ??= { value: { current: initial } }).value },
      useEffect() {},
      useSyncExternalStore(_sub: any, snap: () => any) { return snap() },
    }
    const prevH = internal.H; internal.H = dispatcher
    let tree: any
    try { tree = Canvas({ onClose: () => {} }) } finally { internal.H = prevH }
    const card = nodes(tree).find(n => typeof n.type === "function" && n.type.name === "DeliveryPanelCard")
    expect(card).toBeDefined()
    cursor = 0; internal.H = dispatcher
    let cardTree: any
    try { cardTree = card.type(card.props) } finally { internal.H = prevH }
    expect(nodes(cardTree).find(n => n.props?.["aria-label"] === "生成方法包草稿")).toBeUndefined()
    const cardHtml = renderToStaticMarkup(cardTree)
    expect(cardHtml).toContain("基准回归交付")
    expect(cardHtml).not.toContain("生成方法包草稿")
    expect(cardHtml).not.toContain("前往本地方法")
    expect(cardHtml).not.toContain("没有记录到模型默认做出的研究决定")
    expect(scaffolds).toHaveLength(0)
    expect(saves).toHaveLength(0)
    expect(selects).toHaveLength(0)
  } finally {
    globalThis.fetch = originalFetch
    globalThis.requestAnimationFrame = prevRAF
    globalThis.cancelAnimationFrame = prevCAF
  }
})
