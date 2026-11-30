import { expect, test } from "bun:test"
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { BudgetOwner, type BatchGrant } from "./budget"

const ROOT = path.resolve(import.meta.dir, "../.."), ownerId = "synthetic-http402-owner"
const options = (expectedLimit: number | null = null) => ({ expectedOwnerId: ownerId, expectedLimit })
const grant = (batchId: string, model = batchId, manifestSha256 = "a".repeat(64)): BatchGrant => ({ batchId, model, manifestSha256, approvalRef: "synthetic-batch-approval", endpointId: "synthetic-endpoint", maxRequests: 3, maxInputBytes: 1000, maxOutputTokens: 32, reservationTokens: 1004096 })
const request = (requestId: string, g: BatchGrant) => ({ requestId, batchId: g.batchId, experimentId: "synthetic-experiment", role: "primary", model: g.model, endpointId: g.endpointId, inputBytes: 100, maxOutputTokens: 32 })
const known = { outcome: "completed" as const, rawUsage: { prompt_tokens: 18317, completion_tokens: 1, total_tokens: 18318 } }
function fixture(reason = "http_402", limit: number | null = null) {
  const directory = mkdtempSync(path.join(ROOT, ".cache/http402-budget-"))
  BudgetOwner.create(directory, { ownerId, limit })
  const owner = BudgetOwner.open(directory, options(limit)), old = grant("old-deepseek", "DeepSeek-synthetic")
  owner.registerBatch(old); owner.reserve(request("known", old)); owner.settle("known", known)
  owner.reserve(request("old-402", old)); owner.settle("old-402", { outcome: "unknown", reason })
  const batches = [grant("qwen", "Qwen-synthetic"), grant("kimi", "Kimi-synthetic", "b".repeat(64)), grant("minimax", "MiniMax-synthetic", "c".repeat(64))]
  const authorization = { authorizationRef: "synthetic-user-http402-exception", requestIds: ["old-402"], batches }
  return { directory, owner, old, batches, authorization, ledger: path.join(directory, "ledger.jsonl") }
}

test("一次有限402授权只追加记录，保留未知用量和预留，重开不借给其它批次", () => {
  const f = fixture(), before = readFileSync(f.ledger)
  try {
    expect(typeof (f.owner as any).authorizeHttp402Continuation).toBe("function")
    f.owner.authorizeHttp402Continuation(f.authorization)
    expect(readFileSync(f.ledger).subarray(0, before.length)).toEqual(before)
    const rows = readFileSync(f.ledger, "utf8").trim().split("\n").map(v => JSON.parse(v))
    expect(rows.at(-1)).toMatchObject({ kind: "http402_continue", authorizationRef: f.authorization.authorizationRef, requestIds: ["old-402"] })
    expect(f.owner.snapshot()).toMatchObject({ knownSpent: 18318, outstandingReservation: 1004096, blocked: false,
      http402Continuation: { authorizationRef: f.authorization.authorizationRef, acknowledgedRequestIds: ["old-402"], blockedBatchIds: ["old-deepseek"] } })
    expect(f.owner.snapshot().requests[1]).toMatchObject({ status: "unknown", settlement: { usage: null, reason: "http_402" } })
    expect(() => f.owner.registerBatch(grant("unlisted"))).toThrow()
    expect(() => f.owner.registerBatch({ ...f.batches[0]!, manifestSha256: "f".repeat(64) })).toThrow()
    f.owner.close()
    const reopened = BudgetOwner.open(f.directory, options())
    try {
      reopened.registerBatch(f.batches[0]!); reopened.assertBatchReady("qwen")
      reopened.reserve(request("qwen-known", f.batches[0]!)); reopened.settle("qwen-known", known)
      expect(reopened.snapshot()).toMatchObject({ knownSpent: 36636, outstandingReservation: 1004096, blocked: false })
      expect(() => reopened.assertBatchReady("old-deepseek")).toThrow()
    } finally { reopened.close() }
  } finally { f.owner.close() }
})

test("许可批次遇402止该批次，下一家可继续；timeout未知仍使所有批次全停", () => {
  const f = fixture()
  try {
    f.owner.authorizeHttp402Continuation(f.authorization)
    const [qwen, kimi, minimax] = f.batches as [BatchGrant, BatchGrant, BatchGrant]
    f.owner.registerBatch(qwen); f.owner.reserve(request("qwen-402", qwen)); f.owner.settle("qwen-402", { outcome: "unknown", reason: "http_402" })
    expect(f.owner.snapshot()).toMatchObject({ blocked: false, knownSpent: 18318, outstandingReservation: 2008192,
      http402Continuation: { acknowledgedRequestIds: ["old-402", "qwen-402"], blockedBatchIds: ["old-deepseek", "qwen"] } })
    expect(() => f.owner.assertBatchReady(qwen.batchId)).toThrow()
    expect(() => f.owner.reserve(request("retry-qwen", qwen))).toThrow()
    expect(() => f.owner.registerBatch(qwen)).toThrow()
    f.owner.registerBatch(kimi); f.owner.reserve(request("kimi-known", kimi)); f.owner.settle("kimi-known", known)
    f.owner.registerBatch(minimax); f.owner.reserve(request("minimax-timeout", minimax)); f.owner.settle("minimax-timeout", { outcome: "unknown", reason: "stream_timeout" })
    expect(f.owner.snapshot()).toMatchObject({ blocked: true, blockedReasons: ["unknown_usage"], knownSpent: 36636, outstandingReservation: 3012288 })
    expect(f.owner.snapshot().http402Continuation!.acknowledgedRequestIds).not.toContain("minimax-timeout")
    expect(() => f.owner.assertBatchReady(kimi.batchId)).toThrow()
    f.owner.close(); const reopened = BudgetOwner.open(f.directory, options())
    try { expect(reopened.snapshot().blocked).toBe(true); expect(() => reopened.reserve(request("later", kimi))).toThrow() } finally { reopened.close() }
  } finally { f.owner.close() }
})

test("未授权时402仍全停且快照不新增许可字段", () => {
  const f = fixture()
  try {
    expect(f.owner.snapshot()).not.toHaveProperty("http402Continuation")
    expect(f.owner.snapshot().blocked).toBe(true)
    expect(() => f.owner.registerBatch(f.batches[0]!)).toThrow()
  } finally { f.owner.close() }
})

test("坏许可、重复许可及有限mode均先拒且账本字节不改", () => {
  for (const mode of ["empty", "known", "missing", "duplicate-seed", "duplicate-batch", "too-many", "bad-grant", "seed-batch", "seed-route", "duplicate-route", "finite", "non402", "other-halt"] as const) {
    const f = fixture(mode === "non402" ? "stream_failed" : "http_402", mode === "finite" ? 10000000 : null)
    try {
      const value: any = structuredClone(f.authorization)
      if (mode === "empty") value.requestIds = []
      if (mode === "known") value.requestIds = ["known"]
      if (mode === "missing") value.requestIds = ["not-reserved"]
      if (mode === "duplicate-seed") value.requestIds.push("old-402")
      if (mode === "duplicate-batch") value.batches.push(value.batches[0])
      if (mode === "too-many") value.batches.push(grant("fourth"))
      if (mode === "bad-grant") value.batches[0].maxRequests = 0
      if (mode === "seed-batch") value.batches[0] = f.old
      if (mode === "seed-route") value.batches[0].model = f.old.model
      if (mode === "duplicate-route") value.batches[1].model = value.batches[0].model
      if (mode === "other-halt") expect(() => f.owner.settle("known", { outcome: "completed", rawUsage: { prompt_tokens: 1, completion_tokens: 1 } })).toThrow()
      const before = readFileSync(f.ledger)
      expect(() => f.owner.authorizeHttp402Continuation(value)).toThrow()
      expect(readFileSync(f.ledger)).toEqual(before)
    } finally { f.owner.close() }
  }
  const f = fixture()
  try {
    f.owner.authorizeHttp402Continuation(f.authorization); const before = readFileSync(f.ledger)
    expect(() => f.owner.authorizeHttp402Continuation(f.authorization)).toThrow()
    expect(() => f.owner.authorizeHttp402Continuation({ ...f.authorization, authorizationRef: "changed" })).toThrow()
    expect(readFileSync(f.ledger)).toEqual(before)
    const view = f.owner.snapshot(); view.http402Continuation!.batches[0]!.model = "mutated"
    expect(f.owner.snapshot().http402Continuation!.batches[0]!.model).toBe("Qwen-synthetic")
  } finally { f.owner.close() }
})

test("授权不能覆盖写失败、原授予冲突或后续结算冲突", () => {
  for (const mode of ["grant-conflict", "settlement-conflict", "write-failed"] as const) {
    const f = fixture()
    try {
      f.owner.authorizeHttp402Continuation(f.authorization)
      const qwen = f.batches[0]!; f.owner.registerBatch(qwen)
      if (mode === "grant-conflict") {
        expect(() => f.owner.registerBatch({ ...qwen, manifestSha256: "f".repeat(64) })).toThrow()
        // Scope errors refuse the operation without replacing the approved grant.
        expect(f.owner.snapshot().batches.find(g => g.batchId === "qwen")!.manifestSha256).toBe(qwen.manifestSha256)
      } else {
        f.owner.reserve(request("qwen", qwen))
        if (mode === "write-failed") writeFileSync(f.ledger, readFileSync(f.ledger, "utf8") + "tampered\n")
        else f.owner.settle("qwen", known)
        expect(() => f.owner.settle("qwen", mode === "write-failed" ? known : { outcome: "completed", rawUsage: { prompt_tokens: 1, completion_tokens: 1 } })).toThrow()
        expect(f.owner.snapshot().blocked).toBe(true)
        expect(() => f.owner.registerBatch(f.batches[1]!)).toThrow()
      }
    } finally { f.owner.close() }
  }
})

test("402种子之外仍有pending时不得授权，调用者输入变化不能扩大许可", () => {
  const directory = mkdtempSync(path.join(ROOT, ".cache/http402-pending-")), file = path.join(directory, "ledger.jsonl")
  BudgetOwner.create(directory, { ownerId, limit: null })
  const owner = BudgetOwner.open(directory, options()), old = grant("old")
  try {
    owner.registerBatch(old); owner.reserve(request("seed", old)); owner.reserve(request("pending", old))
    owner.settle("seed", { outcome: "unknown", reason: "http_402" })
    const before = readFileSync(file)
    expect(() => owner.authorizeHttp402Continuation({ authorizationRef: "synthetic", requestIds: ["seed"], batches: [grant("next")] })).toThrow()
    expect(readFileSync(file)).toEqual(before)
  } finally { owner.close() }
  const f = fixture()
  try {
    f.owner.authorizeHttp402Continuation(f.authorization)
    f.authorization.batches[0]!.model = "mutated-after-authorize"
    f.authorization.requestIds.push("future-unknown")
    expect(f.owner.snapshot().http402Continuation).toMatchObject({ requestIds: ["old-402"], batches: [{ ...grant("qwen", "Qwen-synthetic") }, f.batches[1]!, f.batches[2]!] })
    expect(() => f.owner.registerBatch(f.authorization.batches[0]!)).toThrow()
  } finally { f.owner.close() }
})

for (const phase of ["before", "after"] as const) test(`显式同名halt硬停在授权${phase}仍不可被402豁免`, () => {
  const f = fixture()
  if (phase === "after") f.owner.authorizeHttp402Continuation(f.authorization)
  f.owner.close()
  const last = JSON.parse(readFileSync(f.ledger, "utf8").trim().split("\n").at(-1)!)
  appendFileSync(f.ledger, JSON.stringify({ schema: "killstata_experiment_budget", version: 2, seq: last.seq + 1, at: Date.now(), kind: "halt", reason: "unknown_usage" }) + "\n")
  const before = readFileSync(f.ledger), reopened = BudgetOwner.open(f.directory, options())
  try {
    expect(reopened.snapshot().blocked).toBe(true)
    if (phase === "before") expect(() => reopened.authorizeHttp402Continuation(f.authorization)).toThrow()
    expect(() => reopened.registerBatch(f.batches[0]!)).toThrow()
    expect(readFileSync(f.ledger)).toEqual(before)
  } finally { reopened.close() }
})
