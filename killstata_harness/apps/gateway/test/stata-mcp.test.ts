import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { BuiltinStataProbeResult } from "../../../packages/contract/src"
import { renderConfig } from "../src/codex-home"
import { paths } from "../src/config"
import { importMcpJson, McpRegistryError, RESERVED_MCP_IDS, upsertMcpServer } from "../src/mcp-registry"
import { createResearchPackagesHandler } from "../src/research-packages"
import { deleteCustomSkill, getSkillDetail, listSkillsCatalog, SkillRegistryError, upsertCustomSkill } from "../src/skills-registry"
import {
  BUILTIN_STATA_MCP_ID,
  builtinStataRoutingGuidance,
  clearStataProbeCache,
  getBuiltinStataView,
  isBuiltinStataEnabled,
  probeLocalStata,
  readBuiltinStataConfig,
  renderBuiltinStataMcpToml,
  updateBuiltinStataConfig,
} from "../src/stata-mcp"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace, workspacePaths, type WorkspacePaths } from "../src/workspaces"

const okProbe = (overrides: Partial<BuiltinStataProbeResult> = {}): BuiltinStataProbeResult => ({
  available: true,
  stataPath: "/Applications/Stata/StataMP.app/Contents/MacOS/stata-mp",
  version: "18.0",
  edition: "mp",
  backend: "pystata",
  pystataAvailable: true,
  consoleAvailable: true,
  checkedAt: 1_700_000_000_000,
  ...overrides,
})

const missingProbe = (reason = "未找到本机 Stata"): BuiltinStataProbeResult => ({
  available: false,
  backend: "none",
  pystataAvailable: false,
  consoleAvailable: false,
  reason,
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

describe("stata-mcp", () => {
  let tmp: string
  let dataDir: string
  let prevDataDir: string | undefined

  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "kausal-stata-mcp-test-"))
    dataDir = path.join(tmp, "data")
    prevDataDir = process.env.KILLSTATA_DATA_DIR
    clearStataProbeCache()
  })

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.KILLSTATA_DATA_DIR
    else process.env.KILLSTATA_DATA_DIR = prevDataDir
    clearStataProbeCache()
    rmSync(tmp, { recursive: true, force: true })
  })

  test("reserves kausal_stata in MCP registry against manual upsert and JSON import", () => {
    expect(RESERVED_MCP_IDS.has(BUILTIN_STATA_MCP_ID)).toBe(true)
    expect(() =>
      upsertMcpServer({ id: "kausal_stata", name: "Fake Stata", transport: "stdio", command: "python" }, { dataDir }),
    ).toThrow(McpRegistryError)
    expect(() =>
      importMcpJson(
        { jsonText: JSON.stringify({ mcpServers: { kausal_stata: { command: "python" } } }) },
        { dataDir },
      ),
    ).toThrow(McpRegistryError)
  })

  test("persists config with 0600 mode, validates inputs, and refuses enabling when Stata is unavailable", () => {
    const opts = { dataDir }
    expect(readBuiltinStataConfig(opts)).toMatchObject({ enabled: false, approvalMode: "writes" })
    expect(isBuiltinStataEnabled(opts)).toBe(false)
    expect(builtinStataRoutingGuidance(opts)).toBeNull()

    // Illegal customStataPath characters rejected
    expect(() => probeLocalStata("/bad/path\nrm -rf", opts)).toThrow(McpRegistryError)
    expect(() => probeLocalStata("/bad/path\r", opts)).toThrow(McpRegistryError)
    expect(() => probeLocalStata("/bad/path\0", opts)).toThrow(McpRegistryError)

    // Illegal approvalMode rejected
    expect(() =>
      updateBuiltinStataConfig({ approvalMode: "invalid" as any }, { ...opts, probeFn: () => okProbe() }),
    ).toThrow(McpRegistryError)

    // Enabling without available Stata fails with 400
    let caught: unknown
    try {
      updateBuiltinStataConfig({ enabled: true }, { ...opts, probeFn: () => missingProbe() })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(McpRegistryError)
    expect((caught as McpRegistryError).status).toBe(400)
    expect((caught as McpRegistryError).message).toContain("未检测到可用的本机 Stata，无法启用")
    expect(isBuiltinStataEnabled(opts)).toBe(false)

    // Enabling with available Stata succeeds and writes 0600 file
    const enabledView = updateBuiltinStataConfig(
      { enabled: true, approvalMode: "prompt", customStataPath: "  C:\\Program Files\\Stata18\\StataMP-64.exe  " },
      { ...opts, probeFn: () => okProbe(), now: () => 12345 },
    )
    expect(enabledView.enabled).toBe(true)
    expect(enabledView.approvalMode).toBe("prompt")
    expect(enabledView.customStataPath).toBe("C:\\Program Files\\Stata18\\StataMP-64.exe")
    expect(enabledView.status).toBe("idle")
    expect(enabledView.updatedAt).toBe(12345)

    const cfgFile = path.join(dataDir, "builtin-stata.json")
    expect(lstatSync(cfgFile).mode & 0o777).toBe(0o600)

    // Runtime view attaches runtime status & tools
    const viewWithRuntime = getBuiltinStataView(
      { status: "connected", tools: [{ name: "stata_run", readOnly: false }] },
      { ...opts, probeFn: () => okProbe() },
    )
    expect(viewWithRuntime.status).toBe("connected")
    expect(viewWithRuntime.tools).toEqual([{ name: "stata_run", readOnly: false }])

    // Clear customStataPath with null and disable
    const disabledView = updateBuiltinStataConfig(
      { enabled: false, customStataPath: null },
      { ...opts, probeFn: () => missingProbe(), now: () => 12346 },
    )
    expect(disabledView.enabled).toBe(false)
    expect(disabledView.customStataPath).toBeUndefined()
    expect(disabledView.status).toBe("disabled")

    // P0 #3 regression: probeOverride + customStataPathOverride must NOT be clobbered by old saved config
    const customProbe = okProbe({ stataPath: "/opt/stata18/stata-mp", version: "18.5", edition: "mp" })
    const customView = getBuiltinStataView(undefined, {
      dataDir,
      probeFn: () => missingProbe("default path missing"),
      probeOverride: customProbe,
      customStataPathOverride: "/opt/stata18",
    })
    expect(customView.probe.available).toBe(true)
    expect(customView.probe.version).toBe("18.5")
    expect(customView.customStataPath).toBe("/opt/stata18")
  })

  test("probeLocalStata gracefully degrades on subprocess failure and caches for 15s unless forced", () => {
    let clock = 100_000
    const res1 = probeLocalStata(undefined, {
      pythonBin: path.join(tmp, "nonexistent-python"),
      engineDir: paths.engine,
      now: () => clock,
    })
    expect(res1.available).toBe(false)
    expect(res1.backend).toBe("none")
    expect(res1.pystataAvailable).toBe(false)
    expect(res1.consoleAvailable).toBe(false)
    expect(res1.reason).toBeTruthy()
    expect(res1.checkedAt).toBe(100_000)

    // Within 15s returns cached timestamp
    clock = 105_000
    const res2 = probeLocalStata(undefined, {
      pythonBin: path.join(tmp, "nonexistent-python"),
      engineDir: paths.engine,
      now: () => clock,
    })
    expect(res2.checkedAt).toBe(100_000)

    // forceProbe bypasses cache
    clock = 106_000
    const res3 = probeLocalStata(undefined, {
      pythonBin: path.join(tmp, "nonexistent-python"),
      engineDir: paths.engine,
      now: () => clock,
      forceProbe: true,
    })
    expect(res3.checkedAt).toBe(106_000)
  })

  test("renderBuiltinStataMcpToml safely escapes Windows paths and only renders when enabled", () => {
    const w = makeFakeWorkspace(path.join(tmp, "ws with space"))
    const opts = { dataDir, pythonBin: "C:\\Kausal Runtime\\venv\\Scripts\\python.exe", engineDir: "C:\\Kausal Runtime\\engine" }

    expect(renderBuiltinStataMcpToml(w, "C:\\Users\\Alice\\My Project", opts)).toBe("")

    updateBuiltinStataConfig(
      { enabled: true, approvalMode: "writes", customStataPath: "C:\\Program Files\\Stata18\\StataMP-64.exe" },
      { dataDir, probeFn: () => okProbe() },
    )

    const toml = renderBuiltinStataMcpToml(w, "C:\\Users\\Alice\\My Project", opts)
    expect(toml).toContain("[mcp_servers.kausal_stata]")
    expect(toml).toContain('default_tools_approval_mode = "writes"')
    expect(toml).toContain('command = "C:\\\\Kausal Runtime\\\\venv\\\\Scripts\\\\python.exe"')
    expect(toml).toContain('args = ["-m", "killstata_econometrics_engine.stata_mcp_server"]')
    expect(toml).toContain(`cwd = ${JSON.stringify(w.outputs)}`)
    expect(toml).toContain('"STATA_CODE_COMMAND_POLICY" = "enforce"')
    expect(toml).toContain(`"KAUSAL_WORKSPACE_INPUTS" = ${JSON.stringify(w.inputs)}`)
    expect(toml).toContain(`"KAUSAL_WORKSPACE_OUTPUTS" = ${JSON.stringify(w.outputs)}`)
    expect(toml).toContain('"KAUSAL_WORKSPACE_SOURCE_DIR" = "C:\\\\Users\\\\Alice\\\\My Project"')
    expect(toml).toContain('"KAUSAL_STATA_PATH" = "C:\\\\Program Files\\\\Stata18\\\\StataMP-64.exe"')
  })

  test("codex-home renderConfig includes kausal_stata only when enabled and never in probe mode", () => {
    process.env.KILLSTATA_DATA_DIR = dataDir
    const ws = createWorkspace("stata-codex-home")
    const w = workspacePaths(ws.id)

    const beforeToml = renderConfig(w, "http://127.0.0.1:19999/v1")
    expect(beforeToml).not.toContain("[mcp_servers.kausal_stata]")

    updateBuiltinStataConfig({ enabled: true, approvalMode: "writes" }, { dataDir, probeFn: () => okProbe() })
    const enabledToml = renderConfig(w, "http://127.0.0.1:19999/v1")
    expect(enabledToml).toContain("[mcp_servers.kausal_stata]")
    expect(enabledToml).toContain('"STATA_CODE_COMMAND_POLICY" = "enforce"')

    const probeToml = renderConfig(w, "http://127.0.0.1:19999/v1", { purpose: "probe", modelId: "synthetic-model" })
    expect(probeToml).not.toContain("[mcp_servers.kausal_stata]")
  })

  test("worker disables kausal_stata in managed threads and injects stageGuidance only in enabled non-managed non-light turns", async () => {
    process.env.KILLSTATA_DATA_DIR = dataDir
    const ws = createWorkspace("stata-worker-test")
    const w = workspacePaths(ws.id)
    writeFileSync(path.join(w.inputs, "sample.csv"), "id,y,x\n1,2,3\n")
    const adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.166.0" }
    const worker = new WorkspaceWorker(ws.id, adapter)
    const requests: Array<{ method: string; params: any }> = []
    ;(worker as any).rpc = {
      async request(method: string, params: any) {
        requests.push({ method, params })
        if (method === "thread/start") return { thread: { id: randomUUID() } }
        if (method === "turn/start") return { turn: { id: randomUUID() } }
        return {}
      },
      respond() {},
    }

    // Managed thread always disables kausal_stata even when builtin Stata is enabled
    updateBuiltinStataConfig({ enabled: true, approvalMode: "writes" }, { dataDir, probeFn: () => okProbe() })
    const managedTid = await worker.createThread({ profile: "managed" })
    const managedStart = requests.at(-1)!
    expect(managedStart.method).toBe("thread/start")
    expect(managedStart.params.config["mcp_servers.kausal_stata.enabled"]).toBe(false)

    // Managed turn does NOT receive Stata routing guidance
    await worker.startTurn(managedTid, "请用 Stata 跑一下回归", "default")
    const managedTurn = requests.at(-1)!
    const managedDevInst: string = managedTurn.params.collaborationMode?.settings?.developer_instructions ?? ""
    expect(managedDevInst).not.toContain("[内置 Stata MCP 路由规则]")

    // Free thread normal research turn receives Stata routing guidance when enabled
    const freeTid = await worker.createThread({ profile: "free" })
    await worker.startTurn(freeTid, "请用 Stata 核对 sample.csv 的回归结果", "default")
    const freeTurn = requests.at(-1)!
    const freeDevInst: string = freeTurn.params.collaborationMode?.settings?.developer_instructions ?? ""
    expect(freeDevInst).toContain("[内置 Stata MCP 路由规则]")
    expect(freeDevInst).toContain("outputs/stata/")

    // Free thread lightweight chat turn (workspace with no inputs) does NOT receive Stata routing guidance
    const emptyWs = createWorkspace("stata-light-chat")
    const lightWorker = new WorkspaceWorker(emptyWs.id, adapter)
    const lightRequests: Array<{ method: string; params: any }> = []
    ;(lightWorker as any).rpc = {
      async request(method: string, params: any) {
        lightRequests.push({ method, params })
        if (method === "thread/start") return { thread: { id: randomUUID() } }
        if (method === "turn/start") return { turn: { id: randomUUID() } }
        return {}
      },
      respond() {},
    }
    const lightTid = await lightWorker.createThread({ profile: "free" })
    await lightWorker.startTurn(lightTid, "你好", "default")
    const lightTurn = lightRequests.at(-1)!
    const lightDevInst: string = lightTurn.params.collaborationMode?.settings?.developer_instructions ?? ""
    expect(lightDevInst).not.toContain("[内置 Stata MCP 路由规则]")

    // P1 #5 regression: when disabled mid-thread, next turn MUST re-send collaborationMode to clear stale Stata guidance
    updateBuiltinStataConfig({ enabled: false }, { dataDir, probeFn: () => okProbe() })
    ;(worker as any).active.delete(freeTid)
    await worker.startTurn(freeTid, "请继续分析 sample.csv", "default")
    const disabledTurn = requests.at(-1)!
    expect(disabledTurn.params.collaborationMode).toBeDefined()
    const disabledDevInst: string = disabledTurn.params.collaborationMode?.settings?.developer_instructions ?? ""
    expect(disabledDevInst).not.toContain("[内置 Stata MCP 路由规则]")

    // Subsequent turn when Stata remains disabled does not redundantly force collaborationMode
    ;(worker as any).active.delete(freeTid)
    await worker.startTurn(freeTid, "再看下描述统计", "default")
    const steadyDisabledTurn = requests.at(-1)!
    expect(steadyDisabledTurn.params.collaborationMode).toBeUndefined()
  })

  test("registers stata-parity as a protected curated skill and protects stata-code in research_packages", () => {
    const w = makeFakeWorkspace(path.join(tmp, "ws-skill"))
    const cat = listSkillsCatalog("ws-skill", w, { dataDir })
    const parity = cat.skills.find((s) => s.name === "stata-parity")
    expect(parity).toBeDefined()
    expect(parity!.source).toBe("curated")
    expect(parity!.originRepo).toBe("kausal-curated/stata-parity")
    expect(parity!.managedCompatible).toBe(true)

    const detail = getSkillDetail("stata-parity", w, { dataDir })
    expect(detail.body).toContain("reghdfe")
    expect(detail.body).toContain("outputs/stata/")

    expect(() => upsertCustomSkill({ name: "stata-parity", description: "x", body: "y" }, w, { dataDir })).toThrow(SkillRegistryError)
    expect(() => deleteCustomSkill("stata-parity", "global", w, { dataDir })).toThrow(SkillRegistryError)

    const pkgHandler = createResearchPackagesHandler({
      pythonBin: paths.python,
      harnessRoot: paths.harnessRoot,
      engineDir: paths.engine,
      workspace: w,
    })
    const check = pkgHandler.validateInstall("ws-skill", ["stata-code"])
    expect(check.ok).toBe(false)
    if (!check.ok) expect(check.code).toBe("core_package_protected")
  })
})
