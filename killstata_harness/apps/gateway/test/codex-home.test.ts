// codex-home.ts 核心配置不变量与 Codex 0.180+ #68884 AutoReview 回归守卫。
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { isolateGatewayTestEnv } from "../../../scripts/test-env-isolation"
import { CodexRpc, harnessRoot } from "../../../packages/codex-client/src/rpc"

const dataDir = mkdtempSync(path.join(tmpdir(), "ks-codex-home-test-"))
const extraDirs: string[] = []
isolateGatewayTestEnv({ KILLSTATA_DATA_DIR: dataDir })
afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true })
  for (const d of extraDirs) rmSync(d, { recursive: true, force: true })
})

const { prepareCodexHome, renderConfig } = await import("../src/codex-home")
const { createProbePaths, createWorkspace, workspacePaths, writeWorkspaceSourceDir } = await import("../src/workspaces")

const codexBin = path.join(harnessRoot, ".cache/npm-codex/node_modules/.bin/codex")

function assertManualReviewInvariants(toml: string, adapterURL: string) {
  expect(toml).not.toMatch(/auto_review|guardian_subagent|workspace-write|guardian_approval\s*=\s*true/i)
  const parsed = Bun.TOML.parse(toml) as Record<string, any>
  expect(parsed.model_provider).toBe("adapter")
  expect(parsed.model_providers?.adapter?.base_url).toBe(adapterURL)
  expect(parsed.approval_policy).toBe("on-request")
  expect(parsed.approvals_reviewer).toBe("user")
  expect(parsed.default_permissions).toBe("research")
  expect(parsed.sandbox_mode).toBeUndefined()
  expect(parsed.features?.guardian_approval).toBe(false)
  expect(parsed.permissions?.research?.network?.enabled).toBe(false)
  expect(parsed.permissions?.repro?.network?.enabled).toBe(false)
}

describe("codex-home #68884 AutoReview 回归守卫", () => {
  test("标准研究配置显式锁定 approvals_reviewer=user、guardian_approval=false、adapter 与 research 档案", () => {
    const ws = createWorkspace("auto-review-guard-normal")
    const w = workspacePaths(ws.id)
    const adapterURL = "http://127.0.0.1:18901/v1"
    const toml = renderConfig(w, adapterURL, { modelId: "deepseek-chat" })
    assertManualReviewInvariants(toml, adapterURL)
  })

  test("绑定本机项目目录（sourceDir）时仍严格保持手动审批且绝不退化为 workspace-write AutoReview", () => {
    const ws = createWorkspace("auto-review-guard-sourcedir")
    const w = workspacePaths(ws.id)
    const srcDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-codex-home-src-")))
    extraDirs.push(srcDir)
    writeWorkspaceSourceDir(w, srcDir)
    const adapterURL = "http://127.0.0.1:18902/v1"
    const toml = renderConfig(w, adapterURL, { modelId: "deepseek-chat" })
    assertManualReviewInvariants(toml, adapterURL)
    const parsed = Bun.TOML.parse(toml) as Record<string, any>
    expect(parsed.permissions?.research?.filesystem?.[srcDir]).toBe("write")
  })

  test("自检配置（purpose=probe）同样显式锁定手动审批与关闭 Guardian", () => {
    const w = createProbePaths("00000000-0000-4000-8000-000000000180")
    const adapterURL = "http://127.0.0.1:18903/v1"
    const toml = renderConfig(w, adapterURL, { purpose: "probe", modelId: "probe-model" })
    assertManualReviewInvariants(toml, adapterURL)
  })

  test("真实 Codex app-server 解析生成的 config.toml 零告警且 thread/start 保持 approvalsReviewer=user", async () => {
    if (!existsSync(codexBin)) return // 无本地 Codex 二进制（如精简 CI 环境）时跳过
    const ws = createWorkspace("auto-review-guard-live-rpc")
    const w = workspacePaths(ws.id)
    const adapterURL = "http://127.0.0.1:1/v1"
    prepareCodexHome(w, adapterURL, { modelId: "deepseek-chat" })
    const toml = readFileSync(path.join(w.codexHome, "config.toml"), "utf8")
    assertManualReviewInvariants(toml, adapterURL)

    const rpc = new CodexRpc({ KILLSTATA_ADAPTER_TOKEN: "synthetic-test-token" }, w.codexHome, w.outputs)
    try {
      await rpc.init()
      const cfg = await rpc.request("config/read", {})
      const started = await rpc.request("thread/start", {
        cwd: w.outputs,
        permissions: "research",
        approvalPolicy: "on-request",
        baseInstructions: "synthetic auto-review guard check",
      })
      const warnings = rpc.notes.filter(
        (n) => n.method === "configWarning" || n.method === "deprecationNotice" || n.method === "guardianWarning",
      )
      expect(warnings).toEqual([])
      expect(cfg?.config?.approvals_reviewer).toBe("user")
      expect(cfg?.config?.approval_policy).toBe("on-request")
      expect(cfg?.config?.model_provider).toBe("adapter")
      expect(cfg?.config?.features?.guardian_approval).toBe(false)
      expect(started?.approvalsReviewer).toBe("user")
      expect(started?.approvalPolicy).toBe("on-request")
      expect(started?.modelProvider).toBe("adapter")
      expect(started?.sandbox?.networkAccess).toBe(false)
    } finally {
      await rpc.closeAndWait()
    }
  }, 30_000)
})
