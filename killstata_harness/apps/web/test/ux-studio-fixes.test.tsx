import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { SavedResult, WorkspaceInfo } from "../../../packages/contract/src"
import { api } from "../src/api"
import { Canvas } from "../src/components/Canvas"
import { DataStudioTools } from "../src/components/CanvasStudioControls"
import { CausalDagDrawer, type DagAnalysisResult } from "../src/components/CausalDagDrawer"
import { Composer } from "../src/components/Composer"
import { DataDictionary } from "../src/components/DataDictionary"
import { GeneralSettings } from "../src/components/GeneralSettings"
import { McpJsonImport } from "../src/components/McpJsonImport"
import { McpServerForm } from "../src/components/McpServerForm"
import { PdfReplicationPanel } from "../src/components/PdfReplicationPanel"
import { PlotStudio } from "../src/components/PlotStudio"
import { RecipeCapsuleModal } from "../src/components/RecipeCapsuleModal"
import { RefereePanel, type RefereeReviewRecord } from "../src/components/RefereePanel"
import { extractSpecCurveDefaults, isInterceptTerm, ResultsCompare } from "../src/components/Results"
import { RuntimeMethodsSettings } from "../src/components/RuntimeMethodsSettings"
import { SettingsShell } from "../src/components/Settings"
import { SkillsSettings } from "../src/components/SkillsSettings"
import { SpecCurvePanel } from "../src/components/SpecCurvePanel"
import { parseStataCoeffText, StataMigratePanel } from "../src/components/StataMigratePanel"
import { Thread } from "../src/components/Thread"
import { studioApi } from "../src/lib/studio-api"
import { getPrefs, setPrefs } from "../src/prefs"
import * as storeMod from "../src/store"
import Welcome, { resolveInitialScreen } from "../src/Welcome"

const savedApi = { ...api }
const origFetch = globalThis.fetch
const origDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
const origWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
const origNotification = Object.getOwnPropertyDescriptor(globalThis, "Notification")
const origEventSource = globalThis.EventSource
const origBroadcastChannel = globalThis.BroadcastChannel
const restores: (() => void)[] = []

function restoreGlobal(key: "document" | "window" | "Notification", desc: PropertyDescriptor | undefined) {
  if (desc) Object.defineProperty(globalThis, key, desc)
  else delete (globalThis as Record<string, unknown>)[key]
}

afterEach(() => {
  Object.assign(api, savedApi)
  globalThis.fetch = origFetch
  ;(globalThis as { EventSource: unknown }).EventSource = origEventSource
  ;(globalThis as { BroadcastChannel: unknown }).BroadcastChannel = origBroadcastChannel
  restoreGlobal("document", origDocument)
  restoreGlobal("window", origWindow)
  restoreGlobal("Notification", origNotification)
  for (const r of restores.splice(0)) r()
  setPrefs({ desktopNotify: false, language: "zh", settingsTab: "model" })
})

function mockStore(patch: Record<string, unknown> = {}) {
  const state = {
    workspaces: [] as WorkspaceInfo[],
    workspaceId: "ws-1" as string | undefined,
    threadId: "th-1" as string | undefined,
    threads: [],
    threadsByWorkspace: {},
    items: [],
    pending: [],
    deliveries: [],
    results: [] as SavedResult[],
    compare: [] as string[],
    decisions: {},
    ledger: {},
    undelivered: [],
    stopped: [],
    usage: { byThread: {} },
    turnTelemetry: {},
    files: { inputs: [], outputs: [], sourceFiles: [] },
    dictionaryResources: {},
    filesGeneration: 0,
    inputsGeneration: 0,
    uploading: [],
    composerImages: [],
    composerSkills: [],
    queued: {},
    connected: true,
    readOnlyDemo: false,
    settingsOpen: true,
    canvasTab: "delivery",
    matrixOpen: false,
    health: { ok: true, version: "0.2.9", model: "deepseek-chat", modelConfigured: true },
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
  let idSeq = 0

  const depsChanged = (prev?: unknown[], next?: unknown[]) => {
    if (!prev || !next || prev.length !== next.length) return true
    return prev.some((v, i) => !Object.is(v, next[i]))
  }

  const dispatcher = {
    useState(init: any) {
      const i = cursor++
      if (!(i in cells)) cells[i] = { value: typeof init === "function" ? init() : init }
      return [cells[i].value, (v: any) => { cells[i].value = typeof v === "function" ? v(cells[i].value) : v }]
    },
    useMemo(fn: any, deps?: unknown[]) {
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
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++
      if (!(i in cells) || depsChanged(cells[i].deps, deps)) pendingEffects.push({ idx: i, fn, deps })
    },
    useRef(init: any) {
      const i = cursor++
      return (cells[i] ??= { value: { current: init } }).value
    },
    useId() {
      const i = cursor++
      return (cells[i] ??= `:uf-${++idSeq}:`)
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

function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(textOf).join("")
  if (React.isValidElement(node)) return textOf((node.props as any)?.children)
  return ""
}

describe("1. 深色对比度与 Tailwind v4 dark 变体", () => {
  test("index.css 声明 data-theme=dark 自定义变体且主按钮/错误提示无硬编码 contrast 违规类", () => {
    const srcRoot = path.resolve(import.meta.dir, "../src")
    const css = readFileSync(path.join(srcRoot, "index.css"), "utf8")
    expect(css).toContain('@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));')

    const checkedFiles = [
      "components/SpecCurvePanel.tsx",
      "components/McpJsonImport.tsx",
      "components/McpServerForm.tsx",
      "components/SkillsSettings.tsx",
      "components/GeneralSettings.tsx",
      "components/McpSettings.tsx",
      "components/McpBuiltinCards.tsx",
    ]
    for (const rel of checkedFiles) {
      const text = readFileSync(path.join(srcRoot, rel), "utf8")
      expect(text).not.toMatch(/bg-accent[^"\n]*text-white/)
      expect(text).not.toContain("text-red-600")
      expect(text).not.toContain("dark:text-red-400")
    }
  })
})

describe("2. 设置页子弹窗嵌套焦点栈（Esc 只关顶层子弹窗）", () => {
  test("SettingsShell 上叠加 McpServerForm / McpJsonImport 时按 Esc 仅关闭子弹窗，再按才关闭设置", () => {
    const listeners = new Set<(e: any) => void>()
    Object.defineProperty(globalThis, "document", { value: { activeElement: null }, configurable: true })
    Object.defineProperty(globalThis, "window", {
      value: {
        location: { search: "" },
        addEventListener: (_t: string, fn: (e: any) => void) => listeners.add(fn),
        removeEventListener: (_t: string, fn: (e: any) => void) => listeners.delete(fn),
      },
      configurable: true,
    })

    const closeSettingsSpy = spyOn(storeMod, "closeSettings").mockImplementation(() => {})
    restores.push(() => closeSettingsSpy.mockRestore())
    mockStore()
    api.settings = async () => ({ provider: "deepseek", model: "deepseek-chat", region: "default", providers: [] })

    const shell = renderStateful(() => SettingsShell())
    shell.render()

    let formClosed = 0
    const subForm = renderStateful(() => {
      const outer = McpServerForm({
        open: true,
        lang: "zh",
        editingServer: null,
        busy: false,
        conflict: false,
        name: "fs",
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
        onClose: () => { formClosed++ },
        onRefreshConflict: () => {},
      })
      return outer ? (outer.type as any)(outer.props) : null
    })
    const formTree = subForm.render()
    // 点击遮罩也能关闭
    const backdrop = findElements(formTree, (el) => el.type === "button" && String(el.props.className ?? "").includes("bg-black/40"))[0]
    expect(backdrop).toBeDefined()

    // 第一次 Esc：仅关闭顶层 McpServerForm，不关 SettingsShell
    for (const fn of [...listeners]) fn({ key: "Escape", defaultPrevented: false, stopPropagation: () => {} })
    expect(formClosed).toBe(1)
    expect(closeSettingsSpy).toHaveBeenCalledTimes(0)
    subForm.unmount()

    // 叠加 McpJsonImport：第一次 Esc 同样仅关 McpJsonImport
    let jsonClosed = 0
    const subJson = renderStateful(() => {
      const outer = McpJsonImport({
        open: true,
        lang: "zh",
        busy: false,
        conflict: false,
        jsonText: "{}",
        onJsonTextChange: () => {},
        onSubmit: () => {},
        onClose: () => { jsonClosed++ },
        onRefreshConflict: () => {},
      })
      return outer ? (outer.type as any)(outer.props) : null
    })
    subJson.render()
    for (const fn of [...listeners]) fn({ key: "Escape", defaultPrevented: false, stopPropagation: () => {} })
    expect(jsonClosed).toBe(1)
    expect(closeSettingsSpy).toHaveBeenCalledTimes(0)
    subJson.unmount()

    // 子弹窗都关闭后再按 Esc：关闭 SettingsShell
    for (const fn of [...listeners]) fn({ key: "Escape", defaultPrevented: false, stopPropagation: () => {} })
    expect(closeSettingsSpy).toHaveBeenCalledTimes(1)
    shell.unmount()
  })

  test("SkillsSettings 3 个子弹窗（新建/本地导入/GitHub导入）各自挂入焦点栈，Esc 只关闭子弹窗不关闭设置", async () => {
    const listeners = new Set<(e: any) => void>()
    Object.defineProperty(globalThis, "document", { value: { activeElement: null, addEventListener: () => {}, removeEventListener: () => {} }, configurable: true })
    Object.defineProperty(globalThis, "window", {
      value: {
        location: { search: "" },
        addEventListener: (_t: string, fn: (e: any) => void) => listeners.add(fn),
        removeEventListener: (_t: string, fn: (e: any) => void) => listeners.delete(fn),
      },
      configurable: true,
    })
    const closeSettingsSpy = spyOn(storeMod, "closeSettings").mockImplementation(() => {})
    restores.push(() => closeSettingsSpy.mockRestore())
    mockStore()
    api.settings = async () => ({ provider: "deepseek", model: "deepseek-chat", region: "default", providers: [] })
    api.skills = async () => ({ schema: "killstata_skills_catalog", version: 1, syncExternalDirs: false, workspaceId: "ws-1", skills: [] })

    const shell = renderStateful(() => SettingsShell())
    shell.render()

    const sk = renderStateful(() => SkillsSettings())
    sk.render()
    await Promise.resolve()
    let tree = sk.render()

    for (const menuLabel of ["新建自定义技能", "从本地导入", "从 GitHub 导入"]) {
      const addBtn = findElements(tree, (el) => el.type === "button" && el.props["aria-haspopup"] === "menu")[0]!
      addBtn.props.onClick()
      tree = sk.render()
      const menuItem = findElements(tree, (el) => el.type === "button" && el.props.role === "menuitem" && textOf(el).includes(menuLabel))[0]!
      menuItem.props.onClick()
      tree = sk.render()
      const subEl = findElements(tree, (el) => typeof el.type === "function" && el.type.name === "SkillSubModal")[0]!
      expect(subEl).toBeDefined()
      const subHost = renderStateful(() => (subEl.type as any)(subEl.props))
      subHost.render()
      for (const fn of [...listeners]) fn({ key: "Escape", defaultPrevented: false, stopPropagation: () => {} })
      expect(closeSettingsSpy).toHaveBeenCalledTimes(0)
      subHost.unmount()
      tree = sk.render()
      expect(findElements(tree, (el) => typeof el.type === "function" && el.type.name === "SkillSubModal")).toHaveLength(0)
    }
    sk.unmount()
    shell.unmount()
  })
})

describe("3. Stata .do 迁移端到端：解析、对账 API 与 .do 上传支持", () => {
  test("parseStataCoeffText 正确解析 Stata 表格行、空白分隔行与 JSON 数组并忽略表头分隔符", () => {
    const text = [
      "------------------------------------------------------------------------------",
      "           y | Coefficient  Std. err.      t    P>|t|",
      "-------------+----------------------------------------------------------------",
      "       treat |   .421305   .051200     8.23   0.000",
      "          x1 |  −.120000   .032000    -3.75   0.000",
      "------------------------------------------------------------------------------",
    ].join("\n")
    expect(parseStataCoeffText(text)).toEqual([
      { name: "treat", estimate: 0.421305, se: 0.0512 },
      { name: "x1", estimate: -0.12, se: 0.032 },
    ])

    expect(parseStataCoeffText('[{"variable":"treat","estimate":0.5,"se":0.1}]')).toEqual([
      { name: "treat", estimate: 0.5, se: 0.1 },
    ])
    expect(parseStataCoeffText("not a valid line\n---")).toEqual([])
  })

  test("studioApi.compareStata 调用 /stata-migrate/compare 并映射字段", async () => {
    const calls: Array<{ url: string; body: any }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) })
      return new Response(JSON.stringify({
        ok: true,
        tol: 1e-6,
        summary: { total: 1, green: 1, yellow: 0, red: 0, missing: 0 },
        rows: [{ name: "treat", stataEstimate: 0.42, pythonEstimate: 0.42, diff: 0, seDiff: 1e-9, status: "green" }],
      }), { status: 200, headers: { "content-type": "application/json" } })
    }) as typeof fetch

    const res = await studioApi.compareStata("ws 1", {
      stataRows: [{ name: "treat", estimate: 0.42 }],
      pythonRows: [{ name: "treat", estimate: 0.42 }],
      tol: 1e-6,
    })
    expect(calls[0]?.url).toBe("/api/workspaces/ws%201/stata-migrate/compare")
    expect(res.summary.green).toBe(1)
    expect(res.rows[0]).toMatchObject({ variable: "treat", stataEstimate: 0.42, pythonEstimate: 0.42, delta: 0, status: "green" })
  })

  test("StataMigratePanel 可折叠对账触发器校验无效输入并在合法输入后展示对账表；Composer 支持 .do", async () => {
    const onCompare = mock(async () => ({
      tol: 1e-8,
      summary: { green: 1, yellow: 0, red: 0, missing: 0 },
      rows: [{ variable: "treat", stataEstimate: 0.42, pythonEstimate: 0.42, delta: 0, status: "green" as const }],
    }))
    const view = renderStateful(() =>
      StataMigratePanel({
        pythonResultOptions: [{ id: "r1", label: "主回归", rows: [{ name: "treat", estimate: 0.42, se: 0.05 }] }],
        onAnalyze: async () => ({ fileCount: 0, macroCount: 0, dataReadCount: 0, dataWriteCount: 0, hasCycle: false, edges: [], warnings: [], pythonSkeleton: "", agentPrompt: "" }),
        onCompare,
        onFillPrompt: () => {},
      }),
    )
    let tree = view.render()
    const toggle = findElements(tree, (el) => el.type === "button" && textOf(el).includes("数值对账"))[0]!
    toggle.props.onClick()
    tree = view.render()

    // 粘贴非数字内容应被拒绝
    const ta = findElements(tree, (el) => el.type === "textarea" && el.props["aria-label"] === "Stata 系数输入")[0]!
    ta.props.onChange({ target: { value: "invalid_only" } })
    tree = view.render()
    const runBtn = findElements(tree, (el) => el.type === "button" && textOf(el).includes("开始对账"))[0]!
    await runBtn.props.onClick()
    tree = view.render()
    expect(onCompare).not.toHaveBeenCalled()
    expect(textOf(tree)).toContain("至少一行 Stata 系数")

    // 输入合法行并提交
    const ta2 = findElements(tree, (el) => el.type === "textarea" && el.props["aria-label"] === "Stata 系数输入")[0]!
    ta2.props.onChange({ target: { value: "treat | 0.42 0.05" } })
    tree = view.render()
    const runBtn2 = findElements(tree, (el) => el.type === "button" && textOf(el).includes("开始对账"))[0]!
    await runBtn2.props.onClick()
    tree = view.render()
    expect(onCompare).toHaveBeenCalledTimes(1)
    expect(textOf(tree)).toContain("一致 1")
    view.unmount()

    mockStore()
    const composerHtml = renderToStaticMarkup(React.createElement(Composer, {}))
    expect(composerHtml).toContain(".do,")

    let defaultDo: "source" | "inputs" = "source"
    const toolsHost = renderStateful(() =>
      DataStudioTools({
        ws: "ws-1",
        pdfEntries: [],
        hasDoFiles: true,
        hasSourceDir: true,
        defaultDoSource: defaultDo,
        deliveries: [],
      }),
    )
    let toolsTree = toolsHost.render()
    findElements(toolsTree, (el) => el.type === "button" && textOf(el).includes("迁徙 .do"))[0]!.props.onClick()
    toolsTree = toolsHost.render()
    const initialActive = findElements(toolsTree, (el) => el.type === "button" && textOf(el) === "项目目录")[0]!
    expect(String(initialActive.props.className)).toContain("bg-accent-soft")
    defaultDo = "inputs"
    toolsHost.render()
    toolsTree = toolsHost.render()
    const syncedInputs = findElements(toolsTree, (el) => el.type === "button" && textOf(el) === "输入目录")[0]!
    expect(String(syncedInputs.props.className)).toContain("bg-accent-soft")
    toolsHost.unmount()
  })
})

describe("4. SpecCurvePanel 三重数据流修复", () => {
  test("extractSpecCurveDefaults 过滤所有截距项，且 api.latestSpecCurve 吞掉 404 返回 null 但保留 500 抛错", async () => {
    expect(isInterceptTerm("Intercept")).toBe(true)
    expect(isInterceptTerm("(Intercept)")).toBe(true)
    expect(isInterceptTerm("const")).toBe(true)
    expect(isInterceptTerm("_cons")).toBe(true)
    expect(isInterceptTerm("截距")).toBe(true)
    expect(isInterceptTerm("treat")).toBe(false)

    const sampleModel: SavedResult = {
      id: "m1",
      threadId: "th-1",
      path: "outputs/m1.json",
      modifiedAt: 1,
      summary: {
        label: "OLS",
        dependent: "y",
        fixedEffects: ["id", "year"],
        clusters: { variables: ["id"], counts: { id: 40 } },
        termCount: 4,
        terms: [
          { name: "(Intercept)", estimate: 1.0, stdError: 0.1, p: 0.001 },
          { name: "treat", estimate: 0.3, stdError: 0.05, p: 0.001 },
          { name: "size", estimate: 0.1, stdError: 0.02, p: 0.01 },
          { name: "_cons", estimate: 0.5, stdError: 0.1, p: 0.01 },
        ],
      },
    }
    expect(extractSpecCurveDefaults(sampleModel)).toEqual({
      y: "y",
      treatment: "treat",
      controls: ["size"],
      fixedEffects: ["id", "year"],
      clusterVar: "id",
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: "spec_curve_not_found", error: "not found" }), { status: 404 })
    ) as typeof fetch
    expect(await api.latestSpecCurve("ws-1")).toBeNull()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "server boom" }), { status: 500 })
    ) as typeof fetch
    await expect(api.latestSpecCurve("ws-1")).rejects.toThrow("server boom")
  })

  test("SpecCurvePanel 合并 sourceFiles 表格文件、响应 defaults 切换、允许删控制变量并提交前剥离 y/treatment", async () => {
    mockStore({
      files: {
        inputs: [{ path: "raw.csv", size: 100, modifiedAt: 1 }],
        outputs: [],
        sourceFiles: [
          { path: "panel/data.dta", size: 200, modifiedAt: 2 },
          { path: "notes.pdf", size: 50, modifiedAt: 3 },
        ],
      },
    })
    api.latestSpecCurve = async () => null
    const captured: any[] = []
    api.runSpecCurve = async (_wsId, body) => {
      captured.push(body)
      return {
        schema: "killstata_spec_curve",
        version: 1,
        inputName: body.inputName,
        y: body.y,
        treatment: body.treatment,
        specSha256: "a".repeat(64),
        generatedAt: 1,
        summary: { totalSpecs: 1, convergedSpecs: 1, medianEstimate: 0.2, minEstimate: 0.2, maxEstimate: 0.2, shareSameSign: 1, shareSignificant05: 1, baselineEstimate: 0.2 },
        points: [],
      }
    }

    let currentDefaults = { y: "y1", treatment: "d1", controls: ["x1", "x2", "d2"], fixedEffects: ["id"], clusterVar: "id" as string | null }
    const host = renderStateful(() => SpecCurvePanel({ workspaceId: "ws-1", defaults: currentDefaults }))
    host.render()
    await Promise.resolve()
    let tree = host.render()
    const options = findElements(tree, (el) => el.type === "option").map((el) => el.props.value)
    expect(options).toEqual(["raw.csv", "panel/data.dta"])

    // 移除控制变量 x1，再将处理变量改为 x2（提交时应自动剥离 x2）
    const removeX1 = findElements(tree, (el) => el.type === "button" && el.props["aria-label"] === "移除控制变量 x1")[0]!
    removeX1.props.onClick()
    tree = host.render()
    const trtInput = findElements(tree, (el) => el.type === "input" && el.props["aria-label"] === "规格曲线处理变量")[0]!
    trtInput.props.onChange({ target: { value: "x2" } })
    tree = host.render()

    const runBtn = findElements(tree, (el) => el.type === "button" && textOf(el).includes("运行规格曲线") && el.props["aria-expanded"] === undefined)[0]!
    await runBtn.props.onClick()
    expect(captured[0]?.controls).toEqual(["d2"])

    // 切换主模型 defaults 时表单字段同步重置（运行后配置区收起，先点「配置」展开再核对）
    currentDefaults = { y: "y2", treatment: "d2", controls: ["z1"], fixedEffects: [], clusterVar: null }
    tree = host.render()
    const cfgToggle = findElements(tree, (el) => el.type === "button" && el.props["aria-expanded"] === false)[0]!
    cfgToggle.props.onClick()
    tree = host.render()
    const yInput = findElements(tree, (el) => el.type === "input" && el.props["aria-label"] === "规格曲线因变量")[0]!
    expect(yInput.props.value).toBe("y2")
    host.unmount()
  })
})

describe("5. 首启 60 秒零密钥体验与 6/7/8/9 Studio 体验修复", () => {
  test("桌面端与本机运行时打开直进完整工作台，公开站点保留演示与导览入口", () => {
    // 桌面端（Tauri）与本机回环：即使全新首次启动（welcomed=false），也直接进主工作台，不弹“查看录制演示”拦截页
    expect(resolveInitialScreen("", { localRuntime: true, desktop: true, welcomed: false })).toBe("app")
    expect(resolveInitialScreen("", { localRuntime: false, desktop: true, welcomed: false })).toBe("app")
    expect(resolveInitialScreen("", { localRuntime: true, desktop: false, welcomed: false })).toBe("app")
    // 公开静态站点（如 GitHub Pages，无本机后端）：未带参数落到导览页，带 ?demo=1 / ?ks-demo=1 进公开演示页
    expect(resolveInitialScreen("", { localRuntime: false, desktop: false, welcomed: false })).toBe("welcome")
    expect(resolveInitialScreen("?demo=1", { localRuntime: false, desktop: false, welcomed: false })).toBe("demo")
    expect(resolveInitialScreen("?ks-demo=1", { localRuntime: true, desktop: true, welcomed: true })).toBe("demo")
    // 显式参数始终优先生效
    expect(resolveInitialScreen("?ks-welcome=1", { localRuntime: true, desktop: true, welcomed: true })).toBe("welcome")
    expect(resolveInitialScreen("?ks-gallery=1", { localRuntime: true, desktop: true, welcomed: true })).toBe("gallery")
    expect(resolveInitialScreen("?ks-canvas=1", { localRuntime: true, desktop: true, welcomed: true })).toBe("canvas")
  })

  test("Welcome 暴露免费试用入口；零密钥空首页仅渲染单点密钥提示，onRequireKey 温和引导不报红错", async () => {
    const welcomeHtml = renderToStaticMarkup(React.createElement(Welcome))
    expect(welcomeHtml).toContain("免费领额度试用")

    mockStore({
      threadId: undefined,
      items: [],
      health: { ok: true, version: "0.2.9", model: "deepseek-chat", modelConfigured: false },
    })
    const emptyThreadHtml = renderToStaticMarkup(React.createElement(Thread))
    expect(emptyThreadHtml.match(/尚未配置模型密钥/g)?.length).toBe(1)
    expect(emptyThreadHtml).toContain("免费试用")

    const failSpy = spyOn(storeMod, "fail").mockImplementation(() => {})
    const tabSpy = spyOn(storeMod, "openSettingsTab").mockImplementation(() => {})
    restores.push(() => failSpy.mockRestore(), () => tabSpy.mockRestore())
    const onRequireKey = mock(() => {})

    const h = renderStateful(() => Composer({ onRequireKey }))
    let tree = h.render()
    findElements(tree, (el) => el.type === "textarea")[0]!.props.onChange({ target: { value: "做回归", selectionStart: 3 } })
    tree = h.render()
    await findElements(tree, (el) => el.type === "button" && el.props["aria-label"] === "发送")[0]!.props.onClick()
    expect(onRequireKey).toHaveBeenCalledTimes(1)
    expect(failSpy).not.toHaveBeenCalled()
    expect(tabSpy).not.toHaveBeenCalled()
    h.unmount()
  })

  test("RecipeCapsuleModal 预填 defaultTitle 且文案无原始反引号；PdfReplicationPanel 在 PDF 移除后清空选中", () => {
    const html = renderToStaticMarkup(
      React.createElement(RecipeCapsuleModal, {
        open: true,
        mode: "export",
        defaultTitle: "基准双向固定效应",
        onExport: async () => {},
        onApply: async () => "",
        onFillPrompt: () => {},
        onClose: () => {},
      }),
    )
    expect(html).toContain('value="基准双向固定效应"')
    expect(html).toContain("导出的研究配方不含原始数据与本机路径。")
    expect(html).not.toContain("`.kausal-recipe.json`")

    let pdfs = ["a.pdf", "b.pdf"]
    const view = renderStateful(() =>
      PdfReplicationPanel({
        pdfFiles: pdfs,
        deliveries: [],
        onExtract: async () => ({ ok: true, tables: [] }),
        onCompare: async () => ({ columns: [], rows: [] }),
        onFillPrompt: () => {},
      }),
    )
    let tree = view.render()
    expect(findElements(tree, (el) => el.type === "select" && el.props["aria-label"] === "选择 PDF 文件")[0]!.props.value).toBe("a.pdf")
    pdfs = ["b.pdf"]
    view.render()
    tree = view.render()
    expect(findElements(tree, (el) => el.type === "select" && el.props["aria-label"] === "选择 PDF 文件")[0]!.props.value).toBe("b.pdf")
    view.unmount()
  })

  test("studioApi 保留 Referee overallDecision/summary 与 CausalDAG 400 cycleNodes/code；PlotStudio 超过 8 期旋转标签且容器查询生效", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({
        id: "rev-9",
        blindMode: "heterogeneous",
        providerName: "OpenAI",
        model: "gpt-5",
        journal: "aer",
        overallDecision: "major_revision",
        summary: "识别策略基本合理，建议补充交错稳健性检验。",
        comments: [],
      }), { status: 200 })
    ) as typeof fetch

    const rev: RefereeReviewRecord = await studioApi.simulateReferee("ws-1", { deliveryId: "d-1", journal: "aer" })
    expect(rev.overallDecision).toBe("major_revision")
    expect(rev.summary).toContain("识别策略基本合理")
    const refHtml = renderToStaticMarkup(
      React.createElement(RefereePanel, {
        deliveryId: "d-1",
        candidates: [],
        initialReview: rev,
        onSimulate: async () => rev,
        onFillPrompt: () => {},
      }),
    )
    expect(refHtml).toContain("大修")
    expect(refHtml).toContain("识别策略基本合理")

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({
        ok: false,
        valid: false,
        code: "DAG_HAS_CYCLE",
        message: "存在有向环路。",
        cycleNodes: ["x1", "x2"],
      }), { status: 400 })
    ) as typeof fetch
    const dagErr = await studioApi.analyzeCausalDag("ws-1", { treatment: "d", outcome: "y", nodes: [], edges: [], controls: [] })
    expect(dagErr.valid).toBe(false)
    expect(dagErr.code).toBe("DAG_HAS_CYCLE")
    expect(dagErr.cycleNodes).toEqual(["x1", "x2"])

    const densePoints = Array.from({ length: 12 }, (_, i) => ({ label: `t${i - 5}`, period: i - 5, estimate: i * 0.01, se: 0.01, isRef: i === 4 }))
    const plotHtml = renderToStaticMarkup(React.createElement(PlotStudio, { points: densePoints }))
    expect(plotHtml).toContain("@container")
    expect(plotHtml).toContain("@[680px]:grid-cols-[minmax(0,1fr)_232px]")
    expect(plotHtml).toContain("rotate(-35 ")

    mockStore({
      results: [{
        id: "r1",
        threadId: "th-1",
        path: "outputs/main.json",
        modifiedAt: 1,
        summary: {
          label: "主回归",
          dependent: "y",
          fixedEffects: [],
          clusters: { variables: [], counts: {} },
          termCount: 1,
          terms: [{ name: "treat", estimate: 0.25, stdError: 0.05, p: 0.001 }],
        },
      }],
    })
    const compareHtml = renderToStaticMarkup(React.createElement(ResultsCompare, { defaultView: "plot" }))
    expect(compareHtml).toContain("精修样式")
  })

  test("CausalDagDrawer 支持新增自定义/未观测 U 节点、环路标红与「采用建议调整集」回调主规格", () => {
    const analysis: DagAnalysisResult = {
      valid: true,
      roles: { treat: "treatment", y: "outcome", conf: "confounder" },
      warnings: [],
      currentControlsValid: false,
      openBiasPaths: [["treat", "conf", "y"]],
      minimalAdjustmentSets: [["conf"]],
    }
    const applied: string[][] = []
    const host = renderStateful(() =>
      CausalDagDrawer({
        treatment: "treat",
        outcome: "y",
        initialVariables: ["conf"],
        availableColumns: ["conf", "region_gdp"],
        initialAnalysis: analysis,
        onAnalyze: async () => analysis,
        onApplyToSpec: (adj) => applied.push(adj),
        defaultOpen: true,
      }),
    )
    let tree = host.render()
    const uBtn = findElements(tree, (el) => el.type === "button" && textOf(el).trim() === "+ U")[0]!
    uBtn.props.onClick()
    tree = host.render()
    expect(findElements(tree, (el) => el.type === "g" && el.props["data-node-id"] === "U").length).toBe(1)

    const adoptBtn = findElements(tree, (el) => el.type === "button" && textOf(el).trim() === "采用建议调整集")[0]!
    adoptBtn.props.onClick()
    tree = host.render()
    expect(applied).toEqual([["conf"]])
    expect(textOf(tree)).toContain("已写入修改意见")
    host.unmount()

    const cycleHtml = renderToStaticMarkup(
      React.createElement(CausalDagDrawer, {
        treatment: "treat",
        outcome: "y",
        initialVariables: ["x1"],
        initialAnalysis: { valid: false, code: "DAG_HAS_CYCLE", cycleNodes: ["treat", "x1"], error: "存在环路", roles: {}, warnings: [], currentControlsValid: false, openBiasPaths: [], minimalAdjustmentSets: [] },
        onAnalyze: async () => analysis,
        defaultOpen: true,
      }),
    )
    expect(cycleHtml).toContain("环路：treat → x1")
    expect(cycleHtml).toContain('data-node-id="x1" data-danger="true"')
  })

  test("SSE 重连优先使用 lastEventId (?last=) 并在 resync 后复位；桌面提醒仅在 granted 开启；Canvas 头部含 @container 折叠与去原始哈希文案", async () => {
    // 1. SSE lastEventId + resync reset
    class MockES {
      static CLOSED = 2
      static instances: MockES[] = []
      readyState = 0
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: string; lastEventId?: string }) => void) | null = null
      onerror: (() => void) | null = null
      constructor(public url: string) { MockES.instances.push(this) }
      close() { this.readyState = 2 }
    }
    ;(globalThis as { EventSource: unknown }).EventSource = MockES
    ;(globalThis as { BroadcastChannel: unknown }).BroadcastChannel = undefined
    let hidden = false
    const docListeners = new Map<string, Set<() => void>>()
    Object.defineProperty(globalThis, "document", {
      value: {
        get hidden() { return hidden },
        hasFocus: () => true,
        addEventListener: (t: string, fn: () => void) => { (docListeners.get(t) ?? docListeners.set(t, new Set()).get(t)!).add(fn) },
        removeEventListener: (t: string, fn: () => void) => { docListeners.get(t)?.delete(fn) },
      },
      configurable: true,
    })
    Object.defineProperty(globalThis, "window", {
      value: { location: { search: "" }, addEventListener: () => {}, removeEventListener: () => {} },
      configurable: true,
    })
    const unsub = api.events("ws-sse", () => {}, () => {}, undefined, { hideDelayMs: 10 })
    const es1 = MockES.instances[0]!
    es1.onmessage?.({ data: JSON.stringify({ seq: 7, type: "files.changed" }), lastEventId: "boot9:7" })
    hidden = true
    for (const fn of docListeners.get("visibilitychange") ?? []) fn()
    await new Promise((r) => setTimeout(r, 30))
    hidden = false
    for (const fn of docListeners.get("visibilitychange") ?? []) fn()
    const es2 = MockES.instances[1]!
    expect(es2.url).toBe("/api/workspaces/ws-sse/events?last=boot9%3A7")

    // resync 复位 lastEventId
    es2.onmessage?.({ data: JSON.stringify({ seq: 0, type: "resync" }), lastEventId: "" })
    hidden = true
    for (const fn of docListeners.get("visibilitychange") ?? []) fn()
    await new Promise((r) => setTimeout(r, 30))
    hidden = false
    for (const fn of docListeners.get("visibilitychange") ?? []) fn()
    expect(MockES.instances[2]!.url).toBe("/api/workspaces/ws-sse/events")
    unsub()

    // 2. GeneralSettings 桌面提醒权限拒绝/关闭弹窗时不置 true 并给提示
    restoreGlobal("document", origDocument)
    restoreGlobal("window", origWindow)
    mockStore()
    api.settings = async () => ({ provider: "deepseek", model: "deepseek-chat", region: "default", providers: [] })
    class DeniedNotif {
      static permission: NotificationPermission = "default"
      static async requestPermission(): Promise<NotificationPermission> { return "denied" }
    }
    Object.defineProperty(globalThis, "Notification", { value: DeniedNotif, configurable: true })
    const gs = renderStateful(() => GeneralSettings())
    let gsTree = gs.render()
    const sw = findElements(gsTree, (el) => el.type === "button" && el.props.role === "switch" && el.props["aria-label"] === "桌面提醒")[0]!
    sw.props.onClick()
    await Promise.resolve()
    await Promise.resolve()
    gsTree = gs.render()
    expect(getPrefs().desktopNotify).toBe(false)
    expect(renderToStaticMarkup(gsTree)).toContain("通知权限")
    gs.unmount()

    // 3. Canvas 头部 @container 折叠与三线表 aria-label
    const canvasHtml = renderToStaticMarkup(React.createElement(Canvas, { onClose: () => {} }))
    expect(canvasHtml).toContain("@container")
    expect(canvasHtml).toContain('aria-label="论文三线表"')
    expect(canvasHtml).toContain("hidden @[420px]:inline")

    // 4. DataDictionary 隐藏裸 12 位 hex、保留 title；RuntimeMethodsSettings 去重复前缀
    const dictHtml = renderToStaticMarkup(
      React.createElement(DataDictionary, {
        workspaceId: "ws-1",
        inputName: "a.csv",
        active: true,
        defaultOpen: true,
        initialResponse: {
          schema: "killstata_data_dictionary_response",
          version: 1,
          binding: { workspaceId: "ws-1", inputName: "a.csv", inputSHA256: "a".repeat(64), confirmationSHA256: null, readSpecHash: "b".repeat(64), calculatorFingerprint: "c".repeat(64), columns: ["id"] },
          dictionary: {
            schema: "killstata_data_dictionary",
            version: 1,
            revision: 1,
            source: "user",
            updatedAt: "2026-01-01T00:00:00Z",
            binding: { workspaceId: "ws-1", inputName: "a.csv", inputSHA256: "a".repeat(64), confirmationSHA256: null, readSpecHash: "b".repeat(64), calculatorFingerprint: "c".repeat(64), columns: ["id"] },
            columns: [{ name: "id", meaning: null, unit: null, coding: null, missingRule: null, timeOrUnit: null, note: null, roles: [] }],
            relations: [{
              other: { workspaceId: "ws-1", inputName: "b.csv", inputSHA256: "deadbeef1234" + "0".repeat(52), confirmationSHA256: null, readSpecHash: "cafebabe5678" + "0".repeat(52), calculatorFingerprint: "c".repeat(64), columns: ["id"] },
              columns: ["id"],
              otherColumns: ["id"],
              meaning: "same_observation_unit",
              note: null,
            }],
          },
          issues: [],
        },
      }),
    )
    expect(dictHtml).toContain('title="文件版本 deadbeef1234 · 读法 cafebabe5678"')
    expect(dictHtml).not.toContain(">记录时的文件版本 deadbeef1234")

    api.runtimeEnvironment = async () => ({ schema: "killstata_runtime_environment", version: 1, platform: "darwin", arch: "arm64", pythonVersion: "3.11.9", pythonReady: true, corePackages: [], workspaceId: "ws-1", workspacePydeps: [], methodCatalog: [] })
    api.methodPackages = async () => []
    api.methodSelection = async () => ({ schema: "killstata_method_selection", version: 1, workspaceId: "ws-1", revision: 0, updatedAt: null, packages: [] })
    const rtHtml = renderToStaticMarkup(React.createElement(RuntimeMethodsSettings))
    expect(rtHtml).not.toContain("方法库 · ")
    expect(rtHtml).not.toContain("分析流程模板 · ")
  })

  test("CausalDagDrawer 选中第 2 组最小调整集后点击采用建议调整集仍精确回填该组而非被重置回第 1 组", async () => {
    const adopted: string[][] = []
    const twoSetsAnalysis = {
      valid: true,
      roles: { treat: "treatment" as const, y: "outcome" as const, z1: "confounder" as const, z2: "confounder" as const },
      warnings: [],
      currentControlsValid: true,
      openBiasPaths: [],
      minimalAdjustmentSets: [["z1"], ["z2"]],
    }
    const onAnalyze = mock(async () => twoSetsAnalysis)
    const view = renderStateful(() =>
      CausalDagDrawer({
        treatment: "treat",
        outcome: "y",
        initialVariables: ["z1", "z2"],
        initialControls: ["z1"],
        onAnalyze,
        onApplyToSpec: (adj) => { adopted.push(adj) },
        defaultOpen: true,
      }),
    )
    let tree = view.render()
    // 触发首次分析以展示 2 组建议调整集
    const addEdgeBtn = findElements(tree, (el) => el.type === "button" && textOf(el).includes("添加连边"))[0]!
    addEdgeBtn.props.onClick()
    await Promise.resolve()
    await Promise.resolve()
    tree = view.render()

    const set2Btn = findElements(tree, (el) => el.type === "button" && textOf(el).includes("{z2}"))[0]!
    set2Btn.props.onClick()
    await Promise.resolve()
    await Promise.resolve()
    tree = view.render()

    const adoptBtn = findElements(tree, (el) => el.type === "button" && textOf(el).includes("采用建议调整集"))[0]!
    adoptBtn.props.onClick()
    await Promise.resolve()
    expect(adopted).toEqual([["z2"]])
    view.unmount()
  })
})
