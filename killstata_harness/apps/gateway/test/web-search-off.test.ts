// D6：联网搜索必须保持关闭，并且即使被打开，模型也看不到这个工具（适配层丢弃）。
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { toChatRequest } from "../../../packages/model-adapter/src/translate"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const data = mkdtempSync(path.join(tmpdir(), "ks-ws-")); process.env.KILLSTATA_DATA_DIR = data
const { renderConfig } = await import("../src/codex-home")
const { workspacePaths, createWorkspace } = await import("../src/workspaces")

describe("联网搜索", () => {
  test("每个工作区的 Codex 配置里 web_search 是 disabled（沙箱本来也禁网）", () => {
    const w = workspacePaths(createWorkspace("x").id)
    expect(renderConfig(w, "http://127.0.0.1:1/v1")).toContain('web_search = "disabled"'); rmSync(data, { recursive: true, force: true })
  })
  test("即使 Codex 被配置成 live/cached 而发来 web_search 工具，适配层也不会把它交给模型", () => {
    const { chat, droppedTools } = toChatRequest({ model: "m", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "你好" }] }],
      tools: [{ type: "function", name: "exec_command", parameters: { type: "object" } }, { type: "web_search" }] })
    expect(JSON.stringify(chat)).not.toContain("web_search"); expect(droppedTools).toContain("web_search"); expect((chat.tools as any[]).length).toBe(1)
  })
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
