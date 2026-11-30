import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Delivery, ReportRecord, ResultSummary, SavedResult } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"
import { DeliveryPanelCard } from "../src/components/Canvas"
import { CrossCheckBadge, DeliveryProvenanceBadge, DeliverySummaryCard, deliveryReproBadge } from "../src/components/Items"
import { ReportExport, ReportLinks } from "../src/components/ReportExport"
import { canDownloadReproductionBundle, ReproductionDownload } from "../src/components/ReproductionDownload"
import { ResultCard, ResultsCompare } from "../src/components/Results"
import * as prefsMod from "../src/prefs"
import * as storeMod from "../src/store"

const restores: (() => void)[] = []
const originalFetch = globalThis.fetch

afterEach(() => {
  for (const r of restores.splice(0)) r()
  globalThis.fetch = originalFetch
  setDemoReadOnly(false)
})

function mockLang(language: prefsMod.Language) {
  const spy = spyOn(prefsMod, "usePrefs").mockImplementation((pick: any) =>
    pick({ ...prefsMod.DEFAULTS, language }),
  )
  restores.push(() => spy.mockRestore())
}

function mockStore(patch: Record<string, unknown>) {
  const state = {
    workspaceId: "ws-1",
    threadId: "thread-1",
    deliveries: [] as Delivery[],
    results: [] as SavedResult[],
    compare: [] as string[],
    items: [] as any[],
    readOnlyDemo: false,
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
    title: "基准回归交付",
    summary: "双向固定效应估计",
    createdAt: 1700000000000,
    files: [
      { path: "model.json", size: 512, sha256: "a".repeat(64), role: "result" },
      { path: "run.py", size: 256, sha256: "b".repeat(64), role: "code" },
    ],
    verification: "unverified",
    entrypoint: "run.py",
    reproduction: {
      status: "reproduced",
      reason: "干净目录重跑所有文件字节一致。",
      entrypoint: "run.py",
      exitCode: 0,
      durationMs: 320,
      files: [{ path: "model.json", result: "match" }],
      note: "仅说明程序可重跑一致，不说明研究结论成立。",
    },
    inputs: [{ path: "panel.xlsx", size: 1024, sha256: "c".repeat(64) }],
    environment: {},
    ...overrides,
  }
}

function makeReport(deliveryId = "del-1"): ReportRecord {
  return {
    schema: "killstata_report",
    version: 1,
    id: "rep-1",
    workspaceId: "ws-1",
    deliveryId,
    threadId: "thread-1",
    createdAt: 1700000001000,
    rendererFingerprint: "d".repeat(64),
    options: {
      title: "表 1 基准回归",
      interpretation: "",
      limitations: "",
      precision: 3,
      uncertainty: "se",
      stars: true,
    },
    models: [{ id: "m1", path: "model.json", label: "(1)", role: "main", sha256: "a".repeat(64), bytes: 512 }],
    files: [
      { path: "table.docx", sha256: "e".repeat(64), bytes: 100 },
      { path: "report.md", sha256: "f".repeat(64), bytes: 80 },
    ],
    notice: "来源记录不代表结论已获独立核验。",
  }
}

const sampleSummary: ResultSummary = {
  label: "基准模型",
  dependent: "y",
  library: "pyfixest",
  modelClass: "Feols",
  spec: "y ~ treat | firm + year",
  vcovType: "CRV1",
  nobs: 480,
  clusters: { variables: ["firm"], counts: { firm: 40 } },
  fixedEffects: ["firm", "year"],
  terms: [{ name: "treat", estimate: 0.42, stdError: 0.08, p: 0.0001 }],
  termCount: 1,
}

const sampleResult: SavedResult = {
  id: "res-1",
  threadId: "thread-1",
  turnId: "turn-1",
  path: "model.json",
  modifiedAt: 1700000000000,
  summary: sampleSummary,
}

describe("极简来源凭证标签（managed / script_reproduced / 旧交付）", () => {
  test("deliveryReproBadge 精确映射中英文凭证标签与负态复现状态", () => {
    const managed = makeDelivery({ provenance: "managed" })
    const script = makeDelivery({ provenance: "script_reproduced" })
    const legacy = makeDelivery({ provenance: undefined })

    expect(deliveryReproBadge(managed, "zh").label).toBe("受管零 Shell 已复现")
    expect(deliveryReproBadge(managed, "en").label).toBe("Managed · Reproduced")
    expect(deliveryReproBadge(script, "zh").label).toBe("脚本重放已复现")
    expect(deliveryReproBadge(script, "en").label).toBe("Script · Reproduced")
    expect(deliveryReproBadge(legacy, "zh").label).toBe("已复现")
    expect(deliveryReproBadge(legacy, "en").label).toBe("Reproduced")

    // 非 reproduced 状态不得误标为已复现来源凭证
    for (const status of ["mismatch", "failed", "not_comparable", "not_requested"] as const) {
      for (const provenance of ["managed", "script_reproduced", undefined] as const) {
        const d = makeDelivery({ provenance, reproduction: { ...makeDelivery().reproduction, status } })
        const zh = deliveryReproBadge(d, "zh").label
        expect(zh).not.toContain("受管零 Shell")
        expect(zh).not.toContain("脚本重放")
        expect(zh).not.toBe("已复现")
      }
    }
  })

  test("DeliverySummaryCard 与 DeliveryPanelCard 正确展示受管、脚本重放与旧交付标签（中/英）", () => {
    mockLang("zh")
    const managedHtml = renderToStaticMarkup(createElement(DeliverySummaryCard, { delivery: makeDelivery({ provenance: "managed" }) }))
    expect(managedHtml).toContain("受管零 Shell 已复现")

    const scriptHtml = renderToStaticMarkup(createElement(DeliverySummaryCard, { delivery: makeDelivery({ provenance: "script_reproduced" }) }))
    expect(scriptHtml).toContain("脚本重放已复现")

    const legacyHtml = renderToStaticMarkup(createElement(DeliverySummaryCard, { delivery: makeDelivery() }))
    expect(legacyHtml).toContain(">已复现<")
    expect(legacyHtml).not.toContain("受管零 Shell")
    expect(legacyHtml).not.toContain("脚本重放")

    const panelScriptHtml = renderToStaticMarkup(createElement(DeliveryPanelCard, { ws: "ws-1", d: makeDelivery({ provenance: "script_reproduced" }), staticView: true }))
    expect(panelScriptHtml).toContain("脚本重放已复现")

    // 英文模式
    restores.pop()?.()
    mockLang("en")
    const enManaged = renderToStaticMarkup(createElement(DeliverySummaryCard, { delivery: makeDelivery({ provenance: "managed" }) }))
    const enScript = renderToStaticMarkup(createElement(DeliveryPanelCard, { ws: "ws-1", d: makeDelivery({ provenance: "script_reproduced" }), staticView: true }))
    expect(enManaged).toContain("Managed · Reproduced")
    expect(enScript).toContain("Script · Reproduced")
  })

  test("ResultCard 与 ResultsCompare 按当前研究归属交付展示凭证与跨库复算徽标，且严格隔离其他研究", () => {
    mockLang("zh")
    const verifiedManaged = makeDelivery({
      provenance: "managed",
      verification: "verified",
      ledger: { estimation: true, mainResult: sampleResult.path, decisions: [], checks: [] },
      verificationSummary: {
        oracleId: "did_static",
        status: "matched",
        checkedAt: 1700000000500,
        note: "纯 NumPy/SciPy 独立复算一致（max abs diff < 1e-10）",
      },
    })
    mockStore({ deliveries: [verifiedManaged], results: [sampleResult] })

    const cardHtml = renderToStaticMarkup(createElement(ResultCard, { r: sampleResult }))
    expect(cardHtml).toContain("受管零 Shell 已复现")
    expect(cardHtml).toContain("跨库独立复算一致")
    expect(cardHtml).toContain("max abs diff &lt; 1e-10")

    const compareHtml = renderToStaticMarkup(createElement(ResultsCompare))
    expect(compareHtml).toContain("受管零 Shell 已复现")
    expect(compareHtml).toContain("跨库独立复算一致")

    // 其他研究的已核验交付绝不能泄露到当前研究结果卡
    restores.pop()?.()
    mockStore({
      deliveries: [{ ...verifiedManaged, threadId: "other-thread" }],
      results: [sampleResult],
    })
    const isolatedCard = renderToStaticMarkup(createElement(ResultCard, { r: sampleResult }))
    const isolatedCompare = renderToStaticMarkup(createElement(ResultsCompare))
    expect(isolatedCard).toContain("过程结果")
    expect(isolatedCard).not.toContain("受管零 Shell 已复现")
    expect(isolatedCard).not.toContain("跨库独立复算一致")
    expect(isolatedCompare).not.toContain("受管零 Shell 已复现")
    expect(isolatedCompare).not.toContain("跨库独立复算一致")
  })
})

describe("极简独立复算徽标（零噪音原则）", () => {
  test("verified 时渲染绿/青色胶囊徽标与 title（支持自定义 note、默认回退、路径脱敏与 HTML 转义）", () => {
    mockLang("zh")
    const withDefaultNote = makeDelivery({ verification: "verified" })
    const defaultHtml = renderToStaticMarkup(createElement(CrossCheckBadge, { delivery: withDefaultNote }))
    expect(defaultHtml).toContain("跨库独立复算一致")
    expect(defaultHtml).toContain('title="纯 NumPy/SciPy 独立复算一致"')

    const withMaliciousNote = makeDelivery({
      verification: "verified",
      verificationSummary: {
        oracleId: "free_ols",
        status: "matched",
        checkedAt: 1700000001000,
        note: '<img src=x onerror="1"> 路径 /Users/alice/.killstata-harness/workspaces/9fc2443f-cbd8-4411-b4ae-1cc41b7c882e/outputs/a.json 核对一致',
      },
    })
    const customHtml = renderToStaticMarkup(createElement(CrossCheckBadge, { delivery: withMaliciousNote }))
    expect(customHtml).toContain("跨库独立复算一致")
    expect(customHtml).toContain('data-oracle-id="free_ols"')
    expect(customHtml).toContain('data-checked-at="1700000001000"')
    expect(customHtml).toContain('aria-expanded="false"')
    expect(customHtml).toContain("&lt;img")
    expect(customHtml).not.toContain('onerror="1"')
    expect(customHtml).not.toContain("/Users/alice/.killstata-harness")
    expect(customHtml).toContain("输出目录/a.json")

    // 英文模式
    restores.pop()?.()
    mockLang("en")
    const enHtml = renderToStaticMarkup(createElement(CrossCheckBadge, { delivery: withDefaultNote }))
    expect(enHtml).toContain("Cross-checked")
  })

  test("unverified 时严格零渲染：不出现任何「未核验」「待核验」文字或手动按钮", () => {
    mockLang("zh")
    const unverified = makeDelivery({
      provenance: "script_reproduced",
      verification: "unverified",
      verificationSummary: {
        oracleId: "did_static",
        status: "inconclusive",
        checkedAt: 1700000000000,
        note: "不应展示",
      },
    })

    expect(renderToStaticMarkup(createElement(CrossCheckBadge, { delivery: unverified }))).toBe("")
    expect(renderToStaticMarkup(createElement(CrossCheckBadge, { delivery: undefined }))).toBe("")

    const summaryHtml = renderToStaticMarkup(createElement(DeliverySummaryCard, { delivery: unverified }))
    expect(summaryHtml).toContain("脚本重放已复现")
    for (const noise of ["跨库独立复算一致", "Cross-checked", "未核验", "待核验", "独立复算", "手动核验", "不应展示"]) {
      expect(summaryHtml).not.toContain(noise)
    }

    mockStore({ deliveries: [unverified], results: [sampleResult] })
    const resultHtml = renderToStaticMarkup(createElement(ResultCard, { r: sampleResult }))
    const compareHtml = renderToStaticMarkup(createElement(ResultsCompare))
    for (const html of [resultHtml, compareHtml]) {
      expect(html).toContain("脚本重放已复现")
      for (const noise of ["跨库独立复算一致", "Cross-checked", "未核验", "待核验", "独立复算"]) {
        expect(html).not.toContain(noise)
      }
    }

    // DeliveryPanelCard 头部徽标区亦不得渲染未核验/待核验噪音
    const panelHtml = renderToStaticMarkup(createElement(DeliveryPanelCard, { ws: "ws-1", d: unverified, staticView: true }))
    const headerHtml = panelHtml.slice(0, panelHtml.indexOf("<details"))
    expect(headerHtml).toContain("脚本重放已复现")
    for (const noise of ["跨库独立复算一致", "Cross-checked", "未核验", "待核验", "独立复算"]) {
      expect(headerHtml).not.toContain(noise)
    }
  })
})

describe("双轨复现包下载入口统一（不重复按钮 + 正确路由）", () => {
  test("canDownloadReproductionBundle 严格校验双轨条件与复现通过状态", () => {
    const managedRepro = makeDelivery({
      provenance: "managed",
      ledger: { estimation: true, decisions: [], checks: [], managed: { version: 1, runId: "run-1", mainResult: "model.json", checks: [] } },
    })
    const scriptRepro = makeDelivery({ provenance: "script_reproduced" })
    const legacyFree = makeDelivery({ provenance: undefined })
    const managedMismatch = makeDelivery({
      provenance: "managed",
      ledger: { estimation: true, decisions: [], checks: [], managed: { version: 1, runId: "run-1", mainResult: "model.json", checks: [] } },
      reproduction: { ...makeDelivery().reproduction, status: "mismatch" },
    })
    const scriptFailed = makeDelivery({
      provenance: "script_reproduced",
      reproduction: { ...makeDelivery().reproduction, status: "failed" },
    })
    const scriptNoRepro = { id: "d", provenance: "script_reproduced" } as Delivery

    expect(canDownloadReproductionBundle(managedRepro)).toBe(true)
    expect(canDownloadReproductionBundle(scriptRepro)).toBe(true)
    expect(canDownloadReproductionBundle(legacyFree)).toBe(false)
    expect(canDownloadReproductionBundle(managedMismatch)).toBe(false)
    expect(canDownloadReproductionBundle(scriptFailed)).toBe(false)
    expect(canDownloadReproductionBundle(scriptNoRepro)).toBe(false)
    expect(canDownloadReproductionBundle(undefined)).toBe(false)
  })

  test("ReportLinks 在受管与脚本重放双轨下均展示唯一「下载复现包」按钮；脚本轨走 GET /reproduction-bundle", async () => {
    const managed = makeDelivery({
      provenance: "managed",
      ledger: { estimation: true, decisions: [], checks: [], managed: { version: 1, runId: "run-1", mainResult: "model.json", checks: [] } },
    })
    const script = makeDelivery({ provenance: "script_reproduced" })
    const failedScript = makeDelivery({
      provenance: "script_reproduced",
      reproduction: { ...makeDelivery().reproduction, status: "failed" },
    })
    const report = makeReport("del-1")

    const managedHtml = renderToStaticMarkup(createElement(ReportLinks, { workspaceId: "ws-1", report, delivery: managed }))
    expect(managedHtml.match(/下载复现包/g)?.length).toBe(1)

    const scriptHtml = renderToStaticMarkup(createElement(ReportLinks, { workspaceId: "ws-1", report, delivery: script }))
    expect(scriptHtml.match(/下载复现包/g)?.length).toBe(1)
    expect(scriptHtml.match(/下载表图包/g)?.length).toBe(1)

    const failedHtml = renderToStaticMarkup(createElement(ReportLinks, { workspaceId: "ws-1", report, delivery: failedScript }))
    expect(failedHtml).not.toContain("下载复现包")
    expect(failedHtml.match(/下载表图包/g)?.length).toBe(1)

    // 验证脚本重放轨点击下载时调用 GET /api/workspaces/ws-1/deliveries/del-1/reproduction-bundle（而非 report-reproduction-bundle）
    const calls: { url: string; method?: string }[] = []
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method })
      return new Response(new Uint8Array([80, 75, 3, 4]), { headers: { "content-type": "application/zip" } })
    }) as unknown as typeof fetch

    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    const origDoc = (globalThis as any).document
    URL.createObjectURL = () => "blob:mock-repro"
    URL.revokeObjectURL = () => {}
    const clicked: { href: string; download: string }[] = []
    ;(globalThis as any).document = {
      createElement: () => ({
        href: "",
        download: "",
        hidden: false,
        click() { clicked.push({ href: this.href, download: this.download }) },
        remove() {},
      }),
      body: { appendChild() {} },
    }
    restores.push(() => {
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
      ;(globalThis as any).document = origDoc
    })

    const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const prevH = internal.H
    internal.H = {
      useState: (v: any) => [typeof v === "function" ? v() : v, () => {}],
      useRef: (v: any) => ({ current: v }),
      useEffect: () => {},
      useSyncExternalStore: (_sub: any, snap: any) => snap(),
    }
    const nodes = (node: any): any[] =>
      Array.isArray(node) ? node.flatMap(nodes) : node && typeof node === "object" && node.props ? [node, ...nodes(node.props.children)] : []
    try {
      const tree = ReproductionDownload({ workspaceId: "ws-1", delivery: script, reportId: "rep-1", compact: true })
      const btn = nodes(tree).find((n) => n.type === "button")
      expect(btn).toBeDefined()
      btn.props.onClick()
      await Bun.sleep(10)

      const managedTree = ReproductionDownload({ workspaceId: "ws-1", delivery: managed, reportId: "rep-1", compact: true })
      const managedBtn = nodes(managedTree).find((n) => n.type === "button")
      expect(managedBtn).toBeDefined()
      managedBtn.props.onClick()
      await Bun.sleep(10)
    } finally {
      internal.H = prevH
    }
    expect(calls).toEqual([
      { url: "/api/workspaces/ws-1/deliveries/del-1/reproduction-bundle", method: undefined },
      { url: "/api/workspaces/ws-1/deliveries/del-1/report-reproduction-bundle", method: "POST" },
    ])
    expect(clicked).toHaveLength(2)
    expect(clicked[0]?.download).toContain("研究复现包-del-1")
    expect(clicked[0]?.download).not.toContain("报告")
    expect(clicked[1]?.download).toContain("报告-rep-1")
  })

  test("ReportExport 与 DeliveryPanelCard 在无表图候选与读候选失败场景下，脚本轨均只展示 1 个下载复现包按钮", async () => {
    const script = makeDelivery({ provenance: "script_reproduced" })
    const origCandidates = api.reportModelCandidates
    const origReports = api.reports
    restores.push(() => {
      api.reportModelCandidates = origCandidates
      api.reports = origReports
    })

    const s1 = spyOn(storeMod, "isCurrentReportListScope").mockReturnValue(true)
    const s2 = spyOn(storeMod, "isCurrentReportListGeneration").mockReturnValue(true)
    const s3 = spyOn(storeMod, "useReportListGenerations").mockReturnValue({ epoch: 1, byThread: {} })
    restores.push(() => s1.mockRestore(), () => s2.mockRestore(), () => s3.mockRestore())

    // 1. ReportExport 初次读取候选失败：保留唯一「下载复现包」且不在 alert 内
    api.reportModelCandidates = () => Promise.reject(Error("模型候选暂时不可用"))
    api.reports = () => Promise.resolve([])
    const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const runReportExport = async () => {
      const cells: any[] = []
      const effects = new Map<number, any>()
      let cursor = 0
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
        const prevH = internal.H
        internal.H = dispatcher
        let tree: any
        try { tree = ReportExport({ workspaceId: "ws-1", delivery: script }) } finally { internal.H = prevH }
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
        return renderToStaticMarkup(draw())
      } finally {
        for (const cell of cells) cell?.cleanup?.()
      }
    }
    const prevWin = (globalThis as any).window
    ;(globalThis as any).window = { location: { search: "" } }
    restores.push(() => { (globalThis as any).window = prevWin })

    const errHtml = await runReportExport()
    expect(errHtml).toContain("模型候选暂时不可用")
    expect(errHtml.match(/下载复现包/g)?.length).toBe(1)
    expect(errHtml.match(/<div role="alert"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "").not.toContain("下载复现包")

    // 1b. ReportExport 无已有报告但有候选模型：脚本轨展示「生成论文表图」+ 唯一「下载复现包」
    api.reportModelCandidates = () => Promise.resolve([{ path: "model.json", label: "(1)", role: "main" }])
    const readyHtml = await runReportExport()
    expect(readyHtml).toContain("生成论文表图")
    expect(readyHtml.match(/下载复现包/g)?.length).toBe(1)

    // 2. DeliveryPanelCard 在 reportEmpty === true 时：正面展示「下载交付包」+「下载复现包」且抽屉内不重复渲染
    let panelTree: any
    let stateIdx = 0
    const prevH = internal.H
    internal.H = {
      useState: () => {
        const idx = stateIdx++
        return [idx === 0 ? true : undefined, () => {}]
      },
      useRef: (v: any) => ({ current: v }),
      useEffect: () => {},
      useSyncExternalStore: (_sub: any, snap: any) => snap(),
    }
    try {
      panelTree = DeliveryPanelCard({ ws: "ws-1", d: script })
    } finally {
      internal.H = prevH
    }
    // 剔除内部尚未 settle 的 ReportExport 子树，聚焦验证 DeliveryPanelCard 自身正面按钮与抽屉按钮不重复
    const stripReportExport = (node: any): any => {
      if (Array.isArray(node)) return node.map(stripReportExport)
      if (!node || typeof node !== "object") return node
      if (node.type === ReportExport) return null
      if (node.props && "children" in node.props) {
        return { ...node, props: { ...node.props, children: stripReportExport(node.props.children) } }
      }
      return node
    }
    const panelHtml = renderToStaticMarkup(stripReportExport(panelTree))
    expect(panelHtml).toContain("下载交付包")
    expect(panelHtml.match(/下载复现包/g)?.length).toBe(1)
    expect(panelHtml).not.toContain("完整研究复现包（含原始输入）")

    // 3. 录制演示模式下脚本重放交付不渲染复现包下载
    setDemoReadOnly(true)
    expect(renderToStaticMarkup(createElement(ReproductionDownload, { workspaceId: "ws-1", delivery: script, compact: true }))).toBe("")
  })

  test("DeliveryProvenanceBadge 独立渲染兜底安全", () => {
    mockLang("zh")
    const html = renderToStaticMarkup(createElement(DeliveryProvenanceBadge, { delivery: makeDelivery({ provenance: "managed" }) }))
    expect(html).toContain("受管零 Shell 已复现")
  })

  test("同交付内非主结果卡片不错误展示「跨库独立复算一致」徽标", () => {
    mockLang("zh")
    const mainRes = { ...sampleResult, id: "r-main", threadId: "t-aux", path: "main_result.json" }
    const auxRes = { ...sampleResult, id: "r-aux", threadId: "t-aux", path: "aux_result.json" }
    const del = makeDelivery({
      id: "d-aux",
      threadId: "t-aux",
      provenance: "script_reproduced",
      verification: "verified",
      verificationSummary: { oracleId: "free_ols", status: "matched", checkedAt: 1700000001000, note: "纯 NumPy/SciPy 独立复算一致" },
      files: [
        { path: "main_result.json", size: 100, sha256: "a".repeat(64), role: "result" },
        { path: "aux_result.json", size: 100, sha256: "b".repeat(64), role: "result" },
      ],
      ledger: { estimation: true, mainResult: "main_result.json", decisions: [], checks: [] },
    })
    mockStore({ deliveries: [del], results: [mainRes, auxRes] })
    const html = renderToStaticMarkup(createElement(ResultCard, { r: auxRes }))
    expect(html).toContain("脚本重放已复现")
    expect(html).not.toContain("跨库独立复算一致")
    const mainHtml = renderToStaticMarkup(createElement(ResultCard, { r: mainRes }))
    expect(mainHtml).toContain("跨库独立复算一致")
  })
})
