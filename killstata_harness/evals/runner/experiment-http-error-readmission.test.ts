import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"

const ROOT = path.resolve(import.meta.dir, "../.."), cache = path.resolve(import.meta.dir, "../..", ".cache/http-error-factory-main-test"), hash = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
const { BudgetOwner } = await import("./budget"), { createExperimentFactory } = await import("./experiment"), { endpointId } = await import("../../packages/model-adapter/src/accounting")
afterEach(() => { mockRestore?.(); mockRestore = undefined })
let mockRestore: (() => void) | undefined
function fixture(pending = false) {
  fs.mkdirSync(cache, { recursive: true }); const directory = fs.mkdtempSync(path.join(cache, "scope-")), sourceRoot = path.join(directory, "source"), controlDirectory = path.join(directory, "control"), ownerId = "synthetic-http-error-factory"
  fs.mkdirSync(path.join(sourceRoot, "cases/c1"), { recursive: true }); fs.mkdirSync(controlDirectory)
  fs.writeFileSync(path.join(sourceRoot, "main.ts"), "export const synthetic = true\n"); fs.writeFileSync(path.join(sourceRoot, "score.py"), "# never executed\n")
  const files = { "case.json": JSON.stringify({ id: "c1", data: [] }), "prompt.txt": "synthetic only" }; for (const [name, raw] of Object.entries(files)) fs.writeFileSync(path.join(sourceRoot, "cases/c1", name), raw)
  BudgetOwner.create(controlDirectory, { ownerId, limit: null }); fs.mkdirSync(path.join(controlDirectory, "approvals"))
  const factory = createExperimentFactory({ sourceRoot, controlDirectory, ownerId, limit: null, sourcePaths: ["main.ts", "score.py"], allowedBaseURL: "http://127.0.0.1:12345/v1", now: () => 2000 }), sourcePins = factory.sourcePins()
  const manifest = { schema: "killstata_experiment_manifest", version: 1, experimentId: "new-http-error", batchId: "new-http-error", provider: "deepseek", createdAt: 1000, expiresAt: 10000, sourcePins, scorer: { path: "score.py", sha256: sourcePins["score.py"], version: "synthetic" }, roles: ["primary"], model: "deepseek-synthetic", baseURL: "http://127.0.0.1:12345/v1", maxRequests: 3, maxInputBytes: 10000, maxOutputTokens: 32, reservationTokens: 1004096, estimatedTokens: 1000, stopConditions: { unknownUsage: "stop", provider402: "stop", scopeViolation: "stop", caseFailure: "stop" }, cases: [{ id: "c1", directory: "cases/c1", reps: 1, files: Object.fromEntries(Object.entries(files).map(([k, raw]) => [k, hash(raw)])), preset: { mainSpecCard: null, answers: [], readSpecs: {} } }] }
  const manifestPath = path.join(directory, "manifest.json"), approvalPath = path.join(controlDirectory, "approvals/a.json"), authorizationPath = path.join(controlDirectory, "approvals/r.json"), approvalRef = "synthetic-reviewed-readmission"
  fs.writeFileSync(manifestPath, JSON.stringify(manifest))
  const approval = { schema: "killstata_experiment_approval", version: 1, manifestSha256: hash(fs.readFileSync(manifestPath)), approvalRef, approvedAt: 1500, expiresAt: 9000 }; fs.writeFileSync(approvalPath, JSON.stringify(approval))
  const batch = { batchId: manifest.batchId, manifestSha256: approval.manifestSha256, approvalRef, model: manifest.model, endpointId: endpointId(manifest.baseURL), maxRequests: manifest.maxRequests, maxInputBytes: manifest.maxInputBytes, maxOutputTokens: manifest.maxOutputTokens, reservationTokens: manifest.reservationTokens }
  const options = { expectedOwnerId: ownerId, expectedLimit: null }, owner = BudgetOwner.open(controlDirectory, options), old = { ...batch, batchId: "old-synthetic", approvalRef: "old-synthetic-approval", manifestSha256: "a".repeat(64), maxRequests: 6 }
  owner.registerBatch(old)
  for (let i = 0; i < 5; i++) owner.reserve({ requestId: "old-" + i, batchId: old.batchId, experimentId: "old-exp", role: "primary", model: old.model, endpointId: old.endpointId, inputBytes: 100, maxOutputTokens: 32 })
  if (pending) owner.reserve({ requestId: "pending", batchId: old.batchId, experimentId: "old-exp", role: "primary", model: old.model, endpointId: old.endpointId, inputBytes: 100, maxOutputTokens: 32 })
  for (let i = 0; i < 5; i++) owner.settle("old-" + i, { outcome: "unknown", reason: i === 4 ? "http_401" : "http_402" })
  const before = owner.snapshot(), authorization = { authorizationRef: approvalRef, ownerId, expectedSeq: before.seq, unknownRequests: before.requests.filter(r => r.status === "unknown"), batch }; owner.close()
  const writeAuth = (value: unknown = authorization) => fs.writeFileSync(authorizationPath, JSON.stringify(value)); writeAuth()
  return { directory, sourceRoot, controlDirectory, factory, manifest, manifestPath, approval, approvalPath, authorization, authorizationPath, batch, options, before, writeAuth, ledger: path.join(controlDirectory, "ledger.jsonl"), reviewed: approval.manifestSha256 }
}
const readmit = (f: ReturnType<typeof fixture>, reviewed = f.reviewed) => { expect(typeof (f.factory as any).readmitHttpError).toBe("function"); return (f.factory as any).readmitHttpError(f.manifestPath, f.approvalPath, f.authorizationPath, reviewed) }

test("精确混合401/402 scope只追加新授权与grant，不读key/start或改旧unknown", () => {
  const f = fixture(), old = fs.readFileSync(f.ledger), result = readmit(f)
  expect(result.requests).toEqual(f.before.requests); expect(result.outstandingReservation).toBe(5020480); expect(result.knownSpent).toBe(0); expect(result.requestCount).toBe(5)
  expect(result.httpErrorReadmissions).toHaveLength(1); expect(result.blocked).toBe(false); expect(result.seq).toBe(f.before.seq + 2)
  expect(fs.readFileSync(f.ledger).subarray(0, old.length)).toEqual(old)
  const tail = fs.readFileSync(f.ledger, "utf8").trim().split("\n").map(v => JSON.parse(v)).slice(-2); expect(tail.map(v => v.kind)).toEqual(["http_error_readmit", "grant"])
  expect(fs.existsSync(path.join(f.controlDirectory, "runs"))).toBe(false)
  const reopened = BudgetOwner.open(f.controlDirectory, f.options); try { expect(reopened.snapshot()).toEqual(result) } finally { reopened.close() }
})

test("CLI审过S后整套M/A/R换为另一合法scope，也不能使用原S追加准入", () => {
  const f = fixture(), original = fs.readFileSync(f.ledger), changed = { ...f.manifest, experimentId: "substituted", batchId: "substituted", maxRequests: 4 }
  fs.writeFileSync(f.manifestPath, JSON.stringify(changed)); const manifestSha256 = hash(fs.readFileSync(f.manifestPath)), approvalRef = "synthetic-substituted-approval"
  fs.writeFileSync(f.approvalPath, JSON.stringify({ ...f.approval, manifestSha256, approvalRef }))
  f.writeAuth({ ...f.authorization, authorizationRef: approvalRef, batch: { ...f.batch, batchId: changed.batchId, maxRequests: changed.maxRequests, manifestSha256, approvalRef } })
  expect(() => readmit(f, f.reviewed)).toThrow()
  expect(fs.readFileSync(f.ledger)).toEqual(original)
})

test("owner/ref及grant九字段任一不符在打开writer前拒绝，缺失S也拒绝", () => {
  const f = fixture(), original = fs.readFileSync(f.ledger), realOpen = BudgetOwner.open; let opens = 0
  const intercept = spyOn(BudgetOwner, "open").mockImplementation((...args: Parameters<typeof realOpen>) => { opens++; return realOpen(...args) }); mockRestore = () => intercept.mockRestore()
  const mutations = [(v: any) => { v.ownerId = "other" }, (v: any) => { v.authorizationRef = "other" }, (v: any) => { v.extra = true }, ...Object.keys(f.batch).map(k => (v: any) => { v.batch[k] = typeof v.batch[k] === "number" ? v.batch[k] + 1 : "other" }), (v: any) => { v.batch.extra = true }]
  for (const mutate of mutations) { const value = structuredClone(f.authorization); mutate(value); f.writeAuth(value); expect(() => readmit(f)).toThrow(); expect(fs.readFileSync(f.ledger)).toEqual(original) }
  f.writeAuth(); expect(() => (f.factory as any).readmitHttpError(f.manifestPath, f.approvalPath, f.authorizationPath)).toThrow(); expect(() => readmit(f, "bad")).toThrow(); expect(opens).toBe(0)
})

test("授权必须是approvals下有界普通单链接文件，坏路径不会开owner", () => {
  for (const kind of ["outside", "outside-approvals", "symlink", "hardlink", "oversize"] as const) {
    const f = fixture(), original = fs.readFileSync(f.ledger), realOpen = BudgetOwner.open; let opens = 0
    const intercept = spyOn(BudgetOwner, "open").mockImplementation((...args: Parameters<typeof realOpen>) => { opens++; return realOpen(...args) })
    try {
      let file = f.authorizationPath
      if (kind === "outside") { file = path.join(f.directory, "outside.json"); fs.copyFileSync(f.authorizationPath, file) }
      if (kind === "outside-approvals") { file = path.join(f.controlDirectory, "outside.json"); fs.copyFileSync(f.authorizationPath, file) }
      if (kind === "symlink") { fs.renameSync(file, file + ".saved"); fs.symlinkSync(file + ".saved", file) }
      if (kind === "hardlink") fs.linkSync(file, path.join(f.directory, "hardlink.json"))
      if (kind === "oversize") fs.writeFileSync(file, " ".repeat(60001))
      expect(() => f.factory.readmitHttpError(f.manifestPath, f.approvalPath, file, f.reviewed)).toThrow(); expect(opens).toBe(0); expect(fs.readFileSync(f.ledger)).toEqual(original)
    } finally { intercept.mockRestore() }
  }
})

test("授权重复JSON字段不能被parse覆盖后冒充闭五字段", () => {
  const f = fixture(), original = fs.readFileSync(f.ledger), raw = fs.readFileSync(f.authorizationPath, "utf8")
  fs.writeFileSync(f.authorizationPath, raw.replace("{", '{"authorizationRef":"wrong-first",'))
  expect(() => readmit(f)).toThrow(); expect(fs.readFileSync(f.ledger)).toEqual(original)
})

for (const item of ["source", "manifest", "approval", "authorization"] as const) test(`锁内重验拒绝已open之后的${item}变化，零授权追加并finally close`, () => {
  const f = fixture(), original = fs.readFileSync(f.ledger), realOpen = BudgetOwner.open; let opens = 0, closes = 0
  const intercept = spyOn(BudgetOwner, "open").mockImplementation((...args: Parameters<typeof realOpen>) => {
    opens++; const owner = realOpen(...args), close = owner.close.bind(owner); owner.close = () => { closes++; close() }
    const file = item === "source" ? path.join(f.sourceRoot, "main.ts") : item === "manifest" ? f.manifestPath : item === "approval" ? f.approvalPath : f.authorizationPath
    fs.appendFileSync(file, " "); return owner
  }); mockRestore = () => intercept.mockRestore()
  expect(() => readmit(f)).toThrow(); expect({ opens, closes }).toEqual({ opens: 1, closes: 1 }); expect(fs.readFileSync(f.ledger)).toEqual(original); expect(fs.existsSync(path.join(f.controlDirectory, ".writer.lock"))).toBe(false)
})

test("准入后grant前scope改变保已追加事实、停止并关闭，不回滚或重开writer", () => {
  const f = fixture(), original = fs.readFileSync(f.ledger), realOpen = BudgetOwner.open; let opens = 0, grants = 0
  const intercept = spyOn(BudgetOwner, "open").mockImplementation((...args: Parameters<typeof realOpen>) => {
    opens++; const owner = realOpen(...args), authorize = owner.authorizeHttpErrorReadmission.bind(owner), register = owner.registerBatch.bind(owner)
    owner.authorizeHttpErrorReadmission = value => { authorize(value); fs.appendFileSync(f.authorizationPath, " ") }
    owner.registerBatch = value => { grants++; register(value) }; return owner
  }); mockRestore = () => intercept.mockRestore()
  expect(() => readmit(f)).toThrow(); expect({ opens, grants }).toEqual({ opens: 1, grants: 0 }); const raw = fs.readFileSync(f.ledger)
  expect(raw.subarray(0, original.length)).toEqual(original); expect(raw.toString().trim().split("\n").map(v => JSON.parse(v)).at(-1).kind).toBe("http_error_readmit"); expect(fs.existsSync(path.join(f.controlDirectory, ".writer.lock"))).toBe(false)
})

test("grant写入失败保auth事件且不重试，原unknown/预留完全不变", () => {
  const f = fixture(), original = fs.readFileSync(f.ledger), realOpen = BudgetOwner.open; let grants = 0, closes = 0
  const intercept = spyOn(BudgetOwner, "open").mockImplementation((...args: Parameters<typeof realOpen>) => { const owner = realOpen(...args), close = owner.close.bind(owner); owner.registerBatch = () => { grants++; throw Error("synthetic grant write failed") }; owner.close = () => { closes++; close() }; return owner }); mockRestore = () => intercept.mockRestore()
  expect(() => readmit(f)).toThrow("synthetic grant write failed"); expect({ grants, closes }).toEqual({ grants: 1, closes: 1 }); const raw = fs.readFileSync(f.ledger); expect(raw.subarray(0, original.length)).toEqual(original)
  const owner = realOpen(f.controlDirectory, f.options); try { expect(owner.snapshot().requests).toEqual(f.before.requests); expect(owner.snapshot().outstandingReservation).toBe(5020480); expect(() => owner.assertBatchReady(f.batch.batchId)).toThrow() } finally { owner.close() }
  expect(fs.readFileSync(f.ledger)).toEqual(raw)
})

test("原pending恢复照旧追加unknown后拒准入，不伪装无写入", () => {
  const f = fixture(true), original = fs.readFileSync(f.ledger)
  expect(() => readmit(f)).toThrow(); const raw = fs.readFileSync(f.ledger)
  expect(raw.subarray(0, original.length)).toEqual(original); const rows = raw.toString().trim().split("\n").map(v => JSON.parse(v)); expect(rows.at(-1).kind).toBe("settle"); expect(rows.at(-1).reason).toBe("recovered_pending"); expect(rows.some(r => r.kind === "http_error_readmit")).toBe(false)
})

test("Core拒重分类/漏项/非null usage，Factory不改快照或替换seq重试", () => {
  for (const mutate of [(v: any) => { v.unknownRequests[4].settlement.reason = "http_402" }, (v: any) => { v.unknownRequests.pop() }, (v: any) => { v.unknownRequests[0].settlement.usage = 0 }, (v: any) => { v.expectedSeq-- }]) {
    const f = fixture(), original = fs.readFileSync(f.ledger), value = structuredClone(f.authorization); mutate(value); f.writeAuth(value); expect(() => readmit(f)).toThrow(); expect(fs.readFileSync(f.ledger)).toEqual(original)
  }
})
