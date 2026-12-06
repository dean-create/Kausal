import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  deleteMcpServer,
  importMcpJson,
  listConfiguredMcpIds,
  listMcpServers,
  McpRegistryError,
  readMcpStore,
  renderMcpServersToml,
  SECRET_MASK,
  upsertMcpServer,
} from "../src/mcp-registry"
import { WorkspaceWorker } from "../src/worker"
import { bindThreadProfile } from "../src/thread-profiles"
import { createWorkspace, workspacePaths } from "../src/workspaces"

describe("mcp-registry", () => {
  let tmp: string
  let dataDir: string

  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "kausal-mcp-test-"))
    dataDir = path.join(tmp, "data")
  })

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  test("validates id, rejects reserved ids, masks secrets and preserves secrets on update", () => {
    const opts = { dataDir }
    expect(() => upsertMcpServer({ id: "adapter", name: "x", transport: "stdio", command: "node" }, opts)).toThrow(McpRegistryError)
    expect(() => upsertMcpServer({ id: "codex_apps", name: "x", transport: "stdio", command: "node" }, opts)).toThrow(McpRegistryError)
    expect(() => upsertMcpServer({ id: "bad id!", name: "x", transport: "stdio", command: "node" }, opts)).toThrow(McpRegistryError)

    const created = upsertMcpServer(
      {
        id: "fred_mcp",
        name: "FRED API",
        transport: "http",
        url: "https://example.com/mcp",
        bearerToken: "super-secret-token",
        headers: { "X-Api-Key": "key-123" },
        approvalMode: "writes",
      },
      opts,
    )
    expect(created.hasBearerToken).toBe(true)
    expect(created.headersMasked).toEqual({ "X-Api-Key": SECRET_MASK })
    expect(JSON.stringify(created)).not.toContain("super-secret-token")
    expect(JSON.stringify(created)).not.toContain("key-123")

    // Update passing sentinel mask preserves existing secrets
    upsertMcpServer(
      {
        id: "fred_mcp",
        name: "FRED API v2",
        transport: "http",
        url: "https://example.com/mcp",
        bearerToken: SECRET_MASK,
        headers: { "X-Api-Key": SECRET_MASK },
        approvalMode: "prompt",
      },
      opts,
    )
    const stored = readMcpStore(opts).servers.fred_mcp!
    expect(stored.bearerToken).toBe("super-secret-token")
    expect(stored.headers?.["X-Api-Key"]).toBe("key-123")
    expect(stored.approvalMode).toBe("prompt")
  })

  test("importMcpJson parses mcpServers wrapper and flat objects, and renders TOML for enabled servers", () => {
    const opts = { dataDir }
    const imported = importMcpJson(
      {
        jsonText: JSON.stringify({
          mcpServers: {
            worldbank: { command: "npx", args: ["-y", "wb-mcp"], env: { WB_TOKEN: "abc" } },
            disabled_srv: { command: "node", args: ["srv.js"], disabled: true },
          },
        }),
        approvalMode: "approve",
      },
      opts,
    )
    expect(imported.length).toBe(2)
    expect(listConfiguredMcpIds(opts)).toEqual(["disabled_srv", "worldbank"])
    expect(listMcpServers({}, opts).find((s) => s.id === "disabled_srv")?.status).toBe("disabled")

    const toml = renderMcpServersToml(opts)
    expect(toml).toContain("[mcp_servers.worldbank]")
    expect(toml).toContain('default_tools_approval_mode = "approve"')
    expect(toml).toContain('command = "npx"')
    expect(toml).not.toContain("[mcp_servers.disabled_srv]")

    deleteMcpServer("worldbank", opts)
    expect(listConfiguredMcpIds(opts)).toEqual(["disabled_srv"])
  })

  test("listMcpStatuses parses runtimeStatus/toolsError in Full mode and reloadMcpConfig evicts idle managed threads", async () => {
    const wsId = createWorkspace("mcp-test").id
    const ws = workspacePaths(wsId)
    try {
      const worker = new (WorkspaceWorker as any)(wsId, { url: "http://127.0.0.1:19999/v1", token: "t" })
      ;(worker as any).paths = ws
      const calls: Array<{ method: string; params: any }> = []
      ;(worker as any).rpc = {
        async request(method: string, params: any) {
          calls.push({ method, params })
          if (method === "mcpServerStatus/list") {
            return {
              data: [
                {
                  name: "ok_srv",
                  runtimeStatus: { state: "connected" },
                  authStatus: "not_logged_in",
                  tools: [{ name: "ping", description: "Ping tool", annotations: { readOnlyHint: true } }],
                },
                {
                  name: "bad_srv",
                  runtimeStatus: { state: "failed", error: "connection refused" },
                  toolsError: "spawn ENOENT Bearer sk-secret-1234567890",
                  tools: [],
                },
              ],
            }
          }
          return {}
        },
      }

      const statuses = await worker.listMcpStatuses()
      expect(calls[0]).toEqual({ method: "mcpServerStatus/list", params: {} })
      expect(statuses.ok_srv).toEqual({
        status: "connected",
        tools: [{ name: "ping", description: "Ping tool", readOnly: true }],
      })
      expect(statuses.bad_srv?.status).toBe("failed")
      expect(statuses.bad_srv?.statusError).toContain("spawn ENOENT")
      expect(statuses.bad_srv?.statusError).not.toContain("sk-secret-1234567890")

      const tManagedIdle = "00000000-0000-4000-8000-000000000101"
      const tManagedBusy = "00000000-0000-4000-8000-000000000102"
      const tFreeIdle = "00000000-0000-4000-8000-000000000103"
      bindThreadProfile(ws, tManagedIdle, "managed")
      bindThreadProfile(ws, tManagedBusy, "managed")
      bindThreadProfile(ws, tFreeIdle, "free")
      ;(worker as any).loaded.add(tManagedIdle)
      ;(worker as any).loaded.add(tManagedBusy)
      ;(worker as any).loaded.add(tFreeIdle)
      ;(worker as any).active.set(tManagedBusy, "turn-1")

      await worker.reloadMcpConfig()
      expect(calls.some((c) => c.method === "config/mcpServer/reload")).toBe(true)
      expect((worker as any).loaded.has(tManagedIdle)).toBe(false)
      expect((worker as any).loaded.has(tManagedBusy)).toBe(true)
      expect((worker as any).loaded.has(tFreeIdle)).toBe(true)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })
})
