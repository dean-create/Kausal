import { expect, test } from "bun:test"
import { closeSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { BudgetOwner, type BatchGrant, type Http402UnknownSnapshot, type HttpErrorReadmissionAuthorization } from "./budget"

const ROOT = path.resolve(import.meta.dir, "../.."), ownerId = "synthetic-http-error-readmission"
const options = (expectedLimit: number | null = null) => ({ expectedOwnerId: ownerId, expectedLimit })
const grant = (batchId: string, reservationTokens = 1004096): BatchGrant => ({ batchId, manifestSha256: "a".repeat(64), approvalRef: "approved-" + batchId, model: "model-" + batchId,
  endpointId: "synthetic-endpoint", maxRequests: 3, maxInputBytes: 1000, maxOutputTokens: 32, reservationTokens })
const request = (requestId: string, g: BatchGrant) => ({ requestId, batchId: g.batchId, experimentId: "synthetic-experiment", role: "primary", model: g.model, endpointId: g.endpointId, inputBytes: 100, maxOutputTokens: 32 })
const known = { outcome: "completed" as const, rawUsage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }
const unknowns = (owner: BudgetOwner) => owner.snapshot().requests.filter(r => r.status === "unknown") as Http402UnknownSnapshot[]
const authorization = (owner: BudgetOwner, batch: BatchGrant): HttpErrorReadmissionAuthorization => ({ authorizationRef: batch.approvalRef, ownerId, expectedSeq: owner.snapshot().seq, unknownRequests: unknowns(owner), batch })
function fresh(limit: number | null = null) {
  mkdirSync(path.join(ROOT, ".cache"), { recursive: true })
  const directory = mkdtempSync(path.join(ROOT, ".cache/http-error-owner-")); BudgetOwner.create(directory, { ownerId, limit })
  return { directory, ledger: path.join(directory, "ledger.jsonl"), owner: BudgetOwner.open(directory, options(limit)) }
}
function mixed(lastReason = "http_401") {
  const f = fresh(), old = grant("seed"), oldBatches = ["qwen", "kimi", "minimax"].map(n => grant(n))
  f.owner.registerBatch(old); f.owner.reserve(request("known", old)); f.owner.settle("known", known)
  f.owner.reserve(request("seed", old)); f.owner.settle("seed", { outcome: "unknown", reason: "http_402" })
  f.owner.authorizeHttp402Continuation({ authorizationRef: "old-continuation", requestIds: ["seed"], batches: oldBatches })
  for (const g of oldBatches) { f.owner.registerBatch(g); f.owner.reserve(request(g.batchId, g)); f.owner.settle(g.batchId, { outcome: "unknown", reason: "http_402" }) }
  const last = grant("glm"); f.owner.authorizeHttp402Readmission(authorization(f.owner, last)); f.owner.registerBatch(last)
  f.owner.reserve(request("glm", last)); f.owner.settle("glm", { outcome: "unknown", reason: lastReason })
  const batch = grant("new-official"); return { ...f, batch, auth: authorization(f.owner, batch) }
}
function code(fn: () => unknown) { try { fn() } catch (error) { return (error as { code?: string }).code } throw Error("Expected refusal") }

test("精确混合五项HTTP错误准入保原账，单批known结算与冷重放保全部预留", () => {
  const f = mixed(), before = readFileSync(f.ledger), old = unknowns(f.owner)
  try {
    expect(typeof f.owner.authorizeHttpErrorReadmission).toBe("function")
    expect(code(() => f.owner.authorizeHttp402Readmission(f.auth))).toBe("INVALID_INPUT")
    const supplied = structuredClone(f.auth); supplied.unknownRequests.reverse()
    supplied.unknownRequests = supplied.unknownRequests.map(r => Object.fromEntries(Object.entries({ ...r, settlement: Object.fromEntries(Object.entries(r.settlement).reverse()) }).reverse()) as Http402UnknownSnapshot)
    f.owner.authorizeHttpErrorReadmission(supplied); supplied.batch.maxRequests = 999; supplied.unknownRequests[0]!.reservationTokens = 0
    f.owner.registerBatch(f.batch); f.owner.assertBatchReady(f.batch.batchId)
    expect(f.owner.snapshot()).toMatchObject({ knownSpent: 14, outstandingReservation: 5020480, blocked: false, requestCount: 6 })
    expect(unknowns(f.owner)).toEqual(old); expect(readFileSync(f.ledger).subarray(0, before.length)).toEqual(before)
    const row = readFileSync(f.ledger, "utf8").trim().split("\n").map(v => JSON.parse(v)).find(r => r.kind === "http_error_readmit")
    expect(Object.keys(row).sort()).toEqual("schema version seq at kind authorizationRef ownerId expectedSeq unknownRequests batch".split(" ").sort())
    expect(row.seq).toBe(f.auth.expectedSeq + 1); expect(row.unknownRequests).toEqual(old)
    f.owner.reserve(request("new-known", f.batch)); f.owner.settle("new-known", known)
    const view = f.owner.snapshot(); view.httpErrorReadmissions![0]!.batch.maxRequests = 900
    expect(f.owner.snapshot().httpErrorReadmissions![0]!.batch.maxRequests).toBe(3)
    f.owner.close(); const bytes = readFileSync(f.ledger), reopened = BudgetOwner.open(f.directory, options())
    try {
      reopened.assertBatchReady(f.batch.batchId); expect(code(() => reopened.assertBatchReady("glm"))).toBe("BATCH_SCOPE")
      expect(reopened.snapshot()).toMatchObject({ knownSpent: 28, outstandingReservation: 5020480, blocked: false })
      expect(unknowns(reopened)).toEqual(old); expect(readFileSync(f.ledger)).toEqual(bytes)
    } finally { reopened.close() }
  } finally { f.owner.close() }
})

test("篡改完整unknown或授权闭字段真拒，不能把401改402或借旧引用", () => {
  const f = mixed()
  try {
    const mutations: [string, (v: any) => void][] = [
      ["owner", v => v.ownerId = "other"], ["seq", v => v.expectedSeq--], ["old-ref", v => v.authorizationRef = "old-continuation"],
      ["ref-mismatch", v => v.authorizationRef = "other-reference"], ["missing", v => v.unknownRequests.pop()], ["duplicate", v => v.unknownRequests.push(v.unknownRequests[0])],
      ["null", v => v.unknownRequests[0] = null], ["settlement-null", v => v.unknownRequests[0].settlement = null],
      ["reason401", v => v.unknownRequests[4].settlement.reason = "http_402"], ["reason-other", v => v.unknownRequests[0].settlement.reason = "stream_timeout"],
      ["usage", v => v.unknownRequests[0].settlement.usage = 0], ["settlement-seq", v => v.unknownRequests[0].settlement.seq++],
      ["outcome", v => v.unknownRequests[0].settlement.outcome = "completed"], ["extra-settlement", v => v.unknownRequests[0].settlement.known = true],
      ["extra-unknown", v => v.unknownRequests[0].scope = "all"], ["extra-auth", v => v.futureBatches = true], ["extra-grant", v => v.batch.extra = true],
      ["bad-grant", v => v.batch.maxOutputTokens = v.batch.reservationTokens + 1], ["old-batch", v => { v.batch = grant("glm"); v.authorizationRef = v.batch.approvalRef }],
    ]
    for (const field of "requestId batchId experimentId role model endpointId inputBytes maxOutputTokens reservationTokens seq status".split(" ")) mutations.push([field, v => v.unknownRequests[0][field] = typeof v.unknownRequests[0][field] === "number" ? v.unknownRequests[0][field] + 1 : "changed"])
    for (const [name, mutate] of mutations) {
      const raw = structuredClone(f.auth); mutate(raw); const before = readFileSync(f.ledger)
      expect(code(() => f.owner.authorizeHttpErrorReadmission(raw)), name).toBe("INVALID_INPUT"); expect(readFileSync(f.ledger), name).toEqual(before)
    }
    f.owner.authorizeHttpErrorReadmission(f.auth); f.owner.registerBatch(f.batch)
    for (const change of [{ manifestSha256: "f".repeat(64) }, { maxRequests: 4 }, { maxInputBytes: 1001 }, { maxOutputTokens: 33 }, { reservationTokens: 1004097 }, { approvalRef: "other" }, { model: "other" }, { endpointId: "other" }, { batchId: "other" }]) {
      const before = readFileSync(f.ledger); expect(code(() => f.owner.registerBatch({ ...f.batch, ...change }))).toBe("BATCH_SCOPE"); expect(readFileSync(f.ledger)).toEqual(before)
    }
  } finally { f.owner.close() }
})

test("跨两种readmit按apply顺序只保最后活动批次，未注册batch/ref也不能复用", () => {
  const f = mixed("http_402")
  try {
    f.owner.authorizeHttpErrorReadmission(f.auth)
    const reused = { ...f.auth, expectedSeq: f.owner.snapshot().seq, authorizationRef: "fresh-ref" }
    expect(code(() => f.owner.authorizeHttp402Readmission(reused))).toBe("INVALID_INPUT")
    const second = grant("second-old-api"), auth = authorization(f.owner, second)
    expect(code(() => f.owner.authorizeHttp402Readmission({ ...auth, authorizationRef: f.auth.authorizationRef }))).toBe("INVALID_INPUT")
    f.owner.registerBatch(f.batch); f.owner.authorizeHttp402Readmission(authorization(f.owner, second))
    f.owner.registerBatch(second); expect(code(() => f.owner.assertBatchReady(f.batch.batchId))).toBe("BATCH_SCOPE")
    const third = grant("third-unregistered-old-api"); f.owner.authorizeHttp402Readmission(authorization(f.owner, third))
    expect(code(() => f.owner.authorizeHttpErrorReadmission(authorization(f.owner, third)))).toBe("INVALID_INPUT")
    f.owner.close(); const reopened = BudgetOwner.open(f.directory, options())
    try { reopened.registerBatch(third); reopened.assertBatchReady(third.batchId); expect(code(() => reopened.assertBatchReady(second.batchId))).toBe("BATCH_SCOPE") } finally { reopened.close() }
  } finally { f.owner.close() }
  const single = fresh(), seed = grant("seed"), next = grant("single-new")
  try {
    single.owner.registerBatch(seed); single.owner.reserve(request("seed", seed)); single.owner.settle("seed", { outcome: "unknown", reason: "http_402" })
    single.owner.authorizeHttpErrorReadmission(authorization(single.owner, next))
    expect(code(() => single.owner.authorizeHttp402Continuation({ authorizationRef: "late-continuation", requestIds: ["seed"], batches: [grant("extra")] }))).toBe("INVALID_INPUT")
  } finally { single.owner.close() }
})

for (const reason of ["http_401", "http_402", "stream_timeout", "missing_or_invalid_usage"]) test(`新增${reason}立即停排，旧完整授权不可扩大覆盖`, () => {
  const f = mixed()
  try {
    f.owner.authorizeHttpErrorReadmission(f.auth); f.owner.registerBatch(f.batch); f.owner.reserve(request("new-unknown", f.batch)); f.owner.settle("new-unknown", { outcome: "unknown", reason })
    const before = readFileSync(f.ledger)
    expect(f.owner.snapshot()).toMatchObject({ blocked: true, knownSpent: 14, outstandingReservation: 6024576 })
    expect(code(() => f.owner.reserve(request("forbidden", f.batch)))).toBe("HALTED")
    expect(code(() => f.owner.registerBatch(grant("forbidden")))).toBe("HALTED")
    expect(code(() => f.owner.authorizeHttpErrorReadmission({ ...f.auth, expectedSeq: f.owner.snapshot().seq, batch: grant("fresh"), authorizationRef: "approved-fresh" }))).toBe("INVALID_INPUT")
    expect(readFileSync(f.ledger)).toEqual(before); f.owner.close(); const reopened = BudgetOwner.open(f.directory, options())
    try { expect(reopened.snapshot().blocked).toBe(true); expect(code(() => reopened.assertBatchReady(f.batch.batchId))).toBe("HALTED") } finally { reopened.close() }
  } finally { f.owner.close() }
})

test("pending/其它unknown/hard halt/写失败均不能豁免；pending恢复保原预留", () => {
  for (const mode of ["pending", "non-http", "hard", "write"] as const) {
    const f = fresh(), seed = grant("seed"), next = grant("next")
    try {
      f.owner.registerBatch(seed); f.owner.reserve(request("seed", seed)); if (mode === "pending") f.owner.reserve(request("pending", seed))
      f.owner.settle("seed", { outcome: "unknown", reason: mode === "non-http" ? "stream_timeout" : "http_401" })
      if (mode === "hard") expect(code(() => f.owner.settle("unreserved", { outcome: "unknown" }))).toBe("UNKNOWN_REQUEST")
      if (mode === "write") closeSync((f.owner as any).fd)
      const before = readFileSync(f.ledger)
      expect(code(() => f.owner.authorizeHttpErrorReadmission(authorization(f.owner, next)))).toBe(mode === "write" ? "WRITE_FAILED" : "INVALID_INPUT")
      expect(readFileSync(f.ledger)).toEqual(before); expect(f.owner.snapshot().httpErrorReadmissions).toBeUndefined()
      if (mode === "pending") {
        f.owner.close(); const reopened = BudgetOwner.open(f.directory, options())
        try {
          expect(reopened.snapshot()).toMatchObject({ blocked: true, outstandingReservation: 2008192 })
          expect(unknowns(reopened)[1]!.settlement.reason).toBe("recovered_pending")
          expect(code(() => reopened.authorizeHttpErrorReadmission(authorization(reopened, next)))).toBe("INVALID_INPUT")
          expect(readFileSync(f.ledger).subarray(0, before.length)).toEqual(before)
        } finally { reopened.close() }
      }
    } finally { f.owner.close() }
  }
})

test("新事件重放逐字段复核且闭字段，坏历史/断尾均原样保留", () => {
  for (const mode of ["owner", "seq", "unknown", "reason", "grant", "extra", "tail", "legacy-401"] as const) {
    const f = mixed(); f.owner.authorizeHttpErrorReadmission(f.auth); f.owner.registerBatch(f.batch); f.owner.close()
    const rows = readFileSync(f.ledger, "utf8").trim().split("\n").map(v => JSON.parse(v)), row = rows.find(r => r.kind === "http_error_readmit")
    if (mode === "owner") row.ownerId = "wrong-owner"
    if (mode === "seq") row.expectedSeq--
    if (mode === "unknown") row.unknownRequests.pop()
    if (mode === "reason") row.unknownRequests[4].settlement.reason = "http_402"
    if (mode === "grant") row.batch.manifestSha256 = "f".repeat(64)
    if (mode === "extra") row.extra = true
    if (mode === "legacy-401") rows.find(r => r.kind === "http402_readmit").unknownRequests[0].settlement.reason = "http_401"
    let changed = rows.map(r => JSON.stringify(r)).join("\n") + "\n"; if (mode === "tail") changed = changed.slice(0, -1)
    writeFileSync(f.ledger, changed); expect(() => BudgetOwner.open(f.directory, options())).toThrow(); expect(readFileSync(f.ledger, "utf8")).toBe(changed)
  }
})

test("有限额度仍保unknown预留且正常耗尽拒下个reserve，旧无新事件快照不增字段", () => {
  for (const limit of [150, 300]) {
    const f = fresh(limit), seed = grant("seed", 100), batch = grant("next", 80)
    try {
      f.owner.registerBatch(seed); f.owner.reserve(request("seed", seed)); f.owner.settle("seed", { outcome: "unknown", reason: "http_401" })
      expect(f.owner.snapshot().httpErrorReadmissions).toBeUndefined()
      f.owner.authorizeHttpErrorReadmission(authorization(f.owner, batch)); f.owner.registerBatch(batch)
      expect(f.owner.snapshot()).toMatchObject({ limit, outstandingReservation: 100, availableTokens: limit - 100 })
      if (limit === 150) expect(code(() => f.owner.reserve(request("new", batch)))).toBe("LIMIT_EXCEEDED")
      else { f.owner.reserve(request("new", batch)); f.owner.settle("new", known) }
      f.owner.close(); const reopened = BudgetOwner.open(f.directory, options(limit))
      try { reopened.assertBatchReady(batch.batchId); expect(reopened.snapshot().outstandingReservation).toBe(100); expect(readFileSync(f.ledger, "utf8").trim().split("\n").every(r => JSON.parse(r).version === 1)).toBe(true) } finally { reopened.close() }
    } finally { f.owner.close() }
  }
})
