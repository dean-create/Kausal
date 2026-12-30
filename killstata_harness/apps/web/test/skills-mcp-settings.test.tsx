import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type {
  BuiltinRMcpView,
  BuiltinStataMcpView,
  DefaultApprovalPolicy,
  McpServersResponse,
  McpServerView,
  SkillsCatalogView,
  SkillSummary,
  WorkspaceInfo,
} from "../../../packages/contract/src"
import { api, type SettingsView } from "../src/api"
import { CommandPaletteDialog } from "../src/components/CommandPalette"
import { EnvironmentSettings } from "../src/components/EnvironmentSettings"
import { GeneralSettings } from "../src/components/GeneralSettings"
import {
  buildMcpUpsertPayload,
  formatBuiltinRStatus,
  formatBuiltinStataStatus,
  formatMcpArgs,
  formatMcpStatus,
  formatRProbeLabel,
  formatStataProbeLabel,
  MASKED_SECRET,
  McpSettings,
  parseMcpArgs,
} from "../src/components/McpSettings"
import { SettingsShell } from "../src/components/Settings"
import {
  filterSkills,
  SkillsSettings,
  sourceBadgeLabel,
} from "../src/components/SkillsSettings"
import { getPrefs, parsePrefs, setPrefs } from "../src/prefs"
import { pythonRuntimeApi } from "../src/lib/python-runtime-api"
import * as storeMod from "../src/store"

const savedApi = { ...api }
const savedPythonApi = { ...pythonRuntimeApi }
const restores: (() => void)[] = []

afterEach(() => {
  Object.assign(api, savedApi)
  Object.assign(pythonRuntimeApi, savedPythonApi)
  for (const r of restores.splice(0)) r()
  setPrefs({ settingsTab: "model", language: "zh" })
})

function mockStore(patch: Record<string, unknown> = {}) {
  const state = {
    workspaces: [] as WorkspaceInfo[],
    workspaceId: "ws-1" as string | undefined,
    threads: [],
    threadsByWorkspace: {},
    files: { inputs: [], outputs: [], sourceFiles: [] },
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
      return (cells[i] ??= `:sm-${++idSeq}:`)
    },
    useState(init: any) {
      const i = cursor++
      if (!(i in cells)) cells[i] = { value: typeof init === "function" ? init() : init }
      return [
        cells[i].value,
        (v: any) => {
          cells[i].value = typeof v === "function" ? v(cells[i].value) : v
        },
      ]
    },
    useRef(init: any) {
      const i = cursor++
      return (cells[i] ??= { value: { current: init } }).value
    },
    useMemo(fn: () => any, deps?: unknown[]) {
      const i = cursor++
      if (!(i in cells) || depsChanged(cells[i].deps, deps)) {
        cells[i] = { value: fn(), deps }
      }
      return cells[i].value
    },
    useCallback(fn: any, deps?: unknown[]) {
      const i = cursor++
      if (!(i in cells) || depsChanged(cells[i].deps, deps)) {
        cells[i] = { value: fn, deps }
      }
      return cells[i].value
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++
      if (!(i in cells) || depsChanged(cells[i].deps, deps)) {
        pendingEffects.push({ idx: i, fn, deps })
      }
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
    unmount() {
      for (const c of cleanups.splice(0)) c()
    },
  }
}

const SAMPLE_SKILLS: SkillSummary[] = [
  {
    name: "research-workflow",
    title: "实证研究工作流",
    description: "端到端实证研究标准流程",
    source: "builtin",
    scope: "global",
    globalEnabled: true,
    workspaceOverride: null,
    effectiveEnabled: true,
    managedCompatible: true,
    editable: false,
    deletable: false,
  },
  {
    name: "did-event-study",
    description: "双重差分与事件研究法",
    source: "curated",
    scope: "global",
    globalEnabled: true,
    workspaceOverride: false,
    effectiveEnabled: false,
    managedCompatible: true,
    originRepo: "kausal/econometrics-skills",
    editable: false,
    deletable: false,
  },
  {
    name: "my-custom",
    description: "团队自定义数据清洗规范",
    source: "custom",
    scope: "workspace",
    globalEnabled: true,
    workspaceOverride: true,
    effectiveEnabled: true,
    managedCompatible: false,
    editable: true,
    deletable: true,
  },
  {
    name: "claude-helper",
    description: "Imported from Claude directory",
    source: "claude",
    scope: "global",
    globalEnabled: false,
    workspaceOverride: null,
    effectiveEnabled: false,
    managedCompatible: false,
    editable: false,
    deletable: false,
  },
]

const SAMPLE_SERVERS: McpServerView[] = [
  {
    id: "srv-1",
    name: "filesystem",
    transport: "stdio",
    enabled: true,
    approvalMode: "writes",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
    envKeys: ["API_KEY"],
    envMasked: { API_KEY: MASKED_SECRET },
    status: "connected",
    tools: [
      { name: "read_file", description: "Read a file", readOnly: true },
      { name: "write_file", description: "Write a file", destructive: true },
    ],
    updatedAt: 1000,
  },
  {
    id: "srv-2",
    name: "remote-api",
    transport: "http",
    enabled: false,
    approvalMode: "prompt",
    url: "https://example.com/mcp",
    hasBearerToken: true,
    status: "disabled",
    tools: [],
    updatedAt: 2000,
  },
]

describe("prefs & Settings 9-tab grouped navigation", () => {
  test("parsePrefs accepts skills, mcp, and environment tabs", () => {
    expect(parsePrefs({ settingsTab: "skills" }).settingsTab).toBe("skills")
    expect(parsePrefs({ settingsTab: "mcp" }).settingsTab).toBe("mcp")
    expect(parsePrefs({ settingsTab: "environment" }).settingsTab).toBe("environment")
  })

  test("SettingsShell renders 2 groups and all 9 tabs in order", () => {
    mockStore()
    setPrefs({ settingsTab: "skills", language: "zh" })
    const html = renderToStaticMarkup(<SettingsShell />)
    expect(html).toContain(">应用<")
    expect(html).toContain(">研究<")
    const labels = ["通用", "模型", "环境", "MCP", "项目与数据", "研究约定", "期刊排版", "技能", "方法与模板"]
    let prevIdx = -1
    for (const label of labels) {
      const idx = html.indexOf(`>${label}<`, prevIdx + 1)
      expect(idx).toBeGreaterThan(prevIdx)
      prevIdx = idx
    }
  })
})

describe("SkillsSettings", () => {
  test("filterSkills filters by query, source, and scope", () => {
    expect(filterSkills(SAMPLE_SKILLS, "", "all", "all")).toHaveLength(4)
    expect(filterSkills(SAMPLE_SKILLS, "双重差分", "all", "all").map((s) => s.name)).toEqual(["did-event-study"])
    expect(filterSkills(SAMPLE_SKILLS, "", "builtin", "all").map((s) => s.name)).toEqual(["research-workflow"])
    expect(filterSkills(SAMPLE_SKILLS, "", "external", "all").map((s) => s.name)).toEqual(["claude-helper"])
    expect(filterSkills(SAMPLE_SKILLS, "", "all", "workspace").map((s) => s.name)).toEqual(["did-event-study", "my-custom"])
  })

  test("sourceBadgeLabel returns expected Chinese labels", () => {
    expect(sourceBadgeLabel("builtin", "zh")).toBe("内置技能")
    expect(sourceBadgeLabel("curated", "zh")).toBe("精选开源")
    expect(sourceBadgeLabel("custom", "zh")).toBe("自定义")
    expect(sourceBadgeLabel("github", "zh")).toBe("GitHub")
    expect(sourceBadgeLabel("claude", "zh")).toBe("Claude")
    expect(sourceBadgeLabel("codex", "zh")).toBe("Codex")
  })

  test("renders catalog skills, badges, external sync switch, and research-workflow toggle", async () => {
    mockStore()
    const catalog: SkillsCatalogView = {
      schema: "killstata_skills_catalog",
      version: 1,
      syncExternalDirs: true,
      workspaceId: "ws-1",
      skills: SAMPLE_SKILLS,
    }
    api.skills = async () => catalog
    const host = renderStateful(() => SkillsSettings())
    host.render()
    await Promise.resolve()
    const el = host.render()
    const html = renderToStaticMarkup(el)
    expect(html).toContain("同步本机 Claude 等外部技能目录")
    expect(html).toContain("实证研究工作流")
    expect(html).toContain("内置技能")
    expect(html).toContain("精选开源")
    expect(html).toContain("项目覆盖")
    expect(html).toContain('aria-label="启用技能 research-workflow"')
    host.unmount()
  })
})

describe("McpSettings", () => {
  test("formatMcpStatus formats all connection states", () => {
    expect(formatMcpStatus("connected", 3, "zh").label).toBe("已连接 · 3 个工具")
    expect(formatMcpStatus("failed", 0, "zh").label).toBe("连接失败")
    expect(formatMcpStatus("disabled", 0, "zh").label).toBe("已停用")
    expect(formatMcpStatus("idle", 0, "zh").label).toBe("未连接")
  })

  test("buildMcpUpsertPayload preserves masked secrets on edit and clears token when emptied", () => {
    const kept = buildMcpUpsertPayload({
      editingId: "srv-1",
      name: "filesystem",
      transport: "stdio",
      enabled: true,
      approvalMode: "writes",
      command: "npx",
      argsText: "-y server",
      envRows: [
        { key: "API_KEY", value: MASKED_SECRET },
        { key: "NEW_KEY", value: "abc" },
      ],
      url: "",
      bearerToken: "",
      hadBearerToken: false,
      headerRows: [],
    })
    expect(kept.keepExistingSecrets).toBe(true)
    expect(kept.env).toEqual({ API_KEY: MASKED_SECRET, NEW_KEY: "abc" })
    expect(kept.args).toEqual(["-y", "server"])

    const cleared = buildMcpUpsertPayload({
      editingId: "srv-2",
      name: "remote-api",
      transport: "http",
      enabled: true,
      approvalMode: "approve",
      command: "",
      argsText: "",
      envRows: [],
      url: "https://example.com/mcp",
      bearerToken: "",
      hadBearerToken: true,
      headerRows: [{ key: "X-Auth", value: MASKED_SECRET }],
    })
    expect(cleared.clearBearerToken).toBe(true)
    expect(cleared.bearerToken).toBeUndefined()
    expect(cleared.headers).toEqual({ "X-Auth": MASKED_SECRET })
  })

  test("renders minimalist empty state when 0 servers", async () => {
    mockStore()
    const empty: McpServersResponse = { schema: "killstata_mcp_servers", version: 1, servers: [] }
    api.mcpServers = async () => empty
    const host = renderStateful(() => McpSettings())
    host.render()
    await Promise.resolve()
    const html = renderToStaticMarkup(host.render())
    expect(html).toContain("尚未配置 MCP 服务")
    expect(html).toContain("Stata / R 引擎已归入设置 → 环境")
    const envBtn = findElements(host.render(), (n) => n.type === "button" && textContent(n).includes("前往环境"))[0]!
    expect(envBtn).toBeDefined()
    envBtn.props.onClick()
    expect(getPrefs().settingsTab).toBe("environment")
    host.unmount()
  })

  test("renders server rows with transport badge, status, approval mode, and switch", async () => {
    mockStore()
    const resp: McpServersResponse = { schema: "killstata_mcp_servers", version: 1, servers: SAMPLE_SERVERS }
    api.mcpServers = async () => resp
    const host = renderStateful(() => McpSettings())
    host.render()
    await Promise.resolve()
    const html = renderToStaticMarkup(host.render())
    expect(html).toContain("filesystem")
    expect(html).toContain("STDIO")
    expect(html).toContain("已连接 · 2 个工具")
    expect(html).toContain("remote-api")
    expect(html).toContain("HTTP")
    expect(html).toContain("已停用")
    expect(html).toContain("仅写操作询问")
    expect(html).toContain('role="switch"')
    host.unmount()
  })

  test("parseMcpArgs & formatMcpArgs support quoted and escaped paths with lossless round-trip", () => {
    const raw = `-y "/Users/my user/My Docs/data.db" '/tmp/a b/c' /var/escaped\\ space/file`
    const parsed = parseMcpArgs(raw)
    expect(parsed).toEqual([
      "-y",
      "/Users/my user/My Docs/data.db",
      "/tmp/a b/c",
      "/var/escaped space/file",
    ])
    const formatted = formatMcpArgs(parsed)
    expect(formatted).toBe('-y "/Users/my user/My Docs/data.db" "/tmp/a b/c" "/var/escaped space/file"')
    expect(parseMcpArgs(formatted)).toEqual(parsed)

    const payload = buildMcpUpsertPayload({
      name: "fs",
      transport: "stdio",
      enabled: true,
      approvalMode: "writes",
      command: "npx",
      argsText: formatted,
      envRows: [],
      url: "",
      bearerToken: "",
      hadBearerToken: false,
      headerRows: [],
    })
    expect(payload.args).toEqual(parsed)
  })

  test("renders statusError in red when server status is failed", async () => {
    mockStore()
    const failedServer: McpServerView = {
      id: "srv-fail",
      name: "broken-mcp",
      transport: "stdio",
      enabled: true,
      approvalMode: "writes",
      command: "nonexistent-bin",
      args: [],
      status: "failed",
      statusError: "spawn nonexistent-bin ENOENT",
      tools: [],
      updatedAt: 3000,
    }
    const resp: McpServersResponse = { schema: "killstata_mcp_servers", version: 1, servers: [failedServer] }
    api.mcpServers = async () => resp
    const host = renderStateful(() => McpSettings())
    host.render()
    await Promise.resolve()
    const html = renderToStaticMarkup(host.render())
    expect(html).toContain("连接失败")
    expect(html).toContain("spawn nonexistent-bin ENOENT")
    expect(html).toContain("text-danger")
    host.unmount()
  })
})

function findElements(node: unknown, predicate: (el: React.ReactElement<any>) => boolean, out: React.ReactElement<any>[] = []): React.ReactElement<any>[] {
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

const STATA_UNAVAILABLE: BuiltinStataMcpView = {
  id: "kausal_stata",
  enabled: false,
  approvalMode: "writes",
  probe: {
    available: false,
    backend: "none",
    pystataAvailable: false,
    consoleAvailable: false,
    checkedAt: 1000,
  },
  status: "disabled",
  tools: [],
  updatedAt: 1000,
}

const STATA_AVAILABLE: BuiltinStataMcpView = {
  id: "kausal_stata",
  enabled: false,
  approvalMode: "writes",
  probe: {
    available: true,
    stataPath: "/Applications/Stata",
    version: "18",
    edition: "MP",
    backend: "pystata",
    pystataAvailable: true,
    consoleAvailable: true,
    checkedAt: 2000,
  },
  status: "disabled",
  tools: [],
  updatedAt: 2000,
}

const STATA_CONNECTED: BuiltinStataMcpView = {
  ...STATA_AVAILABLE,
  enabled: true,
  status: "connected",
  tools: [
    { name: "stata_info", description: "Inspect Stata runtime", readOnly: true },
    { name: "stata_run", description: "Execute Stata do code", readOnly: false },
  ],
  updatedAt: 3000,
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

describe("EnvironmentSettings builtin Stata card", () => {
  test("formatBuiltinStataStatus & formatStataProbeLabel format probe and runtime states", () => {
    expect(formatStataProbeLabel(STATA_UNAVAILABLE.probe, "zh")).toBe("未检测到本机 Stata")
    expect(formatStataProbeLabel(STATA_AVAILABLE.probe, "zh")).toBe("Stata 18 MP · pystata")
    expect(formatBuiltinStataStatus(STATA_UNAVAILABLE, "zh").label).toBe("未检测到本机 Stata")
    expect(formatBuiltinStataStatus(STATA_AVAILABLE, "zh").label).toBe("Stata 18 MP · pystata")
    expect(formatBuiltinStataStatus(STATA_CONNECTED, "zh").label).toBe("已连接 · 2 个工具")
    expect(formatBuiltinStataStatus({ ...STATA_CONNECTED, status: "connecting" }, "zh").label).toBe("连接中…")
    expect(formatBuiltinStataStatus({ ...STATA_CONNECTED, status: "failed" }, "zh").label).toBe("连接失败")
  })

  test("renders unavailable state with disabled switch and no error", async () => {
    mockStore()
    api.runtimeEnvironment = async () => ({ schema: "killstata_runtime_environment", version: 1, platform: "darwin", arch: "arm64", pythonVersion: "3.12.8", pythonReady: true, corePackages: [], workspaceId: "ws-1", workspacePydeps: [], methodCatalog: [] })
    pythonRuntimeApi.status = async () => ({ schema: "killstata_python_runtime", version: 1, platform: "darwin", arch: "arm64", ready: true, mode: "isolated_venv", activePython: "/venv/bin/python", activeVersion: "3.12.8", activeSource: "kausal_venv", activeLabel: "Kausal", selectedPython: null, isolatedVenvPath: "/venv/bin/python", uvAvailable: true, requiredCoreCount: 20, missingPackages: [], incompatiblePackages: [], candidates: [], install: { phase: "idle", percent: 0, message: "" }, probedAt: 1 })
    api.mcpServers = async () => ({
      schema: "killstata_mcp_servers",
      version: 1,
      servers: [],
      builtinStata: STATA_UNAVAILABLE,
    })
    const host = renderStateful(() => EnvironmentSettings())
    host.render()
    await flushMicrotasks()
    const el = host.render()
    const html = renderToStaticMarkup(el)
    expect(html).toContain("Stata")
    expect(html).toContain("未检测到本机 Stata")
    expect(html).not.toContain('role="alert"')
    expect(html).not.toContain('role="status"')

    const switches = findElements(el, (n) => n.props?.label === "启用内置 Stata")
    expect(switches).toHaveLength(1)
    expect(switches[0]!.props.disabled).toBe(true)
    expect(switches[0]!.props.checked).toBe(false)
    host.unmount()
  })

  test("renders available Stata, toggles switch, updates approval mode, and expands tools", async () => {
    mockStore()
    api.runtimeEnvironment = async () => ({ schema: "killstata_runtime_environment", version: 1, platform: "darwin", arch: "arm64", pythonVersion: "3.12.8", pythonReady: true, corePackages: [], workspaceId: "ws-1", workspacePydeps: [], methodCatalog: [] })
    pythonRuntimeApi.status = async () => ({ schema: "killstata_python_runtime", version: 1, platform: "darwin", arch: "arm64", ready: true, mode: "isolated_venv", activePython: "/venv/bin/python", activeVersion: "3.12.8", activeSource: "kausal_venv", activeLabel: "Kausal", selectedPython: null, isolatedVenvPath: "/venv/bin/python", uvAvailable: true, requiredCoreCount: 20, missingPackages: [], incompatiblePackages: [], candidates: [], install: { phase: "idle", percent: 0, message: "" }, probedAt: 1 })
    api.mcpServers = async () => ({
      schema: "killstata_mcp_servers",
      version: 1,
      servers: [],
      builtinStata: STATA_AVAILABLE,
    })
    const updateCalls: Array<{ body: unknown; wsId: string | null | undefined }> = []
    api.updateBuiltinStata = async (body, wsId) => {
      updateCalls.push({ body, wsId })
      if (body.enabled === true) {
        return { schema: "killstata_builtin_stata", version: 1, builtinStata: STATA_CONNECTED }
      }
      return {
        schema: "killstata_builtin_stata",
        version: 1,
        builtinStata: { ...STATA_CONNECTED, approvalMode: body.approvalMode ?? "writes" },
      }
    }

    const host = renderStateful(() => EnvironmentSettings())
    host.render()
    await flushMicrotasks()
    let el = host.render()
    let html = renderToStaticMarkup(el)
    expect(html).toContain("Stata 18 MP · pystata")

    // Toggle switch ON
    const switchBtn = findElements(el, (n) => n.props?.label === "启用内置 Stata")[0]!
    expect(switchBtn.props.disabled).toBe(false)
    switchBtn.props.onToggle()
    await Promise.resolve()
    el = host.render()
    html = renderToStaticMarkup(el)
    expect(updateCalls[0]).toEqual({ body: { enabled: true }, wsId: "ws-1" })
    expect(html).toContain("已连接 · 2 个工具")

    // Change approval mode
    const approvalSelect = findElements(el, (n) => n.type === "select" && n.props?.["aria-label"] === "Stata 审批策略")[0]!
    approvalSelect.props.onChange({ target: { value: "approve" } })
    await Promise.resolve()
    el = host.render()
    expect(updateCalls[1]).toEqual({ body: { approvalMode: "approve" }, wsId: "ws-1" })

    // Expand tools list
    const expandBtn = findElements(el, (n) => n.type === "button" && n.props?.["aria-expanded"] === false && textContent(n).includes("Stata"))[0]!
    expandBtn.props.onClick()
    el = host.render()
    html = renderToStaticMarkup(el)
    expect(html).toContain("stata_info")
    expect(html).toContain("stata_run")
    expect(html).toContain("只读")
    host.unmount()
  })

  test("expands custom path editor and probes via probeBuiltinStata", async () => {
    mockStore()
    api.runtimeEnvironment = async () => ({ schema: "killstata_runtime_environment", version: 1, platform: "darwin", arch: "arm64", pythonVersion: "3.12.8", pythonReady: true, corePackages: [], workspaceId: "ws-1", workspacePydeps: [], methodCatalog: [] })
    pythonRuntimeApi.status = async () => ({ schema: "killstata_python_runtime", version: 1, platform: "darwin", arch: "arm64", ready: true, mode: "isolated_venv", activePython: "/venv/bin/python", activeVersion: "3.12.8", activeSource: "kausal_venv", activeLabel: "Kausal", selectedPython: null, isolatedVenvPath: "/venv/bin/python", uvAvailable: true, requiredCoreCount: 20, missingPackages: [], incompatiblePackages: [], candidates: [], install: { phase: "idle", percent: 0, message: "" }, probedAt: 1 })
    api.mcpServers = async () => ({
      schema: "killstata_mcp_servers",
      version: 1,
      servers: [],
      builtinStata: STATA_UNAVAILABLE,
    })
    const probeCalls: Array<{ body: unknown; wsId: string | null | undefined }> = []
    api.probeBuiltinStata = async (body, wsId) => {
      probeCalls.push({ body, wsId })
      return {
        schema: "killstata_builtin_stata_probe",
        version: 1,
        probe: STATA_UNAVAILABLE.probe,
        builtinStata: STATA_UNAVAILABLE,
      }
    }

    const host = renderStateful(() => EnvironmentSettings())
    host.render()
    await flushMicrotasks()
    let el = host.render()

    // Open custom path editor
    const setPathBtn = findElements(el, (n) => n.type === "button" && textContent(n).includes("指定目录"))[0]!
    setPathBtn.props.onClick()
    el = host.render()

    const pathInput = findElements(el, (n) => n.type === "input" && n.props?.["aria-label"] === "Stata 安装目录")[0]!
    pathInput.props.onChange({ target: { value: "C:\\Program Files\\Stata18" } })
    el = host.render()

    const detectBtn = findElements(el, (n) => n.type === "button" && textContent(n) === "检测")[0]!
    detectBtn.props.onClick()
    await Promise.resolve()
    el = host.render()
    const html = renderToStaticMarkup(el)

    expect(probeCalls).toEqual([{ body: { customStataPath: "C:\\Program Files\\Stata18" }, wsId: "ws-1" }])
    expect(html).toContain("该目录未检测到可用的 Stata")
    host.unmount()
  })

  test("enables switch and carries customStataPath after probing valid custom path from unavailable state", async () => {
    mockStore()
    api.runtimeEnvironment = async () => ({ schema: "killstata_runtime_environment", version: 1, platform: "darwin", arch: "arm64", pythonVersion: "3.12.8", pythonReady: true, corePackages: [], workspaceId: "ws-1", workspacePydeps: [], methodCatalog: [] })
    pythonRuntimeApi.status = async () => ({ schema: "killstata_python_runtime", version: 1, platform: "darwin", arch: "arm64", ready: true, mode: "isolated_venv", activePython: "/venv/bin/python", activeVersion: "3.12.8", activeSource: "kausal_venv", activeLabel: "Kausal", selectedPython: null, isolatedVenvPath: "/venv/bin/python", uvAvailable: true, requiredCoreCount: 20, missingPackages: [], incompatiblePackages: [], candidates: [], install: { phase: "idle", percent: 0, message: "" }, probedAt: 1 })
    api.mcpServers = async () => ({
      schema: "killstata_mcp_servers",
      version: 1,
      servers: [],
      builtinStata: STATA_UNAVAILABLE,
    })
    const customPath = "C:\\Program Files\\Stata18"
    const customProbe = {
      available: true,
      stataPath: customPath,
      version: "18",
      edition: "SE",
      backend: "pystata" as const,
      pystataAvailable: true,
      consoleAvailable: true,
      checkedAt: 4000,
    }
    api.probeBuiltinStata = async () => ({
      schema: "killstata_builtin_stata_probe",
      version: 1,
      probe: customProbe,
      // Simulate stale builtinStata.probe from unsaved config to ensure res.probe wins
      builtinStata: STATA_UNAVAILABLE,
    })
    const updateCalls: Array<{ body: unknown; wsId: string | null | undefined }> = []
    api.updateBuiltinStata = async (body, wsId) => {
      updateCalls.push({ body, wsId })
      return {
        schema: "killstata_builtin_stata",
        version: 1,
        builtinStata: {
          ...STATA_UNAVAILABLE,
          enabled: body.enabled ?? false,
          approvalMode: body.approvalMode ?? "writes",
          customStataPath: body.customStataPath ?? undefined,
          probe: customProbe,
          status: body.enabled ? "connected" : "disabled",
          tools: body.enabled ? STATA_CONNECTED.tools : [],
        },
      }
    }

    const host = renderStateful(() => EnvironmentSettings())
    host.render()
    await flushMicrotasks()
    let el = host.render()

    // Initially unavailable -> switch disabled
    expect(findElements(el, (n) => n.props?.label === "启用内置 Stata")[0]!.props.disabled).toBe(true)

    // Open custom path editor, enter valid path, click Detect
    findElements(el, (n) => n.type === "button" && textContent(n).includes("指定目录"))[0]!.props.onClick()
    el = host.render()
    findElements(el, (n) => n.type === "input" && n.props?.["aria-label"] === "Stata 安装目录")[0]!.props.onChange({
      target: { value: customPath },
    })
    el = host.render()
    findElements(el, (n) => n.type === "button" && textContent(n) === "检测")[0]!.props.onClick()
    await Promise.resolve()
    el = host.render()

    // Switch is immediately enabled and version/backend shown
    const htmlAfterProbe = renderToStaticMarkup(el)
    expect(htmlAfterProbe).toContain("Stata 18 SE · pystata")
    const switchBtn = findElements(el, (n) => n.props?.label === "启用内置 Stata")[0]!
    expect(switchBtn.props.disabled).toBe(false)

    // Changing approval mode carries customStataPath
    const approvalSelect = findElements(el, (n) => n.type === "select" && n.props?.["aria-label"] === "Stata 审批策略")[0]!
    approvalSelect.props.onChange({ target: { value: "prompt" } })
    await Promise.resolve()
    el = host.render()
    expect(updateCalls[0]).toEqual({ body: { approvalMode: "prompt", customStataPath: customPath }, wsId: "ws-1" })

    // Toggling switch ON carries customStataPath
    findElements(el, (n) => n.props?.label === "启用内置 Stata")[0]!.props.onToggle()
    await Promise.resolve()
    el = host.render()
    expect(updateCalls[1]).toEqual({ body: { enabled: true, customStataPath: customPath }, wsId: "ws-1" })
    expect(renderToStaticMarkup(el)).toContain("已连接 · 2 个工具")
    host.unmount()
  })

  test("disables all Stata controls in readOnlyDemo mode", async () => {
    mockStore({ readOnlyDemo: true })
    let called = false
    api.updateBuiltinStata = async () => {
      called = true
      return { builtinStata: STATA_CONNECTED }
    }
    api.probeBuiltinStata = async () => {
      called = true
      return { probe: STATA_AVAILABLE.probe, builtinStata: STATA_AVAILABLE }
    }

    const host = renderStateful(() => EnvironmentSettings({ initialBuiltinStata: STATA_AVAILABLE, staticView: true }))
    const el = host.render()

    const switchBtn = findElements(el, (n) => n.props?.label === "启用内置 Stata")[0]!
    const redetectBtn = findElements(el, (n) => n.type === "button" && textContent(n).includes("重新检测"))[0]!
    const approvalSelect = findElements(el, (n) => n.type === "select" && n.props?.["aria-label"] === "Stata 审批策略")[0]!
    const setPathBtn = findElements(el, (n) => n.type === "button" && textContent(n).includes("指定目录"))[0]!

    expect(switchBtn.props.disabled).toBe(true)
    expect(redetectBtn.props.disabled).toBe(true)
    expect(approvalSelect.props.disabled).toBe(true)
    expect(setPathBtn.props.disabled).toBe(true)

    switchBtn.props.onToggle()
    redetectBtn.props.onClick()
    await Promise.resolve()
    expect(called).toBe(false)
    host.unmount()
  })
})

const R_UNAVAILABLE: BuiltinRMcpView = {
  id: "kausal_r",
  enabled: false,
  approvalMode: "writes",
  probe: {
    available: false,
    checkedAt: 1000,
  },
  status: "disabled",
  tools: [],
  updatedAt: 1000,
}

const R_AVAILABLE: BuiltinRMcpView = {
  id: "kausal_r",
  enabled: false,
  approvalMode: "writes",
  probe: {
    available: true,
    rscriptPath: "/opt/homebrew/bin/Rscript",
    version: "4.4.2",
    keyPackages: ["fixest", "did"],
    checkedAt: 2000,
  },
  status: "disabled",
  tools: [],
  updatedAt: 2000,
}

const R_CONNECTED: BuiltinRMcpView = {
  ...R_AVAILABLE,
  enabled: true,
  status: "connected",
  tools: [
    { name: "r_info", description: "Inspect R runtime", readOnly: true },
    { name: "r_inspect_data", description: "Inspect dataset", readOnly: true },
    { name: "r_lint_script", description: "Lint R script", readOnly: true },
    { name: "r_get_artifact", description: "Fetch cached artifact", readOnly: true },
    { name: "r_packages", description: "List installed R packages", readOnly: true },
    { name: "r_run", description: "Execute R script", readOnly: false },
  ],
  updatedAt: 3000,
}

describe("EnvironmentSettings builtin R card", () => {
  test("formatBuiltinRStatus & formatRProbeLabel format probe and runtime states", () => {
    expect(formatRProbeLabel(R_UNAVAILABLE.probe, "zh")).toBe("未检测到本机 R")
    expect(formatRProbeLabel(R_AVAILABLE.probe, "zh")).toBe("R 4.4.2")
    expect(formatBuiltinRStatus(R_UNAVAILABLE, "zh").label).toBe("未检测到本机 R")
    expect(formatBuiltinRStatus(R_AVAILABLE, "zh").label).toBe("R 4.4.2")
    expect(formatBuiltinRStatus(R_CONNECTED, "zh").label).toBe("已连接 · 6 个工具")
    expect(formatBuiltinRStatus({ ...R_CONNECTED, status: "connecting" }, "zh").label).toBe("连接中…")
    expect(formatBuiltinRStatus({ ...R_CONNECTED, status: "failed" }, "zh").label).toBe("连接失败")
  })

  test("renders unavailable R state with disabled switch and no error", async () => {
    mockStore()
    api.runtimeEnvironment = async () => ({ schema: "killstata_runtime_environment", version: 1, platform: "darwin", arch: "arm64", pythonVersion: "3.12.8", pythonReady: true, corePackages: [], workspaceId: "ws-1", workspacePydeps: [], methodCatalog: [] })
    pythonRuntimeApi.status = async () => ({ schema: "killstata_python_runtime", version: 1, platform: "darwin", arch: "arm64", ready: true, mode: "isolated_venv", activePython: "/venv/bin/python", activeVersion: "3.12.8", activeSource: "kausal_venv", activeLabel: "Kausal", selectedPython: null, isolatedVenvPath: "/venv/bin/python", uvAvailable: true, requiredCoreCount: 20, missingPackages: [], incompatiblePackages: [], candidates: [], install: { phase: "idle", percent: 0, message: "" }, probedAt: 1 })
    api.mcpServers = async () => ({
      schema: "killstata_mcp_servers",
      version: 1,
      servers: [],
      builtinR: R_UNAVAILABLE,
    })
    const host = renderStateful(() => EnvironmentSettings())
    host.render()
    await flushMicrotasks()
    const el = host.render()
    const html = renderToStaticMarkup(el)
    expect(html).toContain("未检测到本机 R")
    expect(html).not.toContain('role="alert"')
    expect(html).not.toContain('role="status"')

    const switches = findElements(el, (n) => n.props?.label === "启用内置 R")
    expect(switches).toHaveLength(1)
    expect(switches[0]!.props.disabled).toBe(true)
    expect(switches[0]!.props.checked).toBe(false)
    host.unmount()
  })

  test("renders available R, toggles switch, updates approval mode, and expands 6 tools", async () => {
    mockStore()
    api.runtimeEnvironment = async () => ({ schema: "killstata_runtime_environment", version: 1, platform: "darwin", arch: "arm64", pythonVersion: "3.12.8", pythonReady: true, corePackages: [], workspaceId: "ws-1", workspacePydeps: [], methodCatalog: [] })
    pythonRuntimeApi.status = async () => ({ schema: "killstata_python_runtime", version: 1, platform: "darwin", arch: "arm64", ready: true, mode: "isolated_venv", activePython: "/venv/bin/python", activeVersion: "3.12.8", activeSource: "kausal_venv", activeLabel: "Kausal", selectedPython: null, isolatedVenvPath: "/venv/bin/python", uvAvailable: true, requiredCoreCount: 20, missingPackages: [], incompatiblePackages: [], candidates: [], install: { phase: "idle", percent: 0, message: "" }, probedAt: 1 })
    api.mcpServers = async () => ({
      schema: "killstata_mcp_servers",
      version: 1,
      servers: [],
      builtinR: R_AVAILABLE,
    })
    const updateCalls: Array<{ body: unknown; wsId: string | null | undefined }> = []
    api.updateBuiltinR = async (body, wsId) => {
      updateCalls.push({ body, wsId })
      if (body.enabled === true) {
        return { schema: "killstata_builtin_r", version: 1, builtinR: R_CONNECTED }
      }
      return {
        schema: "killstata_builtin_r",
        version: 1,
        builtinR: { ...R_CONNECTED, approvalMode: body.approvalMode ?? "writes" },
      }
    }

    const host = renderStateful(() => EnvironmentSettings())
    host.render()
    await flushMicrotasks()
    let el = host.render()
    let html = renderToStaticMarkup(el)
    expect(html).toContain("R 4.4.2")

    // Toggle switch ON
    const switchBtn = findElements(el, (n) => n.props?.label === "启用内置 R")[0]!
    expect(switchBtn.props.disabled).toBe(false)
    switchBtn.props.onToggle()
    await Promise.resolve()
    el = host.render()
    html = renderToStaticMarkup(el)
    expect(updateCalls[0]).toEqual({ body: { enabled: true }, wsId: "ws-1" })
    expect(html).toContain("已连接 · 6 个工具")

    // Change approval mode
    const approvalSelect = findElements(el, (n) => n.type === "select" && n.props?.["aria-label"] === "R 审批策略")[0]!
    approvalSelect.props.onChange({ target: { value: "approve" } })
    await Promise.resolve()
    el = host.render()
    expect(updateCalls[1]).toEqual({ body: { approvalMode: "approve" }, wsId: "ws-1" })

    // Expand tools list
    const expandBtn = findElements(el, (n) => n.type === "button" && n.props?.["aria-expanded"] === false && textContent(n).includes("已连接 · 6 个工具"))[0]!
    expandBtn.props.onClick()
    el = host.render()
    html = renderToStaticMarkup(el)
    expect(html).toContain("r_info")
    expect(html).toContain("r_run")
    expect(html).toContain("只读")
    host.unmount()
  })

  test("enables switch and carries customRPath after probing valid custom path from unavailable state", async () => {
    mockStore()
    api.runtimeEnvironment = async () => ({ schema: "killstata_runtime_environment", version: 1, platform: "darwin", arch: "arm64", pythonVersion: "3.12.8", pythonReady: true, corePackages: [], workspaceId: "ws-1", workspacePydeps: [], methodCatalog: [] })
    pythonRuntimeApi.status = async () => ({ schema: "killstata_python_runtime", version: 1, platform: "darwin", arch: "arm64", ready: true, mode: "isolated_venv", activePython: "/venv/bin/python", activeVersion: "3.12.8", activeSource: "kausal_venv", activeLabel: "Kausal", selectedPython: null, isolatedVenvPath: "/venv/bin/python", uvAvailable: true, requiredCoreCount: 20, missingPackages: [], incompatiblePackages: [], candidates: [], install: { phase: "idle", percent: 0, message: "" }, probedAt: 1 })
    api.mcpServers = async () => ({
      schema: "killstata_mcp_servers",
      version: 1,
      servers: [],
      builtinR: R_UNAVAILABLE,
    })
    const customPath = "C:\\Program Files\\R\\R-4.4.2"
    const customProbe = {
      available: true,
      rscriptPath: `${customPath}\\bin\\Rscript.exe`,
      version: "4.4.2",
      checkedAt: 4000,
    }
    api.probeBuiltinR = async () => ({
      schema: "killstata_builtin_r_probe",
      version: 1,
      probe: customProbe,
      // Simulate stale builtinR.probe from unsaved config to ensure res.probe wins
      builtinR: R_UNAVAILABLE,
    })
    const updateCalls: Array<{ body: unknown; wsId: string | null | undefined }> = []
    api.updateBuiltinR = async (body, wsId) => {
      updateCalls.push({ body, wsId })
      return {
        schema: "killstata_builtin_r",
        version: 1,
        builtinR: {
          ...R_UNAVAILABLE,
          enabled: body.enabled ?? false,
          approvalMode: body.approvalMode ?? "writes",
          customRPath: body.customRPath ?? undefined,
          probe: customProbe,
          status: body.enabled ? "connected" : "disabled",
          tools: body.enabled ? R_CONNECTED.tools : [],
        },
      }
    }

    const host = renderStateful(() => EnvironmentSettings())
    host.render()
    await flushMicrotasks()
    let el = host.render()

    // Initially unavailable -> switch disabled
    expect(findElements(el, (n) => n.props?.label === "启用内置 R")[0]!.props.disabled).toBe(true)

    // Open custom path editor, enter valid path, click Detect
    findElements(el, (n) => n.type === "button" && textContent(n).includes("指定目录"))[0]!.props.onClick()
    el = host.render()
    findElements(el, (n) => n.type === "input" && n.props?.["aria-label"] === "R 安装目录")[0]!.props.onChange({
      target: { value: customPath },
    })
    el = host.render()
    findElements(el, (n) => n.type === "button" && textContent(n) === "检测")[0]!.props.onClick()
    await Promise.resolve()
    el = host.render()

    // Switch is immediately enabled and version shown
    const htmlAfterProbe = renderToStaticMarkup(el)
    expect(htmlAfterProbe).toContain("R 4.4.2")
    const switchBtn = findElements(el, (n) => n.props?.label === "启用内置 R")[0]!
    expect(switchBtn.props.disabled).toBe(false)

    // Changing approval mode carries customRPath
    const approvalSelect = findElements(el, (n) => n.type === "select" && n.props?.["aria-label"] === "R 审批策略")[0]!
    approvalSelect.props.onChange({ target: { value: "prompt" } })
    await Promise.resolve()
    el = host.render()
    expect(updateCalls[0]).toEqual({ body: { approvalMode: "prompt", customRPath: customPath }, wsId: "ws-1" })

    // Toggling switch ON carries customRPath
    findElements(el, (n) => n.props?.label === "启用内置 R")[0]!.props.onToggle()
    await Promise.resolve()
    el = host.render()
    expect(updateCalls[1]).toEqual({ body: { enabled: true, customRPath: customPath }, wsId: "ws-1" })
    expect(renderToStaticMarkup(el)).toContain("已连接 · 6 个工具")
    host.unmount()
  })

  test("disables all R controls in readOnlyDemo mode", async () => {
    mockStore({ readOnlyDemo: true })
    let called = false
    api.updateBuiltinR = async () => {
      called = true
      return { builtinR: R_CONNECTED }
    }
    api.probeBuiltinR = async () => {
      called = true
      return { probe: R_AVAILABLE.probe, builtinR: R_AVAILABLE }
    }

    const host = renderStateful(() => EnvironmentSettings({ initialBuiltinR: R_AVAILABLE, staticView: true }))
    const el = host.render()

    const switchBtn = findElements(el, (n) => n.props?.label === "启用内置 R")[0]!
    const redetectBtn = findElements(el, (n) => n.type === "button" && textContent(n).includes("重新检测"))[0]!
    const approvalSelect = findElements(el, (n) => n.type === "select" && n.props?.["aria-label"] === "R 审批策略")[0]!
    const setPathBtn = findElements(el, (n) => n.type === "button" && textContent(n).includes("指定目录"))[0]!

    expect(switchBtn.props.disabled).toBe(true)
    expect(redetectBtn.props.disabled).toBe(true)
    expect(approvalSelect.props.disabled).toBe(true)
    expect(setPathBtn.props.disabled).toBe(true)

    switchBtn.props.onToggle()
    redetectBtn.props.onClick()
    await Promise.resolve()
    expect(called).toBe(false)
    host.unmount()
  })

  test("sends explicit null custom path when clearing input and clicking Detect for Stata and R", async () => {
    mockStore()
    api.runtimeEnvironment = async () => ({ schema: "killstata_runtime_environment", version: 1, platform: "darwin", arch: "arm64", pythonVersion: "3.12.8", pythonReady: true, corePackages: [], workspaceId: "ws-1", workspacePydeps: [], methodCatalog: [] })
    pythonRuntimeApi.status = async () => ({ schema: "killstata_python_runtime", version: 1, platform: "darwin", arch: "arm64", ready: true, mode: "isolated_venv", activePython: "/venv/bin/python", activeVersion: "3.12.8", activeSource: "kausal_venv", activeLabel: "Kausal", selectedPython: null, isolatedVenvPath: "/venv/bin/python", uvAvailable: true, requiredCoreCount: 20, missingPackages: [], incompatiblePackages: [], candidates: [], install: { phase: "idle", percent: 0, message: "" }, probedAt: 1 })
    api.mcpServers = async () => ({
      schema: "killstata_mcp_servers",
      version: 1,
      servers: [],
      builtinStata: { ...STATA_AVAILABLE, customStataPath: "/custom/stata" },
      builtinR: { ...R_AVAILABLE, customRPath: "/custom/r" },
    })
    const stataProbeCalls: unknown[] = []
    const rProbeCalls: unknown[] = []
    api.probeBuiltinStata = async (body) => {
      stataProbeCalls.push(body)
      return { schema: "killstata_builtin_stata_probe", version: 1, probe: STATA_AVAILABLE.probe }
    }
    api.probeBuiltinR = async (body) => {
      rProbeCalls.push(body)
      return { schema: "killstata_builtin_r_probe", version: 1, probe: R_AVAILABLE.probe }
    }

    const host = renderStateful(() => EnvironmentSettings())
    host.render()
    await flushMicrotasks()
    let el = host.render()

    // Open both custom path editors
    const setPathBtns = findElements(el, (n) => n.type === "button" && textContent(n).includes("指定目录"))
    expect(setPathBtns).toHaveLength(2)
    setPathBtns[0]!.props.onClick()
    setPathBtns[1]!.props.onClick()
    el = host.render()

    // Clear both inputs
    findElements(el, (n) => n.type === "input" && n.props?.["aria-label"] === "Stata 安装目录")[0]!.props.onChange({
      target: { value: "   " },
    })
    findElements(el, (n) => n.type === "input" && n.props?.["aria-label"] === "R 安装目录")[0]!.props.onChange({
      target: { value: "" },
    })
    el = host.render()

    // Click Detect for Stata then R
    const detectBtns = findElements(el, (n) => n.type === "button" && textContent(n) === "检测")
    expect(detectBtns).toHaveLength(2)
    detectBtns[0]!.props.onClick()
    await Promise.resolve()
    el = host.render()
    findElements(el, (n) => n.type === "button" && textContent(n) === "检测")[1]!.props.onClick()
    await Promise.resolve()

    expect(stataProbeCalls).toEqual([{ customStataPath: null }])
    expect(rProbeCalls).toEqual([{ customRPath: null }])
    host.unmount()
  })
})

function mockSettingsView(defaultApprovalPolicy?: DefaultApprovalPolicy): SettingsView {
  return {
    provider: "deepseek",
    model: "deepseek-chat",
    region: "cn",
    defaultApprovalPolicy,
    providers: [],
  }
}

describe("GeneralSettings default approval policy", () => {
  test("loads policy from api.settings and saves when switching across all 3 modes", async () => {
    mockStore()
    api.settings = async () => mockSettingsView("ask")
    const savedBodies: unknown[] = []
    api.saveSettings = async (body: unknown) => {
      savedBodies.push(body)
      const next = (body as { defaultApprovalPolicy?: DefaultApprovalPolicy }).defaultApprovalPolicy
      return mockSettingsView(next)
    }

    const host = renderStateful(() => GeneralSettings())
    host.render()
    await Promise.resolve()
    let el = host.render()
    let html = renderToStaticMarkup(el)
    expect(html).toContain("默认审批权限")
    expect(html).toContain("工作区命令与文件写入均先询问")

    const findApprovalPill = (root: React.ReactElement<any>) =>
      findElements(root, (n) => n.props?.id === "default-approval")[0]!

    let pill = findApprovalPill(el)
    expect(pill.props.value).toBe("ask")
    expect(pill.props.disabled).toBe(false)

    // Switch to auto
    pill.props.onChange("auto")
    await Promise.resolve()
    el = host.render()
    html = renderToStaticMarkup(el)
    expect(savedBodies[0]).toEqual({ defaultApprovalPolicy: "auto" })
    expect(findApprovalPill(el).props.value).toBe("auto")
    expect(html).toContain("工作区常规离线计算自动放行，联网、装包与外部工具写入操作仍询问")

    // Switch to workspace_auto
    findApprovalPill(el).props.onChange("workspace_auto")
    await Promise.resolve()
    el = host.render()
    html = renderToStaticMarkup(el)
    expect(savedBodies[1]).toEqual({ defaultApprovalPolicy: "workspace_auto" })
    expect(findApprovalPill(el).props.value).toBe("workspace_auto")
    expect(html).toContain("工作区离线计算与内置 Stata/R 执行免弹窗，仍守原始数据只读与防删保护")

    host.unmount()
  })

  test("defaults to auto and disables selector in readOnlyDemo mode without calling API", async () => {
    mockStore({ readOnlyDemo: true })
    let called = false
    api.settings = async () => {
      called = true
      return mockSettingsView("ask")
    }
    api.saveSettings = async () => {
      called = true
      return mockSettingsView("workspace_auto")
    }

    const host = renderStateful(() => GeneralSettings())
    host.render()
    await Promise.resolve()
    const el = host.render()
    const pill = findElements(el, (n) => n.props?.id === "default-approval")[0]!
    expect(pill.props.value).toBe("auto")
    expect(pill.props.disabled).toBe(true)

    pill.props.onChange("workspace_auto")
    await Promise.resolve()
    expect(called).toBe(false)
    host.unmount()
  })
})

describe("CommandPalette quick commands", () => {
  test("includes Skill 设置 and MCP 设置 commands", () => {
    mockStore()
    setPrefs({ language: "zh" })
    const html = renderToStaticMarkup(<CommandPaletteDialog onOpenCreateProject={() => {}} />)
    expect(html).toContain("Skill 设置")
    expect(html).toContain("MCP 设置")
  })
})
