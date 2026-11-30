import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { paths } from "../src/config"
import { DataProfileManager } from "../src/data-profile"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { WorkspaceWorker } from "../src/worker"
import { inspectToolSpec, parseInspectRequest, ResearchInspectError, ResearchInspectService } from "../src/research-inspect"

const own = path.resolve(import.meta.dir, "../../../.cache/research-inspect-tests")
mkdirSync(own, { recursive: true })
const prevData = process.env.KILLSTATA_DATA_DIR
const adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.166.0" }

afterEach(() => {
  if (prevData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = prevData
})

async function runInspectPythonLocal(args: string[]) {
  const proc = Bun.spawn([paths.python, "-P", "-m", "killstata_econometrics_engine.inspect_tool", ...args], {
    env: { PATH: `${path.dirname(paths.python)}:/usr/bin:/bin`, PYTHONPATH: path.join(paths.engine, "src"), PYTHONDONTWRITEBYTECODE: "1" },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { exitCode, stdout, stderr, timedOut: false }
}

function setupFixture() {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(own, "data-"))
  const w = workspacePaths(createWorkspace("探查测试").id)
  mkdirSync(path.join(w.inputs, ".ks-meta"), { recursive: true })
  mkdirSync(path.join(w.codexHome, "skills/panel-fe"), { recursive: true })
  writeFileSync(path.join(w.codexHome, "skills/panel-fe/SKILL.md"), "# Panel FE\n使用 pyfixest.feols 估计。\n")
  writeFileSync(path.join(w.inputs, "panel.csv"), "id,year,y,x\n1,2020,1.2,0.4\n1,2021,1.8,0.6\n")
  writeFileSync(path.join(w.inputs, "controls.csv"), "id,year,z\n1,2020,10\n1,2021,20\n")
  writeFileSync(path.join(w.inputs, "raw.xlsx"), "not a real workbook bytes")
  const profiles = new DataProfileManager()
  const realProfileExec = async (inputFile: string, outputFile: string) => {
    const code = `import hashlib,json,sys
from killstata_econometrics_engine.data_profile import profile_table
from killstata_econometrics_engine.errors import EngineError
try:
    profile=profile_table(sys.argv[1])
    raw=(json.dumps(profile,ensure_ascii=False,sort_keys=True,allow_nan=False)+"\\n").encode("utf-8")
    with open(sys.argv[2],"xb") as stream: stream.write(raw)
    print(json.dumps({"schema":"killstata_data_profile_file","version":1,"path":"profile.json","sha256":hashlib.sha256(raw).hexdigest(),"bytes":len(raw)}))
except EngineError as error:
    print(json.dumps({"error":error.code}));sys.exit(1)
`
    const proc = Bun.spawn([paths.python, "-c", code, inputFile, outputFile], {
      cwd: w.repro,
      env: { PATH: `${path.dirname(paths.python)}:/usr/bin:/bin`, PYTHONPATH: path.join(paths.engine, "src"), PYTHONDONTWRITEBYTECODE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    return { exitCode, stdout, stderr, timedOut: false }
  }
  const service = new ResearchInspectService(path.basename(w.root), w, profiles, realProfileExec)
  return { w, service }
}

test("parseInspectRequest 与服务严格拒绝非法参数、越界、符号链接和未确认 Excel", () => {
  for (const bad of [
    null,
    { action: "exec" },
    { action: "files", extra: 1 },
    { action: "sample", inputName: "../secret.csv" },
    { action: "sample", inputName: ".ks-meta/a.read.json" },
    { action: "sample", inputName: "a.csv", rows: 0 },
    { action: "sample", inputName: "a.csv", rows: 21 },
    { action: "sample", inputName: "a.csv", rows: 1.5 },
    { action: "merge_check", leftInput: "a.csv", rightInput: "b.csv", leftOn: ["id", "year"], rightOn: ["id"] },
    { action: "merge_check", leftInput: "a.csv", rightInput: "b.csv", leftOn: ["id", "id"], rightOn: ["id", "x"] },
    { action: "collinearity", inputName: "a.csv", columns: ["only_one"] },
    { action: "collinearity", inputName: "a.csv", columns: ["x", "x"] },
    { action: "collinearity", inputName: "../evil.csv", columns: ["x", "y"] },
    { action: "missing_audit", inputName: "a.csv", idColumns: ["a", "b", "c", "d", "e", "f", "g"] },
    { action: "missing_audit", inputName: "a.csv", extra: 1 },
    { action: "panel_coverage", inputName: "a.csv", entityColumn: "id", timeColumn: "id" },
    { action: "panel_coverage", inputName: "a.csv", entityColumn: "id" },
    { action: "skill", skillName: "../etc/passwd" },
  ]) {
    expect(() => parseInspectRequest(bad)).toThrow(ResearchInspectError)
  }
}, 30_000)

test("research_inspect 新增三算子（collinearity / missing_audit / panel_coverage）正常返回与拒绝未确认/链接", async () => {
  const { w, service } = setupFixture()
  const ctx = { threadId: randomUUID(), turnId: randomUUID(), isCurrent: () => true }
  writeFileSync(
    path.join(w.inputs, "diag.csv"),
    [
      "city,year,prov,did,c_sum,c1,c2,z",
      "A,2020,P1,0,3,1,2,10",
      "A,2021,P1,1,8,3,5,15",
      "A,2022,P1,1,9,5,4,21",
      "B,2020,P2,0,9,2,7,8",
      "B,2021,P2,1,9,4,5,",
      "B,2022,P2,0,9,6,3,30",
    ].join("\n") + "\n",
  )

  const coll = (await service.forModel(
    { action: "collinearity", inputName: "diag.csv", columns: ["c_sum", "c1", "c2", "z"] },
    ctx,
    runInspectPythonLocal,
  )) as any
  expect(coll.schema).toBe("killstata_inspect_collinearity")
  expect(coll.completeRows).toBe(5)
  expect(coll.vif.c_sum).toBe("inf")
  expect(coll.linearIdentities).toHaveLength(1)
  expect(coll.linearIdentities[0].equation).toBe("c_sum = 1 * c1 + 1 * c2")

  const miss = (await service.forModel(
    { action: "missing_audit", inputName: "diag.csv", columns: ["c_sum", "z"], idColumns: ["city", "year"] },
    ctx,
    runInspectPythonLocal,
  )) as any
  expect(miss.schema).toBe("killstata_inspect_missing_audit")
  expect(miss.missingByColumn.z).toBe(1)
  expect(miss.completeRows).toBe(5)
  expect(miss.missingRowSamples).toHaveLength(1)
  expect(miss.missingRowSamples[0]).toEqual({ rowNumber: 5, missingColumns: ["z"], ids: { city: "B", year: 2021 } })

  const cov = (await service.forModel(
    {
      action: "panel_coverage",
      inputName: "diag.csv",
      entityColumn: "city",
      timeColumn: "year",
      groupColumn: "prov",
      treatmentColumn: "did",
    },
    ctx,
    runInspectPythonLocal,
  )) as any
  expect(cov.schema).toBe("killstata_inspect_panel_coverage")
  expect(cov.entityCount).toBe(2)
  expect(cov.isBalanced).toBe(true)
  expect(cov.groupSummary.uniqueCount).toBe(2)
  expect(cov.treatmentSummary.cohortCounts).toEqual({ "2021": 2 })
  expect(cov.treatmentSummary.hasReversal).toBe(true)
  expect(cov.treatmentSummary.reversalCount).toBe(1)

  // 未确认 Excel 与符号链接同样被拒绝
  await expect(
    service.forModel({ action: "collinearity", inputName: "raw.xlsx", columns: ["a", "b"] }, ctx, runInspectPythonLocal),
  ).rejects.toMatchObject({ code: "inspect_unconfirmed" })
  symlinkSync(path.join(w.inputs, "diag.csv"), path.join(w.inputs, "diag-link.csv"))
  await expect(
    service.forModel({ action: "missing_audit", inputName: "diag-link.csv" }, ctx, runInspectPythonLocal),
  ).rejects.toMatchObject({ code: "inspect_invalid" })
}, 30_000)

test("research_inspect 五项只读动作（files/profile/sample/merge_check/skill）及未确认与链接拒绝", async () => {
  const { w, service } = setupFixture()
  const ctx = { threadId: randomUUID(), turnId: randomUUID(), isCurrent: () => true }

  const files = await service.forModel({ action: "files" }, ctx, runInspectPythonLocal) as any
  expect(files.schema).toBe("killstata_inspect_files")
  expect(files.inputs.map((x: any) => x.name)).toEqual(["controls.csv", "panel.csv", "raw.xlsx"])
  expect(files.inputs.find((x: any) => x.name === "raw.xlsx")?.read?.status).toBe("profiling")
  expect(files.skills).toEqual(["panel-fe"])

  const prof = await service.forModel({ action: "profile", inputName: "panel.csv" }, ctx, runInspectPythonLocal) as any
  expect(prof.schema).toBe("killstata_inspect_profile")
  expect(prof.profile.columns).toHaveLength(4)

  const sample = await service.forModel({ action: "sample", inputName: "panel.csv", rows: 2 }, ctx, runInspectPythonLocal) as any
  expect(sample.schema).toBe("killstata_inspect_sample")
  expect(sample.rows).toHaveLength(2)
  expect(sample.rows[0].y).toBe(1.2)

  const merge = await service.forModel({ action: "merge_check", leftInput: "panel.csv", rightInput: "controls.csv", leftOn: ["id", "year"], rightOn: ["id", "year"] }, ctx, runInspectPythonLocal) as any
  expect(merge.schema).toBe("killstata_inspect_merge_check")
  expect(merge.matchedKeys).toBe(2)
  expect(merge.inferredRelationship).toBe("1:1")

  const skill = await service.forModel({ action: "skill", skillName: "panel-fe" }, ctx, runInspectPythonLocal) as any
  expect(skill.schema).toBe("killstata_inspect_skill")
  expect(skill.content).toContain("pyfixest.feols")

  // 未确认 Excel 必须拒绝
  await expect(service.forModel({ action: "sample", inputName: "raw.xlsx" }, ctx, runInspectPythonLocal)).rejects.toMatchObject({ code: "inspect_unconfirmed" })

  // 符号链接与不可读 skill 必须拒绝
  symlinkSync(path.join(w.inputs, "panel.csv"), path.join(w.inputs, "link.csv"))
  await expect(service.forModel({ action: "sample", inputName: "link.csv" }, ctx, runInspectPythonLocal)).rejects.toMatchObject({ code: "inspect_invalid" })
  await expect(service.forModel({ action: "skill", skillName: "nonexistent" }, ctx, runInspectPythonLocal)).rejects.toMatchObject({ code: "inspect_missing" })
}, 30_000)

test("Worker 在 Plan 与 Default 模式均可调用 research_inspect，probe 不注入，取消后不写新 RPC", async () => {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(own, "worker-"))
  const w = workspacePaths(createWorkspace("Worker探查").id)
  let handled = 0
  const worker = new WorkspaceWorker(path.basename(w.root), adapter, {
    inspect: async (raw, context) => {
      handled++
      expect(context.isCurrent()).toBe(true)
      return { ok: true, action: (raw as any).action }
    },
  })
  const calls: { method: string; params: any }[] = [], replies: any[] = []
  const rpc = {
    async request(method: string, params: any) {
      calls.push({ method, params })
      if (method === "thread/start") return { thread: { id: randomUUID() } }
      if (method === "turn/start") return { turn: { id: randomUUID() } }
      return {}
    },
    respond(id: unknown, body: unknown) { replies.push({ id, body }) },
  }
  ;(worker as any).rpc = rpc

  const thread = await worker.createThread({ profile: "managed" })
  const toolNames = calls[0]!.params.dynamicTools.map((t: any) => t.name)
  expect(toolNames).toContain("research_inspect")
  expect(inspectToolSpec.inputSchema.additionalProperties).toBe(false)

  for (const mode of ["plan", "default"] as const) {
    const turn = await worker.startTurn(thread, "inspect", mode)
    await (worker as any).onDynamicTool({ id: `req-${mode}`, params: { threadId: thread, turnId: turn, tool: "research_inspect", arguments: { action: "files" } } })
    expect(replies.at(-1).body.success).toBe(true)
    ;(worker as any).onNotification({ method: "turn/completed", params: { threadId: thread, turn: { id: turn, status: "completed" } } })
  }
  expect(handled).toBe(2)

  // 取消后不进入 handler 或回复新 RPC
  const turn3 = await worker.startTurn(thread, "cancelled")
  await worker.interrupt(thread, turn3)
  await (worker as any).onDynamicTool({ id: "req-cancelled", params: { threadId: thread, turnId: turn3, tool: "research_inspect", arguments: { action: "files" } } })
  expect(handled).toBe(2)
  expect(replies.at(-1).body.success).toBe(false)

  const probe = new WorkspaceWorker(randomUUID(), adapter, { purpose: "probe", inspect: async () => ({}) } as any)
  ;(probe as any).rpc = rpc
  await probe.createThread()
  expect(calls.at(-1)!.params.dynamicTools).toEqual([])
}, 30_000)
