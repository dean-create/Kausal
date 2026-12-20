import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Delivery } from "../../../packages/contract/src"
import { DeliverySummaryCard } from "../src/components/Items"
import Demo from "../src/Demo"
import type { DemoManifest, DemoRecording } from "../src/demo-format"
import * as demoLoaderMod from "../src/demo-loader"
import { DEMO_COUNTEREXAMPLE } from "../src/demo-showcase-data"
import { DemoCaseToggle, DemoCounterexamplePanel, type DemoCaseMode } from "../src/DemoShowcaseSections"
import * as storeMod from "../src/store"

const restores: (() => void)[] = []

afterEach(() => {
  for (const r of restores.splice(0)) r()
  storeMod.resetDemo()
})

function mockStore(patch: Record<string, unknown> = {}) {
  const state = {
    workspaceId: "ws-demo",
    threadId: "t-demo",
    turnId: undefined as string | undefined,
    deliveries: [] as Delivery[],
    results: [],
    items: [],
    panelOpen: false,
    drawerOpen: false,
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
      if (!cells[i] || depsChanged(cells[i].deps, deps)) cells[i] = { value: fn(), deps }
      return cells[i].value
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++
      if (!cells[i] || depsChanged(cells[i].deps, deps)) pendingEffects.push({ idx: i, fn, deps })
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
    useSyncExternalStore(_sub: any, snap: any) {
      cursor++
      return snap()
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
    if (el.props?.children !== undefined) findElements(el.props.children, predicate, out)
  }
  return out
}

function makeDelivery(overrides: Partial<Delivery> = {}): Delivery {
  return {
    id: "del-1",
    threadId: "t-demo",
    title: "事件研究回归交付",
    summary: "双向固定效应事件研究",
    createdAt: 1700000000000,
    files: [
      { path: "main.json", size: 512, sha256: "a".repeat(64), role: "result" },
      { path: "run.py", size: 256, sha256: "b".repeat(64), role: "code" },
    ],
    verification: "unverified",
    provenance: "script_reproduced",
    entrypoint: "run.py",
    reproduction: {
      status: "reproduced",
      reason: "干净目录逐字节一致",
      entrypoint: "run.py",
      exitCode: 0,
      files: [{ path: "main.json", result: "match" }],
      note: "复现不代表结论成立",
    },
    inputs: [{ path: "did.xlsx", size: 1024, sha256: "c".repeat(64) }],
    environment: {},
    ...overrides,
  }
}

describe("?demo=1 警报反例切换与展示", () => {
  test("DemoCounterexamplePanel 渲染平行趋势反例（p = 0.004、F = 5.84、可复现 ≠ 因果成立与事前偏离图）", () => {
    expect(DEMO_COUNTEREXAMPLE.pretrendWaldF).toBe(5.84)
    expect(DEMO_COUNTEREXAMPLE.pretrendWaldP).toBe(0.004)
    expect(DEMO_COUNTEREXAMPLE.points.map((p) => p.label)).toEqual([
      "t-4", "t-3", "t-2", "t-1", "t+0", "t+1", "t+2", "t+3", "t+4",
    ])

    const html = renderToStaticMarkup(createElement(DemoCounterexamplePanel))
    expect(html).toContain("可复现 ≠ 因果成立")
    expect(html).toContain("p = 0.004")
    expect(html).toContain("F = 5.84")
    expect(html).toContain("无网干净目录 100% 逐字节重放通过")
    expect(html).toContain("识别警报：平行趋势联合检验")
    expect(html).toContain("正文对账拦截")
    expect(html).toContain("<svg")
    expect(html).toContain("t-4")
    expect(html).toContain("t+2")
  })

  test("Demo 支持在「通过案例：双向固定效应」与「警报反例：平行趋势未通过」之间切换", async () => {
    const prevWin = (globalThis as any).window
    ;(globalThis as any).window = {
      location: { hostname: "dean-create.github.io" },
      matchMedia: () => ({ matches: false }),
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
    }
    restores.push(() => {
      ;(globalThis as any).window = prevWin
    })
    mockStore({ readOnlyDemo: true })
    const manifest: DemoManifest = {
      schema: "killstata_demo_manifest",
      version: 1,
      id: "synthetic-panel-v1",
      basePath: "demo/synthetic-panel-v1",
      recording: { path: "recording.json", bytes: 100, sha256: "a".repeat(64) },
      files: [],
    }
    const recording: DemoRecording = {
      schema: "killstata_demo_recording",
      version: 1,
      id: "synthetic-panel-v1",
      meta: {
        title: "合成面板固定效应录制演示",
        note: "合成面板测试说明",
        facts: { leftRows: 100, rightRows: 100, matchedRows: 96, entityCount: 8, years: [2018, 2022] },
        toolchain: { pythonVersion: "3.12.4" },
      },
      events: [],
    }
    const spy = spyOn(demoLoaderMod, "loadDemo").mockResolvedValue({ manifest, recording })
    restores.push(() => spy.mockRestore())

    const host = renderStateful(() => Demo())
    host.render()
    await Promise.resolve()
    await Promise.resolve()

    const initialTree = host.render()
    const toggleNode = findElements(initialTree, (el) => el.type === DemoCaseToggle)
    expect(toggleNode).toHaveLength(1)
    expect(toggleNode[0]!.props.value).toBe("pass")

    // 渲染初始状态：默认展示通过案例，不展示反例警报
    const initialToggleHtml = renderToStaticMarkup(toggleNode[0]!)
    expect(initialToggleHtml).toContain("通过案例：双向固定效应")
    expect(initialToggleHtml).toContain("警报反例：平行趋势未通过")
    expect(findElements(initialTree, (el) => el.type === DemoCounterexamplePanel)).toHaveLength(0)

    // 切换至「警报反例：平行趋势未通过」
    toggleNode[0]!.props.onChange("counterexample" satisfies DemoCaseMode)
    const counterTree = host.render()
    const counterPanel = findElements(counterTree, (el) => el.type === DemoCounterexamplePanel)
    expect(counterPanel).toHaveLength(1)
    const counterHtml = renderToStaticMarkup(counterPanel[0]!)
    expect(counterHtml).toContain("可复现 ≠ 因果成立")
    expect(counterHtml).toContain("p = 0.004")

    // 切回通过案例
    const updatedToggle = findElements(counterTree, (el) => el.type === DemoCaseToggle)
    expect(updatedToggle[0]!.props.value).toBe("counterexample")
    updatedToggle[0]!.props.onChange("pass" satisfies DemoCaseMode)
    const restoredTree = host.render()
    expect(findElements(restoredTree, (el) => el.type === DemoCounterexamplePanel)).toHaveLength(0)
    host.unmount()
  })
})

describe("DeliverySummaryCard 识别警报渲染与零噪音边界", () => {
  test("存在 identificationCaveats 时展示琥珀色警报块，缺失或空数组时零渲染", () => {
    mockStore()
    const cleanHtml = renderToStaticMarkup(createElement(DeliverySummaryCard, { delivery: makeDelivery() }))
    expect(cleanHtml).not.toContain("可复现 ≠ 因果成立")
    expect(cleanHtml).not.toContain("识别警报")

    const emptyCaveatsHtml = renderToStaticMarkup(
      createElement(DeliverySummaryCard, {
        delivery: makeDelivery({ ledger: { estimation: true, decisions: [], checks: [], identificationCaveats: [] } }),
      }),
    )
    expect(emptyCaveatsHtml).not.toContain("可复现 ≠ 因果成立")

    const withCaveatsHtml = renderToStaticMarkup(
      createElement(DeliverySummaryCard, {
        delivery: makeDelivery({
          ledger: {
            estimation: true,
            decisions: [],
            checks: [],
            identificationCaveats: [
              {
                code: "pretrend_rejected",
                severity: "high",
                diagnostic: "pretrend",
                file: "pretrend.json",
                metric: "pretrend_wald.p_value",
                value: 0.004,
                threshold: "p < 0.05",
                message: "平行趋势联合检验未通过（pretrend_wald.p_value = 0.004 < 0.05）",
              },
            ],
          },
        }),
      }),
    )
    expect(withCaveatsHtml).toContain('role="alert"')
    expect(withCaveatsHtml).toContain("可复现 ≠ 因果成立：检测到 1 项识别警报")
    expect(withCaveatsHtml).toContain("pretrend_wald.p_value = 0.004")
  })
})
