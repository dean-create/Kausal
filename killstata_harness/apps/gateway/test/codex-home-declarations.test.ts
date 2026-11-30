// 独立实验绑定不能借用普通模型的窗口/图片运行配置。
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../.."), data = mkdtempSync(path.join(root, ".cache/catalog-binding-"))
const names = ["KILLSTATA_DATA_DIR", "UPSTREAM_BASE_URL", "KILLSTATA_MODEL", "KILLSTATA_MODEL_CONTEXT", "KILLSTATA_MODEL_IMAGES", "DEEPSEEK_API_KEY"]
const original = new Map(names.map((name) => [name, process.env[name]]))
for (const name of names) delete process.env[name]
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "synthetic-catalog-binding"
const { saveSettings } = await import("../src/settings")
const { createWorkspace, workspacePaths } = await import("../src/workspaces")
const { prepareCodexHome } = await import("../src/codex-home")
saveSettings({ provider: "deepseek", model: "normal-model", baseURL: "http://127.0.0.1:1/v1", modelInfo: { contextWindow: 131072, images: true }, imageInputEnabled: true })
afterAll(() => { rmSync(data, { recursive: true, force: true }); for (const [name, value] of original) { if (value === undefined) delete process.env[name]; else process.env[name] = value } })
function catalog(modelId?: string) {
  const workspace = workspacePaths(createWorkspace("synthetic catalog binding").id)
  prepareCodexHome(workspace, "http://127.0.0.1:1/v1", modelId === undefined ? {} : { modelId })
  return JSON.parse(readFileSync(path.join(workspace.codexHome, "model-catalog.json"), "utf8")).models[0]
}
test("普通绑定保留明确声明窗口及用户图片选择", () => {
  expect(catalog()).toMatchObject({ slug: "normal-model", context_window: 131072, max_context_window: 131072, input_modalities: ["text", "image"] })
})
test("实验model override默认null/text，不搬普通模型声明与开关", () => {
  for (const modelId of ["approved-other-model", "normal-model"]) expect(catalog(modelId)).toMatchObject({ slug: modelId, context_window: null, max_context_window: null, input_modalities: ["text"] })
})
