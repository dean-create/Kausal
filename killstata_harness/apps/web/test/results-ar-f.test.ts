// 真实卡片与比较组件，仅替换只读store selector；无Native/Python/Provider。
import { afterEach, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ArFResult } from "../../../packages/contract/src/arci"
import type { ResultSummary, SavedResult } from "../../../packages/contract/src"
import * as store from "../src/store"
import { buildResultsTsv, CoefPlot, ResultCard, ResultsCompare, truncateByDisplayWidth } from "../src/components/Results"

const restores: (() => void)[] = []
afterEach(() => { for (const restore of restores.splice(0)) restore() })
const result: ArFResult = { schema: "killstata_ar_f_result", version: 1, nobs: 48, alpha: .05, dfn: 1, dfd: 45, confidenceSet: { intervals: [{ lower: null, upper: -1.23456789, lowerClosed: false, upperClosed: true }, { lower: 2.34567891, upper: null, lowerClosed: true, upperClosed: false }] } }
const arSummary: ResultSummary = { label: null, dependent: null, library: "killstata.ar_f", modelClass: "ArFConfidenceSet", spec: null, vcovType: null, nobs: 48, clusters: { variables: [], counts: {} }, fixedEffects: [], terms: [], termCount: 0, arF: result }
const ordinary: ResultSummary = { label: "普通FE", dependent: "y", library: "pyfixest", modelClass: "Feols", spec: "y ~ x | firm", vcovType: "CRV1", nobs: 48, clusters: { variables: ["firm"], counts: { firm: 12 } }, fixedEffects: ["firm"], terms: [{ name: "x", estimate: 2.5, stdError: .2, p: .01 }], termCount: 1 }
const saved = (id: string, summary: ResultSummary, threadId = "current", modifiedAt = 1): SavedResult => ({ id, threadId, turnId: "turn", path: id + ".json", modifiedAt, summary })
const nodes = (tree: any): any[] => Array.isArray(tree) ? tree.flatMap(nodes) : tree && typeof tree === "object" && tree.props ? [tree, ...nodes(tree.props.children)] : []
function state(results: SavedResult[] = [], compare: string[] = []) {
  const value: any = { threadId: "current", results, compare, threads: [{ id: "current", title: "本研究" }], items: [] }
  const hook = spyOn(store, "useStore").mockImplementation(selector => selector(value)); restores.push(() => hook.mockRestore())
  return value
}

test("ordinary FE cards retain their coefficient, SE, p and comparison presentation", () => {
  state(); const html = renderToStaticMarkup(createElement(ResultCard, { r: saved("ordinary", ordinary) }))
  for (const text of ["普通FE", "系数", "标准误", "2.500", "0.200", "0.010", "固定效应 firm", "在画布中查看与比较"]) expect(html).toContain(text)
  expect(html).not.toContain("AR-F"); expect(html).toContain("<table")
})

test("AR-F result card renders the entire set as unchecked process data without coefficient table", () => {
  state(); const html = renderToStaticMarkup(createElement(ResultCard, { r: saved("arci", arSummary) }))
  for (const text of ["同方差经典 AR-F", "过程声明，执行来源尚未核对", "两条射线", "−∞", "+∞", "1.23456789", "2.34567891", "F(1, 45)", "在画布中查看置信集"]) expect(html).toContain(text)
  for (const text of ["<table", "标准误", "共 0 个系数", "由程序计算", "来源已核验", "独立核验通过", "ArFConfidenceSet"]) expect(html).not.toContain(text)
  const ids: string[] = [], hook = spyOn(store, "compareOnly").mockImplementation(id => { ids.push(id) }); restores.push(() => hook.mockRestore())
  const tree = ResultCard({ r: saved("arci", arSummary) }), button = nodes(tree).find(node => node.type === "button")
  button.props.onClick(); expect(ids).toEqual(["arci"])
})

test("AR-F alone is explicitly inapplicable to ordinary coefficient comparison and ignores unrelated scope", () => {
  state([saved("arci", arSummary), saved("FOREIGN_SECRET", arSummary, "unrelated", 2)], ["arci", "FOREIGN_SECRET"])
  const html = renderToStaticMarkup(createElement(ResultsCompare))
  expect(html).toContain("不适用于普通系数比较"); expect(html).toContain("过程声明，执行来源尚未核对"); expect(html).toContain("−∞")
  expect(html).not.toContain("<table"); expect(html).not.toContain("FOREIGN_SECRET"); expect(html).not.toContain("括号里是标准误")
})

test("mixed selection excludes AR-F from coefficient columns while ordinary FE comparison stays intact", () => {
  const next = { ...ordinary, label: "普通FE二", nobs: 60, vcovType: "iid", terms: [{ name: "x", estimate: 2.6, stdError: .3, p: .02 }] }
  state([saved("ordinary", ordinary), saved("arci", arSummary), saved("next", next)], ["ordinary", "arci", "next"])
  const html = renderToStaticMarkup(createElement(ResultsCompare))
  for (const value of ["不适用于普通系数比较", "同方差经典 AR-F", "普通FE", "普通FE二", "2.500", "2.600", "0.200", "0.300", "观测数不同", "标准误类型不同", "括号里是标准误"]) expect(html).toContain(value)
  expect(html.match(/<table/g)).toHaveLength(1)
  const table = html.slice(html.indexOf("<table"), html.indexOf("</table>") + 8)
  expect(table).not.toContain("arci.json"); expect(table).not.toContain("ArFConfidenceSet")
})

test("单模型默认展示三线表与表/图切换且过滤他研究；图视图安全渲染95% CI边界且不叠表", () => {
  const mixed: ResultSummary = {
    label: '<img src=x onerror="1">', dependent: "y", library: "pyfixest", modelClass: "Feols", spec: "y ~ a + b", vcovType: "CRV1", nobs: 100,
    clusters: { variables: [], counts: {} }, fixedEffects: [],
    terms: [
      { name: "zero_se", estimate: 0.5, stdError: 0, p: 0.5 },
      { name: "bad_est", estimate: Number.NaN, stdError: 0.1, p: 0.5 },
      { name: "huge_neg", estimate: -1e308, stdError: 0, p: 0.5 },
      { name: "huge_pos", estimate: 1e308, stdError: 0, p: 0.5 },
      { name: "inf_ci", estimate: 1e308, stdError: 1e308, p: 0.5 },
      { name: "valid", estimate: -0.25, stdError: 0.05, p: 0.001 },
    ],
    termCount: 6,
  }
  // 严格只保留当前研究（排除父/分叉研究）
  const parentRes = saved("parent_only", { ...ordinary, label: "父研究结果" }, "parent-thread", 0)
  const st = state([saved("m1", mixed), parentRes])
  st.threads = [{ id: "current", title: "本研究", forkedFrom: "parent-thread" }, { id: "parent-thread", title: "父研究" }]

  // 默认单模型视图：只渲染三线表 + 表/图切换，不渲染多选框也不叠放系数图
  const tableHtml = renderToStaticMarkup(createElement(ResultsCompare))
  expect(tableHtml).toContain("<table")
  expect(tableHtml).toContain(">表<")
  expect(tableHtml).toContain(">图<")
  expect(tableHtml).toContain("复制表格")
  expect(tableHtml).not.toContain('role="img"')
  expect(tableHtml).not.toContain("95% 置信区间系数图")
  expect(tableHtml).not.toContain('type="checkbox"')
  expect(tableHtml).not.toContain("父研究结果")

  // 图视图：仅渲染 95% CI SVG 图，不与表格叠放
  const html = renderToStaticMarkup(createElement(ResultsCompare, { defaultView: "plot" }))
  expect(html).toContain("95% 置信区间系数图")
  expect(html).toContain("<svg")
  expect(html).not.toContain("<table")
  const svg = html.slice(html.indexOf("<svg"), html.indexOf("</svg>") + 6)
  expect(svg).toContain("zero_se")
  expect(svg).toContain("huge_neg")
  expect(svg).toContain("valid")
  expect(svg).not.toContain("bad_est")
  expect(svg).not.toContain("inf_ci")
  expect(svg).not.toContain("NaN")
  expect(svg).not.toContain("Infinity")
  expect(html).not.toContain("NaN")
  expect(html).not.toContain('onerror="1"')
  expect(html).not.toContain("***")

  const singleSide: ResultSummary = { ...ordinary, terms: [{ name: "pos_x", estimate: 2.5, stdError: 0.2, p: 0.01 }], termCount: 1 }
  state([saved("m2", singleSide)])
  const posHtml = renderToStaticMarkup(createElement(ResultsCompare, { defaultView: "plot" }))
  const posSvg = posHtml.slice(posHtml.indexOf("<svg"), posHtml.indexOf("</svg>") + 6)
  expect(posSvg).toContain(">0<")
  expect(posSvg).not.toContain(">-0.2")

  // >= 2 模型并排比较：渲染紧凑模型对比选择栏，并排展示三线表而不叠放系数图
  const m3: ResultSummary = { ...ordinary, label: "普通FE三", terms: [{ name: "x", estimate: 2.7, stdError: 0.25, p: 0.01 }] }
  state([saved("m2", singleSide), saved("m3", m3)], ["m2", "m3"])
  const multiHtml = renderToStaticMarkup(createElement(ResultsCompare, { defaultView: "plot" }))
  expect(multiHtml).toContain('aria-label="模型对比选择"')
  expect(multiHtml).toContain("<table")
  expect(multiHtml).not.toContain('role="img"')
  expect(multiHtml).not.toContain("95% 置信区间系数图")
})

test("ResultsCompare 三线表展示 p 值、因变量、全部估计项与 TSV 导出，严格无显著性星号", () => {
  const manyTerms = Array.from({ length: 10 }, (_, i) => ({
    name: `var_${i + 1}`,
    estimate: (i + 1) * 0.1,
    stdError: 0.02,
    p: i === 0 ? 0.0001 : 0.01 * (i + 1),
  }))
  const m1 = saved("m1", { ...ordinary, label: "基准模型", dependent: "ln_gdp", terms: manyTerms, termCount: 10 })
  const m2 = saved("m2", { ...ordinary, label: "稳健模型", dependent: "ln_gdp", terms: manyTerms.slice(0, 2), termCount: 2 })
  state([m1, m2], ["m1", "m2"])
  const html = renderToStaticMarkup(createElement(ResultsCompare))
  expect(html).toContain("因变量")
  expect(html).toContain("ln_gdp")
  expect(html).toContain("p &lt;0.001")
  expect(html).toContain("p = 0.020")
  expect(html).toContain("var_10")
  expect(html).toContain("复制表格")
  expect(html).not.toContain("*")

  const tsv = buildResultsTsv([m1, m2])
  const lines = tsv.split("\n")
  expect(lines[0]).toBe("变量\t基准模型\t稳健模型")
  expect(tsv).toContain("var_1\t0.100\t0.100")
  expect(tsv).toContain("\t(0.020)\t(0.020)")
  expect(tsv).toContain("\tp <0.001\tp <0.001")
  expect(tsv).toContain("var_10\t1.000\t—")
  expect(tsv).toContain("因变量\tln_gdp\tln_gdp")
  expect(tsv).toContain("观测数 N\t48\t48")
  expect(tsv).not.toContain("*")
})

test("CoefPlot 按显示宽度截断中日韩标签、保留完整 title、适配科学计数法宽度并提示截断项数", () => {
  expect(truncateByDisplayWidth("企业研发投入强度同比增速", 16)).toBe("企业研发投入强…")
  expect(truncateByDisplayWidth("short_var", 16)).toBe("short_var")

  const html = renderToStaticMarkup(createElement(CoefPlot, {
    label: "长标签测试",
    totalPlottable: 12,
    terms: [
      { name: "企业研发投入强度同比增速", est: -1.23e-5, se: 4.56e-6, lo: -2.12e-5, hi: -3.36e-6 },
      { name: "x2", est: 2.5, se: 0.2, lo: 2.108, hi: 2.892 },
    ],
  }))
  expect(html).toContain("<title>企业研发投入强度同比增速</title>")
  expect(html).toContain("企业研发投入强…")
  expect(html).toContain("仅绘制前 2 项")
  const vb = html.match(/viewBox="0 0 (\d+) \d+"/)
  expect(vb).not.toBeNull()
  expect(Number(vb![1])).toBeGreaterThan(440)

  // 极小非零系数（|raw| < 1e-12）应按 maxAbs 缩放展开，不被钳在 [-1, 1] 里压死在 0 线上
  const tinyHtml = renderToStaticMarkup(createElement(CoefPlot, {
    label: "极小系数",
    terms: [{ name: "tiny_x", est: 1e-15, se: 1e-16, lo: 8.04e-16, hi: 1.196e-15 }],
  }))
  expect(tinyHtml).not.toContain("NaN")
  expect(tinyHtml).not.toContain("Infinity")
  const zeroLineMatch = tinyHtml.match(/stroke-dasharray="3 3"/)
  expect(zeroLineMatch).not.toBeNull()
  const zeroXMatch = tinyHtml.match(/<line x1="([^"]+)" y1="8" x2="[^"]+" y2="[^"]+" stroke="var\(--color-line-strong\)"/)
  const circleXMatch = tinyHtml.match(/<circle cx="([^"]+)"/)
  expect(zeroXMatch).not.toBeNull()
  expect(circleXMatch).not.toBeNull()
  expect(Number(circleXMatch![1]) - Number(zeroXMatch![1])).toBeGreaterThan(100)

  // 全零系数回退 scale=1，安全渲染且不产生 NaN
  const zeroOnlyHtml = renderToStaticMarkup(createElement(CoefPlot, {
    label: "全零系数",
    terms: [{ name: "zero_x", est: 0, se: 0, lo: 0, hi: 0 }],
  }))
  expect(zeroOnlyHtml).not.toContain("NaN")
  expect(zeroOnlyHtml).not.toContain("Infinity")
})

test("ResultsCompare 禁止取消最后一个已选模型；OrdinaryResultCard 表/图底部计数一致；AR-F 卡片无冗余徽标并接通 delivered/focusStep", () => {
  // 1. onSelectToggle 禁止反选唯一已选模型
  const toggled: string[] = []
  const tSpy = spyOn(store, "toggleCompare").mockImplementation((id) => { toggled.push(id) })
  restores.push(() => tSpy.mockRestore())
  const m1 = saved("m1", { ...ordinary, label: "M1" })
  const m2 = saved("m2", { ...ordinary, label: "M2" }, "current", 2)
  state([m1, m2], ["m1"])
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const prevH = internal.H
  internal.H = {
    useState: (init: any) => [typeof init === "function" ? init() : init, () => {}],
    useEffect: () => {},
    useMemo: (fn: any) => fn(),
    useRef: (v: any) => ({ current: v }),
  }
  try {
    const tree = ResultsCompare()
    const btns = nodes(tree).filter((n) => n.type === "button" && n.props["aria-pressed"] !== undefined && String(n.props.children).includes("M"))
    // 点击唯一已选的 M1 不触发 toggleCompare
    btns[0]!.props.onClick()
    expect(toggled).toEqual([])
    // 点击未选的 M2 正常触发 toggleCompare
    btns[1]!.props.onClick()
    expect(toggled).toEqual(["m2"])
  } finally {
    internal.H = prevH
  }

  // 2. OrdinaryResultCard 切到图视图时底部计数从 4 同步为 6
  const eightTerms = Array.from({ length: 8 }, (_, i) => ({ name: `x${i + 1}`, estimate: i + 1, stdError: 0.1, p: 0.01 }))
  const many = saved("many", { ...ordinary, terms: eightTerms, termCount: 8 })
  state([many])
  const tableCard = renderToStaticMarkup(createElement(ResultCard, { r: many }))
  expect(tableCard).toContain("前 4 / 8 项")
  // 模拟 view === "plot"
  let stateIdx = 0
  internal.H = {
    useState: (init: any) => { const idx = stateIdx++; return [idx === 0 ? "plot" : init, () => {}] },
    useEffect: () => {},
    useMemo: (fn: any) => fn(),
    useRef: (v: any) => ({ current: v }),
  }
  try {
    const plotTree = (ResultCard({ r: many }) as any)
    // OrdinaryResultCard 渲染
    const plotHtml = renderToStaticMarkup(plotTree.type(plotTree.props))
    expect(plotHtml).toContain("前 6 / 8 项")
    expect(plotHtml).toContain("仅绘制前 6 项")
  } finally {
    internal.H = prevH
  }

  // 3. AR-F ResultCard 去掉过程数值声明与双层边框，接通 delivered 与 focusStep
  const focused: string[] = []
  const fSpy = spyOn(store, "focusStep").mockImplementation((id) => { focused.push(id) })
  restores.push(() => fSpy.mockRestore())
  const st = state()
  st.items = [{ id: "cmd-9", type: "commandExecution" }]
  st.deliveries = [{ id: "d1", threadId: "current", files: [{ path: "arci.json" }] }]
  const arDelivered: SavedResult = { ...saved("arci", arSummary), itemId: "cmd-9" }
  const arHtml = renderToStaticMarkup(createElement(ResultCard, { r: arDelivered }))
  expect(arHtml).not.toContain("过程数值声明")
  expect(arHtml).toContain("已交付")
  expect(arHtml).toContain("查看这一步")
  expect(arHtml).toContain("过程声明，执行来源尚未核对")
  expect(arHtml).toContain("[&amp;&gt;article]:border-0")
  const arTree = ResultCard({ r: arDelivered })
  const stepBtn = nodes(arTree).find((n) => n.type === "button" && n.props.children === "查看这一步")
  expect(stepBtn).toBeDefined()
  stepBtn.props.onClick()
  expect(focused).toEqual(["cmd-9"])
})
