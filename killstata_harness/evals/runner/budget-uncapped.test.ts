import { expect, test } from "bun:test"
import { closeSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { BudgetOwner } from "./budget"

const ROOT = path.resolve(import.meta.dir, "../.."), ownerId = "synthetic-uncapped-owner"
const control = () => mkdtempSync(path.join(ROOT, ".cache/budget-uncapped-"))
const expected = (expectedLimit: number | null = null) => ({ expectedOwnerId: ownerId, expectedLimit })
const grant = (extra: object = {}) => ({ batchId: "batch-1", manifestSha256: "a".repeat(64), approvalRef: "synthetic-user-authorization", model: "fake-model", endpointId: "fake-loopback", maxRequests: 2, maxInputBytes: 1000, maxOutputTokens: 20, reservationTokens: 6_000_000, ...extra })
const request = (requestId = "r1", extra: object = {}) => ({ requestId, batchId: "batch-1", experimentId: "experiment-1", role: "primary", model: "fake-model", endpointId: "fake-loopback", inputBytes: 100, maxOutputTokens: 20, ...extra })
const known = (total = 6_000_000) => ({ outcome: "completed" as const, rawUsage: { prompt_tokens: total - 1, completion_tokens: 1, total_tokens: total } })
function fresh() { const dir = control(); BudgetOwner.create(dir, { ownerId, limit: null }); return { dir, owner: BudgetOwner.open(dir, expected()) } }
const ledger = (dir: string) => path.join(dir, "ledger.jsonl")

test("显式null用v2持久累计超过旧10M，同owner跨批次与重开不归零", () => {
  const { dir, owner } = fresh()
  owner.registerBatch(grant())
  for (const id of ["r1", "r2"]) { owner.reserve(request(id)); owner.settle(id, known()) }
  expect(owner.snapshot()).toMatchObject({ limit: null, knownSpent: 12_000_000, availableTokens: null, outstandingReservation: 0, blocked: false })
  expect(() => owner.reserve(request("over-count"))).toThrow()
  const before = readFileSync(ledger(dir), "utf8"); owner.settle("r2", known()); expect(readFileSync(ledger(dir), "utf8")).toBe(before)
  owner.close()
  const reopened = BudgetOwner.open(dir, expected())
  try {
    reopened.registerBatch(grant({ batchId: "batch-2" })); reopened.reserve(request("r3", { batchId: "batch-2", experimentId: "experiment-2" })); reopened.settle("r3", known())
    expect(reopened.snapshot()).toMatchObject({ knownSpent: 18_000_000, requestCount: 3, blocked: false })
    expect(reopened.snapshot().batches.map((b) => b.usedRequests)).toEqual([2, 1])
    expect(readFileSync(ledger(dir), "utf8").trim().split("\n").every((line) => JSON.parse(line).version === 2)).toBe(true)
  } finally { reopened.close() }
})

test("null pending重开转unknown保预留，并拒同owner新批次；重复unknown幂等", () => {
  const { dir, owner } = fresh(); owner.registerBatch(grant()); owner.reserve(request()); owner.close()
  const reopened = BudgetOwner.open(dir, expected())
  try {
    expect(reopened.snapshot()).toMatchObject({ knownSpent: 0, outstandingReservation: 6_000_000, availableTokens: null, blocked: true, blockedReasons: ["unknown_usage"] })
    const before = readFileSync(ledger(dir), "utf8")
    reopened.settle("r1", { outcome: "unknown", reason: "recovered_pending" })
    expect(readFileSync(ledger(dir), "utf8")).toBe(before)
    expect(() => reopened.registerBatch(grant({ batchId: "new-batch" }))).toThrow()
    expect(() => reopened.reserve(request("new", { experimentId: "new-experiment" }))).toThrow()
  } finally { reopened.close() }
})

test("null仍校验范围/重复request，并持久阻断冲突usage及超预留", () => {
  for (const mode of ["conflict", "over-reservation"] as const) {
    const { dir, owner } = fresh(); owner.registerBatch(grant())
    for (const extra of [{ batchId: "other" }, { model: "other" }, { endpointId: "other" }, { inputBytes: 1001 }, { maxOutputTokens: 21 }]) expect(() => owner.reserve(request("bad", extra))).toThrow()
    owner.reserve(request()); expect(() => owner.reserve(request())).toThrow()
    owner.settle("r1", known(mode === "conflict" ? 100 : 6_000_001))
    if (mode === "conflict") expect(() => owner.settle("r1", known(101))).toThrow()
    expect(owner.snapshot()).toMatchObject({ knownSpent: mode === "conflict" ? 100 : 6_000_001, outstandingReservation: 0, blocked: true })
    owner.close(); const reopened = BudgetOwner.open(dir, expected())
    try { expect(reopened.snapshot().blocked).toBe(true); expect(() => reopened.reserve(request("next"))).toThrow() } finally { reopened.close() }
  }
})

test("仅null或正安全整数有效，缺省/undefined及坏limit不造文件或改旧账", () => {
  for (const limit of [undefined, NaN, Infinity, true, false, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "100"]) {
    const dir = control(); expect(() => BudgetOwner.create(dir, { ownerId, limit } as any)).toThrow()
    expect(() => BudgetOwner.create(dir, { ownerId } as any)).toThrow()
  }
  const { dir, owner } = fresh(); owner.close(); const before = readFileSync(ledger(dir), "utf8")
  for (const expectedLimit of [undefined, NaN, Infinity, true, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) expect(() => BudgetOwner.open(dir, { expectedOwnerId: ownerId, expectedLimit } as any)).toThrow()
  expect(() => BudgetOwner.open(dir, { expectedOwnerId: ownerId } as any)).toThrow()
  expect(readFileSync(ledger(dir), "utf8")).toBe(before)
})

test("v1有限/v2无总额跨mode、混record或未知version拒绝且保字节", () => {
  for (const limit of [1000, null]) {
    const dir = control(); BudgetOwner.create(dir, { ownerId, limit }); const before = readFileSync(ledger(dir), "utf8")
    expect(JSON.parse(before).version).toBe(limit === null ? 2 : 1)
    expect(() => BudgetOwner.open(dir, expected(limit === null ? 1000 : null))).toThrow()
    expect(readFileSync(ledger(dir), "utf8")).toBe(before)
  }
  for (const version of [1, 3]) {
    const { dir, owner } = fresh(); owner.registerBatch(grant()); owner.close()
    const rows = readFileSync(ledger(dir), "utf8").trim().split("\n").map((s) => JSON.parse(s)); rows[1].version = version
    const changed = rows.map((r) => JSON.stringify(r)).join("\n") + "\n"; writeFileSync(ledger(dir), changed)
    expect(() => BudgetOwner.open(dir, expected())).toThrow(); expect(readFileSync(ledger(dir), "utf8")).toBe(changed)
  }
  const { dir, owner } = fresh(); owner.close()
  const unknownHeader = readFileSync(ledger(dir), "utf8").replace('"version":2', '"version":3'); writeFileSync(ledger(dir), unknownHeader)
  expect(() => BudgetOwner.open(dir, expected())).toThrow(); expect(readFileSync(ledger(dir), "utf8")).toBe(unknownHeader)
})

test("null的安全整数表示范围仍有限，reserve溢出先拒且不舍入/追加", () => {
  const { dir, owner } = fresh()
  try {
    owner.registerBatch(grant({ reservationTokens: Number.MAX_SAFE_INTEGER })); owner.reserve(request())
    const before = readFileSync(ledger(dir), "utf8")
    expect(() => owner.reserve(request("overflow"))).toThrow()
    expect(readFileSync(ledger(dir), "utf8")).toBe(before)
    expect(owner.snapshot()).toMatchObject({ outstandingReservation: Number.MAX_SAFE_INTEGER, knownSpent: 0, requestCount: 1, blocked: false })
  } finally { owner.close() }
})

test("null累计known溢出降unknown保原已知账/预留，不伪造舍入usage", () => {
  const { dir, owner } = fresh()
  owner.registerBatch(grant({ reservationTokens: Number.MAX_SAFE_INTEGER - 1 })); owner.reserve(request()); owner.settle("r1", known(Number.MAX_SAFE_INTEGER - 2))
  owner.registerBatch(grant({ batchId: "small", maxOutputTokens: 1, reservationTokens: 1 })); owner.reserve(request("r2", { batchId: "small", maxOutputTokens: 1 }))
  expect(owner.settle("r2", known(4))).toMatchObject({ outcome: "unknown", usage: null })
  expect(owner.snapshot()).toMatchObject({ knownSpent: Number.MAX_SAFE_INTEGER - 2, outstandingReservation: 1, blocked: true })
  owner.close(); const reopened = BudgetOwner.open(dir, expected())
  try { expect(reopened.snapshot()).toMatchObject({ knownSpent: Number.MAX_SAFE_INTEGER - 2, outstandingReservation: 1, blocked: true }) } finally { reopened.close() }
})

test("null seq表示范围溢出在落盘前拒绝", () => {
  const { dir, owner } = fresh(); const before = readFileSync(ledger(dir), "utf8")
  try {
    (owner as unknown as { seq: number }).seq = Number.MAX_SAFE_INTEGER
    expect(() => owner.registerBatch(grant())).toThrow()
    expect(readFileSync(ledger(dir), "utf8")).toBe(before)
    expect(owner.snapshot().seq).toBe(Number.MAX_SAFE_INTEGER)
  } finally { owner.close() }
})

test("null写失败保原账且阻断后续reserve", () => {
  const { dir, owner } = fresh(); owner.registerBatch(grant()); const before = readFileSync(ledger(dir), "utf8")
  closeSync((owner as unknown as { fd: number }).fd)
  try {
    expect(() => owner.reserve(request())).toThrow(); expect(owner.snapshot().blocked).toBe(true)
    expect(() => owner.reserve(request("next"))).toThrow(); expect(readFileSync(ledger(dir), "utf8")).toBe(before)
  } finally { owner.close() }
})
