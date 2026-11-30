import { expect, test } from "bun:test"
import { appendFileSync, closeSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { BudgetOwner, type BatchGrant } from "./budget"

const ROOT = path.resolve(import.meta.dir, "../.."), ownerId = "synthetic-readmission-owner"
const options = (expectedLimit: number | null = null) => ({ expectedOwnerId: ownerId, expectedLimit })
const grant = (batchId: string, model = batchId, manifestSha256 = "a".repeat(64)): BatchGrant => ({ batchId, model, manifestSha256, approvalRef: "synthetic-approved-" + batchId, endpointId: "synthetic-endpoint", maxRequests: 3, maxInputBytes: 1000, maxOutputTokens: 32, reservationTokens: 1004096 })
const request = (requestId: string, g: BatchGrant) => ({ requestId, batchId: g.batchId, experimentId: "synthetic-experiment", role: "primary", model: g.model, endpointId: g.endpointId, inputBytes: 100, maxOutputTokens: 32 })
const known = { outcome: "completed" as const, rawUsage: { prompt_tokens: 18317, completion_tokens: 1, total_tokens: 18318 } }
function fixture() {
  const directory = mkdtempSync(path.join(ROOT, ".cache/readmission-budget-"))
  BudgetOwner.create(directory, { ownerId, limit: null })
  const owner = BudgetOwner.open(directory, options()), old = grant("old-deepseek")
  owner.registerBatch(old); owner.reserve(request("known", old)); owner.settle("known", known)
  owner.reserve(request("old-402", old)); owner.settle("old-402", { outcome: "unknown", reason: "http_402" })
  const batches = [grant("qwen"), grant("kimi", "kimi", "b".repeat(64)), grant("minimax", "minimax", "c".repeat(64))]
  owner.authorizeHttp402Continuation({ authorizationRef: "synthetic-old-continuation", requestIds: ["old-402"], batches })
  for (const batch of batches) {
    owner.registerBatch(batch); owner.reserve(request(batch.batchId + "-402", batch)); owner.settle(batch.batchId + "-402", { outcome: "unknown", reason: "http_402" })
  }
  const batch = grant("official-deepseek-synthetic", "deepseek-flash", "d".repeat(64)), ledger = path.join(directory, "ledger.jsonl")
  const authorization = { authorizationRef: "synthetic-human-readmission-1", ownerId, expectedSeq: owner.snapshot().seq, unknownRequests: owner.snapshot().requests.filter(r => r.status === "unknown"), batch }
  return { directory, owner, batches, batch, ledger, authorization }
}

test("已用旧402例外不放行新批次；精确人工新准入仅追加并保留四项未知预留", () => {
  const f = fixture(), before = readFileSync(f.ledger)
  try {
    expect(() => f.owner.registerBatch(f.batch)).toThrow("Batch is outside the finite HTTP402 continuation")
    expect(readFileSync(f.ledger)).toEqual(before)
    ;(f.owner as any).authorizeHttp402Readmission?.(f.authorization)
    f.owner.registerBatch(f.batch)
    f.owner.assertBatchReady(f.batch.batchId)
    expect(f.owner.snapshot()).toMatchObject({ ownerId, limit: null, knownSpent: 18318, outstandingReservation: 4016384, requestCount: 5, blocked: false })
    expect(readFileSync(f.ledger).subarray(0, before.length)).toEqual(before)
  } finally { f.owner.close() }
})

const authorize = (owner: BudgetOwner, value: unknown) => (owner as any).authorizeHttp402Readmission(value)
function currentAuthorization(owner: BudgetOwner, batch: BatchGrant, authorizationRef = "synthetic-human-readmission-2") {
  const view = owner.snapshot()
  return { authorizationRef, ownerId: view.ownerId, expectedSeq: view.seq, unknownRequests: view.requests.filter(r => r.status === "unknown"), batch }
}
function single(reason = "http_402", limit: number | null = null, pending = false) {
  const directory = mkdtempSync(path.join(ROOT, ".cache/readmission-single-")), ledger = path.join(directory, "ledger.jsonl")
  BudgetOwner.create(directory, { ownerId, limit })
  const owner = BudgetOwner.open(directory, options(limit)), old = { ...grant("old"), reservationTokens: 100 }, batch = { ...grant("next"), reservationTokens: 80 }
  owner.registerBatch(old); owner.reserve(request("seed", old))
  if (pending) owner.reserve(request("pending", old))
  owner.settle("seed", { outcome: "unknown", reason })
  return { directory, owner, old, batch, ledger, authorization: currentAuthorization(owner, batch) }
}

function errorCode(operation: () => unknown) { try { operation() } catch (e) { return (e as { code?: string }).code } throw Error("Expected budget refusal") }

test("新人工事件重开可读且只允许单一活动批次；新批次不能借旧引用与旧hash", () => {
  const f = fixture(), oldUnknown = f.owner.snapshot().requests.filter(r => r.status === "unknown")
  try {
    authorize(f.owner, f.authorization); f.owner.registerBatch(f.batch)
    f.owner.reserve(request("new-known", f.batch)); f.owner.settle("new-known", known)
    const second = grant("official-second", "deepseek-flash", "e".repeat(64)), before = readFileSync(f.ledger)
    expect(errorCode(() => f.owner.registerBatch(second))).toBe("BATCH_SCOPE")
    expect(errorCode(() => authorize(f.owner, currentAuthorization(f.owner, second, f.authorization.authorizationRef)))).toBe("INVALID_INPUT")
    expect(errorCode(() => authorize(f.owner, currentAuthorization(f.owner, second, "synthetic-old-continuation")))).toBe("INVALID_INPUT")
    expect(readFileSync(f.ledger)).toEqual(before)
    const auth = currentAuthorization(f.owner, second)
    authorize(f.owner, auth); f.owner.registerBatch(second)
    expect(errorCode(() => f.owner.assertBatchReady(f.batch.batchId))).toBe("BATCH_SCOPE")
    expect(errorCode(() => f.owner.registerBatch({ ...second, manifestSha256: f.batch.manifestSha256 }))).toBe("BATCH_SCOPE")
    expect(f.owner.snapshot().requests.filter(r => r.status === "unknown")).toEqual(oldUnknown)
    f.owner.close()
    const bytes = readFileSync(f.ledger), reopened = BudgetOwner.open(f.directory, options())
    try {
      reopened.assertBatchReady(second.batchId)
      expect(reopened.snapshot()).toMatchObject({ limit: null, knownSpent: 36636, outstandingReservation: 4016384, blocked: false })
      expect(errorCode(() => reopened.assertBatchReady(f.batch.batchId))).toBe("BATCH_SCOPE")
      expect(readFileSync(f.ledger)).toEqual(bytes)
      expect((reopened.snapshot() as any).http402Readmissions).toHaveLength(2)
      const rows = bytes.toString().trim().split("\n").map(v => JSON.parse(v))
      expect(rows.filter(r => r.kind === "http402_readmit").map(r => r.authorizationRef)).toEqual([f.authorization.authorizationRef, auth.authorizationRef])
      expect(rows.every((r, index) => r.seq === index && r.version === 2)).toBe(true)
    } finally { reopened.close() }
  } finally { f.owner.close() }
})

test("伪owner/序列/旧unknown快照/非完整scope/复用旧batch先拒且字节不改", () => {
  const f = fixture()
  try {
    const mutations: [string, (v: any) => void][] = [
      ["owner", v => v.ownerId = "other-owner"], ["seq", v => v.expectedSeq--],
      ["empty-ref", v => v.authorizationRef = " "], ["old-ref", v => v.authorizationRef = "synthetic-old-continuation"],
      ["missing-unknown", v => v.unknownRequests.pop()], ["null-unknown", v => v.unknownRequests[0] = null], ["null-settlement", v => v.unknownRequests[0].settlement = null], ["duplicate-unknown", v => v.unknownRequests.push(v.unknownRequests[0])],
      ["known-as-unknown", v => v.unknownRequests.push(f.owner.snapshot().requests[0])], ["empty-unknown", v => v.unknownRequests = []],
      ["reservation", v => v.unknownRequests[0].reservationTokens--], ["settlement-seq", v => v.unknownRequests[0].settlement.seq++],
      ["non402", v => v.unknownRequests[0].settlement.reason = "stream_failed"], ["usage-zero", v => v.unknownRequests[0].settlement.usage = 0],
      ["snapshot-extra", v => v.unknownRequests[0].scope = "all"], ["settlement-extra", v => v.unknownRequests[0].settlement.known = true],
      ["bad-hash", v => v.batch.manifestSha256 = "wrong"], ["missing-hash", v => delete v.batch.manifestSha256],
      ["missing-cap", v => delete v.batch.maxRequests], ["wide-cap", v => v.batch.maxRequests = Number.MAX_SAFE_INTEGER + 1],
      ["batch-extra", v => v.batch.futureBatches = true], ["top-extra", v => v.futureBatches = true],
      ["old-batch", v => v.batch = f.batches[0]],
    ]
    for (const [name, mutate] of mutations) {
      const value = structuredClone(f.authorization); mutate(value)
      const before = readFileSync(f.ledger)
      expect(errorCode(() => authorize(f.owner, value)), name).toBe("INVALID_INPUT")
      expect(readFileSync(f.ledger), name).toEqual(before)
    }
    authorize(f.owner, f.authorization)
    const before = readFileSync(f.ledger)
    expect(errorCode(() => authorize(f.owner, currentAuthorization(f.owner, f.batch, "another-ref")))).toBe("INVALID_INPUT")
    expect(errorCode(() => authorize(f.owner, f.authorization))).toBe("INVALID_INPUT")
    expect(readFileSync(f.ledger)).toEqual(before)
  } finally { f.owner.close() }
})

test("新grant精确绑定hash与各上限，重用旧proof不会扩大scope或重置计数", () => {
  const f = fixture()
  try {
    authorize(f.owner, f.authorization); f.owner.registerBatch(f.batch)
    for (const change of [{ manifestSha256: "f".repeat(64) }, { maxRequests: 4 }, { maxInputBytes: 1001 }, { maxOutputTokens: 33 }, { reservationTokens: 1004097 }, { approvalRef: "other-approval" }, { model: "other-model" }, { endpointId: "other-endpoint" }]) {
      const before = readFileSync(f.ledger)
      expect(errorCode(() => f.owner.registerBatch({ ...f.batch, ...change }))).toBe("BATCH_SCOPE")
      expect(readFileSync(f.ledger)).toEqual(before)
    }
    for (const change of [{ batchId: "unlisted" }, { model: "other-model" }, { endpointId: "other-endpoint" }, { inputBytes: 1001 }, { maxOutputTokens: 33 }]) {
      const before = readFileSync(f.ledger)
      expect(errorCode(() => f.owner.reserve({ ...request("bad-request", f.batch), ...change }))).toBe("BATCH_SCOPE")
      expect(readFileSync(f.ledger)).toEqual(before)
    }
    for (const id of ["new-1", "new-2", "new-3"]) { f.owner.reserve(request(id, f.batch)); f.owner.settle(id, known) }
    const before = readFileSync(f.ledger)
    f.owner.registerBatch(f.batch)
    expect(errorCode(() => f.owner.reserve(request("exhausted", f.batch)))).toBe("BATCH_SCOPE")
    expect(readFileSync(f.ledger)).toEqual(before)
    expect(f.owner.snapshot()).toMatchObject({ knownSpent: 73272, outstandingReservation: 4016384, blocked: false })
  } finally { f.owner.close() }
})

for (const reason of ["http_402", "stream_failed", "stream_timeout", "missing_or_invalid_usage"]) test(`新${reason}立即停排，旧授权不能覆盖新增unknown`, () => {
  const f = fixture()
  try {
    authorize(f.owner, f.authorization); f.owner.registerBatch(f.batch); f.owner.reserve(request("new-unknown", f.batch))
    f.owner.settle("new-unknown", { outcome: "unknown", reason })
    const before = readFileSync(f.ledger)
    expect(f.owner.snapshot()).toMatchObject({ blocked: true, knownSpent: 18318, outstandingReservation: 5020480, blockedReasons: ["unknown_usage"] })
    expect(errorCode(() => f.owner.reserve(request("forbidden", f.batch)))).toBe("HALTED")
    const next = grant("next-after-failure", "deepseek-flash", "e".repeat(64))
    expect(errorCode(() => f.owner.registerBatch(next))).toBe("HALTED")
    expect(errorCode(() => authorize(f.owner, { ...f.authorization, batch: next, expectedSeq: f.owner.snapshot().seq, authorizationRef: "new-ref" }))).toBe("INVALID_INPUT")
    if (reason !== "http_402") expect(errorCode(() => authorize(f.owner, currentAuthorization(f.owner, next)))).toBe("INVALID_INPUT")
    expect(readFileSync(f.ledger)).toEqual(before)
    f.owner.close(); const reopened = BudgetOwner.open(f.directory, options())
    try { expect(reopened.snapshot().blocked).toBe(true); expect(errorCode(() => reopened.assertBatchReady(f.batch.batchId))).toBe("HALTED") } finally { reopened.close() }
  } finally { f.owner.close() }
})

test("新402后仅全新人工引用与全新batch及更新后完整快照可再次准入", () => {
  const f = fixture()
  try {
    authorize(f.owner, f.authorization); f.owner.registerBatch(f.batch); f.owner.reserve(request("new-402", f.batch)); f.owner.settle("new-402", { outcome: "unknown", reason: "http_402" })
    expect(f.owner.snapshot().blocked).toBe(true)
    const next = grant("after-new-402", "deepseek-flash", "e".repeat(64))
    authorize(f.owner, currentAuthorization(f.owner, next)); f.owner.registerBatch(next); f.owner.assertBatchReady(next.batchId)
    expect(f.owner.snapshot()).toMatchObject({ blocked: false, knownSpent: 18318, outstandingReservation: 5020480 })
    expect(errorCode(() => f.owner.assertBatchReady(f.batch.batchId))).toBe("BATCH_SCOPE")
  } finally { f.owner.close() }
})

test("pending、其它unknown与硬halt不可人工豁免；无新授权时普通准入仍严格", () => {
  for (const mode of ["pending", "non402", "hardhalt"] as const) {
    const f = single(mode === "non402" ? "stream_failed" : "http_402", null, mode === "pending")
    try {
      if (mode === "hardhalt") expect(errorCode(() => f.owner.settle("unreserved", { outcome: "unknown" }))).toBe("UNKNOWN_REQUEST")
      const before = readFileSync(f.ledger)
      expect(errorCode(() => authorize(f.owner, currentAuthorization(f.owner, f.batch))), mode).toBe("INVALID_INPUT")
      expect(errorCode(() => f.owner.registerBatch(f.batch)), mode).toBe("HALTED")
      expect(readFileSync(f.ledger), mode).toEqual(before)
    } finally { f.owner.close() }
  }
})

for (const limit of [150, 300]) test(`finite limit${limit}与旧unknown预留原值保留，原额度校验继续生效`, () => {
  const f = single("http_402", limit), before = readFileSync(f.ledger)
  try {
    authorize(f.owner, f.authorization); f.owner.registerBatch(f.batch)
    expect(f.owner.snapshot()).toMatchObject({ limit, knownSpent: 0, outstandingReservation: 100, availableTokens: limit - 100, blocked: false })
    if (limit === 150) {
      const bytes = readFileSync(f.ledger)
      expect(errorCode(() => f.owner.reserve(request("too-large", f.batch)))).toBe("LIMIT_EXCEEDED")
      expect(readFileSync(f.ledger)).toEqual(bytes)
    } else { f.owner.reserve(request("fits", f.batch)); f.owner.settle("fits", { outcome: "completed", rawUsage: { prompt_tokens: 10, completion_tokens: 4 } }) }
    expect(readFileSync(f.ledger).subarray(0, before.length)).toEqual(before)
    expect(f.owner.snapshot().outstandingReservation).toBe(100)
    f.owner.close(); const reopened = BudgetOwner.open(f.directory, options(limit))
    try { expect(reopened.snapshot()).toMatchObject({ limit, outstandingReservation: 100, blocked: false }); expect(readFileSync(f.ledger, "utf8").trim().split("\n").every(r => JSON.parse(r).version === 1)).toBe(true) } finally { reopened.close() }
  } finally { f.owner.close() }
})

test("写失败或外改账本不写入授权，原账保留并停排", () => {
  for (const mode of ["closed-fd", "external-change"] as const) {
    const f = fixture()
    try {
      if (mode === "closed-fd") closeSync((f.owner as any).fd)
      else appendFileSync(f.ledger, "tampered\n")
      const before = readFileSync(f.ledger)
      expect(errorCode(() => authorize(f.owner, f.authorization))).toBe("WRITE_FAILED")
      expect(readFileSync(f.ledger)).toEqual(before)
      expect(f.owner.snapshot().blocked).toBe(true)
      expect(errorCode(() => f.owner.registerBatch(f.batch))).toBe("WRITE_FAILED")
      expect((f.owner.snapshot() as any).http402Readmissions).toBeUndefined()
    } finally { f.owner.close() }
  }
})

test("人工输入和快照副本不能篡改准入，字段顺序不影响完整快照匹配", () => {
  const f = fixture()
  try {
    const raw = structuredClone(f.authorization)
    raw.unknownRequests.reverse()
    raw.unknownRequests = raw.unknownRequests.map(r => Object.fromEntries(Object.entries({ ...r, settlement: Object.fromEntries(Object.entries(r.settlement!).reverse()) }).reverse()) as any)
    authorize(f.owner, raw)
    raw.batch.maxRequests = 999; raw.unknownRequests[0]!.reservationTokens = 0
    const view: any = f.owner.snapshot(); view.http402Readmissions[0].batch.maxRequests = 1000
    expect((f.owner.snapshot() as any).http402Readmissions[0]).toMatchObject({ batch: { maxRequests: 3 } })
    f.owner.registerBatch(f.batch)
    expect(errorCode(() => f.owner.authorizeHttp402Continuation({ authorizationRef: "late-old-api", requestIds: f.authorization.unknownRequests.map(r => r.requestId), batches: [grant("extra")] }))).toBe("INVALID_INPUT")
  } finally { f.owner.close() }
})

for (const mode of ["owner", "seq", "snapshot", "grant-hash"]) test(`重放拒改坏新事件${mode}且不修剪旧字节`, () => {
  const f = fixture()
  authorize(f.owner, f.authorization); f.owner.registerBatch(f.batch); f.owner.close()
  const rows = readFileSync(f.ledger, "utf8").trim().split("\n").map(v => JSON.parse(v)), row = rows.find(r => r.kind === "http402_readmit")
  if (mode === "owner") row.ownerId = "wrong-owner"
  if (mode === "seq") row.expectedSeq--
  if (mode === "snapshot") row.unknownRequests.pop()
  if (mode === "grant-hash") row.batch.manifestSha256 = "f".repeat(64)
  const changed = rows.map(r => JSON.stringify(r)).join("\n") + "\n"; writeFileSync(f.ledger, changed)
  expect(() => BudgetOwner.open(f.directory, options())).toThrow()
  expect(readFileSync(f.ledger, "utf8")).toBe(changed)
})
