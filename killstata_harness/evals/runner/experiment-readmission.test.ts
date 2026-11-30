import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { BudgetOwner, type BatchGrant, type Http402ReadmissionAuthorization } from "./budget"
import { createExperimentFactory } from "./experiment"
import { endpointId } from "../../packages/model-adapter/src/accounting"
import { startAdapter } from "../../packages/model-adapter/src/server"

const ROOT = path.resolve(import.meta.dir, "../.."), ownerId = "synthetic-readmission-factory", hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex")
function fixture(baseURL: string) {
  const directory = mkdtempSync(path.join(ROOT, ".cache/readmission-factory-")), sourceRoot = path.join(directory, "source"), controlDirectory = path.join(directory, "control")
  mkdirSync(path.join(sourceRoot, "cases/c1"), { recursive: true }); mkdirSync(controlDirectory)
  writeFileSync(path.join(sourceRoot, "main.ts"), "export const synthetic = true\n"); writeFileSync(path.join(sourceRoot, "score.py"), "print('synthetic')\n")
  const files = { "case.json": JSON.stringify({ id: "c1", data: [] }), "prompt.txt": "synthetic only" }
  for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(sourceRoot, "cases/c1", name), bytes)
  BudgetOwner.create(controlDirectory, { ownerId, limit: null }); mkdirSync(path.join(controlDirectory, "approvals"))
  const factory = createExperimentFactory({ sourceRoot, controlDirectory, ownerId, limit: null, sourcePaths: ["main.ts", "score.py"], allowedBaseURL: baseURL, now: () => 2000 }), sourcePins = factory.sourcePins()
  const manifest = { schema: "killstata_experiment_manifest", version: 1, experimentId: "new-official", batchId: "new-official", provider: "deepseek", createdAt: 1000, expiresAt: 10000,
    sourcePins, scorer: { path: "score.py", sha256: sourcePins["score.py"], version: "synthetic" }, roles: ["primary"], model: "deepseek-synthetic", baseURL, maxRequests: 3, maxInputBytes: 10000,
    maxOutputTokens: 32, reservationTokens: 1004096, estimatedTokens: 1000, stopConditions: { unknownUsage: "stop", provider402: "stop", scopeViolation: "stop", caseFailure: "stop" },
    cases: [{ id: "c1", directory: "cases/c1", reps: 1, files: Object.fromEntries(Object.entries(files).map(([n, b]) => [n, hash(b)])), preset: { mainSpecCard: null, answers: [], readSpecs: {} } }] }
  const manifestPath = path.join(directory, "manifest.json"), approvalPath = path.join(controlDirectory, "approvals", "new-official.json"), approvalRef = "synthetic-human-official-batch"
  function write(m = manifest, ref = approvalRef) {
    writeFileSync(manifestPath, JSON.stringify(m)); writeFileSync(approvalPath, JSON.stringify({ schema: "killstata_experiment_approval", version: 1, manifestSha256: hash(readFileSync(manifestPath)), approvalRef: ref, approvedAt: 1500, expiresAt: 9000 }))
  }
  write()
  const batch: BatchGrant = { batchId: manifest.batchId, manifestSha256: hash(readFileSync(manifestPath)), approvalRef, model: manifest.model, endpointId: endpointId(baseURL), maxRequests: manifest.maxRequests, maxInputBytes: manifest.maxInputBytes, maxOutputTokens: manifest.maxOutputTokens, reservationTokens: manifest.reservationTokens }
  const owner = BudgetOwner.open(controlDirectory, { expectedOwnerId: ownerId, expectedLimit: null }), old = { ...batch, batchId: "old", model: "old-deepseek", manifestSha256: "a".repeat(64) }
  const request = (g: BatchGrant) => ({ requestId: g.batchId + "-402", batchId: g.batchId, experimentId: "old", role: "primary", model: g.model, endpointId: g.endpointId, inputBytes: 100, maxOutputTokens: 32 })
  owner.registerBatch(old); owner.reserve(request(old)); owner.settle("old-402", { outcome: "unknown", reason: "http_402" })
  const oldBatches = ["qwen", "kimi", "minimax"].map(batchId => ({ ...old, batchId, model: batchId }))
  owner.authorizeHttp402Continuation({ authorizationRef: "synthetic-old-continuation", requestIds: ["old-402"], batches: oldBatches })
  for (const g of oldBatches) { owner.registerBatch(g); owner.reserve(request(g)); owner.settle(g.batchId + "-402", { outcome: "unknown", reason: "http_402" }) }
  const view = owner.snapshot(), authorization: Http402ReadmissionAuthorization = { authorizationRef: "synthetic-new-explicit-human-authorization", ownerId, expectedSeq: view.seq, unknownRequests: view.requests.filter(r => r.status === "unknown") as Http402ReadmissionAuthorization["unknownRequests"], batch }
  owner.close()
  const authorize = () => {
    const owner = BudgetOwner.open(controlDirectory, { expectedOwnerId: ownerId, expectedLimit: null })
    try { owner.authorizeHttp402Readmission(authorization) } finally { owner.close() }
  }
  return { directory, sourceRoot, controlDirectory, factory, manifest, manifestPath, approvalPath, batch, authorization, authorize, write, ledger: path.join(controlDirectory, "ledger.jsonl"), selection: { caseId: "c1", rep: 1, role: "primary" } }
}
const frame = () => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "synthetic" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\ndata: [DONE]\n\n`

test("原factory接新准入：四旧unknown保留；本机假上游known14后402立即停，后续fetch数不增长", async () => {
  let calls = 0, keys = 0
  const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { await req.json(); calls++; return calls === 1 ? new Response(frame(), { headers: { "content-type": "text/event-stream" } }) : new Response("synthetic 402", { status: 402 }) } })
  const f = fixture(`http://127.0.0.1:${fake.port}/v1`), before = readFileSync(f.ledger)
  try {
    expect(() => f.factory.prepare(f.manifestPath, f.approvalPath)).toThrow("Batch is outside the finite HTTP402 continuation")
    expect(() => f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)).toThrow()
    expect({ calls, keys }).toEqual({ calls: 0, keys: 0 })
    f.authorize(); f.factory.prepare(f.manifestPath, f.approvalPath)
    const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
    const adapter = run.start({ readKey() { keys++; return "synthetic-key" }, start: o => startAdapter({ accounting: o.accounting, model: o.model, upstreamBaseURL: o.baseURL, apiKey: () => o.apiKey }) })
    const send = () => fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: f.manifest.model, input: [] }) })
    try {
      const first = await send(); await first.text()
      expect(run.snapshot()).toMatchObject({ knownSpent: 14, outstandingReservation: 4016384, blocked: false })
      const second = await send(); await second.text()
      expect(run.snapshot()).toMatchObject({ knownSpent: 14, outstandingReservation: 5020480, blocked: true, blockedReasons: ["unknown_usage"] })
      const bytes = readFileSync(f.ledger), third = await send(); await third.text()
      expect(third.status).toBe(409); expect({ calls, keys }).toEqual({ calls: 2, keys: 1 })
      expect(readFileSync(f.ledger)).toEqual(bytes)
      expect(bytes.subarray(0, before.length)).toEqual(before)
      expect(run.snapshot().requests.filter(r => r.status === "unknown")).toHaveLength(5)
    } finally { adapter.stop(true); run.close() }
    expect(() => f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)).toThrow()
    expect({ calls, keys }).toEqual({ calls: 2, keys: 1 })
  } finally { fake.stop(true) }
})

test("新人工grant也不能放行改hash/scope/approval/source，均在读key与start之前拒绝", () => {
  const f = fixture("http://127.0.0.1:12345/v1")
  let keys = 0, starts = 0
  const open = () => {
    const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.selection)
    try { run.start({ readKey() { keys++; return "synthetic-key" }, start() { starts++ } }) } finally { run.close() }
  }
  f.authorize()
  const before = readFileSync(f.ledger)
  for (const changed of [{ ...f.manifest, estimatedTokens: 1001 }, { ...f.manifest, maxRequests: 4 }, { ...f.manifest, batchId: "not-approved" }]) {
    f.write(changed)
    expect(() => f.factory.prepare(f.manifestPath, f.approvalPath)).toThrow()
    expect(open).toThrow()
    expect(readFileSync(f.ledger)).toEqual(before)
  }
  f.write(f.manifest, "substituted-approval-ref")
  expect(() => f.factory.prepare(f.manifestPath, f.approvalPath)).toThrow()
  expect(open).toThrow()
  f.write(); f.factory.prepare(f.manifestPath, f.approvalPath)
  writeFileSync(path.join(f.sourceRoot, "main.ts"), "changed")
  expect(() => f.factory.prepare(f.manifestPath, f.approvalPath)).toThrow()
  expect(open).toThrow()
  expect({ keys, starts }).toEqual({ keys: 0, starts: 0 })
})
