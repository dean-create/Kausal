// 仅本地合成产品/工作区；普通线程参数用真实caller＋合成RPC观察，不调用模型。
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { randomUUID, createHash } from "node:crypto"
import * as childProcess from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { paths } from "../src/config"
import { baseInstructions, prepareCodexHome, PROBE_INSTRUCTIONS, renderConfig } from "../src/codex-home"
import { createProbePaths, createWorkspace, listWorkspaces, workspacePaths } from "../src/workspaces"
import { WorkspaceWorker } from "../src/worker"
import { CodexRpc } from "../../../packages/codex-client/src/rpc"

const ROOT = path.resolve(import.meta.dir, "../../.."), adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic-snapshot-model" }
const product = (w: ReturnType<typeof workspacePaths>) => path.join(w.codexHome, "harness-product")
let savedData: string | undefined, savedGate: string | undefined, savedPaths: { baseInstructions: string; compactPrompt: string; skills: string }, directory: string
beforeEach(() => {
  savedData = process.env.KILLSTATA_DATA_DIR; savedGate = process.env.KILLSTATA_GATE
  savedPaths = { baseInstructions: paths.baseInstructions, compactPrompt: paths.compactPrompt, skills: paths.skills }
  directory = mkdtempSync(path.join(ROOT, ".cache/snapshot-boot-")); process.env.KILLSTATA_DATA_DIR = path.join(directory, "data"); process.env.KILLSTATA_GATE = "off"
  Object.assign(paths, { baseInstructions: path.join(directory, "base.md"), compactPrompt: path.join(directory, "compact.md"), skills: path.join(directory, "source-skills") })
  mkdirSync(path.join(paths.skills, "synthetic"), { recursive: true }); source("A")
})
afterEach(() => { mock.restore(); Object.assign(paths, savedPaths); if (savedData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = savedData; if (savedGate === undefined) delete process.env.KILLSTATA_GATE; else process.env.KILLSTATA_GATE = savedGate })
function source(version: string) {
  writeFileSync(paths.baseInstructions, `base-${version}`); writeFileSync(paths.compactPrompt, `compact-${version}`)
  writeFileSync(path.join(paths.skills, "synthetic/SKILL.md"), `---\nname: synthetic\ndescription: synthetic snapshot fixture\n---\nskill-${version}`)
  const helper = path.join(paths.skills, "synthetic/helper.py"); writeFileSync(helper, `print('${version}')\n`); chmodSync(helper, 0o755)
}
function tree(directory: string): Record<string, string> {
  const entries: Record<string, string> = {}
  const walk = (folder: string) => { for (const f of readdirSync(folder, { withFileTypes: true })) { const file = path.join(folder, f.name); if (f.isDirectory()) walk(file); else entries[path.relative(directory, file)] = createHash("sha256").update(readFileSync(file)).digest("hex") } }
  walk(directory); return entries
}
function fakeRpc(worker: WorkspaceWorker) {
  const calls: { method: string; params: any }[] = []
  ;(worker as any).rpc = { async request(method: string, params: any) { calls.push({ method, params }); return { thread: { id: "11111111-1111-4111-8111-111111111111" } } } }
  return calls
}

test("新工作区发布前捕获A，live变B后boot/线程仍A，派生skills可修复而canonical不改", async () => {
  const w = workspacePaths(createWorkspace("snapshot A").id)
  expect(existsSync(path.join(product(w), "manifest.json"))).toBe(true)
  const original = tree(product(w)); source("B")
  prepareCodexHome(w, adapter.url, { modelId: adapter.modelId })
  expect(readFileSync(path.join(w.codexHome, "config.toml"), "utf8")).toContain('compact_prompt = "compact-A"')
  expect((baseInstructions as any)(w)).toBe("base-A")
  expect(readFileSync(path.join(w.codexHome, "skills/synthetic/helper.py"), "utf8")).toBe("print('A')\n")
  expect(statSync(path.join(w.codexHome, "skills/synthetic/helper.py")).mode & 0o777).toBe(0o755)
  const worker = new WorkspaceWorker(path.basename(w.root), adapter), calls = fakeRpc(worker); await worker.createThread()
  expect(calls[0]?.method).toBe("thread/start"); expect(calls[0]?.params.baseInstructions).toBe("base-A")
  writeFileSync(path.join(w.codexHome, "skills/synthetic/helper.py"), "damaged derived copy")
  prepareCodexHome(w, adapter.url, { modelId: adapter.modelId })
  expect(readFileSync(path.join(w.codexHome, "skills/synthetic/helper.py"), "utf8")).toBe("print('A')\n")
  expect(tree(product(w))).toEqual(original)
  const newer = workspacePaths(createWorkspace("snapshot B").id); prepareCodexHome(newer, adapter.url, { modelId: adapter.modelId })
  expect((baseInstructions as any)(newer)).toBe("base-B"); expect(renderConfig(newer, adapter.url, { modelId: adapter.modelId })).toContain('compact_prompt = "compact-B"')
  expect(readFileSync(path.join(newer.codexHome, "skills/synthetic/helper.py"), "utf8")).toBe("print('B')\n")
})

test("已有坏canonical不可回落live，Worker在spawn前拒绝，旧配置不改", async () => {
  const id = createWorkspace("corrupt snapshot").id, w = workspacePaths(id), canonical = product(w)
  mkdirSync(canonical, { recursive: true }); writeFileSync(path.join(canonical, "manifest.json"), '{"version":999}')
  writeFileSync(path.join(w.codexHome, "config.toml"), "old config")
  const spawn = spyOn(childProcess, "spawn"), worker = new WorkspaceWorker(id, adapter)
  expect(() => prepareCodexHome(w, adapter.url, { modelId: adapter.modelId })).toThrow()
  expect(() => renderConfig(w, adapter.url, { modelId: adapter.modelId })).toThrow()
  expect(() => (baseInstructions as any)(w)).toThrow()
  await expect(worker.ensure()).rejects.toBeInstanceOf(Error)
  expect(spawn).not.toHaveBeenCalled(); expect((worker as any).rpc).toBeUndefined()
  expect(readFileSync(path.join(w.codexHome, "config.toml"), "utf8")).toBe("old config")
})

test("捕获失败不发布workspace，保留诊断目录而不列成可用研究", () => {
  paths.baseInstructions = path.join(directory, "absent-base.md")
  expect(() => createWorkspace("must not publish")).toThrow()
  expect(listWorkspaces()).toEqual([])
  const roots = readdirSync(path.join(process.env.KILLSTATA_DATA_DIR!, "workspaces"))
  expect(roots.length).toBe(1); expect(existsSync(path.join(process.env.KILLSTATA_DATA_DIR!, "workspaces", roots[0]!, "workspace.json"))).toBe(false)
})

test("legacy只沿旧兼容不补拍；probe不读取普通产品源或创建普通快照", () => {
  const id = randomUUID(), w = workspacePaths(id)
  for (const d of [w.inputs, w.outputs, w.repro, path.join(w.codexHome, "home")]) mkdirSync(d, { recursive: true })
  writeFileSync(path.join(w.root, "workspace.json"), JSON.stringify({ id, name: "legacy", createdAt: 0 }))
  prepareCodexHome(w, adapter.url, { modelId: adapter.modelId }); expect(existsSync(product(w))).toBe(false); expect((baseInstructions as any)(w)).toBe("base-A")
  source("B"); prepareCodexHome(w, adapter.url, { modelId: adapter.modelId }); expect(existsSync(product(w))).toBe(false); expect((baseInstructions as any)(w)).toBe("base-B")
  const probe = createProbePaths(randomUUID())
  paths.baseInstructions = path.join(directory, "missing-base"); paths.compactPrompt = path.join(directory, "missing-compact"); paths.skills = path.join(directory, "missing-skills")
  prepareCodexHome(probe, adapter.url, { purpose: "probe", modelId: adapter.modelId })
  expect(existsSync(product(probe))).toBe(false); expect(existsSync(path.join(probe.codexHome, "skills"))).toBe(false)
  expect(readFileSync(path.join(probe.codexHome, "config.toml"), "utf8")).toContain(JSON.stringify(PROBE_INSTRUCTIONS))
})


test("真实app-server stop/ensure重启仍加载原产品A，初始化和thread/start不请求模型", async () => {
  const id = createWorkspace("real boot snapshot").id, w = workspacePaths(id), calls: any[] = []
  let requests = 0
  const canary = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { requests++; return new Response("unexpected model request", { status: 500 }) } })
  const worker = new WorkspaceWorker(id, { ...adapter, url: `http://127.0.0.1:${canary.port}/v1` })
  const request = CodexRpc.prototype.request
  spyOn(CodexRpc.prototype, "request").mockImplementation(function(this: CodexRpc, method, params, timeout) { if (method === "thread/start") calls.push(params); return request.call(this, method, params, timeout) })
  try {
    await worker.ensure(); const first = (worker as any).rpc.child
    await worker.createThread(); await worker.stopAndWait()
    expect(first.exitCode !== null || first.signalCode !== null).toBe(true)
    source("B"); await worker.ensure(); const second = (worker as any).rpc.child
    await worker.createThread()
    expect(second.pid).not.toBe(first.pid); expect(calls).toHaveLength(2)
    expect(calls.map(p => p.baseInstructions)).toEqual(["base-A", "base-A"])
    expect(readFileSync(path.join(w.codexHome, "config.toml"), "utf8")).toContain('compact_prompt = "compact-A"')
    expect(readFileSync(path.join(w.codexHome, "skills/synthetic/helper.py"), "utf8")).toBe("print('A')\n")
    expect(requests).toBe(0)
  } finally { await worker.stopAndWait(); canary.stop(true) }
}, 20000)
