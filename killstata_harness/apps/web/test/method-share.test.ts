import { afterEach, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import path from "node:path"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { MethodPackageVersion } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"

const originalAPI = { ...api }, a = api as any, originals: (() => void)[] = []
afterEach(() => { Object.assign(api, originalAPI); setDemoReadOnly(false); for (const restore of originals.splice(0)) restore() })
const w = "11111111-1111-4111-8111-111111111111", w2 = "22222222-2222-4222-8222-222222222222", id = "33333333-3333-4333-8333-333333333333", hash = "a".repeat(64)
const sha = (v: string) => createHash("sha256").update(v).digest("hex"), assets: Record<string, string> = { "README.md": "# 方法说明\n<script>must_not_run()</script>\n", "method.py": "raise RuntimeError('DO_NOT_EXECUTE')\n", "example.py": "# synthetic example\n", "check.py": "# self check\n" }
const record: MethodPackageVersion = { schema: "killstata_method_package", version: 1, packageId: id, revision: 1, createdAt: 1, contentHash: hash, draft: {
  schema: "killstata_method_draft", version: 1, name: "合成方法", description: "可分享资源", tags: ["panel"], inputContract: { description: "DataFrame", requiredColumns: ["x"], uniqueKeys: [] }, parameters: {},
  entrypoint: "method.py", resultAdapter: { kind: "json", path: null }, dependencies: {}, syntheticExample: "example.py", selfCheck: "check.py", validatorRef: null, applicability: "合成数据", limitations: ["未独立核验"],
  files: Object.keys(assets).sort().map(path => ({ path, sha256: sha(assets[path]!), bytes: Buffer.byteLength(assets[path]!) })),
} }
function preview(workspaceId = w) {
  const bundle = { schema: "killstata_shared_method", version: 1, draft: structuredClone(record.draft), files: record.draft.files.map(ref => ({ path: ref.path, content: assets[ref.path]! })) }, raw = JSON.stringify(bundle) + "\n"
  return { schema: "killstata_method_share_preview", version: 1, workspaceId, packageId: id, contentHash: hash, filename: `killstata-method-${hash.slice(0, 12)}.json`, sha256: sha(raw), bytes: Buffer.byteLength(raw), bundle }
}
const nodes = (tree: any): any[] => Array.isArray(tree) ? tree.flatMap(nodes) : tree && typeof tree === "object" && tree.props ? [tree, ...nodes(tree.props.children)] : []
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }
async function feature() { expect(existsSync(path.resolve(import.meta.dir, "../src/components/MethodShare.tsx"))).toBe(true); return import("../src/components/MethodShare") }
function harness(Component: (props: { workspaceId: string; record: MethodPackageVersion }) => any) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE, cells: any[] = [], effects: any[] = []
  let cursor = 0, tree: any, props = { workspaceId: w, record }, disposed = false, lateUpdates = 0
  const dispatcher = {
    useState(initial: any) { const i = cursor++; if (!(i in cells)) cells[i] = { value: typeof initial === "function" ? initial() : initial }; return [cells[i].value, (v: any) => { if (disposed) lateUpdates++; cells[i].value = typeof v === "function" ? v(cells[i].value) : v }] },
    useRef(initial: any) { const i = cursor++; return (cells[i] ??= { value: { current: initial } }).value },
    useEffect(effect: any, deps: any[]) { const i = cursor++, old = cells[i]; if (!old || deps.some((v, n) => !Object.is(v, old.deps[n]))) effects.push({ i, effect, deps }) },
  }
  const draw = () => { cursor = 0; const old = internal.H; internal.H = dispatcher; try { tree = Component(props) } finally { internal.H = old }; for (const next of effects.splice(0)) { cells[next.i]?.cleanup?.(); cells[next.i] = { deps: next.deps, cleanup: next.effect() } }; return tree }
  return { draw, html: () => renderToStaticMarkup(tree), find: (label: string) => nodes(tree).find(n => n.props["aria-label"] === label), change: (workspaceId: string) => { props = { ...props, workspaceId }; draw(); draw() },
    settle: async () => { for (let i = 0; i < 3; i++) { await new Promise(r => setTimeout(r, 0)); draw() } }, dispose: () => { disposed = true; for (const cell of cells) cell?.cleanup?.() }, late: () => lateUpdates }
}
function downloads() {
  const blobs: Blob[] = [], clicks: string[] = [], documentBefore = (globalThis as any).document
  ;(globalThis as any).document = { body: { appendChild() {} }, createElement() { return { href: "", download: "", click() { clicks.push(this.download) }, remove() {} } } }
  const create = spyOn(URL, "createObjectURL").mockImplementation((blob: any) => { blobs.push(blob); return "blob:synthetic" }), revoke = spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
  originals.push(() => { create.mockRestore(); revoke.mockRestore(); if (documentBefore === undefined) delete (globalThis as any).document; else (globalThis as any).document = documentBefore })
  return { blobs, clicks }
}

test("方法分享只在显式预览和下载后产生同字节Blob，源码保持转义", async () => {
  const { MethodShare } = await feature(), calls: any[] = [], saved = downloads()
  a.previewMethodPackageShare = (...args: any[]) => { calls.push(["preview", ...args]); return Promise.resolve(preview()) }
  a.exportMethodPackageShare = (...args: any[]) => { calls.push(["export", ...args]); return Promise.resolve(preview().bundle) }
  const ui = harness(MethodShare)
  try {
    ui.draw(); await ui.settle(); expect(calls).toHaveLength(0); expect(ui.find("确认下载方法包")).toBeUndefined()
    await ui.find("预览分享内容").props.onClick(); await ui.settle()
    expect(calls).toHaveLength(1); expect(saved.blobs).toHaveLength(0); expect(ui.html()).toContain("&lt;script&gt;"); expect(ui.html()).not.toContain("<script>")
    await ui.find("确认下载方法包").props.onClick(); await ui.settle()
    expect(calls[1].slice(0, 5)).toEqual(["export", w, id, hash, { expectedSHA256: preview().sha256 }])
    expect(saved.clicks).toEqual([preview().filename]); expect(await saved.blobs[0]!.text()).toBe(JSON.stringify(preview().bundle) + "\n")
  } finally { ui.dispose() }
})

test("错归属/资源摘要和409不下载，不自动重试", async () => {
  const { MethodShare } = await feature(), saved = downloads()
  for (const mode of ["scope", "asset", "conflict"]) {
    let previews = 0, exports = 0
    a.previewMethodPackageShare = () => { previews++; const value = preview(); if (mode === "scope") value.workspaceId = w2; if (mode === "asset") value.bundle.files[0]!.content = "changed asset"; return Promise.resolve(value) }
    a.exportMethodPackageShare = () => { exports++; return Promise.reject(Object.assign(Error("changed"), { status: 409 })) }
    const ui = harness(MethodShare)
    try {
      ui.draw(); await ui.settle(); await ui.find("预览分享内容").props.onClick(); await ui.settle()
      if (mode === "conflict") { await ui.find("确认下载方法包").props.onClick(); await ui.settle() }
      expect(ui.find("确认下载方法包")).toBeUndefined(); expect(previews).toBe(1); expect(exports).toBe(mode === "conflict" ? 1 : 0)
    } finally { ui.dispose() }
  }
  expect(saved.blobs).toHaveLength(0)
})

test("跨workspace ABA、卸载与demo拒绝迟到下载", async () => {
  const { MethodShare } = await feature(), saved = downloads()
  for (const mode of ["aba", "unmount", "demo"]) {
    setDemoReadOnly(false)
    const reply = deferred<any>(); let signal: AbortSignal
    a.previewMethodPackageShare = () => Promise.resolve(preview())
    a.exportMethodPackageShare = (...args: any[]) => { signal = args[4]; return reply.promise }
    const ui = harness(MethodShare)
    try {
      ui.draw(); await ui.settle(); await ui.find("预览分享内容").props.onClick(); await ui.settle()
      ui.find("确认下载方法包").props.onClick()
      if (mode === "aba") { ui.change(w2); ui.change(w) }
      if (mode === "unmount") ui.dispose()
      if (mode === "demo") { setDemoReadOnly(true); ui.draw() }
      expect(signal!.aborted).toBe(true)
      reply.resolve(preview().bundle)
      if (mode === "unmount") await new Promise(r => setTimeout(r, 0)); else await ui.settle()
      expect(saved.blobs).toHaveLength(0)
      if (mode === "demo") expect(ui.html()).toBe("")
      expect(ui.late()).toBe(0)
    } finally { ui.dispose() }
  }
})
