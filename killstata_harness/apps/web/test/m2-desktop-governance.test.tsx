import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { WorkspaceFiles, WorkspaceInfo } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"
import { EngineRecoveryBanner, EngineRecoveryBannerGalleryPreview } from "../src/components/EngineRecoveryBanner"
import { NetworkMirrorCard, NetworkMirrorCardGalleryPreview } from "../src/components/NetworkMirrorCard"
import { Sidebar } from "../src/components/Sidebar"
import {
  dispatchSidebarTab,
  SidebarFilesPanel,
  SidebarFilesPanelGalleryPreview,
  SidebarModeTabs,
} from "../src/components/SidebarFilesPanel"
import { StorageGovernanceCard, StorageGovernanceCardGalleryPreview } from "../src/components/StorageGovernanceCard"
import { handleDesktopPathDrop } from "../src/lib/desktop-actions"
import {
  getDesktopEngineHealth,
  onDesktopEvent,
  restartDesktopGateway,
} from "../src/lib/desktop-bridge"
import {
  type NetworkConfigView,
  runtimeGovernanceApi,
  type StorageBreakdownView,
} from "../src/lib/runtime-governance-api"
import * as prefsMod from "../src/prefs"
import * as storeMod from "../src/store"

const savedApi = { ...api }
const savedGovApi = { ...runtimeGovernanceApi }
const origWindow = (globalThis as { window?: unknown }).window
const origDocument = (globalThis as { document?: unknown }).document
const origFetch = globalThis.fetch
const restores: (() => void)[] = []

afterEach(() => {
  Object.assign(api, savedApi)
  Object.assign(runtimeGovernanceApi, savedGovApi)
  setDemoReadOnly(false)
  if (origWindow === undefined) delete (globalThis as { window?: unknown }).window
  else (globalThis as { window?: unknown }).window = origWindow
  if (origDocument === undefined) delete (globalThis as { document?: unknown }).document
  else (globalThis as { document?: unknown }).document = origDocument
  globalThis.fetch = origFetch
  for (const r of restores.splice(0)) r()
})

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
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
      return (cells[i] ??= `:m2-${++idSeq}:`)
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
  if (typeof node.type === "function" && (node.type.name === "TreeList" || node.type.name === "FileRow")) {
    return [node, ...collectNodes(node.type(node.props))]
  }
  const kids = node.props && "children" in node.props ? collectNodes(node.props.children) : []
  return [node, ...kids]
}

function textOf(node: any): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(textOf).join("")
  if (node && typeof node === "object" && node.props && "children" in node.props) return textOf(node.props.children)
  return ""
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

function mockStore(patch: Record<string, unknown> = {}) {
  const ws: WorkspaceInfo = { id: "ws-1", name: "DID 实证项目", createdAt: 1000, sourceDir: "/Users/scholar/did-project" }
  const files: WorkspaceFiles = {
    sourceDir: "/Users/scholar/did-project",
    sourceFiles: [
      { path: "raw/panel.dta", size: 2048, modifiedAt: 1000 },
      { path: "scripts/baseline.do", size: 512, modifiedAt: 1000 },
    ],
    inputs: [{ path: "cleaned.csv", size: 1024, modifiedAt: 2000 }],
    outputs: [
      { path: "table1.docx", size: 4096, modifiedAt: 3000 },
      { path: "analysis.py", size: 1500, modifiedAt: 2900 },
      { path: "sample_flow.json", size: 200, modifiedAt: 2800 },
      { path: "managed/internal.json", size: 100, modifiedAt: 2700 },
    ],
  }
  const state = {
    readOnlyDemo: false,
    workspaces: [ws],
    workspaceId: "ws-1",
    threads: [{ id: "t-1", title: "基准回归", updatedAt: 3000, profile: "free" }],
    threadsByWorkspace: { "ws-1": [{ id: "t-1", title: "基准回归", updatedAt: 3000, profile: "free" }] },
    threadId: "t-1",
    archived: [],
    health: { modelConfigured: true, model: "deepseek-chat" },
    pinnedThreads: {},
    pinnedWorkspaces: [],
    runningIds: [],
    pending: [],
    files,
    ...patch,
  }
  const spy = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(state))
  restores.push(() => spy.mockRestore())
  return state
}

const SAMPLE_NET: NetworkConfigView = {
  schema: "killstata_network_config",
  version: 1,
  proxyMode: "system",
  httpProxy: null,
  hasProxyAuth: false,
  noProxy: "127.0.0.1,localhost,::1",
  pypiMirror: "auto",
  customPypiIndexUrl: null,
  effectivePypiUrls: ["https://pypi.tuna.tsinghua.edu.cn/simple", "https://pypi.org/simple"],
}

const SAMPLE_STORAGE: StorageBreakdownView = {
  schema: "killstata_storage_breakdown",
  version: 1,
  dataDir: "/Users/scholar/.kausal",
  runtimeDir: "/Users/scholar/.kausal/runtime",
  totalBytes: 1_500_000_000,
  reclaimableBytes: 350_000_000,
  pythonVenvBytes: 750_000_000,
  downloadCacheBytes: 200_000_000,
  workspaceCacheBytes: 100_000_000,
  workspacesDataBytes: 400_000_000,
  trashBytes: 50_000_000,
  measuredAt: 1700000000000,
}

describe("侧栏「研究 | 文件」（⌘1/⌘2）与实时文件树", () => {
  test("SidebarModeTabs 支持点击与键盘切换，Sidebar 响应 ks-sidebar-tab 切到文件树", () => {
    const prefsSpy = spyOn(prefsMod, "usePrefs").mockImplementation((sel: any) => sel({ ...prefsMod.DEFAULTS, language: "zh" }))
    restores.push(() => prefsSpy.mockRestore())

    // 独立验证 SidebarModeTabs 键盘切换
    const changes: string[] = []
    const tabsTree = renderStateful(() => SidebarModeTabs({ mode: "research", onChange: (m) => changes.push(m) }))
    const tabBtns = collectNodes(tabsTree.render()).filter((n) => n.props?.role === "tab")
    expect(tabBtns.length).toBe(2)
    expect(tabBtns[0].props["aria-selected"]).toBe(true)
    expect(tabBtns[1].props["aria-selected"]).toBe(false)
    tabBtns[0].props.onKeyDown({ key: "ArrowRight", preventDefault() {} }, 0)
    tabBtns[1].props.onKeyDown({ key: "Home", preventDefault() {} }, 1)
    expect(changes).toEqual(["files", "research"])
    tabsTree.cleanup()

    // 验证 Sidebar 默认处于研究视图，监听 ks-sidebar-tab 切至文件视图再切回
    const listeners = new Map<string, Set<(ev: Event) => void>>()
    ;(globalThis as { window?: unknown }).window = {
      addEventListener(type: string, fn: (ev: Event) => void) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener(type: string, fn: (ev: Event) => void) {
        listeners.get(type)?.delete(fn)
      },
      dispatchEvent(ev: Event) {
        for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev)
        return true
      },
    }
    mockStore()

    const sb = renderStateful(() => Sidebar({}))
    try {
      const researchHtml = sb.draw()
      expect(researchHtml).toContain('role="tablist"')
      expect(researchHtml).toContain("新建研究")
      expect(researchHtml).toContain("基准回归")

      dispatchSidebarTab("files")
      const filesHtml = sb.draw()
      expect(filesHtml).toContain("实时同步")
      expect(filesHtml).toContain("/Users/scholar/did-project")
      expect(filesHtml).toContain("panel.dta")
      expect(filesHtml).not.toContain("新建研究")

      dispatchSidebarTab("research")
      expect(sb.draw()).toContain("新建研究")
    } finally {
      sb.cleanup()
    }
  })

  test("SidebarFilesPanel 支持分组折叠、过滤、画布预览、@引用、安全外部打开过滤与空态引导", () => {
    mockStore()
    const openCanvasSpy = spyOn(storeMod, "openCanvas").mockImplementation(() => {})
    const mentionSpy = spyOn(storeMod, "insertFileMention").mockImplementation(() => {})
    restores.push(() => { openCanvasSpy.mockRestore(); mentionSpy.mockRestore() })

    const host = renderStateful(() => SidebarFilesPanel({}))
    try {
      const html = host.draw()
      expect(html).toContain("实时同步")
      expect(html).toContain("本地目录")
      expect(html).toContain("已载入数据")
      expect(html).toContain("研究产物")
      expect(html).toContain("panel.dta")
      expect(html).toContain("baseline.do")
      expect(html).toContain("cleaned.csv")
      expect(html).toContain("table1.docx")
      expect(html).toContain("analysis.py")
      // 内部协议文件自动过滤
      expect(html).not.toContain("sample_flow.json")
      expect(html).not.toContain("managed/internal.json")
      // 安全格式有「用默认软件打开」，.do/.py 脚本自动隐藏「用默认软件打开」但保留显示定位
      expect(html).toContain("用默认软件打开 raw/panel.dta")
      expect(html).toContain("用默认软件打开 table1.docx")
      expect(html).not.toContain("用默认软件打开 scripts/baseline.do")
      expect(html).not.toContain("用默认软件打开 analysis.py")
      expect(html).toContain("显示 scripts/baseline.do")
      expect(html).toContain("显示 analysis.py")

      // 点击文件触发画布预览，点击 @引用 触发 insertFileMention
      const nodes = collectNodes(host.render())
      const dtaBtn = nodes.find((n) => n.type === "button" && n.props.title === "raw/panel.dta")
      expect(dtaBtn).toBeDefined()
      dtaBtn.props.onClick()
      expect(openCanvasSpy).toHaveBeenCalledWith("data", expect.objectContaining({
        title: "raw/panel.dta",
        previewScope: "source",
        workspaceId: "ws-1",
      }))

      const outBtn = nodes.find((n) => n.type === "button" && n.props.title === "table1.docx")
      outBtn.props.onClick()
      expect(openCanvasSpy).toHaveBeenCalledWith("delivery", expect.objectContaining({
        title: "table1.docx",
        previewScope: "files",
      }))

      const mentionBtn = nodes.find((n) => n.type === "button" && n.props["aria-label"] === "引用 raw/panel.dta")
      mentionBtn.props.onClick()
      expect(mentionSpy).toHaveBeenCalledWith("raw/panel.dta")

      // 搜索过滤与无匹配提示
      const filterInput = nodes.find((n) => n.type === "input" && n.props["aria-label"] === "筛选文件")
      filterInput.props.onChange({ target: { value: "baseline" } })
      const filteredHtml = host.draw()
      expect(filteredHtml).toContain("baseline.do")
      expect(filteredHtml).not.toContain("panel.dta")

      const filterInput2 = collectNodes(host.render()).find((n) => n.type === "input" && n.props["aria-label"] === "筛选文件")
      filterInput2.props.onChange({ target: { value: "no-such-file-xyz" } })
      expect(host.draw()).toContain("没有匹配的文件")
    } finally {
      host.cleanup()
    }

    // 空态引导「打开本地文件夹」
    mockStore({ workspaceId: undefined, files: { inputs: [], outputs: [] } })
    let openFolderCalls = 0
    const emptyHost = renderStateful(() => SidebarFilesPanel({ onOpenFolder: () => { openFolderCalls++ } }))
    try {
      const emptyTree = emptyHost.render()
      expect(renderToStaticMarkup(emptyTree as any)).toContain("打开本地文件夹")
      const openBtn = collectNodes(emptyTree).find((n) => n.type === "button" && textOf(n).includes("打开本地文件夹"))
      openBtn.props.onClick()
      expect(openFolderCalls).toBe(1)
    } finally {
      emptyHost.cleanup()
    }
  })
})

describe("NetworkMirrorCard 网络代理与 PyPI 镜像卡片", () => {
  test("切换代理模式/自定义镜像、拒绝非法地址并保存有效配置", async () => {
    mockStore()
    runtimeGovernanceApi.getNetwork = async () => ({
      ...SAMPLE_NET,
      proxyMode: "custom",
      httpProxy: "http://***@127.0.0.1:7890",
      hasProxyAuth: true,
    })
    const savedBodies: unknown[] = []
    runtimeGovernanceApi.saveNetwork = async (body) => {
      savedBodies.push(body)
      return {
        ...SAMPLE_NET,
        proxyMode: body.proxyMode ?? "system",
        httpProxy: body.httpProxy ?? null,
        hasProxyAuth: false,
        noProxy: body.noProxy ?? "127.0.0.1,localhost,::1",
        pypiMirror: body.pypiMirror ?? "auto",
        customPypiIndexUrl: body.customPypiIndexUrl ?? null,
      }
    }

    const host = renderStateful(() => NetworkMirrorCard())
    try {
      host.render()
      await flush()
      const initHtml = host.draw()
      expect(initHtml).toContain("网络与镜像")
      expect(initHtml).toContain("已保存凭据（脱敏显示）")
      expect(initHtml).not.toContain("本机回环始终直连")
      expect(initHtml).toContain("自动优选（清华→官方）")

      // 输入非法协议代理，确认校验拦截且不发起 saveNetwork
      let nodes = collectNodes(host.render())
      const proxyInput = nodes.find((n) => n.type === "input" && n.props["aria-label"] === "自定义代理地址")
      proxyInput.props.onChange({ target: { value: "javascript:alert(1)" } })
      nodes = collectNodes(host.render())
      const form = nodes.find((n) => n.type === "form")
      await form.props.onSubmit({ preventDefault() {} })
      await flush()
      expect(savedBodies.length).toBe(0)
      expect(host.draw()).toContain("代理地址仅支持 http、https 或 socks5 协议")

      // 切换直连 + 自定义 PyPI 镜像，空地址先拦截再填有效地址保存
      nodes = collectNodes(host.render())
      const directBtn = nodes.find((n) => n.type === "button" && n.props.role === "radio" && textOf(n).trim() === "直连")
      directBtn.props.onClick()
      nodes = collectNodes(host.render())
      const mirrorSel = nodes.find((n) => n.type === "select" && n.props["aria-label"] === "PyPI 镜像源")
      mirrorSel.props.onChange({ target: { value: "custom" } })
      nodes = collectNodes(host.render())
      await nodes.find((n) => n.type === "form").props.onSubmit({ preventDefault() {} })
      await flush()
      expect(savedBodies.length).toBe(0)
      expect(host.draw()).toContain("请填写自定义镜像地址")

      nodes = collectNodes(host.render())
      const customMirrorInput = nodes.find((n) => n.type === "input" && n.props["aria-label"] === "自定义镜像地址")
      customMirrorInput.props.onChange({ target: { value: "https://mirrors.aliyun.com/pypi/simple/" } })
      nodes = collectNodes(host.render())
      await nodes.find((n) => n.type === "form").props.onSubmit({ preventDefault() {} })
      await flush()

      expect(savedBodies).toEqual([
        {
          proxyMode: "direct",
          httpProxy: null,
          noProxy: "127.0.0.1,localhost,::1",
          pypiMirror: "custom",
          customPypiIndexUrl: "https://mirrors.aliyun.com/pypi/simple/",
        },
      ])
      expect(host.draw()).toContain("已保存网络设置")
    } finally {
      host.cleanup()
    }
  })
})

describe("StorageGovernanceCard 磁盘占用治理与脱敏诊断包导出", () => {
  test("渲染 5 类占用、仅提供 3 项安全清理与脱敏诊断包下载", async () => {
    mockStore()
    runtimeGovernanceApi.getStorage = async () => SAMPLE_STORAGE
    const cleanedCalls: string[][] = []
    runtimeGovernanceApi.cleanStorage = async (targets) => {
      cleanedCalls.push([...targets])
      return {
        ok: true,
        freedBytes: 200_000_000,
        cleanedTargets: [...targets],
        storage: { ...SAMPLE_STORAGE, downloadCacheBytes: 0, totalBytes: 1_300_000_000, reclaimableBytes: 150_000_000 },
      }
    }
    let exportedCount = 0
    runtimeGovernanceApi.downloadDiagnosticsBundle = async () => {
      exportedCount++
      return { filename: "kausal-desktop-diagnostics.json" }
    }

    const host = renderStateful(() => StorageGovernanceCard())
    try {
      host.render()
      await flush()
      const html = host.draw()
      expect(html).toContain("隔离计算环境")
      expect(html).toContain("研究项目数据")
      expect(html).toContain("下载缓存")
      expect(html).toContain("运行临时缓存")
      expect(html).toContain("回收站")
      expect(html).toContain("清理下载缓存")
      expect(html).toContain("清理运行缓存")
      expect(html).toContain("清空回收站")
      expect(html).toContain("导出脱敏诊断包")
      // 严禁出现删除研究数据或 venv 的危险按钮
      expect(html).not.toContain("删除研究数据")
      expect(html).not.toContain("删除隔离环境")
      expect(html).not.toContain("清空全部")

      const nodes = collectNodes(host.render())
      const cleanDlBtn = nodes.find((n) => n.type === "button" && textOf(n).includes("清理下载缓存"))
      await cleanDlBtn.props.onClick()
      await flush()
      expect(cleanedCalls).toEqual([["download_cache"]])
      expect(host.draw()).toContain("已释放")

      const exportBtn = collectNodes(host.render()).find((n) => n.type === "button" && textOf(n).includes("导出脱敏诊断包"))
      await exportBtn.props.onClick()
      await flush()
      expect(exportedCount).toBe(1)
      expect(host.draw()).toContain("已导出 kausal-desktop-diagnostics.json")
    } finally {
      host.cleanup()
    }
  })
})

describe("EngineRecoveryBanner 与桌面引擎崩溃事件/重启命令", () => {
  test("正常态返回 null；崩溃态渲染告警、可折叠日志与重启回调；重启中禁用防连点", () => {
    expect(renderToStaticMarkup(createElement(EngineRecoveryBanner, { crash: null, onRestart: () => {} }))).toBe("")

    let restarts = 0
    const crashedEl = EngineRecoveryBanner({
      crash: { exitCode: 137, message: "侧车异常", stderrTail: "fatal: /Users/a/.kausal/workspaces/abc/outputs/x.py" },
      onRestart: () => { restarts++ },
    })
    const crashedHtml = renderToStaticMarkup(crashedEl as any)
    expect(crashedHtml).toContain('role="alert"')
    expect(crashedHtml).toContain("本地研究引擎已意外停止")
    expect(crashedHtml).toContain("退出码 137")
    expect(crashedHtml).toContain("查看错误详情")
    expect(crashedHtml).toContain('tabindex="0"')
    expect(crashedHtml).toContain("一键重启引擎")

    const restartBtn = collectNodes(crashedEl).find((n) => n.type === "button" && textOf(n).includes("一键重启引擎"))
    restartBtn.props.onClick()
    expect(restarts).toBe(1)

    const restartingHtml = renderToStaticMarkup(
      createElement(EngineRecoveryBanner, { crash: { exitCode: 1 }, restarting: true, onRestart: () => {} }),
    )
    expect(restartingHtml).toContain("正在重启引擎…")
    expect(restartingHtml).toContain("disabled")
  })

  test("desktop-bridge 监听 kausal-desktop 自定义事件并封装健康查询与重启命令", async () => {
    const calls: string[] = []
    const listeners = new Map<string, Set<(ev: Event) => void>>()
    ;(globalThis as { window?: unknown }).window = {
      addEventListener(type: string, fn: (ev: Event) => void) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      dispatchEvent(ev: Event) {
        for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev)
        return true
      },
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string) => {
          calls.push(cmd)
          if (cmd === "desktop_get_engine_health") {
            return { state: "crashed", port: 0, exitCode: 137, stderrTail: "boom", restartCount: 1, lastError: "crashed" }
          }
          if (cmd === "desktop_restart_gateway") return null
          return null
        },
      },
    }

    const received: string[] = []
    const unsub = onDesktopEvent((ev) => received.push(ev.kind))
    window.dispatchEvent(new CustomEvent("kausal-desktop", { detail: { kind: "gateway-crashed", exitCode: 137 } }))
    window.dispatchEvent(new CustomEvent("kausal-desktop", { detail: { kind: "gateway-restarting", restartCount: 1 } }))
    window.dispatchEvent(new CustomEvent("kausal-desktop", { detail: { kind: "gateway-recovered", restartCount: 1 } }))
    unsub()

    expect(received).toEqual(["gateway-crashed", "gateway-restarting", "gateway-recovered"])
    expect((await getDesktopEngineHealth())?.state).toBe("crashed")
    expect(await restartDesktopGateway()).toEqual({ ok: true })
    expect(calls).toEqual(["desktop_get_engine_health", "desktop_restart_gateway"])
  })
})

describe("handleDesktopPathDrop 单文件零拷贝优先与 parent_dir_restricted 优雅回退", () => {
  test("零状态单文件优先调 openLocalFileAsWorkspace 零拷贝绑定，不走 importLocal", async () => {
    const log: string[] = []
    const res = await handleDesktopPathDrop([{ path: "/Users/scholar/proj/did.dta", kind: "file" }], {
      readOnlyDemo: false,
      workspaceId: undefined,
      workspaces: [],
      pythonNeedsSetup: false,
      openWorkspace: async () => {},
      openLocalFolderAsWorkspace: async () => {},
      openLocalFileAsWorkspace: async (p) => {
        log.push(`zero-copy:${p}`)
        return {
          workspace: { id: "ws-zc", name: "proj", createdAt: 1, sourceDir: "/Users/scholar/proj" },
          initialFile: "did.dta",
          reused: false,
        }
      },
      ensureZeroStateWorkspace: async () => {
        log.push("should-not-create")
        return "ws-fallback"
      },
      importLocal: async () => {
        log.push("should-not-import")
        return { imported: [], failed: [] }
      },
      refreshFiles: async () => {},
      openDataTab: () => {},
    })
    expect(log).toEqual(["zero-copy:/Users/scholar/proj/did.dta"])
    expect(res.boundDir).toBe("/Users/scholar/proj")
    expect(res.boundFile).toBe("did.dta")
    expect(res.importedCount).toBe(0)
  })

  test("父目录受限（parent_dir_restricted）时优雅回退到 ensureZeroStateWorkspace + importLocal", async () => {
    const log: string[] = []
    const errors: unknown[] = []
    const res = await handleDesktopPathDrop([{ path: "/Users/scholar/Desktop/panel.dta", kind: "file" }], {
      readOnlyDemo: false,
      workspaceId: undefined,
      workspaces: [],
      pythonNeedsSetup: false,
      openWorkspace: async () => {},
      openLocalFolderAsWorkspace: async () => {},
      openLocalFileAsWorkspace: async () => {
        log.push("try-zero-copy")
        throw Object.assign(new Error("目录受限"), { code: "parent_dir_restricted", status: 400 })
      },
      ensureZeroStateWorkspace: async (name) => {
        log.push(`fallback-create:${name}`)
        return "ws-fb"
      },
      importLocal: async (id, paths) => {
        log.push(`fallback-import:${id}:${paths.join(",")}`)
        return { imported: [{ path: "panel.dta", size: 100 }], failed: [] }
      },
      refreshFiles: async () => { log.push("refresh") },
      openDataTab: () => { log.push("open-data") },
      onError: (e) => errors.push(e),
    })
    expect(errors).toEqual([])
    expect(res.importedCount).toBe(1)
    expect(log).toEqual([
      "try-zero-copy",
      "fallback-create:panel",
      "fallback-import:ws-fb:/Users/scholar/Desktop/panel.dta",
      "refresh",
      "open-data",
    ])
  })

  test("已有活跃项目时单文件直接导入当前项目，不误切工作区；非受限错误明示上报", async () => {
    const log: string[] = []
    await handleDesktopPathDrop([{ path: "/Users/scholar/other/a.csv", kind: "file" }], {
      readOnlyDemo: false,
      workspaceId: "ws-active",
      workspaces: [],
      pythonNeedsSetup: false,
      openWorkspace: async () => {},
      openLocalFolderAsWorkspace: async () => {},
      openLocalFileAsWorkspace: async () => {
        log.push("unexpected-zero-copy")
        return undefined
      },
      ensureZeroStateWorkspace: async () => "ws-active",
      importLocal: async (id, paths) => {
        log.push(`import:${id}:${paths.length}`)
        return { imported: [{ path: "a.csv", size: 10 }], failed: [] }
      },
      refreshFiles: async () => {},
      openDataTab: () => {},
    })
    expect(log).toEqual(["import:ws-active:1"])

    const errs: string[] = []
    await handleDesktopPathDrop([{ path: "/Users/scholar/proj/bad.exe", kind: "file" }], {
      readOnlyDemo: false,
      workspaceId: undefined,
      workspaces: [],
      pythonNeedsSetup: false,
      openWorkspace: async () => {},
      openLocalFolderAsWorkspace: async () => {},
      openLocalFileAsWorkspace: async () => {
        throw Object.assign(new Error("不支持的文件格式"), { code: "unsupported_ext", status: 400 })
      },
      ensureZeroStateWorkspace: async () => "ws-x",
      importLocal: async () => ({ imported: [], failed: [] }),
      refreshFiles: async () => {},
      openDataTab: () => {},
      onError: (e) => errs.push(e instanceof Error ? e.message : String(e)),
    })
    expect(errs).toEqual(["不支持的文件格式"])
  })
})

describe("runtimeGovernanceApi / api.openLocalFileAsWorkspace HTTP 契约与画廊静态预览", () => {
  test("请求路径/方法正确且演示只读模式阻止调用", async () => {
    const calls: { url: string; method?: string }[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, method: init?.method })
      if (url === "/api/runtime/network") return new Response(JSON.stringify(SAMPLE_NET), { status: 200 })
      if (url === "/api/runtime/storage") return new Response(JSON.stringify(SAMPLE_STORAGE), { status: 200 })
      if (url === "/api/runtime/storage/clean") {
        return new Response(JSON.stringify({ ok: true, freedBytes: 10, cleanedTargets: ["trash"], storage: SAMPLE_STORAGE }), { status: 200 })
      }
      if (url === "/api/runtime/diagnostics-bundle") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-disposition": 'attachment; filename="kausal-desktop-diagnostics.json"' },
        })
      }
      if (url === "/api/workspaces/from-local-file") {
        return new Response(JSON.stringify({ workspace: { id: "ws-1", name: "p", createdAt: 1 }, initialFile: "a.dta", reused: false }), { status: 201 })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    await runtimeGovernanceApi.getNetwork()
    await runtimeGovernanceApi.saveNetwork({ proxyMode: "direct" })
    await runtimeGovernanceApi.getStorage()
    await runtimeGovernanceApi.cleanStorage(["trash"])
    const diag = await runtimeGovernanceApi.downloadDiagnosticsBundle()
    expect(diag.filename).toBe("kausal-desktop-diagnostics.json")
    const wsRes = await api.openLocalFileAsWorkspace("/tmp/a.dta")
    expect(wsRes.initialFile).toBe("a.dta")
    expect(calls).toEqual([
      { url: "/api/runtime/network", method: undefined },
      { url: "/api/runtime/network", method: "PUT" },
      { url: "/api/runtime/storage", method: undefined },
      { url: "/api/runtime/storage/clean", method: "POST" },
      { url: "/api/runtime/diagnostics-bundle", method: "POST" },
      { url: "/api/workspaces/from-local-file", method: "POST" },
    ])

    setDemoReadOnly(true)
    await expect(runtimeGovernanceApi.getNetwork()).rejects.toThrow("演示模式")
  })

  test("4 个新组件画廊静态预览均可零报错渲染", () => {
    const html = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(EngineRecoveryBannerGalleryPreview),
        createElement(SidebarFilesPanelGalleryPreview),
        createElement(NetworkMirrorCardGalleryPreview),
        createElement(StorageGovernanceCardGalleryPreview),
      ),
    )
    expect(html).toContain("本地研究引擎已意外停止")
    expect(html).toContain("实时同步")
    expect(html).toContain("网络与镜像")
    expect(html).toContain("存储与诊断")
  })
})
