import { describe, expect, mock, test } from "bun:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { LiveManuscriptPanel, type ManuscriptRefreshAudit, type ManuscriptSlotItem } from "../src/components/LiveManuscriptPanel"
import { Table1Panel } from "../src/components/Table1Panel"
import { listManuscriptSlots, listTable1, type WorkspaceTable1Item } from "../src/lib/table1-api"

let nextId = 0

function renderStateful<T>(renderFn: () => T) {
  const internal = (React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown } })
    .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: unknown[] = []
  const cleanups: Array<() => void> = []
  let pendingEffects: Array<{ idx: number; fn: () => void | (() => void); deps?: unknown[] }> = []
  let cursor = 0

  const depsChanged = (prev?: unknown[], next?: unknown[]) => {
    if (!prev || !next || prev.length !== next.length) return true
    return prev.some((v, i) => !Object.is(v, next[i]))
  }

  const dispatcher = {
    useState(init: unknown) {
      const i = cursor++
      if (cells[i] === undefined) cells[i] = typeof init === "function" ? (init as () => unknown)() : init
      const set = (next: unknown) => {
        cells[i] = typeof next === "function" ? (next as (prev: unknown) => unknown)(cells[i]) : next
      }
      return [cells[i], set]
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const i = cursor++
      const slot = cells[i] as { value: unknown; deps?: unknown[] } | undefined
      if (!slot || depsChanged(slot.deps, deps)) {
        cells[i] = { value: fn(), deps }
      }
      return (cells[i] as { value: unknown }).value
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++
      const slot = cells[i] as { deps?: unknown[] } | undefined
      if (!slot || depsChanged(slot.deps, deps)) {
        pendingEffects.push({ idx: i, fn, deps })
      }
    },
    useRef(init: unknown) {
      const i = cursor++
      if (cells[i] === undefined) cells[i] = { current: init }
      return cells[i]
    },
    useCallback<F>(fn: F) {
      cursor++
      return fn
    },
    useId() {
      const i = cursor++
      if (cells[i] === undefined) cells[i] = `:t${++nextId}:`
      return cells[i] as string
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
      const prev = cells[eff.idx] as { cleanup?: () => void } | undefined
      if (typeof prev?.cleanup === "function") prev.cleanup()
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

const BALANCE_ITEM: WorkspaceTable1Item = {
  id: "delivery:d1:table1_bal.json",
  source: "delivery",
  deliveryId: "d1",
  deliveryTitle: "主交付",
  path: "table1_bal.json",
  modifiedAt: 1700000000000,
  table1: {
    schema: "kausal_table1",
    version: 1,
    kind: "balance",
    title: "协变量均衡性检验",
    groupVar: "treat",
    treatedLabel: "试点组",
    controlLabel: "非试点组",
    nobs: 120,
    nTreated: 60,
    nControl: 60,
    omnibusF: 1.85,
    omnibusP: 0.142,
    summaryRows: [
      { variable: "income", label: "家庭收入", n: 120, mean: 50.5, sd: 7.2, min: 30, p50: 50, max: 72 },
    ],
    balanceRows: [
      {
        variable: "income",
        label: "家庭收入",
        nTreated: 60,
        meanTreated: 52.0,
        sdTreated: 7.0,
        nControl: 60,
        meanControl: 49.0,
        sdControl: 7.4,
        diff: 3.0,
        se: 1.31,
        tStat: 2.29,
        pValue: 0.024,
        smd: 0.416,
      },
    ],
    note: "均衡检验附注",
  },
}

const SUMMARY_ITEM: WorkspaceTable1Item = {
  id: "output:desc.json",
  source: "output",
  path: "desc.json",
  modifiedAt: 1690000000000,
  table1: {
    schema: "kausal_table1",
    version: 1,
    kind: "summary",
    title: "核心变量描述统计",
    nobs: 250,
    summaryRows: [
      { variable: "gdp", label: "地区生产总值", n: 250, mean: 12.345, sd: 3.21, min: 5.1, p50: 12.0, max: 22.8 },
    ],
  },
}

const SAMPLE_SLOTS: ManuscriptSlotItem[] = [
  {
    key: "m1.treat.coef_stars",
    label: "主回归 (1) · treat (coef_stars)",
    value: "0.250***",
    group: "主回归 (1)",
    mustache: "{{ks:m1.treat.coef_stars}}",
    latex: "\\ksval{m1.treat.coef_stars}",
  },
  {
    key: "table1.income.diff_stars",
    label: "Table 1 · 家庭收入 (均值差(含星号))",
    value: "3.000**",
    group: "Table 1",
    mustache: "{{ks:table1.income.diff_stars}}",
    latex: "\\ksval{table1.income.diff_stars}",
  },
  {
    key: "table.table1",
    label: "Table 1 · 均衡性检验表",
    value: "| 变量 | ... |",
    group: "Table 1",
    mustache: "{{ks:table.table1}}",
    latex: "% KS_TABLE_BEGIN:table1\n% KS_TABLE_END:table1",
  },
  {
    key: "meta.delivery_id",
    label: "交付编号",
    value: "del-1",
    group: "元信息",
    mustache: "{{ks:meta.delivery_id}}",
    latex: "\\ksval{meta.delivery_id}",
  },
]

const EMPTY_AUDIT: ManuscriptRefreshAudit = {
  totalUpdated: 0,
  unchangedCount: 0,
  missingKeys: [],
  hasSignFlip: false,
  hasSignificanceFlip: false,
  changes: [],
}

describe("Table1Panel", () => {
  test("无 Table 1 时返回 null 不占版面", () => {
    const html = renderToStaticMarkup(<Table1Panel workspaceId="ws-1" initialItems={[]} />)
    expect(html).toBe("")
  })

  test("渲染均衡表三线表、多表切换并按当前期刊预设导出 4 种格式", async () => {
    const onExport = mock(async () => ({ filename: "table1.tex" }))
    const host = renderStateful(() =>
      Table1Panel({
        workspaceId: "ws-1",
        preset: "ej_zh",
        decimals: 3,
        initialItems: [BALANCE_ITEM, SUMMARY_ITEM],
        onExport,
      }),
    )

    let tree = host.render() as React.ReactElement
    const text = textContent(tree)
    expect(text).toContain("协变量均衡性检验")
    expect(text).toContain("试点组")
    expect(text).toContain("3.000**")
    expect(text).toContain("F = 1.850")
    expect(text).toContain("均衡检验附注")

    // 点击 LaTeX 按钮触发导出，携带 preset=ej_zh 与 decimals=3
    const latexBtn = findElements(tree, (el) => el.type === "button" && textContent(el).trim() === "LaTeX")[0]!
    await (latexBtn.props.onClick as () => Promise<void>)()
    expect(onExport).toHaveBeenCalledTimes(1)
    expect((onExport.mock.calls[0] as unknown as [string, Record<string, unknown>])[1]).toEqual({
      source: "delivery",
      deliveryId: "d1",
      path: "table1_bal.json",
      format: "tex",
      preset: "ej_zh",
      decimals: 3,
    })

    // 切换至第二张摘要表
    const select = findElements(tree, (el) => el.type === "select")[0]!
    ;(select.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: SUMMARY_ITEM.id } })
    tree = host.render() as React.ReactElement
    expect(textContent(tree)).toContain("核心变量描述统计")
    expect(textContent(tree)).toContain("地区生产总值")
    expect(textContent(tree)).toContain("12.345")
    host.unmount()
  })
})

describe("LiveManuscriptPanel 槽位速查胶囊", () => {
  test("未提供 slots 与 onLoadSlots 时隐藏槽位速查按钮保持向后兼容", () => {
    const html = renderToStaticMarkup(
      <LiveManuscriptPanel
        deliveryId="del-1"
        onExport={async () => {}}
        onRefresh={async () => EMPTY_AUDIT}
      />,
    )
    expect(html).not.toContain("槽位速查")
  })

  test("展开槽位速查支持按需加载、搜索过滤、切换 Markdown/LaTeX 并复制", async () => {
    const copied: string[] = []
    const prevNav = globalThis.navigator
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText: async (txt: string) => { copied.push(txt) } } },
      configurable: true,
    })

    try {
      const onLoadSlots = mock(async () => SAMPLE_SLOTS)
      const host = renderStateful(() =>
        LiveManuscriptPanel({
          deliveryId: "del-1",
          onLoadSlots,
          onExport: async () => {},
          onRefresh: async () => EMPTY_AUDIT,
        }),
      )

      let tree = host.render() as React.ReactElement
      const toggleBtn = findElements(tree, (el) => el.type === "button" && textContent(el).includes("槽位速查"))[0]!
      await (toggleBtn.props.onClick as () => Promise<void>)()
      expect(onLoadSlots).toHaveBeenCalledTimes(1)

      tree = host.render() as React.ReactElement
      expect(textContent(tree)).toContain("Table 1")
      expect(textContent(tree)).toContain("主回归 (1)")
      expect(textContent(tree)).toContain("元信息")

      // 点击 Table 1 胶囊复制 Markdown 语法并显示已复制反馈
      const t1Btn = findElements(tree, (el) => el.type === "button" && el.props["data-slot-key"] === "table1.income.diff_stars")[0]!
      await (t1Btn.props.onClick as () => Promise<void>)()
      tree = host.render() as React.ReactElement
      expect(copied[0]).toBe("{{ks:table1.income.diff_stars}}")
      expect(textContent(tree)).toContain("已复制")

      // 切换至 LaTeX 模式并点击复制
      const latexModeBtn = findElements(
        tree,
        (el) => el.type === "button" && el.props["aria-pressed"] !== undefined && textContent(el).trim() === "LaTeX",
      )[0]!
      ;(latexModeBtn.props.onClick as () => void)()
      tree = host.render() as React.ReactElement
      const t1BtnAfter = findElements(tree, (el) => el.type === "button" && el.props["data-slot-key"] === "table1.income.diff_stars")[0]!
      await (t1BtnAfter.props.onClick as () => Promise<void>)()
      expect(copied[1]).toBe("\\ksval{table1.income.diff_stars}")

      // 搜索过滤
      const searchInput = findElements(tree, (el) => el.type === "input" && el.props.type === "search")[0]!
      ;(searchInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "income" } })
      tree = host.render() as React.ReactElement
      const visibleCapsules = findElements(tree, (el) => el.type === "button" && typeof el.props["data-slot-key"] === "string")
      expect(visibleCapsules.map((b) => b.props["data-slot-key"])).toEqual(["table1.income.diff_stars"])

      host.unmount()
    } finally {
      Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true })
    }
  })

  test("剪贴板不可用或写入失败时显示复制失败而非误报已复制", async () => {
    const prevNav = globalThis.navigator
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText: async () => { throw new Error("denied") } } },
      configurable: true,
    })
    try {
      const host = renderStateful(() =>
        LiveManuscriptPanel({
          deliveryId: "del-1",
          slots: SAMPLE_SLOTS,
          onExport: async () => {},
          onRefresh: async () => EMPTY_AUDIT,
        }),
      )
      let tree = host.render() as React.ReactElement
      const toggleBtn = findElements(tree, (el) => el.type === "button" && textContent(el).includes("槽位速查"))[0]!
      await (toggleBtn.props.onClick as () => Promise<void>)()
      tree = host.render() as React.ReactElement
      const t1Btn = findElements(tree, (el) => el.type === "button" && el.props["data-slot-key"] === "table1.income.diff_stars")[0]!
      await (t1Btn.props.onClick as () => Promise<void>)()
      tree = host.render() as React.ReactElement
      expect(textContent(tree)).toContain("复制失败")
      expect(textContent(tree)).not.toContain("已复制")
      host.unmount()
    } finally {
      Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true })
    }
  })

  test("P1-5: 切换 deliveryId 自动收起槽位速查并允许为新交付重新拉取；切换 workspaceId 清空旧表", async () => {
    let activeDelivery = "del-A"
    let loads = 0
    const onLoadSlots = async () => {
      loads += 1
      return loads === 1 ? SAMPLE_SLOTS : [{ ...SAMPLE_SLOTS[0]!, key: "m2.x.coef", label: "新交付 · x", value: "0.999" }]
    }
    const msHost = renderStateful(() =>
      LiveManuscriptPanel({
        deliveryId: activeDelivery,
        onLoadSlots,
        onExport: async () => {},
        onRefresh: async () => EMPTY_AUDIT,
      }),
    )
    let tree = msHost.render() as React.ReactElement
    const toggleBtn = findElements(tree, (el) => el.type === "button" && textContent(el).includes("槽位速查"))[0]!
    await (toggleBtn.props.onClick as () => Promise<void>)()
    tree = msHost.render() as React.ReactElement
    expect(loads).toBe(1)
    expect(textContent(tree)).toContain("Table 1")

    // 切换 deliveryId 后抽屉应自动收起，再次点开会为新交付重拉
    activeDelivery = "del-B"
    msHost.render()
    tree = msHost.render() as React.ReactElement
    expect(textContent(tree)).not.toContain("table1.income.diff_stars")
    const toggleBtn2 = findElements(tree, (el) => el.type === "button" && textContent(el).includes("槽位速查"))[0]!
    await (toggleBtn2.props.onClick as () => Promise<void>)()
    tree = msHost.render() as React.ReactElement
    expect(loads).toBe(2)
    expect(textContent(tree)).toContain("新交付 · x")
    expect(textContent(tree)).toContain("0.999")
    msHost.unmount()

    // Table1Panel 切换 workspaceId 若新工作区拉取失败则不残留旧工作区 Table 1
    let activeWs = "ws-A"
    const t1Host = renderStateful(() =>
      Table1Panel({
        workspaceId: activeWs,
        onList: async (ws) => {
          if (ws === "ws-A") return [BALANCE_ITEM]
          throw new Error("network error")
        },
      }),
    )
    t1Host.render()
    await Promise.resolve()
    await Promise.resolve()
    expect(t1Host.render()).not.toBeNull()
    activeWs = "ws-B"
    t1Host.render()
    await Promise.resolve()
    await Promise.resolve()
    expect(t1Host.render()).toBeNull()
    t1Host.unmount()
  })
})

describe("table1-api 请求路径与参数封装", () => {
  test("listTable1 与 listManuscriptSlots 调用正确的工作区路由", async () => {
    const seenUrls: string[] = []
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      seenUrls.push(url)
      if (url.includes("/manuscript/slots")) {
        return new Response(JSON.stringify({ ok: true, slots: SAMPLE_SLOTS }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, items: [BALANCE_ITEM] }), { status: 200 })
    }) as typeof fetch

    try {
      const items = await listTable1("ws 1")
      expect(items.length).toBe(1)
      const slots = await listManuscriptSlots("ws 1", "del-uuid", { language: "zh", decimals: 2 })
      expect(slots.length).toBe(SAMPLE_SLOTS.length)
      expect(seenUrls[0]).toBe("/api/workspaces/ws%201/table1")
      expect(seenUrls[1]).toBe("/api/workspaces/ws%201/manuscript/slots?deliveryId=del-uuid&language=zh&decimals=2")
    } finally {
      globalThis.fetch = prevFetch
    }
  })
})
