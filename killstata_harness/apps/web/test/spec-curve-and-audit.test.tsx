import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { DataEditorAuditReport, SpecCurveRequest, SpecCurveResult } from "../../../packages/contract/src"
import { api } from "../src/api"
import { DataEditorAuditCard } from "../src/components/DataEditorAuditCard"
import { SpecCurvePanel } from "../src/components/SpecCurvePanel"
import * as storeMod from "../src/store"

const savedApi = { ...api }
const restores: (() => void)[] = []

afterEach(() => {
  Object.assign(api, savedApi)
  for (const r of restores.splice(0)) r()
})

function mockStore(patch: Record<string, unknown> = {}) {
  const state = {
    workspaceId: "ws-demo" as string | undefined,
    files: { inputs: [{ path: "did.xlsx", size: 1024, modifiedAt: 1 }], outputs: [], sourceFiles: [] },
    readOnlyDemo: false,
    ...patch,
  }
  const spy = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(state))
  restores.push(() => spy.mockRestore())
  return state
}

function renderStateful<T>(renderFn: () => T) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: any[] = []
  const cleanups: (() => void)[] = []
  let pendingEffects: { idx: number; fn: () => void | (() => void); deps?: unknown[] }[] = []
  let cursor = 0

  const depsChanged = (prev?: unknown[], next?: unknown[]) => {
    if (!prev || !next || prev.length !== next.length) return true
    return prev.some((v, i) => !Object.is(v, next[i]))
  }

  const dispatcher = {
    useState(init: any) {
      const i = cursor++
      if (cells[i] === undefined) cells[i] = typeof init === "function" ? init() : init
      const set = (next: any) => {
        cells[i] = typeof next === "function" ? next(cells[i]) : next
      }
      return [cells[i], set]
    },
    useMemo(fn: any, deps?: unknown[]) {
      const i = cursor++
      if (!cells[i] || depsChanged(cells[i].deps, deps)) {
        cells[i] = { value: fn(), deps }
      }
      return cells[i].value
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++
      if (!cells[i] || depsChanged(cells[i].deps, deps)) {
        pendingEffects.push({ idx: i, fn, deps })
      }
    },
    useRef(init: any) {
      const i = cursor++
      if (cells[i] === undefined) cells[i] = { current: init }
      return cells[i]
    },
    useCallback(fn: any) {
      cursor++
      return fn
    },
  }

  const render = (): T => {
    cursor = 0
    pendingEffects = []
    const prevH = internal.H
    internal.H = dispatcher
    let out: T
    try {
      out = renderFn()
    } finally {
      internal.H = prevH
    }
    for (const eff of pendingEffects) {
      const prevCleanup = cells[eff.idx]?.cleanup
      if (typeof prevCleanup === "function") prevCleanup()
      const cleanup = eff.fn()
      cells[eff.idx] = { deps: eff.deps, cleanup }
      if (typeof cleanup === "function") cleanups.push(cleanup)
    }
    return out
  }

  return {
    render,
    unmount() {
      for (const c of cleanups.splice(0)) c()
    },
  }
}

function findElements(
  node: unknown,
  predicate: (el: React.ReactElement<any>) => boolean,
  out: React.ReactElement<any>[] = [],
): React.ReactElement<any>[] {
  if (!node || typeof node !== "object") return out
  if (Array.isArray(node)) {
    for (const item of node) findElements(item, predicate, out)
    return out
  }
  if (React.isValidElement(node)) {
    const el = node as React.ReactElement<any>
    if (predicate(el)) out.push(el)
    if (typeof el.type === "function" && el.props) {
      // Only descend into plain stateless child components if needed
      if (el.props.children !== undefined) findElements(el.props.children, predicate, out)
    } else if (el.props?.children !== undefined) {
      findElements(el.props.children, predicate, out)
    }
  }
  return out
}

const SAMPLE_SPEC_CURVE: SpecCurveResult = {
  schema: "killstata_spec_curve",
  version: 1,
  inputName: "did.xlsx",
  y: "y",
  treatment: "treat",
  specSha256: "a".repeat(64),
  generatedAt: 1700000000000,
  summary: {
    totalSpecs: 3,
    convergedSpecs: 3,
    medianEstimate: 0.123,
    minEstimate: 0.095,
    maxEstimate: 0.148,
    shareSameSign: 1,
    shareSignificant05: 1,
    baselineEstimate: 0.123,
  },
  points: [
    {
      id: "spec-1",
      label: "OLS · 无 FE",
      estimate: 0.095,
      stdError: 0.041,
      ciLow: 0.015,
      ciHigh: 0.175,
      pValue: 0.02,
      nobs: 9545,
      r2: 0.31,
      isBaseline: false,
      dimensions: { fe: [], cluster: null, winsor: 0, subsample: null, estimator: "ols" },
      status: "ok",
    },
    {
      id: "spec-2",
      label: "基准 · 双向 FE",
      estimate: 0.123,
      stdError: 0.048,
      ciLow: 0.029,
      ciHigh: 0.217,
      pValue: 0.011,
      nobs: 9545,
      r2: 0.64,
      isBaseline: true,
      dimensions: { fe: ["city", "year"], cluster: "city", winsor: 0.01, subsample: null, estimator: "feols" },
      status: "ok",
    },
    {
      id: "spec-3",
      label: "FE · 平衡面板",
      estimate: 0.148,
      stdError: 0.052,
      ciLow: 0.046,
      ciHigh: 0.25,
      pValue: 0.004,
      nobs: 8820,
      r2: 0.66,
      isBaseline: false,
      dimensions: { fe: ["city", "year"], cluster: "city", winsor: 0.025, subsample: "平衡面板", estimator: "feols" },
      status: "ok",
    },
  ],
}

const SAMPLE_AUDIT: DataEditorAuditReport = {
  schema: "killstata_data_editor_audit",
  version: 1,
  deliveryId: "deliv-42",
  overallStatus: "warn",
  passedCount: 5,
  warnCount: 1,
  failCount: 0,
  totalCount: 6,
  generatedAt: 1700000000000,
  checks: [
    { id: "numeric_provenance", title: "数值溯源", status: "pass", detail: "全部系数均源自结构化结果文件。" },
    { id: "sample_flow_conservation", title: "样本守恒", status: "pass", detail: "原始样本与估计样本守恒。" },
    { id: "reproducibility_ast", title: "复现与脚本审计", status: "pass", detail: "干净目录重放一致。" },
    { id: "credibility_verification", title: "独立复算核验", status: "pass", detail: "跨库复算一致。" },
    { id: "method_diagnostics", title: "方法诊断", status: "warn", detail: "建议补充安慰剂检验。" },
    { id: "environment_and_clusters", title: "环境与聚类自由度", status: "pass", detail: "聚类数 280 满足要求。" },
  ],
}

describe("SpecCurvePanel", () => {
  test("renders top 3 metrics, SVG specification curve, dimension matrix, and hover readout without significance stars", () => {
    mockStore()
    const html = renderToStaticMarkup(
      React.createElement(SpecCurvePanel, {
        workspaceId: "ws-demo",
        initialResult: SAMPLE_SPEC_CURVE,
        staticView: true,
      }),
    )
    expect(html).toContain("规格数")
    expect(html).toContain("中位数")
    expect(html).toContain("同号占比")
    expect(html).toContain("100%")
    expect(html).toContain("0.123")
    expect(html).toContain("<svg")
    expect(html).toContain('stroke-dasharray="3 3"')
    expect(html).toContain("固定效应")
    expect(html).toContain("聚类")
    expect(html).toContain("缩尾")
    expect(html).toContain("子样本")
    expect(html).toContain("估计量")
    expect(html).toContain("基准 · 双向 FE")
    expect(html).toContain("估计值 0.123")
    expect(html).toContain("标准误 0.048")
    expect(html).not.toContain("***")
    expect(html).not.toContain("**")
  })

  test("updates compact readout when hovering or focusing another specification point", () => {
    mockStore()
    const host = renderStateful(() =>
      SpecCurvePanel({
        workspaceId: "ws-demo",
        initialResult: SAMPLE_SPEC_CURVE,
        staticView: true,
      }),
    )
    const el1 = host.render()
    expect(renderToStaticMarkup(el1)).toContain("基准 · 双向 FE")

    // Locate the SpecCurveChart React element and invoke its onSelect callback (bound to hover/focus/click)
    const charts = findElements(el1, (n) => typeof n.type === "function" && typeof n.props?.onSelect === "function")
    expect(charts).toHaveLength(1)
    charts[0]!.props.onSelect("spec-3")

    const el2 = host.render()
    const html2 = renderToStaticMarkup(el2)
    expect(html2).toContain("FE · 平衡面板")
    expect(html2).toContain("估计值 0.148")
    expect(html2).toContain("标准误 0.052")
    expect(html2).toContain("N 8820")
    host.unmount()
  })

  test("pre-fills defaults and runs spec curve via api.runSpecCurve", async () => {
    mockStore()
    const calls: Array<{ wsId: string; body: SpecCurveRequest }> = []
    api.latestSpecCurve = async () => null
    api.runSpecCurve = async (wsId, body) => {
      calls.push({ wsId, body })
      return SAMPLE_SPEC_CURVE
    }

    const host = renderStateful(() =>
      SpecCurvePanel({
        workspaceId: "ws-demo",
        defaults: {
          inputName: "did.xlsx",
          y: "y",
          treatment: "treat",
          fixedEffects: ["city", "year"],
          clusterVar: "city",
        },
      }),
    )
    host.render()
    await Promise.resolve()
    const el = host.render()
    const runBtn = findElements(el, (n) => n.type === "button" && renderToStaticMarkup(n).includes("运行规格曲线") && n.props.onClick !== undefined && n.props["aria-expanded"] === undefined)
    expect(runBtn).toHaveLength(1)
    await runBtn[0]!.props.onClick()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.wsId).toBe("ws-demo")
    expect(calls[0]!.body.y).toBe("y")
    expect(calls[0]!.body.treatment).toBe("treat")
    expect(calls[0]!.body.winsorLevels).toEqual([0, 0.01, 0.025])
    const after = host.render()
    expect(renderToStaticMarkup(after)).toContain("同号占比")
    host.unmount()
  })
})

describe("DataEditorAuditCard & API helpers", () => {
  test("renders compact status bar, expands 6 checklist items, and exposes review.html link", () => {
    mockStore()
    const host = renderStateful(() =>
      DataEditorAuditCard({
        workspaceId: "ws-demo",
        deliveryId: "deliv-42",
        initialReport: SAMPLE_AUDIT,
      }),
    )
    const collapsed = host.render()
    const collapsedHtml = renderToStaticMarkup(collapsed)
    expect(collapsedHtml).toContain("数据编辑预审 · 通过 5/6 项")
    expect(collapsedHtml).toContain("审稿人核验页")
    expect(collapsedHtml).toContain("/api/workspaces/ws-demo/deliveries/deliv-42/review.html")
    expect(collapsedHtml).not.toContain("数值溯源")

    const toggleBtn = findElements(collapsed, (n) => n.type === "button" && n.props["aria-expanded"] === false)
    expect(toggleBtn).toHaveLength(1)
    toggleBtn[0]!.props.onClick()

    const expanded = host.render()
    const expandedHtml = renderToStaticMarkup(expanded)
    expect(expandedHtml).toContain("数值溯源")
    expect(expandedHtml).toContain("样本守恒")
    expect(expandedHtml).toContain("复现与脚本审计")
    expect(expandedHtml).toContain("独立复算核验")
    expect(expandedHtml).toContain("方法诊断")
    expect(expandedHtml).toContain("环境与聚类自由度")
    expect(expandedHtml).toContain("通过")
    expect(expandedHtml).toContain("提醒")
    host.unmount()
  })

  test("api.reviewHtmlUrl encodes workspaceId and deliveryId cleanly", () => {
    expect(api.reviewHtmlUrl("ws 1", "d/2")).toBe("/api/workspaces/ws%201/deliveries/d%2F2/review.html")
  })
})
