import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { captureThreadInstructions, reproEnv } from "../src/codex-home"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { confirmMainSpec, parseMainSpec, assessDelivery } from "../src/ledger"
import { readCompletedManagedRun, runManagedExecution } from "../src/managed-run"
import { prepareDataChangePreview } from "../src/data-changes"
import { cloneManagedFixture, managedFixtureIndex } from "./fixtures/managed-v2"
import { createDelivery, deliveryById, listDeliveries, snapshotFile, deliverToolSpec } from "../src/delivery"
import * as repro from "../src/repro"

const ROOT = path.resolve(import.meta.dir, "../../.."), previousData = process.env.KILLSTATA_DATA_DIR
const hash = (b: Buffer | string) => createHash("sha256").update(b).digest("hex")
let f: Awaited<ReturnType<typeof fixture>>, completed: Awaited<ReturnType<typeof runManagedExecution>>, main: string, original: Buffer, pythonCalls = 0, fitCalls = 0
const environment = spyOn(repro, "environmentInfo").mockReturnValue({ fixture: "metadata-only-stub" })
async function fixture() {
  fs.mkdirSync(path.join(ROOT, ".cache"), { recursive: true }); process.env.KILLSTATA_DATA_DIR = fs.mkdtempSync(path.join(ROOT, ".cache/managed-delivery-"))
  const w = workspacePaths(createWorkspace("严格交付合成").id), threadId = randomUUID(); bindThreadInstructions(w, threadId, captureThreadInstructions(w))
  let seed = 7; const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2**32 }
  const controls = Array.from({ length: 3 }, (_, i) => `z${i}`), left = ["id,firm,time,x,y,freq"], right = ["id," + controls.join(",")]
  for (let i = 0; i < 64; i++) {
    const x = random() * 10, zs = controls.map(() => random() * 5), firm = Math.floor(i / 8), y = 2.5 * x + firm + zs.reduce((a, z, j) => a + z * (j + 1) / 100, 0) + random() / 10
    left.push([i, firm, i % 8, x, y, 2].join(",")); if (i < 63) right.push([i, ...zs].join(","))
  }
  fs.writeFileSync(path.join(w.inputs, "panel.csv"), left.join("\n") + "\n"); fs.writeFileSync(path.join(w.inputs, "controls.csv"), right.join("\n") + "\n")
  const spec = parseMainSpec({ dependent: "y", explanatory: ["x"], controls, sample: "公开合成64行", fixedEffects: ["firm", "time"], clusterBy: ["firm"], inference: "显式CRV1", identification: "机械核对", execution: {
    reads: [{ name: "a", inputName: "panel.csv" }, { name: "b", inputName: "controls.csv" }], steps: [{ kind: "merge", left: "a", right: "b", output: "m", leftOn: ["id"], rightOn: ["id"], relationship: "one_to_one", how: "left", suffixes: ["", "_right"] }], data: "m", model: { vcov: "CRV1", weights: { column: "freq", type: "fweights" } } } })
  const scope = { threadId, turnId: randomUUID(), mode: "default" as const, modeDeveloperInstructionsSHA256: hash("actual default turn"), isCurrent: () => true }
  const preview = await prepareDataChangePreview(w, spec, scope, actualExec), decision = confirmMainSpec(w, threadId, "approved", spec, preview.binding)
  return { w, spec, decision, threadId, scope }
}
const actualExec = async (command: string[], cwd: string, env: Record<string, string>, timeout: number) => {
  pythonCalls++; if (command[3] === "killstata_econometrics_engine.managed_execution") fitCalls++
  expect(env.PATH).toBe(path.dirname(command[0]!) + ":/usr/bin:/bin")
  const runtime = path.join(cwd, "fixture-runtime")
  for (const dir of ["home", "tmp", "mpl", "jit"]) fs.mkdirSync(path.join(runtime, dir), { recursive: true })
  return new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { cwd, env: { ...env, HOME: path.join(runtime, "home"), TMPDIR: path.join(runtime, "tmp"), MPLCONFIGDIR: path.join(runtime, "mpl"), NUMBA_CACHE_DIR: path.join(runtime, "jit") }, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = "", stderr = "", timedOut = false
    child.stdout.on("data", b => { stdout += b }); child.stderr.on("data", b => { stderr += b })
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, timeout)
    child.on("error", error => { clearTimeout(timer); reject(error) }); child.on("close", exitCode => { clearTimeout(timer); const outcome = { exitCode, stdout, stderr, timedOut }; fs.writeFileSync(path.join(runtime, `actual-${pythonCalls}.json`), JSON.stringify({ command, cwd, env: { ...env, HOME: path.join(runtime, "home"), TMPDIR: path.join(runtime, "tmp"), MPLCONFIGDIR: path.join(runtime, "mpl"), NUMBA_CACHE_DIR: path.join(runtime, "jit") }, outcome }) + "\n"); resolve(outcome) })
  })
}
beforeAll(async () => {
  const reuse = process.env.KILLSTATA_DELIVERY_GATE_TEST_FIXTURE
  if (reuse) { const saved = JSON.parse(fs.readFileSync(reuse, "utf8")); f = cloneManagedFixture(saved.fixture); completed = saved.completed }
  else { f = await fixture(); completed = await runManagedExecution(f.w, f.scope, f.decision.id, actualExec) }
  const receipt = readCompletedManagedRun(f.w, completed.runId)!
  expect(receipt.version).toBe(2); expect(receipt.observations.fit.physical_count).toBe(63); expect(receipt.observations.fit.statistical_nobs).toBe(126)
  expect(receipt.artifacts.map(a => path.basename(a.path))).toEqual(["model.result.json", "model.result.csv", "run.observed.json", "data.preview.observed.json"])
  main = completed.result.path; original = fs.readFileSync(path.join(f.w.outputs, main))
  if (!reuse) fs.writeFileSync(managedFixtureIndex("delivery-managed"), JSON.stringify({ fixture: cloneManagedFixture(f), completed }) + "\n")
  console.log(JSON.stringify({ actualPythonCalls: pythonCalls, actualFitCalls: fitCalls, reusedFixture: !!reuse }))
}, 60_000)
afterAll(() => { environment.mockRestore(); if (previousData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = previousData })
const args = (files: string[], patch: Record<string, any> = {}) => ({ title: "交付", summary: "研究文件", files, method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" }, ...patch })
const manifests = () => fs.readdirSync(f.w.deliveries).filter(n => n.endsWith(".json")).sort()
function write(rel: string, value: string | Buffer) { const file = path.join(f.w.outputs, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); return file }
const fake = () => {
  write("fake.result.json", JSON.stringify({ schema_version: 1, dependent: "y", nobs: 2, fixed_effects: ["firm", "time"], clusters: { variables: ["firm"], counts: { firm: 2 } }, coefficients: { names: ["x"], estimate: [2.5] }, evidence: { "/identity": { source: "managed_execution", reason: "self claim" } } }))
  write("sample_flow.json", JSON.stringify({ schema: "sample_flow", version: 1, startRows: 2, finalRows: 2, steps: [] }))
}

test("业务红：真实private managed无需手填flow即可正式发布，样本证据一致且不补方法", async () => {
  const d = await createDelivery(f.w, f.threadId, args([main]))
  expect(d.verification).toBe("unverified"); expect(d.ledger?.managed?.checks.every(c => c.status === "matched")).toBe(true)
  expect(d.ledger?.mainResult).toBe(main); expect(d.ledger?.checks.find(c => c.name === "flow_covers_result")?.ok).toBe(true)
  expect(d.ledger?.evidence?.find(c => c.name === "sample_flow")?.status).toBe("present")
  expect(fs.readFileSync(snapshotFile(f.w, d, main))).toEqual(original)
  await expect(createDelivery(f.w, f.threadId, args([main], { method: undefined }))).rejects.toThrow()
})

test("业务红：v1伪managed配合法flow不能获正式清单，过程文件保留", async () => {
  fake(); const before = manifests()
  await expect(createDelivery(f.w, f.threadId, args(["fake.result.json", "sample_flow.json"], { managed: { version: 1, checks: [{ status: "matched" }] } }))).rejects.toThrow()
  expect(manifests()).toEqual(before); expect(fs.existsSync(path.join(f.w.outputs, "fake.result.json"))).toBe(true)
})

test("txt改名、CSV-only改扩展名、错run/thread/current spec与坏JSON均不发布", async () => {
  fake(); write("renamed.txt", fs.readFileSync(path.join(f.w.outputs, "fake.result.json")))
  write("coefficients.bin", "term,estimate,std_error,t,p,ci_low,ci_high\nx,2.5,0.1,25,0.001,2.3,2.7\n"); write("broken.json", "{broken")
  for (const [files, patch, thread] of [[["renamed.txt"], { method: undefined }, f.threadId], [["coefficients.bin"], { method: undefined }, f.threadId], [[main], { runId: randomUUID() }, f.threadId], [[main], {}, randomUUID()], [["broken.json"], { method: undefined }, f.threadId]] as const) {
    const before = manifests(); await expect(createDelivery(f.w, thread, args([...files], patch))).rejects.toThrow(); expect(manifests()).toEqual(before)
  }
  const ledger = path.join(f.w.root, "ledger", f.threadId + ".json"), saved = fs.readFileSync(ledger), rows = JSON.parse(saved.toString()), later = structuredClone(rows[0]); later.id = "1".repeat(16); later.at += 1000; later.spec.controls.pop()
  try { fs.writeFileSync(ledger, JSON.stringify([...rows, later])); await expect(createDelivery(f.w, f.threadId, args([main]))).rejects.toThrow() } finally { fs.writeFileSync(ledger, saved) }
  for (const patch of [{ runId: "../bad" }, { mainResult: "../bad.json" }, { mainResult: "missing.json" }]) await expect(createDelivery(f.w, f.threadId, args([main], patch))).rejects.toThrow()
})

test("严格matched仍拒坏手填flow/data_checks与缺方法，locator仅查找", async () => {
  write("sample_flow.json", JSON.stringify({ schema: "sample_flow", version: 1, startRows: 2, finalRows: 1, steps: [] }))
  write("data_checks.json", JSON.stringify({ schema: "data_checks", version: 1, merges: "bad", variables: [], periods: [] }))
  write("bad-flow.bin", fs.readFileSync(path.join(f.w.outputs, "sample_flow.json"))); write("bad-checks.bin", fs.readFileSync(path.join(f.w.outputs, "data_checks.json")))
  for (const extra of ["sample_flow.json", "data_checks.json", "bad-flow.bin", "bad-checks.bin"]) await expect(createDelivery(f.w, f.threadId, args([main, extra]))).rejects.toThrow()
  const d = await createDelivery(f.w, f.threadId, args([main], { runId: completed.runId, mainResult: main })); expect(d.ledger?.managed?.runId).toBe(completed.runId)
  const properties = deliverToolSpec.inputSchema.properties as Record<string, unknown>; expect(properties.mainResult).toBeDefined(); expect(properties.runId).toBeDefined(); expect(properties.managed).toBeUndefined()
})

test("默认legacy assess兼容，非估计文档/json与旧manifest字节保留", async () => {
  fake(); const legacy = assessDelivery(f.w, f.threadId, args(["fake.result.json", "sample_flow.json"]), ["fake.result.json", "sample_flow.json"]); expect(legacy.problems).toEqual([])
  write("notes.md", "研究说明，没有估计表格。\n"); write("notes.json", JSON.stringify({ schema: "notes", text: "普通资料" }))
  let calls = 0; const pure = (assessDelivery as any)(f.w, f.threadId, { title: "资料", summary: "资料" }, ["notes.md"], { resolveManaged: () => { calls++; throw Error("must not call") } }); expect(pure.ledger.estimation).toBe(false); expect(calls).toBe(0)
  const old = new Map(manifests().map(name => [name, fs.readFileSync(path.join(f.w.deliveries, name))]))
  const d = await createDelivery(f.w, f.threadId, { title: "资料", summary: "资料", files: ["notes.md", "notes.json"] }); expect(d.ledger?.estimation).toBe(false); expect(d.ledger?.managed).toBeUndefined()
  for (const [name, bytes] of old) { expect(fs.readFileSync(path.join(f.w.deliveries, name))).toEqual(bytes); expect(deliveryById(f.w, name.slice(0, -5))).toBeDefined() }
  expect(listDeliveries(f.w).some(item => item.id === d.id)).toBe(true)
})

test("managed清单metadata必须来自旧固定run，不能写后来live输入/环境版本", async () => {
  const file = path.join(f.w.inputs, "controls.csv"), saved = fs.readFileSync(file), receipt = readCompletedManagedRun(f.w, completed.runId)!
  try {
    fs.chmodSync(file, 0o600); fs.writeFileSync(file, "later live controls")
    const d = await createDelivery(f.w, f.threadId, args([main]))
    expect(d.inputs).toEqual(receipt.prepared.inputs.map(input => ({ path: input.inputName, size: input.bytes, sha256: input.sha256 })).sort((a, b) => a.path.localeCompare(b.path)))
    expect(d.environment.pyfixest).toBe(receipt.observations.fit.library_version); expect(d.environment.python).toBe(receipt.resultRecord.environment.python); for (const name of ["numpy", "pandas", "scipy"]) expect(d.environment[name]).toBe(receipt.resultRecord.environment[name])
    expect(d.environment.codeSHA256).toBe(receipt.code.digest); expect(d.environment.modeDeveloperInstructionsSHA256).toBe(receipt.modeDeveloperInstructionsSHA256)
    expect(d.environment.platform).toBeUndefined(); expect(d.environment.fixture).toBeUndefined()
  } finally { fs.writeFileSync(file, saved) }
})

test("主JSON正确也不能正式交付已改写的同名受管CSV或observed", async () => {
  const receipt = readCompletedManagedRun(f.w, completed.runId)!
  for (const artifact of receipt.artifacts.filter(a => a.path !== main)) {
    const file = path.join(f.w.outputs, artifact.path), saved = fs.readFileSync(file), before = manifests()
    try {
      fs.chmodSync(file, 0o600)
      fs.writeFileSync(file, artifact.path.endsWith(".csv") ? "term,estimate,std_error,t,p,ci_low,ci_high\nx,999,1,999,0,998,1000\n" : JSON.stringify({ schema: "killstata_managed_execution_observations", version: 1, forged: true }))
      await expect(createDelivery(f.w, f.threadId, args([main, artifact.path]))).rejects.toThrow(); expect(manifests()).toEqual(before)
    } finally { fs.writeFileSync(file, saved) }
  }
  const d = await createDelivery(f.w, f.threadId, args(receipt.artifacts.map(a => a.path))); expect(d.ledger?.managed?.runId).toBe(completed.runId)
})

test("Exec await后当前user主规格改变即拒绝，scope仍true不能借历史决定发布", async () => {
  write("run.py", "# held exec fixture\n")
  const ledger = path.join(f.w.root, "ledger", f.threadId + ".json"), saved = fs.readFileSync(ledger)
  try {
    await expect(createDelivery(f.w, f.threadId, args([main], { entrypoint: "run.py" }), async () => {
      const rows = JSON.parse(saved.toString()), later = structuredClone(rows[0]); later.id = "2".repeat(16); later.at += 2000; later.spec.controls.pop(); fs.writeFileSync(ledger, JSON.stringify([...rows, later]))
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false }
    }, () => true)).rejects.toThrow()
  } finally { fs.writeFileSync(ledger, saved) }
})

test("回调核固定A而非live B，旧过程变化不改正式冻结字节", async () => {
  let changed = false; const open = fs.openSync
  const intercept = spyOn(fs, "openSync").mockImplementation(((file: any, ...rest: any[]) => { const fd = (open as any)(file, ...rest); if (!changed && (Number(rest[0]) & fs.constants.O_WRONLY) === 0 && typeof file === "string" && file.startsWith(f.w.deliveries + path.sep) && file.endsWith(main)) { changed = true; fs.chmodSync(path.join(f.w.outputs, main), 0o600); write(main, "later live B") }; return fd }) as any)
  try { const d = await createDelivery(f.w, f.threadId, args([main])); expect(changed).toBe(true); expect(fs.readFileSync(snapshotFile(f.w, d, main))).toEqual(original) }
  finally { intercept.mockRestore(); write(main, original) }
})

test("Exec await期间取消与hash await取消均无新清单，旧manifest和原过程保留", async () => {
  write("run.py", "# cancellation fixture; exec is held without Python\n")
  const before = manifests(), old = new Map(before.map(name => [name, fs.readFileSync(path.join(f.w.deliveries, name))])); let current = true, entered!: () => void, release!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  const pending = createDelivery(f.w, f.threadId, args([main], { entrypoint: "run.py" }), async () => { entered(); await new Promise<void>(resolve => { release = resolve }); return { exitCode: 0, stdout: "", stderr: "", timedOut: false } }, () => current)
  await waiting; current = false; release(); await expect(pending).rejects.toThrow(); expect(manifests()).toEqual(before)
  let active = true; const hashing = createDelivery(f.w, f.threadId, { title: "说明", summary: "说明", files: ["notes.md"] }, undefined, () => active); active = false; await expect(hashing).rejects.toThrow(); expect(manifests()).toEqual(before)
  for (const [name, bytes] of old) expect(fs.readFileSync(path.join(f.w.deliveries, name))).toEqual(bytes)
  expect(fs.readFileSync(path.join(f.w.outputs, main))).toEqual(original); expect(fs.existsSync(path.join(f.w.outputs, "run.py"))).toBe(true)
}, 10_000)

for (const kind of ["flow", "checks"] as const) test(`前置坏${kind}不能被后续合法辅助文件覆盖`, async () => {
  const bad = kind === "flow" ? { schema: "sample_flow", version: 1, startRows: 2, finalRows: 1, steps: [] } : { schema: "data_checks", version: 1, merges: "bad", variables: [], periods: [] }
  const good = kind === "flow" ? { schema: "sample_flow", version: 1, startRows: 63, finalRows: 63, steps: [] } : { schema: "data_checks", version: 1, merges: [], variables: [], periods: [] }
  const badName = `bad-${kind}.data`, goodName = `good-${kind}.data`; write(badName, JSON.stringify(bad)); write(goodName, JSON.stringify(good)); const before = manifests()
  await expect(createDelivery(f.w, f.threadId, args([main, badName, goodName]))).rejects.toThrow(); expect(manifests()).toEqual(before)
})

test("Decision 2B：受管交付自动过滤附加过程文件并保持outputs原文件与reproduced状态", async () => {
  const receipt = readCompletedManagedRun(f.w, completed.runId)!
  write("report.md", "# 报告正文\n估计主系数。\n")
  write("notes/extra.txt", "auxiliary summary 123\n")
  write("free.py", "# should not run in managed repro\n")
  const d = await createDelivery(
    f.w,
    f.threadId,
    args([...receipt.artifacts.map(a => a.path), "report.md", "notes/extra.txt"], { entrypoint: "free.py" }),
  )
  expect(d.files.map(file => file.path).sort()).toEqual(receipt.artifacts.map(a => a.path).sort())
  expect(d.entrypoint).toBeUndefined()
  expect(fs.existsSync(path.join(f.w.deliveries, d.id, "files", "report.md"))).toBe(false)
  expect(fs.existsSync(path.join(f.w.deliveries, d.id, "files", "notes"))).toBe(false)
  expect(fs.existsSync(path.join(f.w.deliveries, d.id, "files", "free.py"))).toBe(false)
  expect(fs.existsSync(path.join(f.w.outputs, "report.md"))).toBe(true)
  expect(fs.existsSync(path.join(f.w.outputs, "notes/extra.txt"))).toBe(true)
  expect(fs.existsSync(path.join(f.w.outputs, "free.py"))).toBe(true)

  const reproExec: repro.Exec = (command, cwd, timeout, env = {}) => actualExec(command, cwd, { ...reproEnv(), ...env }, timeout)
  // 带真实 exec 时 status 必须为 reproduced（不再因额外文件变成 not_comparable），且被过滤的可选诊断同步标记为未纳入交付
  const dReal = await createDelivery(
    f.w,
    f.threadId,
    args([...receipt.artifacts.map(a => a.path), "report.md", "notes/extra.txt"], {
      entrypoint: "free.py",
      method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols", diagnostics: [{ name: "cluster_level_matches_assignment", file: "report.md" }] },
    }),
    reproExec,
  )
  expect(dReal.reproduction.status).toBe("reproduced")
  expect(dReal.reproduction.files.every(file => file.result === "match")).toBe(true)
  expect(dReal.files.map(file => file.path).sort()).toEqual(receipt.artifacts.map(a => a.path).sort())
  const filteredDiag = dReal.ledger?.method?.diagnostics.find(item => item.name === "cluster_level_matches_assignment")
  expect(filteredDiag?.present).toBe(false)
  expect(filteredDiag?.note).toContain("未纳入受管交付")

  // 即使附带额外文件，篡改受管规范产物仍必须拒绝
  const csvArt = receipt.artifacts.find(a => a.path.endsWith(".csv"))!
  const csvPath = path.join(f.w.outputs, csvArt.path), savedCsv = fs.readFileSync(csvPath)
  try {
    fs.chmodSync(csvPath, 0o600)
    fs.writeFileSync(csvPath, "term,estimate,std_error,t,p,ci_low,ci_high\nx,999,1,999,0,998,1000\n")
    await expect(createDelivery(f.w, f.threadId, args([main, csvArt.path, "report.md"]), reproExec)).rejects.toThrow()
  } finally {
    fs.writeFileSync(csvPath, savedCsv)
  }
}, 30_000)
