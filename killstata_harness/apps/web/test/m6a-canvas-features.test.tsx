import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Delivery, DynamicHarnessSnapshot, ReportRecord } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"
import { Canvas } from "../src/components/Canvas"
import { DynamicHarnessCard } from "../src/components/DynamicHarnessCard"
import { CredibilityBadge, L3MonteCarloControl } from "../src/components/Items"
import { isSafePdfInlineUrl, previewKind } from "../src/components/Preview"
import { ReportExport, reportDraft } from "../src/components/ReportExport"
import * as storeMod from "../src/store"

const restores: (() => void)[] = []

afterEach(() => {
  for (const r of restores.splice(0)) r()
  setDemoReadOnly(false)
})

function mockStore(patch: Record<string, unknown> = {}) {
  const state = {
    readOnlyDemo: false,
    workspaceId: "ws-1",
    threadId: "thread-1",
    threads: [{ id: "thread-1", title: "研究 A", updatedAt: 1 }],
    deliveries: [] as Delivery[],
    results: [],
    compare: [],
    files: { inputs: [], outputs: [] },
    filesGeneration: 1,
    dictionaryResources: {},
    dictionaryProposalGenerations: {},
    pending: [],
    decisions: {},
    ledger: {},
    canvasTab: "delivery" as storeMod.CanvasTab,
    dataQualityGate: null,
    pendingValidators: [],
    dynamicHarness: null,
    runningMonteCarloIds: [],
    ...patch,
  }
  const spy = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(state))
  restores.push(() => spy.mockRestore())
  return state
}

function makeDelivery(overrides: Partial<Delivery> = {}): Delivery {
  return {
    id: "del-1",
    threadId: "thread-1",
    title: "稳健性估计",
    summary: "测试交付",
    createdAt: 1700000000000,
    files: [{ path: "model.json", size: 200, sha256: "a".repeat(64), role: "result" }],
    verification: "unverified",
    provenance: "script_reproduced",
    entrypoint: "run.py",
    reproduction: {
      status: "reproduced",
      reason: "一致",
      files: [{ path: "model.json", result: "match" }],
      note: "note",
    },
    inputs: [],
    environment: {},
    ...overrides,
  }
}

describe("M6a R3 CredibilityBadge 与 L3 蒙特卡洛", () => {
  test("L1 / L2 / L3 徽标与无级时零噪音", () => {
    mockStore()
    expect(renderToStaticMarkup(createElement(CredibilityBadge, { delivery: makeDelivery() }))).toBe("")

    const l1 = renderToStaticMarkup(
      createElement(CredibilityBadge, {
        delivery: makeDelivery({
          credibilityTier: "L1",
          credibilityLabel: "跨实现核验级 · 独立 Oracle 复算一致",
          credibilityDetails: { oracleId: "did_static" },
        }),
      }),
    )
    expect(l1).toContain('role="status"')
    expect(l1).toContain("另一套独立程序在你的数据上重算，结果一致")
    expect(l1).toContain("跨库复算一致")
    expect(l1).not.toContain(">L1<")

    const l2 = renderToStaticMarkup(
      createElement(CredibilityBadge, {
        delivery: makeDelivery({
          credibilityTier: "L2",
          credibilityLabel: "已重放一致 · 基于 doubleml@0.9.3 计算",
          credibilityDetails: { library: "doubleml", libraryVersion: "0.9.3", rowPermutationPassed: true },
        }),
      }),
    )
    expect(l2).toContain('role="status"')
    expect(l2).toContain("重放与乱序核验通过")
    expect(l2).not.toContain(">L2<")

    const l3Delivery = makeDelivery({
      credibilityTier: "L3",
      credibilityLabel: "前沿手写代码 · 已通过重放与数值健全性自检 · 建议人工复核算法实现",
      credibilityDetails: { smokeCheckPassed: true, mcStatus: "not_run" },
      ledger: {
        estimation: true,
        decisions: [],
        checks: [],
        method: { kind: "custom", label: "自定义", implementation: "handwritten", diagnostics: [], strictness: "flag" },
      },
    })
    const l3Badge = renderToStaticMarkup(createElement(CredibilityBadge, { delivery: l3Delivery }))
    expect(l3Badge).toContain('role="status"')
    expect(l3Badge).toContain("建议核对算法")
    expect(l3Badge).toContain("前沿手写代码 · 已通过重放与数值健全性自检 · 建议人工复核算法实现")
    expect(l3Badge).not.toContain(">L3<")

    const failOnly = renderToStaticMarkup(
      createElement(CredibilityBadge, {
        delivery: makeDelivery({ credibilityLabel: "行顺序敏感检查未通过 · 未授予 L2 可信度" }),
      }),
    )
    expect(failOnly).toContain("行顺序敏感检查未通过")

    const mcHtml = renderToStaticMarkup(createElement(L3MonteCarloControl, { delivery: l3Delivery }))
    expect(mcHtml).toContain("运行完整蒙特卡洛检验")

    mockStore({ runningMonteCarloIds: ["del-1"] })
    const runningHtml = renderToStaticMarkup(createElement(L3MonteCarloControl, { delivery: l3Delivery }))
    expect(runningHtml).toContain("正在运行蒙特卡洛检验")
    expect(runningHtml).toContain("disabled")
  })
})

describe("M6a R4/R5/R6/R7 前端规则与契约对齐", () => {
  test("previewKind 支持 xlsx/xlsm/xls/docx/pdf 且对 pptx/ppt/tiff/psd/heic/drawio 严格返回 null", () => {
    expect(previewKind("multi_merged.xlsx")).toBe("structured-excel")
    expect(previewKind("report.xlsm")).toBe("structured-excel")
    expect(previewKind("legacy.xls")).toBe("structured-excel")
    expect(previewKind("three_line_report.docx")).toBe("structured-docx")
    expect(previewKind("vector_event_study.pdf")).toBe("structured-pdf")

    for (const forbidden of ["slides.pptx", "old.ppt", "scan.tiff", "design.psd", "photo.heic", "flow.drawio"]) {
      expect(previewKind(forbidden)).toBeNull()
    }

    expect(isSafePdfInlineUrl("/api/workspaces/ws-1/files/inputs/ref.pdf?inline=1")).toBe(true)
    expect(isSafePdfInlineUrl("https://example.com/ref.pdf")).toBe(true)
    expect(isSafePdfInlineUrl("http://127.0.0.1:3090/ref.pdf")).toBe(true)
    expect(isSafePdfInlineUrl("//evil.com/ref.pdf")).toBe(false)
    expect(isSafePdfInlineUrl("/\\evil.com/a.pdf")).toBe(false)
    expect(isSafePdfInlineUrl("/\t/evil.com/a.pdf")).toBe(false)
    expect(isSafePdfInlineUrl("/\n/evil.com/a.pdf")).toBe(false)
    expect(isSafePdfInlineUrl("/\u0085/evil.com")).toBe(false)
    expect(isSafePdfInlineUrl("/\u009f/evil.com")).toBe(false)
    expect(isSafePdfInlineUrl("https://")).toBe(false)
    expect(isSafePdfInlineUrl("http://")).toBe(false)
    expect(isSafePdfInlineUrl("javascript:alert(1)")).toBe(false)
    expect(isSafePdfInlineUrl("data:text/html,<script>alert(1)</script>")).toBe(false)
  })

  test("ReportExport 保留期刊预设选项与 reportDraft 兼容", async () => {
    const d = makeDelivery()
    const draft = reportDraft("ws-1", d, [{ path: "model.json", label: "(1)", role: "main" }])
    expect(draft.options.preset).toBe("default")

    const savedReport: ReportRecord = {
      schema: "killstata_report",
      version: 1,
      id: "rep-1",
      workspaceId: "ws-1",
      deliveryId: "del-1",
      threadId: "thread-1",
      createdAt: 1,
      rendererFingerprint: "a".repeat(64),
      options: {
        title: "经济研究表",
        interpretation: "",
        limitations: "",
        precision: 3,
        uncertainty: "t",
        stars: true,
        preset: "ej_zh",
      },
      models: [{ id: "m1", path: "model.json", label: "(1)", role: "main", sha256: "a".repeat(64), bytes: 100 }],
      files: [{ path: "table.docx", sha256: "b".repeat(64), bytes: 100 }],
      notice: "notice",
    }
    const restored = reportDraft("ws-1", d, [{ path: "model.json", label: "(1)", role: "main" }], savedReport)
    expect(restored.options.preset).toBe("ej_zh")
    expect(restored.options.uncertainty).toBe("t")

    // 渲染 ReportExport 包含 6 大期刊预设与 t 值选项
    const origCandidates = api.reportModelCandidates
    const origReports = api.reports
    const prevWin = (globalThis as any).window
    ;(globalThis as any).window = { location: { search: "" } }
    restores.push(() => {
      api.reportModelCandidates = origCandidates
      api.reports = origReports
      ;(globalThis as any).window = prevWin
    })
    const s1 = spyOn(storeMod, "isCurrentReportListScope").mockReturnValue(true)
    const s2 = spyOn(storeMod, "isCurrentReportListGeneration").mockReturnValue(true)
    const s3 = spyOn(storeMod, "useReportListGenerations").mockReturnValue({ epoch: 1, byThread: {} })
    restores.push(() => s1.mockRestore(), () => s2.mockRestore(), () => s3.mockRestore())

    api.reportModelCandidates = () => Promise.resolve([{ path: "model.json", label: "(1)", role: "main" }])
    api.reports = () => Promise.resolve([])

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
    const draw = () => {
      cursor = 0
      internal.H = dispatcher
      let tree: any
      try { tree = ReportExport({ workspaceId: "ws-1", delivery: d }) } finally { internal.H = prevH }
      for (const next of effects.values()) {
        cells[next.i]?.cleanup?.()
        cells[next.i] = { deps: next.deps, cleanup: next.effect() }
      }
      effects.clear()
      return tree
    }
    try {
      draw()
      await Bun.sleep(10)
      const html = renderToStaticMarkup(draw())
      expect(html).toContain("《经济研究》")
      expect(html).toContain("《管理世界》")
      expect(html).toContain(">AER<")
      expect(html).toContain(">QJE<")
      expect(html).toContain(">JPE<")
      expect(html).toContain(">t 值<")
    } finally {
      for (const c of cells) c?.cleanup?.()
    }
  })

  test("Canvas 严格保持 4 个 [role=tab]，论文三线表按钮位于 tablist 之外", () => {
    mockStore({ canvasTab: "delivery" })
    const html = renderToStaticMarkup(createElement(Canvas, { onClose: () => {} }))
    const tablistMatch = /role="tablist"[^>]*>([\s\S]*?)<\/div>/.exec(html)
    expect(tablistMatch).not.toBeNull()
    const tabCount = (tablistMatch![1]!.match(/role="tab"/g) ?? []).length
    expect(tabCount).toBe(4)
    expect(tablistMatch![1]!).not.toContain("论文三线表")
    expect(html).toContain("论文三线表")
  })

  test("DynamicHarnessCard 渲染技能路由、阶段裁剪、数据特征信号与配方只读边界", () => {
    mockStore()
    expect(renderToStaticMarkup(createElement(DynamicHarnessCard, { workspaceId: "ws-1", deliveries: [], snapshot: null }))).toBe("")

    const snap: DynamicHarnessSnapshot = {
      schema: "killstata_dynamic_harness",
      version: 1,
      workspaceId: "ws-1",
      threadId: "thread-1",
      workflowStage: "estimation",
      contextStage: "modeling_diagnostics",
      profile: "free",
      shellAllowed: true,
      grantsExecution: false,
      skills: ["did", "panel-fe"],
      basis: ["workflowStage:estimation"],
      rationale: "检测到多期交错处理与少聚类簇特征",
      prunedSections: ["killstata_data_profile", "raw_data_rows"],
      injectedSections: ["MainSpec", "ResultSummary"],
      tokenBudget: {
        targetMinTokens: 512,
        targetMaxTokens: 28000,
        estimatedContextTokens: 1200,
        prunedBytes: 4096,
        totalPromptChars: 4200,
        withinHealthyWindow: true,
        cumulativeTokens: 12000,
      },
      pendingValidators: [],
      activeRecipes: [
        {
          packageId: "pkg-1",
          contentHash: "a".repeat(64),
          name: "CSMAR 清洗与多列回归模板",
          tags: ["did"],
          parameterOverrides: { cluster_var: "firm_id" },
          grantsExecution: false,
        },
      ],
      triggeredSignals: ["trait:staggered_treatment", "trait:few_clusters"],
    }

    const html = renderToStaticMarkup(
      createElement(DynamicHarnessCard, { workspaceId: "ws-1", deliveries: [], snapshot: snap }),
    )
    expect(html).toContain('data-testid="dynamic-harness-card"')
    expect(html).toContain("自动方法校验")
    expect(html).toContain("双重差分（DID）")
    expect(html).toContain("面板固定效应")
    expect(html).toContain("计量建模与诊断")
    expect(html).toContain("多期交错处理")
    expect(html).toContain("少聚类簇数")
    expect(html).toContain("CSMAR 清洗与多列回归模板")
    expect(html).not.toContain("上下文约")
    expect(html).not.toContain("已裁剪")
    expect(html).not.toContain("research-workflow")

    // store.threadId === undefined 时，thread-1 快照绝不能泄漏到 threadId="thread-2" 或 threadId=undefined
    mockStore({
      workspaceId: "ws-1",
      threadId: undefined,
      dynamicHarness: { ...snap, threadId: "thread-1" },
    })
    const leakedToT2 = renderToStaticMarkup(
      createElement(DynamicHarnessCard, { workspaceId: "ws-1", threadId: "thread-2", deliveries: [] }),
    )
    expect(leakedToT2).toBe("")
    const leakedToNew = renderToStaticMarkup(
      createElement(DynamicHarnessCard, { workspaceId: "ws-1", deliveries: [] }),
    )
    expect(leakedToNew).toBe("")

    // 工作区级快照（storeSnapshot.threadId === null）应正常匹配 threadId="thread-2"
    mockStore({
      workspaceId: "ws-1",
      threadId: "thread-2",
      dynamicHarness: { ...snap, threadId: null },
    })
    const wsScoped = renderToStaticMarkup(
      createElement(DynamicHarnessCard, { workspaceId: "ws-1", threadId: "thread-2", deliveries: [] }),
    )
    expect(wsScoped).toContain("CSMAR 清洗与多列回归模板")
  })

  test("DynamicHarnessCard 在 store 已存旧快照时保存配方立即更新 activeRecipes 且同步响应后续 SSE 更新，切换线程重置 selectedDeliveryId", async () => {
    const oldSnap: DynamicHarnessSnapshot = {
      schema: "killstata_dynamic_harness",
      version: 1,
      workspaceId: "ws-1",
      threadId: "thread-1",
      workflowStage: "estimation",
      contextStage: "modeling_diagnostics",
      profile: "free",
      shellAllowed: true,
      grantsExecution: false,
      skills: ["did"],
      basis: ["workflowStage:estimation"],
      rationale: "初始快照",
      prunedSections: [],
      injectedSections: ["MainSpec"],
      tokenBudget: {
        targetMinTokens: 512,
        targetMaxTokens: 28000,
        estimatedContextTokens: 800,
        prunedBytes: 0,
        totalPromptChars: 2000,
        withinHealthyWindow: true,
        cumulativeTokens: 1000,
      },
      pendingValidators: [],
      activeRecipes: [],
      triggeredSignals: [],
    }
    const newSnap: DynamicHarnessSnapshot = {
      ...oldSnap,
      contextStage: "writing_tabulation",
      activeRecipes: [
        {
          packageId: "pkg-new",
          contentHash: "b".repeat(64),
          name: "新固化清洗配方",
          tags: ["did"],
          parameterOverrides: { year_col: "year" },
          grantsExecution: false,
        },
      ],
    }
    const sseSnap: DynamicHarnessSnapshot = {
      ...newSnap,
      activeRecipes: [
        ...newSnap.activeRecipes,
        {
          packageId: "pkg-sse",
          contentHash: "c".repeat(64),
          name: "SSE 后续同步配方",
          tags: ["panel-fe"],
          grantsExecution: false,
        },
      ],
    }

    const origRaf = globalThis.requestAnimationFrame
    const origCancel = globalThis.cancelAnimationFrame
    const origWin = (globalThis as any).window
    ;(globalThis as any).window = { innerWidth: 1360, location: { search: "" } }
    globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0) as unknown as number
    globalThis.cancelAnimationFrame = (id) => clearTimeout(id)

    const origFiles = api.files
    const origThreads = api.threads
    const origArchived = api.archivedThreads
    const origState = api.state
    const origReadThread = api.readThread
    const origEvents = api.events
    const origScaffold = api.scaffoldMethodDraft
    const origSave = api.saveMethodVersion
    const origSel = api.methodSelection
    const origApply = api.selectMethodVersions
    const origDh = api.dynamicHarness
    restores.push(() => {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancel
      if (origWin === undefined) delete (globalThis as any).window
      else (globalThis as any).window = origWin
      api.files = origFiles
      api.threads = origThreads
      api.archivedThreads = origArchived
      api.state = origState
      api.readThread = origReadThread
      api.events = origEvents
      api.scaffoldMethodDraft = origScaffold
      api.saveMethodVersion = origSave
      api.methodSelection = origSel
      api.selectMethodVersions = origApply
      api.dynamicHarness = origDh
    })

    const del1 = makeDelivery({
      id: "del-1",
      threadId: "thread-1",
      title: "线程一估计",
      ledger: {
        estimation: true,
        decisions: [],
        checks: [],
        method: { kind: "ols", label: "OLS", implementation: "pyfixest", diagnostics: [], strictness: "flag" },
      },
    })
    const del2 = makeDelivery({
      id: "del-2",
      threadId: "thread-2",
      title: "线程二估计",
      ledger: {
        estimation: true,
        decisions: [],
        checks: [],
        method: { kind: "did", label: "DID", implementation: "pyfixest", diagnostics: [], strictness: "flag" },
      },
    })

    api.files = () => Promise.resolve({ inputs: [], outputs: [] })
    api.threads = () => Promise.resolve([
      { id: "thread-1", title: "研究 1", updatedAt: 1 },
      { id: "thread-2", title: "研究 2", updatedAt: 2 },
    ])
    api.archivedThreads = () => Promise.resolve([])
    api.events = () => () => {}
    api.readThread = () => Promise.resolve({ thread: { id: "thread-1", title: "研究 1", updatedAt: 1 }, turns: [] } as any)
    api.state = () => Promise.resolve({
      pending: [],
      deliveries: [del1, del2],
      active: [],
      undelivered: [],
      plans: [],
      results: [],
      ledger: {},
      usage: [],
      dynamicHarness: oldSnap,
    } as any)
    api.scaffoldMethodDraft = () => Promise.resolve({
      draftPath: "drafts/recipe.json",
      sha256: "d".repeat(64),
      draft: {
        name: "新固化清洗配方",
        parameters: { year_col: { type: "string", default: "year" } },
      },
      cleaningWorkflow: { steps: [{ op: "dropna" }], merges: [] },
      multiColumnSpecs: { columns: [{ label: "(1)" }] },
    } as any)
    api.saveMethodVersion = () => Promise.resolve({ packageId: "pkg-new", contentHash: "b".repeat(64), revision: 1 } as any)
    api.methodSelection = () => Promise.resolve({ revision: 1, packages: [] } as any)
    api.selectMethodVersions = () => Promise.resolve({ revision: 2, packages: [{ packageId: "pkg-new", contentHash: "b".repeat(64) }] } as any)
    api.dynamicHarness = (_ws, tid) => Promise.resolve({ ...newSnap, threadId: tid ?? "thread-1" })

    await storeMod.openWorkspace("ws-1", { threadId: "thread-1" })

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
    const draw = (threadId: string, deliveries: Delivery[]) => {
      cursor = 0
      internal.H = dispatcher
      let tree: any
      try {
        tree = DynamicHarnessCard({ workspaceId: "ws-1", threadId, deliveries })
      } finally {
        internal.H = prevH
      }
      for (const next of effects.values()) {
        cells[next.i]?.cleanup?.()
        cells[next.i] = { deps: next.deps, cleanup: next.effect() }
      }
      effects.clear()
      return tree
    }
    const findButtons = (node: any, out: any[] = []): any[] => {
      if (!node || typeof node !== "object") return out
      if (Array.isArray(node)) {
        for (const n of node) findButtons(n, out)
        return out
      }
      if (node.type === "button" || node.type === "select") out.push(node)
      if (node.props?.children) findButtons(node.props.children, out)
      return out
    }

    try {
      // 1. 初始渲染：storeSnapshot 为 oldSnap（无 activeRecipes），selectedDeliveryId 初始化为 del-1
      let tree = draw("thread-1", [del1, del2])
      let html = renderToStaticMarkup(tree)
      expect(html).not.toContain("新固化清洗配方")

      // 展开模板面板 -> 点击生成模板草稿 -> 点击保存并启用模板
      const toggleBtn = findButtons(tree).find((b) => renderToStaticMarkup(b).includes("保存为分析模板"))
      toggleBtn.props.onClick()
      tree = draw("thread-1", [del1, del2])
      const selectEl = findButtons(tree).find((b) => b.type === "select")
      expect(selectEl.props.value).toBe("del-1")

      const scaffoldBtn = findButtons(tree).find((b) => renderToStaticMarkup(b).includes("生成模板草稿"))
      scaffoldBtn.props.onClick()
      await Bun.sleep(10)
      tree = draw("thread-1", [del1, del2])

      const saveBtn = findButtons(tree).find((b) => renderToStaticMarkup(b).includes("保存并启用模板"))
      saveBtn.props.onClick()
      await Bun.sleep(10)

      // 2. 保存后 store.dynamicHarness 与界面立即更新为 newSnap（不被旧 storeSnapshot 遮蔽）
      tree = draw("thread-1", [del1, del2])
      html = renderToStaticMarkup(tree)
      expect(html).toContain("已启用分析模板（1）")
      expect(html).toContain("新固化清洗配方")
      expect(html).toContain("制表与报告撰写")

      // 3. 后续 SSE/store 更新仍能正常覆盖显示最新 snapshot
      storeMod.setDynamicHarness(sseSnap, "ws-1")
      tree = draw("thread-1", [del1, del2])
      html = renderToStaticMarkup(tree)
      expect(html).toContain("已启用分析模板（2）")
      expect(html).toContain("SSE 后续同步配方")

      // 4. 切换线程到 thread-2：selectedDeliveryId 不再停留在失效的 del-1，而是重置为 del-2
      draw("thread-2", [del1, del2])
      await Bun.sleep(10)
      draw("thread-2", [del1, del2])
      tree = draw("thread-2", [del1, del2])
      const selectEl2 = findButtons(tree).find((b) => b.type === "select")
      expect(selectEl2.props.value).toBe("del-2")

      // 5. 切到无估计交付的线程：selectedDeliveryId 重置为空，重新切回有交付线程时正常选首项
      draw("thread-3", [del1, del2])
      await Bun.sleep(10)
      draw("thread-3", [del1, del2])
      draw("thread-1", [del1, del2])
      await Bun.sleep(10)
      tree = draw("thread-1", [del1, del2])
      const selectEl3 = findButtons(tree).find((b) => b.type === "select")
      expect(selectEl3.props.value).toBe("del-1")
    } finally {
      for (const c of cells) c?.cleanup?.()
      storeMod.beginDemo({ meta: { thread: "cleanup" } } as any)
      storeMod.resetDemo()
    }
  })

  test("Canvas 审计页 statspai.notes 仅展示当前线程交付，不跨线程泄漏", () => {
    const del1 = makeDelivery({
      id: "del-t1",
      threadId: "thread-1",
      statspai: {
        calls: ["statspai.did.cs"],
        maxTier: 2,
        notes: ["线程一专属诊断提示"],
      },
    })
    const del2 = makeDelivery({
      id: "del-t2",
      threadId: "thread-2",
      statspai: {
        calls: ["statspai.rd.rdrobust"],
        maxTier: 3,
        notes: ["线程二机密提示不应泄漏"],
      },
    })
    mockStore({
      threadId: "thread-1",
      canvasTab: "decisions",
      deliveries: [del1, del2],
    })
    const html = renderToStaticMarkup(createElement(Canvas, { expanded: false, onToggleExpand: () => {}, onClose: () => {} }))
    expect(html).toContain("线程一专属诊断提示")
    expect(html).not.toContain("线程二机密提示不应泄漏")
  })

  test("CredibilityBadge 与 L3MonteCarloControl 区分 StatsPAI 第 3 档与手写 L3 交付", () => {
    mockStore({ runningMonteCarloIds: [] })
    const statspaiL3 = makeDelivery({
      id: "del-sp-l3",
      provenance: "script_reproduced",
      entrypoint: "run.py",
      credibilityTier: "L3",
      statspai: { calls: ["statspai.experimental.foo"], maxTier: 3, notes: [] },
      ledger: {
        estimation: true,
        decisions: [],
        checks: [],
        method: { kind: "ols", label: "StatsPAI", implementation: "statspai", diagnostics: [], strictness: "flag" },
      },
    })
    const badgeSp = renderToStaticMarkup(createElement(CredibilityBadge, { delivery: statspaiL3 }))
    expect(badgeSp).toContain("该方法暂无与 Stata/R 的对数记录，建议核对后再写进论文")
    const mcSp = renderToStaticMarkup(createElement(L3MonteCarloControl, { delivery: statspaiL3 }))
    expect(mcSp).toBe("")

    const handwrittenL3 = makeDelivery({
      id: "del-hw-l3",
      provenance: "script_reproduced",
      entrypoint: "run.py",
      credibilityTier: "L3",
      credibilityLabel: "",
      ledger: {
        estimation: true,
        decisions: [],
        checks: [],
        method: { kind: "custom", label: "手写算法", implementation: "handwritten", diagnostics: [], strictness: "flag" },
      },
    })
    const badgeHw = renderToStaticMarkup(createElement(CredibilityBadge, { delivery: handwrittenL3 }))
    expect(badgeHw).toContain("自定义估计代码已通过冒烟检验，建议运行蒙特卡洛核验")
    const mcHw = renderToStaticMarkup(createElement(L3MonteCarloControl, { delivery: handwrittenL3 }))
    expect(mcHw).toContain("运行完整蒙特卡洛检验")
  })
})
