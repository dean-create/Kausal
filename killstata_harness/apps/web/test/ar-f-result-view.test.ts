// 只运行真实纯视图与公共parser，无网络、执行或大套快照。
import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ArFInterval, ArFResult } from "../../../packages/contract/src/arci"

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })
const interval = (lower: number | null, upper: number | null): ArFInterval => ({ lower, upper, lowerClosed: lower !== null, upperClosed: upper !== null })
const result = (intervals: ArFInterval[] = [interval(-1.23456789, 8.7654321)]): ArFResult => ({ schema: "killstata_ar_f_result", version: 1, nobs: 57, alpha: 0.05, dfn: 1, dfd: 54, confidenceSet: { intervals } })
const nodes = (tree: any): any[] => Array.isArray(tree) ? tree.flatMap(nodes) : tree && typeof tree === "object" && tree.props ? [tree, ...nodes(tree.props.children)] : []
const text = (tree: any): string => Array.isArray(tree) ? tree.map(text).join("") : tree && typeof tree === "object" && tree.props ? text(tree.props.children) : tree === null || tree === undefined || typeof tree === "boolean" ? "" : String(tree)
const find = (tree: any, label: string) => nodes(tree).find(node => node.props["aria-label"] === label)
async function feature() { expect(existsSync(path.join(import.meta.dir, "../src/components/ArFResultView.tsx")), "缺少AR-F纯结果视图").toBe(true); return import("../src/components/ArFResultView") }

test("bounded confidence set shows declared N, both F degrees and unverified process label", async () => {
  const { ArFResultView } = await feature(), tree = ArFResultView({ result: result() }), html = renderToStaticMarkup(tree)
  for (const value of ["同方差经典 AR-F", "95%", "有界区间", "过程声明，执行来源尚未核对"]) expect(html).toContain(value)
  expect(text(find(tree, "声明观测数"))).toBe("57"); expect(text(find(tree, "F 双自由度"))).toBe("F(1, 54)")
  expect(text(find(tree, "95% 置信集"))).toBe("[-1.235, 8.765]")
  for (const fabricated of ["点估计", "标准误", "独立核验通过", "来源已核验", "正式交付"]) expect(html).not.toContain(fabricated)
})

test("empty, full, bounded, two rays, either half-line and singleton remain distinct", async () => {
  const { ArFResultView } = await feature()
  const cases: [ArFInterval[], string, string][] = [
    [[], "空集", "∅"], [[interval(null, null)], "全实数", "(−∞, +∞)"], [[interval(-2, 3)], "有界区间", "[-2.000, 3.000]"],
    [[interval(null, -2), interval(3, null)], "两条射线", "(−∞, -2.000] ∪ [3.000, +∞)"],
    [[interval(null, 3)], "半直线", "(−∞, 3.000]"], [[interval(-2, null)], "半直线", "[-2.000, +∞)"], [[interval(2, 2)], "单点置信集", "{2.000}"],
  ]
  for (const [intervals, shape, shown] of cases) {
    const tree = ArFResultView({ result: result(intervals) })
    expect(text(find(tree, "置信集形态"))).toBe(shape); expect(text(find(tree, "95% 置信集"))).toBe(shown)
    expect(renderToStaticMarkup(tree)).not.toContain("Infinity")
  }
})

test("rounded endpoints keep topology and native collapsed details retain original full precision", async () => {
  const { ArFResultView } = await feature(), lower = 1.00004, upper = 1.00005, tree = ArFResultView({ result: result([interval(lower, upper)]) })
  expect(text(find(tree, "置信集形态"))).toBe("有界区间"); expect(text(find(tree, "95% 置信集"))).toBe("[1.000, 1.000]")
  const details = nodes(tree).find(node => node.type === "details"), summary = nodes(details).find(node => node.type === "summary")
  expect(details).toBeDefined(); expect(details.props.open).toBeUndefined(); expect(summary).toBeDefined(); expect(text(summary)).toContain("原始完整精度")
  expect(summary.props.tabIndex === undefined || summary.props.tabIndex >= 0).toBe(true)
  expect(text(find(tree, "原始完整精度置信集"))).toBe(`[${String(lower)}, ${String(upper)}]`)
  const precise = result([interval(1.2345678901234567, 9.876543210987654)])
  expect(text(find(ArFResultView({ result: precise }), "原始完整精度置信集"))).toBe("[1.2345678901234567, 9.876543210987654]")
})

test("scientific notation preserves tiny nonzero values and long finite endpoints can wrap", async () => {
  const { ArFResultView } = await feature(), tiny = ArFResultView({ result: result([interval(Number.MIN_VALUE, 1.2345678901234568e20)]) })
  expect(text(find(tiny, "95% 置信集"))).toBe("[4.941e-324, 1.235e+20]")
  const huge = ArFResultView({ result: result([interval(-Number.MAX_VALUE, Number.MAX_VALUE)]) }), html = renderToStaticMarkup(huge)
  expect(text(find(huge, "原始完整精度置信集"))).toBe(`[-${String(Number.MAX_VALUE)}, ${String(Number.MAX_VALUE)}]`)
  for (const label of ["95% 置信集", "原始完整精度置信集"]) {
    const classes = find(huge, label).props.className
    expect(classes).toContain("min-w-0"); expect(classes).toContain("break-all"); expect(classes).toContain("[overflow-wrap:anywhere]"); expect(classes).not.toContain("whitespace-nowrap")
  }
  for (const token of ["bg-card", "text-ink", "text-mute", "border-line", "max-w-full"]) expect(html).toContain(token)
})

test("real public parser rejects invalid topology, nonfinite values and forged authority before rendering", async () => {
  const { ArFResultView } = await feature(), base = result()
  const bad: unknown[] = [
    { ...base, nobs: true }, { ...base, nobs: 3 }, { ...base, dfd: 53 }, { ...base, alpha: 0.1 }, { ...base, passed: true }, { ...base, provenance_verified: true },
    { ...base, confidenceSet: { intervals: [interval(NaN, 1)] } }, { ...base, confidenceSet: { intervals: [interval(0, Infinity)] } },
    { ...base, confidenceSet: { intervals: [interval(3, 2)] } }, { ...base, confidenceSet: { intervals: [{ ...interval(null, 2), lowerClosed: true }] } },
    { ...base, confidenceSet: { intervals: [{ ...interval(1, 2), upperClosed: false }] } },
    { ...base, confidenceSet: { intervals: [interval(null, 2), interval(2, null)] } },
    { ...base, confidenceSet: { intervals: [interval(0, 1), interval(2, 3)] } },
    { ...base, confidenceSet: { intervals: [interval(null, 1), interval(2, null), interval(4, 5)] } },
  ]
  for (const value of bad) expect(() => renderToStaticMarkup(React.createElement(ArFResultView, { result: value as ArFResult }))).toThrow("AR-F结果声明无效。")
})

test("pure rendering has no network, execution, save controls or input mutation", async () => {
  const { ArFResultView } = await feature(); let requests = 0
  const refuse = () => { requests++; throw Error("UNEXPECTED_NETWORK") }
  globalThis.fetch = Object.assign(refuse, { preconnect: refuse })
  const data = result([interval(null, -123.456789), interval(456.789123, null)]), before = JSON.stringify(data)
  Object.freeze(data.confidenceSet.intervals); Object.freeze(data.confidenceSet); Object.freeze(data)
  const tree = ArFResultView({ result: data }), html = renderToStaticMarkup(tree)
  expect(requests).toBe(0); expect(JSON.stringify(data)).toBe(before)
  expect(nodes(tree).some(node => ["button", "form", "input", "a"].includes(node.type))).toBe(false)
  expect(html).not.toContain("onClick"); expect(html).not.toContain("执行方法"); expect(html).not.toContain("保存结果")
})
