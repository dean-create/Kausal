import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type {
  McpServersResponse,
  McpServerView,
  SkillsCatalogView,
  SkillSummary,
  WorkspaceInfo,
} from "../../../packages/contract/src"
import { api } from "../src/api"
import { CommandPaletteDialog } from "../src/components/CommandPalette"
import {
  buildMcpUpsertPayload,
  formatMcpArgs,
  formatMcpStatus,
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
import { parsePrefs, setPrefs } from "../src/prefs"
import * as storeMod from "../src/store"

const savedApi = { ...api }
const restores: (() => void)[] = []

afterEach(() => {
  Object.assign(api, savedApi)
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

describe("prefs & Settings 7-tab navigation", () => {
  test("parsePrefs accepts skills and mcp tabs", () => {
    expect(parsePrefs({ settingsTab: "skills" }).settingsTab).toBe("skills")
    expect(parsePrefs({ settingsTab: "mcp" }).settingsTab).toBe("mcp")
  })

  test("SettingsShell renders all 8 tabs in order", () => {
    mockStore()
    setPrefs({ settingsTab: "skills", language: "zh" })
    const html = renderToStaticMarkup(<SettingsShell />)
    const labels = ["通用", "模型", "Skill", "MCP", "研究约定", "期刊排版", "项目与数据", "方法与环境"]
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
    expect(html).toContain("text-red-600")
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
