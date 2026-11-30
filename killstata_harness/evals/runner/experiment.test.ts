import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { BudgetOwner } from "./budget"
import { endpointId, type UpstreamRequestMeta } from "../../packages/model-adapter/src/accounting"
import { startAdapter } from "../../packages/model-adapter/src/server"
import { captureExperimentSourcePins, createExperimentFactory, type ExperimentPolicy } from "./experiment"

const ROOT = path.resolve(import.meta.dir, "../.."), digest = (v: string | Buffer) => createHash("sha256").update(v).digest("hex")
const CARD = { title: "主规格卡", rows: ["被解释变量", "核心解释变量", "控制变量", "样本范围", "固定效应", "推断方式", "识别假设"].map((label, n) => ({ label, value: String(n) })) }
function fixture(baseURL = "http://127.0.0.1:12345/v1") {
  const dir = mkdtempSync(path.join(ROOT, ".cache/experiment-factory-test-")), sourceRoot = path.join(dir, "source"), controlDirectory = path.join(dir, "control")
  mkdirSync(path.join(sourceRoot, "cases/c1"), { recursive: true }); mkdirSync(controlDirectory)
  writeFileSync(path.join(sourceRoot, "main.ts"), "export const synthetic = true\n"); writeFileSync(path.join(sourceRoot, "scorer.py"), "print('synthetic scorer')\n")
  const files: Record<string, string> = { "case.json": JSON.stringify({ id: "c1", data: [{ name: "data.csv" }] }), "prompt.txt": "synthetic research question", "data.csv": "x,y\n1,2\n" }
  for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(sourceRoot, "cases/c1", name), bytes)
  BudgetOwner.create(controlDirectory, { ownerId: "synthetic-owner", limit: 1000 }); mkdirSync(path.join(controlDirectory, "approvals"))
  let now = 2000
  const policy: ExperimentPolicy = { sourceRoot, controlDirectory, ownerId: "synthetic-owner", limit: 1000, sourcePaths: ["main.ts", "scorer.py"], allowedBaseURL: baseURL, now: () => now }
  const factory = createExperimentFactory(policy)
  const manifest: any = { schema: "killstata_experiment_manifest", version: 1, experimentId: "experiment-1", batchId: "batch-1", createdAt: 1000, expiresAt: 10000,
    sourcePins: { "main.ts": digest(readFileSync(path.join(sourceRoot, "main.ts"))), "scorer.py": digest(readFileSync(path.join(sourceRoot, "scorer.py"))) }, scorer: { path: "scorer.py", sha256: digest(readFileSync(path.join(sourceRoot, "scorer.py"))), version: "synthetic-v1" },
    provider: "deepseek", roles: ["primary"], model: "fake-model", baseURL: policy.allowedBaseURL, maxRequests: 4, maxInputBytes: 1000, maxOutputTokens: 20, reservationTokens: 200, estimatedTokens: 300,
    stopConditions: { unknownUsage: "stop", provider402: "stop", scopeViolation: "stop", caseFailure: "stop" },
    cases: [{ id: "c1", directory: "cases/c1", reps: 1, files: Object.fromEntries(Object.entries(files).map(([f, b]) => [f, digest(b)])), preset: { mainSpecCard: CARD, answers: [{ match: "which", answer: "approved choice" }], readSpecs: {} } }] }
  const manifestPath = path.join(dir, "manifest.json"), approvalPath = path.join(controlDirectory, "approvals/approval.json")
  const approve = () => {
    writeFileSync(manifestPath, JSON.stringify(manifest))
    writeFileSync(approvalPath, JSON.stringify({ schema: "killstata_experiment_approval", version: 1, manifestSha256: digest(readFileSync(manifestPath)), approvalRef: "synthetic-human-reference", approvedAt: 1500, expiresAt: 9000 }))
  }
  approve()
  const selection = { caseId: "c1", rep: 1, role: "primary" }
  return { dir, sourceRoot, controlDirectory, factory, manifest, manifestPath, approvalPath, approve, selection, expire: () => now = 20000 }
}
const meta = (n = "r1", extra: object = {}): UpstreamRequestMeta => ({ requestId: n, threadId: null, turnId: null, model: "fake-model", endpointId: endpointId("http://127.0.0.1:12345/v1"), inputBytes: 100, maxOutputTokens: 20, startedAt: 2000, ...extra })
function simulate(run: ReturnType<ReturnType<typeof createExperimentFactory>["openRun"]>, request = meta()) {
  let keys = 0, starts = 0, fetches = 0
  run.start({ readKey: () => { keys++; return "synthetic-key" }, start: ({ accounting }) => { starts++; accounting.reserve(request); fetches++; accounting.settle(request, { outcome: "completed", rawUsage: { prompt_tokens: 100, completion_tokens: 20 } }) } })
  return { keys, starts, fetches }
}

test("未批准拒绝，在key getter和start前停止", () => {
  const f = fixture(); writeFileSync(f.approvalPath, "{}")
  let keys = 0, starts = 0
  expect(() => { const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection); run.start({ readKey: () => { keys++; return "secret" }, start: () => { starts++ } }) }).toThrow()
  expect({ keys, starts }).toEqual({ keys: 0, starts: 0 })
  expect(readFileSync(path.join(f.controlDirectory, "ledger.jsonl"), "utf8").trim().split("\n")).toHaveLength(1)
})

test("批准prepare先grant/close，run持owner并按scope执行，120只扣一次", () => {
  const f = fixture(); f.factory.prepare(f.manifestPath, f.approvalPath)
  const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
  try {
    expect(simulate(run)).toEqual({ keys: 1, starts: 1, fetches: 1 })
    expect(run.snapshot()).toMatchObject({ ownerId: "synthetic-owner", knownSpent: 120, blocked: false })
    expect(run.runSpec.files["data.csv"].toString()).toBe("x,y\n1,2\n")
    expect(run.runSpec.preset.mainSpecCard).toEqual(CARD)
  } finally { run.close() }
})

test("错hash、过期、源码变动和坏scope均在读key前拒绝", () => {
  for (const mode of ["hash", "expiry", "source", "scope"]) {
    const f = fixture()
    if (mode === "hash") writeFileSync(f.manifestPath, readFileSync(f.manifestPath, "utf8") + " ")
    if (mode === "expiry") f.expire()
    if (mode === "source") writeFileSync(path.join(f.sourceRoot, "main.ts"), "changed")
    if (mode === "scope") { f.manifest.cases[0].reps = 0; f.approve() }
    expect(() => f.factory.prepare(f.manifestPath, f.approvalPath)).toThrow()
    expect(readFileSync(path.join(f.controlDirectory, "ledger.jsonl"), "utf8").trim().split("\n")).toHaveLength(1)
  }
})

test("不同experiment共用同owner累计，不能拷贝新零账本", () => {
  const f = fixture(); f.factory.prepare(f.manifestPath, f.approvalPath)
  const one = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
  try { simulate(one) } finally { one.close() }
  f.manifest.experimentId = "experiment-2"; f.manifest.batchId = "batch-2"; f.approve(); f.factory.prepare(f.manifestPath, f.approvalPath)
  const two = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
  try { simulate(two, meta("r2")); expect(two.snapshot().knownSpent).toBe(240) } finally { two.close() }
})

test("run claim阻止相同case/rep/role重启，越界rep/role和请求scope拒绝", () => {
  const f = fixture(); f.factory.prepare(f.manifestPath, f.approvalPath)
  expect(() => f.factory.openRun(f.manifestPath, f.approvalPath, { ...f.selection, rep: 2 })).toThrow()
  expect(() => f.factory.openRun(f.manifestPath, f.approvalPath, { ...f.selection, role: "audit" })).toThrow()
  const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
  try { expect(() => simulate(run, meta("bad", { endpointId: "other" }))).toThrow(); expect(run.snapshot().requestCount).toBe(0) } finally { run.close() }
  expect(() => f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)).toThrow()
})

test("已核输入保持同Buffer；start之前改源码也不能读取key", () => {
  const f = fixture(); f.factory.prepare(f.manifestPath, f.approvalPath)
  const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
  writeFileSync(path.join(f.sourceRoot, "cases/c1/data.csv"), "changed input")
  expect(run.runSpec.files["data.csv"].toString()).toBe("x,y\n1,2\n")
  writeFileSync(path.join(f.sourceRoot, "main.ts"), "changed source")
  let keys = 0
  try { expect(() => run.start({ readKey: () => { keys++; return "synthetic" }, start: () => {} })).toThrow(); expect(keys).toBe(0) } finally { run.close() }
})

test("approval必须在固定control/approvals内，不能采用候选自写批准", () => {
  const f = fixture(), outside = path.join(f.dir, "candidate-approval.json")
  writeFileSync(outside, readFileSync(f.approvalPath))
  expect(() => f.factory.prepare(f.manifestPath, outside)).toThrow()
})

test("unknown owner阻断后，新experiment在key读取之前拒绝", () => {
  const f = fixture(); f.factory.prepare(f.manifestPath, f.approvalPath)
  const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
  try { expect(() => run.start({ readKey: () => "synthetic", start: ({ accounting }) => { accounting.reserve(meta()); accounting.settle(meta(), { outcome: "unknown", reason: "stream_failed" }) } })).toThrow(); expect(run.snapshot().blocked).toBe(true) } finally { run.close() }
  f.manifest.experimentId = "new"; f.manifest.batchId = "new"; f.approve()
  expect(() => f.factory.prepare(f.manifestPath, f.approvalPath)).toThrow()
})

test("旧real入口无审批在任何key读取/fetch前明确拒绝", () => {
  for (const rel of ["packages/model-adapter/test/real-image.ts", "packages/model-adapter/test/real-deepseek.ts", "packages/model-adapter/test/real-tool-turn.ts", "apps/web/e2e/real.ts", "scripts/real-model-check.ts", "scripts/record-session.ts"]) {
    const entry = path.join(ROOT, rel)
    const probe = `let keys=0,fetches=0;process.env=new Proxy(process.env,{get(t,k){if(k==='DEEPSEEK_API_KEY'){keys++;throw Error('KEY_READ_BEFORE_APPROVAL')}return t[k]}});globalThis.fetch=async()=>{fetches++;throw Error('UNAPPROVED_FETCH')};let code;try{await import(${JSON.stringify(entry)})}catch(e){code=e.code??e.message}console.log(JSON.stringify({keys,fetches,code}))`
    const r = spawnSync(process.execPath, ["--no-env-file", "-e", probe], { cwd: ROOT, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 10000 })
    expect({ status: r.status, result: JSON.parse(r.stdout.trim()) }).toEqual({ status: 0, result: { keys: 0, fetches: 0, code: "LEGACY_REAL_DISABLED" } })
  }
})
test("源码pin不把Python缓存与生成目录当受审源文件", () => {
  const dir = mkdtempSync(path.join(ROOT, ".cache/experiment-source-pin-"))
  mkdirSync(path.join(dir, "src/__pycache__"), { recursive: true })
  writeFileSync(path.join(dir, "src/main.py"), "print('source')")
  writeFileSync(path.join(dir, "src/__pycache__/main.pyc"), "generated cache")
  const pins = captureExperimentSourcePins({ sourceRoot: dir, sourcePaths: ["src"], controlDirectory: path.join(dir, "control"), ownerId: "synthetic", limit: 1000, allowedBaseURL: "http://127.0.0.1:1/v1" })
  expect(Object.keys(pins)).toEqual(["src/main.py"])
})
test("reference或其他case文件不能漏pin，改答案文件会拒绝", () => {
  const f = fixture(), reference = path.join(f.sourceRoot, "cases/c1/reference.json")
  writeFileSync(reference, '{"expected":2.5}')
  expect(() => f.factory.prepare(f.manifestPath, f.approvalPath)).toThrow()
  f.manifest.cases[0].files["reference.json"] = digest(readFileSync(reference)); f.approve()
  f.factory.prepare(f.manifestPath, f.approvalPath)
  writeFileSync(reference, '{"expected":-2.5}')
  expect(() => f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)).toThrow()
})

for (const mode of ["expiry", "source"] as const) test(`同Adapter每次真实fake请求前复核${mode}，第二次0新增fetch且不重读key`, async () => {
  let calls = 0, keys = 0
  const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { calls++; return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "synthetic" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\ndata: [DONE]\n\n`) } })
  const f = fixture(`http://127.0.0.1:${fake.port}/v1`); f.factory.prepare(f.manifestPath, f.approvalPath)
  const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
  const adapter = run.start({ readKey: () => { keys++; return "synthetic" }, start: ({ accounting, apiKey, model, baseURL }) => startAdapter({ accounting, upstreamBaseURL: baseURL, apiKey: () => apiKey, model }) })
  const send = () => fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "fake-model", input: [] }) })
  try {
    const first = await send(); await first.text(); expect(first.status).toBe(200)
    if (mode === "expiry") f.expire(); else writeFileSync(path.join(f.sourceRoot, "main.ts"), "changed after first request")
    const second = await send(); await second.text()
    expect({ status: second.status, calls, keys }).toEqual({ status: 409, calls: 1, keys: 1 })
    expect(run.snapshot()).toMatchObject({ knownSpent: 14, outstandingReservation: 0, requestCount: 1 })
  } finally { adapter.stop(true); fake.stop(true); run.close() }
})

test("已在途请求过期后仍按实际usage结算，不撤销费用或重读key", () => {
  const f = fixture(); f.factory.prepare(f.manifestPath, f.approvalPath)
  const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection); let keys = 0
  try {
    const accounting = run.start({ readKey: () => { keys++; return "synthetic" }, start: ({ accounting }) => accounting })
    accounting.reserve(meta()); f.expire()
    accounting.settle(meta(), { outcome: "completed", rawUsage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })
    expect(run.snapshot()).toMatchObject({ knownSpent: 120, outstandingReservation: 0 })
    expect(() => accounting.reserve(meta("later"))).toThrow(); expect(keys).toBe(1)
  } finally { run.close() }
})
