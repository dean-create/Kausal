import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace } from "../src/workspaces"

const own = mkdtempSync(path.join(tmpdir(), "ks-pkg-builtin-hint-"))
const prevDataDir = process.env.KILLSTATA_DATA_DIR
afterAll(() => {
  if (prevDataDir === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = prevDataDir
  rmSync(own, { recursive: true, force: true })
})

function setupWorker() {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(own, "data-"))
  const ws = createWorkspace("pkg-builtin-hint")
  const threadId = "11111111-1111-4111-8111-111111111111"
  const turnId = "turn-1"

  const responses: { id: number | string; payload: any }[] = []
  const interactions: any[] = []
  const fakeRpc = {
    respond(id: number | string, result: any) {
      responses.push({ id, payload: result })
    },
  }

  const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:0", token: "test" }, {
    inspect: async (raw) => ({ schema: "killstata_inspect_methods", version: 1, query: (raw as any)?.query ?? "", methods: [] }),
    packages: {
      list: () => ({ corePackages: { statspai: "1.47.0" }, installedPackages: {}, indexUrl: null, updatedAt: null }),
      validateInstall: (_wsId, pkgs) => {
        const list = Array.isArray(pkgs) ? pkgs.map(String) : []
        return { ok: true, specs: list, canonicalNames: list.map((s) => s.split("==")[0]!.toLowerCase()) }
      },
      install: async () => {
        throw new Error("should not run install in unit test")
      },
    },
  })
  ;(worker as any).rpc = fakeRpc
  ;(worker as any).active.set(threadId, turnId)
  ;(worker as any).addInteraction = (_m: any, interaction: any) => {
    interactions.push(interaction)
  }

  return { worker, threadId, turnId, responses, interactions }
}

test("未检索 research_inspect(methods) 时安装重叠包被软拦截，检索后放行弹审批卡", async () => {
  const { worker, threadId, turnId, responses, interactions } = setupWorker()

  // 1. 未调 methods 前请求 doubleml -> 软拦截 prefer_builtin_method，不弹审批卡
  ;(worker as any).onPackagesTool({
    id: 1,
    params: { threadId, turnId, tool: "research_packages", arguments: { action: "install", packages: ["doubleml"] } },
  })
  expect(interactions).toHaveLength(0)
  expect(responses).toHaveLength(1)
  expect(responses[0]!.payload.success).toBe(false)
  const body1 = JSON.parse(responses[0]!.payload.contentItems[0].text)
  expect(body1.ok).toBe(false)
  expect(body1.code).toBe("prefer_builtin_method")
  expect(body1.error).toContain("sp.dml")

  // 2. 非重叠包（如 networkx）不受软拦截，直接弹审批卡
  ;(worker as any).onPackagesTool({
    id: 2,
    params: { threadId, turnId, tool: "research_packages", arguments: { action: "install", packages: ["networkx"] } },
  })
  expect(interactions).toHaveLength(1)

  // 3. 调用 research_inspect(action="methods") 后，再次请求 doubleml -> 正常弹审批卡放行
  await (worker as any).onInspectTool({
    id: 3,
    params: { threadId, turnId, tool: "research_inspect", arguments: { action: "methods", query: "双重机器学习" } },
  })
  ;(worker as any).onPackagesTool({
    id: 4,
    params: { threadId, turnId, tool: "research_packages", arguments: { action: "install", packages: ["doubleml"] } },
  })
  expect(interactions).toHaveLength(2)
  expect(interactions[1].questions[0].card.rows[0].value).toContain("doubleml")
})
