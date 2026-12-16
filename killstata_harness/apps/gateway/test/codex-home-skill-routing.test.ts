import { afterEach, expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { boundRetrievalQuery, captureThreadInstructions, MANAGED_THREAD_INSTRUCTIONS, prepareCodexHome, readMaterializedSkills, selectProductSkills } from "../src/codex-home"
import { captureProductSnapshot, readProductSnapshot, retrieveProductSkills } from "../src/execution-snapshot"
import { startGateway } from "../src/http"
import * as instructionSnapshots from "../src/instruction-snapshots"
import { bindThreadInstructions, MAX_INSTRUCTION_TEXT_BYTES } from "../src/instruction-snapshots"
import { DataProfileManager } from "../src/data-profile"
import { ResearchInspectService } from "../src/research-inspect"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace, workspacePaths } from "../src/workspaces"

const CACHE_BASE = path.resolve(import.meta.dir, "../../../.cache")
const tempDirs: string[] = []
const prevData = process.env.KILLSTATA_DATA_DIR
const prevRouting = process.env.KILLSTATA_SKILL_ROUTING
const prevSelection = process.env.KILLSTATA_SKILL_SELECTION

function makeTempDir(prefix: string) {
  mkdirSync(CACHE_BASE, { recursive: true })
  const dir = mkdtempSync(path.join(CACHE_BASE, prefix))
  tempDirs.push(dir)
  return dir
}

function makeProductRef() {
  const dir = makeTempDir("skill-routing-prod-")
  const base = path.join(dir, "base.md")
  const compact = path.join(dir, "compact.md")
  const skills = path.join(dir, "skills")
  writeFileSync(base, "BASE INSTRUCTIONS\n")
  writeFileSync(compact, "COMPACT PROMPT\n")
  const defs: Record<string, string> = {
    "research-workflow": "---\nname: research-workflow\ndescription: 通用研究流程\n---\n# rw\n",
    "data-check": "---\nname: data-check\ndescription: 数据体检检查\n---\n# dc\n",
    did: "---\nname: did\ndescription: 双重差分 staggered event_study 平行趋势\n---\n# did\n",
    iv: "---\nname: iv\ndescription: 工具变量 2sls first_stage_f 弱工具\n---\n# iv\n",
    rdd: "---\nname: rdd\ndescription: 断点回归 rdrobust mccrary 带宽\n---\n# rdd\n",
    psm: "---\nname: psm\ndescription: 倾向得分匹配 common_support smd\n---\n# psm\n",
  }
  for (const [name, content] of Object.entries(defs)) {
    mkdirSync(path.join(skills, name), { recursive: true })
    writeFileSync(path.join(skills, name, "SKILL.md"), content)
  }
  const prod = captureProductSnapshot(path.join(dir, "product"), { baseInstructions: base, compactPrompt: compact, skills })
  return { directory: prod.directory, expectedDigest: prod.digest }
}

afterEach(() => {
  if (prevData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = prevData
  if (prevRouting === undefined) delete process.env.KILLSTATA_SKILL_ROUTING
  else process.env.KILLSTATA_SKILL_ROUTING = prevRouting
  if (prevSelection === undefined) delete process.env.KILLSTATA_SKILL_SELECTION
  else process.env.KILLSTATA_SKILL_SELECTION = prevSelection
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

test("prepareCodexHome 与 captureThreadInstructions 动态路由只物化匹配技能且保持 harness-product 不变", () => {
  process.env.KILLSTATA_DATA_DIR = makeTempDir("skill-routing-data-")
  delete process.env.KILLSTATA_SKILL_ROUTING
  delete process.env.KILLSTATA_SKILL_SELECTION
  const ref = makeProductRef()
  const ws = createWorkspace("dynamic routing", ref)
  const w = workspacePaths(ws.id)
  const beforeProd = readProductSnapshot(path.join(w.codexHome, "harness-product"))!
  expect(beforeProd.digest).toBe(ref.expectedDigest)

  const instr = captureThreadInstructions(w, { query: "工具变量 2sls" })
  expect(instr.selectedSkills).toEqual(["data-check", "iv", "research-workflow"])
  expect(Object.keys(instr)).toEqual(["productDigest", "contextDigest", "conventionsText", "baseInstructions", "developerInstructions"])
  expect(Object.entries(instr).map(([k]) => k)).toEqual(["productDigest", "contextDigest", "conventionsText", "baseInstructions", "developerInstructions"])

  const prepared = prepareCodexHome(w, "http://127.0.0.1:1/v1", { query: "工具变量 2sls" })
  expect(prepared.selectedSkills).toEqual(["data-check", "iv", "research-workflow"])
  expect(prepared.materializedSkills).toEqual(["data-check", "iv", "research-workflow"])
  expect(readdirSync(path.join(w.codexHome, "skills")).sort()).toEqual(["data-check", "iv", "research-workflow"])
  expect(readMaterializedSkills(w)).toEqual(["data-check", "iv", "research-workflow"])

  const afterBind = captureThreadInstructions(w, { query: "工具变量 2sls" })
  expect(afterBind.materializedSkills).toEqual(["data-check", "iv", "research-workflow"])
  const tid = randomUUID()
  const bound = bindThreadInstructions(w, tid, afterBind)
  expect(bound.productDigest).toBe(ref.expectedDigest)
  expect(readFileSync(path.join(w.codexHome, "harness-product", "manifest.json"), "utf8")).toContain(ref.expectedDigest)
})

test("KILLSTATA_SKILL_ROUTING=static、KILLSTATA_SKILL_SELECTION=static 与 skillSelection=static 强制全量物化", () => {
  process.env.KILLSTATA_DATA_DIR = makeTempDir("skill-routing-static-")
  const ref = makeProductRef()

  const wsOpt = createWorkspace("static opt", ref)
  const wOpt = workspacePaths(wsOpt.id)
  const prepOpt = prepareCodexHome(wOpt, "http://127.0.0.1:1/v1", { query: "断点回归", skillSelection: "static" })
  expect(prepOpt.materializedSkills).toEqual(["data-check", "did", "iv", "psm", "rdd", "research-workflow"])

  process.env.KILLSTATA_SKILL_ROUTING = "static"
  const wsEnv1 = createWorkspace("static env1", ref)
  const wEnv1 = workspacePaths(wsEnv1.id)
  expect(prepareCodexHome(wEnv1, "http://127.0.0.1:1/v1", { query: "断点回归" }).materializedSkills).toEqual(["data-check", "did", "iv", "psm", "rdd", "research-workflow"])
  delete process.env.KILLSTATA_SKILL_ROUTING

  process.env.KILLSTATA_SKILL_SELECTION = "static"
  const wsEnv2 = createWorkspace("static env2", ref)
  const wEnv2 = workspacePaths(wsEnv2.id)
  expect(prepareCodexHome(wEnv2, "http://127.0.0.1:1/v1", { query: "断点回归" }).materializedSkills).toEqual(["data-check", "did", "iv", "psm", "rdd", "research-workflow"])
})

test("过长、含 NUL、空串与泛匹配查询安全回退到 static 而不抛错（同时保持 retrieveProductSkills 严格拒绝）", () => {
  process.env.KILLSTATA_DATA_DIR = makeTempDir("skill-routing-fallback-")
  delete process.env.KILLSTATA_SKILL_ROUTING
  delete process.env.KILLSTATA_SKILL_SELECTION
  const ref = makeProductRef()
  const ws = createWorkspace("fallback", ref)
  const w = workspacePaths(ws.id)

  expect(() => retrieveProductSkills(ref, "bad\0query")).toThrow()
  expect(() => retrieveProductSkills(ref, "x".repeat(16 * 1024 + 1))).toThrow()
  expect(boundRetrievalQuery("")).toBeNull()
  expect(boundRetrievalQuery("bad\0query")).toBeNull()
  const truncated = boundRetrievalQuery("双重差分 " + "a".repeat(20_000))
  expect(truncated).not.toBeNull()
  expect(Buffer.byteLength(truncated!)).toBeLessThanOrEqual(16 * 1024)

  const all = ["data-check", "did", "iv", "psm", "rdd", "research-workflow"]
  for (const query of ["", "   ", "bad\0query", "unrelated topic", "did iv rdd psm", "x".repeat(20_000)]) {
    const sel = selectProductSkills(w, { query })
    expect(sel.selectedSkills).toEqual(all)
    expect(sel.mode).toBe("static_fallback")
  }
})

test("WorkspaceWorker.startTurn 动态按回合路由技能、同步 research_inspect，并发多回合取并集且 static 模式保持全量", async () => {
  process.env.KILLSTATA_DATA_DIR = makeTempDir("skill-routing-worker-")
  delete process.env.KILLSTATA_SKILL_ROUTING
  delete process.env.KILLSTATA_SKILL_SELECTION
  const ref = makeProductRef()
  const adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic" }

  const wsDyn = createWorkspace("worker dyn", ref)
  const wDyn = workspacePaths(wsDyn.id)
  const workerDyn = new WorkspaceWorker(wsDyn.id, adapter)
  ;(workerDyn as any).rpc = {
    async request(method: string) {
      if (method === "thread/start") return { thread: { id: randomUUID() } }
      if (method === "turn/start") return { turn: { id: randomUUID() } }
      return {}
    },
  }
  const t1 = await workerDyn.createThread()
  const t2 = await workerDyn.createThread()
  // 无数据文件的空工作区短文本走轻对话模式（不物化技能，避免模型空目录盘点）
  const lightTurn = await workerDyn.startTurn(t1, "双重差分 staggered")
  expect(readMaterializedSkills(wDyn)).toEqual([])
  ;(workerDyn as any).onNotification({ method: "turn/completed", params: { threadId: t1, turn: { id: lightTurn, status: "completed" } } })

  // 存在待分析数据文件后进入研究回合，动态按回合路由技能
  writeFileSync(path.join(wDyn.inputs, "panel.csv"), "id,year,y,treat\n1,2020,1,0\n1,2021,2,1\n")
  const turn1 = await workerDyn.startTurn(t1, "双重差分 staggered")
  expect(readMaterializedSkills(wDyn)).toEqual(["data-check", "did", "research-workflow"])

  const inspectSvc = new ResearchInspectService(wsDyn.id, wDyn, new DataProfileManager(), async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }))
  const ctx = { threadId: t1, turnId: turn1, isCurrent: () => true }
  const runPy = async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false })
  const listed = (await inspectSvc.forModel({ action: "files" }, ctx, runPy)) as any
  expect(listed.skills).toEqual(["data-check", "did", "research-workflow"])
  await expect(inspectSvc.forModel({ action: "skill", skillName: "iv" }, ctx, runPy)).rejects.toMatchObject({ code: "inspect_missing" })

  // 并发第二回合 t2 需要 iv：保持活跃并集，不剥夺 t1 正在使用的 did
  const turn2 = await workerDyn.startTurn(t2, "工具变量 2sls")
  expect(readMaterializedSkills(wDyn)).toEqual(["data-check", "did", "iv", "research-workflow"])
  ;(workerDyn as any).onNotification({ method: "turn/completed", params: { threadId: t1, turn: { id: turn1, status: "completed" } } })
  ;(workerDyn as any).onNotification({ method: "turn/completed", params: { threadId: t2, turn: { id: turn2, status: "completed" } } })

  // 下一回合单独转向 rdd
  await workerDyn.startTurn(t1, "断点回归 rdrobust")
  expect(readMaterializedSkills(wDyn)).toEqual(["data-check", "rdd", "research-workflow"])

  // experiment / static 模式不裁剪技能
  const wsStatic = createWorkspace("worker static", ref)
  const wStatic = workspacePaths(wsStatic.id)
  prepareCodexHome(wStatic, adapter.url, { skillSelection: "static" })
  const workerStatic = new WorkspaceWorker(wsStatic.id, adapter, { skillSelection: "static" })
  ;(workerStatic as any).rpc = {
    async request(method: string) {
      if (method === "thread/start") return { thread: { id: randomUUID() } }
      if (method === "turn/start") return { turn: { id: randomUUID() } }
      return {}
    },
  }
  const ts = await workerStatic.createThread()
  await workerStatic.startTurn(ts, "双重差分 staggered")
  expect(readMaterializedSkills(wStatic)).toEqual(["data-check", "did", "iv", "psm", "rdd", "research-workflow"])
})

test("Tier 5 硬化：createThread 对齐 prepareCodexHome 与 captureThreadInstructions 的 materializedSkills", async () => {
  process.env.KILLSTATA_DATA_DIR = makeTempDir("skill-routing-tier5-")
  delete process.env.KILLSTATA_SKILL_ROUTING
  delete process.env.KILLSTATA_SKILL_SELECTION
  const ref = makeProductRef()
  const adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic" }
  const ws = createWorkspace("worker createThread reconcile", ref)
  const w = workspacePaths(ws.id)
  const worker = new WorkspaceWorker(ws.id, adapter)

  const boundInputs: any[] = []
  const bindSpy = spyOn(instructionSnapshots, "bindThreadInstructions").mockImplementation((wsPaths, threadId, input) => {
    boundInputs.push({
      threadId,
      selectedSkills: (input as any).selectedSkills,
      materializedSkills: (input as any).materializedSkills,
    })
    return {
      schema: "killstata_thread_instructions",
      version: 1,
      workspaceId: path.basename(wsPaths.root),
      threadId,
      productDigest: input.productDigest,
      contextDigest: input.contextDigest,
      conventionsText: input.conventionsText,
      conventionsSHA256: "0".repeat(64),
      baseInstructions: input.baseInstructions,
      baseInstructionsSHA256: "0".repeat(64),
      developerInstructions: input.developerInstructions,
      developerInstructionsSHA256: "0".repeat(64),
      parentThreadId: null,
      source: "new_thread",
    }
  })
  try {
    // Simulate real ensure() calling prepareCodexHome before rpc starts
    worker.ensure = async () => {
      prepareCodexHome(w, adapter.url, {
        query: (worker as any).pendingSkillQuery,
        skillSelection: (worker as any).skillSelection,
      })
      ;(worker as any).rpc = {
        async request(method: string) {
          if (method === "thread/start") return { thread: { id: randomUUID() } }
          return {}
        },
      }
    }
    const tid1 = await worker.createThread({ query: "工具变量 2sls" })
    expect(boundInputs[0]).toEqual({
      threadId: tid1,
      selectedSkills: ["data-check", "iv", "research-workflow"],
      materializedSkills: ["data-check", "iv", "research-workflow"],
    })
    expect(readMaterializedSkills(w)).toEqual(["data-check", "iv", "research-workflow"])

    // Subsequent createThread with a different query when rpc is already running and no turns are active
    const tid2 = await worker.createThread({ query: "双重差分 staggered" })
    expect(boundInputs[1]).toEqual({
      threadId: tid2,
      selectedSkills: ["data-check", "did", "research-workflow"],
      materializedSkills: ["data-check", "did", "research-workflow"],
    })
    expect(readMaterializedSkills(w)).toEqual(["data-check", "did", "research-workflow"])
  } finally {
    bindSpy.mockRestore()
  }
})

test("startGateway experiment.skillSelection 默认 static 且显式传 dynamic 时透传", async () => {
  process.env.KILLSTATA_DATA_DIR = makeTempDir("skill-routing-exp-")
  const controlDir = makeTempDir("skill-routing-ctrl-")
  const accounting = { maxOutputTokens: 1024, reserve() {}, settle() {} }
  const upstream = { model: "synthetic", baseURL: "http://127.0.0.1:1/v1", apiKey: "k" }

  const gDefault = startGateway({ port: 0, experiment: { accounting, upstream, controlDir } })
  const gDynamic = startGateway({ port: 0, experiment: { accounting, upstream, controlDir, skillSelection: "dynamic" } })
  try {
    const connect = async (g: ReturnType<typeof startGateway>) => {
      const origin = `http://127.0.0.1:${g.server.port}`
      const loc = await fetch(g.launchUrl, { redirect: "manual" })
      const cookie = (loc.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
      return (route: string, init?: RequestInit) => fetch(origin + route, { ...init, headers: { cookie, origin, ...(init?.headers ?? {}) } })
    }
    const callDefault = await connect(gDefault)
    const callDynamic = await connect(gDynamic)
    const ws1 = await (await callDefault("/api/workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "exp-default" }) })).json() as { id: string }
    const ws2 = await (await callDynamic("/api/workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "exp-dynamic" }) })).json() as { id: string }
    expect((await callDefault(`/api/workspaces/${ws1.id}/state`)).status).toBe(200)
    expect((await callDynamic(`/api/workspaces/${ws2.id}/state`)).status).toBe(200)
    expect((gDefault.workers.get(ws1.id) as any)?.skillSelection).toBe("static")
    expect((gDynamic.workers.get(ws2.id) as any)?.skillSelection).toBe("dynamic")
  } finally {
    gDefault.stop()
    gDynamic.stop()
  }
})

test("MANAGED_THREAD_INSTRUCTIONS 含 8 算子参数速查且远低于 MAX_INSTRUCTION_TEXT_BYTES", () => {
  process.env.KILLSTATA_DATA_DIR = makeTempDir("skill-routing-managed-")
  const ref = makeProductRef()
  const ws = createWorkspace("managed instructions check", ref)
  const w = workspacePaths(ws.id)
  const captured = captureThreadInstructions(w, { profile: "managed" })
  expect(Buffer.byteLength(captured.developerInstructions)).toBeLessThan(MAX_INSTRUCTION_TEXT_BYTES)
  for (const token of ["predicates", "relationship", "原地覆写", "coerce_numeric", "pad_code", "deduplicate", "dropna", "killstata.ar_f@1"]) {
    expect(MANAGED_THREAD_INSTRUCTIONS).toContain(token)
  }
})
