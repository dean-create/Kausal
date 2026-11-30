import { afterEach, expect, test } from "bun:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { Preview } from "../src/components/Preview"
const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })
const numeric = (n: number) => JSON.stringify({ schema: "killstata_ar_f_result", version: 1, nobs: 10, alpha: .05, dfn: 1, dfd: 7, confidenceSet: { intervals: [{ lower: n, upper: n, lowerClosed: true, upperClosed: true }] } })
function deferred<T>() { let resolve!: (v: T) => void; return { promise: new Promise<T>(r => { resolve = r }), resolve: (v: T) => resolve(v) } }
const buffer = (text: string) => new TextEncoder().encode(text).slice().buffer as ArrayBuffer
const replaceFetch = (fn: (...args: any[]) => Promise<Response>) => { globalThis.fetch = Object.assign(fn, { preconnect: originalFetch.preconnect }) }
function ui() {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE, cells: any[] = [], effects: any[] = []
  let cursor = 0, tree: any, props = { title: "a.json", url: "/a", downloadUrl: "/a", onBack() {}, onClose() {} }
  const hooks = {
    useState(initial: any) { const i = cursor++; cells[i] ??= { value: initial }; return [cells[i].value, (v: any) => { cells[i].value = typeof v === "function" ? v(cells[i].value) : v }] },
    useEffect(effect: any, deps: any[]) { const i = cursor++, old = cells[i]; if (!old || deps.some((v, n) => !Object.is(v, old.deps[n]))) effects.push({ i, effect, deps }) },
  }
  const draw = () => { cursor = 0; const old = internal.H; internal.H = hooks; try { tree = Preview(props) } finally { internal.H = old }; for (const next of effects.splice(0)) { cells[next.i]?.cleanup?.(); cells[next.i] = { deps: next.deps, cleanup: next.effect() } }; return tree }
  return { draw, html: () => renderToStaticMarkup(tree), change: (url: string) => { props = { ...props, title: url.slice(1) + ".json", url, downloadUrl: url }; draw() }, settle: async () => { await new Promise(r => setTimeout(r, 0)); draw() }, close: () => { for (const cell of cells) cell?.cleanup?.() } }
}
test("切换预览文件同次render就不再显示前一份AR-F声明", async () => {
  replaceFetch(() => Promise.resolve(new Response(numeric(1.23456789))))
  const view = ui(); view.draw(); await view.settle(); expect(view.html()).toContain("1.23456789")
  view.change("/b"); expect(view.html()).not.toContain("1.23456789"); view.close()
})
test("已开始读body的旧响应迟到，不把前一份AR-F覆盖到新文件", async () => {
  const first = deferred<ArrayBuffer>(), second = deferred<ArrayBuffer>(); let calls = 0
  replaceFetch(() => Promise.resolve({ ok: true, arrayBuffer: () => ++calls === 1 ? first.promise : second.promise } as Response))
  const view = ui(); view.draw(); await view.settle(); view.change("/b"); await view.settle()
  second.resolve(buffer(numeric(8.7654321))); await view.settle(); expect(view.html()).toContain("8.7654321")
  first.resolve(buffer(numeric(1.23456789))); await view.settle(); expect(view.html()).toContain("8.7654321"); expect(view.html()).not.toContain("1.23456789"); view.close()
})
test("合法未截断AR-F过程JSON显示集合，重复字段和截断只保留原文预览", async () => {
  for (const [raw, typed] of [[numeric(1.23456789), true], [numeric(1.23456789).slice(0,-1)+',"alpha":0.05}', false], [numeric(1.23456789)+" ".repeat(300_001), false], [numeric(0).replace('"lower":0','"lower":9007199254740993').replace('"upper":0','"upper":9007199254740992'), false]] as const) {
    replaceFetch(() => Promise.resolve(new Response(raw)))
    const view = ui(); view.draw(); await view.settle(); expect(view.html().includes('aria-label="AR-F 95%置信集"')).toBe(typed)
    if (typed) expect(view.html()).toContain("过程声明，执行来源尚未核对")
    view.close()
  }
})
