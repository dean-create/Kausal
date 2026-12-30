import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ThreadSummary, WorkspaceFiles, WorkspaceInfo } from "../../../packages/contract/src"
import { App, CANVAS_WIDTH_MAX, CANVAS_WIDTH_MIN, clampCanvasWidth, ModeBadge } from "../src/App"
import { CommandPalette, CommandPaletteDialog, buildFilePreviewTarget, fuzzyMatchPath } from "../src/components/CommandPalette"
import { WorkspaceChip } from "../src/components/HomeChips"
import { NoticeBar } from "../src/components/Items"
import { CreateProjectDialog } from "../src/components/LocalImport"
import { SettingsDialog, SettingsShell } from "../src/components/Settings"
import { Sidebar } from "../src/components/Sidebar"
import { Thread } from "../src/components/Thread"
import * as prefsMod from "../src/prefs"
import * as storeMod from "../src/store"

const restores: (() => void)[] = []

afterEach(() => {
  for (const r of restores.splice(0)) r()
})

function mockPrefs(patch: Partial<prefsMod.Prefs> = {}) {
  let current: prefsMod.Prefs = { ...prefsMod.DEFAULTS, ...patch }
  const useSpy = spyOn(prefsMod, "usePrefs").mockImplementation((pick: any) => pick(current))
  const getSpy = spyOn(prefsMod, "getPrefs").mockImplementation(() => current)
  const setSpy = spyOn(prefsMod, "setPrefs").mockImplementation((next: Partial<prefsMod.Prefs>) => {
    current = { ...current, ...next }
  })
  restores.push(() => {
    useSpy.mockRestore()
    getSpy.mockRestore()
    setSpy.mockRestore()
  })
  return {
    get: () => current,
    setSpy,
  }
}

function makeBaseState(patch: Record<string, unknown> = {}) {
  const ws1: WorkspaceInfo = { id: "ws-1", name: "贸易冲击项目", createdAt: 1000, sourceDir: "/Users/demo/trade-data" }
  const ws2: WorkspaceInfo = { id: "ws-2", name: "绿色金融项目", createdAt: 2000 }
  const t1: ThreadSummary = { id: "t-1", title: "基准 DID 回归", updatedAt: 3000, profile: "free" }
  const t2: ThreadSummary = { id: "t-2", title: "严格受管主规格", updatedAt: 2500, profile: "managed" }
  const t3: ThreadSummary = { id: "t-3", title: "绿债机制检验", updatedAt: 4000, profile: "free" }
  const files: WorkspaceFiles = {
    sourceDir: "/Users/demo/trade-data",
    sourceFiles: [
      { path: "raw/panel_2024.xlsx", size: 2048, modifiedAt: 1000 },
      { path: "docs/codebook.pdf", size: 1024, modifiedAt: 1000 },
    ],
    inputs: [
      { path: "cleaned_did.csv", size: 4096, modifiedAt: 1000 },
    ],
    outputs: [],
  }
  return {
    readOnlyDemo: false,
    usage: { epoch: 0, byThread: {} },
    booted: true,
    bootError: undefined,
    health: { modelConfigured: true, model: "deepseek-chat" },
    workspaces: [ws1, ws2],
    workspaceId: "ws-1",
    threads: [t1, t2],
    threadsByWorkspace: { "ws-1": [t1, t2], "ws-2": [t3] },
    threadId: "t-1",
    archived: [],
    items: [],
    turnId: undefined,
    pending: [],
    deliveries: [],
    files,
    filesGeneration: 0,
    reportLists: { epoch: 0, byThread: {} },
    dictionaryResources: {},
    dictionaryProposalGenerations: {},
    connected: true,
    settingsOpen: false,
    commandPaletteOpen: false,
    projectPromptSeq: 0,
    loadingThread: false,
    undelivered: [],
    plans: {},
    decisions: {},
    runningIds: [],
    uploading: [],
    panelOpen: false,
    drawerOpen: false,
    canvasTab: "delivery" as const,
    results: [],
    ledger: {},
    compare: [],
    planMode: false,
    pendingThreadProfile: "free" as const,
    stopped: [],
    queued: {},
    composerImages: [],
    dataQualityGate: null,
    pendingValidators: [],
    dynamicHarness: null,
    runningMonteCarloIds: [],
    switchingModelThreadIds: [],
    turnTelemetry: {},
    ...patch,
  }
}

function mockStore(patch: Record<string, unknown> = {}) {
  const state = makeBaseState(patch)
  const spy = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(state))
  restores.push(() => spy.mockRestore())
  return state
}

function renderStateful<T>(renderFn: () => T) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: any[] = []
  let cursor = 0
  let idSeq = 0
  const dispatcher = {
    useId() {
      const i = cursor++
      return (cells[i] ??= `:sn-${++idSeq}:`)
    },
    useState(init: any) {
      const i = cursor++
      if (!(i in cells)) cells[i] = { value: typeof init === "function" ? init() : init }
      return [cells[i].value, (v: any) => { cells[i].value = typeof v === "function" ? v(cells[i].value) : v }]
    },
    useRef(init: any) {
      const i = cursor++
      return (cells[i] ??= { value: { current: init } }).value
    },
    useMemo(fn: () => any, deps: any[]) {
      const i = cursor++
      const prev = cells[i]
      if (!prev || !deps || prev.deps.length !== deps.length || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))) {
        cells[i] = { value: fn(), deps }
      }
      return cells[i].value
    },
    useEffect() {
      cursor++
    },
    useLayoutEffect() {
      cursor++
    },
    useSyncExternalStore(_sub: any, snap: any) {
      cursor++
      return snap()
    },
  }
  const tree = () => {
    cursor = 0
    idSeq = 0
    const prevH = internal.H
    internal.H = dispatcher
    try {
      return renderFn()
    } finally {
      internal.H = prevH
    }
  }
  return {
    tree,
    draw: () => renderToStaticMarkup(tree() as any),
  }
}

function collectNodes(node: any): any[] {
  if (Array.isArray(node)) return node.flatMap(collectNodes)
  if (!node || typeof node !== "object") return []
  const kids = node.props && "children" in node.props ? collectNodes(node.props.children) : []
  return [node, ...kids]
}

function textOf(node: any): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(textOf).join("")
  if (!node || typeof node !== "object") return ""
  return textOf(node.props?.children)
}

describe("Sidebar v2", () => {
  test("renders lightweight 新建研究, stacked collapsible 项目 and 最近 sections, and theme toggle", () => {
    const prefs = mockPrefs({ theme: "light", language: "zh" })
    mockStore()
    const loadSpy = spyOn(storeMod, "loadAllWorkspaceThreads").mockResolvedValue()
    const openWsSpy = spyOn(storeMod, "openWorkspace").mockResolvedValue(true)
    restores.push(() => { loadSpy.mockRestore(); openWsSpy.mockRestore() })

    const view = renderStateful(() => Sidebar({}))
    const initialTree = view.tree()
    const initialHtml = renderToStaticMarkup(initialTree as any)

    expect(initialHtml).toContain("新建研究")
    expect(initialHtml).not.toContain(">研究约定<")
    expect(initialHtml).not.toContain('aria-label="创建项目"')
    expect(initialHtml).toContain('aria-label="搜索研究"')
    expect(initialHtml).toContain('aria-label="视图选项"')
    expect(initialHtml).toContain('aria-label="新建项目"')
    expect(initialHtml).toContain('aria-label="模型设置"')
    expect(initialHtml).toContain('aria-label="切换外观主题"')
    expect(initialHtml).toContain("/Users/demo/trade-data")
    expect(initialHtml).not.toContain("只读目录：")
    expect(initialHtml).toContain('aria-label="项目"')
    expect(initialHtml).toContain('aria-label="最近研究"')

    const nodes = collectNodes(initialTree)
    const recentBtn = nodes.find((n) => n.type === "button" && textOf(n).includes("最近") && n.props["aria-expanded"] === false)
    expect(recentBtn).toBeDefined()
    recentBtn.props.onClick()
    expect(loadSpy).toHaveBeenCalledTimes(1)

    const recentTree = view.tree()
    const recentHtml = renderToStaticMarkup(recentTree as any)
    // t-3 (updatedAt 4000, ws-2) appears before t-1 (3000, ws-1) in 最近 section
    expect(recentHtml.indexOf("绿债机制检验")).toBeLessThan(recentHtml.lastIndexOf("基准 DID 回归"))
    expect(recentHtml).toContain("绿色金融项目")

    const crossWsBtn = collectNodes(recentTree).find((n) => n.type === "button" && textOf(n).includes("绿债机制检验"))
    expect(crossWsBtn).toBeDefined()
    crossWsBtn.props.onClick()
    expect(openWsSpy).toHaveBeenCalledWith("ws-2", { threadId: "t-3" })

    const clickTheme = () => {
      const btn = collectNodes(view.tree()).find((n) => n.type === "button" && n.props["aria-label"] === "切换外观主题")
      expect(btn).toBeDefined()
      btn.props.onClick()
    }
    clickTheme()
    expect(prefs.get().theme).toBe("dark")
    clickTheme()
    expect(prefs.get().theme).toBe("system")
    clickTheme()
    expect(prefs.get().theme).toBe("light")
  })
})

describe("Phase 2 UX: structured notices, no RunBar, and 0-project Codex flow", () => {
  test("NoticeBar renders structured 402 & network restored cards with targeted actions", () => {
    const html402 = renderToStaticMarkup(
      createElement(NoticeBar, {
        level: "error",
        message: "DeepSeek 账户余额不足。",
        meta: { category: "insufficient_balance", title: "DeepSeek 账户余额不足", detail: "请切换其他可用模型或更换密钥。", providerName: "DeepSeek", retryable: false },
        action: { label: "切换模型", run: () => {} },
        secondaryAction: { label: "模型设置", run: () => {} },
        onClose: () => {},
      }),
    )
    expect(html402).toContain("DeepSeek 账户余额不足")
    expect(html402).toContain("切换模型")
    expect(html402).toContain("模型设置")

    const htmlNet = renderToStaticMarkup(
      createElement(NoticeBar, {
        level: "error",
        message: "无法连接模型服务。",
        meta: { category: "network_unreachable", title: "无法连接模型服务（网络或代理异常）", detail: "请检查网络。", retryable: true },
        networkRestored: true,
        action: { label: "重试", run: () => {} },
        onClose: () => {},
      }),
    )
    expect(htmlNet).toContain("网络已恢复")
    expect(htmlNet).toContain("重试")
  })

  test("Thread running state shows only inline 正在思考 without duplicate 正在研究 RunBar", () => {
    mockPrefs({ language: "zh" })
    mockStore({
      turnId: "turn-1",
      items: [{ id: "u-1", type: "userMessage", turnId: "turn-1", content: [{ type: "text", text: "你好" }] }],
    })
    const html = renderToStaticMarkup(createElement(Thread))
    expect(html).toContain("正在思考")
    expect(html).not.toContain("正在研究")
  })

  test("0-project home renders 选择项目 chip and unified CreateProjectDialog without 默认项目", () => {
    mockPrefs({ language: "zh" })
    mockStore({ workspaces: [], workspaceId: undefined, threadId: undefined, threads: [], items: [] })
    const chipHtml = renderToStaticMarkup(createElement(WorkspaceChip))
    expect(chipHtml).toContain("选择项目")
    expect(chipHtml).not.toContain("默认项目")

    const homeHtml = renderToStaticMarkup(createElement(Thread))
    expect(homeHtml).toContain("今天研究什么？")
    expect(homeHtml).toContain("选择项目")
    expect(homeHtml).not.toContain("还没有研究项目")

    const dlgHtml = renderToStaticMarkup(createElement(CreateProjectDialog, { onClose: () => {} }))
    expect(dlgHtml).toContain("创建项目")
    expect(dlgHtml).toContain('aria-label="项目名称"')
    expect(dlgHtml).toContain("源文件夹")
    expect(dlgHtml).toContain("在此电脑上添加文件夹")
    expect(dlgHtml).not.toContain("新建空白项目")
  })
})

describe("App header & resizable canvas", () => {
  test("ModeBadge stays hidden in single-workflow header", () => {
    mockStore({ threadId: "t-1" })
    expect(renderToStaticMarkup(createElement(ModeBadge))).toBe("")

    mockStore({ threadId: "t-2" })
    expect(renderToStaticMarkup(createElement(ModeBadge))).toBe("")
  })

  test("clampCanvasWidth enforces [340, min(68vw, 920)] bounds", () => {
    expect(clampCanvasWidth(200, 1440)).toBe(CANVAS_WIDTH_MIN)
    expect(clampCanvasWidth(500, 1440)).toBe(500)
    expect(clampCanvasWidth(1200, 1440)).toBe(CANVAS_WIDTH_MAX)
    expect(clampCanvasWidth(900, 1000)).toBe(680)
  })

  test("App renders breadcrumb when threadId exists and resize separator when panelOpen", () => {
    const prevMatchMedia = globalThis.window?.matchMedia
    const prevWindow = globalThis.window
    if (!globalThis.window) {
      ;(globalThis as any).window = {
        innerWidth: 1440,
        matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
      }
      restores.push(() => { (globalThis as any).window = prevWindow })
    } else {
      ;(globalThis.window as any).matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
      restores.push(() => { (globalThis.window as any).matchMedia = prevMatchMedia })
    }

    mockPrefs({ language: "zh" })
    mockStore({ threadId: "t-1", panelOpen: true })
    const html = renderToStaticMarkup(createElement(App))
    expect(html).toContain("贸易冲击项目")
    expect(html).toContain("基准 DID 回归")
    expect(html).not.toContain("标准模式")
    expect(html).toContain('role="separator"')
    expect(html).toContain('aria-orientation="vertical"')
    expect(html).toContain('aria-label="调整工作台宽度"')
  })
})

describe("CommandPalette", () => {
  test("fuzzyMatchPath and buildFilePreviewTarget handle source and inputs", () => {
    expect(fuzzyMatchPath("raw/panel_2024.xlsx", "panel 2024")).toBe(true)
    expect(fuzzyMatchPath("raw/panel_2024.xlsx", "rp24")).toBe(true)
    expect(fuzzyMatchPath("raw/panel_2024.xlsx", "zzz")).toBe(false)

    const srcTarget = buildFilePreviewTarget("ws-1", "raw/panel_2024.xlsx", "source")
    expect(srcTarget.previewScope).toBe("source")
    expect(srcTarget.url).toContain("/files/source/raw/panel_2024.xlsx?inline=1")

    const pdfTarget = buildFilePreviewTarget("ws-1", "paper.pdf", "inputs")
    expect(pdfTarget.previewScope).toBe("inputs")
    expect(pdfTarget.url).toContain("/files/inputs/paper.pdf?inline=1")
    expect(pdfTarget.download).not.toContain("inline=1")
  })

  test("empty query lists recent research + 5 quick commands; non-empty matches files and supports keyboard selection", () => {
    mockPrefs({ language: "zh", theme: "light" })
    mockStore({ commandPaletteOpen: true })
    const openCanvasSpy = spyOn(storeMod, "openCanvas").mockImplementation(() => {})
    const closeSpy = spyOn(storeMod, "closeCommandPalette").mockImplementation(() => {})
    const openSettingsTabSpy = spyOn(storeMod, "openSettingsTab").mockImplementation(() => {})
    restores.push(() => {
      openCanvasSpy.mockRestore()
      closeSpy.mockRestore()
      openSettingsTabSpy.mockRestore()
    })

    const view = renderStateful(() => CommandPaletteDialog({ onOpenCreateProject: () => {} }))
    const emptyTree = view.tree()
    const emptyHtml = renderToStaticMarkup(createElement(CommandPalette))
    expect(emptyHtml).toContain('role="dialog"')
    expect(emptyHtml).toContain('aria-label="全局搜索与快捷指令"')
    expect(emptyHtml).toContain('type="search"')
    expect(emptyHtml).toContain('aria-label="搜索研究、文件或指令"')
    expect(emptyHtml).toContain("绿债机制检验")
    expect(emptyHtml).toContain("新建研究")
    expect(emptyHtml).toContain("创建项目")
    expect(emptyHtml).toContain("打开交付与文件")
    expect(emptyHtml).toContain("期刊排版设置")
    expect(emptyHtml).toContain("切换外观主题")

    // Type a file query and press Enter
    const input = collectNodes(emptyTree).find((n) => n.type === "input")
    expect(input).toBeDefined()
    input.props.onChange({ target: { value: "panel_2024" } })

    const filteredTree = view.tree()
    const filteredHtml = renderToStaticMarkup(filteredTree as any)
    expect(filteredHtml).toContain("raw/panel_2024.xlsx")

    const filteredDialog = collectNodes(filteredTree).find((n) => n.props?.role === "dialog")
    filteredDialog.props.onKeyDown({ key: "Enter", preventDefault() {} })
    expect(closeSpy).toHaveBeenCalled()
    expect(openCanvasSpy).toHaveBeenCalledWith("data", expect.objectContaining({
      title: "raw/panel_2024.xlsx",
      previewScope: "source",
      workspaceId: "ws-1",
    }))

    const input2 = collectNodes(filteredTree).find((n) => n.type === "input")
    input2.props.onChange({ target: { value: "期刊排版" } })
    const cmdTree = view.tree()
    const cmdDialog = collectNodes(cmdTree).find((n) => n.props?.role === "dialog")
    cmdDialog.props.onKeyDown({ key: "Enter", preventDefault() {} })
    expect(openSettingsTabSpy).toHaveBeenCalledWith("typography")

    // Test ArrowDown / ArrowUp keyboard selection on empty query (recent threads + commands)
    const input3 = collectNodes(cmdTree).find((n) => n.type === "input")
    input3.props.onChange({ target: { value: "" } })
    const backToEmptyTree = view.tree()
    const d1 = collectNodes(backToEmptyTree).find((n) => n.props?.role === "dialog")
    d1.props.onKeyDown({ key: "ArrowDown", preventDefault() {} })
    const afterDown = view.tree()
    const optsAfterDown = collectNodes(afterDown).filter((n) => n.props?.role === "option")
    expect(optsAfterDown[1]?.props["aria-selected"]).toBe(true)

    const d2 = collectNodes(afterDown).find((n) => n.props?.role === "dialog")
    d2.props.onKeyDown({ key: "ArrowUp", preventDefault() {} })
    const afterUp = view.tree()
    const optsAfterUp = collectNodes(afterUp).filter((n) => n.props?.role === "option")
    expect(optsAfterUp[0]?.props["aria-selected"]).toBe(true)
  })
})

describe("Settings full-viewport 9-tab shell", () => {
  test("renders grouped navigation tabs, back button, and updates dialog aria-label per tab", () => {
    const cases: [prefsMod.SettingsTab, string][] = [
      ["general", "通用设置"],
      ["model", "模型设置"],
      ["environment", "环境设置"],
      ["typography", "期刊排版设置"],
      ["projects", "项目与数据设置"],
      ["runtime", "方法与模板设置"],
    ]

    for (const [tab, expectedLabel] of cases) {
      mockPrefs({ language: "zh", settingsTab: tab })
      mockStore({ settingsOpen: true })
      const html = renderToStaticMarkup(createElement(SettingsDialog))
      expect(html).toContain("fixed inset-0 z-50")
      expect(html).toContain('role="dialog"')
      expect(html).toContain(`aria-label="${expectedLabel}"`)
      expect(html).toContain("返回研究")
      expect(html).toContain('aria-label="设置分类"')
      expect(html).toContain(">通用<")
      expect(html).toContain(">模型<")
      expect(html).toContain(">环境<")
      expect(html).toContain(">期刊排版<")
      expect(html).toContain(">项目与数据<")
      expect(html).toContain(">方法与模板<")
    }
  })

  test("clicking 返回研究 calls closeSettings", () => {
    mockPrefs({ language: "zh", settingsTab: "typography" })
    mockStore({ settingsOpen: true })
    const closeSpy = spyOn(storeMod, "closeSettings").mockImplementation(() => {})
    restores.push(() => closeSpy.mockRestore())

    const view = renderStateful(() => SettingsShell())
    const tree = view.tree()
    const backBtn = collectNodes(tree).find((n) => n.type === "button" && textOf(n).includes("返回研究"))
    expect(backBtn).toBeDefined()
    backBtn.props.onClick()
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })
})
