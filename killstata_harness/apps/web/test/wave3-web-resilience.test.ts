import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import * as React from "react"
import { createElement, Suspense } from "react"
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server"
import type {
  DataProfileResponse,
  Delivery,
  DynamicHarnessSnapshot,
  GatewayEvent,
  SavedResult,
  SkillSummary,
  SpecCurveResult,
  StructuredPreviewExcel,
} from "../../../packages/contract/src"
import { api } from "../src/api"
import { DeliveryPanelCard } from "../src/components/Canvas"
import { Composer, matchSlashItems, type SlashItem } from "../src/components/Composer"
import { DataProfileView } from "../src/components/DataProfile"
import { DynamicHarnessCard, formatHarnessSignals } from "../src/components/DynamicHarnessCard"
import { ErrorBoundary, retryableLazy } from "../src/components/ErrorBoundary"
import { DeliveryCard, DeliverySummaryCard, Md } from "../src/components/Items"
import { LiveManuscriptPanel } from "../src/components/LiveManuscriptPanel"
import { McpJsonImport } from "../src/components/McpJsonImport"
import { McpServerForm } from "../src/components/McpServerForm"
import { PlotStudio } from "../src/components/PlotStudio"
import { extractSpecCurveDefaults, isInterceptTerm, parseEventPeriod, toPlotPoints } from "../src/components/Results"
import { SpecCurvePanel } from "../src/components/SpecCurvePanel"
import { sanitizeDemoDisplayText, sanitizeDemoEvent } from "../src/demo-showcase-data"
import { isImeComposing } from "../src/focus"
import { ComposerMenuPopover, computeComposerMenuLayout, isAnchorOutOfViewport } from "../src/lib/composer-popover"
import { extractDeliveryIdFromItem, resolveDeliveryForCard, resolveInlineDeliveries } from "../src/lib/delivery-binding"
import { sliceSingleTableMarkdown } from "../src/lib/markdown-table"
import {
  buildExcelCacheKey,
  clearPreviewCache,
  EXCEL_CACHE_TTL_MS,
  excelPreviewCacheSize,
  getExcelCache,
  MAX_EXCEL_CACHE,
  setExcelCache,
} from "../src/lib/preview-cache"
import { splitMarkdownMath } from "../src/math"
import { latexToOmml, markdownToWordHtml } from "../src/omml"
import * as storeMod from "../src/store"

if (typeof globalThis.requestAnimationFrame !== "function") {
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number)
  globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>))
}
if (typeof globalThis.EventSource === "undefined") {
  ;(globalThis as any).EventSource = class { close() {} }
}

const restores: (() => void)[] = []

afterEach(() => {
  for (const r of restores.splice(0)) r()
  clearPreviewCache()
  storeMod.clearAllComposerDrafts()
  storeMod.newThread()
})

function makeDelivery(overrides: Partial<Delivery> = {}): Delivery {
  return {
    id: "del-1",
    threadId: "thread-1",
    title: "基准回归交付",
    summary: "双向固定效应",
    createdAt: 1700000000000,
    files: [{ path: "model.json", size: 256, sha256: "a".repeat(64), role: "result" }],
    verification: "unverified",
    provenance: "script_reproduced",
    entrypoint: "run.py",
    reproduction: {
      status: "reproduced",
      reason: "干净重放一致",
      entrypoint: "run.py",
      exitCode: 0,
      durationMs: 120,
      files: [{ path: "model.json", result: "match" }],
      note: "",
    },
    inputs: [],
    environment: {},
    ...overrides,
  }
}

function makeHookHarness() {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: any[] = []
  const effects = new Map<number, any>()
  let cursor = 0
  const prevH = internal.H
  const dispatcher = {
    useState(init: any) {
      const i = cursor++
      if (!(i in cells)) cells[i] = { value: typeof init === "function" ? init() : init }
      return [cells[i].value, (v: any) => { cells[i].value = typeof v === "function" ? v(cells[i].value) : v }]
    },
    useRef(init: any) {
      const i = cursor++
      return (cells[i] ??= { value: { current: init } }).value
    },
    useMemo(fn: any, deps: any[]) {
      const i = cursor++
      const old = cells[i]
      if (!old || deps.length !== old.deps.length || deps.some((v, n) => !Object.is(v, old.deps[n]))) {
        cells[i] = { value: fn(), deps }
      }
      return cells[i].value
    },
    useEffect(effect: any, deps: any[]) {
      const i = cursor++
      const old = cells[i]
      if (!old || deps.length !== old.deps.length || deps.some((v, n) => !Object.is(v, old.deps[n]))) {
        effects.set(i, { i, effect, deps })
      }
    },
    useSyncExternalStore(_sub: any, snap: any) {
      cursor++
      return snap()
    },
  }
  return {
    draw<T>(renderFn: () => T): T {
      cursor = 0
      internal.H = dispatcher
      let tree: T
      try {
        tree = renderFn()
      } finally {
        internal.H = prevH
      }
      for (const next of effects.values()) {
        cells[next.i]?.cleanup?.()
        cells[next.i] = { deps: next.deps, cleanup: next.effect() }
      }
      effects.clear()
      return tree
    },
    cleanup() {
      for (const c of cells) c?.cleanup?.()
    },
  }
}

function findElements(node: any, pred: (el: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== "object") return out
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  if (node.props?.children) findElements(node.props.children, pred, out)
  return out
}

describe("F-04: 全站 React.lazy ErrorBoundary 零白屏防护", () => {
  test("ErrorBoundary 正常态透传子元素，异常态渲染可恢复兜底卡片（常规 + 紧凑）", () => {
    const okHtml = renderToStaticMarkup(createElement(ErrorBoundary, { label: "画布" }, createElement("span", null, "正常内容")))
    expect(okHtml).toContain("正常内容")
    expect(okHtml).not.toContain("加载失败")

    const errFull = renderToStaticMarkup(createElement(ErrorBoundary, { label: "画布", initialError: new Error("chunk 404") }))
    expect(errFull).toContain('role="alert"')
    expect(errFull).toContain("画布加载失败")
    expect(errFull).toContain("重试")
    expect(errFull).toContain("刷新页面")

    const errCompact = renderToStaticMarkup(createElement(ErrorBoundary, { label: "图表精修", compact: true, initialError: new Error("chunk 404") }))
    expect(errCompact).toContain('role="alert"')
    expect(errCompact).toContain("图表精修加载失败")
    expect(errCompact).toContain("重试")
    expect(errCompact).toContain("刷新页面")

    const derived = ErrorBoundary.getDerivedStateFromError(new Error("boom"))
    expect(derived.error?.message).toBe("boom")
  })

  test("全站所有懒加载入口统一使用 retryableLazy 且受 LazyBoundary / ErrorBoundary 保护，零裸 React.lazy 与零裸 <Suspense>", () => {
    const srcRoot = path.resolve(import.meta.dir, "../src")
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [path.join(dir, e.name)] : [],
      )
    const allFiles = walk(srcRoot)
    const nonBoundaryFiles = allFiles.filter((f) => !f.endsWith(`${path.sep}ErrorBoundary.tsx`))
    // 除 ErrorBoundary.tsx 内部封装外，全站禁止裸 React.lazy / lazy(
    const rawLazyFiles = nonBoundaryFiles.filter((f) => /(?:\bReact\.lazy|\blazy)\s*\(/.test(readFileSync(f, "utf8")))
    expect(rawLazyFiles).toEqual([])
    const retryableFiles = nonBoundaryFiles.filter((f) => /\bretryableLazy\s*\(/.test(readFileSync(f, "utf8")))
    expect(retryableFiles.length).toBeGreaterThanOrEqual(7)
    for (const file of retryableFiles) {
      const code = readFileSync(file, "utf8")
      expect(code).not.toContain("<Suspense")
      expect(code).toMatch(/LazyBoundary|ErrorBoundary/)
    }
  })

  test("retryableLazy + ErrorBoundary：分包首次 import reject 后点击「重试」真实二次调用 loader 并恢复渲染", async () => {
    const streamHtml = async (el: React.ReactElement) => {
      const errors: unknown[] = []
      const stream = await renderToReadableStream(el, { onError: (e) => { errors.push(e) } })
      await stream.allReady
      return { html: await new Response(stream).text(), errors }
    }
    let calls = 0
    const FlakyPanel = retryableLazy(async () => {
      calls++
      if (calls === 1) throw new Error("chunk_network_404")
      return { default: () => createElement("section", null, "分包重试恢复成功") }
    })

    const boundary = new ErrorBoundary({
      label: "图表精修",
      children: createElement(Suspense, { fallback: createElement("span", null, "加载中") }, createElement(FlakyPanel)),
    })
    boundary.setState = ((updater: any) => {
      const patch = typeof updater === "function" ? updater(boundary.state, boundary.props) : updater
      boundary.state = { ...boundary.state, ...patch }
    }) as any

    // 第 1 次挂载：loader reject，React 19 触发错误（调用次数=1）
    const first = await streamHtml(boundary.render() as React.ReactElement)
    expect(calls).toBe(1)
    expect(first.errors.length).toBeGreaterThanOrEqual(1)
    expect(String((first.errors[0] as any)?.message ?? first.errors[0])).toContain("chunk_network_404")

    // ErrorBoundary 进入错误兜底态并渲染「重试」按钮
    boundary.setState(ErrorBoundary.getDerivedStateFromError(new Error("chunk_network_404")))
    const fallbackTree = boundary.render() as React.ReactElement
    expect(renderToStaticMarkup(fallbackTree)).toContain("图表精修加载失败")
    const retryBtn = findElements(
      fallbackTree,
      (el) => el.type === "button" && renderToStaticMarkup(el).includes("重试"),
    )[0]
    expect(retryBtn).toBeDefined()

    // 点击「重试」：ErrorBoundary 递增 retryKey 清除 error，retryableLazy 重建 React.lazy 并真实二次调用 loader
    const prevKey = boundary.state.retryKey
    retryBtn.props.onClick()
    expect(boundary.state.error).toBeNull()
    expect(boundary.state.retryKey).not.toBe(prevKey)

    const second = await streamHtml(boundary.render() as React.ReactElement)
    expect(calls).toBe(2)
    expect(second.errors).toEqual([])
    expect(second.html).toContain("分包重试恢复成功")

    // 已成功加载后再次变更代际不会重复触发 loader
    boundary.setState({ retryKey: boundary.state.retryKey + 1 })
    const third = await streamHtml(boundary.render() as React.ReactElement)
    expect(calls).toBe(2)
    expect(third.html).toContain("分包重试恢复成功")
  })
})

describe("F-01: 交付卡精确绑定与跨项目 SpecCurve 归属守卫", () => {
  test("进行中交付调用不按 mine[index] 顶替旧交付卡，且历史交付不被吞掉", () => {
    const d1 = makeDelivery({ id: "d-1", title: "第一轮交付", createdAt: 1000 })
    const d2 = makeDelivery({ id: "d-2", title: "第二轮交付", createdAt: 2000 })
    const inProgressItem: storeMod.Item = {
      id: "call-2",
      type: "dynamicToolCall",
      tool: "research_deliver",
      status: "inProgress",
      contentItems: [],
    }
    expect(extractDeliveryIdFromItem(inProgressItem)).toBeUndefined()
    expect(resolveDeliveryForCard(inProgressItem, [d1])).toBeUndefined()

    // 刷新后仅有历史 d1，第 2 轮刚发起 inProgress 交付：byBlockId 不绑定 d1，且 d1 仍在 unrepresented 中保留显示
    const blocks = [{ kind: "delivery" as const, id: "call-2", item: inProgressItem }]
    const resolved = resolveInlineDeliveries(blocks, [d1])
    expect(resolved.byBlockId.get("call-2")).toBeUndefined()
    expect(resolved.unrepresented.map((d) => d.id)).toEqual(["d-1"])

    // SSE 顺序竞争：item.completed 携带 deliveryId="d-2"，但 d-2 尚未到达 deliveries，绝不回落顶替 d-1
    const raceCompleted: storeMod.Item = {
      id: "call-2",
      type: "dynamicToolCall",
      tool: "research_deliver",
      status: "completed",
      success: true,
      contentItems: [{ type: "inputText", text: JSON.stringify({ deliveryId: "d-2" }) }],
    }
    expect(resolveDeliveryForCard(raceCompleted, [d1])).toBeUndefined()

    // d-2 到达后精确绑定，历史 d-1 仍可见、不重复不丢失
    const afterArrival = resolveInlineDeliveries([{ kind: "delivery", id: "call-2", item: raceCompleted }], [d1, d2])
    expect(afterArrival.byBlockId.get("call-2")?.id).toBe("d-2")
    expect(afterArrival.unrepresented.map((d) => d.id)).toEqual(["d-1"])

    // DeliveryCard 组件渲染进行中项时显示校验加载态而非 d1 标题
    const spy = spyOn(storeMod, "useStore").mockImplementation((sel: any) =>
      sel({ threadId: "thread-1", deliveries: [d1], readOnlyDemo: false, turnId: "t2" }),
    )
    restores.push(() => spy.mockRestore())
    const html = renderToStaticMarkup(createElement(DeliveryCard, { item: inProgressItem, index: 0 }))
    expect(html).toContain("正在校验交付，并在干净目录复现")
    expect(html).not.toContain("第一轮交付")
  })

  test("SpecCurvePanel handleRun 在请求返回前切换工作区时丢弃过期响应，绝不跨项目串台", async () => {
    const state = {
      workspaceId: "ws-A" as string | undefined,
      threadId: "t-A" as string | undefined,
      files: { inputs: [{ path: "panel.csv", size: 100, modifiedAt: 1 }], outputs: [], sourceFiles: [] },
      readOnlyDemo: false,
    }
    const storeSpy = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(state))
    let resolveRun!: (v: SpecCurveResult) => void
    let capturedSignal: AbortSignal | undefined
    const latestSpy = spyOn(api, "latestSpecCurve").mockResolvedValue(null)
    const runSpy = spyOn(api, "runSpecCurve").mockImplementation(
      (_ws, _body, signal) => {
        capturedSignal = signal
        return new Promise<SpecCurveResult>((resolve) => { resolveRun = resolve })
      },
    )
    restores.push(() => { storeSpy.mockRestore(); latestSpy.mockRestore(); runSpy.mockRestore() })

    const harness = makeHookHarness()
    try {
      let tree = harness.draw(() =>
        SpecCurvePanel({ workspaceId: "ws-A", defaults: { inputName: "panel.csv", y: "y", treatment: "treat" } }),
      )
      const submitBtn = findElements(
        tree,
        (el) => el.type === "button" && renderToStaticMarkup(el).includes("运行规格曲线"),
      ).at(-1)
      expect(submitBtn).toBeDefined()
      const runPromise = submitBtn!.props.onClick()
      expect(runSpy).toHaveBeenCalledTimes(1)
      expect(capturedSignal?.aborted).toBe(false)

      // 在请求返回前切换到工作区 ws-B
      state.workspaceId = "ws-B"
      state.threadId = "t-B"
      tree = harness.draw(() =>
        SpecCurvePanel({ workspaceId: "ws-B", defaults: { inputName: "panel.csv", y: "y", treatment: "treat" } }),
      )
      expect(capturedSignal?.aborted).toBe(true)

      resolveRun({
        schema: "killstata_spec_curve",
        version: 1,
        inputName: "panel.csv",
        y: "y",
        treatment: "treat",
        specSha256: "b".repeat(64),
        generatedAt: Date.now(),
        summary: {
          totalSpecs: 2,
          convergedSpecs: 2,
          medianEstimate: 99.9,
          minEstimate: 99.9,
          maxEstimate: 99.9,
          shareSameSign: 1,
          shareSignificant05: 1,
          baselineEstimate: 99.9,
        },
        points: [{
          id: "stale-A",
          label: "来自项目A的过期结果",
          estimate: 99.9,
          stdError: 0.1,
          ciLow: 99.7,
          ciHigh: 100.1,
          pValue: 0.001,
          nobs: 100,
          r2: 0.5,
          isBaseline: true,
          dimensions: { fe: [], cluster: null, winsor: 0, subsample: null, estimator: "ols" },
          status: "ok",
        }],
      })
      await runPromise
      tree = harness.draw(() =>
        SpecCurvePanel({ workspaceId: "ws-B", defaults: { inputName: "panel.csv", y: "y", treatment: "treat" } }),
      )
      const html = renderToStaticMarkup(tree)
      expect(html).not.toContain("99.900")
      expect(html).not.toContain("来自项目A的过期结果")
    } finally {
      harness.cleanup()
    }
  })
})

describe("F-02, F-05, F-11 & 跃迁 5: OMML / math 软换行 / PlotStudio / 单表复制 Word", () => {
  test("markdownToWordHtml 处理 U+2028/U+2029 不死循环，表格内条件期望竖线与范数不拆列丢末列，支持 overline/xmlns:m/ol start", () => {
    const t0 = performance.now()
    const sepHtml = markdownToWordHtml("# title\u2028sub\u2029tail")
    expect(performance.now() - t0).toBeLessThan(200)
    expect(sepHtml).toContain("title</h1>")
    expect(sepHtml).toContain("sub")
    expect(sepHtml).toContain("tail")

    const tableMd = [
      "| 估计量 | 范数 | 普通转义 | 末列说明 |",
      "| --- | --- | --- | --- |",
      "| $E[Y|D=1]$ | $\\|x\\|_2$ | a\\|b | 完整末列 |",
    ].join("\n")
    const tableHtml = markdownToWordHtml(tableMd)
    expect(tableHtml).toContain("完整末列")
    expect(tableHtml).toContain("a|b")
    expect(tableHtml).toContain("∥") // LaTeX \| 保留为双竖线范数而不是被拆为 |
    // 严格 4 个 <td>，没有因公式内竖线拆出多余列
    expect(tableHtml.match(/<td\b/g)?.length).toBe(4)

    // \overline{Y} 转为原生 OMML <m:bar>
    const overHtml = latexToOmml("\\overline{Y}", false)
    expect(overHtml).toContain("<m:bar>")
    expect(overHtml).toContain('<m:pos m:val="top"/>')

    // oMathPara 携带 xmlns:m
    const paraHtml = latexToOmml("Y = \\beta X", true)
    expect(paraHtml).toContain('<m:oMathPara xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">')

    // <ol> 保留 start 编号
    const olHtml = markdownToWordHtml("3. 第三步\n4. 第四步")
    expect(olHtml).toContain('<ol start="3"')
    expect(olHtml).toContain("第三步")
  })

  test("splitMarkdownMath 允许段落内单次软换行公式不断链，同时拒绝跨空行公式", () => {
    const segs = splitMarkdownMath("估计方程为 $Y_{it} = \\alpha_i +\n\\beta D_{it}$ 所示。")
    const mathSegs = segs.filter((s) => s.kind === "inline-math")
    expect(mathSegs).toHaveLength(1)
    expect(mathSegs[0]!.value).toContain("\\alpha_i")
    expect(mathSegs[0]!.value).toContain("\\beta D_{it}")

    const blankBreak = splitMarkdownMath("前段 $a\n\n后段 b$")
    expect(blankBreak.filter((s) => s.kind === "inline-math")).toHaveLength(0)
  })

  test("事件研究正则识别 rel_time::-4 / C(rel_time)[T.-4]，单个控制项不清空 period，极大 SE 不产生 NaN，Constant 排除出主自变量", () => {
    expect(parseEventPeriod("rel_time::-4")).toBe(-4)
    expect(parseEventPeriod("rel_time::-4:treat")).toBe(-4)
    expect(parseEventPeriod("C(rel_time)[T.-4]")).toBe(-4)
    expect(parseEventPeriod("C(event_time, Treatment(-1))[T.2]")).toBe(2)
    expect(parseEventPeriod("size")).toBeUndefined()

    const pts = toPlotPoints([
      { name: "rel_time::-2", est: -0.01, se: 0.02 },
      { name: "rel_time::-1", est: 0, se: 0 },
      { name: "rel_time::0", est: 0.08, se: 0.03 },
      { name: "C(rel_time)[T.1]", est: 0.14, se: 0.03 },
      { name: "size", est: 0.5, se: 0.1 },
    ])
    expect(pts.filter((p) => p.period !== undefined).map((p) => p.period)).toEqual([-2, -1, 0, 1])

    // PlotStudio 遇控制变量混入时自动切事件研究模式；极大 SE（5e307 / 1e308）绝不产生 NaN 坐标
    const hugeSeHtml = renderToStaticMarkup(
      createElement(PlotStudio, {
        points: [
          { label: "x1", estimate: 0.5, se: 5e307 },
          { label: "x2", estimate: -0.2, se: 1e308 },
        ],
      }),
    )
    expect(hugeSeHtml).not.toContain("NaN")
    expect(hugeSeHtml).not.toContain("Infinity")

    // extractSpecCurveDefaults 排除 Constant / Intercept
    expect(isInterceptTerm("Constant")).toBe(true)
    expect(isInterceptTerm("Intercept")).toBe(true)
    const model: SavedResult = {
      id: "r1",
      threadId: "t1",
      turnId: "turn1",
      path: "m.json",
      modifiedAt: 1,
      summary: {
        label: "OLS",
        dependent: "y",
        library: "statsmodels",
        modelClass: "OLS",
        spec: "y ~ treat + size",
        vcovType: "HC1",
        nobs: 100,
        clusters: { variables: [], counts: {} },
        fixedEffects: [],
        terms: [
          { name: "Constant", estimate: 1.2, stdError: 0.2, p: 0.001 },
          { name: "Intercept", estimate: 1.2, stdError: 0.2, p: 0.001 },
          { name: "treat", estimate: 0.4, stdError: 0.1, p: 0.001 },
          { name: "size", estimate: 0.1, stdError: 0.05, p: 0.04 },
        ],
        termCount: 4,
      },
    }
    expect(extractSpecCurveDefaults(model).treatment).toBe("treat")
    expect(extractSpecCurveDefaults(model).controls).toEqual(["size"])
  })

  test("Markdown 渲染表格包外层容器并提供悬浮极简「复制 Word」按钮且准确切出单表", () => {
    const spy = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel({ readOnlyDemo: false }))
    restores.push(() => spy.mockRestore())
    const md = [
      "表 1：",
      "",
      "| 变量 | (1) |",
      "| --- | ---: |",
      "| treat | 0.250 |",
      "",
      "表 2：",
      "",
      "| 变量 | (2) |",
      "| --- | ---: |",
      "| size | 0.100 |",
    ].join("\n")
    const html = renderToStaticMarkup(createElement(Md, { text: md }))
    expect(html).toContain("ks-table-block")
    expect(html).toContain('aria-label="复制表格为 Word"')
    expect(html).toContain("opacity-0")
    expect(html).toContain("group-hover/table:opacity-100")

    // sliceSingleTableMarkdown 按 AST offset 只切第一张表，不串入第二张表
    const start = md.indexOf("| 变量 | (1) |")
    const end = md.indexOf("| treat | 0.250 |") + "| treat | 0.250 |".length
    const sliced = sliceSingleTableMarkdown(md, { position: { start: { offset: start }, end: { offset: end } } }, null)
    expect(sliced).toContain("0.250")
    expect(sliced).not.toContain("0.100")
  })
})

describe("F-03: DynamicHarnessCard 映射 data_profile:*、去重与克制预规格告警", () => {
  test("formatHarnessSignals 映射全部 data_profile:* 并不裸露内部码，探索阶段克制二元/零膨胀/共线假警报", () => {
    const preSpec = formatHarnessSignals(
      [
        "data_profile:staggered_treatment",
        "trait:staggered_treatment",
        "data_profile:binary_dependent",
        "data_profile:zero_inflated_dependent",
        "data_profile:collinearity",
        "data_profile:unknown_internal_code",
      ],
      "exploration_cleaning",
    )
    expect(preSpec).toHaveLength(1)
    expect(preSpec[0]).toContain("多期交错处理")
    expect(preSpec.join(" ")).not.toContain("data_profile:")

    const modeling = formatHarnessSignals(
      ["data_profile:binary_dependent", "data_profile:collinearity", "data_profile:few_clusters"],
      "modeling_diagnostics",
    )
    expect(modeling).toHaveLength(3)
    expect(modeling.join(" ")).not.toContain("data_profile:")
    expect(modeling.join(" ")).toContain("二元因变量")
    expect(modeling.join(" ")).toContain("高共线特征")
    expect(modeling.join(" ")).toContain("少聚类簇数")

    const snap: DynamicHarnessSnapshot = {
      schema: "killstata_dynamic_harness",
      version: 1,
      workspaceId: "ws-1",
      threadId: "t-1",
      workflowStage: "estimation",
      contextStage: "modeling_diagnostics",
      profile: "free",
      shellAllowed: true,
      grantsExecution: false,
      skills: ["did"],
      basis: [],
      rationale: "",
      prunedSections: [],
      injectedSections: [],
      tokenBudget: { targetMinTokens: 512, targetMaxTokens: 28000, estimatedContextTokens: 1000, prunedBytes: 0, totalPromptChars: 1000, withinHealthyWindow: true, cumulativeTokens: null },
      pendingValidators: [{ id: "v1", kind: "dynamic_method_check", status: "pending", label: "待核对检验" }],
      activeRecipes: [],
      triggeredSignals: ["data_profile:staggered_treatment"],
    }
    const storeSpy = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel({ workspaceId: "ws-1", threadId: "t-1", dynamicHarness: snap }))
    restores.push(() => storeSpy.mockRestore())
    const dedupHtml = renderToStaticMarkup(createElement(DynamicHarnessCard, { workspaceId: "ws-1", threadId: "t-1", deliveries: [], snapshot: snap, hideValidators: true }))
    expect(dedupHtml).toContain("多期交错处理")
    expect(dedupHtml).not.toContain("data_profile:")
    expect(dedupHtml).not.toContain("待核对检验项")
  })
})

describe("F-06, F-07, F-08: 全局发送锁、导航清理、二轮 Esc、steerQueuedNow、compacting 与 IME", () => {
  test("isImeComposing 统一覆盖 isComposing 与 keyCode === 229", () => {
    expect(isImeComposing({ isComposing: true })).toBe(true)
    expect(isImeComposing({ keyCode: 229 })).toBe(true)
    expect(isImeComposing({ nativeEvent: { isComposing: true } })).toBe(true)
    expect(isImeComposing({ nativeEvent: { keyCode: 229 } })).toBe(true)
    expect(isImeComposing({ isComposing: false, keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false)
  })

  test("store 全局发送并发锁防冷启动连发；二轮 Esc 清 turnId/runningIds；steerQueuedNow 保留 skills/mentions/plan；切线程不卡死 compactingThreadId", async () => {
    let resolveCreate!: (v: any) => void
    const createSpy = spyOn(api, "createThread").mockImplementation(() => new Promise((r) => { resolveCreate = r }))
    const startSpy = spyOn(api, "startTurn").mockResolvedValue({ turnId: "turn-1" } as any)
    const steerSpy = spyOn(api, "steer").mockResolvedValue({ turnId: "turn-2", deduped: false })
    const intSpy = spyOn(api, "interrupt").mockResolvedValue({} as any)
    let resolveCompact!: () => void
    const compactSpy = spyOn(api, "compactThread").mockImplementation(() => new Promise<void>((r) => { resolveCompact = r }) as any)
    const filesSpy = spyOn(api, "files").mockResolvedValue({ inputs: [], outputs: [] } as any)
    const threadsSpy = spyOn(api, "threads").mockResolvedValue([] as any)
    const readSpy = spyOn(api, "readThread").mockResolvedValue({ turns: [] } as any)
    const stateSpy = spyOn(api, "state").mockResolvedValue({ active: [], pending: [], deliveries: [], undelivered: [], plans: [], results: [], ledger: {} } as any)
    restores.push(() => {
      createSpy.mockRestore(); startSpy.mockRestore(); steerSpy.mockRestore(); intSpy.mockRestore()
      compactSpy.mockRestore(); filesSpy.mockRestore(); threadsSpy.mockRestore(); readSpy.mockRestore(); stateSpy.mockRestore()
    })

    await storeMod.openWorkspace("ws-lock")

    // 1. 并发冷启动连发：第 2 次 send 在第 1 次 createThread 完成前被全局锁拦截，createThread 仅调用 1 次
    const p1 = storeMod.send("第一条消息")
    const p2 = storeMod.send("重复连发")
    resolveCreate({ id: "t-lock-1", title: "测试", updatedAt: 1, profile: "free" })
    await Promise.all([p1, p2])
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(startSpy).toHaveBeenCalledTimes(1)

    // 2. 第 2 轮 Esc 撤回必须清空 turnId 与 runningIds
    startSpy.mockResolvedValueOnce({ turnId: "turn-2" } as any)
    // 结束第一轮后发起第二轮
    await storeMod.openThread("t-lock-1")
    await storeMod.send("第二轮发错", "default", undefined, { rawText: "第二轮发错", pillSkills: [] })
    const recalled = storeMod.recallPendingTurn()
    expect(recalled?.text).toBe("第二轮发错")
    let snapTurnId: string | undefined = "sentinel"
    let snapRunning: string[] = ["sentinel"]
    const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const prevH = internal.H
    internal.H = { useSyncExternalStore: (_s: any, g: any) => g() }
    try {
      snapTurnId = storeMod.useStore((s) => s.turnId)
      snapRunning = storeMod.useStore((s) => s.runningIds)
    } finally {
      internal.H = prevH
    }
    expect(snapTurnId).toBeUndefined()
    expect(snapRunning).not.toContain("t-lock-1")

    // 3. steerQueuedNow 在运行中保留 skills / mentions / plan
    startSpy.mockResolvedValueOnce({ turnId: "turn-3" } as any)
    await storeMod.send("第三轮运行中")
    await storeMod.enqueueTurn("做稳健性检验", "plan", undefined, {
      skills: ["did"],
      mentions: [{ name: "panel.csv", path: "panel.csv", kind: "file", scope: "inputs" }],
    })
    let queuedId = ""
    internal.H = { useSyncExternalStore: (_s: any, g: any) => g() }
    try {
      queuedId = storeMod.useStore((s) => s.queued["t-lock-1"]?.[0]?.id ?? "")
    } finally {
      internal.H = prevH
    }
    expect(queuedId).not.toBe("")
    await storeMod.steerQueuedNow("t-lock-1", queuedId)
    expect(steerSpy).toHaveBeenCalled()
    const steerPayload = steerSpy.mock.calls[0]?.[2]
    expect(steerPayload?.text).toContain("/plan")
    expect(steerPayload?.text).toContain("/did")
    expect(steerPayload?.text).toContain("@panel.csv")

    // 4. compactCurrentThread 切走线程后完成仍清理 compactingThreadId（绝不卡死）
    await storeMod.openThread("t-lock-1")
    const compactPromise = storeMod.compactCurrentThread()
    storeMod.newThread() // 切走线程
    resolveCompact()
    await compactPromise
    internal.H = { useSyncExternalStore: (_s: any, g: any) => g() }
    let compactingAfter: string | undefined = "stuck"
    try {
      compactingAfter = storeMod.useStore((s) => s.compactingThreadId)
    } finally {
      internal.H = prevH
    }
    expect(compactingAfter).toBeUndefined()
  })
})

describe("F-09, F-10, F-13, F-14, F-15: 弹窗错显 / Demo 清理 / 菜单翻转 / 缓存版本 / DataProfile 计数", () => {
  test("McpServerForm 与 McpJsonImport 将错误直接渲染在模态框内部顶层", () => {
    const formHtml = renderToStaticMarkup(
      createElement(McpServerForm, {
        open: true,
        lang: "zh",
        editingServer: null,
        busy: false,
        conflict: false,
        error: "MCP 名称重复",
        name: "demo",
        onNameChange: () => {},
        transport: "stdio",
        onTransportChange: () => {},
        approvalMode: "writes",
        onApprovalModeChange: () => {},
        command: "npx",
        onCommandChange: () => {},
        argsText: "",
        onArgsTextChange: () => {},
        envRows: [],
        onEnvRowsChange: () => {},
        url: "",
        onUrlChange: () => {},
        bearerToken: "",
        onBearerTokenChange: () => {},
        headerRows: [],
        onHeaderRowsChange: () => {},
        onSubmit: () => {},
        onClose: () => {},
        onRefreshConflict: () => {},
      }),
    )
    expect(formHtml).toContain('role="alert"')
    expect(formHtml).toContain("MCP 名称重复")

    const jsonHtml = renderToStaticMarkup(
      createElement(McpJsonImport, {
        open: true,
        lang: "zh",
        busy: false,
        conflict: false,
        error: "JSON 语法错误",
        jsonText: "{bad",
        onJsonTextChange: () => {},
        onSubmit: () => {},
        onClose: () => {},
        onRefreshConflict: () => {},
      }),
    )
    expect(jsonHtml).toContain('role="alert"')
    expect(jsonHtml).toContain("JSON 语法错误")
  })

  test("?demo=1 清理首气泡内部词、去重 verified+L1 双徽标、安全禁用 Word 导出", () => {
    expect(sanitizeDemoDisplayText("确认后 research_run(specId)，完整 execution 预览")).not.toContain("research_run")
    const ev: GatewayEvent = {
      type: "item.completed",
      threadId: "t1",
      turnId: "turn1",
      item: {
        id: "u1",
        type: "userMessage",
        content: [{ type: "text", text: "确认后 research_run(specId) 执行" }],
      },
    }
    const cleanEv = sanitizeDemoEvent(ev) as any
    expect(cleanEv.item.content[0].text).not.toContain("research_run")

    // verified + L1 去重：只出现「跨库独立复算一致」，不再重复「跨库复算一致」
    const l1Verified = makeDelivery({ verification: "verified", credibilityTier: "L1" })
    const summaryHtml = renderToStaticMarkup(createElement(DeliverySummaryCard, { delivery: l1Verified }))
    expect(summaryHtml).toContain("跨库独立复算一致")
    expect(summaryHtml).not.toContain("跨库复算一致")

    const panelHtml = renderToStaticMarkup(createElement(DeliveryPanelCard, { ws: "ws-1", d: l1Verified, staticView: true }))
    expect(panelHtml).toContain("跨库独立复算一致")
    expect(panelHtml).not.toContain("跨库复算一致")

    // LiveManuscriptPanel 演示态禁用 Word 按钮
    const msHtml = renderToStaticMarkup(
      createElement(LiveManuscriptPanel, {
        deliveryId: "demo-1",
        defaultOpen: true,
        disabledFormats: { docx: "桌面版可用" },
        disableRefreshReason: "桌面版可用",
        onExport: async () => {},
        onRefresh: async () => ({ totalUpdated: 0, unchangedCount: 0, missingKeys: [], hasSignFlip: false, hasSignificanceFlip: false, changes: [] }),
      }),
    )
    expect(msHtml).toMatch(/disabled=""[^>]*title="桌面版可用"[^>]*>.*Word/s)
  })

  test("/ 菜单过滤内部技能 research-workflow 与 data-check；近顶缘自动向下翻转防裁切", () => {
    const cmds: Extract<SlashItem, { kind: "command" }>[] = [
      { kind: "command", id: "plan", name: "plan", description: "方案模式" },
    ]
    const skills: SkillSummary[] = [
      { name: "research-workflow", description: "内部", source: "builtin", scope: "global", globalEnabled: true, effectiveEnabled: true, managedCompatible: true, editable: false, deletable: false },
      { name: "data-check", description: "内部", source: "builtin", scope: "global", globalEnabled: true, effectiveEnabled: true, managedCompatible: true, editable: false, deletable: false },
      { name: "did", description: "双重差分", source: "builtin", scope: "global", globalEnabled: true, effectiveEnabled: true, managedCompatible: true, editable: false, deletable: false },
    ]
    const names = matchSlashItems(cmds, skills, "", { isManaged: false }).map((x) => x.name)
    expect(names).toContain("did")
    expect(names).not.toContain("research-workflow")
    expect(names).not.toContain("data-check")

    // 锚点靠近顶缘（top=60，下方空间充足）：翻转到下方展开
    const below = computeComposerMenuLayout({ left: 100, top: 60, bottom: 140, width: 520 }, 720, 288)
    expect(below.placement).toBe("below")
    expect(Number(below.style.top)).toBeGreaterThanOrEqual(140)
    expect(Number(below.style.maxHeight)).toBeLessThanOrEqual(288)

    // 锚点靠近底缘（top=560）：向上展开
    const above = computeComposerMenuLayout({ left: 100, top: 560, bottom: 640, width: 520 }, 720, 288)
    expect(above.placement).toBe("above")
    expect(Number(above.style.bottom)).toBeGreaterThan(0)

    // 锚点滚出视口判定（正常视口与 SSR 零尺寸不误判，滚出四边准确判为隐藏）
    expect(isAnchorOutOfViewport({ left: 100, right: 620, top: 560, bottom: 640, width: 520, height: 80 }, 1280, 720)).toBe(false)
    expect(isAnchorOutOfViewport({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }, 1280, 720)).toBe(false)
    expect(isAnchorOutOfViewport({ left: 100, right: 620, top: -90, bottom: -10, width: 520, height: 80 }, 1280, 720)).toBe(true)
    expect(isAnchorOutOfViewport({ left: 100, right: 620, top: 740, bottom: 820, width: 520, height: 80 }, 1280, 720)).toBe(true)
  })

  test("ComposerMenuPopover 支持点击外部关闭与锚点滚出视口自动隐藏，且 Composer 直接 steer 透传 mode/skills/mentions", async () => {
    const winListeners = new Map<string, Set<EventListener>>()
    const docListeners = new Map<string, Set<EventListener>>()
    const prevWin = (globalThis as any).window
    const prevDoc = (globalThis as any).document
    let anchorRect = { left: 100, right: 620, top: 520, bottom: 600, width: 520, height: 80 }
    const anchorEl = {
      getBoundingClientRect: () => anchorRect,
      contains: (node: any) => node === anchorEl,
    } as any
    const outsideNode = {} as any
    ;(globalThis as any).window = {
      innerWidth: 1280,
      innerHeight: 720,
      addEventListener: (ev: string, fn: EventListener) => {
        if (!winListeners.has(ev)) winListeners.set(ev, new Set())
        winListeners.get(ev)!.add(fn)
      },
      removeEventListener: (ev: string, fn: EventListener) => { winListeners.get(ev)?.delete(fn) },
    }
    ;(globalThis as any).document = {
      body: { nodeType: 1 },
      addEventListener: (ev: string, fn: EventListener) => {
        if (!docListeners.has(ev)) docListeners.set(ev, new Set())
        docListeners.get(ev)!.add(fn)
      },
      removeEventListener: (ev: string, fn: EventListener) => { docListeners.get(ev)?.delete(fn) },
    }
    restores.push(() => {
      if (prevWin === undefined) delete (globalThis as any).window
      else (globalThis as any).window = prevWin
      if (prevDoc === undefined) delete (globalThis as any).document
      else (globalThis as any).document = prevDoc
    })

    const harness = makeHookHarness()
    let closedCount = 0
    try {
      let el = harness.draw(() =>
        ComposerMenuPopover({
          anchorRef: { current: anchorEl },
          open: true,
          label: "斜杠指令与技能",
          onClose: () => { closedCount++ },
          children: createElement("div", null, "menu-item"),
        }),
      )
      expect(el).not.toBeNull()

      // 点击锚点内部不关闭
      for (const fn of docListeners.get("pointerdown") ?? []) fn({ target: anchorEl } as any)
      expect(closedCount).toBe(0)

      // 点击外部区域触发关闭
      for (const fn of docListeners.get("pointerdown") ?? []) fn({ target: outsideNode } as any)
      expect(closedCount).toBe(1)

      // 锚点滚出视口上方后触发 scroll -> 浮层自动隐藏返回 null
      anchorRect = { left: 100, right: 620, top: -90, bottom: -10, width: 520, height: 80 }
      for (const fn of winListeners.get("scroll") ?? []) fn({} as any)
      el = harness.draw(() =>
        ComposerMenuPopover({
          anchorRef: { current: anchorEl },
          open: true,
          label: "斜杠指令与技能",
          onClose: () => { closedCount++ },
          children: createElement("div", null, "menu-item"),
        }),
      )
      expect(el).toBeNull()
    } finally {
      harness.cleanup()
    }

    // Composer 直接 steer 透传 mode="plan" 与 { skills, mentions }
    const composerHarness = makeHookHarness()
    const steerSpy = spyOn(storeMod, "steer").mockResolvedValue(undefined)
    const skillsSpy = spyOn(api, "skills").mockResolvedValue({
      schema: "killstata_skills_catalog",
      version: 1,
      syncExternalDirs: false,
      workspaceId: "ws-1",
      skills: [],
    })
    const stateMock: any = {
      workspaceId: "ws-1",
      threadId: "t-1",
      turnId: "turn-1",
      threads: [{ id: "t-1", profile: "free" }],
      pendingThreadProfile: "free",
      pending: [],
      runningIds: ["t-1"],
      sending: false,
      planMode: true,
      composerSkills: ["did"],
      composerImages: [],
      queued: {},
      pendingMention: undefined,
      draft: "",
      files: { inputs: [{ path: "panel.csv", size: 100, modifiedAt: 1 }], outputs: [], sourceFiles: [], sourceDirs: [] },
      uploading: [],
      health: { modelConfigured: true, provider: "deepseek" },
      skillsCatalogSeq: 0,
      compactingThreadId: undefined,
      compactDoneAt: undefined,
      pendingRecall: undefined,
      readOnlyDemo: false,
    }
    const storeSpy = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(stateMock))
    restores.push(() => { steerSpy.mockRestore(); skillsSpy.mockRestore(); storeSpy.mockRestore() })
    try {
      let tree = composerHarness.draw(() => Composer({}))
      let textarea = findElements(tree, (el) => el.type === "textarea")[0]
      expect(textarea).toBeDefined()
      textarea.props.onChange({ target: { value: "请结合 @panel.csv 补充稳健性", selectionStart: 19 } })
      tree = composerHarness.draw(() => Composer({}))
      textarea = findElements(tree, (el) => el.type === "textarea")[0]
      // 默认 busySend="queue"，Cmd/Ctrl+Enter 触发立即补充（steer）
      textarea.props.onKeyDown({
        key: "Enter",
        shiftKey: false,
        metaKey: true,
        ctrlKey: false,
        nativeEvent: { isComposing: false },
        preventDefault: () => {},
      })
      await Promise.resolve()
      expect(steerSpy).toHaveBeenCalledTimes(1)
      const [sentText, sentImgs, sentMode, sentOpts] = steerSpy.mock.calls[0]!
      expect(sentText).toContain("@panel.csv")
      expect(sentImgs).toEqual([])
      expect(sentMode).toBe("plan")
      expect(sentOpts).toEqual({
        skills: ["did"],
        mentions: [{ name: "panel.csv", path: "panel.csv", kind: "file", scope: "inputs" }],
      })
    } finally {
      composerHarness.cleanup()
    }
  })

  test("preview-cache 支持版本/时间戳键隔离、TTL 过期与容量上限淘汰", () => {
    const sampleExcel = (sheet: string): StructuredPreviewExcel => ({
      format: "xlsx",
      path: "a.xlsx",
      sheets: [sheet],
      activeSheet: sheet,
      totalRows: 10,
      totalCols: 2,
      rows: [["a", "b"]],
      mergedRanges: [],
      truncated: false,
    })
    const k1 = buildExcelCacheKey("ws-1", "inputs", "a.xlsx", "S1", "1000:500")
    const k2 = buildExcelCacheKey("ws-1", "inputs", "a.xlsx", "S1", "2000:520")
    expect(k1).not.toBe(k2)
    setExcelCache(k1, sampleExcel("S1"), 10_000)
    expect(getExcelCache(k1, 10_500)?.activeSheet).toBe("S1")
    expect(getExcelCache(k2, 10_500)).toBeUndefined()
    // TTL 超期自动失效
    expect(getExcelCache(k1, 10_000 + EXCEL_CACHE_TTL_MS + 1)).toBeUndefined()

    // 容量上限 MAX_EXCEL_CACHE 强制淘汰最旧条目
    for (let i = 0; i < MAX_EXCEL_CACHE + 10; i++) {
      setExcelCache(`k-${i}`, sampleExcel(`S${i}`), 20_000 + i)
    }
    expect(excelPreviewCacheSize()).toBe(MAX_EXCEL_CACHE)
    expect(getExcelCache("k-0", 20_100)).toBeUndefined()
    expect(getExcelCache(`k-${MAX_EXCEL_CACHE + 9}`, 20_100)?.activeSheet).toBe(`S${MAX_EXCEL_CACHE + 9}`)
  })

  test("DataProfileView 分组计数与可见疑点条目对齐（1 类 3 列明确标注 1 类 · 3 列）", () => {
    const resp: DataProfileResponse = {
      status: "ready",
      inputName: "panel.csv",
      cache: { hit: false, key: "k", path: "p" },
      profile: {
        schema: "killstata_data_profile",
        version: 2,
        inputSHA256: "a".repeat(64),
        readSpecHash: "b".repeat(64),
        effectiveReadSpec: { format: "csv", encoding: "utf-8", delimiter: ",", naMarkers: ["NA"], headerRows: 1, nameRow: 1, namesMode: "row", footerRows: 0, textColumns: [] },
        calculator: { engineVersion: "0.2.17", pythonVersion: "3.12", libraries: {} },
        evidence: { computation: "owned_reader_call", sourceAuthentication: "unverified" },
        table: { rows: 100, columns: 3, droppedEmptyRows: 0 },
        scope: { kind: "full", observedRows: 100, populationRows: 100, fullTableCovered: true, sampled: false },
        readDiagnostics: { scope: "full_read", confirmedByUser: true, fullReadRows: 100, warnings: [], warningSummary: { total: 0, included: 0, omitted: 0, truncated: 0 }, warningOmissionReason: null },
        columns: [],
        keyCandidates: [],
        timeCoverage: [],
        suspicions: [
          { code: "extreme_outliers", column: "x1", evidence: "e", observed: {}, ruleVersion: "v1" },
          { code: "extreme_outliers", column: "x2", evidence: "e", observed: {}, ruleVersion: "v1" },
          { code: "extreme_outliers", column: "x3", evidence: "e", observed: {}, ruleVersion: "v1" },
        ],
      },
    }
    const html = renderToStaticMarkup(createElement(DataProfileView, { state: { kind: "ready", response: resp } }))
    expect(html).toContain("待核对线索（1 类 · 3 列）")
    expect(html).toContain("待核对疑点 1 类（3 列）")
  })
})
