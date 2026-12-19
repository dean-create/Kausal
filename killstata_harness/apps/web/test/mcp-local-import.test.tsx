import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type {
  McpImportLocalResponse,
  McpLocalSourcesResponse,
  McpLocalSourceSummary,
  McpServersResponse,
  WorkspaceInfo,
} from "../../../packages/contract/src"
import { api } from "../src/api"
import { formatLocalImportResult, McpLocalImport } from "../src/components/McpJsonImport"
import { McpSettings } from "../src/components/McpSettings"
import { SettingsShell } from "../src/components/Settings"
import { setPrefs } from "../src/prefs"
import * as storeMod from "../src/store"

const savedApi = { ...api }
const restores: (() => void)[] = []

afterEach(() => {
  Object.assign(api, savedApi)
  for (const r of restores.splice(0)) r()
  setPrefs({ settingsTab: "model", language: "zh" })
})

function stubDomGlobals() {
  const listeners = new Set<(e: any) => void>()
  const savedDoc = Object.getOwnPropertyDescriptor(globalThis, "document")
  const savedWin = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "document", {
    value: {
      activeElement: null,
      documentElement: { setAttribute() {}, removeAttribute() {}, style: { setProperty() {} } },
      addEventListener() {},
      removeEventListener() {},
    },
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, "window", {
    value: {
      location: { search: "" },
      addEventListener: (_t: string, fn: (e: any) => void) => listeners.add(fn),
      removeEventListener: (_t: string, fn: (e: any) => void) => listeners.delete(fn),
    },
    configurable: true,
    writable: true,
  })
  restores.push(() => {
    if (savedDoc) Object.defineProperty(globalThis, "document", savedDoc)
    else delete (globalThis as any).document
    if (savedWin) Object.defineProperty(globalThis, "window", savedWin)
    else delete (globalThis as any).window
  })
  return { listeners }
}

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
    useId() { const i = cursor++; return (cells[i] ??= `:mli-${++idSeq}:`) },
    useState(init: any) {
      const i = cursor++
      if (!(i in cells)) cells[i] = { value: typeof init === "function" ? init() : init }
      return [cells[i].value, (v: any) => { cells[i].value = typeof v === "function" ? v(cells[i].value) : v }]
    },
    useRef(init: any) { const i = cursor++; return (cells[i] ??= { value: { current: init } }).value },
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
    useSyncExternalStore(_sub: any, snap: any) { cursor++; return snap() },
  }

  const render = () => {
    cursor = 0
    idSeq = 0
    pendingEffects = []
    const prevH = internal.H
    internal.H = dispatcher
    let out: T
    try { out = renderFn() } finally { internal.H = prevH }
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
    unmount() { for (const c of cleanups.splice(0)) c() },
  }
}

function findElements(node: unknown, predicate: (el: React.ReactElement<any>) => boolean, out: React.ReactElement<any>[] = []): React.ReactElement<any>[] {
  if (!node || typeof node !== "object") return out
  if (Array.isArray(node)) { for (const item of node) findElements(item, predicate, out); return out }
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

const SAMPLE_SOURCES: McpLocalSourceSummary[] = [
  { sourceId: "claude_desktop", label: "Claude Desktop", detected: false, servers: [] },
  {
    sourceId: "claude_code",
    label: "Claude Code",
    detected: true,
    servers: [
      { id: "filesystem", transport: "stdio", summary: "npx", alreadyExists: false, reserved: false, hasSecretEnvOrHeaders: true },
      { id: "existing_mcp", transport: "http", summary: "https://api.example.com", alreadyExists: true, reserved: false, hasSecretEnvOrHeaders: false },
      { id: "kausal_stata", transport: "stdio", summary: "python", alreadyExists: false, reserved: true, hasSecretEnvOrHeaders: false },
    ],
  },
  {
    sourceId: "codex",
    label: "Codex",
    detected: true,
    servers: [
      { id: "codex_srv", transport: "http", summary: "https://mcp.codex.test", alreadyExists: false, reserved: false, hasSecretEnvOrHeaders: true },
    ],
  },
  { sourceId: "antigravity", label: "Antigravity", detected: false, servers: [] },
]

describe("formatLocalImportResult", () => {
  test("formats concise zh/en import summary messages", () => {
    expect(formatLocalImportResult({
      sourceId: "claude_code",
      importedIds: ["a", "b"],
      skipped: [{ id: "c", reason: "already_exists" }],
    }, "zh")).toBe("已导入 2 项，跳过 1 项同名")

    expect(formatLocalImportResult({
      sourceId: "codex",
      importedIds: ["a"],
      skipped: [],
    }, "zh")).toBe("已导入 1 项")

    expect(formatLocalImportResult({
      sourceId: "codex",
      importedIds: [],
      skipped: [{ id: "kausal_stata", reason: "reserved" }],
    }, "zh")).toBe("未导入新项，跳过 1 项保留")

    expect(formatLocalImportResult({
      sourceId: "codex",
      importedIds: ["ok_srv"],
      skipped: [
        { id: "dup", reason: "already_exists" },
        { id: "kausal_r", reason: "reserved" },
        { id: "bad", reason: "invalid" },
      ],
    }, "zh")).toBe("已导入 1 项，跳过 1 项同名、1 项保留、1 项无效")

    expect(formatLocalImportResult({
      sourceId: "claude_desktop",
      importedIds: ["a", "b"],
      skipped: [{ id: "c", reason: "already_exists" }, { id: "bad", reason: "invalid" }],
    }, "en")).toBe("Imported 2, skipped 1 existing, 1 invalid")
  })
})

describe("McpSettings & McpLocalImport", () => {
  test("never auto-probes local MCP sources on mount; only probes when user clicks 从本机导入", async () => {
    mockStore()
    const empty: McpServersResponse = { schema: "killstata_mcp_servers", version: 1, revision: 2, servers: [] }
    api.mcpServers = async () => empty
    let probeCalls = 0
    api.mcpLocalSources = async (): Promise<McpLocalSourcesResponse> => {
      probeCalls += 1
      return { schema: "killstata_mcp_local_sources", version: 1, revision: 2, sources: SAMPLE_SOURCES }
    }

    const host = renderStateful(() => McpSettings())
    host.render()
    await Promise.resolve()
    const el = host.render()
    const html = renderToStaticMarkup(el)

    expect(html).toContain("从本机导入")
    expect(probeCalls).toBe(0)

    // Click 从本机导入 opens McpLocalImport modal
    const triggerBtn = findElements(el, (n) => n.type === "button" && textContent(n).includes("从本机导入"))[0]!
    triggerBtn.props.onClick()
    const afterClick = host.render()
    const modalEl = findElements(afterClick, (n) => n.type === McpLocalImport)[0]
    expect(modalEl).toBeDefined()
    expect(modalEl!.props.open).toBe(true)
    host.unmount()
  })

  test("McpLocalImport probes on mount, selects first importable source, switches tabs, and triggers import", async () => {
    stubDomGlobals()
    let probeCalls = 0
    api.mcpLocalSources = async (): Promise<McpLocalSourcesResponse> => {
      probeCalls += 1
      return { schema: "killstata_mcp_local_sources", version: 1, revision: 4, sources: SAMPLE_SOURCES }
    }
    const syncedRevs: number[] = []
    const importCalls: Array<{ sourceId: string; serverIds: string[] }> = []

    const host = renderStateful(() => {
      const outer = McpLocalImport({
        open: true,
        lang: "zh",
        busy: false,
        conflict: false,
        onRevisionSync: (rev) => syncedRevs.push(rev),
        onImport: (sourceId, serverIds) => importCalls.push({ sourceId, serverIds }),
        onClose: () => {},
        onRefreshConflict: () => {},
      })
      return outer ? (outer.type as any)(outer.props) : null
    })

    // First render: loading state
    const loadingHtml = renderToStaticMarkup(host.render())
    expect(loadingHtml).toContain("正在检测本机配置…")
    expect(probeCalls).toBe(1)

    await Promise.resolve()
    await Promise.resolve()
    let el = host.render()
    // Second render applies pickInitialSourceId effect
    el = host.render()
    const html = renderToStaticMarkup(el)

    expect(syncedRevs).toEqual([4])
    expect(html).toContain("Claude Desktop")
    expect(html).toContain("Claude Code")
    expect(html).toContain("Codex")
    expect(html).toContain("Antigravity")
    expect(html).toContain("filesystem")
    expect(html).toContain("STDIO")
    expect(html).toContain("npx")
    expect(html).toContain("已存在")
    expect(html).toContain("内置保留")
    expect(html).toContain("导入（1）")

    // Existing & reserved checkboxes are disabled
    const existingCb = findElements(el, (n) => n.type === "input" && n.props?.["aria-label"] === "existing_mcp")[0]!
    const reservedCb = findElements(el, (n) => n.type === "input" && n.props?.["aria-label"] === "kausal_stata")[0]!
    const importableCb = findElements(el, (n) => n.type === "input" && n.props?.["aria-label"] === "filesystem")[0]!
    expect(existingCb.props.disabled).toBe(true)
    expect(reservedCb.props.disabled).toBe(true)
    expect(importableCb.props.disabled).toBe(false)
    expect(importableCb.props.checked).toBe(true)

    // Switch tab to Codex
    const codexTab = findElements(el, (n) => n.type === "button" && n.props?.role === "tab" && textContent(n).includes("Codex"))[0]!
    codexTab.props.onClick()
    el = host.render()
    const codexHtml = renderToStaticMarkup(el)
    expect(codexHtml).toContain("codex_srv")
    expect(codexHtml).toContain("https://mcp.codex.test")

    // Click Import button
    const importBtn = findElements(el, (n) => n.type === "button" && textContent(n).startsWith("导入"))[0]!
    importBtn.props.onClick()
    expect(importCalls).toEqual([{ sourceId: "codex", serverIds: ["codex_srv"] }])
    host.unmount()
  })

  test("McpLocalImport renders minimalist empty state when no local configs detected", () => {
    stubDomGlobals()
    const emptySources: McpLocalSourceSummary[] = [
      { sourceId: "claude_desktop", label: "Claude Desktop", detected: false, servers: [] },
      { sourceId: "claude_code", label: "Claude Code", detected: false, servers: [] },
      { sourceId: "codex", label: "Codex", detected: false, servers: [] },
      { sourceId: "antigravity", label: "Antigravity", detected: false, servers: [] },
    ]
    const host = renderStateful(() => {
      const outer = McpLocalImport({
        open: true,
        lang: "zh",
        loading: false,
        busy: false,
        conflict: false,
        sources: emptySources,
        onImport: () => {},
        onClose: () => {},
        onRefreshConflict: () => {},
      })
      return outer ? (outer.type as any)(outer.props) : null
    })
    const el = host.render()
    const html = renderToStaticMarkup(el)
    expect(html).toContain("未检测到可导入的本机配置")
    const importBtn = findElements(el, (n) => n.type === "button" && textContent(n) === "导入")[0]!
    expect(importBtn.props.disabled).toBe(true)
    host.unmount()
  })

  test("McpSettings completes local import, updates server list, and renders 1-line result summary", async () => {
    mockStore()
    api.mcpServers = async () => ({ schema: "killstata_mcp_servers", version: 1, revision: 1, servers: [] })
    const importReqs: unknown[] = []
    api.importLocalMcp = async (body): Promise<McpImportLocalResponse> => {
      importReqs.push(body)
      return {
        schema: "killstata_mcp_servers",
        version: 1,
        revision: 2,
        servers: [
          {
            id: "filesystem",
            name: "filesystem",
            transport: "stdio",
            enabled: false,
            approvalMode: "writes",
            command: "npx",
            status: "disabled",
            tools: [],
            updatedAt: 5000,
          },
        ],
        importSummary: {
          sourceId: "claude_code",
          importedIds: ["filesystem"],
          skipped: [{ id: "existing_mcp", reason: "already_exists" }],
        },
      }
    }

    const host = renderStateful(() => McpSettings())
    host.render()
    await Promise.resolve()
    let el = host.render()

    const triggerBtn = findElements(el, (n) => n.type === "button" && textContent(n).includes("从本机导入"))[0]!
    triggerBtn.props.onClick()
    el = host.render()

    const modalEl = findElements(el, (n) => n.type === McpLocalImport)[0]!
    modalEl.props.onImport("claude_code", ["filesystem"])
    await Promise.resolve()
    el = host.render()
    const html = renderToStaticMarkup(el)

    expect(importReqs).toEqual([{ sourceId: "claude_code", serverIds: ["filesystem"], expectedRevision: 1 }])
    expect(html).toContain("已导入 1 项，跳过 1 项同名")
    expect(html).toContain("filesystem")
    expect(html).toContain("已停用")
    host.unmount()
  })

  test("McpLocalImport joins nested modal Esc stack without closing SettingsShell", () => {
    const { listeners } = stubDomGlobals()

    const closeSettingsSpy = spyOn(storeMod, "closeSettings").mockImplementation(() => {})
    restores.push(() => closeSettingsSpy.mockRestore())
    mockStore()
    api.settings = async () => ({ provider: "deepseek", model: "deepseek-chat", region: "default", providers: [] })

    const shell = renderStateful(() => SettingsShell())
    shell.render()

    let localClosed = 0
    const subLocal = renderStateful(() => {
      const outer = McpLocalImport({
        open: true,
        lang: "zh",
        loading: false,
        busy: false,
        conflict: false,
        sources: SAMPLE_SOURCES,
        onImport: () => {},
        onClose: () => { localClosed++ },
        onRefreshConflict: () => {},
      })
      return outer ? (outer.type as any)(outer.props) : null
    })
    const tree = subLocal.render()
    const backdrop = findElements(tree, (el) => el.type === "button" && String(el.props.className ?? "").includes("bg-black/40"))[0]
    expect(backdrop).toBeDefined()

    // First Esc closes ONLY McpLocalImport, NOT SettingsShell
    for (const fn of [...listeners]) fn({ key: "Escape", defaultPrevented: false, stopPropagation: () => {} })
    expect(localClosed).toBe(1)
    expect(closeSettingsSpy).toHaveBeenCalledTimes(0)
    subLocal.unmount()

    // Second Esc closes SettingsShell
    for (const fn of [...listeners]) fn({ key: "Escape", defaultPrevented: false, stopPropagation: () => {} })
    expect(closeSettingsSpy).toHaveBeenCalledTimes(1)
    shell.unmount()
  })

  test("McpLocalImport renders top-level error and 409 conflict banner with refresh action", () => {
    stubDomGlobals()
    let refreshed = 0
    const host = renderStateful(() => {
      const outer = McpLocalImport({
        open: true,
        lang: "zh",
        loading: false,
        busy: false,
        conflict: true,
        error: "拒绝读取符号链接配置文件",
        sources: SAMPLE_SOURCES,
        onImport: () => {},
        onClose: () => {},
        onRefreshConflict: () => { refreshed++ },
      })
      return outer ? (outer.type as any)(outer.props) : null
    })
    const el = host.render()
    const html = renderToStaticMarkup(el)
    expect(html).toContain("拒绝读取符号链接配置文件")
    expect(html).toContain("内容已被其他窗口更新，请刷新后重试")
    const refreshBtn = findElements(el, (n) => n.type === "button" && textContent(n) === "刷新")[0]!
    refreshBtn.props.onClick()
    expect(refreshed).toBe(1)
    host.unmount()
  })

  test("preserves cwd when toggling enabled or changing approval mode on imported stdio server", async () => {
    mockStore()
    const importedServer = {
      id: "with_cwd",
      name: "with_cwd",
      transport: "stdio" as const,
      enabled: false,
      approvalMode: "writes" as const,
      command: "node",
      args: ["server.js"],
      cwd: "/opt/my-mcp-dir",
      status: "disabled" as const,
      tools: [],
      updatedAt: 6000,
    }
    api.mcpServers = async () => ({
      schema: "killstata_mcp_servers",
      version: 1,
      revision: 3,
      servers: [importedServer],
    })
    const updates: Array<{ id: string; body: any }> = []
    api.updateMcpServer = async (id, body) => {
      updates.push({ id, body })
      return {
        schema: "killstata_mcp_servers",
        version: 1,
        revision: 4,
        servers: [{ ...importedServer, enabled: Boolean(body.enabled), approvalMode: body.approvalMode ?? "writes", cwd: body.cwd }],
      }
    }

    const host = renderStateful(() => McpSettings())
    host.render()
    await Promise.resolve()
    let el = host.render()

    const switchBtn = findElements(el, (n) => n.props?.label === "启用 MCP with_cwd")[0]!
    switchBtn.props.onToggle()
    await Promise.resolve()
    el = host.render()

    const approvalSelect = findElements(el, (n) => n.type === "select" && n.props?.["aria-label"] === "with_cwd 审批策略")[0]!
    approvalSelect.props.onChange({ target: { value: "prompt" } })
    await Promise.resolve()

    expect(updates).toHaveLength(2)
    expect(updates[0]!.body.cwd).toBe("/opt/my-mcp-dir")
    expect(updates[0]!.body.enabled).toBe(true)
    expect(updates[1]!.body.cwd).toBe("/opt/my-mcp-dir")
    expect(updates[1]!.body.approvalMode).toBe("prompt")
    host.unmount()
  })

  test("disables 从本机导入 button in readOnlyDemo mode", async () => {
    mockStore({ readOnlyDemo: true })
    api.mcpServers = async () => ({ schema: "killstata_mcp_servers", version: 1, servers: [] })
    const host = renderStateful(() => McpSettings())
    host.render()
    await Promise.resolve()
    const el = host.render()
    const triggerBtn = findElements(el, (n) => n.type === "button" && textContent(n).includes("从本机导入"))[0]!
    expect(triggerBtn.props.disabled).toBe(true)
    host.unmount()
  })
})
