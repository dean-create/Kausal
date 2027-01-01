import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type {
  BuiltinRMcpView,
  BuiltinStataMcpView,
  RuntimeEnvironmentView,
} from "../../../packages/contract/src"
import { api } from "../src/api"
import {
  EnvironmentSettings,
  formatBytes,
  resolveBasePython,
  resolveCorePackageStates,
  resolveIsolatedEnvBadge,
  resolveIsolatedVenv,
} from "../src/components/EnvironmentSettings"
import { GeneralSettings } from "../src/components/GeneralSettings"
import { McpBuiltinCards } from "../src/components/McpBuiltinCards"
import { InstallProgressBar } from "../src/components/PythonRuntimePanel"
import { SettingsShell } from "../src/components/Settings"
import { pythonRuntimeApi, type PythonRuntimeStatusCompat } from "../src/lib/python-runtime-api"
import { DEFAULTS, getPrefs, parsePrefs, setPrefs } from "../src/prefs"
import * as storeMod from "../src/store"

const savedApi = { ...api }
const savedPythonApi = { ...pythonRuntimeApi }
const origWindow = (globalThis as { window?: unknown }).window
const origNavigator = (globalThis as { navigator?: unknown }).navigator
const origFetch = globalThis.fetch
const restores: (() => void)[] = []

afterEach(() => {
  Object.assign(api, savedApi)
  Object.assign(pythonRuntimeApi, savedPythonApi)
  if (origWindow === undefined) delete (globalThis as { window?: unknown }).window
  else (globalThis as { window?: unknown }).window = origWindow
  if (origNavigator !== undefined) {
    Object.defineProperty(globalThis, "navigator", { value: origNavigator, configurable: true })
  }
  globalThis.fetch = origFetch
  for (const r of restores.splice(0)) r()
  setPrefs({ settingsTab: "model", language: "zh", desktopNotify: false, closeToTray: true, quickEntryEnabled: true })
})

function mockStore(patch: Record<string, unknown> = {}) {
  const state = {
    workspaces: [],
    workspaceId: "ws-1" as string | undefined,
    health: { ok: true, version: "0.2.25", model: "deepseek-chat", modelConfigured: true },
    readOnlyDemo: false,
    settingsOpen: true,
    ...patch,
  }
  const spy = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(state))
  restores.push(() => spy.mockRestore())
  return state
}

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
  return prev.some((v, i) => !Object.is(v, next[i]))
}

function renderStateful<T>(renderFn: () => T) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: any[] = []
  const cleanups: (() => void)[] = []
  let pendingEffects: { idx: number; fn: () => void | (() => void); deps?: unknown[] }[] = []
  let cursor = 0
  let idSeq = 0

  const dispatcher = {
    useId() {
      const i = cursor++
      return (cells[i] ??= `:es-${++idSeq}:`)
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
      if (typeof cleanup === "function") cleanups.push(cleanup)
    }
    return out
  }

  return {
    render,
    draw: () => renderToStaticMarkup(render() as any),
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

function textContent(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (!node || typeof node !== "object") return ""
  if (Array.isArray(node)) return node.map(textContent).join("")
  if (React.isValidElement(node)) return textContent((node as React.ReactElement<any>).props?.children)
  return ""
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

const SAMPLE_ENV: RuntimeEnvironmentView = {
  schema: "killstata_runtime_environment",
  version: 1,
  platform: "darwin",
  arch: "arm64",
  pythonVersion: "3.12.8",
  pythonReady: true,
  corePackages: [
    { name: "pyfixest", version: "0.40.0", group: "econometrics" },
    { name: "statspai", version: "1.65.1", group: "econometrics" },
    { name: "duckdb", version: "1.2.1", group: "data" },
    { name: "pandas", version: "2.2.3", group: "data" },
    { name: "matplotlib", version: "3.10.0", group: "document" },
    { name: "python-docx", version: "1.1.2", group: "document" },
  ],
  workspaceId: "ws-1",
  workspacePydeps: [
    { name: "arch", version: "7.0.0", requestedSpec: "arch>=7", installedAt: "2026-12-20T00:00:00Z" },
  ],
  methodCatalog: [],
}

function makeRuntime(overrides: Partial<PythonRuntimeStatusCompat> = {}): PythonRuntimeStatusCompat {
  return {
    schema: "killstata_python_runtime",
    version: 1,
    platform: "darwin",
    arch: "arm64",
    ready: true,
    mode: "isolated_venv",
    isolationPolicy: "isolated_venv_first",
    activePython: "/Users/test/.kausal/runtime/venv/bin/python",
    activeVersion: "3.12.8",
    activeSource: "kausal_venv",
    activeLabel: "Kausal 独立隔离环境",
    selectedPython: null,
    isolatedVenvPath: "/Users/test/.kausal/runtime/venv/bin/python",
    uvAvailable: true,
    requiredCoreCount: 20,
    missingPackages: [],
    incompatiblePackages: [],
    basePython: {
      path: "/opt/homebrew/bin/python3.12",
      version: "3.12.8",
      source: "system",
      label: "系统 Python",
    },
    isolatedVenv: {
      exists: true,
      path: "/Users/test/.kausal/runtime/venv/bin/python",
      ready: true,
      version: "3.12.8",
      installedCoreCount: 20,
      requiredCoreCount: 20,
      missingPackages: [],
      incompatiblePackages: [],
      installedVersions: { pyfixest: "0.40.0", statspai: "1.65.1", duckdb: "1.2.1", pandas: "2.2.3", matplotlib: "3.10.0", "python-docx": "1.1.2" },
    },
    cacheSizeBytes: 25 * 1024 * 1024,
    candidates: [
      {
        path: "/Users/test/.kausal/runtime/venv/bin/python",
        version: "3.12.8",
        source: "kausal_venv",
        label: "Kausal 独立隔离环境",
        status: "ready",
        compatible: true,
        installedCoreCount: 20,
        requiredCoreCount: 20,
        missingPackages: [],
        incompatiblePackages: [],
      },
      {
        path: "/opt/homebrew/bin/python3.12",
        version: "3.12.8",
        source: "system",
        label: "系统 Python",
        status: "missing_packages",
        compatible: true,
        installedCoreCount: 2,
        requiredCoreCount: 20,
        missingPackages: ["pyfixest", "statspai"],
        incompatiblePackages: [],
      },
    ],
    install: { phase: "idle", percent: 0, message: "" },
    probedAt: 1700000000000,
    ...overrides,
  }
}

const SAMPLE_STATA: BuiltinStataMcpView = {
  id: "kausal_stata",
  enabled: false,
  approvalMode: "writes",
  probe: { available: false, backend: "none", pystataAvailable: false, consoleAvailable: false, checkedAt: 1000 },
  status: "disabled",
  tools: [],
  updatedAt: 1000,
}

const SAMPLE_R: BuiltinRMcpView = {
  id: "kausal_r",
  enabled: false,
  approvalMode: "writes",
  probe: { available: true, rscriptPath: "/opt/homebrew/bin/Rscript", version: "4.4.2", checkedAt: 1000 },
  status: "disabled",
  tools: [],
  updatedAt: 1000,
}

describe("prefs.ts M1 新增字段严格校验与向后兼容", () => {
  test("接受 environment 标签、closeToTray、quickEntryEnabled，拒绝非法类型并向后兼容旧数据", () => {
    expect(DEFAULTS.closeToTray).toBe(true)
    expect(DEFAULTS.quickEntryEnabled).toBe(true)

    expect(parsePrefs({ settingsTab: "environment", closeToTray: false, quickEntryEnabled: false })).toEqual({
      ...DEFAULTS,
      settingsTab: "environment",
      closeToTray: false,
      quickEntryEnabled: false,
    })

    // 缺失新字段的旧偏好自动补默认值 true
    const legacy = parsePrefs({ theme: "dark", settingsTab: "general" })
    expect(legacy.closeToTray).toBe(true)
    expect(legacy.quickEntryEnabled).toBe(true)

    // 非布尔脏输入必须被拒绝并回退默认
    for (const bad of ["false", "true", 0, 1, null, {}, []]) {
      const parsed = parsePrefs({ closeToTray: bad, quickEntryEnabled: bad })
      expect(parsed.closeToTray).toBe(true)
      expect(parsed.quickEntryEnabled).toBe(true)
    }
  })
})

describe("EnvironmentSettings 四层隔离渲染与交互", () => {
  test("4 层一屏直视渲染：基础 Python、隔离计量环境（3 组库状态）、项目扩展包、Stata/R 引擎", () => {
    mockStore()
    const html = renderToStaticMarkup(
      <EnvironmentSettings
        initialEnv={SAMPLE_ENV}
        initialRuntime={makeRuntime()}
        initialBuiltinStata={SAMPLE_STATA}
        initialBuiltinR={SAMPLE_R}
        staticView
      />,
    )
    // Layer 1
    expect(html).toContain("基础 Python 运行时")
    expect(html).toContain("Python 3.12.8")
    expect(html).toContain("/opt/homebrew/bin/python3.12")
    expect(html).toContain("高级：使用自定义完整环境")
    // Layer 2
    expect(html).toContain("Kausal 专属隔离计量环境")
    expect(html).toContain("隔离就绪")
    expect(html).toContain("/Users/test/.kausal/runtime/venv/bin/python")
    expect(html).toContain("修复重建")
    expect(html).toContain("清理下载缓存（25.0 MB）")
    expect(html).toContain("面板与因果推断")
    expect(html).toContain("高性能数据底座")
    expect(html).toContain("文档与表图引擎")
    expect(html).toContain("pyfixest")
    expect(html).toContain("v0.40.0")
    // Layer 3
    expect(html).toContain("当前项目扩展包")
    expect(html).toContain("arch")
    expect(html).toContain("v7.0.0")
    expect(html.toLowerCase()).not.toContain("pydeps")
    // Layer 4
    expect(html).toContain("外部实证引擎（Stata / R）")
    expect(html).toContain("未检测到本机 Stata")
    expect(html).toContain("R 4.4.2")
  })

  test("未检测到本机 Python 3.12+、未安装/缺项/自定义覆盖 4 种状态与旧网关向后兼容派生", () => {
    mockStore()
    // 1. 无本机 Python + venv 未安装
    const missingRuntime = makeRuntime({
      ready: false,
      mode: "missing",
      activePython: null,
      activeVersion: null,
      basePython: null,
      isolatedVenv: {
        exists: false,
        path: "/Users/test/.kausal/runtime/venv/bin/python",
        ready: false,
        version: null,
        installedCoreCount: 0,
        requiredCoreCount: 20,
        missingPackages: ["pyfixest", "statspai", "duckdb", "pandas", "matplotlib", "python-docx"],
        incompatiblePackages: [],
      },
      candidates: [],
    })
    const missingHtml = renderToStaticMarkup(
      <EnvironmentSettings initialEnv={SAMPLE_ENV} initialRuntime={missingRuntime} staticView />,
    )
    expect(missingHtml).toContain("未检测到本机 Python 3.12+，准备环境时将自动获取独立 Python（不改系统 PATH）")
    expect(missingHtml).toContain("未安装")
    expect(missingHtml).toContain("一键准备隔离环境")
    expect(missingHtml).toContain("缺失")

    // 2. 缺 N 项
    const partialRuntime = makeRuntime({
      ready: false,
      mode: "missing",
      isolatedVenv: {
        exists: true,
        path: "/Users/test/.kausal/runtime/venv/bin/python",
        ready: false,
        version: "3.12.8",
        installedCoreCount: 18,
        requiredCoreCount: 20,
        missingPackages: ["pyfixest", "statspai"],
        incompatiblePackages: [],
      },
    })
    expect(resolveIsolatedEnvBadge(partialRuntime, resolveIsolatedVenv(partialRuntime))).toEqual({ label: "缺 2 项", tone: "warn" })
    const coreStates = resolveCorePackageStates(SAMPLE_ENV.corePackages, partialRuntime, resolveIsolatedVenv(partialRuntime))
    expect(coreStates.econometrics.every((p) => p.state === "missing")).toBe(true)
    expect(coreStates.data.every((p) => p.state === "installed")).toBe(true)

    // 3. 自定义覆盖
    const customRuntime = makeRuntime({
      mode: "reused_local",
      isolationPolicy: "custom_override",
      selectedPython: "/opt/homebrew/bin/python3.12",
      activePython: "/opt/homebrew/bin/python3.12",
    })
    expect(resolveIsolatedEnvBadge(customRuntime, resolveIsolatedVenv(customRuntime))).toEqual({ label: "自定义覆盖", tone: "accent" })

    // 4. 向后兼容：旧版网关省略 basePython / isolatedVenv / isolationPolicy 时仍正确派生
    const legacyRuntime: PythonRuntimeStatusCompat = {
      ...makeRuntime(),
      isolationPolicy: undefined,
      basePython: undefined,
      isolatedVenv: undefined,
      cacheSizeBytes: undefined,
    }
    expect(resolveBasePython(legacyRuntime)?.path).toBe("/opt/homebrew/bin/python3.12")
    expect(resolveIsolatedVenv(legacyRuntime)?.ready).toBe(true)
    expect(formatBytes(0)).toBe("0 MB")
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB")
  })

  test("触发一键准备、修复重建(forceReinstall)、清理下载缓存(clearCache)与高级恢复隔离环境", async () => {
    mockStore()
    const rt = makeRuntime({
      mode: "reused_local",
      isolationPolicy: "custom_override",
      selectedPython: "/opt/homebrew/bin/python3.12",
      activePython: "/opt/homebrew/bin/python3.12",
    })
    api.runtimeEnvironment = async () => ({ ...SAMPLE_ENV, pythonRuntime: rt })
    api.mcpServers = async () => ({ schema: "killstata_mcp_servers", version: 1, servers: [], builtinStata: SAMPLE_STATA, builtinR: SAMPLE_R })

    const installCalls: unknown[] = []
    pythonRuntimeApi.startInstall = async (body = {}) => {
      installCalls.push(body)
      return { phase: "installing_packages", percent: 45, message: "正在安装核心计量库…" }
    }
    let cancelCalls = 0
    pythonRuntimeApi.cancelInstall = async () => {
      cancelCalls++
      return { phase: "cancelled", percent: 0, message: "已取消" }
    }
    pythonRuntimeApi.clearCache = async () => ({ ok: true, freedBytes: 18.5 * 1024 * 1024, cacheSizeBytes: 0 })
    const selectCalls: Array<string | null> = []
    pythonRuntimeApi.select = async (p) => {
      selectCalls.push(p)
      return makeRuntime()
    }

    const host = renderStateful(() => EnvironmentSettings())
    host.render()
    await flush()
    let tree = host.render()

    // 清理下载缓存显示释放 MB
    const clearBtn = findElements(tree, (el) => el.type === "button" && textContent(el).includes("清理下载缓存"))[0]!
    await clearBtn.props.onClick()
    await flush()
    tree = host.render()
    expect(renderToStaticMarkup(tree)).toContain("已释放 18.5 MB 下载缓存")

    // 恢复隔离环境调用 select(null)
    const restoreBtn = findElements(tree, (el) => el.type === "button" && textContent(el).includes("恢复隔离环境"))[0]!
    await restoreBtn.props.onClick()
    await flush()
    expect(selectCalls).toEqual([null])

    // 修复重建传递 forceReinstall: true，并展示内联进度条和取消按钮
    tree = host.render()
    const repairBtn = findElements(tree, (el) => el.type === "button" && textContent(el).includes("修复重建"))[0]!
    await repairBtn.props.onClick()
    await flush()
    expect(installCalls).toEqual([{ forceReinstall: true }])
    tree = host.render()
    const progressHtml = renderToStaticMarkup(tree)
    expect(progressHtml).toContain("progressbar")
    expect(progressHtml).toContain("45%")

    const progressEl = findElements(tree, (el) => el.type === InstallProgressBar)[0]!
    expect(typeof progressEl.props.onCancel).toBe("function")
    await progressEl.props.onCancel()
    await flush()
    expect(cancelCalls).toBe(1)
    host.unmount()
  })

  test("pythonRuntimeApi.clearCache 发送 POST /api/runtime/python/clear-cache", async () => {
    const calls: { url: string; method?: string }[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method })
      return new Response(JSON.stringify({ ok: true, freedBytes: 1024 * 1024, cacheSizeBytes: 0 }), { status: 200 })
    }) as typeof fetch
    const res = await pythonRuntimeApi.clearCache()
    expect(calls).toEqual([{ url: "/api/runtime/python/clear-cache", method: "POST" }])
    expect(res).toEqual({ ok: true, freedBytes: 1024 * 1024, cacheSizeBytes: 0 })
  })
})

describe("McpBuiltinCards 桌面原生目录/文件选择与 Web 回退", () => {
  const makeCardProps = (overrides: Record<string, unknown> = {}) => ({
    lang: "zh" as const,
    readOnly: false,
    busyKey: null,
    builtinStata: SAMPLE_STATA,
    stataExpanded: false,
    onToggleStataExpand: () => {},
    stataPathOpen: true,
    onToggleStataPathOpen: () => {},
    stataPathDraft: "",
    onStataPathDraftChange: () => {},
    stataFeedback: "",
    onProbeStata: () => {},
    onClearStataPath: () => {},
    onToggleStataEnabled: () => {},
    onStataApprovalChange: () => {},
    builtinR: SAMPLE_R,
    rExpanded: false,
    onToggleRExpand: () => {},
    rPathOpen: true,
    onToggleRPathOpen: () => {},
    rPathDraft: "",
    onRPathDraftChange: () => {},
    rFeedback: "",
    onProbeR: () => {},
    onClearRPath: () => {},
    onToggleREnabled: () => {},
    onRApprovalChange: () => {},
    ...overrides,
  })

  test("Web 模式下隐藏原生选框按钮，保留手动输入", () => {
    ;(globalThis as { window?: unknown }).window = {}
    const html = renderToStaticMarkup(<McpBuiltinCards {...makeCardProps()} />)
    expect(html).not.toContain("选择 Stata 安装目录")
    expect(html).not.toContain("选择 R 可执行文件")
    expect(html).toContain('aria-label="Stata 安装目录"')
    expect(html).toContain('aria-label="R 安装目录"')
  })

  test("Tauri 桌面模式下点击选择目录/选择程序直接回填并触发探测", async () => {
    const ipcCalls: { cmd: string; args?: Record<string, unknown> }[] = []
    ;(globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          ipcCalls.push({ cmd, args })
          if (cmd === "desktop_pick_directory") return "/Applications/Stata"
          if (cmd === "desktop_pick_file") return "/opt/homebrew/bin/Rscript"
          return null
        },
      },
    }

    const stataDrafts: string[] = []
    const stataProbes: Array<string | null | undefined> = []
    const rDrafts: string[] = []
    const rProbes: Array<string | null | undefined> = []

    const tree = McpBuiltinCards(
      makeCardProps({
        onStataPathDraftChange: (v: string) => stataDrafts.push(v),
        onProbeStata: (v?: string | null) => stataProbes.push(v),
        onRPathDraftChange: (v: string) => rDrafts.push(v),
        onProbeR: (v?: string | null) => rProbes.push(v),
      }),
    )

    const stataDirBtn = findElements(tree, (el) => el.type === "button" && el.props?.["aria-label"] === "选择 Stata 安装目录")[0]!
    const rFileBtn = findElements(tree, (el) => el.type === "button" && el.props?.["aria-label"] === "选择 R 可执行文件")[0]!
    expect(stataDirBtn).toBeDefined()
    expect(rFileBtn).toBeDefined()

    await stataDirBtn.props.onClick()
    await rFileBtn.props.onClick()

    expect(ipcCalls.map((c) => c.cmd)).toEqual(["desktop_pick_directory", "desktop_pick_file"])
    expect(stataDrafts).toEqual(["/Applications/Stata"])
    expect(stataProbes).toEqual(["/Applications/Stata"])
    expect(rDrafts).toEqual(["/opt/homebrew/bin/Rscript"])
    expect(rProbes).toEqual(["/opt/homebrew/bin/Rscript"])
  })
})

describe("SettingsShell 桌面交通灯避让与 GeneralSettings 桌面原生行为", () => {
  test("macOS Tauri 桌面下设置侧栏自动留出 pt-[38px]，Web 端零变动", () => {
    mockStore()
    setPrefs({ settingsTab: "environment", language: "zh" })
    Object.defineProperty(globalThis, "navigator", { value: { platform: "MacIntel", userAgent: "Macintosh" }, configurable: true })

    // Web 模式无 pt-[38px]
    ;(globalThis as { window?: unknown }).window = {}
    const webHtml = renderToStaticMarkup(<SettingsShell />)
    expect(webHtml).not.toContain("pt-[38px]")
    expect(webHtml).toContain('aria-label="环境设置"')
    expect(webHtml).toContain("基础 Python 运行时")

    // macOS Tauri 模式带 pt-[38px]
    ;(globalThis as { window?: unknown }).window = { __TAURI_INTERNALS__: { invoke: async () => null } }
    const desktopHtml = renderToStaticMarkup(<SettingsShell />)
    expect(desktopHtml).toContain("pt-[38px]")
  })

  test("GeneralSettings 桌面端展示托盘/快速提问开关（派发事件）、检查更新与系统设置通知提示，Web 端零噪音", async () => {
    mockStore()
    api.settings = async () => ({ provider: "deepseek", model: "deepseek-chat", region: "cn", defaultApprovalPolicy: "auto", providers: [] })

    // Web 端不渲染桌面专属开关和检查更新按钮
    ;(globalThis as { window?: unknown }).window = { dispatchEvent: () => true }
    const webHtml = renderToStaticMarkup(<GeneralSettings />)
    expect(webHtml).not.toContain("关闭窗口时最小化到菜单栏托盘")
    expect(webHtml).not.toContain("全局快速提问快捷键")
    expect(webHtml).not.toContain("检查更新")

    // Tauri 桌面端
    const dispatched: string[] = []
    let updateResp: unknown = { status: "up_to_date", update: null }
    Object.defineProperty(globalThis, "navigator", { value: { platform: "MacIntel", userAgent: "Macintosh" }, configurable: true })
    ;(globalThis as { window?: unknown }).window = {
      dispatchEvent: (ev: Event) => { dispatched.push(ev.type); return true },
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string) => {
          if (cmd === "desktop_check_update") return updateResp
          if (cmd === "desktop_request_notify_permission") return "denied"
          return null
        },
      },
    }

    const host = renderStateful(() => GeneralSettings())
    let tree = host.render()
    const initHtml = renderToStaticMarkup(tree)
    expect(initHtml).toContain("关闭窗口时最小化到菜单栏托盘")
    expect(initHtml).toContain("全局快速提问快捷键（⌥Space）")
    expect(initHtml).toContain("检查更新")

    // 切换托盘和快速提问开关，确认派发 ks-desktop-prefs-changed
    const traySw = findElements(tree, (el) => el.type === "button" && el.props?.role === "switch" && el.props?.["aria-label"] === "关闭窗口时最小化到菜单栏托盘")[0]!
    traySw.props.onClick()
    expect(getPrefs().closeToTray).toBe(false)

    tree = host.render()
    const quickSw = findElements(tree, (el) => el.type === "button" && el.props?.role === "switch" && el.props?.["aria-label"] === "全局快速提问快捷键")[0]!
    quickSw.props.onClick()
    expect(getPrefs().quickEntryEnabled).toBe(false)
    expect(dispatched).toEqual(["ks-desktop-prefs-changed", "ks-desktop-prefs-changed"])

    // 桌面端通知被拒文案不含「浏览器」「站点设置」
    tree = host.render()
    const notifySw = findElements(tree, (el) => el.type === "button" && el.props?.role === "switch" && el.props?.["aria-label"] === "桌面提醒")[0]!
    notifySw.props.onClick()
    await flush()
    tree = host.render()
    const deniedHtml = renderToStaticMarkup(tree)
    expect(deniedHtml).toContain("请在系统设置 → 通知中允许 Kausal 发送提醒。")
    expect(deniedHtml).not.toContain("浏览器已拦截")
    expect(deniedHtml).not.toContain("站点设置")

    // 检查更新：已是最新版本 → 发现新版 → 检查失败
    const checkBtn = () => findElements(host.render(), (el) => el.type === "button" && textContent(el).includes("检查更新"))[0]!
    await checkBtn().props.onClick()
    await flush()
    expect(renderToStaticMarkup(host.render())).toContain("已是最新版本")

    updateResp = {
      status: "update",
      update: { hasUpdate: true, currentVersion: "0.2.25", latestVersion: "0.2.26", releaseUrl: "https://github.com/dean-create/Kausal/releases/tag/v0.2.26", mode: "in_app" },
    }
    await checkBtn().props.onClick()
    await flush()
    const updateHtml = renderToStaticMarkup(host.render())
    expect(updateHtml).toContain("发现 v0.2.26")
    expect(updateHtml).toContain("立即更新")

    updateResp = { status: "error", update: null, error: "网络不可达" }
    await checkBtn().props.onClick()
    await flush()
    expect(renderToStaticMarkup(host.render())).toContain("网络不可达")
    host.unmount()
  })

  test("LocalImport 与 Thread 已清理“本地服务”Web 腔文案", () => {
    const srcRoot = path.resolve(import.meta.dir, "../src/components")
    const localImport = readFileSync(path.join(srcRoot, "LocalImport.tsx"), "utf8")
    const thread = readFileSync(path.join(srcRoot, "Thread.tsx"), "utf8")
    expect(localImport).not.toContain("本地服务")
    expect(localImport).toContain("当前本地引擎暂不支持此操作，请重启 Kausal 后重试。")
    expect(thread).not.toContain("本地服务")
  })

  test("EnvironmentSettings 初始扫描中展示中性「检测中…」，绝不闪烁「未安装」或「缺失」", () => {
    mockStore()
    const loadingHtml = renderToStaticMarkup(<EnvironmentSettings />)
    expect(loadingHtml).toContain("检测中…")
    expect(loadingHtml).not.toContain(">未安装<")
    expect(loadingHtml).not.toContain("一键准备隔离环境")
    expect(loadingHtml).not.toContain("缺失")
  })

  test("EnvironmentSettings 启动安装、扫描与切换引擎时实时派发 ks-python-runtime-changed 与 ks-mcp-changed", () => {
    const srcRoot = path.resolve(import.meta.dir, "../src/components")
    const envSrc = readFileSync(path.join(srcRoot, "EnvironmentSettings.tsx"), "utf8")
    const settingsSrc = readFileSync(path.join(srcRoot, "Settings.tsx"), "utf8")
    expect(envSrc.match(/ks-python-runtime-changed/g)?.length ?? 0).toBeGreaterThanOrEqual(4)
    expect(envSrc.match(/ks-mcp-changed/g)?.length ?? 0).toBeGreaterThanOrEqual(2)
    expect(settingsSrc).toContain("settings-desktop-drag-strip")
  })
})
