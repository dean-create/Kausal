import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { BuiltinRProbeResult, BuiltinStataProbeResult } from "../../../packages/contract/src"
import {
  DEFAULT_APPROVAL_POLICY,
  readDefaultApprovalPolicy,
  saveDefaultApprovalPolicy,
} from "../src/approval-policy"
import { renderConfig } from "../src/codex-home"
import { startGateway } from "../src/http"
import { importMcpJson, McpRegistryError, RESERVED_MCP_IDS, upsertMcpServer } from "../src/mcp-registry"
import {
  BUILTIN_R_MCP_ID,
  builtinRRoutingGuidance,
  clearRProbeCache,
  getBuiltinRView,
  isBuiltinREnabled,
  probeLocalR,
  readBuiltinRConfig,
  renderBuiltinRMcpToml,
  updateBuiltinRConfig,
} from "../src/r-mcp"
import { deleteCustomSkill, getSkillDetail, listSkillsCatalog, SkillRegistryError, upsertCustomSkill } from "../src/skills-registry"
import { clearStataProbeCache, renderBuiltinStataMcpToml, updateBuiltinStataConfig } from "../src/stata-mcp"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace, workspacePaths, type WorkspacePaths } from "../src/workspaces"

const okRProbe = (overrides: Partial<BuiltinRProbeResult> = {}): BuiltinRProbeResult => ({
  available: true,
  rscriptPath: "/opt/homebrew/bin/Rscript",
  version: "4.4.2",
  keyPackages: ["fixest", "did", "rdrobust"],
  checkedAt: 1_700_000_000_000,
  ...overrides,
})

const missingRProbe = (reason = "未找到本机 Rscript"): BuiltinRProbeResult => ({
  available: false,
  reason,
  checkedAt: 1_700_000_000_000,
})

const okStataProbe = (): BuiltinStataProbeResult => ({
  available: true,
  stataPath: "/Applications/Stata/StataMP.app/Contents/MacOS/stata-mp",
  version: "18.0",
  edition: "mp",
  backend: "pystata",
  pystataAvailable: true,
  consoleAvailable: true,
  checkedAt: 1_700_000_000_000,
})

function makeFakeWorkspace(root: string): WorkspacePaths {
  const w: WorkspacePaths = {
    root,
    inputs: path.join(root, "inputs"),
    outputs: path.join(root, "outputs"),
    repro: path.join(root, "repro"),
    deliveries: path.join(root, "deliveries"),
    codexHome: path.join(root, "codex"),
    pydeps: path.join(root, "pydeps"),
  }
  for (const dir of [w.root, w.inputs, w.outputs, w.repro, w.deliveries, w.codexHome, w.pydeps!]) {
    mkdirSync(dir, { recursive: true })
  }
  return w
}

describe("approval-policy & r-mcp", () => {
  let tmp: string
  let dataDir: string
  let prevDataDir: string | undefined
  let prevApiKey: string | undefined
  let gw: Awaited<ReturnType<typeof startGateway>> | null = null

  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "kausal-r-approval-test-"))
    dataDir = path.join(tmp, "data")
    prevDataDir = process.env.KILLSTATA_DATA_DIR
    prevApiKey = process.env.DEEPSEEK_API_KEY
    clearRProbeCache()
    clearStataProbeCache()
  })

  afterEach(async () => {
    if (gw) {
      await gw.stop()
      gw = null
    }
    if (prevDataDir === undefined) delete process.env.KILLSTATA_DATA_DIR
    else process.env.KILLSTATA_DATA_DIR = prevDataDir
    if (prevApiKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevApiKey
    clearRProbeCache()
    clearStataProbeCache()
    rmSync(tmp, { recursive: true, force: true })
  })

  test("approval-policy defaults to auto, persists atomically with 0600, and rejects invalid values", () => {
    const opts = { dataDir }
    expect(DEFAULT_APPROVAL_POLICY).toBe("auto")
    expect(readDefaultApprovalPolicy(opts)).toBe("auto")

    expect(() => saveDefaultApprovalPolicy("yolo" as any, opts)).toThrow(McpRegistryError)
    expect(() => saveDefaultApprovalPolicy(123 as any, opts)).toThrow(McpRegistryError)

    expect(saveDefaultApprovalPolicy("ask", opts)).toBe("ask")
    expect(readDefaultApprovalPolicy(opts)).toBe("ask")

    const file = path.join(dataDir, "approval-policy.json")
    if (process.platform !== "win32") {
      expect(lstatSync(file).mode & 0o777).toBe(0o600)
    }

    expect(saveDefaultApprovalPolicy("workspace_auto", opts)).toBe("workspace_auto")
    expect(readDefaultApprovalPolicy(opts)).toBe("workspace_auto")

    // Corrupted JSON falls back cleanly to default "auto"
    writeFileSync(file, "{broken", "utf8")
    expect(readDefaultApprovalPolicy(opts)).toBe("auto")
  })

  test("3-tier approval matrix across free/managed, offline/network commands, fileChange, permissions, and MCP elicitation", async () => {
    process.env.KILLSTATA_DATA_DIR = dataDir
    const ws = createWorkspace("审批矩阵测试")
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "synthetic" })
    const writes: Array<{ id: unknown; body: unknown }> = []
    const calls: Array<{ method: string; params: any }> = []
    const rpc: any = {
      serverVersion: "0.166.0",
      async request(method: string, params: any) {
        calls.push({ method, params })
        if (method === "thread/start") return { thread: { id: randomUUID() } }
        return {}
      },
      respond(id: unknown, body: unknown) {
        writes.push({ id, body })
      },
    }
    ;(worker as any).rpc = rpc
    ;(worker as any).ensure = async () => {}

    const freeId = await worker.createThread({ profile: "free" })
    const managedId = await worker.createThread({ profile: "managed" })

    // Codex protocol layer always keeps approvalPolicy: "on-request"
    // When builtin Stata/R MCP are not enabled in config.toml, managed thread must NOT inject
    // orphan mcp_servers.*.enabled overrides (Codex rejects absent transport with invalid transport).
    expect(calls[0]!.params.approvalPolicy).toBe("on-request")
    expect(calls[1]!.params.approvalPolicy).toBe("on-request")
    expect(calls[1]!.params.config["mcp_servers.kausal_stata.enabled"]).toBeUndefined()
    expect(calls[1]!.params.config["mcp_servers.kausal_r.enabled"]).toBeUndefined()

    // 1) policy = "auto" (default)
    expect(readDefaultApprovalPolicy()).toBe("auto")
    await (worker as any).onServerRequest({ id: "a-cmd", method: "item/commandExecution/requestApproval", params: { threadId: freeId, turnId: "t1", command: "python run.py" } })
    await (worker as any).onServerRequest({ id: "a-fc", method: "item/fileChange/requestApproval", params: { threadId: freeId, turnId: "t1", reason: "write script" } })
    expect(worker.pendingInteractions()).toHaveLength(0)
    expect(writes).toEqual([
      { id: "a-cmd", body: { decision: "accept" } },
      { id: "a-fc", body: { decision: "accept" } },
    ])

    // Network command, sandbox retry (approvalId), humanCommand checkpoint, permissions, and MCP elicitation STILL require manual approval in "auto"
    await (worker as any).onServerRequest({ id: "a-net", method: "item/commandExecution/requestApproval", params: { threadId: freeId, turnId: "t1", command: "curl https://x", networkApprovalContext: { host: "x" } } })
    await (worker as any).onServerRequest({ id: "a-retry", method: "item/commandExecution/requestApproval", params: { threadId: freeId, turnId: "t1", command: "python run.py", approvalId: "sandbox-retry-0179" } })
    await (worker as any).onServerRequest({ id: "a-human", method: "item/commandExecution/requestApproval", params: { threadId: freeId, turnId: "t1", command: "python run.py", kind: "humanCommand" } })
    await (worker as any).onServerRequest({ id: "a-fc-root", method: "item/fileChange/requestApproval", params: { threadId: freeId, turnId: "t1", reason: "write outside workspace", grantRoot: "/tmp/other" } })
    await (worker as any).onServerRequest({ id: "a-perm", method: "item/permissions/requestApproval", params: { threadId: freeId, turnId: "t1", permissions: { fs: ["read"] } } })
    await (worker as any).onServerRequest({ id: "a-mcp", method: "mcpServer/elicitation/request", params: { threadId: freeId, turnId: "t1", serverName: "kausal_r", message: "run R?" } })
    expect(worker.pendingInteractions().map((x) => x.kind)).toEqual(["command", "command", "command", "fileChange", "permissions", "permissions"])
    for (const p of [...worker.pendingInteractions()]) worker.reply(p.id, { kind: "decision", approve: false })

    // 2) policy = "workspace_auto": same worker-level gates (offline cmd & fileChange auto-accept; net/retry/human/perm/elicitation prompt)
    writes.length = 0
    saveDefaultApprovalPolicy("workspace_auto")
    await (worker as any).onServerRequest({ id: "w-cmd", method: "item/commandExecution/requestApproval", params: { threadId: freeId, turnId: "t2", command: "python run.py", approvalId: null, kind: "command" } })
    await (worker as any).onServerRequest({ id: "w-fc", method: "item/fileChange/requestApproval", params: { threadId: freeId, turnId: "t2" } })
    expect(worker.pendingInteractions()).toHaveLength(0)
    expect(writes).toEqual([
      { id: "w-cmd", body: { decision: "accept" } },
      { id: "w-fc", body: { decision: "accept" } },
    ])
    await (worker as any).onServerRequest({ id: "w-net", method: "item/commandExecution/requestApproval", params: { threadId: freeId, turnId: "t2", command: "curl https://x", networkApprovalContext: { host: "x" } } })
    await (worker as any).onServerRequest({ id: "w-retry", method: "item/commandExecution/requestApproval", params: { threadId: freeId, turnId: "t2", command: "python run.py", approvalId: "sandbox-retry-ws" } })
    await (worker as any).onServerRequest({ id: "w-human", method: "item/commandExecution/requestApproval", params: { threadId: freeId, turnId: "t2", command: "python run.py", kind: "humanCommand" } })
    await (worker as any).onServerRequest({ id: "w-perm", method: "item/permissions/requestApproval", params: { threadId: freeId, turnId: "t2", permissions: { fs: ["write"] } } })
    expect(worker.pendingInteractions()).toHaveLength(4)
    for (const p of [...worker.pendingInteractions()]) worker.reply(p.id, { kind: "decision", approve: false })

    // 3) policy = "ask": offline cmd and fileChange MUST prompt
    writes.length = 0
    saveDefaultApprovalPolicy("ask")
    await (worker as any).onServerRequest({ id: "k-cmd", method: "item/commandExecution/requestApproval", params: { threadId: freeId, turnId: "t3", command: "python run.py" } })
    await (worker as any).onServerRequest({ id: "k-fc", method: "item/fileChange/requestApproval", params: { threadId: freeId, turnId: "t3" } })
    expect(worker.pendingInteractions().map((x) => x.kind)).toEqual(["command", "fileChange"])
    expect(writes).toHaveLength(0)
    for (const p of [...worker.pendingInteractions()]) worker.reply(p.id, { kind: "decision", approve: false })

    // 4) managed thread: ALWAYS declines cmd, fileChange, permissions, and elicitation even under workspace_auto
    writes.length = 0
    saveDefaultApprovalPolicy("workspace_auto")
    await (worker as any).onServerRequest({ id: "m-cmd", method: "item/commandExecution/requestApproval", params: { threadId: managedId, turnId: "tm", command: "echo hi" } })
    await (worker as any).onServerRequest({ id: "m-fc", method: "item/fileChange/requestApproval", params: { threadId: managedId, turnId: "tm" } })
    await (worker as any).onServerRequest({ id: "m-perm", method: "item/permissions/requestApproval", params: { threadId: managedId, turnId: "tm", permissions: { fs: ["write"] } } })
    await (worker as any).onServerRequest({ id: "m-mcp", method: "mcpServer/elicitation/request", params: { threadId: managedId, turnId: "tm", serverName: "kausal_r" } })
    expect(worker.pendingInteractions()).toHaveLength(0)
    expect(writes).toEqual([
      { id: "m-cmd", body: { decision: "decline" } },
      { id: "m-fc", body: { decision: "decline" } },
      { id: "m-perm", body: { permissions: {}, scope: "turn" } },
      { id: "m-mcp", body: { action: "decline", content: null } },
    ])

    // 5) Missing threadId NEVER fail-opens even under auto / workspace_auto: must prompt via pendingInteractions
    for (const policy of ["auto", "workspace_auto"] as const) {
      writes.length = 0
      saveDefaultApprovalPolicy(policy)
      await (worker as any).onServerRequest({ id: `no-tid-cmd-${policy}`, method: "item/commandExecution/requestApproval", params: { turnId: "t-notid", command: "python a.py" } })
      await (worker as any).onServerRequest({ id: `no-tid-fc-${policy}`, method: "item/fileChange/requestApproval", params: { turnId: "t-notid", reason: "edit" } })
      expect(writes).toHaveLength(0)
      expect(worker.pendingInteractions().map((x) => x.kind)).toEqual(["command", "fileChange"])
      for (const p of [...worker.pendingInteractions()]) worker.reply(p.id, { kind: "decision", approve: false })
    }
  })

  test("workspace_auto never silently downgrades builtin Stata & R writes approvalMode to approve", () => {
    const opts = { dataDir }
    const w = makeFakeWorkspace(path.join(tmp, "ws-toml"))
    updateBuiltinStataConfig({ enabled: true, approvalMode: "writes" }, { ...opts, probeFn: okStataProbe })
    updateBuiltinRConfig({ enabled: true, approvalMode: "writes" }, { ...opts, probeFn: () => okRProbe() })

    saveDefaultApprovalPolicy("auto", opts)
    expect(renderBuiltinStataMcpToml(w, null, opts)).toContain('default_tools_approval_mode = "writes"')
    expect(renderBuiltinRMcpToml(w, null, opts)).toContain('default_tools_approval_mode = "writes"')

    // 无沙箱宿主进程 MCP（r_run/stata_run）在 workspace_auto 下仍保持 writes 需人工审批
    saveDefaultApprovalPolicy("workspace_auto", opts)
    expect(renderBuiltinStataMcpToml(w, null, opts)).toContain('default_tools_approval_mode = "writes"')
    expect(renderBuiltinRMcpToml(w, null, opts)).toContain('default_tools_approval_mode = "writes"')

    // Explicit "prompt" or "approve" is ALWAYS respected
    updateBuiltinStataConfig({ approvalMode: "prompt" }, { ...opts, probeFn: okStataProbe })
    updateBuiltinRConfig({ approvalMode: "prompt" }, { ...opts, probeFn: () => okRProbe() })
    expect(renderBuiltinStataMcpToml(w, null, opts)).toContain('default_tools_approval_mode = "prompt"')
    expect(renderBuiltinRMcpToml(w, null, opts)).toContain('default_tools_approval_mode = "prompt"')
  })

  test("reserves kausal_r, persists builtin-r.json with 0600, validates paths, caches probe, and renders Windows-safe TOML", () => {
    const opts = { dataDir }
    expect(RESERVED_MCP_IDS.has(BUILTIN_R_MCP_ID)).toBe(true)
    expect(() =>
      upsertMcpServer({ id: "kausal_r", name: "Fake R", transport: "stdio", command: "python" }, opts),
    ).toThrow(McpRegistryError)
    expect(() =>
      importMcpJson({ jsonText: JSON.stringify({ mcpServers: { kausal_r: { command: "python" } } }) }, opts),
    ).toThrow(McpRegistryError)

    expect(readBuiltinRConfig(opts)).toMatchObject({ enabled: false, approvalMode: "writes" })
    expect(isBuiltinREnabled(opts)).toBe(false)
    expect(builtinRRoutingGuidance(opts)).toBeNull()

    expect(() => probeLocalR("/bad/path\nrm -rf", opts)).toThrow(McpRegistryError)
    expect(() => probeLocalR("/bad/path\r", opts)).toThrow(McpRegistryError)
    expect(() => probeLocalR("/bad/path\0", opts)).toThrow(McpRegistryError)
    expect(() => updateBuiltinRConfig({ approvalMode: "invalid" as any }, { ...opts, probeFn: () => okRProbe() })).toThrow(McpRegistryError)

    let caught: unknown
    try {
      updateBuiltinRConfig({ enabled: true }, { ...opts, probeFn: () => missingRProbe() })
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(McpRegistryError)
    expect((caught as McpRegistryError).status).toBe(400)
    expect((caught as McpRegistryError).message).toContain("未检测到可用的本机 R，无法启用")

    // Graceful degradation on subprocess failure + 15s cache
    let nowVal = 1_700_000_000_000
    const badOpts = { dataDir, pythonBin: "/nonexistent/kausal-r-python", engineDir: tmp, now: () => nowVal }
    const first = probeLocalR(undefined, badOpts)
    expect(first.available).toBe(false)
    expect(first.checkedAt).toBe(nowVal)
    nowVal += 5_000
    expect(probeLocalR(undefined, badOpts).checkedAt).toBe(first.checkedAt)
    nowVal += 1_000
    expect(probeLocalR(undefined, { ...badOpts, forceProbe: true }).checkedAt).toBe(nowVal)

    // Enable with Windows path containing spaces and backslashes
    const winPath = "C:\\Program Files\\R\\R-4.4.2\\bin\\Rscript.exe"
    const view = updateBuiltinRConfig(
      { enabled: true, approvalMode: "writes", customRPath: winPath },
      { ...opts, probeFn: (p) => okRProbe({ rscriptPath: p }) },
    )
    expect(view.enabled).toBe(true)
    expect(view.customRPath).toBe(winPath)
    expect(isBuiltinREnabled(opts)).toBe(true)
    expect(builtinRRoutingGuidance(opts)).toContain("[内置 R MCP 路由规则]")
    if (process.platform !== "win32") {
      expect(lstatSync(path.join(dataDir, "builtin-r.json")).mode & 0o777).toBe(0o600)
    }

    // probeOverride & customRPathOverride on getBuiltinRView
    const customOverrideProbe = okRProbe({ rscriptPath: "/custom/Rscript", version: "4.5.0" })
    const overridden = getBuiltinRView(undefined, {
      ...opts,
      probeOverride: customOverrideProbe,
      customRPathOverride: "/custom/Rscript",
    })
    expect(overridden.probe.version).toBe("4.5.0")
    expect(overridden.customRPath).toBe("/custom/Rscript")

    const w = makeFakeWorkspace(path.join(tmp, "ws-win"))
    const toml = renderBuiltinRMcpToml(w, "C:\\Users\\Alice Smith\\Project", {
      dataDir,
      pythonBin: "C:\\Program Files\\Kausal\\python.exe",
      engineDir: "C:\\Program Files\\Kausal\\engine",
    })
    expect(toml).toContain("[mcp_servers.kausal_r]")
    expect(toml).toContain('args = ["-m", "killstata_econometrics_engine.r_mcp_server"]')
    expect(toml).toContain(`"KAUSAL_R_PATH" = ${JSON.stringify(winPath)}`)
    expect(toml).toContain(`"KAUSAL_WORKSPACE_SOURCE_DIR" = ${JSON.stringify("C:\\Users\\Alice Smith\\Project")}`)

    // codex-home integration: included when enabled, excluded in probe
    process.env.KILLSTATA_DATA_DIR = dataDir
    const realWs = workspacePaths(createWorkspace("R codex-home").id)
    const rendered = renderConfig(realWs, "http://127.0.0.1:18999/v1")
    expect(rendered).toContain("[mcp_servers.kausal_r]")
    const probeRendered = renderConfig(realWs, "http://127.0.0.1:18999/v1", { purpose: "probe", modelId: "deepseek-chat" })
    expect(probeRendered).not.toContain("[mcp_servers.kausal_r]")
  })

  test("worker tracks threadRGuidanceActive and clears stale R guidance on next turn after disabling", async () => {
    process.env.KILLSTATA_DATA_DIR = dataDir
    const ws = createWorkspace("R 路由指引生命周期")
    const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "synthetic" })
    const turnStarts: any[] = []
    const rpc: any = {
      serverVersion: "0.166.0",
      async request(method: string, params: any) {
        if (method === "thread/start") return { thread: { id: randomUUID() } }
        if (method === "turn/start") {
          turnStarts.push(params)
          return { turn: { id: randomUUID() } }
        }
        return {}
      },
      respond() {},
    }
    ;(worker as any).rpc = rpc
    ;(worker as any).ensure = async () => {}

    const freeId = await worker.createThread({ profile: "free" })
    const managedId = await worker.createThread({ profile: "managed" })

    // Enable R MCP
    updateBuiltinRConfig({ enabled: true }, { dataDir, probeFn: () => okRProbe() })

    // 1) Light chat turn (empty workspace + short greeting) does NOT receive R guidance
    await worker.startTurn(freeId, "你好")
    expect(turnStarts.at(-1)?.collaborationMode?.settings?.developer_instructions ?? "").not.toContain("[内置 R MCP 路由规则]")
    ;(worker as any).active.delete(freeId)

    // Add a dummy input file so subsequent turns are non-light research turns
    writeFileSync(path.join(worker.paths.inputs, "panel.csv"), "id,year,y,x\n1,2020,1,0\n", "utf8")

    // 2) Standard non-light turn receives R guidance
    await worker.startTurn(freeId, "请用 R 的 fixest 跑一下面板固定效应")
    expect(turnStarts.at(-1)?.collaborationMode?.settings?.developer_instructions).toContain("[内置 R MCP 路由规则]")
    ;(worker as any).active.delete(freeId)

    // 3) Disable R MCP -> next turn MUST resend collaborationMode without R guidance
    updateBuiltinRConfig({ enabled: false }, { dataDir, probeFn: () => okRProbe() })
    await worker.startTurn(freeId, "继续用 Python 做稳健性检验")
    expect(turnStarts.at(-1)?.collaborationMode).toBeDefined()
    expect(turnStarts.at(-1)?.collaborationMode?.settings?.developer_instructions ?? "").not.toContain("[内置 R MCP 路由规则]")
    ;(worker as any).active.delete(freeId)

    // 4) Managed thread never receives R guidance even when enabled
    updateBuiltinRConfig({ enabled: true }, { dataDir, probeFn: () => okRProbe() })
    await worker.startTurn(managedId, "请帮我做主回归分析")
    expect(turnStarts.at(-1)?.collaborationMode?.settings?.developer_instructions ?? "").not.toContain("[内置 R MCP 路由规则]")
  })

  test("HTTP /api/settings defaultApprovalPolicy and /api/mcp/builtin/r endpoints", async () => {
    process.env.KILLSTATA_DATA_DIR = dataDir
    process.env.DEEPSEEK_API_KEY = "sk-synthetic-not-used"
    gw = await startGateway({ port: 0 })
    const base = `http://127.0.0.1:${gw.server.port}`
    const launch = await fetch(gw.launchUrl, { redirect: "manual" })
    const cookie = (launch.headers.get("set-cookie") ?? "").split(";")[0]!
    const headers = (isJson = true) => ({ cookie, origin: base, ...(isJson ? { "content-type": "application/json" } : {}) })

    // Create a workspace and attach a spy on reloadMcpConfig
    const wsRes = await fetch(`${base}/api/workspaces`, { method: "POST", headers: headers(), body: JSON.stringify({ name: "HTTP 审批与 R" }) })
    const ws = (await wsRes.json()) as { id: string }
    const w = workspacePaths(ws.id)
    expect(w.root).toBeTruthy()
    const spyWorker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:1/v1", token: "synthetic" })
    let reloadCount = 0
    spyWorker.reloadMcpConfig = async () => {
      reloadCount += 1
    }
    gw.workers.set(ws.id, spyWorker)

    // GET /api/settings returns defaultApprovalPolicy: "auto"
    const s1 = await fetch(`${base}/api/settings`, { headers: headers(false) })
    expect(s1.status).toBe(200)
    expect((await s1.json() as any).defaultApprovalPolicy).toBe("auto")

    // PUT /api/settings rejects invalid defaultApprovalPolicy
    const bad = await fetch(`${base}/api/settings`, { method: "PUT", headers: headers(), body: JSON.stringify({ defaultApprovalPolicy: "invalid" }) })
    expect(bad.status).toBe(400)

    // PUT /api/settings auto -> ask does NOT reload MCP
    const toAsk = await fetch(`${base}/api/settings`, { method: "PUT", headers: headers(), body: JSON.stringify({ defaultApprovalPolicy: "ask" }) })
    expect(toAsk.status).toBe(200)
    expect((await toAsk.json() as any).defaultApprovalPolicy).toBe("ask")
    expect(reloadCount).toBe(0)

    // PUT /api/settings ask -> workspace_auto reloads MCP
    const toWsAuto = await fetch(`${base}/api/settings`, { method: "PUT", headers: headers(), body: JSON.stringify({ defaultApprovalPolicy: "workspace_auto" }) })
    expect(toWsAuto.status).toBe(200)
    expect((await toWsAuto.json() as any).defaultApprovalPolicy).toBe("workspace_auto")
    expect(reloadCount).toBe(1)

    // PUT /api/settings workspace_auto -> auto reloads MCP
    const toAuto = await fetch(`${base}/api/settings`, { method: "PUT", headers: headers(), body: JSON.stringify({ defaultApprovalPolicy: "auto" }) })
    expect(toAuto.status).toBe(200)
    expect((await toAuto.json() as any).defaultApprovalPolicy).toBe("auto")
    expect(reloadCount).toBe(2)

    // GET /api/mcp includes builtinR
    const mcpRes = await fetch(`${base}/api/mcp`, { headers: headers(false) })
    expect(mcpRes.status).toBe(200)
    const mcpBody = (await mcpRes.json()) as any
    expect(mcpBody.builtinR?.id).toBe("kausal_r")
    expect(mcpBody.builtinR?.enabled).toBe(false)

    // GET /api/mcp/builtin/r
    const rGet = await fetch(`${base}/api/mcp/builtin/r`, { headers: headers(false) })
    expect(rGet.status).toBe(200)
    expect((await rGet.json() as any).builtinR?.id).toBe("kausal_r")

    // POST /api/mcp/builtin/r/probe with customRPath echoes customRPathOverride and rejects control chars
    const rProbeBad = await fetch(`${base}/api/mcp/builtin/r/probe`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ customRPath: "/bad\npath" }),
    })
    expect(rProbeBad.status).toBe(400)

    const rProbe = await fetch(`${base}/api/mcp/builtin/r/probe`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ customRPath: "/nonexistent/custom/Rscript" }),
    })
    expect(rProbe.status).toBe(200)
    const rProbeBody = (await rProbe.json()) as any
    expect(rProbeBody.schema).toBe("killstata_builtin_r_probe")
    expect(rProbeBody.builtinR?.customRPath).toBe("/nonexistent/custom/Rscript")
  })

  test("registers r-parity as a protected curated skill", () => {
    const catalog = listSkillsCatalog(null, null, { dataDir })
    const rParity = catalog.skills.find((s) => s.name === "r-parity")
    expect(rParity).toBeDefined()
    expect(rParity?.source).toBe("curated")
    expect(rParity?.managedCompatible).toBe(true)
    expect(rParity?.editable).toBe(false)
    expect(rParity?.deletable).toBe(false)

    const detail = getSkillDetail("r-parity", null, { dataDir })
    expect(detail.body).toContain("fixest")
    expect(detail.body).toContain("didimputation")
    expect(detail.body).toContain("synthdid")
    expect(detail.body).toContain("lavaan")

    expect(() =>
      upsertCustomSkill({ name: "r-parity", description: "hack", body: "override" }, null, { dataDir }),
    ).toThrow(SkillRegistryError)
    expect(() => deleteCustomSkill("r-parity", "global", null, { dataDir })).toThrow(SkillRegistryError)
  })
})
