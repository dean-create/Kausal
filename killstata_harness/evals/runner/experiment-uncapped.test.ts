import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { BudgetOwner } from "./budget"
import { createExperimentFactory, PLAN_LIMIT, PLAN_OWNER_ID, type ExperimentPolicy } from "./experiment"
import { startAdapter } from "../../packages/model-adapter/src/server"

const ROOT = path.resolve(import.meta.dir, "../.."), hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex")
function fixture(baseURL = "http://127.0.0.1:12345/v1", limit: number | null = null) {
  const dir = mkdtempSync(path.join(ROOT, ".cache/experiment-uncapped-")), sourceRoot = path.join(dir, "source"), controlDirectory = path.join(dir, "control")
  mkdirSync(path.join(sourceRoot, "cases/c1"), { recursive: true }); mkdirSync(controlDirectory)
  writeFileSync(path.join(sourceRoot, "main.ts"), "export const synthetic = true\n"); writeFileSync(path.join(sourceRoot, "score.py"), "print('synthetic')\n")
  const files = { "case.json": JSON.stringify({ id: "c1", data: [{ name: "data.csv" }] }), "prompt.txt": "synthetic question", "data.csv": "x,y\n1,2\n" }
  for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(sourceRoot, "cases/c1", name), bytes)
  BudgetOwner.create(controlDirectory, { ownerId: "synthetic-uncapped-owner", limit }); mkdirSync(path.join(controlDirectory, "approvals"))
  let now = 2000
  const policy: ExperimentPolicy = { sourceRoot, controlDirectory, ownerId: "synthetic-uncapped-owner", limit, sourcePaths: ["main.ts", "score.py"], allowedBaseURL: baseURL, now: () => now }
  const factory = createExperimentFactory(policy), pins = factory.sourcePins()
  const manifest: any = { schema: "killstata_experiment_manifest", version: 1, experimentId: "experiment-1", batchId: "batch-1", provider: "deepseek", createdAt: 1000, expiresAt: 10000, sourcePins: pins, scorer: { path: "score.py", sha256: pins["score.py"], version: "synthetic-v1" }, roles: ["primary"], model: "fake-model", baseURL, maxRequests: 2, maxInputBytes: 2000, maxOutputTokens: 32, reservationTokens: 6_000_000, estimatedTokens: 12_000_000, stopConditions: { unknownUsage: "stop", provider402: "stop", scopeViolation: "stop", caseFailure: "stop" }, cases: [{ id: "c1", directory: "cases/c1", reps: 1, files: Object.fromEntries(Object.entries(files).map(([f, b]) => [f, hash(b)])), preset: { mainSpecCard: null, answers: [], readSpecs: {} } }] }
  const manifestPath = path.join(dir, "manifest.json"), approvalPath = path.join(controlDirectory, "approvals/a.json")
  function approve() { writeFileSync(manifestPath, JSON.stringify(manifest)); writeFileSync(approvalPath, JSON.stringify({ schema: "killstata_experiment_approval", version: 1, manifestSha256: hash(readFileSync(manifestPath)), approvalRef: "synthetic-20261114-user-authorization", approvedAt: 1500, expiresAt: 9000 })) }
  approve()
  return { dir, sourceRoot, controlDirectory, factory, policy, manifest, manifestPath, approvalPath, approve, selection: { caseId: "c1", rep: 1, role: "primary" }, expire: () => now = 20000 }
}
const frame = (usage?: unknown) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "synthetic" }, finish_reason: "stop" }], ...(usage === undefined ? {} : { usage }) })}\n\ndata: [DONE]\n\n`
const send = (adapter: ReturnType<typeof startAdapter>, extra: object = {}) => fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "fake-model", input: [], ...extra }) })

test("计划只改显式null总额，owner身份保留", () => {
  expect(PLAN_LIMIT).toBeNull(); expect(PLAN_OWNER_ID).toBe("harness-local-web-2026-11-13")
})

test("null factory超10M可prepare/start并逐次记账，真实假上游到有限次数即拒；新批次保累计", async () => {
  let calls = 0, keys = 0
  const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { calls++; return new Response(frame({ prompt_tokens: 5_999_999, completion_tokens: 1, total_tokens: 6_000_000 })) } })
  const f = fixture(`http://127.0.0.1:${fake.port}/v1`)
  const execute = async () => {
    f.factory.prepare(f.manifestPath, f.approvalPath); const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
    const adapter = run.start({ readKey() { keys++; return "synthetic" }, start: ({ accounting, model, baseURL, apiKey }) => startAdapter({ accounting, model, upstreamBaseURL: baseURL, apiKey: () => apiKey }) })
    try {
      const bad = await send(adapter, { max_output_tokens: 33 }); expect(bad.status).toBe(400); await bad.text()
      const oversized = await send(adapter, { input: [{ role: "user", content: "x".repeat(3000) }] }); expect(oversized.status).toBe(409); await oversized.text()
      for (let n = 0; n < 2; n++) { const response = await send(adapter); expect(response.status).toBe(200); expect(await response.text()).toContain("response.completed") }
      const exhausted = await send(adapter); expect(exhausted.status).toBe(409); await exhausted.text()
      expect(run.snapshot()).toMatchObject({ limit: null, availableTokens: null, blocked: false, outstandingReservation: 0 })
      return run.snapshot().knownSpent
    } finally { adapter.stop(true); run.close() }
  }
  try {
    expect(await execute()).toBe(12_000_000); expect({ calls, keys }).toEqual({ calls: 2, keys: 1 })
    expect(() => f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)).toThrow()
    f.manifest.experimentId = "experiment-2"; f.manifest.batchId = "batch-2"; f.approve()
    expect(await execute()).toBe(24_000_000); expect({ calls, keys }).toEqual({ calls: 4, keys: 2 })
  } finally { fake.stop(true) }
})

for (const mode of ["missing-usage", "provider402"] as const) test(`null ${mode}后同会计新Adapter/新experiment/重开均不新增fetch`, async () => {
  let calls = 0, keys = 0
  const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { calls++; return mode === "provider402" ? new Response("synthetic", { status: 402 }) : new Response(frame()) } })
  const f = fixture(`http://127.0.0.1:${fake.port}/v1`); f.factory.prepare(f.manifestPath, f.approvalPath)
  const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
  const options = run.start({ readKey() { keys++; return "synthetic" }, start: (value) => value })
  const adapters: ReturnType<typeof startAdapter>[] = []
  try {
    for (let n = 0; n < 2; n++) {
      const adapter = startAdapter({ accounting: options.accounting, model: options.model, upstreamBaseURL: options.baseURL, apiKey: () => options.apiKey }); adapters.push(adapter)
      const response = await send(adapter); const body = await response.text()
      if (n === 0 && mode === "missing-usage") expect(body).toContain("response.failed")
      if (n === 1) expect(response.status).toBe(409)
    }
    expect({ calls, keys }).toEqual({ calls: 1, keys: 1 }); expect(run.snapshot()).toMatchObject({ knownSpent: 0, outstandingReservation: 6_000_000, availableTokens: null, blocked: true })
  } finally { for (const adapter of adapters) adapter.stop(true); run.close(); fake.stop(true) }
  f.manifest.experimentId = "new-experiment"; f.manifest.batchId = "new-batch"; f.approve()
  expect(() => f.factory.prepare(f.manifestPath, f.approvalPath)).toThrow()
  expect(() => f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)).toThrow()
  expect({ calls, keys }).toEqual({ calls: 1, keys: 1 })
  const owner = BudgetOwner.open(f.controlDirectory, { expectedOwnerId: "synthetic-uncapped-owner", expectedLimit: null })
  try { expect(owner.snapshot()).toMatchObject({ blocked: true, outstandingReservation: 6_000_000, requestCount: 1 }) } finally { owner.close() }
})

for (const mode of ["expiry", "source", "case", "approval"] as const) test(`null factory逐请求复核${mode}，第二次真实假上游0新增`, async () => {
  let calls = 0, keys = 0
  const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { calls++; return new Response(frame({ prompt_tokens: 10, completion_tokens: 4 })) } })
  const f = fixture(`http://127.0.0.1:${fake.port}/v1`); f.factory.prepare(f.manifestPath, f.approvalPath)
  const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
  const adapter = run.start({ readKey() { keys++; return "synthetic" }, start: ({ accounting, model, baseURL, apiKey }) => startAdapter({ accounting, model, upstreamBaseURL: baseURL, apiKey: () => apiKey }) })
  try {
    const first = await send(adapter); expect(first.status).toBe(200); await first.text()
    if (mode === "expiry") f.expire()
    if (mode === "source") writeFileSync(path.join(f.sourceRoot, "main.ts"), "changed")
    if (mode === "case") writeFileSync(path.join(f.sourceRoot, "cases/c1/data.csv"), "changed")
    if (mode === "approval") { const approval = JSON.parse(readFileSync(f.approvalPath, "utf8")); approval.approvalRef = "different-authorization"; writeFileSync(f.approvalPath, JSON.stringify(approval)) }
    const second = await send(adapter); expect(second.status).toBe(409); await second.text()
    expect({ calls, keys }).toEqual({ calls: 1, keys: 1 }); expect(run.snapshot()).toMatchObject({ knownSpent: 14, requestCount: 1 })
  } finally { adapter.stop(true); run.close(); fake.stop(true) }
})

test("null factory错批准与坏/缺estimate、越界scope在读key/start前拒绝；有限mode保估计上限", () => {
  for (const mode of ["approval", "estimate-zero", "estimate-missing", "estimate-overflow", "output", "requests"] as const) {
    const f = fixture(); let keys = 0, starts = 0
    if (mode === "approval") writeFileSync(f.approvalPath, "{}")
    if (mode === "estimate-zero") f.manifest.estimatedTokens = 0
    if (mode === "estimate-missing") delete f.manifest.estimatedTokens
    if (mode === "estimate-overflow") f.manifest.estimatedTokens = Number.MAX_SAFE_INTEGER + 1
    if (mode === "output") f.manifest.maxOutputTokens = 6_000_001
    if (mode === "requests") f.manifest.cases[0].reps = 3
    if (mode !== "approval") f.approve()
    expect(() => { const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection); try { run.start({ readKey() { keys++; return "synthetic" }, start() { starts++ } }) } finally { run.close() } }).toThrow()
    expect({ keys, starts }).toEqual({ keys: 0, starts: 0 })
    expect(readFileSync(path.join(f.controlDirectory, "ledger.jsonl"), "utf8").trim().split("\n")).toHaveLength(1)
  }
  const limited = fixture(undefined, 1000); expect(() => limited.factory.prepare(limited.manifestPath, limited.approvalPath)).toThrow()
})

test("factory坏policy limit在verify之前真拒，不将undefined当无总额", () => {
  const f = fixture()
  for (const limit of [undefined, NaN, Infinity, true, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) expect(() => createExperimentFactory({ ...f.policy, limit } as any).verify(f.manifestPath, f.approvalPath)).toThrow()
})
