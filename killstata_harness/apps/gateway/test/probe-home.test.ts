import { afterEach, beforeEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import { createProbePaths, createWorkspace, workspacePaths } from "../src/workspaces"
import { prepareCodexHome, renderConfig } from "../src/codex-home"
import { paths } from "../src/config"
const ROOT = path.resolve(import.meta.dir, "../../..")
let saved: string | undefined
beforeEach(() => { saved = process.env.KILLSTATA_DATA_DIR; process.env.KILLSTATA_DATA_DIR = fs.mkdtempSync(path.join(ROOT, ".cache/probe-home-")) })
afterEach(() => { if (saved === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = saved })
test("probe home不复制研究skills/hooks，不开放engine/skills，catalog unknown/text", () => {
  const w = createProbePaths(randomUUID()), control = path.join(process.env.KILLSTATA_DATA_DIR!, "control")
  const options = { purpose: "probe" as const, modelId: "probe-model", deniedRoots: [control] }
  prepareCodexHome(w, "http://127.0.0.1:1/v1", options)
  expect(fs.existsSync(path.join(w.codexHome, "skills"))).toBe(false); expect(fs.existsSync(path.join(w.codexHome, "hooks.json"))).toBe(false)
  const text = fs.readFileSync(path.join(w.codexHome, "config.toml"), "utf8")
  expect(text).not.toContain(paths.engine); expect(text).not.toContain(path.join(w.codexHome, "skills")); expect(text).not.toContain("PYTHONPATH")
  expect(text).toContain(JSON.stringify(control) + ' = "deny"'); expect(text).toContain('project_doc_max_bytes = 0'); expect(text).toContain('enabled = false')
  expect(text).not.toContain("Kausal 复现重跑"); expect(text).not.toContain("KillStata 复现重跑"); expect(text).toContain('[permissions.research]'); expect(text).toContain('[permissions.repro]')
  expect(JSON.parse(fs.readFileSync(path.join(w.codexHome, "model-catalog.json"), "utf8")).models[0]).toMatchObject({ slug: "probe-model", context_window: null, input_modalities: ["text"] })
})
test("probe缺modelId在home IO前拒绝，不回落普通配置", () => {
  const w = createProbePaths(randomUUID())
  expect(() => prepareCodexHome(w, "http://127.0.0.1:1/v1", { purpose: "probe" } as any)).toThrow()
  expect(() => renderConfig(w, "http://127.0.0.1:1/v1", { purpose: "probe" } as any)).toThrow()
  expect(fs.existsSync(path.join(w.codexHome, "config.toml"))).toBe(false)
})
test("非probe prepareCodexHome预创建pydeps并以read挂载且PYTHONPATH中engine/src排在pydeps之前", () => {
  const ws = createWorkspace("pydeps-mount-test")
  const w = workspacePaths(ws.id)
  expect(fs.existsSync(w.pydeps!)).toBe(true)
  fs.rmSync(w.pydeps!, { recursive: true, force: true })
  prepareCodexHome(w, "http://127.0.0.1:1/v1", { modelId: "test-model" })
  expect(fs.existsSync(w.pydeps!)).toBe(true)
  expect(fs.statSync(w.pydeps!).mode & 0o777).toBe(0o700)
  const text = fs.readFileSync(path.join(w.codexHome, "config.toml"), "utf8")
  expect(text).toContain("Kausal 复现重跑")
  const researchSec = text.slice(text.indexOf("[permissions.research.filesystem]"), text.indexOf("[permissions.repro]"))
  const reproSec = text.slice(text.indexOf("[permissions.repro.filesystem]"), text.indexOf("[shell_environment_policy]"))
  expect(researchSec).toContain(`${JSON.stringify(w.pydeps!)} = "read"`)
  expect(reproSec).toContain(`${JSON.stringify(w.pydeps!)} = "read"`)
  const delimiter = process.platform === "win32" ? ";" : ":"
  const expectedPythonPath = [path.join(paths.engine, "src"), w.pydeps!].join(delimiter)
  expect(text).toContain(`PYTHONPATH = ${JSON.stringify(expectedPythonPath)}`)
})
