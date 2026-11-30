import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { BudgetOwner, type BatchGrant } from "./budget"
import { createExperimentFactory } from "./experiment"
import { endpointId } from "../../packages/model-adapter/src/accounting"
import { startAdapter } from "../../packages/model-adapter/src/server"

const ROOT = path.resolve(import.meta.dir, "../.."), ownerId = "synthetic-http402-factory", hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex")
function fixture(baseURL: string) {
  const dir = mkdtempSync(path.join(ROOT, ".cache/http402-factory-")), sourceRoot = path.join(dir, "source"), controlDirectory = path.join(dir, "control")
  mkdirSync(path.join(sourceRoot, "cases/c1"), { recursive: true }); mkdirSync(controlDirectory)
  writeFileSync(path.join(sourceRoot, "main.ts"), "export const synthetic = true\n"); writeFileSync(path.join(sourceRoot, "score.py"), "print('synthetic')\n")
  const files = { "case.json": JSON.stringify({ id: "c1", data: [] }), "prompt.txt": "synthetic only" }
  for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(sourceRoot, "cases/c1", name), bytes)
  BudgetOwner.create(controlDirectory, { ownerId, limit: null }); mkdirSync(path.join(controlDirectory, "approvals"))
  const factory = createExperimentFactory({ sourceRoot, controlDirectory, ownerId, limit: null, sourcePaths: ["main.ts", "score.py"], allowedBaseURL: baseURL, provider: "qwen", modelPrefix: "Qwen-", now: () => 2000 })
  const sourcePins = factory.sourcePins()
  const make = (id: string, model = "Qwen-" + id) => ({ schema: "killstata_experiment_manifest", version: 1, experimentId: id, batchId: id, provider: "qwen", createdAt: 1000, expiresAt: 10000,
    sourcePins, scorer: { path: "score.py", sha256: sourcePins["score.py"], version: "synthetic" }, roles: ["primary"], model, baseURL, maxRequests: 3, maxInputBytes: 10000,
    maxOutputTokens: 32, reservationTokens: 1004096, estimatedTokens: 1000, stopConditions: { unknownUsage: "stop", provider402: "stop", scopeViolation: "stop", caseFailure: "stop" },
    cases: [{ id: "c1", directory: "cases/c1", reps: 1, files: Object.fromEntries(Object.entries(files).map(([n, b]) => [n, hash(b)])), preset: { mainSpecCard: null, answers: [], readSpecs: {} } }] })
  const manifests = [make("qwen-one"), make("qwen-two"), make("qwen-three")]
  const grant = (m: any): BatchGrant => ({ batchId: m.batchId, model: m.model, endpointId: endpointId(m.baseURL), manifestSha256: hash(JSON.stringify(m)), approvalRef: "synthetic-approved", maxRequests: m.maxRequests, maxInputBytes: m.maxInputBytes, maxOutputTokens: m.maxOutputTokens, reservationTokens: m.reservationTokens })
  const write = (m: any) => {
    const manifestPath = path.join(dir, m.batchId + ".json"), approvalPath = path.join(controlDirectory, "approvals", m.batchId + ".json")
    writeFileSync(manifestPath, JSON.stringify(m)); writeFileSync(approvalPath, JSON.stringify({ schema: "killstata_experiment_approval", version: 1, manifestSha256: hash(readFileSync(manifestPath)), approvalRef: "synthetic-approved", approvedAt: 1500, expiresAt: 9000 }))
    return { manifestPath, approvalPath }
  }
  const seed = { ...grant(make("old", "DeepSeek-synthetic")), maxRequests: 2 }
  const owner = BudgetOwner.open(controlDirectory, { expectedOwnerId: ownerId, expectedLimit: null })
  owner.registerBatch(seed)
  owner.registerBatch(grant(make("outside")))
  owner.reserve({ requestId: "seed-402", batchId: seed.batchId, experimentId: "seed", role: "primary", model: seed.model, endpointId: seed.endpointId, inputBytes: 100, maxOutputTokens: 32 })
  owner.settle("seed-402", { outcome: "unknown", reason: "http_402" })
  owner.authorizeHttp402Continuation({ authorizationRef: "synthetic-user-http402", requestIds: ["seed-402"], batches: manifests.map(grant) })
  owner.close()
  return { dir, sourceRoot, controlDirectory, factory, manifests, make, write, selection: { caseId: "c1", rep: 1, role: "primary" } }
}
const frame = () => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "synthetic" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\ndata: [DONE]\n\n`

test("有限许可下真实假上游402停本model，下一model同账known14，missing usage仍全局停止", async () => {
  let calls = 0, keys = 0
  const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    calls++; const body: any = await req.json()
    if (body.model === "Qwen-qwen-one") return new Response("synthetic 402", { status: 402 })
    if (body.model === "Qwen-qwen-three") return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    return new Response(frame(), { headers: { "content-type": "text/event-stream" } })
  } })
  const f = fixture(`http://127.0.0.1:${fake.port}/v1`)
  try {
    for (const [index, manifest] of f.manifests.entries()) {
      const files = f.write(manifest); f.factory.prepare(files.manifestPath, files.approvalPath)
      const run = f.factory.openRun(files.manifestPath, files.approvalPath, f.selection)
      const adapter = run.start({ readKey() { keys++; return "synthetic-key" }, start: o => startAdapter({ accounting: o.accounting, model: o.model, upstreamBaseURL: o.baseURL, apiKey: () => o.apiKey }) })
      try {
        const response = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: manifest.model, input: [] }) })
        await response.text()
        expect(calls).toBe(index + 1)
        if (index === 0) {
          expect(run.snapshot()).toMatchObject({ blocked: false, knownSpent: 0, outstandingReservation: 2008192 })
          const retry = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: manifest.model, input: [] }) })
          expect(retry.status).toBe(409); await retry.text(); expect(calls).toBe(1)
        }
        if (index === 1) expect(run.snapshot()).toMatchObject({ blocked: false, knownSpent: 14, outstandingReservation: 2008192 })
        if (index === 2) expect(run.snapshot()).toMatchObject({ blocked: true, knownSpent: 14, outstandingReservation: 3012288 })
      } finally { adapter.stop(true); run.close() }
      if (index === 0) expect(() => f.factory.openRun(files.manifestPath, files.approvalPath, f.selection)).toThrow()
    }
    expect({ calls, keys }).toEqual({ calls: 3, keys: 3 })
    const owner = BudgetOwner.open(f.controlDirectory, { expectedOwnerId: ownerId, expectedLimit: null })
    try { expect(owner.snapshot()).toMatchObject({ blocked: true, knownSpent: 14, outstandingReservation: 3012288 }) } finally { owner.close() }
  } finally { fake.stop(true) }
})

test("未列/错hash/曾402已有grant在open与读key之前拒绝，改批准或源码也不能续", () => {
  const f = fixture("http://127.0.0.1:12345/v1"), allowed = f.manifests[0]!, files = f.write(allowed)
  let keys = 0, starts = 0
  for (const m of [f.make("outside"), { ...allowed, estimatedTokens: 1001 }]) {
    const bad = f.write(m)
    expect(() => f.factory.prepare(bad.manifestPath, bad.approvalPath)).toThrow()
    expect(() => {
      const run = f.factory.openRun(bad.manifestPath, bad.approvalPath, f.selection)
      try { run.start({ readKey() { keys++; return "synthetic" }, start() { starts++ } }) } finally { run.close() }
    }).toThrow()
  }
  f.write(allowed); f.factory.prepare(files.manifestPath, files.approvalPath)
  const run = f.factory.openRun(files.manifestPath, files.approvalPath, f.selection)
  try {
    writeFileSync(path.join(f.sourceRoot, "main.ts"), "changed")
    expect(() => run.start({ readKey() { keys++; return "synthetic" }, start() { starts++ } })).toThrow()
    expect({ keys, starts }).toEqual({ keys: 0, starts: 0 })
  } finally { run.close() }
})
