import { describe, expect, mock, test } from "bun:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { PlotSpecV1, SavedResult } from "../../../packages/contract/src"
import { PlotStudio, type PlotPdfPayload } from "../src/components/PlotStudio"
import { ResultsCompare } from "../src/components/Results"
import { computeOutlierBreakDomain, PLOT_CI_Z, sanitizePlotSpec } from "../src/lib/plot-spec"
import { parseEventPeriod } from "../src/lib/plot-utils"

function renderStateful<T>(renderFn: () => T) {
  const internal = (React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown } })
    .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: unknown[] = []
  let cursor = 0
  let nextId = 0

  const depsChanged = (prev?: unknown[], next?: unknown[]) =>
    !prev || !next || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]))

  const dispatcher = {
    useState(init: unknown) {
      const i = cursor++
      if (cells[i] === undefined) cells[i] = typeof init === "function" ? (init as () => unknown)() : init
      return [
        cells[i],
        (next: unknown) => {
          cells[i] = typeof next === "function" ? (next as (prev: unknown) => unknown)(cells[i]) : next
        },
      ]
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const i = cursor++
      const slot = cells[i] as { value: unknown; deps?: unknown[] } | undefined
      if (!slot || depsChanged(slot.deps, deps)) cells[i] = { value: fn(), deps }
      return (cells[i] as { value: unknown }).value
    },
    useRef(init: unknown) {
      const i = cursor++
      if (cells[i] === undefined) cells[i] = { current: init }
      return cells[i]
    },
    useEffect() {
      cursor++
    },
    useCallback<F>(fn: F) {
      cursor++
      return fn
    },
    useId() {
      const i = cursor++
      if (cells[i] === undefined) cells[i] = `:p${++nextId}:`
      return cells[i] as string
    },
  }

  return () => {
    cursor = 0
    const prevH = internal.H
    internal.H = dispatcher
    try {
      return renderFn()
    } finally {
      internal.H = prevH
    }
  }
}

function findElements(
  node: unknown,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
  out: Array<React.ReactElement<Record<string, unknown>>> = [],
): Array<React.ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== "object") return out
  if (Array.isArray(node)) {
    for (const item of node) findElements(item, predicate, out)
    return out
  }
  if (React.isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) out.push(node)
    if (node.props?.children !== undefined) findElements(node.props.children, predicate, out)
  }
  return out
}

function textContent(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(textContent).join("")
  if (React.isValidElement<{ children?: unknown }>(node)) return textContent(node.props.children)
  return ""
}

const OUTLIER_EVENT_POINTS = [
  { label: "t-3", period: -3, estimate: 0.01, se: 0.02 },
  { label: "t-2", period: -2, estimate: -0.02, se: 0.02 },
  { label: "t-1", period: -1, estimate: 0.0, se: 0.0, isRef: true },
  { label: "t0", period: 0, estimate: 0.08, se: 0.025 },
  { label: "t+1", period: 1, estimate: 0.11, se: 0.03 },
  { label: "t+2", period: 2, estimate: 4.2, se: 0.05 },
  { label: "t+3", period: 3, estimate: -3.8, se: 0.05 },
]

const PLACEBO_SPEC: PlotSpecV1 = {
  schema: "kausal_plot_spec",
  version: 1,
  kind: "placebo_density",
  title: "随机置换安慰剂检验",
  actualEffect: 0.18,
  pValue: 0.002,
  bins: [
    { x0: -0.08, x1: -0.02, density: 4.0, count: 24 },
    { x0: -0.02, x1: 0.04, density: 8.5, count: 51 },
    { x0: 0.04, x1: 0.1, density: 4.2, count: 25 },
  ],
  kde: [
    { x: -0.1, y: 0.3 },
    { x: 0.01, y: 9.1 },
    { x: 0.12, y: 0.3 },
  ],
}

const RDD_SPEC: PlotSpecV1 = {
  schema: "kausal_plot_spec",
  version: 1,
  kind: "rdd_binscatter",
  title: "断点回归局部多项式",
  cutoff: 0,
  rdBins: [
    { x: -0.8, y: 1.0, se: 0.06, n: 40, side: "left" },
    { x: -0.2, y: 1.25, se: 0.05, n: 38, side: "left" },
    { x: 0.2, y: 2.05, se: 0.07, n: 36, side: "right" },
    { x: 0.8, y: 2.3, se: 0.06, n: 41, side: "right" },
  ],
  fitLeft: [
    { x: -1.0, y: 0.95, ciLow: 0.85, ciHigh: 1.05 },
    { x: 0.0, y: 1.3, ciLow: 1.18, ciHigh: 1.42 },
  ],
  fitRight: [
    { x: 0.0, y: 2.0, ciLow: 1.88, ciHigh: 2.12 },
    { x: 1.0, y: 2.35, ciLow: 2.22, ciHigh: 2.48 },
  ],
  bandwidth: 0.7,
  tau: 0.7,
  tauSe: 0.12,
}

const SCM_SPEC: PlotSpecV1 = {
  schema: "kausal_plot_spec",
  version: 1,
  kind: "scm_trajectory",
  title: "合成控制双轨迹",
  periods: [2010, 2011, 2012, 2013, 2014],
  treated: [10.0, 10.8, 11.5, 14.0, 15.8],
  synthetic: [10.1, 10.7, 11.4, 12.1, 12.8],
  treatPeriod: 2013,
  treatedLabel: "试点地区",
  syntheticLabel: "合成对照",
  preRmspe: 0.1,
  postGapMean: 2.45,
}

describe("plot-spec sanitization & outlier break detection", () => {
  test("识别正负极端离群点与宽置信区间，正常事件研究不误触断轴", () => {
    const out = computeOutlierBreakDomain(OUTLIER_EVENT_POINTS, PLOT_CI_Z[99], "dashed", 0)
    expect(out.hasOutliers).toBe(true)
    expect(out.hasTopBreak).toBe(true)
    expect(out.hasBottomBreak).toBe(true)
    expect(out.pointStates[5]!.pointClip).toBe("up")
    expect(out.pointStates[6]!.pointClip).toBe("down")
    expect(out.displayMax).toBeLessThan(1.0)
    expect(out.displayMin).toBeGreaterThan(-1.0)

    const normal = OUTLIER_EVENT_POINTS.slice(0, 5)
    const noOut = computeOutlierBreakDomain(normal, PLOT_CI_Z[99], "dashed", 0)
    expect(noOut.hasOutliers).toBe(false)

    const wideCi = [...normal, { label: "t+2", period: 2, estimate: 0.05, se: 2.5 }]
    const wideRes = computeOutlierBreakDomain(wideCi, PLOT_CI_Z[99], "dashed", 0)
    expect(wideRes.hasOutliers).toBe(true)
    expect(wideRes.pointStates[5]!.pointClip).toBeNull()
    expect(wideRes.pointStates[5]!.ciClipHigh).toBe(true)
    expect(wideRes.pointStates[5]!.ciClipLow).toBe(true)
  })

  test("sanitizePlotSpec 过滤 NaN/Inf 并在全部无效时返回 null", () => {
    const dirty: PlotSpecV1 = {
      ...PLACEBO_SPEC,
      bins: [
        { x0: Number.NaN, x1: 0.1, density: 1, count: 5 },
        { x0: 0, x1: 0.1, density: 5, count: 10 },
      ],
    }
    const clean = sanitizePlotSpec(dirty)
    expect(clean?.bins).toHaveLength(1)
    expect(sanitizePlotSpec({ ...PLACEBO_SPEC, actualEffect: Number.POSITIVE_INFINITY })).toBeNull()
  })
})

describe("PlotStudio v2: 四类顶刊图 + 离群断轴箭头 + 交互读数", () => {
  test("事件研究离群点默认开启断轴箭头并可切换全量纵轴，无离群时不显示开关", () => {
    const renderOut = renderStateful(() =>
      PlotStudio({ points: OUTLIER_EVENT_POINTS, initialTitle: "离群事件研究" }),
    )
    let tree = renderOut() as React.ReactElement
    const htmlOn = renderToStaticMarkup(tree)
    expect(htmlOn).toContain('data-role="outlier-arrow"')
    expect(htmlOn).toContain('data-role="axis-break"')
    expect(htmlOn).toContain("↑ 4.20")
    expect(htmlOn).toContain("↓ -3.80")
    expect(htmlOn).not.toContain("NaN")

    const toggleBtn = findElements(tree, (el) => el.type === "button" && el.props["aria-label"] === "离群断轴")[0]
    expect(toggleBtn).toBeDefined()
    expect(toggleBtn!.props["aria-pressed"]).toBe(true)
    ;(toggleBtn!.props.onClick as () => void)()

    tree = renderOut() as React.ReactElement
    const htmlOff = renderToStaticMarkup(tree)
    expect(htmlOff).not.toContain('data-role="outlier-arrow"')
    const toggleAfter = findElements(tree, (el) => el.type === "button" && el.props["aria-label"] === "离群断轴")[0]
    expect(toggleAfter?.props["aria-pressed"]).toBe(false)

    const normalHtml = renderToStaticMarkup(<PlotStudio points={OUTLIER_EVENT_POINTS.slice(0, 5)} />)
    expect(normalHtml).not.toContain("离群断轴")
  })

  test("placebo_density 渲染直方图+核密度+真实效应垂线，隐藏置信水平控件并支持交互读数与 PDF 导出", async () => {
    const onExportPdf = mock(async (_p: PlotPdfPayload) => {})
    const render = renderStateful(() => PlotStudio({ plotSpec: PLACEBO_SPEC, onExportPdf }))
    let tree = render() as React.ReactElement
    const html = renderToStaticMarkup(tree)
    expect(html).toContain('data-role="placebo-bin"')
    expect(html).toContain('data-role="placebo-kde"')
    expect(html).toContain('data-role="actual-effect-line"')
    expect(html).toContain("真实效应 0.180")
    expect(html).toContain("p = 0.002")
    expect(html).not.toContain('aria-label="置信水平"')
    expect(html).not.toContain("NaN")

    // 点击第二个分箱更新读数栏
    const binGroups = findElements(tree, (el) => el.type === "g" && el.props.role === "button")
    expect(binGroups.length).toBe(3)
    ;(binGroups[1]!.props.onClick as () => void)()
    tree = render() as React.ReactElement
    const readout = findElements(tree, (el) => el.props["data-testid"] === "plot-studio-readout")[0]!
    expect(textContent(readout)).toContain("频次 51")

    const pdfBtn = findElements(tree, (el) => el.type === "button" && textContent(el).trim() === "PDF")[0]!
    await (pdfBtn.props.onClick as () => Promise<void>)()
    expect(onExportPdf).toHaveBeenCalledTimes(1)
    expect((onExportPdf.mock.calls[0] as [PlotPdfPayload])[0].plotSpec?.kind).toBe("placebo_density")
  })

  test("rdd_binscatter 渲染分箱散点、左右拟合曲线、置信带与断点虚线", async () => {
    const onExportPdf = mock(async (_p: PlotPdfPayload) => {})
    const render = renderStateful(() => PlotStudio({ plotSpec: RDD_SPEC, onExportPdf }))
    let tree = render() as React.ReactElement
    const html = renderToStaticMarkup(tree)
    expect(html).toContain('data-role="rdd-bin"')
    expect(html).toContain('data-role="rdd-fit-left"')
    expect(html).toContain('data-role="rdd-fit-right"')
    expect(html).toContain('data-role="rdd-ci-band"')
    expect(html).toContain('data-role="rdd-cutoff-line"')
    expect(html).toContain("τ = 0.700")
    expect(html).toContain('aria-label="置信水平"')

    const rdNodes = findElements(tree, (el) => el.type === "g" && el.props["data-role"] === "rdd-bin")
    expect(rdNodes.length).toBe(4)
    ;(rdNodes[2]!.props.onClick as () => void)()
    tree = render() as React.ReactElement
    const readout = findElements(tree, (el) => el.props["data-testid"] === "plot-studio-readout")[0]!
    expect(textContent(readout)).toContain("断点右侧")
    expect(textContent(readout)).toContain("2.050")
  })

  test("scm_trajectory 渲染双轨迹与干预垂线、隐藏置信水平控件并交互读数", () => {
    const render = renderStateful(() => PlotStudio({ plotSpec: SCM_SPEC }))
    let tree = render() as React.ReactElement
    const html = renderToStaticMarkup(tree)
    expect(html).toContain('data-role="scm-treated-line"')
    expect(html).toContain('data-role="scm-synthetic-line"')
    expect(html).toContain('data-role="scm-treat-line"')
    expect(html).toContain('data-role="scm-legend"')
    expect(html).toContain("试点地区")
    expect(html).toContain("合成对照")
    expect(html).not.toContain('aria-label="置信水平"')

    const periods = findElements(tree, (el) => el.type === "g" && el.props["data-role"] === "scm-period")
    expect(periods.length).toBe(5)
    ;(periods[4]!.props.onClick as () => void)()
    tree = render() as React.ReactElement
    const readout = findElements(tree, (el) => el.props["data-testid"] === "plot-studio-readout")[0]!
    expect(textContent(readout)).toContain("时期 2014")
    expect(textContent(readout)).toContain("差值 3.000")
  })

  test("ResultsCompare 在无常规回归项但带 plotSpec 时允许切换至图视图", () => {
    const placeboOnlyResult: SavedResult = {
      id: "r-placebo",
      threadId: "t1",
      turnId: "u1",
      path: "outputs/placebo.json",
      modifiedAt: 100,
      summary: {
        label: "安慰剂置换",
        dependent: "y",
        library: "killstata",
        modelClass: "Placebo",
        spec: null,
        vcovType: null,
        nobs: 500,
        clusters: { variables: [], counts: {} },
        fixedEffects: [],
        terms: [],
        termCount: 0,
        plotSpec: PLACEBO_SPEC,
      },
    }
    const html = renderToStaticMarkup(<ResultsCompare results={[placeboOnlyResult]} defaultView="table" />)
    expect(html).toContain(">表</button>")
    expect(html).toContain(">图</button>")
  })

  test("P1-3: 离群断轴遵循当前置信水平 z，95%/90% CI 未越界时不渲染虚假截断箭头", () => {
    const borderlinePts: PlotPoint[] = [
      { label: "t-3", period: -3, estimate: 0.002, se: 0.004 },
      { label: "t-2", period: -2, estimate: -0.001, se: 0.004 },
      { label: "t-1", period: -1, estimate: 0, se: 0, isRef: true },
      { label: "t0", period: 0, estimate: 0.005, se: 0.004 },
      { label: "t+1", period: 1, estimate: 0.008, se: 0.005 },
      { label: "t+2", period: 2, estimate: -0.04, se: 0.065 },
    ]
    const render = renderStateful(() => PlotStudio({ points: borderlinePts, initialStyle: { ciLevel: 95 } }))
    const tree = render() as React.ReactElement
    const html = renderToStaticMarkup(tree)
    // t+2 在 95% CI 上界为 -0.04 + 1.96*0.065 = 0.0874，不应出现指向 0.09 的虚假上箭头
    expect(html).not.toContain("↑ 0.09")
  })

  test("parseEventPeriod 兼容浮点 .0 后缀与 pre/post/lead/lag/evt_m/current 命名并拒绝小数与普通控制变量", () => {
    expect(parseEventPeriod("C(rel_time)[T.-3.0]")).toBe(-3)
    expect(parseEventPeriod("C(rel_time, Treatment(reference=-1.0))[T.2.0]")).toBe(2)
    expect(parseEventPeriod("rel_time::-4.0")).toBe(-4)
    expect(parseEventPeriod("rel_time::-2.0:treat")).toBe(-2)
    expect(parseEventPeriod("rel_time[-1.0]")).toBe(-1)
    expect(parseEventPeriod("rel_time=-3.0")).toBe(-3)
    expect(parseEventPeriod("pre_3")).toBe(-3)
    expect(parseEventPeriod("pre4")).toBe(-4)
    expect(parseEventPeriod("lead_2")).toBe(-2)
    expect(parseEventPeriod("post_2")).toBe(2)
    expect(parseEventPeriod("lag_1")).toBe(1)
    expect(parseEventPeriod("evt_m4")).toBe(-4)
    expect(parseEventPeriod("evt_p2")).toBe(2)
    expect(parseEventPeriod("rel_m3")).toBe(-3)
    expect(parseEventPeriod("d_m2")).toBe(-2)
    expect(parseEventPeriod("current")).toBe(0)
    expect(parseEventPeriod("treat:current")).toBe(0)
    expect(parseEventPeriod("event_-9")).toBe(-9)
    expect(parseEventPeriod("event_+0")).toBe(0)
    expect(parseEventPeriod("event_+9")).toBe(9)
    expect(parseEventPeriod("event_10")).toBe(10)
    expect(parseEventPeriod("event_12")).toBe(12)
    expect(parseEventPeriod("event_-10")).toBe(-10)
    expect(parseEventPeriod("rel_10")).toBe(10)
    expect(parseEventPeriod("rel_12")).toBe(12)
    expect(parseEventPeriod("evt_10")).toBe(10)
    expect(parseEventPeriod("es_10")).toBe(10)
    expect(parseEventPeriod("rel_es::-5")).toBe(-5)
    expect(parseEventPeriod("rel_es::-12")).toBe(-12)
    expect(parseEventPeriod("rel_es::+5")).toBe(5)
    expect(parseEventPeriod("rel_es::-2:treat")).toBe(-2)
    expect(parseEventPeriod("C(rel_es)[T.-5]")).toBe(-5)
    // 严格拒绝非整数小数、超大整数与普通变量
    expect(parseEventPeriod(`t_${"9".repeat(5000)}`)).toBeUndefined()
    expect(parseEventPeriod("rel_time=-3.5")).toBeUndefined()
    expect(parseEventPeriod("C(rel_time)[T.1.5]")).toBeUndefined()
    expect(parseEventPeriod("current_assets")).toBeUndefined()
    expect(parseEventPeriod("post")).toBeUndefined()
    expect(parseEventPeriod("pre")).toBeUndefined()
    expect(parseEventPeriod("post_2020")).toBeUndefined()
    expect(parseEventPeriod("经济发展水平")).toBeUndefined()
  })

  test("ResultsCompare 在带有 event_study plotSpec 且切换图视图时直接进入 PlotStudio 完整渲染且外层标题不硬编码 95%", () => {
    const esResult: SavedResult = {
      id: "r-es",
      threadId: "t1",
      turnId: "u1",
      path: "outputs/event_study.json",
      modifiedAt: 200,
      summary: {
        label: "动态事件研究",
        dependent: "y",
        library: "pyfixest",
        modelClass: "Feols",
        spec: null,
        vcovType: "CRV1",
        nobs: 500,
        clusters: { variables: ["id"], counts: { id: 50 } },
        fixedEffects: ["id", "year"],
        terms: [{ name: "pre_3", estimate: 0.01, stdError: 0.02, p: 0.6 }],
        termCount: 15,
        plotSpec: {
          schema: "kausal_plot_spec",
          version: 1,
          kind: "event_study",
          title: "动态事件研究",
          points: OUTLIER_EVENT_POINTS,
        },
      },
    }
    const html = renderToStaticMarkup(<ResultsCompare results={[esResult]} defaultView="plot" />)
    expect(html).toContain("图表精修")
    expect(html).not.toContain("仅绘制前")
    expect(html).not.toContain("95% 置信区间系数图")
  })
})
