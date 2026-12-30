import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ThreadSummary, WorkspaceFiles, WorkspaceInfo } from "../../../packages/contract/src"
import { api } from "../src/api"
import { App } from "../src/App"
import {
  buildFilePreviewTarget,
  collectQuickOpenFiles,
  CommandPalette,
  CommandPaletteDialog,
} from "../src/components/CommandPalette"
import {
  consumePendingQuickOpenMode,
  dispatchQuickOpen,
  SidebarFilesPanel,
} from "../src/components/SidebarFilesPanel"
import * as prefsMod from "../src/prefs"
import * as storeMod from "../src/store"

const restores: (() => void)[] = []
const origWindow = (globalThis as { window?: unknown }).window
const origDocument = (globalThis as { document?: unknown }).document

afterEach(() => {
  consumePendingQuickOpenMode()
  for (const r of restores.splice(0)) r()
  if (origWindow === undefined) delete (globalThis as { window?: unknown }).window
  else (globalThis as { window?: unknown }).window = origWindow
  if (origDocument === undefined) delete (globalThis as { document?: unknown }).document
  else (globalThis as { document?: unknown }).document = origDocument
})

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true
  return prev.some((v, i) => !Object.is(v, next[i]))
}

function renderStateful<T>(renderFn: () => T) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: any[] = []
  let pendingEffects: { idx: number; fn: () => void | (() => void); deps?: unknown[] }[] = []
  let cursor = 0
  let idSeq = 0

  const dispatcher = {
    useId() {
      const i = cursor++
      return (cells[i] ??= `:qo-${++idSeq}:`)
    },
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
      return (cells[i] ??= { value: { current: init } }).value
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
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++
      if (!(i in cells) || depsChanged(cells[i].deps, deps)) pendingEffects.push({ idx: i, fn, deps })
    },
    useSyncExternalStore(_sub: any, snap: any) {
      cursor++
      return snap()
    },
  }

  const render = () => {
    cursor = 0
    idSeq = 0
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
    }
    return out
  }

  return {
    render,
    draw: () => renderToStaticMarkup(render() as any),
    cleanup: () => {
      for (const c of cells) {
        if (typeof c?.cleanup === "function") c.cleanup()
      }
      cells.length = 0
    },
  }
}

function collectNodes(node: any): any[] {
  if (Array.isArray(node)) return node.flatMap(collectNodes)
  if (!node || typeof node !== "object") return []
  const kids = node.props && "children" in node.props ? collectNodes(node.props.children) : []
  return [node, ...kids]
}

function installFakeDom() {
  const listeners = new Map<string, Set<(ev: Event) => void>>()
  const dispatched: Event[] = []
  ;(globalThis as { window?: unknown }).window = {
    innerWidth: 1440,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    addEventListener(type: string, fn: (ev: Event) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener(type: string, fn: (ev: Event) => void) {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent(ev: Event) {
      dispatched.push(ev)
      for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev)
      return true
    },
  }
  ;(globalThis as { document?: unknown }).document = {
    activeElement: null,
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  }
  return { listeners, dispatched }
}

function makeFiles(): WorkspaceFiles {
  return {
    sourceDir: "/Users/scholar/did-study",
    sourceFiles: [
      { path: "raw/panel_2024.dta", size: 4096, modifiedAt: 2000 },
      { path: "scripts/event_study.do", size: 1200, modifiedAt: 4500 },
      { path: "docs/appendix_notes.pdf", size: 900, modifiedAt: 9500 },
    ],
    inputs: [
      { path: "cleaned_panel.csv", size: 3000, modifiedAt: 3500 },
    ],
    outputs: [
      { path: "analysis.py", size: 2200, modifiedAt: 8000 },
      { path: "figures/event_study.png", size: 50_000, modifiedAt: 9000 },
      { path: "reports/main_table.pdf", size: 12_000, modifiedAt: 7500 },
      { path: "managed/spec.json", size: 400, modifiedAt: 9999 },
      { path: "managed\\win_spec.json", size: 400, modifiedAt: 9998 },
      { path: "ledger/decisions.json", size: 300, modifiedAt: 9997 },
      { path: "sample_flow.json", size: 250, modifiedAt: 9996 },
      { path: "data_checks.json", size: 250, modifiedAt: 9995 },
      { path: ".ks-meta/cache.json", size: 100, modifiedAt: 9994 },
      { path: "nested/.DS_Store", size: 64, modifiedAt: 9993 },
      { path: "validation_did.json", size: 120, modifiedAt: 9992 },
      { path: "model.meta.json", size: 120, modifiedAt: 9991 },
    ],
  }
}

function mockStore(patch: Record<string, unknown> = {}) {
  const ws: WorkspaceInfo = { id: "ws-1", name: "DID 实证项目", createdAt: 1000, sourceDir: "/Users/scholar/did-study" }
  const t1: ThreadSummary = { id: "t-1", title: "基准 DID 回归", updatedAt: 5000, profile: "free" }
  const state = {
    booted: true,
    bootError: undefined,
    readOnlyDemo: false,
    workspaces: [ws],
    workspaceId: "ws-1",
    threads: [t1],
    threadsByWorkspace: { "ws-1": [t1] },
    threadId: "t-1",
    archived: [],
    items: [],
    turnId: undefined,
    pending: [],
    deliveries: [],
    files: makeFiles(),
    results: [],
    runningIds: [],
    panelOpen: false,
    drawerOpen: false,
    settingsOpen: false,
    commandPaletteOpen: true,
    health: { modelConfigured: true, model: "deepseek-chat" },
    ...patch,
  }
  const spy = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(state))
  restores.push(() => spy.mockRestore())
  return state
}

function mockPrefs(patch: Partial<prefsMod.Prefs> = {}) {
  const current: prefsMod.Prefs = { ...prefsMod.DEFAULTS, language: "zh", theme: "light", ...patch }
  const useSpy = spyOn(prefsMod, "usePrefs").mockImplementation((pick: any) => pick(current))
  const getSpy = spyOn(prefsMod, "getPrefs").mockImplementation(() => current)
  restores.push(() => { useSpy.mockRestore(); getSpy.mockRestore() })
}

describe("collectQuickOpenFiles", () => {
  test("空查询收集工作目录/输入/产出文件，严格过滤内部协议与隐藏文件，并优先核心数据/脚本与最新产出", () => {
    const entries = collectQuickOpenFiles(makeFiles(), "")
    const paths = entries.map((e) => e.path)

    // 全部研究者文件均出现
    expect(paths).toContain("raw/panel_2024.dta")
    expect(paths).toContain("scripts/event_study.do")
    expect(paths).toContain("cleaned_panel.csv")
    expect(paths).toContain("analysis.py")
    expect(paths).toContain("figures/event_study.png")
    expect(paths).toContain("reports/main_table.pdf")
    expect(paths).toContain("docs/appendix_notes.pdf")

    // 严格过滤内部协议与隐藏段
    for (const internal of [
      "managed/spec.json",
      "managed\\win_spec.json",
      "ledger/decisions.json",
      "sample_flow.json",
      "data_checks.json",
      ".ks-meta/cache.json",
      "nested/.DS_Store",
      "validation_did.json",
      "model.meta.json",
    ]) {
      expect(paths).not.toContain(internal)
    }

    // 核心文件（工作目录数据/脚本 + 输入 + 最新产出）按修改时间排在普通杂项 PDF 之前
    expect(paths[0]).toBe("figures/event_study.png")
    expect(paths[1]).toBe("analysis.py")
    expect(paths.indexOf("raw/panel_2024.dta")).toBeLessThan(paths.indexOf("docs/appendix_notes.pdf"))
  })

  test("默认上限 15 个文件，且对空输入与非正上限安全返回空数组", () => {
    const many: WorkspaceFiles = {
      sourceFiles: Array.from({ length: 20 }, (_, i) => ({ path: `data/file_${i}.csv`, size: 100, modifiedAt: 1000 + i })),
      inputs: [],
      outputs: [],
    }
    expect(collectQuickOpenFiles(many, "").length).toBe(15)
    expect(collectQuickOpenFiles(null, "").length).toBe(0)
    expect(collectQuickOpenFiles(many, "", 0)).toEqual([])
  })

  test("模糊搜索跨 sourceFiles/inputs/outputs 准确命中并优先文件名精确匹配", () => {
    const files = makeFiles()

    const pyHits = collectQuickOpenFiles(files, "anlpy")
    expect(pyHits.map((e) => `${e.scope}:${e.path}`)).toEqual(["outputs:analysis.py"])

    const evHits = collectQuickOpenFiles(files, "event study")
    expect(evHits.map((e) => `${e.scope}:${e.path}`)).toEqual([
      "outputs:figures/event_study.png",
      "source:scripts/event_study.do",
    ])

    const inHits = collectQuickOpenFiles(files, "cleaned")
    expect(inHits.map((e) => `${e.scope}:${e.path}`)).toEqual(["inputs:cleaned_panel.csv"])

    // 内部文件即便精准输入也不得泄露
    expect(collectQuickOpenFiles(files, "sample_flow")).toEqual([])
    expect(collectQuickOpenFiles(files, "managed/spec")).toEqual([])
  })
})

describe("buildFilePreviewTarget", () => {
  test("正确构造 source/inputs/outputs 三种 URL，PDF 与图片自动带 ?inline=1 且编码特殊字符", () => {
    const src = buildFilePreviewTarget("ws 1", "raw/面板 2024.xlsx", "source")
    expect(src.previewScope).toBe("source")
    expect(src.url).toBe("/api/workspaces/ws%201/files/source/raw/%E9%9D%A2%E6%9D%BF%202024.xlsx?inline=1")
    expect(src.download).toBe("/api/workspaces/ws%201/files/source/raw/%E9%9D%A2%E6%9D%BF%202024.xlsx")

    const inPdf = buildFilePreviewTarget("ws-1", "问卷 说明.pdf", "inputs")
    expect(inPdf.previewScope).toBe("inputs")
    expect(inPdf.url).toBe("/api/workspaces/ws-1/files/inputs/%E9%97%AE%E5%8D%B7%20%E8%AF%B4%E6%98%8E.pdf?inline=1")
    expect(inPdf.download).toBe("/api/workspaces/ws-1/files/inputs/%E9%97%AE%E5%8D%B7%20%E8%AF%B4%E6%98%8E.pdf")

    const inCsv = buildFilePreviewTarget("ws-1", "cleaned.csv", "inputs")
    expect(inCsv.url).toBe("/api/workspaces/ws-1/files/inputs/cleaned.csv")

    const outImg = buildFilePreviewTarget("ws-1", "figures/event study.png", "outputs")
    expect(outImg.previewScope).toBe("files")
    expect(outImg.url).toBe("/api/workspaces/ws-1/files/outputs/figures%2Fevent%20study.png?inline=1")
    expect(outImg.download).toBe("/api/workspaces/ws-1/files/outputs/figures%2Fevent%20study.png")

    const outPdf = buildFilePreviewTarget("ws-1", "reports/table 1.pdf", "outputs")
    expect(outPdf.previewScope).toBe("files")
    expect(outPdf.url).toBe("/api/workspaces/ws-1/files/outputs/reports%2Ftable%201.pdf?inline=1")
    expect(outPdf.download).toBe("/api/workspaces/ws-1/files/outputs/reports%2Ftable%201.pdf")

    const outPy = buildFilePreviewTarget("ws-1", "analysis.py", "outputs")
    expect(outPy.previewScope).toBe("files")
    expect(outPy.url).toBe("/api/workspaces/ws-1/files/outputs/analysis.py")
    expect(outPy.download).toBe("/api/workspaces/ws-1/files/outputs/analysis.py")
  })
})

describe("CommandPaletteDialog 双模式与快捷键交互", () => {
  test("files 模式空态即列核心文件、高亮模糊片段、展示 Shift+Enter 提示并支持 Enter / Shift+Enter / Tab", () => {
    installFakeDom()
    mockPrefs()
    mockStore()
    const searchSpy = spyOn(api, "searchWorkspaces").mockResolvedValue({ results: [] } as any)
    const openCanvasSpy = spyOn(storeMod, "openCanvas").mockImplementation(() => {})
    const closeSpy = spyOn(storeMod, "closeCommandPalette").mockImplementation(() => {})
    const mentionSpy = spyOn(storeMod, "insertFileMention").mockImplementation(() => {})
    restores.push(() => {
      searchSpy.mockRestore()
      openCanvasSpy.mockRestore()
      closeSpy.mockRestore()
      mentionSpy.mockRestore()
    })

    const host = renderStateful(() => CommandPaletteDialog({ onOpenCreateProject: () => {}, initialMode: "files" }))
    try {
      const emptyHtml = host.draw()
      expect(emptyHtml).toContain("最近与核心文件")
      expect(emptyHtml).toContain("figures/event_study.png")
      expect(emptyHtml).toContain("analysis.py")
      expect(emptyHtml).toContain("raw/panel_2024.dta")
      expect(emptyHtml).toContain("cleaned_panel.csv")
      expect(emptyHtml).not.toContain("sample_flow.json")
      expect(emptyHtml).not.toContain("managed/spec.json")
      expect(emptyHtml).toContain("Shift+Enter")
      expect(emptyHtml).toContain("引用到对话")
      expect(emptyHtml).toContain('role="tab"')
      expect(emptyHtml).toContain("全部")
      expect(emptyHtml).toContain("文件")

      // 选中第 1 项（outputs: figures/event_study.png）按 Shift+Enter 直接 @引用到对话
      const tree1 = host.render()
      const dialog1 = collectNodes(tree1).find((n) => n.props?.role === "dialog")
      dialog1.props.onKeyDown({ key: "Enter", shiftKey: true, preventDefault() {} })
      expect(mentionSpy).toHaveBeenCalledWith("figures/event_study.png")
      expect(closeSpy).toHaveBeenCalled()
      expect(openCanvasSpy).not.toHaveBeenCalled()

      // 输入关键词过滤并高亮 <mark>，按 Enter 打开 outputs 到 delivery 页签
      const input1 = collectNodes(tree1).find((n) => n.type === "input")
      input1.props.onChange({ target: { value: "analysis" } })
      const filteredTree = host.render()
      const filteredHtml = renderToStaticMarkup(filteredTree as any)
      expect(filteredHtml).toContain("<mark")
      expect(filteredHtml).toContain("analysis.py")
      expect(filteredHtml).toContain("研究产出")

      const dialog2 = collectNodes(filteredTree).find((n) => n.props?.role === "dialog")
      dialog2.props.onKeyDown({ key: "Enter", shiftKey: false, preventDefault() {} })
      expect(openCanvasSpy).toHaveBeenCalledWith("delivery", expect.objectContaining({
        title: "analysis.py",
        previewScope: "files",
        url: "/api/workspaces/ws-1/files/outputs/analysis.py",
      }))
      // files 模式下绝不触发后端搜索
      expect(searchSpy).not.toHaveBeenCalled()

      // 按 Tab 切回 all 模式，同样能搜到 outputs 里的 analysis.py 且包含快捷指令
      dialog2.props.onKeyDown({ key: "Tab", preventDefault() {}, stopPropagation() {} })
      const allTree = host.render()
      const allHtml = renderToStaticMarkup(allTree as any)
      expect(allHtml).toContain("当前项目文件")
      expect(allHtml).toContain("analysis.py")
    } finally {
      host.cleanup()
    }
  })

  test("all 模式选中指令条目按 Shift+Enter 不误触发 insertFileMention", () => {
    installFakeDom()
    mockPrefs()
    mockStore()
    const mentionSpy = spyOn(storeMod, "insertFileMention").mockImplementation(() => {})
    const closeSpy = spyOn(storeMod, "closeCommandPalette").mockImplementation(() => {})
    restores.push(() => { mentionSpy.mockRestore(); closeSpy.mockRestore() })

    const host = renderStateful(() => CommandPaletteDialog({ onOpenCreateProject: () => {}, initialMode: "all" }))
    try {
      const dialog = collectNodes(host.render()).find((n) => n.props?.role === "dialog")
      dialog.props.onKeyDown({ key: "Enter", shiftKey: true, preventDefault() {} })
      expect(mentionSpy).not.toHaveBeenCalled()
      expect(closeSpy).not.toHaveBeenCalled()
    } finally {
      host.cleanup()
    }
  })

  test("CommandPalette 响应 ks-quick-open 事件切模式并打开，关闭后自动复位回 all 模式", () => {
    installFakeDom()
    mockPrefs()
    const state = mockStore({ commandPaletteOpen: false })
    const openSpy = spyOn(storeMod, "openCommandPalette").mockImplementation(() => { state.commandPaletteOpen = true })
    restores.push(() => openSpy.mockRestore())

    // 场景 1：已挂载后收到 ks-quick-open(files)
    const host = renderStateful(() => CommandPalette())
    try {
      expect(host.draw()).toBe("")
      window.dispatchEvent(new CustomEvent("ks-quick-open", { detail: { mode: "files" } }))
      expect(openSpy).toHaveBeenCalledTimes(1)
      const filesHtml = host.draw()
      expect(filesHtml).toContain('aria-label="极速跳转文件"')
      expect(filesHtml).toContain("最近与核心文件")

      // 关闭后重新以 ⌘K（非事件）打开，自动回到 all 模式
      state.commandPaletteOpen = false
      host.render()
      state.commandPaletteOpen = true
      const allHtml = host.draw()
      expect(allHtml).toContain('aria-label="全局搜索与快捷指令"')
      expect(allHtml).toContain("最近研究")
    } finally {
      host.cleanup()
    }

    // 场景 2：冷启动（挂载前已通过 dispatchQuickOpen("files") 触发）
    dispatchQuickOpen("files")
    state.commandPaletteOpen = true
    const coldHost = renderStateful(() => CommandPalette())
    try {
      const coldHtml = coldHost.draw()
      expect(coldHtml).toContain('aria-label="极速跳转文件"')
      expect(coldHtml).toContain("最近与核心文件")
    } finally {
      coldHost.cleanup()
    }
  })
})

describe("App ⌘P 快捷键与 SidebarFilesPanel 极速跳转入口", () => {
  test("App 全局监听 ⌘P/Ctrl+P 拦截打印并派发 ks-quick-open；demo 模式或带 Shift 时不拦截", () => {
    const { dispatched } = installFakeDom()
    mockPrefs()
    const state = mockStore({ commandPaletteOpen: false, readOnlyDemo: false })
    const openSpy = spyOn(storeMod, "openCommandPalette").mockImplementation(() => {})
    const bootSpy = spyOn(storeMod, "boot").mockResolvedValue()
    restores.push(() => { openSpy.mockRestore(); bootSpy.mockRestore() })

    const host = renderStateful(() => App())
    try {
      host.render()

      let prevented = false
      window.dispatchEvent({
        type: "keydown",
        key: "p",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        defaultPrevented: false,
        preventDefault() { prevented = true },
      } as unknown as Event)
      expect(prevented).toBe(true)
      expect(openSpy).toHaveBeenCalledTimes(1)
      expect(dispatched.some((ev) => ev.type === "ks-quick-open" && (ev as CustomEvent).detail?.mode === "files")).toBe(true)

      // Shift+⌘P 不拦截
      let shiftPrevented = false
      window.dispatchEvent({
        type: "keydown",
        key: "p",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: true,
        defaultPrevented: false,
        preventDefault() { shiftPrevented = true },
      } as unknown as Event)
      expect(shiftPrevented).toBe(false)
      expect(openSpy).toHaveBeenCalledTimes(1)

      // demo 模式下按 ⌘P 不拦截
      state.readOnlyDemo = true
      host.render()
      let demoPrevented = false
      window.dispatchEvent({
        type: "keydown",
        key: "p",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        defaultPrevented: false,
        preventDefault() { demoPrevented = true },
      } as unknown as Event)
      expect(demoPrevented).toBe(false)
      expect(openSpy).toHaveBeenCalledTimes(1)
    } finally {
      host.cleanup()
    }
  })

  test("SidebarFilesPanel 渲染极速跳转文件按钮并触发 ks-quick-open + openCommandPalette", () => {
    const { dispatched } = installFakeDom()
    mockStore({ readOnlyDemo: false })
    const openSpy = spyOn(storeMod, "openCommandPalette").mockImplementation(() => {})
    restores.push(() => openSpy.mockRestore())

    let picked = 0
    const host = renderStateful(() => SidebarFilesPanel({ onPick: () => { picked++ } }))
    try {
      const tree = host.render()
      const btn = collectNodes(tree).find((n) => n.type === "button" && n.props["aria-label"] === "极速跳转文件")
      expect(btn).toBeDefined()
      expect(String(btn.props.title)).toContain("极速跳转文件")
      btn.props.onClick()
      expect(picked).toBe(1)
      expect(openSpy).toHaveBeenCalledTimes(1)
      expect(dispatched.some((ev) => ev.type === "ks-quick-open" && (ev as CustomEvent).detail?.mode === "files")).toBe(true)
    } finally {
      host.cleanup()
    }

    // demo 只读模式不展示极速跳转按钮
    const demoHtml = renderToStaticMarkup(createElement(SidebarFilesPanel, {
      staticPreview: { workspaceId: "ws-demo", files: makeFiles(), demo: true },
    }))
    expect(demoHtml).not.toContain('aria-label="极速跳转文件"')
  })
})
