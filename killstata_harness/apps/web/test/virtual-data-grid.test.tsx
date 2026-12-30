import { afterEach, describe, expect, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ROW_HEIGHT, VirtualDataGrid, type VirtualDataGridProps } from "../src/components/VirtualDataGrid"
import {
  computeVirtualRange,
  DEFAULT_VIEWPORT_HEIGHT,
  filterGridColumns,
  formatGridCell,
  isNumericGridCell,
} from "../src/lib/virtual-grid-math"

const origResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver

afterEach(() => {
  if (origResizeObserver === undefined) {
    delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver
  } else {
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = origResizeObserver
  }
})

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
  return prev.some((v, i) => !Object.is(v, next[i]))
}

function mountGrid(initialProps: VirtualDataGridProps, initialScrollEl: { clientHeight: number; scrollTop: number } | null = null) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: any[] = []
  let pendingEffects: { idx: number; fn: () => void | (() => void); deps?: unknown[] }[] = []
  let cursor = 0
  let props = initialProps
  let tree: any
  let firstRefUsed = false

  const dispatcher = {
    useState(init: any) {
      const i = cursor++
      if (!(i in cells)) cells[i] = { value: typeof init === "function" ? init() : init }
      return [
        cells[i].value,
        (v: any) => { cells[i].value = typeof v === "function" ? v(cells[i].value) : v },
      ]
    },
    useRef(init: any) {
      const i = cursor++
      if (!(i in cells)) {
        const val = !firstRefUsed && init === null && initialScrollEl !== null ? initialScrollEl : init
        firstRefUsed = true
        cells[i] = { value: { current: val } }
      }
      return cells[i].value
    },
    useMemo(fn: () => any, deps?: unknown[]) {
      const i = cursor++
      if (!(i in cells) || depsChanged(cells[i].deps, deps)) cells[i] = { value: fn(), deps }
      return cells[i].value
    },
    useCallback(fn: any, deps?: unknown[]) {
      const i = cursor++
      if (!(i in cells) || depsChanged(cells[i].deps, deps)) cells[i] = { value: fn, deps }
      return cells[i].value
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++
      if (!(i in cells) || depsChanged(cells[i].deps, deps)) pendingEffects.push({ idx: i, fn, deps })
    },
  }

  const collect = (node: any): any[] => {
    if (Array.isArray(node)) return node.flatMap(collect)
    if (node && typeof node === "object" && node.props) return [node, ...collect(node.props.children)]
    return []
  }

  const draw = (nextProps?: VirtualDataGridProps) => {
    if (nextProps) props = nextProps
    cursor = 0
    pendingEffects = []
    const prevH = internal.H
    internal.H = dispatcher
    try {
      tree = VirtualDataGrid(props)
    } finally {
      internal.H = prevH
    }
    for (const eff of pendingEffects) {
      if (typeof cells[eff.idx]?.cleanup === "function") cells[eff.idx].cleanup()
      cells[eff.idx] = { deps: eff.deps, cleanup: eff.fn() }
    }
    return tree
  }

  return {
    draw,
    html: () => renderToStaticMarkup(tree),
    findAll: (pred: (n: any) => boolean) => collect(tree).filter(pred),
    find: (pred: (n: any) => boolean) => collect(tree).find(pred),
    getRef: (idx: number) => cells[idx]?.value,
    unmount: () => {
      for (const c of cells) {
        if (typeof c?.cleanup === "function") c.cleanup()
      }
    },
  }
}

function countRenderedTr(html: string): number {
  return (html.match(/<tr\b/g) ?? []).length
}

describe("virtual-grid-math", () => {
  test("computeVirtualRange 处理 0 行、小表、100,000 行大表与非法/负滚动夹紧", () => {
    // 0 行与非法 totalRows
    expect(computeVirtualRange(0, 0, 420, 28)).toEqual({
      startIndex: 0,
      endIndex: 0,
      topSpacer: 0,
      bottomSpacer: 0,
      totalHeight: 0,
    })
    expect(computeVirtualRange(-10, 50, 420, 28)).toEqual({
      startIndex: 0,
      endIndex: 0,
      topSpacer: 0,
      bottomSpacer: 0,
      totalHeight: 0,
    })
    expect(computeVirtualRange(Number.NaN, 50, 420, 28).totalHeight).toBe(0)

    // 小表（总高小于视口）
    const small = computeVirtualRange(5, 0, 420, 28)
    expect(small).toEqual({
      startIndex: 0,
      endIndex: 5,
      topSpacer: 0,
      bottomSpacer: 0,
      totalHeight: 140,
    })

    // 100,000 行大表：顶部
    const bigTop = computeVirtualRange(100_000, 0, 420, 28, 6)
    expect(bigTop.startIndex).toBe(0)
    expect(bigTop.endIndex).toBe(21)
    expect(bigTop.topSpacer).toBe(0)
    expect(bigTop.bottomSpacer).toBe((100_000 - 21) * 28)
    expect(bigTop.totalHeight).toBe(2_800_000)

    // 100,000 行大表：中段 + 高度守恒不变式
    const bigMid = computeVirtualRange(100_000, 1_400_000, 420, 28, 6)
    expect(bigMid.startIndex).toBe(50_000 - 6)
    expect(bigMid.endIndex).toBe(50_000 + 15 + 6)
    expect(bigMid.topSpacer + (bigMid.endIndex - bigMid.startIndex) * 28 + bigMid.bottomSpacer).toBe(bigMid.totalHeight)

    // 100,000 行大表：超底滚动与 +Infinity 夹紧
    const bigOver = computeVirtualRange(100_000, 9_999_999, 420, 28, 6)
    expect(bigOver.endIndex).toBe(100_000)
    expect(bigOver.startIndex).toBe(100_000 - 15 - 6)
    expect(bigOver.bottomSpacer).toBe(0)
    expect(bigOver.topSpacer + (bigOver.endIndex - bigOver.startIndex) * 28).toBe(2_800_000)

    const bigInf = computeVirtualRange(100_000, Number.POSITIVE_INFINITY, 420, 28, 6)
    expect(bigInf).toEqual(bigOver)

    // 负滚动 / NaN / -Infinity 夹紧至 0
    expect(computeVirtualRange(100_000, -500, 420, 28, 6)).toEqual(bigTop)
    expect(computeVirtualRange(100_000, Number.NaN, 420, 28, 6)).toEqual(bigTop)
    expect(computeVirtualRange(100_000, Number.NEGATIVE_INFINITY, 420, 28, 6)).toEqual(bigTop)

    // 半行滚动（overscan=0）覆盖视口底部边界行，不留白条
    const partial = computeVirtualRange(100, 14, 420, 28, 0)
    expect(partial.startIndex).toBe(0)
    expect(partial.endIndex).toBe(16)

    // 非法 rowHeight / viewportHeight / overscan 安全回退
    const fallback = computeVirtualRange(100, 0, -100, 0, Number.POSITIVE_INFINITY)
    expect(fallback.startIndex).toBe(0)
    expect(fallback.endIndex).toBeLessThanOrEqual(100)
    expect(fallback.totalHeight).toBe(100 * ROW_HEIGHT)
    expect(fallback.topSpacer + (fallback.endIndex - fallback.startIndex) * ROW_HEIGHT + fallback.bottomSpacer).toBe(
      fallback.totalHeight,
    )
  })

  test("filterGridColumns 大小写不敏感匹配且空串返回原引用", () => {
    const cols = ["firm_id", "City", "GDP_per_capita", "treat", "year"]
    expect(filterGridColumns(cols, "")).toBe(cols)
    expect(filterGridColumns(cols, "   ")).toBe(cols)
    expect(filterGridColumns(cols, "gdp")).toEqual(["GDP_per_capita"])
    expect(filterGridColumns(cols, "  CITY ")).toEqual(["City"])
    expect(filterGridColumns(cols, "nonexistent")).toEqual([])
  })

  test("isNumericGridCell 正确识别数字/百分比/系数并排除前导零代码", () => {
    // 常规数值、百分比、科学计数法、带星号系数
    expect(isNumericGridCell(0)).toBe(true)
    expect(isNumericGridCell(-0)).toBe(true)
    expect(isNumericGridCell(123.45)).toBe(true)
    expect(isNumericGridCell(42n)).toBe(true)
    expect(isNumericGridCell("0")).toBe(true)
    expect(isNumericGridCell("0.00")).toBe(true)
    expect(isNumericGridCell("-1,234.56")).toBe(true)
    expect(isNumericGridCell(".5")).toBe(true)
    expect(isNumericGridCell("1.23e-4")).toBe(true)
    expect(isNumericGridCell("45.2%")).toBe(true)
    expect(isNumericGridCell("-0.125***")).toBe(true)
    expect(isNumericGridCell("0.250** (0.041)")).toBe(true)

    // 排除前导零代码与非数值
    expect(isNumericGridCell("0102")).toBe(false)
    expect(isNumericGridCell("000001")).toBe(false)
    expect(isNumericGridCell(" 007 ")).toBe(false)
    expect(isNumericGridCell("-0102")).toBe(false)
    expect(isNumericGridCell("00")).toBe(false)
    expect(isNumericGridCell("1,2,3")).toBe(false)
    expect(isNumericGridCell("北京市")).toBe(false)
    expect(isNumericGridCell("2020-01-01")).toBe(false)
    expect(isNumericGridCell("")).toBe(false)
    expect(isNumericGridCell(Number.NaN)).toBe(false)
    expect(isNumericGridCell(Number.POSITIVE_INFINITY)).toBe(false)
    expect(isNumericGridCell(null)).toBe(false)
    expect(isNumericGridCell(undefined)).toBe(false)
    expect(isNumericGridCell(true)).toBe(false)
  })

  test("formatGridCell 统一格式化缺失值、数值、前导零代码与文本", () => {
    expect(formatGridCell(null)).toEqual({ text: "—", isNull: true, isNumeric: false })
    expect(formatGridCell(undefined)).toEqual({ text: "—", isNull: true, isNumeric: false })
    expect(formatGridCell("")).toEqual({ text: "—", isNull: true, isNumeric: false })
    expect(formatGridCell("   ")).toEqual({ text: "—", isNull: true, isNumeric: false })
    expect(formatGridCell(Number.NaN)).toEqual({ text: "—", isNull: true, isNumeric: false })
    expect(formatGridCell(42.5)).toEqual({ text: "42.5", isNull: false, isNumeric: true })
    expect(formatGridCell("-0.125***")).toEqual({ text: "-0.125***", isNull: false, isNumeric: true })
    expect(formatGridCell("0102")).toEqual({ text: "0102", isNull: false, isNumeric: false })
    expect(formatGridCell("北京")).toEqual({ text: "北京", isNull: false, isNumeric: false })
    expect(formatGridCell(false)).toEqual({ text: "false", isNull: false, isNumeric: false })
  })
})

describe("VirtualDataGrid 组件", () => {
  test("10,000 行内存数组严格 DOM 虚拟化（SSR 与滚动后 <tr> 均远小于 60）", () => {
    const columns = ["id", "city", "gdp", "year", "treat"]
    const rows = Array.from({ length: 10_000 }, (_, i) => [
      i + 1,
      `城市_${i + 1}`,
      (i * 1.25).toFixed(2),
      2000 + (i % 25),
      i % 2,
    ])

    // SSR 直接渲染 10,000 行
    const ssrHtml = renderToStaticMarkup(createElement(VirtualDataGrid, { columns, rows }))
    const ssrTrCount = countRenderedTr(ssrHtml)
    expect(ssrTrCount).toBeGreaterThan(10)
    expect(ssrTrCount).toBeLessThan(60)
    expect(ssrHtml).toContain("sticky top-0 z-10")
    expect(ssrHtml).toContain("bg-sunk")
    expect(ssrHtml).toContain("城市_1")
    expect(ssrHtml).not.toContain("城市_9999")
    expect(ssrHtml).toContain('data-virtual-spacer="bottom"')
    const expectedBottomHeight = (10_000 - (Math.ceil(DEFAULT_VIEWPORT_HEIGHT / ROW_HEIGHT) + 6)) * ROW_HEIGHT
    expect(ssrHtml).toContain(`height:${expectedBottomHeight}px`)

    // 滚动至中段（约第 5,000 行）：仅渲染局部窗口 + 上下占位行
    const ui = mountGrid({ columns, rows })
    try {
      ui.draw()
      const scroller = ui.find((n) => n.props?.role === "region" && typeof n.props?.onScroll === "function")
      expect(scroller).toBeDefined()
      scroller.props.onScroll({ currentTarget: { scrollTop: 5000 * ROW_HEIGHT } })
      ui.draw()
      const scrolledHtml = ui.html()
      expect(countRenderedTr(scrolledHtml)).toBeLessThan(60)
      expect(scrolledHtml).toContain('data-virtual-spacer="top"')
      expect(scrolledHtml).toContain('data-virtual-spacer="bottom"')
      expect(scrolledHtml).toContain("城市_5001")
      expect(scrolledHtml).not.toContain("城市_1<")
      expect(scrolledHtml).not.toContain("城市_9999")
    } finally {
      ui.unmount()
    }
  })

  test("列筛选正确映射原始列索引、缺失值渲染为柔和 '—'、数值右对齐且排除前导零代码", () => {
    const columns = ["id", "city", "stock_code", "coef", "note", "rate"]
    const rows = [
      [1, "上海", "000001", "-0.250***", null, "12.5%"],
      [2, "", "0102", undefined, "观测备注", 0],
    ]
    const ui = mountGrid({ columns, rows })
    try {
      ui.draw()
      const initHtml = ui.html()
      // 缺失值格式化为 — 且带 data-null="true" 与 text-mute（不降 opacity 以保 WCAG AA）
      expect(initHtml).toContain('data-null="true"')
      expect(initHtml).toContain("—")
      // 数值列右对齐 + tabular-nums，前导零代码 "000001" / "0102" 保持左对齐
      expect(initHtml).toMatch(/data-numeric="true"[^>]*class="[^"]*text-right[^"]*tabular-nums[^"]*"[^>]*><span[^>]*>-0\.250\*\*\*<\/span>/)
      expect(initHtml).toMatch(/data-numeric="true"[^>]*class="[^"]*text-right[^"]*tabular-nums[^"]*"[^>]*><span[^>]*>12\.5%<\/span>/)
      expect(initHtml).not.toMatch(/data-numeric="true"[^>]*><span[^>]*>000001<\/span>/)
      expect(initHtml).not.toMatch(/data-numeric="true"[^>]*><span[^>]*>0102<\/span>/)

      // 筛选列输入 "STOCK"：仅保留 stock_code，且数据按原始列索引 2 读取而非索引 0
      const filterInput = ui.find((n) => n.type === "input" && n.props?.["aria-label"] === "筛选列")
      expect(filterInput).toBeDefined()
      filterInput.props.onChange({ target: { value: "STOCK" } })
      ui.draw()
      const filteredHtml = ui.html()
      expect(filteredHtml).toContain("stock_code")
      expect(filteredHtml).toContain("000001")
      expect(filteredHtml).toContain("0102")
      expect(filteredHtml).toContain("1/6 列")
      expect(filteredHtml).not.toContain("上海")
      expect(filteredHtml).not.toContain("-0.250***")

      // 筛选无匹配时展示空态文案
      const filterInput2 = ui.find((n) => n.type === "input" && n.props?.["aria-label"] === "筛选列")
      filterInput2.props.onChange({ target: { value: "no_such_col" } })
      ui.draw()
      expect(ui.html()).toContain("没有匹配的列")

      // 点击清空列筛选恢复全列
      const clearBtn = ui.find((n) => n.type === "button" && n.props?.["aria-label"] === "清空列筛选")
      expect(clearBtn).toBeDefined()
      clearBtn.props.onClick()
      ui.draw()
      expect(ui.html()).toContain("上海")
      expect(ui.html()).toContain("rate")
    } finally {
      ui.unmount()
    }
  })

  test("服务端分页对象模式：行分页、页大小、列翻页、原码/值标签切换与禁用边界", () => {
    const pageCalls: Array<[number, number]> = []
    const colCalls: number[] = []
    const labelCalls: Array<"raw" | "labels"> = []

    const baseProps: VirtualDataGridProps = {
      columns: ["firm", "region", "sales", "export_share"],
      variableLabels: { region: "所属地区编码" },
      objectRows: [
        { firm: "A", region: "1", sales: 1200.5, export_share: "35.0%" },
        { firm: "B", region: "2", sales: null, export_share: "" },
      ],
      totalRows: 1200,
      totalCols: 60,
      rowOffset: 100,
      pageSize: 100,
      colOffset: 20,
      colLimit: 20,
      labelsMode: "raw",
      onPageChange: (nextOffset, nextSize) => pageCalls.push([nextOffset, nextSize]),
      onColPageChange: (nextColOffset) => colCalls.push(nextColOffset),
      onToggleLabels: (next) => labelCalls.push(next),
      sheetSelector: createElement("div", { "data-testid": "sheet-slot" }, "Sheet1"),
      truncatedNote: "当前展示部分预览",
    }

    const ui = mountGrid(baseProps)
    try {
      ui.draw()
      const html = ui.html()
      // 行号反映 rowOffset + idx + 1
      expect(html).toContain(">101<")
      expect(html).toContain(">102<")
      // 页码指示、列范围、sheet 插槽、截断说明、变量标签 title
      expect(html).toContain("2 / 12")
      expect(html).toContain("列 21–24/60")
      expect(html).toContain('data-testid="sheet-slot"')
      expect(html).toContain("当前展示部分预览")
      expect(html).toContain('title="region — 所属地区编码"')
      // 页大小选项包含 100 / 250 / 500
      expect(html).toContain("100 行/页")
      expect(html).toContain("250 行/页")
      expect(html).toContain("500 行/页")

      // 触发行分页与页大小切换
      const prevPageBtn = ui.find((n) => n.type === "button" && n.props?.["aria-label"] === "上一页")
      const nextPageBtn = ui.find((n) => n.type === "button" && n.props?.["aria-label"] === "下一页")
      const sizeSelect = ui.find((n) => n.type === "select" && n.props?.["aria-label"] === "每页行数")
      expect(prevPageBtn?.props.disabled).toBe(false)
      expect(nextPageBtn?.props.disabled).toBe(false)
      prevPageBtn.props.onClick()
      nextPageBtn.props.onClick()
      sizeSelect.props.onChange({ target: { value: "250" } })
      expect(pageCalls).toEqual([
        [0, 100],
        [200, 100],
        [0, 250],
      ])

      // 触发列翻页
      const prevColBtn = ui.find((n) => n.type === "button" && n.props?.["aria-label"] === "上一批列")
      const nextColBtn = ui.find((n) => n.type === "button" && n.props?.["aria-label"] === "下一批列")
      prevColBtn.props.onClick()
      nextColBtn.props.onClick()
      expect(colCalls).toEqual([0, 40])

      // 触发原码 / 值标签切换
      const labelsBtn = ui.find((n) => n.type === "button" && n.props?.children === "值标签")
      const rawBtn = ui.find((n) => n.type === "button" && n.props?.children === "原码")
      expect(rawBtn?.props["aria-pressed"]).toBe(true)
      expect(labelsBtn?.props["aria-pressed"]).toBe(false)
      labelsBtn.props.onClick()
      rawBtn.props.onClick()
      expect(labelCalls).toEqual(["labels", "raw"])

      // 首/末页与 loading 边界禁用态
      ui.draw({ ...baseProps, rowOffset: 0, colOffset: 0 })
      expect(ui.find((n) => n.type === "button" && n.props?.["aria-label"] === "上一页")?.props.disabled).toBe(true)
      expect(ui.find((n) => n.type === "button" && n.props?.["aria-label"] === "上一批列")?.props.disabled).toBe(true)

      ui.draw({ ...baseProps, rowOffset: 1100, loading: true, onToggleLabels: undefined })
      const loadingHtml = ui.html()
      expect(loadingHtml).toContain("加载中…")
      expect(loadingHtml).not.toContain('aria-label="值标签切换"')
      expect(ui.find((n) => n.type === "button" && n.props?.["aria-label"] === "下一页")?.props.disabled).toBe(true)
      expect(ui.find((n) => n.type === "select" && n.props?.["aria-label"] === "每页行数")?.props.disabled).toBe(true)
    } finally {
      ui.unmount()
    }
  })

  test("空数据态、原型键安全隔离、翻页重置滚动位置与 ResizeObserver 动态响应", () => {
    delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver
    const ui = mountGrid({ columns: ["a", "b"], rows: [] })
    try {
      ui.draw()
      expect(ui.html()).toContain("暂无数据")
    } finally {
      ui.unmount()
    }

    // 原型属性名（toString / constructor）在对象行缺失时绝不泄漏原生函数
    const protoHtml = renderToStaticMarkup(
      createElement(VirtualDataGrid, {
        columns: ["toString", "constructor", "val"],
        objectRows: [{ val: 7 }],
        totalRows: 1,
        rowOffset: 0,
        pageSize: 100,
      }),
    )
    expect(protoHtml).not.toContain("function")
    expect(protoHtml).toContain("—")
    expect(protoHtml).toContain(">7<")

    // ResizeObserver 动态收缩视口高度并验证翻页自动重置 scrollTop
    let roCallback: (() => void) | undefined
    let observed = false
    let disconnected = false
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      constructor(cb: () => void) { roCallback = cb }
      observe() { observed = true }
      disconnect() { disconnected = true }
    }
    const objRows = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `样本_${i + 1}` }))
    const pagedProps: VirtualDataGridProps = {
      columns: ["id", "name"],
      objectRows: objRows,
      totalRows: 300,
      rowOffset: 0,
      pageSize: 100,
      onPageChange() {},
    }
    const mockEl = { clientHeight: 420, scrollTop: 0 }
    const ui2 = mountGrid(pagedProps, mockEl)
    try {
      ui2.draw()
      expect(observed).toBe(true)
      const countAt420 = countRenderedTr(ui2.html())

      // 容器缩小到 84px（3 行可视）触发 ResizeObserver，渲染 <tr> 显著减少
      mockEl.clientHeight = 84
      roCallback?.()
      ui2.draw()
      const countAt84 = countRenderedTr(ui2.html())
      expect(countAt84).toBeLessThan(countAt420)
      expect(countAt84).toBeLessThan(20)

      // 滚动至第 50 行后翻页，立即重置滚动位置并同步归零 DOM scrollTop
      const scroller = ui2.find((n) => n.props?.role === "region" && typeof n.props?.onScroll === "function")
      scroller.props.onScroll({ currentTarget: { scrollTop: 50 * ROW_HEIGHT } })
      mockEl.scrollTop = 50 * ROW_HEIGHT
      ui2.draw()
      expect(ui2.html()).toContain("样本_51")

      ui2.draw({ ...pagedProps, rowOffset: 100 })
      expect(ui2.html()).toContain(">101<")
      expect(ui2.html()).toContain("样本_1")
      expect(mockEl.scrollTop).toBe(0)
    } finally {
      ui2.unmount()
    }
    expect(disconnected).toBe(true)
  })
})
