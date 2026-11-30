// 只运行真实 parent 脚本与合成账本；child/评分替身不启动 Native、模型或 Python。
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { BudgetOwner, type BatchGrant, type BudgetSnapshot, type Http402ReadmissionAuthorization } from "./budget"
import { createExperimentFactory, experimentRunId } from "./experiment"
import { endpointId } from "../../packages/model-adapter/src/accounting"

const ROOT = path.resolve(import.meta.dir, "../.."), cache = path.join(ROOT, ".cache")
mkdirSync(cache, { recursive: true })
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
const known = { outcome: "completed" as const, rawUsage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }
function fixture(oldUnknown = true, v2 = true) {
  const base = mkdtempSync(path.join(cache, "run-all-budget-")), sourceRoot = path.join(base, "source"), controlDirectory = path.join(base, "control"), ownerId = "synthetic-run-all-budget", limit = oldUnknown ? null : 28
  mkdirSync(path.join(sourceRoot, "cases/c1"), { recursive: true }); mkdirSync(controlDirectory)
  const files = { "case.json": JSON.stringify({ id: "c1", data: [] }), "prompt.txt": "synthetic budget boundary" }
  for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(sourceRoot, "cases/c1", name), bytes)
  const oracle = { schema: "killstata_score_v2_oracle", version: 1, caseId: "c1", taskKind: "describe", estimator: "describe", requiredSections: ["engineering", "numerical", "delivery"], expected: { engineering: [], numerical: [], necessaryDecisions: [], delivery: [] }, tolerance: { rel: 1e-8, abs: 1e-10 } }
  for (const [name, bytes] of Object.entries({ "main.ts": "export const synthetic = true\n", "legacy.py": "synthetic only\n", "strict.py": "synthetic only\n", "oracle.json": JSON.stringify(oracle) })) writeFileSync(path.join(sourceRoot, name), bytes)
  BudgetOwner.create(controlDirectory, { ownerId, limit }); mkdirSync(path.join(controlDirectory, "approvals"))
  const sourcePaths = ["main.ts", "legacy.py", "strict.py", "oracle.json"], factory = createExperimentFactory({ sourceRoot, controlDirectory, ownerId, limit, sourcePaths, allowedBaseURL: "http://127.0.0.1:1/v1", provider: "zhipu", modelPrefix: "GLM-", now: () => 2000 }), sourcePins = factory.sourcePins()
  const manifest: any = { schema: "killstata_experiment_manifest", version: 1, experimentId: "new-glm", batchId: "new-glm", provider: "zhipu", createdAt: 1000, expiresAt: 10000,
    sourcePins, scorer: { path: "legacy.py", sha256: sourcePins["legacy.py"], version: "synthetic" }, roles: ["primary"], model: "GLM-5.3-Flash", baseURL: "http://127.0.0.1:1/v1", maxRequests: 2, maxInputBytes: 1000, maxOutputTokens: 4, reservationTokens: 14, estimatedTokens: 28,
    stopConditions: { unknownUsage: "stop", provider402: "stop", scopeViolation: "stop", caseFailure: "stop" }, cases: [{ id: "c1", directory: "cases/c1", reps: 2, files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, hash(bytes)])), preset: { mainSpecCard: null, answers: [], readSpecs: {} } }] }
  if (v2) manifest.scorerV2 = { path: "strict.py", sha256: sourcePins["strict.py"], version: "synthetic-v2", deliverySelection: "unique", oracles: { c1: { path: "oracle.json", sha256: sourcePins["oracle.json"], taskKind: "describe" } } }
  const manifestPath = path.join(base, "manifest.json"), approvalPath = path.join(controlDirectory, "approvals/approved.json"), approvalRef = "synthetic-human-glm"
  writeFileSync(manifestPath, JSON.stringify(manifest)); const manifestSha256 = hash(readFileSync(manifestPath))
  writeFileSync(approvalPath, JSON.stringify({ schema: "killstata_experiment_approval", version: 1, manifestSha256, approvalRef, approvedAt: 1500, expiresAt: 9000 }))
  const batch: BatchGrant = { batchId: manifest.batchId, manifestSha256, approvalRef, model: manifest.model, endpointId: endpointId(manifest.baseURL), maxRequests: manifest.maxRequests, maxInputBytes: manifest.maxInputBytes, maxOutputTokens: manifest.maxOutputTokens, reservationTokens: manifest.reservationTokens }
  const options = { expectedOwnerId: ownerId, expectedLimit: limit }, ledger = path.join(controlDirectory, "ledger.jsonl"), owner = BudgetOwner.open(controlDirectory, options)
  if (oldUnknown) {
    const old = { ...batch, batchId: "old", model: "old", manifestSha256: "a".repeat(64), reservationTokens: 1004096 }, remaining = ["qwen", "kimi", "minimax"].map(batchId => ({ ...old, batchId, model: batchId }))
    const fail = (grant: BatchGrant) => { owner.registerBatch(grant); owner.reserve({ requestId: grant.batchId + "-402", batchId: grant.batchId, experimentId: "old", role: "primary", model: grant.model, endpointId: grant.endpointId, inputBytes: 1, maxOutputTokens: 4 }); owner.settle(grant.batchId + "-402", { outcome: "unknown", reason: "http_402" }) }
    fail(old); owner.authorizeHttp402Continuation({ authorizationRef: "synthetic-old-continuation", requestIds: ["old-402"], batches: remaining }); remaining.forEach(fail)
    const view = owner.snapshot()
    owner.authorizeHttp402Readmission({ authorizationRef: "synthetic-new-glm-readmission", ownerId, expectedSeq: view.seq, unknownRequests: view.requests.filter(r => r.status === "unknown") as Http402ReadmissionAuthorization["unknownRequests"], batch })
  }
  owner.close(); factory.prepare(manifestPath, approvalPath)
  const baseline = readFileSync(ledger), open = () => BudgetOwner.open(controlDirectory, options)
  return { base, sourceRoot, controlDirectory, factory, manifest, manifestPath, approvalPath, manifestSha256, batch, ledger, baseline, open }
}
type Fixture = ReturnType<typeof fixture>
type Mode = "known" | "pending" | "unknown" | "blocked" | "zero" | "corrupt" | "missing-budget" | "bad-budget"
async function runParent(f: Fixture, mode: Mode = "known", strictSuccess = true, contestedOutput = false) {
  const scored: any[] = [], logs: any[] = [], proc = { argv: ["bun", "run-all.ts"], execPath: "/synthetic/bun", env: {}, exitCode: 0 }, out = path.join(f.base, "out")
  let children = 0
  const child = (_program: string, args: string[]) => {
    if (args[0] === "-I") { writeFileSync(path.join(args[3]!, "score.json"), JSON.stringify({ pass_all_auto: true })); return { status: 0 } }
    const rep = Number(args[args.indexOf("--rep") + 1]), dir = args[args.indexOf("--out") + 1]!
    mkdirSync(dir, { recursive: true }); children++
    const run = f.factory.openRun(f.manifestPath, f.approvalPath, { caseId: "c1", role: "primary", rep })
    run.start({ readKey: () => "synthetic-only", start: () => undefined })
    const request = { requestId: "synthetic-" + rep, threadId: null, turnId: null, model: f.batch.model, endpointId: f.batch.endpointId, inputBytes: 1, maxOutputTokens: 4, startedAt: 2000 }
    if (mode !== "zero") {
      awaitable(run.accounting.reserve(request))
      if (mode !== "pending") { try { awaitable(run.accounting.settle(request, mode === "unknown" ? { outcome: "unknown", reason: "http_402" } : known)) } catch (e) { if (mode !== "unknown") throw e } }
    }
    const budget = run.snapshot(); run.close()
    if (mode === "blocked") { const owner = f.open(); try { try { owner.settle("unreserved", { outcome: "unknown" }) } catch {} } finally { owner.close() } }
    if (mode === "corrupt") writeFileSync(f.ledger, readFileSync(f.ledger, "utf8") + "broken-tail\n")
    const result: any = { experiment: { manifestSha256: f.manifestSha256 }, failure: null, actualTokens: 14, knownTokenSubtotal: 14, budget }
    if (mode === "missing-budget") delete result.budget
    if (mode === "bad-budget") result.budget = { blocked: false, requests: [], outstandingReservation: 0 }
    writeFileSync(path.join(dir, "result.json"), JSON.stringify(result))
    return { status: 0 }
  }
  const cli = { factory: f.factory, sourceRoot: f.sourceRoot, controlDirectory: f.controlDirectory, manifestPath: f.manifestPath, approvalPath: f.approvalPath, outputDirectory: out, scanLiterals: [], target: "scnet-glm" }
  const original = readFileSync(path.join(import.meta.dir, "run-all.ts"), "utf8")
  const source = original.replace(/^import .* from .*\n/gm, "").replace("export async function runApprovedExperiment", "async function runApprovedExperiment")
    .replaceAll("import.meta.dir", "runnerDirectory").replace("import.meta.main", "true")
    .replace('const { scoreRunV2 } = await import(path.join(root, "evals/runner/score-v2-run.ts"))', "const scoreRunV2 = scoreRunV2Shim")
  if (source.includes("await import(")) throw new Error("Runner import was not replaced by the offline scoring shim")
  const body = new Bun.Transpiler({ loader: "ts" }).transformSync(source)
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  const execute = new AsyncFunction("existsSync", "readFileSync", "writeFileSync", "path", "spawnSync", "homedir", "scanDir", "createExperimentOutputDirectory", "parseExperimentCLI", "endpointId", "experimentRunId", "scoreRunV2Shim", "process", "console", "runnerDirectory", body)
  if (contestedOutput) { mkdirSync(out); writeFileSync(path.join(out, "summary.json"), '{"owned":"first runner"}\n') }
  const invoke = () => execute(existsSync, readFileSync, writeFileSync, path, child, () => "/synthetic/home", () => [], (dir: string) => { if (!contestedOutput) mkdirSync(dir); return dir }, () => cli, endpointId, experimentRunId,
    (input: any) => { scored.push({ runFailure: input.runFailure }); return { completeSuccess: !input.runFailure && strictSuccess } }, proc, { log: (value: string) => logs.push(JSON.parse(value)) }, import.meta.dir)
  if (contestedOutput) await expect(invoke()).rejects.toMatchObject({ code: "EEXIST" })
  else await invoke()
  const observation = { mode, exit: proc.exitCode, children, scored, final: logs.at(-1), summary: JSON.parse(readFileSync(path.join(out, "summary.json"), "utf8")) }
  writeFileSync(path.join(f.base, "observation.json"), JSON.stringify(observation, null, 2) + "\n")
  return observation
}

test("第二个评测父进程不能覆盖第一个进程的输出摘要", async () => {
  const f = fixture(false), result = await runParent(f, "known", true, true)
  expect(result.children).toBe(0)
  expect(result.summary).toEqual({ owned: "first runner" })
  expect(readFileSync(f.ledger)).toEqual(f.baseline)
})
function awaitable(value: unknown) { if (value instanceof Promise) throw new Error("Synthetic factory accounting unexpectedly became async") }

test("真实run-all：合法readmission旧四unknown保留，本题known仍评分且继续第二rep", async () => {
  const f = fixture(), result = await runParent(f)
  expect(result.scored.map(s => s.runFailure)).toEqual([null, null])
  expect(result).toMatchObject({ exit: 0, children: 2, final: { stopped: false } })
  const owner = f.open()
  try {
    expect(owner.snapshot()).toMatchObject({ blocked: false, knownSpent: 28, outstandingReservation: 4016384 }); expect(owner.snapshot().requests.filter(r => r.status === "unknown")).toHaveLength(4)
    for (const rep of [1, 2]) {
      const oldId = hash(JSON.stringify([f.manifestSha256, "c1", rep, "primary"]))
      expect(experimentRunId(f.manifestSha256, { caseId: "c1", rep, role: "primary" })).toBe(oldId)
      expect(owner.snapshot().requests.find(r => r.requestId === "synthetic-" + rep)!.experimentId).toBe(`new-glm:${oldId.slice(0, 16)}`)
    }
  } finally { owner.close() }
  expect(readFileSync(f.ledger).subarray(0, f.baseline.length)).toEqual(f.baseline)
})

for (const mode of ["pending", "unknown", "blocked", "zero", "corrupt", "missing-budget", "bad-budget"] as const) test(`真实run-all：${mode}即使child自述成功仍budget_incomplete/停止`, async () => {
  const f = fixture(false), result = await runParent(f, mode)
  expect(result.scored).toEqual([{ runFailure: "budget_incomplete" }])
  expect(result).toMatchObject({ exit: 1, children: 1, final: { stopped: true } })
  if (mode === "pending") {
    const rows = readFileSync(f.ledger, "utf8").trim().split("\n").map(line => JSON.parse(line))
    expect(rows.at(-1)).toMatchObject({ kind: "settle", requestId: "synthetic-1", outcome: "unknown", usage: null, reason: "recovered_pending" })
    expect(readFileSync(f.ledger).subarray(0, f.baseline.length)).toEqual(f.baseline)
  }
})

for (const v2 of [true, false]) test(`真实run-all：无旧unknown的${v2 ? "v2" : "legacy"}正常路径及满请求/额度不误停`, async () => {
  const f = fixture(false, v2), result = await runParent(f)
  expect(result).toMatchObject({ exit: 0, children: 2, final: { stopped: false } })
  const owner = f.open(); try { expect(owner.snapshot()).toMatchObject({ knownSpent: 28, availableTokens: 0, blocked: false }); expect(owner.snapshot().batches[0]!.usedRequests).toBe(2) } finally { owner.close() }
})

test("真实run-all：v2数值/来源评分失败仍停止下一rep", async () => {
  const result = await runParent(fixture(), "known", false)
  expect(result).toMatchObject({ exit: 1, children: 1, final: { stopped: true } }); expect(result.scored).toEqual([{ runFailure: null }])
})

test("factory权威快照：同批准grant保旧账且不要求还有下一请求额度", () => {
  const f = fixture(), view: BudgetSnapshot = f.factory.budgetSnapshot(f.manifestPath, f.approvalPath)
  expect(view).toMatchObject({ blocked: false, outstandingReservation: 4016384 }); expect(view.requests.filter(r => r.status === "unknown")).toHaveLength(4)
  expect(readFileSync(f.ledger)).toEqual(f.baseline)
})

test("factory权威快照：错approval/source/registered grant均拒且原账不变", () => {
  for (const mode of ["approval", "source", "grant"] as const) {
    const f = fixture()
    if (mode === "approval") writeFileSync(f.approvalPath, JSON.stringify({ schema: "killstata_experiment_approval", version: 1, manifestSha256: f.manifestSha256, approvalRef: "different-ref", approvedAt: 1500, expiresAt: 9000 }))
    if (mode === "source") writeFileSync(path.join(f.sourceRoot, "main.ts"), "changed source")
    if (mode === "grant") { f.manifest.maxRequests = 3; writeFileSync(f.manifestPath, JSON.stringify(f.manifest)); const approval = JSON.parse(readFileSync(f.approvalPath, "utf8")); approval.manifestSha256 = hash(readFileSync(f.manifestPath)); writeFileSync(f.approvalPath, JSON.stringify(approval)) }
    expect(() => f.factory.budgetSnapshot(f.manifestPath, f.approvalPath)).toThrow(mode === "source" ? "Source pins do not match the approved source" : "Batch grant must match the approved manifest")
    expect(readFileSync(f.ledger)).toEqual(f.baseline)
  }
})

test("factory权威快照：旧grant虽完整注册也不能越过当前readmission范围", () => {
  const f = fixture(), owner = f.open()
  try {
    const view = owner.snapshot(), next = { ...f.batch, batchId: "other-glm", manifestSha256: "b".repeat(64) }
    owner.authorizeHttp402Readmission({ authorizationRef: "synthetic-next-readmission", ownerId: view.ownerId, expectedSeq: view.seq, unknownRequests: view.requests.filter(r => r.status === "unknown") as Http402ReadmissionAuthorization["unknownRequests"], batch: next })
    owner.registerBatch(next)
  } finally { owner.close() }
  const before = readFileSync(f.ledger)
  expect(() => f.factory.budgetSnapshot(f.manifestPath, f.approvalPath)).toThrow("Batch is outside the explicit HTTP402 readmission")
  expect(readFileSync(f.ledger)).toEqual(before)
})
