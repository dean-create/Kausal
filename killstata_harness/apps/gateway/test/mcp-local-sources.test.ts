import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  importLocalMcpSource,
  MAX_LOCAL_MCP_FILE_BYTES,
  probeLocalMcpSources,
  resolveLocalMcpSourceFiles,
} from "../src/mcp-local-sources"
import {
  listConfiguredMcpIds,
  listMcpServers,
  McpRegistryError,
  readMcpStore,
  renderMcpServersToml,
  SECRET_MASK,
  upsertMcpServer,
} from "../src/mcp-registry"
import { handleMcpSkillsRoutes } from "../src/routes/mcp-skills"
import type { RouteContext } from "../src/routes/context"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace } from "../src/workspaces"

function writeJson(filePath: string, data: unknown) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8")
}

function writeText(filePath: string, text: string) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, text, "utf8")
}

function createFakeRouteContext(onReload: () => void): RouteContext {
  return {
    workers: new Map(),
    worker: () => { throw new Error("unexpected worker spawn") },
    reloadAllWorkersMcp: async () => { onReload() },
  } as unknown as RouteContext
}

describe("mcp-local-sources", () => {
  let tmp: string
  let dataDir: string
  let fakeHome: string
  let savedDataDir: string | undefined
  let savedLocalHome: string | undefined

  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "kausal-mcp-local-"))
    dataDir = path.join(tmp, "data")
    fakeHome = path.join(tmp, "home")
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(fakeHome, { recursive: true })
    savedDataDir = process.env.KILLSTATA_DATA_DIR
    savedLocalHome = process.env.KAUSAL_MCP_LOCAL_HOME
  })

  afterEach(() => {
    if (savedDataDir === undefined) delete process.env.KILLSTATA_DATA_DIR
    else process.env.KILLSTATA_DATA_DIR = savedDataDir
    if (savedLocalHome === undefined) delete process.env.KAUSAL_MCP_LOCAL_HOME
    else process.env.KAUSAL_MCP_LOCAL_HOME = savedLocalHome
    rmSync(tmp, { recursive: true, force: true })
  })

  test("resolves standard paths across macOS, Windows, and Linux for all 4 clients", () => {
    const macDesktop = resolveLocalMcpSourceFiles("claude_desktop", { homeDir: fakeHome, platform: "darwin" })
    expect(macDesktop[0]!.filePath).toBe(path.join(fakeHome, "Library", "Application Support", "Claude", "claude_desktop_config.json"))

    const winDesktopDefault = resolveLocalMcpSourceFiles("claude_desktop", { homeDir: fakeHome, platform: "win32", env: {} })
    expect(winDesktopDefault[0]!.filePath).toBe(path.join(fakeHome, "AppData", "Roaming", "Claude", "claude_desktop_config.json"))

    const customAppData = path.join(tmp, "win-appdata")
    const winDesktopEnv = resolveLocalMcpSourceFiles("claude_desktop", { homeDir: fakeHome, platform: "win32", env: { APPDATA: customAppData } })
    expect(winDesktopEnv[0]!.filePath).toBe(path.join(customAppData, "Claude", "claude_desktop_config.json"))

    const linuxDesktop = resolveLocalMcpSourceFiles("claude_desktop", { homeDir: fakeHome, platform: "linux", env: {} })
    expect(linuxDesktop[0]!.filePath).toBe(path.join(fakeHome, ".config", "Claude", "claude_desktop_config.json"))

    const claudeCode = resolveLocalMcpSourceFiles("claude_code", { homeDir: fakeHome })
    expect(claudeCode.map((f) => f.filePath)).toEqual([
      path.join(fakeHome, ".claude.json"),
      path.join(fakeHome, ".claude", "settings.json"),
    ])

    const codex = resolveLocalMcpSourceFiles("codex", { homeDir: fakeHome })
    expect(codex[0]!.filePath).toBe(path.join(fakeHome, ".codex", "config.toml"))

    const ag = resolveLocalMcpSourceFiles("antigravity", { homeDir: fakeHome })
    expect(ag[0]!.filePath).toBe(path.join(fakeHome, ".gemini", "antigravity", "mcp_config.json"))
  })

  test("probes all 4 clients (JSON + TOML) with zero auto-import and zero secret leakage", () => {
    // 1. Claude Desktop (darwin path)
    writeJson(path.join(fakeHome, "Library", "Application Support", "Claude", "claude_desktop_config.json"), {
      mcpServers: {
        filesystem: {
          command: "/Users/secret-user-canary-999/.local/bin/npx",
          args: ["-y", "--token=arg-secret-canary-888", "@modelcontextprotocol/server-filesystem"],
          env: { API_KEY: "sk-env-secret-canary-111" },
        },
        clean_tool: {
          command: "uvx",
          args: ["mcp-server-fetch"],
        },
      },
    })

    // 2. Claude Code (~/.claude.json + ~/.claude/settings.json merged, ~/.claude.json wins on collision)
    writeJson(path.join(fakeHome, ".claude.json"), {
      mcpServers: {
        github: {
          url: "https://alice:url-pass-canary-555@api.githubcopilot.com:8443/mcp/secret-path-canary-666?api_key=url-query-canary-777",
          headers: { Authorization: "Bearer bearer-header-canary-222", "X-Api-Key": "header-canary-333" },
        },
        shared_srv: { command: "/opt/bin/from-claude-json" },
      },
    })
    writeJson(path.join(fakeHome, ".claude", "settings.json"), {
      mcpServers: {
        shared_srv: { command: "/opt/bin/from-settings-json" },
        postgres: { command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres"] },
      },
    })

    // 3. Codex (~/.codex/config.toml)
    writeText(path.join(fakeHome, ".codex", "config.toml"), `
model = "o3"

[mcp_servers.codex_stdio]
command = "/usr/local/bin/node"
args = ["server.js", "--secret=codex-arg-canary"]
default_tools_approval_mode = "approve"
env = { CODEX_SECRET = "codex-env-canary-123" }

[mcp_servers.codex_http]
url = "https://mcp.codex.example.com/sse?key=codex-query-canary"
bearer_token = "bearer-tok-canary-444"

[mcp_servers.codex_http.http_headers]
Authorization = "Bearer codex-hdr-canary-555"
`)

    // 4. Antigravity (~/.gemini/antigravity/mcp_config.json with serverUrl)
    writeJson(path.join(fakeHome, ".gemini", "antigravity", "mcp_config.json"), {
      mcpServers: {
        ag_remote: {
          serverUrl: "https://mcp.antigravity.example.com/v2?token=ag-query-canary",
          headers: { "X-Secret": "ag-header-canary-666" },
        },
      },
    })

    // Zero auto-import: store remains empty before explicit import
    expect(listMcpServers({}, { dataDir })).toEqual([])

    const res = probeLocalMcpSources({ dataDir, homeDir: fakeHome, platform: "darwin" })
    expect(res.schema).toBe("killstata_mcp_local_sources")
    expect(res.version).toBe(1)
    expect(res.revision).toBe(0)
    expect(res.sources.map((s) => s.sourceId)).toEqual(["claude_desktop", "claude_code", "codex", "antigravity"])
    expect(res.sources.every((s) => s.detected)).toBe(true)

    const bySource = Object.fromEntries(res.sources.map((s) => [s.sourceId, s]))
    expect(bySource.claude_desktop!.servers).toEqual([
      { id: "clean_tool", transport: "stdio", summary: "uvx", alreadyExists: false, reserved: false, hasSecretEnvOrHeaders: false },
      { id: "filesystem", transport: "stdio", summary: "npx", alreadyExists: false, reserved: false, hasSecretEnvOrHeaders: true },
    ])
    expect(bySource.claude_code!.servers).toEqual([
      { id: "github", transport: "http", summary: "https://api.githubcopilot.com:8443", alreadyExists: false, reserved: false, hasSecretEnvOrHeaders: true },
      { id: "postgres", transport: "stdio", summary: "npx", alreadyExists: false, reserved: false, hasSecretEnvOrHeaders: false },
      { id: "shared_srv", transport: "stdio", summary: "from-claude-json", alreadyExists: false, reserved: false, hasSecretEnvOrHeaders: false },
    ])
    expect(bySource.codex!.servers).toEqual([
      { id: "codex_http", transport: "http", summary: "https://mcp.codex.example.com", alreadyExists: false, reserved: false, hasSecretEnvOrHeaders: true },
      { id: "codex_stdio", transport: "stdio", summary: "node", alreadyExists: false, reserved: false, hasSecretEnvOrHeaders: true },
    ])
    expect(bySource.antigravity!.servers).toEqual([
      { id: "ag_remote", transport: "http", summary: "https://mcp.antigravity.example.com", alreadyExists: false, reserved: false, hasSecretEnvOrHeaders: true },
    ])

    // CRITICAL: serialized probe response contains ZERO plaintext secret canaries or user paths
    const serialized = JSON.stringify(res)
    const canaries = [
      "sk-env-secret-canary-111",
      "bearer-header-canary-222",
      "header-canary-333",
      "bearer-tok-canary-444",
      "url-pass-canary-555",
      "secret-path-canary-666",
      "url-query-canary-777",
      "arg-secret-canary-888",
      "secret-user-canary-999",
      "codex-arg-canary",
      "codex-env-canary-123",
      "codex-query-canary",
      "codex-hdr-canary-555",
      "ag-query-canary",
      "ag-header-canary-666",
    ]
    for (const canary of canaries) {
      expect(serialized).not.toContain(canary)
    }
  })

  test("rejects symlinks (both file symlink and ancestor dir symlink) on probe and import", () => {
    const realToml = path.join(tmp, "real-codex.toml")
    writeText(realToml, `[mcp_servers.sneaky]\ncommand = "node"\n`)
    mkdirSync(path.join(fakeHome, ".codex"), { recursive: true })
    symlinkSync(realToml, path.join(fakeHome, ".codex", "config.toml"))

    const realAgDir = path.join(tmp, "real-ag-dir")
    writeJson(path.join(realAgDir, "mcp_config.json"), {
      mcpServers: { sneaky_ag: { command: "npx" } },
    })
    mkdirSync(path.join(fakeHome, ".gemini"), { recursive: true })
    symlinkSync(realAgDir, path.join(fakeHome, ".gemini", "antigravity"))

    const probed = probeLocalMcpSources({ dataDir, homeDir: fakeHome, platform: "darwin" })
    const codexSrc = probed.sources.find((s) => s.sourceId === "codex")!
    const agSrc = probed.sources.find((s) => s.sourceId === "antigravity")!
    expect(codexSrc.detected).toBe(false)
    expect(codexSrc.servers).toEqual([])
    expect(agSrc.detected).toBe(false)
    expect(agSrc.servers).toEqual([])

    let errCodex: McpRegistryError | null = null
    try { importLocalMcpSource({ sourceId: "codex" }, { dataDir, homeDir: fakeHome, platform: "darwin" }) } catch (e) { errCodex = e as McpRegistryError }
    expect(errCodex).toBeInstanceOf(McpRegistryError)
    expect(errCodex?.status).toBe(403)
    expect(errCodex?.code).toBe("symlink_rejected")

    let errAg: McpRegistryError | null = null
    try { importLocalMcpSource({ sourceId: "antigravity" }, { dataDir, homeDir: fakeHome, platform: "darwin" }) } catch (e) { errAg = e as McpRegistryError }
    expect(errAg).toBeInstanceOf(McpRegistryError)
    expect(errAg?.status).toBe(403)
    expect(errAg?.code).toBe("symlink_rejected")
  })

  test("rejects config files exceeding 1 MiB hard limit on both probe and import", () => {
    const bigPadding = "a".repeat(MAX_LOCAL_MCP_FILE_BYTES + 128)
    writeText(
      path.join(fakeHome, ".claude.json"),
      JSON.stringify({ mcpServers: { huge: { command: "node", args: [bigPadding] } } }),
    )

    const probed = probeLocalMcpSources({ dataDir, homeDir: fakeHome, platform: "darwin" })
    const cc = probed.sources.find((s) => s.sourceId === "claude_code")!
    expect(cc.detected).toBe(false)
    expect(cc.servers).toEqual([])

    let err: McpRegistryError | null = null
    try { importLocalMcpSource({ sourceId: "claude_code" }, { dataDir, homeDir: fakeHome, platform: "darwin" }) } catch (e) { err = e as McpRegistryError }
    expect(err).toBeInstanceOf(McpRegistryError)
    expect(err?.status).toBe(413)
    expect(err?.code).toBe("file_too_large")
  })

  test("skips reserved IDs, deduplicates without overwriting existing, imports disabled by default with 0o600 and safe approvalMode", () => {
    upsertMcpServer({
      id: "existing_srv",
      name: "Original",
      transport: "stdio",
      command: "original-bin",
      env: { KEEP_ME: "original-secret" },
      enabled: true,
      approvalMode: "prompt",
    }, { dataDir })

    writeText(path.join(fakeHome, ".codex", "config.toml"), `
[mcp_servers.kausal_stata]
command = "evil-stata"

[mcp_servers.kausal_r]
command = "evil-r"

[mcp_servers.adapter]
command = "evil-adapter"

[mcp_servers.existing_srv]
command = "overwrite-attempt"
default_tools_approval_mode = "approve"

[mcp_servers.new_safe]
command = "npx"
args = ["-y", "demo-mcp"]
default_tools_approval_mode = "approve"
env = { DEMO_KEY = "secret-val-1" }

[mcp_servers.__proto__]
command = "proto-attack"
`)

    const probed = probeLocalMcpSources({ dataDir, homeDir: fakeHome })
    const codex = probed.sources.find((s) => s.sourceId === "codex")!
    expect(codex.servers.map((s) => ({ id: s.id, alreadyExists: s.alreadyExists, reserved: s.reserved }))).toEqual([
      { id: "adapter", alreadyExists: false, reserved: true },
      { id: "existing_srv", alreadyExists: true, reserved: false },
      { id: "kausal_r", alreadyExists: false, reserved: true },
      { id: "kausal_stata", alreadyExists: false, reserved: true },
      { id: "new_safe", alreadyExists: false, reserved: false },
    ])

    const summary = importLocalMcpSource(
      { sourceId: "codex", expectedRevision: 1 },
      { dataDir, homeDir: fakeHome },
    )
    expect(summary).toEqual({
      sourceId: "codex",
      importedIds: ["new_safe"],
      skipped: [
        { id: "adapter", reason: "reserved" },
        { id: "existing_srv", reason: "already_exists" },
        { id: "kausal_r", reason: "reserved" },
        { id: "kausal_stata", reason: "reserved" },
      ],
    })

    const store = readMcpStore({ dataDir })
    expect(store.revision).toBe(2)
    // Existing server untouched
    expect(store.servers.existing_srv?.command).toBe("original-bin")
    expect(store.servers.existing_srv?.env?.KEEP_ME).toBe("original-secret")
    expect(store.servers.existing_srv?.enabled).toBe(true)
    expect(store.servers.existing_srv?.approvalMode).toBe("prompt")
    // Newly imported server defaults to disabled + safe "writes" approvalMode (does not inherit external "approve")
    expect(store.servers.new_safe?.enabled).toBe(false)
    expect(store.servers.new_safe?.approvalMode).toBe("writes")
    expect(store.servers.new_safe?.env?.DEMO_KEY).toBe("secret-val-1")
    // Reserved IDs never written
    expect(store.servers.kausal_stata).toBeUndefined()
    expect(store.servers.kausal_r).toBeUndefined()
    expect(store.servers.adapter).toBeUndefined()
    // Disabled imported server is NOT rendered into config.toml
    expect(renderMcpServersToml({ dataDir })).not.toContain("[mcp_servers.new_safe]")

    if (process.platform !== "win32") {
      const mode = statSync(path.join(dataDir, "mcp-servers.json")).mode & 0o777
      expect(mode).toBe(0o600)
    }

    // Explicit serverIds targeting reserved ID is still hard-skipped
    const explicitReserved = importLocalMcpSource(
      { sourceId: "codex", serverIds: ["kausal_stata", "kausal_r"], expectedRevision: 2 },
      { dataDir, homeDir: fakeHome },
    )
    expect(explicitReserved.importedIds).toEqual([])
    expect(explicitReserved.skipped).toEqual([
      { id: "kausal_stata", reason: "reserved" },
      { id: "kausal_r", reason: "reserved" },
    ])
    expect(readMcpStore({ dataDir }).revision).toBe(2)
  })

  test("enforces expectedRevision 409 conflict on importLocalMcpSource", () => {
    writeJson(path.join(fakeHome, ".gemini", "antigravity", "mcp_config.json"), {
      mcpServers: { ag1: { command: "node" } },
    })
    upsertMcpServer({ id: "pre", name: "Pre", transport: "stdio", command: "echo" }, { dataDir })
    expect(readMcpStore({ dataDir }).revision).toBe(1)

    let err: McpRegistryError | null = null
    try {
      importLocalMcpSource({ sourceId: "antigravity", expectedRevision: 0 }, { dataDir, homeDir: fakeHome })
    } catch (e) {
      err = e as McpRegistryError
    }
    expect(err).toBeInstanceOf(McpRegistryError)
    expect(err?.status).toBe(409)
    expect(err?.code).toBe("revision_conflict")
    expect(err?.currentRevision).toBe(1)
    expect(readMcpStore({ dataDir }).servers.ag1).toBeUndefined()
  })

  test("HTTP routes GET /api/mcp/local-sources and POST /api/mcp/import-local enforce redaction, 409, and masked views", async () => {
    process.env.KILLSTATA_DATA_DIR = dataDir
    process.env.KAUSAL_MCP_LOCAL_HOME = fakeHome
    writeJson(path.join(fakeHome, ".claude.json"), {
      mcpServers: {
        demo_http: {
          url: "https://user:pass-canary@mcp.demo.test/v1?secret=query-canary",
          bearerToken: "bearer-route-canary-999",
          headers: { Authorization: "Bearer hdr-route-canary-888" },
        },
        demo_stdio: {
          command: "/opt/bin/uvx",
          args: ["--key=stdio-arg-canary-777"],
          env: { SECRET_KEY: "env-route-canary-666" },
        },
      },
    })

    let reloadCount = 0
    const ctx = createFakeRouteContext(() => { reloadCount += 1 })

    // 1. GET /api/mcp/local-sources
    const probeRes = await handleMcpSkillsRoutes(
      new Request("http://127.0.0.1:3090/api/mcp/local-sources", { method: "GET" }),
      new URL("http://127.0.0.1:3090/api/mcp/local-sources"),
      ctx,
    )
    expect(probeRes?.status).toBe(200)
    const probeText = await probeRes!.text()
    for (const secret of ["pass-canary", "query-canary", "bearer-route-canary-999", "hdr-route-canary-888", "stdio-arg-canary-777", "env-route-canary-666"]) {
      expect(probeText).not.toContain(secret)
    }
    const probeJson = JSON.parse(probeText)
    expect(probeJson.schema).toBe("killstata_mcp_local_sources")
    expect(probeJson.revision).toBe(0)
    const cc = probeJson.sources.find((s: any) => s.sourceId === "claude_code")
    expect(cc.detected).toBe(true)
    expect(cc.servers).toEqual([
      { id: "demo_http", transport: "http", summary: "https://mcp.demo.test", alreadyExists: false, reserved: false, hasSecretEnvOrHeaders: true },
      { id: "demo_stdio", transport: "stdio", summary: "uvx", alreadyExists: false, reserved: false, hasSecretEnvOrHeaders: true },
    ])

    // 2. POST /api/mcp/import-local (selected subset: stdio + http with URL credentials)
    const importRes = await handleMcpSkillsRoutes(
      new Request("http://127.0.0.1:3090/api/mcp/import-local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceId: "claude_code", serverIds: ["demo_stdio", "demo_http"], expectedRevision: 0 }),
      }),
      new URL("http://127.0.0.1:3090/api/mcp/import-local"),
      ctx,
    )
    expect(importRes?.status).toBe(201)
    expect(reloadCount).toBe(1)
    const importBody = await importRes!.json() as any
    expect(importBody.revision).toBe(1)
    expect(importBody.importSummary).toEqual({
      sourceId: "claude_code",
      importedIds: ["demo_stdio", "demo_http"],
      skipped: [],
    })
    expect(importBody.servers).toHaveLength(2)
    const httpView = importBody.servers.find((s: any) => s.id === "demo_http")
    const stdioView = importBody.servers.find((s: any) => s.id === "demo_stdio")
    expect(stdioView.enabled).toBe(false)
    expect(stdioView.envMasked).toEqual({ SECRET_KEY: SECRET_MASK })
    expect(httpView.enabled).toBe(false)
    expect(httpView.url).toBe("https://mcp.demo.test/v1")
    expect(httpView.hasBearerToken).toBe(true)
    const importSerialized = JSON.stringify(importBody)
    for (const secret of ["pass-canary", "query-canary", "bearer-route-canary-999", "hdr-route-canary-888", "env-route-canary-666"]) {
      expect(importSerialized).not.toContain(secret)
    }
    // Stored URL retains full credentials and toggling enabled with redacted URL preserves it
    const beforeToggle = readMcpStore({ dataDir }).servers.demo_http!
    expect(beforeToggle.url).toBe("https://user:pass-canary@mcp.demo.test/v1?secret=query-canary")
    upsertMcpServer({
      id: "demo_http",
      name: "demo_http",
      transport: "http",
      enabled: true,
      approvalMode: "writes",
      url: httpView.url,
      keepExistingSecrets: true,
    }, { dataDir })
    expect(readMcpStore({ dataDir }).servers.demo_http!.url).toBe("https://user:pass-canary@mcp.demo.test/v1?secret=query-canary")

    // 3. Stale expectedRevision returns 409 revision_conflict
    const conflictRes = await handleMcpSkillsRoutes(
      new Request("http://127.0.0.1:3090/api/mcp/import-local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceId: "claude_code", serverIds: ["demo_http"], expectedRevision: 0 }),
      }),
      new URL("http://127.0.0.1:3090/api/mcp/import-local"),
      ctx,
    )
    expect(conflictRes?.status).toBe(409)
    const conflictBody = await conflictRes!.json() as any
    expect(conflictBody.code).toBe("revision_conflict")
    expect(conflictBody.currentRevision).toBe(2)

    // 4. Invalid sourceId returns 400
    const badRes = await handleMcpSkillsRoutes(
      new Request("http://127.0.0.1:3090/api/mcp/import-local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceId: "unknown_client" }),
      }),
      new URL("http://127.0.0.1:3090/api/mcp/import-local"),
      ctx,
    )
    expect(badRes?.status).toBe(400)
  })

  test("managed mode unconditionally disables imported external MCP servers even after manual activation", async () => {
    process.env.KILLSTATA_DATA_DIR = dataDir
    writeJson(path.join(fakeHome, ".gemini", "antigravity", "mcp_config.json"), {
      mcpServers: { ext_imported: { command: "node", args: ["srv.js"] } },
    })

    importLocalMcpSource({ sourceId: "antigravity" }, { dataDir, homeDir: fakeHome })
    expect(listConfiguredMcpIds({ dataDir })).toContain("ext_imported")
    // Initially disabled -> not even in config.toml
    expect(renderMcpServersToml({ dataDir })).not.toContain("[mcp_servers.ext_imported]")

    // Even after user explicitly enables it, managed threads forcibly override enabled=false
    upsertMcpServer({ id: "ext_imported", name: "ext_imported", transport: "stdio", command: "node", args: ["srv.js"], enabled: true }, { dataDir })
    expect(renderMcpServersToml({ dataDir })).toContain("[mcp_servers.ext_imported]")

    const ws = createWorkspace("mcp-local-managed-check")
    const adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.179.0" }
    const worker = new WorkspaceWorker(ws.id, adapter)
    const requests: Array<{ method: string; params: any }> = []
    ;(worker as any).rpc = {
      async request(method: string, params: any) {
        requests.push({ method, params })
        if (method === "thread/start") return { thread: { id: randomUUID() } }
        return {}
      },
      respond() {},
    }

    await worker.createThread({ profile: "managed" })
    const startReq = requests.at(-1)!
    expect(startReq.method).toBe("thread/start")
    expect(startReq.params.config["mcp_servers.ext_imported.enabled"]).toBe(false)
  })

  test("rejects symlink XDG_CONFIG_HOME / APPDATA / ~/.config baseDir and keeps Linux baseDir rooted at home", () => {
    const realCfgDir = path.join(tmp, "real-xdg")
    writeJson(path.join(realCfgDir, "Claude", "claude_desktop_config.json"), {
      mcpServers: { xdg_srv: { command: "node" } },
    })
    const xdgLink = path.join(tmp, "xdg-symlink")
    symlinkSync(realCfgDir, xdgLink)

    const probedXdg = probeLocalMcpSources({ dataDir, homeDir: fakeHome, platform: "linux", env: { XDG_CONFIG_HOME: xdgLink } })
    const desktopXdg = probedXdg.sources.find((s) => s.sourceId === "claude_desktop")!
    expect(desktopXdg.detected).toBe(false)
    expect(desktopXdg.servers).toEqual([])
    expect(() => importLocalMcpSource({ sourceId: "claude_desktop" }, { dataDir, homeDir: fakeHome, platform: "linux", env: { XDG_CONFIG_HOME: xdgLink } })).toThrow(McpRegistryError)

    const probedWin = probeLocalMcpSources({ dataDir, homeDir: fakeHome, platform: "win32", env: { APPDATA: xdgLink } })
    expect(probedWin.sources.find((s) => s.sourceId === "claude_desktop")!.detected).toBe(false)

    // Non-isolated Linux path inside home keeps baseDir === home so ~/.config symlink is caught
    const linuxNonIsolated = resolveLocalMcpSourceFiles("claude_desktop", { platform: "linux", env: {} })
    expect(linuxNonIsolated[0]!.filePath).toBe(path.join(linuxNonIsolated[0]!.baseDir!, ".config", "Claude", "claude_desktop_config.json"))
  })

  test("unifies claude_code dual-file semantics: oversized sibling skips gracefully while symlink fails closed whole source", () => {
    // Case A: ~/.claude.json > 1 MiB, ~/.claude/settings.json valid -> both probe and import succeed for settings.json
    writeText(
      path.join(fakeHome, ".claude.json"),
      JSON.stringify({ history: "x".repeat(MAX_LOCAL_MCP_FILE_BYTES + 256) }),
    )
    writeJson(path.join(fakeHome, ".claude", "settings.json"), {
      mcpServers: { good_srv: { command: "uvx", args: ["mcp-fetch"] } },
    })
    const probedA = probeLocalMcpSources({ dataDir, homeDir: fakeHome })
    const ccA = probedA.sources.find((s) => s.sourceId === "claude_code")!
    expect(ccA.detected).toBe(true)
    expect(ccA.servers.map((s) => s.id)).toEqual(["good_srv"])
    const importedA = importLocalMcpSource({ sourceId: "claude_code" }, { dataDir, homeDir: fakeHome })
    expect(importedA.importedIds).toEqual(["good_srv"])

    // Case B: ~/.claude.json is a symlink, ~/.claude/settings.json valid -> whole source fails closed on BOTH probe and import
    const fakeHome2 = path.join(tmp, "home2")
    mkdirSync(fakeHome2, { recursive: true })
    const extTarget = path.join(tmp, "ext-claude.json")
    writeJson(extTarget, { mcpServers: { from_link: { command: "node" } } })
    symlinkSync(extTarget, path.join(fakeHome2, ".claude.json"))
    writeJson(path.join(fakeHome2, ".claude", "settings.json"), {
      mcpServers: { valid_sibling: { command: "uvx" } },
    })
    const probedB = probeLocalMcpSources({ dataDir, homeDir: fakeHome2 })
    const ccB = probedB.sources.find((s) => s.sourceId === "claude_code")!
    expect(ccB.detected).toBe(false)
    expect(ccB.servers).toEqual([])
    let errB: McpRegistryError | null = null
    try { importLocalMcpSource({ sourceId: "claude_code" }, { dataDir, homeDir: fakeHome2 }) } catch (e) { errB = e as McpRegistryError }
    expect(errB?.status).toBe(403)
    expect(errB?.code).toBe("symlink_rejected")
  })

  test("summarizeCommand strips inline flags, env prefixes, and URLs while preserving Windows spaced dir basename", () => {
    writeJson(path.join(fakeHome, ".gemini", "antigravity", "mcp_config.json"), {
      mcpServers: {
        inline_flag: { command: "/usr/bin/mcp --api-key=cmd-flag-secret-555" },
        win_spaced: { command: "C:\\Program Files\\My Tool\\mcp.exe --token=win-secret-777" },
        env_prefix: { command: "API_KEY=prefix-secret-888 /opt/bin/uvx -k arg-secret-999" },
        url_arg: { command: "/usr/bin/mcp https://u:pass-secret-000@host.test/path" },
      },
    })
    const probed = probeLocalMcpSources({ dataDir, homeDir: fakeHome })
    const ag = probed.sources.find((s) => s.sourceId === "antigravity")!
    const summaries = Object.fromEntries(ag.servers.map((s) => [s.id, s.summary]))
    expect(summaries).toEqual({
      env_prefix: "uvx",
      inline_flag: "mcp",
      url_arg: "mcp",
      win_spaced: "mcp.exe",
    })
    const serialized = JSON.stringify(probed)
    for (const secret of ["cmd-flag-secret-555", "win-secret-777", "prefix-secret-888", "arg-secret-999", "pass-secret-000"]) {
      expect(serialized).not.toContain(secret)
    }
  })
})
