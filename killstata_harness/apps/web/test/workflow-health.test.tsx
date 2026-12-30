import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { DataQualityGateSummary, PendingValidator } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"
import * as storeMod from "../src/store"
import { App } from "../src/App"
import { Canvas, isInternalProtocolFile } from "../src/components/Canvas"
import { ReportLinks } from "../src/components/ReportExport"
import { DataQualityGateAlert, visiblePendingValidators, WorkflowAuditCard, WorkflowStageBadge } from "../src/components/WorkflowHealth"

const WS_ID = "11111111-1111-4111-8111-111111111111"
const THREAD_A = "22222222-2222-4222-8222-222222222222"
const THREAD_B = "33333333-3333-4333-8333-333333333333"
const RAW_INPUT_PATH = `/Users/alice/.killstata-harness/workspaces/${WS_ID}/inputs/panel.csv`
const RAW_OUTPUT_PATH = `/Users/alice/.killstata-harness/workspaces/${WS_ID}/outputs/clean.csv`

const makeGate = (status: DataQualityGateSummary["status"], overrides: Partial<DataQualityGateSummary> = {}): DataQualityGateSummary => ({
  schema: "killstata_data_quality_gate",
  version: 1,
  status,
  blocked: status === "blocked",
  acknowledged: status === "warning",
  sourceRows: 1000,
  finalRows: 600,
  effectiveRows: status === "blocked" ? 0 : 420,
  lossFraction: status === "blocked" ? 1 : 0.58,
  threshold: 0.5,
  declaredKeys: ["id", "year"],
  checks: [
    {
      code: "non_zero_sample",
      status: status === "blocked" ? "blocked" : "passed",
      message: status === "blocked" ? `清洗 ${RAW_INPUT_PATH} 后剩余样本为 0` : "有效样本量 420 行。",
      details: {},
    },
    {
      code: "excessive_sample_loss",
      status: status === "warning" ? "warning" : "passed",
      message: status === "warning" ? `样本流失超过阈值，请核对 ${RAW_OUTPUT_PATH}` : "样本流失在阈值内。",
      details: {},
    },
  ],
  warnings: status === "warning" ? [`样本流失 58%（来源 ${RAW_INPUT_PATH}）`] : [],
  blockers: status === "blocked" ? [`有效样本为 0（来自 ${RAW_INPUT_PATH}）`] : [],
  ...overrides,
})

function collectElements(node: unknown, out: React.ReactElement[] = []): React.ReactElement[] {
  if (!node || typeof node !== "object") return out
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out)
    return out
  }
  const el = node as React.ReactElement<any>
  if ("type" in el && "props" in el) {
    out.push(el)
    if (el.props?.children !== undefined) collectElements(el.props.children, out)
  }
  return out
}

function renderWithMockState(elementFn: () => React.ReactNode, mockState: Partial<storeMod.State>) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const prevH = internal.H
  const fullState = {
    readOnlyDemo: false,
    threadId: THREAD_A,
    workspaceId: WS_ID,
    threads: [{ id: THREAD_A, title: "示例研究", updatedAt: 1 }],
    deliveries: [],
    results: [],
    compare: [],
    files: { inputs: [], outputs: [] },
    filesGeneration: 1,
    dictionaryResources: {},
    dictionaryProposalGenerations: {},
    pending: [],
    decisions: {},
    ledger: {},
    dataQualityGate: null,
    pendingValidators: [],
    workflowStage: undefined,
    ...mockState,
  }
  const useStoreSpy = spyOn(storeMod, "useStore").mockImplementation((sel: (s: storeMod.State) => any) => sel(fullState as storeMod.State))
  internal.H = {
    useState: <T,>(init: T | (() => T)) => [typeof init === "function" ? (init as () => T)() : init, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: <T,>(fn: () => T) => fn(),
    useRef: <T,>(val: T) => ({ current: val }),
    useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
  }
  try {
    return elementFn()
  } finally {
    internal.H = prevH
    useStoreSpy.mockRestore()
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

const savedAPI = { ...api }
const savedWindow = (globalThis as any).window
const savedRAF = globalThis.requestAnimationFrame
const savedCancel = globalThis.cancelAnimationFrame
const restores: (() => void)[] = []

function mockStoreSelector(partial: Partial<storeMod.State>) {
  const fullState = {
    readOnlyDemo: false,
    workspaceId: WS_ID,
    threadId: THREAD_A,
    dataQualityGate: null,
    pendingValidators: [],
    workflowStage: undefined,
    booted: true,
    threads: [{ id: THREAD_A, title: "示例研究", updatedAt: 1 }],
    deliveries: [],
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
    panelOpen: false,
    drawerOpen: false,
    ...partial,
  }
  const h = spyOn(storeMod, "useStore").mockImplementation((sel: (s: storeMod.State) => any) => sel(fullState as storeMod.State))
  restores.push(() => h.mockRestore())
}

beforeEach(() => {
  ;(globalThis as any).window = {
    innerWidth: 1360,
    location: { search: "" },
    matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0) as unknown as number
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
  setDemoReadOnly(false)
})

afterEach(async () => {
  for (const r of restores.splice(0)) r()
  storeMod.resetDemo()
  setDemoReadOnly(false)
  await new Promise((r) => setTimeout(r, 0))
  Object.assign(api, savedAPI)
  if (savedWindow === undefined) delete (globalThis as any).window
  else (globalThis as any).window = savedWindow
  globalThis.requestAnimationFrame = savedRAF
  globalThis.cancelAnimationFrame = savedCancel
})

describe("WorkflowStageBadge 异常驱动顶栏胶囊", () => {
  test("无 threadId、只读演示或无异常时返回 null（零噪音）", () => {
    mockStoreSelector({ threadId: undefined, dataQualityGate: makeGate("blocked"), pendingValidators: [{ id: "1", kind: "main_spec", label: "x", status: "failed", detail: "d" }] })
    expect(renderToStaticMarkup(createElement(WorkflowStageBadge))).toBe("")

    mockStoreSelector({ threadId: THREAD_A, readOnlyDemo: true, dataQualityGate: makeGate("blocked") })
    expect(renderToStaticMarkup(createElement(WorkflowStageBadge))).toBe("")

    mockStoreSelector({ threadId: THREAD_A, dataQualityGate: makeGate("passed"), pendingValidators: [] })
    expect(renderToStaticMarkup(createElement(WorkflowStageBadge))).toBe("")

    mockStoreSelector({ threadId: THREAD_A, dataQualityGate: null, pendingValidators: [] })
    expect(renderToStaticMarkup(createElement(WorkflowStageBadge))).toBe("")

    // 仅存在无前端入口的死胡同 oracle_verification（无论 pending 或 failed）时不渲染顶栏胶囊
    mockStoreSelector({
      threadId: THREAD_A,
      dataQualityGate: makeGate("passed"),
      pendingValidators: [
        { id: "o1", kind: "oracle_verification", label: "独立统计复算", status: "pending", detail: "尚未执行独立统计验证" },
        { id: "o2", kind: "oracle_verification", label: "独立统计复算", status: "failed", detail: "差异" },
      ],
    })
    expect(renderToStaticMarkup(createElement(WorkflowStageBadge))).toBe("")
    expect(visiblePendingValidators([
      { id: "o1", kind: "oracle_verification", label: "独立统计复算", status: "pending", detail: "" },
      { id: "m1", kind: "method_diagnostic", label: "平行趋势", status: "pending", detail: "" },
    ]).map((v) => v.id)).toEqual(["m1"])
  })

  test("按优先级渲染阻断 / 未通过 / 告警 / 待核验胶囊，过滤 oracle_verification 并点击跳转到对应画布页签", () => {
    const openSpy = spyOn(storeMod, "openCanvas").mockImplementation(() => {})
    restores.push(() => openSpy.mockRestore())

    // 1. blocked 优先级最高
    const blockedTree = renderWithMockState(() => WorkflowStageBadge(), {
      dataQualityGate: makeGate("blocked"),
      pendingValidators: [{ id: "v1", kind: "method_diagnostic", label: "平行趋势", status: "failed", detail: "d" }],
    })
    const blockedBtn = collectElements(blockedTree).find((e) => e.type === "button")!
    expect(blockedBtn.props["data-testid"]).toBe("workflow-stage-badge")
    expect(blockedBtn.props.className).toContain("bg-danger-soft")
    expect(blockedBtn.props.className).toContain("text-danger")
    blockedBtn.props.onClick()
    expect(openSpy).toHaveBeenLastCalledWith("decisions")

    mockStoreSelector({ dataQualityGate: makeGate("blocked") })
    expect(renderToStaticMarkup(createElement(WorkflowStageBadge))).toContain("质量门禁已阻断")

    // 2. 非 blocked 时，failed validators 次之（且不计入被隐藏的 oracle_verification）
    const failedValidators: PendingValidator[] = [
      { id: "v1", kind: "method_diagnostic", label: "平行趋势", status: "failed", detail: "缺失" },
      { id: "v2", kind: "reproduction", label: "复现", status: "failed", detail: "不一致" },
      { id: "v3", kind: "oracle_verification", label: "复算", status: "failed", detail: "不应计入" },
    ]
    const failedTree = renderWithMockState(() => WorkflowStageBadge(), {
      dataQualityGate: makeGate("warning"),
      pendingValidators: failedValidators,
    })
    const failedBtn = collectElements(failedTree).find((e) => e.type === "button")!
    expect(failedBtn.props.className).toContain("bg-danger-soft")
    failedBtn.props.onClick()
    expect(openSpy).toHaveBeenLastCalledWith("decisions")

    mockStoreSelector({ dataQualityGate: makeGate("warning"), pendingValidators: failedValidators })
    expect(renderToStaticMarkup(createElement(WorkflowStageBadge))).toContain("2 项核验未通过")

    // 3. warning 门禁
    const warnTree = renderWithMockState(() => WorkflowStageBadge(), {
      dataQualityGate: makeGate("warning"),
      pendingValidators: [{ id: "v1", kind: "read_confirmation", label: "读取", status: "pending", detail: "d" }],
    })
    const warnBtn = collectElements(warnTree).find((e) => e.type === "button")!
    expect(warnBtn.props.className).toContain("bg-warn-soft")
    expect(warnBtn.props.className).toContain("text-warn")
    warnBtn.props.onClick()
    expect(openSpy).toHaveBeenLastCalledWith("decisions")

    mockStoreSelector({ dataQualityGate: makeGate("warning"), pendingValidators: [] })
    expect(renderToStaticMarkup(createElement(WorkflowStageBadge))).toContain("质量待关注")

    // 4. 仅 read_confirmation（混入已过滤的 oracle_verification）待核验 -> 仍只算 1 项并打开 data 页签
    const readOnlyValidators: PendingValidator[] = [
      { id: "r1", kind: "read_confirmation", label: "确认读取", status: "pending", detail: "未确认" },
      { id: "o1", kind: "oracle_verification", label: "独立复算", status: "pending", detail: "未运行" },
    ]
    const readOnlyTree = renderWithMockState(() => WorkflowStageBadge(), {
      dataQualityGate: makeGate("passed"),
      pendingValidators: readOnlyValidators,
    })
    const readBtn = collectElements(readOnlyTree).find((e) => e.type === "button")!
    expect(readBtn.props.className).toContain("bg-warn-soft")
    readBtn.props.onClick()
    expect(openSpy).toHaveBeenLastCalledWith("data")

    mockStoreSelector({
      dataQualityGate: makeGate("passed"),
      pendingValidators: readOnlyValidators,
    })
    expect(renderToStaticMarkup(createElement(WorkflowStageBadge))).toContain("1 项待核验")

    // 5. 其他可操作待核验 -> 打开 decisions 页签
    const otherTree = renderWithMockState(() => WorkflowStageBadge(), {
      dataQualityGate: null,
      pendingValidators: [
        { id: "r1", kind: "read_confirmation", label: "确认读取", status: "pending", detail: "未确认" },
        { id: "m1", kind: "method_diagnostic", label: "平行趋势检验", status: "pending", detail: "尚未完成" },
      ],
    })
    const otherBtn = collectElements(otherTree).find((e) => e.type === "button")!
    otherBtn.props.onClick()
    expect(openSpy).toHaveBeenLastCalledWith("decisions")
  })
})

describe("DataQualityGateAlert 数据页签质量警示", () => {
  test("null 或 passed 时返回 null；blocked / warning 展示样本变化与脱敏路径，不含跨页签跳转按钮", () => {
    mockStoreSelector({ dataQualityGate: null })
    expect(renderToStaticMarkup(createElement(DataQualityGateAlert))).toBe("")

    mockStoreSelector({ dataQualityGate: makeGate("passed") })
    expect(renderToStaticMarkup(createElement(DataQualityGateAlert))).toBe("")

    mockStoreSelector({ dataQualityGate: makeGate("blocked") })
    const blockedHtml = renderToStaticMarkup(createElement(DataQualityGateAlert))
    expect(blockedHtml).toContain('aria-label="数据质量门禁警示"')
    expect(blockedHtml).toContain("质量门禁已阻断")
    expect(blockedHtml).toContain("1000")
    expect(blockedHtml).toContain("600")
    expect(blockedHtml).toContain("0")
    expect(blockedHtml).toContain("输入目录/panel.csv")
    expect(blockedHtml).not.toContain("/Users/alice/")
    expect(blockedHtml).not.toContain("查看审计详情")
    expect(blockedHtml).not.toContain("<button")

    mockStoreSelector({ dataQualityGate: makeGate("warning") })
    const warnHtml = renderToStaticMarkup(createElement(DataQualityGateAlert))
    expect(warnHtml).toContain("质量门禁待关注")
    expect(warnHtml).toContain("420")
    expect(warnHtml).toContain("58%")
    expect(warnHtml).toContain("50%")
    expect(warnHtml).toContain("输入目录/panel.csv")
    expect(warnHtml).not.toContain("/Users/alice/")
    expect(warnHtml).not.toContain("查看审计详情")
    expect(warnHtml).not.toContain("<button")
  })
})

describe("WorkflowAuditCard 研究体检卡", () => {
  test("无门禁记录且无待核验项时返回 null；有记录时精简展示门禁与纯状态列表，无 5 阶段向导与跨页签按钮", () => {
    mockStoreSelector({
      workflowStage: "estimation",
      dataQualityGate: null,
      pendingValidators: [],
    })
    expect(renderToStaticMarkup(createElement(WorkflowAuditCard))).toBe("")

    mockStoreSelector({
      workflowStage: "estimation",
      dataQualityGate: makeGate("passed"),
      pendingValidators: [],
    })
    const passedHtml = renderToStaticMarkup(createElement(WorkflowAuditCard))
    expect(passedHtml).toContain('aria-label="研究体检"')
    expect(passedHtml).toContain("研究体检")
    expect(passedHtml).toContain("质量门禁已通过")
    expect(passedHtml).not.toContain('aria-current="step"')
    for (const stageLabel of ["数据核对", "规格设计", "基准估计", "稳健复算", "正式交付"]) {
      expect(passedHtml).not.toContain(stageLabel)
    }
    expect(passedHtml).not.toContain("<button")
    // passed 状态默认折叠（details 无 open 属性）
    expect(passedHtml).toMatch(/<details\b(?![^>]*\bopen\b)/)

    // 仅有死胡同 oracle_verification 且无门禁记录时也返回 null
    mockStoreSelector({
      workflowStage: "estimation",
      dataQualityGate: null,
      pendingValidators: [{ id: "o1", kind: "oracle_verification", label: "独立统计复算", status: "pending", detail: "尚未执行独立统计验证" }],
    })
    expect(renderToStaticMarkup(createElement(WorkflowAuditCard))).toBe("")

    // blocked / warning 默认展开 checks，路径脱敏，过滤 oracle_verification，待核验列表无跨页签按钮
    const validators: PendingValidator[] = [
      { id: "v1", kind: "read_confirmation", label: `核对 ${RAW_INPUT_PATH}`, status: "pending", detail: `来自 ${RAW_INPUT_PATH}` },
      { id: "v2", kind: "oracle_verification", label: "独立统计复算", status: "failed", detail: `输出 ${RAW_OUTPUT_PATH} 存在差异` },
      { id: "v3", kind: "method_diagnostic", label: "平行趋势检验", status: "warning", detail: `尚未重跑确认 ${RAW_OUTPUT_PATH}` },
      { id: "v4", kind: "reproduction", label: "交付复现检查", status: "failed", detail: "干净目录重跑不一致" },
    ]
    mockStoreSelector({
      workflowStage: "robustness",
      dataQualityGate: makeGate("blocked"),
      pendingValidators: validators,
    })
    const blockedHtml = renderToStaticMarkup(createElement(WorkflowAuditCard))
    expect(blockedHtml).toContain("质量门禁已阻断")
    expect(blockedHtml).toMatch(/<details\b[^>]*\bopen\b/)
    expect(blockedHtml).toContain("输入目录/panel.csv")
    expect(blockedHtml).toContain("输出目录/clean.csv")
    expect(blockedHtml).not.toContain("/Users/alice/")
    expect(blockedHtml).toContain("待核验清单")
    expect(blockedHtml).not.toContain("独立统计复算")
    expect(blockedHtml).toContain("平行趋势检验")
    expect(blockedHtml).toContain("交付复现检查")
    for (const jump of ["查看数据", "前往独立复算", "查看交付"]) {
      expect(blockedHtml).not.toContain(jump)
    }
    expect(blockedHtml).not.toContain("<button")

    // 仅存在可操作待核验项而无门禁记录时也正常渲染，无空门禁占位句
    mockStoreSelector({
      dataQualityGate: null,
      pendingValidators: [validators[1]!, validators[3]!],
    })
    const validatorsOnlyHtml = renderToStaticMarkup(createElement(WorkflowAuditCard))
    expect(validatorsOnlyHtml).toContain('aria-label="研究体检"')
    expect(validatorsOnlyHtml).toContain("交付复现检查")
    expect(validatorsOnlyHtml).not.toContain("独立统计复算")
    expect(validatorsOnlyHtml).not.toContain("暂无数据质量门禁记录")
    expect(validatorsOnlyHtml).not.toContain("<button")

    // 待核验清单仅在上方存在门禁卡时过滤 data_quality_gate（避免重复），无门禁卡时必须保留展示
    const withGateValidator: PendingValidator[] = [
      { id: "dq1", kind: "data_quality_gate", label: "数据质量门禁阻断重复项", status: "failed", detail: "与上方门禁卡重复" },
      { id: "m1", kind: "method_diagnostic", label: "平行趋势检验", status: "warning", detail: "待核对" },
    ]
    mockStoreSelector({
      dataQualityGate: makeGate("blocked"),
      pendingValidators: withGateValidator,
    })
    const dedupHtml = renderToStaticMarkup(createElement(WorkflowAuditCard))
    expect(dedupHtml).toContain("质量门禁已阻断")
    expect(dedupHtml).toContain("平行趋势检验")
    expect(dedupHtml).not.toContain("数据质量门禁阻断重复项")

    // 反例：dataQualityGate 为 null 且 pendingValidators 仅有 data_quality_gate 时，WorkflowAuditCard 必须展示，不得返回 null
    mockStoreSelector({
      dataQualityGate: null,
      pendingValidators: [{ id: "dq1", kind: "data_quality_gate", label: "数据质量门禁待复核", status: "failed", detail: `请检查 ${RAW_INPUT_PATH}` }],
    })
    const gateValidatorOnlyHtml = renderToStaticMarkup(createElement(WorkflowAuditCard))
    expect(gateValidatorOnlyHtml).toContain('aria-label="研究体检"')
    expect(gateValidatorOnlyHtml).toContain("数据质量门禁待复核")
    expect(gateValidatorOnlyHtml).toContain("输入目录/panel.csv")
    expect(gateValidatorOnlyHtml).not.toContain("/Users/alice/")
    expect(renderToStaticMarkup(createElement(WorkflowStageBadge))).toContain("1 项核验未通过")
  })
})

describe("isInternalProtocolFile 输出文件分层判定", () => {
  test("内部协议与机器记录文件返回 true，面向研究者的图表/脚本/报告/数据返回 false", () => {
    for (const internalPath of [
      "managed/run-1/spec.json",
      "managed\\run-1\\spec.json",
      "ledger/decisions.jsonl",
      "sample_flow.json",
      "nested/sample_flow.json",
      "data_checks.json",
      "validation_parallel_trends.json",
      "results/VALIDATION_did.JSON",
      "results/main_result.meta.json",
      ".ks-meta/read.json",
      "sub/.hidden.csv",
    ]) {
      expect(isInternalProtocolFile(internalPath), `应判为内部文件: ${internalPath}`).toBe(true)
    }

    for (const researcherPath of [
      "report.md",
      "analysis.py",
      "event_study.png",
      "results/main_result.json",
      "table1.xlsx",
      "table1.docx",
      "table1.tex",
      "clean_panel.csv",
      "managed_report.md",
      "ledger_summary.csv",
      "validation_plot.png",
      "",
    ]) {
      expect(isInternalProtocolFile(researcherPath), `应判为研究者产物: ${researcherPath}`).toBe(false)
    }
  })
})

describe("App 与 Canvas 挂载位置及极简化布局", () => {
  test("App 顶栏挂载 WorkflowStageBadge；Canvas 4 页签精简且移除冗余内部面板", () => {
    const appTree = renderWithMockState(() => App(), {
      booted: true,
      threadId: THREAD_A,
      threads: [{ id: THREAD_A, title: "研究 A", updatedAt: 1 }],
      dataQualityGate: makeGate("blocked"),
      pendingValidators: [],
      deliveries: [],
      results: [],
      files: { inputs: [], outputs: [] },
      pending: [],
      panelOpen: false,
      drawerOpen: false,
    })
    const header = collectElements(appTree).find((e) => e.type === "header")!
    const headerTypes = collectElements(header).map((e) => e.type)
    const badgeIdx = headerTypes.indexOf(WorkflowStageBadge)
    expect(badgeIdx).toBeGreaterThan(-1)
    expect(headerTypes[badgeIdx + 1]).not.toBe(WorkflowStageBadge)

    const dataCanvas = renderWithMockState(() => Canvas({ onClose: () => {} }), {
      canvasTab: "data",
      dataQualityGate: makeGate("warning"),
    })
    expect(collectElements(dataCanvas).some((e) => e.type === DataQualityGateAlert)).toBe(true)

    // 审计页签：核心渲染账本与回答，移除研究事实溯源/可复用决定/本研究诊断
    mockStoreSelector({
      canvasTab: "decisions",
      ledger: {
        [THREAD_A]: [{ id: "d1", threadId: THREAD_A, kind: "main_spec", content: "y ~ treat | id + year", basis: "用户确认", decidedBy: "user", at: 1 }],
      },
      decisions: {
        [THREAD_A]: [{ question: "聚类层级？", answer: "企业层聚类", at: 2 }],
      },
    })
    const auditHtml = renderToStaticMarkup(createElement(Canvas, { onClose: () => {} }))
    expect(auditHtml).toContain("数据")
    expect(auditHtml).toContain("结果")
    expect(auditHtml).toContain("产物")
    expect(auditHtml).toContain("审计")
    expect(auditHtml).toContain("研究决定账本")
    expect(auditHtml).toContain("y ~ treat | id + year")
    expect(auditHtml).toContain("你回答过的问题")
    expect(auditHtml).toContain("企业层聚类")
    for (const removed of ["研究事实溯源", "可复用决定", "本研究诊断", "运行排错日志"]) {
      expect(auditHtml).not.toContain(removed)
    }

    // 结果页签：无论普通还是受管、无论有无结果，均彻底隐藏本地方法、研究分支与独立复算验证
    mockStoreSelector({
      canvasTab: "results",
      threads: [{ id: THREAD_A, title: "自由研究", updatedAt: 1, profile: "free" }],
      results: [],
      deliveries: [],
    })
    const idleResultsHtml = renderToStaticMarkup(createElement(Canvas, { onClose: () => {} }))
    for (const removed of ["本地方法", "研究分支", "独立复算验证"]) {
      expect(idleResultsHtml).not.toContain(removed)
    }

    mockStoreSelector({
      canvasTab: "results",
      threads: [{ id: THREAD_A, title: "受管研究", updatedAt: 1, profile: "managed" }],
      results: [{ id: "r1", threadId: THREAD_A, turnId: "t1", path: "results/m1.json", modifiedAt: 1, summary: { label: "M1", terms: [], termCount: 0, fixedEffects: [], clusters: { variables: [], counts: {} } } } as any],
      deliveries: [{ id: "d1", threadId: THREAD_A, title: "交付", summary: "", createdAt: 1, files: [], verification: "unverified", reproduction: { status: "reproduced", reason: "", files: [], note: "" } }],
    })
    const managedResultsHtml = renderToStaticMarkup(createElement(Canvas, { onClose: () => {} }))
    for (const removed of ["独立复算验证", "本地方法", "研究分支"]) {
      expect(managedResultsHtml).not.toContain(removed)
    }

    // ReportLinks 去重验证：非受管不重复展示「下载表图包」，受管不重复展示「完整复现包（含此报告与原始输入）」
    const baseReport: any = {
      id: "rep-1",
      workspaceId: WS_ID,
      deliveryId: "del-1",
      threadId: THREAD_A,
      createdAt: 1,
      files: [{ path: "table.docx", size: 10 }, { path: "report.md", size: 10 }],
      models: [{ path: "m1.json", label: "M1", role: "main" }],
      options: { title: "表 1", interpretation: "", limitations: "", precision: 3, uncertainty: "se", stars: false },
      notice: "测试",
    }
    const freeReportHtml = renderToStaticMarkup(createElement(ReportLinks, { workspaceId: WS_ID, report: baseReport }))
    expect(freeReportHtml.match(/下载表图包/g)?.length).toBe(1)

    const managedDelivery: any = { id: "del-1", threadId: THREAD_A, title: "交付", summary: "", createdAt: 1, files: [], verification: "unverified", reproduction: { status: "reproduced", reason: "", files: [], note: "" }, ledger: { managed: { runId: "run-1" } } }
    const managedReportHtml = renderToStaticMarkup(createElement(ReportLinks, { workspaceId: WS_ID, report: baseReport, delivery: managedDelivery }))
    expect(managedReportHtml.match(/下载复现包/g)?.length).toBe(1)
    expect(managedReportHtml).not.toContain("完整复现包（含此报告与原始输入）")
    expect(managedReportHtml.match(/下载表图包/g)?.length).toBe(1)

    // 空产物页签仍保留打开输出目录按钮（非演示模式）
    mockStoreSelector({
      canvasTab: "delivery",
      deliveries: [],
      files: { inputs: [], outputs: [] },
    })
    const emptyOutputsHtml = renderToStaticMarkup(createElement(Canvas, { onClose: () => {} }))
    expect(emptyOutputsHtml).toMatch(/在访达中打开|打开文件夹/)

    // 产物页签：研究者输出直接可见，内部协议文件折叠至页底
    mockStoreSelector({
      canvasTab: "delivery",
      files: {
        inputs: [],
        outputs: [
          { path: "report.md", size: 512, modifiedAt: 3 },
          { path: "fig1.png", size: 2048, modifiedAt: 2 },
          { path: "managed/spec.json", size: 120, modifiedAt: 4 },
          { path: "sample_flow.json", size: 90, modifiedAt: 1 },
        ],
      },
    })
    const outputsHtml = renderToStaticMarkup(createElement(Canvas, { onClose: () => {} }))
    expect(outputsHtml).toContain("report.md")
    expect(outputsHtml).toContain("fig1.png")
    expect(outputsHtml).toContain("内部记录文件（2）")
    expect(outputsHtml).toMatch(/<details\b(?![^>]*\bopen\b)[^>]*><summary[^>]*>内部记录文件（2）<\/summary>/)
    // 悬停预览眼睛使用 opacity 过渡，绝不用 hidden/group-hover:block 导致水平抖动
    expect(outputsHtml).toContain("opacity-0 group-hover:opacity-100")
    expect(outputsHtml).not.toContain("group-hover:block")
  })

  test("审计标签计数=账本+决定并含状态点，账本支持模型默认筛选与路径脱敏；产物支持>12过滤、多图+N与单文件默认展开画像", () => {
    const ledgerItems = [
      { id: "d1", threadId: THREAD_A, kind: "main_spec" as const, content: `估计 ${RAW_INPUT_PATH}`, basis: `依据 ${RAW_OUTPUT_PATH}`, decidedBy: "user" as const, at: 1 },
      { id: "d2", threadId: THREAD_A, kind: "outliers" as const, content: "1% 缩尾", basis: "默认处理", decidedBy: "model_default" as const, at: 2 },
    ]
    const decisionItems = [
      { question: `读取 ${RAW_INPUT_PATH}？`, answer: `确认 ${RAW_OUTPUT_PATH}`, at: 3 },
      { question: "聚类层级？", answer: "企业", at: 4 },
      { question: "样本期？", answer: "2015-2020", at: 5 },
    ]
    mockStoreSelector({
      canvasTab: "decisions",
      dataQualityGate: makeGate("blocked"),
      pendingValidators: [],
      ledger: { [THREAD_A]: ledgerItems },
      decisions: { [THREAD_A]: decisionItems },
    })
    const html = renderToStaticMarkup(createElement(Canvas, { onClose: () => {} }))
    // 审计计数 = 2 + 3 = 5，并有带 aria-label/title 的阻断红点
    expect(html).toContain(">5<")
    expect(html).toContain('aria-label="存在阻断或未通过核验"')
    expect(html).toContain("bg-danger")
    // 汇总条：你确认 1 · 模型默认 1（无研究约定时不显示研究约定）
    expect(html).toContain("你确认 1")
    expect(html).not.toContain("研究约定")
    expect(html).toContain("模型默认 1")

    // 包含 convention 时单独统计为「研究约定 N」，不得误计入「你确认」
    mockStoreSelector({
      canvasTab: "decisions",
      ledger: {
        [THREAD_A]: [
          ...ledgerItems,
          { id: "d3", threadId: THREAD_A, kind: "inference" as const, content: "按地级市聚类标准误", basis: "工作区研究约定", decidedBy: "convention" as const, at: 3 },
        ],
      },
      decisions: {},
    })
    const withConvHtml = renderToStaticMarkup(createElement(Canvas, { onClose: () => {} }))
    expect(withConvHtml).toContain("你确认 1")
    expect(withConvHtml).toContain("研究约定 1")
    expect(withConvHtml).toContain("模型默认 1")
    expect(withConvHtml).not.toContain("你确认 2")

    // 恢复原 mock 继续测试筛选按钮与脱敏
    mockStoreSelector({
      canvasTab: "decisions",
      dataQualityGate: makeGate("blocked"),
      pendingValidators: [],
      ledger: { [THREAD_A]: ledgerItems },
      decisions: { [THREAD_A]: decisionItems },
    })
    // 路径脱敏
    expect(html).toContain("输入目录/panel.csv")
    expect(html).toContain("输出目录/clean.csv")
    expect(html).not.toContain("/Users/alice/")

    // 点击「模型默认 1」切换仅看模型默认项
    const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const prevH = internal.H
    const states: any[] = []
    let cursor = 0
    const drawAudit = () => {
      cursor = 0
      internal.H = {
        useState(init: any) {
          const i = cursor++
          if (!(i in states)) states[i] = typeof init === "function" ? init() : init
          return [states[i], (v: any) => { states[i] = typeof v === "function" ? v(states[i]) : v }]
        },
        useEffect() {},
        useMemo: (fn: any) => fn(),
        useRef: (v: any) => ({ current: v }),
        useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
      }
      try { return Canvas({ onClose: () => {} }) } finally { internal.H = prevH }
    }
    const tree1 = drawAudit()
    const filterBtn = collectElements(tree1).find((e) => e.type === "button" && e.props["aria-pressed"] === false && renderToStaticMarkup(e).includes("模型默认"))
    expect(filterBtn).toBeDefined()
    filterBtn!.props.onClick()
    const filteredHtml = renderToStaticMarkup(drawAudit())
    expect(filteredHtml).toContain("1% 缩尾")
    expect(filteredHtml).not.toContain("估计 输入目录/panel.csv")

    // 产物：>12 项显示文件名过滤框，交付 >2 图显示 +2，stderrTail 脱敏并含 tabIndex=0
    const manyOutputs = Array.from({ length: 13 }, (_, i) => ({ path: `fig_${i + 1}.png`, size: 1024, modifiedAt: new Date(2026, 4, 12, 9, 5).getTime() + i * 1000 }))
    const deliveryWith3Imgs: any = {
      id: "del-3",
      threadId: THREAD_A,
      title: "多图交付",
      summary: "",
      createdAt: 1,
      files: [
        { path: "a.png", size: 100, sha256: "a".repeat(64), role: "result" },
        { path: "b.png", size: 100, sha256: "b".repeat(64), role: "result" },
        { path: "c.png", size: 100, sha256: "c".repeat(64), role: "result" },
        { path: "d.png", size: 100, sha256: "d".repeat(64), role: "result" },
      ],
      verification: "unverified",
      reproduction: { status: "failed", reason: "失败", files: [], stderrTail: `Error in ${RAW_OUTPUT_PATH}`, note: "注" },
      inputs: [],
      environment: {},
    }
    mockStoreSelector({
      canvasTab: "delivery",
      deliveries: [deliveryWith3Imgs],
      files: { inputs: [], outputs: manyOutputs },
    })
    const delHtml = renderToStaticMarkup(createElement(Canvas, { onClose: () => {} }))
    expect(delHtml).toContain('aria-label="筛选输出文件"')
    expect(delHtml).toContain("05-12 09:05")
    expect(delHtml).toContain("+2")
    expect(delHtml).toContain("输出目录/clean.csv")
    expect(delHtml).not.toContain("/Users/alice/")
    expect(delHtml).toContain('tabindex="0"')

    // 单文件时 DataProfileCard 默认展开
    mockStoreSelector({
      canvasTab: "data",
      files: { inputs: [{ path: "only.csv", size: 100, modifiedAt: 1 }], outputs: [] },
    })
    const singleDataHtml = renderToStaticMarkup(createElement(Canvas, { onClose: () => {} }))
    expect(singleDataHtml).toContain('aria-expanded="true"')
  })
})

describe("store.ts 阶段/门禁状态同步、竞态保护与重置", () => {
  function readStoreSnapshot() {
    const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const previous = internal.H
    internal.H = { useSyncExternalStore: (_sub: unknown, get: () => unknown) => get() }
    const select = storeMod.useStore
    try {
      return select((s) => s)
    } finally {
      internal.H = previous
    }
  }

  test("readState 透传 threadId，防并发切研究竞态，newThread 重置且支持 qualityGate 兼容回退", async () => {
    const stateCalls: (string | undefined)[] = []
    let emitEvent!: (e: any) => void
    let fileCalls = 0
    api.events = (_id, on) => { emitEvent = on; return () => {} }
    api.files = async () => { fileCalls++; return { inputs: [], outputs: [] } }
    api.threads = async () => [{ id: THREAD_A, title: "A", updatedAt: 2 }, { id: THREAD_B, title: "B", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.readThread = async (_ws, tid) => ({ turns: [{ id: `turn-${tid}`, status: "completed", items: [] }] })

    const gateA = makeGate("blocked")
    const gateB = makeGate("passed")
    const d1 = deferred<Awaited<ReturnType<typeof api.state>>>()
    let mode: "initial" | "race" | "normal" = "initial"

    api.state = async (_id, threadId) => {
      stateCalls.push(threadId)
      if (mode === "race" && threadId === THREAD_A) return d1.promise
      if (threadId === THREAD_B) {
        return {
          pending: [], deliveries: [], active: [], usage: [],
          workflowStage: "delivery",
          qualityGate: gateB,
          pendingValidators: [],
        }
      }
      return {
        pending: [], deliveries: [], active: [], usage: [],
        workflowStage: "estimation",
        dataQualityGate: gateA,
        pendingValidators: [{ id: "p1", kind: "main_spec", label: "主规格", status: "pending", detail: "待确认" }],
      }
    }

    api.health = async () => ({ ok: true, version: "0.2.25", model: "m", modelConfigured: true })
    api.workspaces = async () => []
    api.typography = async () => ({ configured: false, typography: { preset: "default", uncertainty: "se", precision: 3, stars: true } })
    await storeMod.boot()

    await storeMod.openWorkspace(WS_ID, { threadId: THREAD_A })
    expect(stateCalls).toEqual([THREAD_A])
    expect(readStoreSnapshot().workflowStage).toBe("estimation")
    expect(readStoreSnapshot().dataQualityGate?.status).toBe("blocked")
    expect(readStoreSnapshot().pendingValidators).toHaveLength(1)

    // 竞态测试：切到 THREAD_A（挂起），立即切到 THREAD_B（完成），再释放 THREAD_A，不应覆盖 THREAD_B
    mode = "race"
    const openingA = storeMod.openThread(THREAD_A)
    await storeMod.openThread(THREAD_B)
    d1.resolve({
      pending: [], deliveries: [], active: [], usage: [],
      workflowStage: "data_audit",
      dataQualityGate: makeGate("warning"),
      pendingValidators: [{ id: "stale", kind: "read_confirmation", label: "过期", status: "failed", detail: "不应写入" }],
    })
    await openingA
    expect(readStoreSnapshot().threadId).toBe(THREAD_B)
    expect(readStoreSnapshot().workflowStage).toBe("delivery")
    expect(readStoreSnapshot().dataQualityGate?.status).toBe("passed")
    expect(readStoreSnapshot().pendingValidators).toEqual([])

    // dictionary.changed 只刷新 state，不调用 api.files()
    mode = "normal"
    const filesBeforeDict = fileCalls
    const statesBeforeDict = stateCalls.length
    emitEvent({ seq: 1, type: "dictionary.changed", inputName: "panel.csv", revision: 2, digest: "a".repeat(64) })
    await Promise.resolve(); await Promise.resolve()
    expect(fileCalls).toBe(filesBeforeDict)
    expect(stateCalls.length).toBe(statesBeforeDict + 1)
    expect(stateCalls.at(-1)).toBe(THREAD_B)

    // turn.completed / delivery.created / decision.recorded / files.changed 均携带当前 threadId 刷新 state
    for (const ev of [
      { seq: 2, type: "turn.completed", threadId: THREAD_B, turnId: "t1", status: "completed" },
      { seq: 3, type: "delivery.created", delivery: { id: "d1", threadId: THREAD_B, title: "d", summary: "s", createdAt: 1, files: [], verification: "unverified", reproduction: { status: "reproduced", reason: "", files: [], note: "" } } },
      { seq: 4, type: "decision.recorded", threadId: THREAD_B, decision: { id: "a".repeat(16), threadId: THREAD_B, kind: "other", content: "c", basis: "b", decidedBy: "user", at: 1 } },
      { seq: 5, type: "files.changed" },
    ]) {
      const prev = stateCalls.length
      const deliveriesBefore = readStoreSnapshot().deliveries
      emitEvent(ev)
      await Promise.resolve(); await Promise.resolve()
      expect(stateCalls.length).toBe(prev + 1)
      expect(stateCalls.at(-1)).toBe(THREAD_B)
      if (ev.type === "turn.completed") expect(readStoreSnapshot().deliveries).toBe(deliveriesBefore)
    }

    // newThread 彻底重置
    storeMod.newThread()
    expect(readStoreSnapshot().workflowStage).toBeUndefined()
    expect(readStoreSnapshot().dataQualityGate).toBeNull()
    expect(readStoreSnapshot().pendingValidators).toEqual([])

    // deleteWorkspace -> leaveWorkspace 彻底重置，且 demo 模式不触发 api.state
    await storeMod.openThread(THREAD_A)
    expect(readStoreSnapshot().dataQualityGate?.status).toBe("blocked")
    api.workspaces = async () => []
    api.deleteWorkspace = async () => ({ ok: true })
    await storeMod.deleteWorkspace(WS_ID)
    expect(readStoreSnapshot().workspaceId).toBeUndefined()
    expect(readStoreSnapshot().workflowStage).toBeUndefined()
    expect(readStoreSnapshot().dataQualityGate).toBeNull()
    expect(readStoreSnapshot().pendingValidators).toEqual([])

    const callsBeforeDemo = stateCalls.length
    storeMod.beginDemo({ meta: { thread: THREAD_A } } as any)
    storeMod.emitDemoEvent({ seq: 6, type: "dictionary.changed", inputName: "panel.csv", revision: 3, digest: "b".repeat(64) } as any)
    storeMod.emitDemoEvent({ seq: 7, type: "turn.completed", threadId: THREAD_A, turnId: "t2", status: "completed" } as any)
    await Promise.resolve()
    expect(stateCalls.length).toBe(callsBeforeDemo)
  })

  test("严格受管线程即使残留 planMode=true，send() 仍强制使用 default 模式", async () => {
    const startModes: (string | undefined)[] = []
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: THREAD_A, title: "受管研究", updatedAt: 2, profile: "managed" }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({ turns: [] })
    api.startTurn = async (_ws, _tid, _text, mode) => { startModes.push(mode); return { turnId: "turn-m1" } }

    api.health = async () => ({ ok: true, version: "0.2.25", model: "m", modelConfigured: true })
    api.workspaces = async () => []
    api.typography = async () => ({ configured: false, typography: { preset: "default", uncertainty: "se", precision: 3, stars: true } })
    await storeMod.boot()

    await storeMod.openWorkspace(WS_ID, { threadId: THREAD_A })
    storeMod.setPlanMode(true)
    await storeMod.send("运行基准回归")
    expect(startModes).toEqual(["default"])
    storeMod.setPlanMode(false)
  })
})
