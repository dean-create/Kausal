// 原固定v2事实的独立副本；Native thread工厂为明确替身，不发模型或拟合。
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import { captureThreadInstructions } from "../src/codex-home"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { readCompletedManagedRun } from "../src/managed-run"
import { readLedger } from "../src/ledger"
import { listWorkspaces, workspaceExists, workspacePaths } from "../src/workspaces"

const ROOT = path.resolve(import.meta.dir, "../../..")
let savedData: string | undefined
beforeEach(() => {
  savedData = process.env.KILLSTATA_DATA_DIR
  process.env.KILLSTATA_DATA_DIR = fs.mkdtempSync(path.join(ROOT, ".cache/research-branches-"))
})
afterEach(() => {
  mock.restore()
  if (savedData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = savedData
})
async function api() {
  expect(fs.existsSync(path.join(ROOT, "apps/gateway/src/research-branches.ts")), "research branch controller is missing").toBe(true)
  return import("../src/research-branches")
}
function fixture() {
  const file = process.env.KILLSTATA_MANAGED_V2_TEST_FIXTURE ?? path.join(ROOT, ".cache/managed-v2-frozen-fixture.json")
  const original = JSON.parse(fs.readFileSync(file, "utf8")), w = workspacePaths(path.basename(original.w.root))
  fs.mkdirSync(path.dirname(w.root), { recursive: true, mode: 0o700 })
  fs.cpSync(original.w.root, w.root, { recursive: true, preserveTimestamps: true })
  const rebase = (value: any): boolean => {
    let changed = false
    if (value && typeof value === "object") for (const key of Object.keys(value)) {
      if (key === "workspaceRoot" && value[key] === original.w.root) { value[key] = w.root; changed = true }
      else if (rebase(value[key])) changed = true
    }
    return changed
  }
  const visit = (directory: string) => {
    for (const name of fs.readdirSync(directory)) {
      const full = path.join(directory, name), stat = fs.lstatSync(full)
      if (stat.isDirectory()) visit(full)
      else if (name.endsWith(".json")) {
        const value = JSON.parse(fs.readFileSync(full, "utf8"))
        if (rebase(value)) { fs.chmodSync(full, 0o600); fs.writeFileSync(full, JSON.stringify(value) + "\n"); fs.chmodSync(full, stat.mode & 0o777) }
      }
    }
  }
  visit(path.join(w.inputs, ".ks-managed")); visit(path.join(w.codexHome, "harness-runs"))
  const receipt = readCompletedManagedRun(w, original.runId)!
  expect(receipt.version).toBe(2)
  return { w, receipt, threadId: receipt.threadId, runId: receipt.runId }
}
function factory() {
  const calls = { allocated: 0, started: 0, closed: 0 }
  const names: string[] = []
  let intercept: ((w: ReturnType<typeof workspacePaths>, signal: AbortSignal) => Promise<void>) | undefined
  return {
    calls,
    names,
    setIntercept(fn: typeof intercept) { intercept = fn },
    create(workspaceId: string, name: string) {
      calls.allocated++
      names.push(name)
      return {
        async start(signal: AbortSignal) {
          calls.started++
          const w = workspacePaths(workspaceId)
          await intercept?.(w, signal)
          const id = randomUUID(); bindThreadInstructions(w, id, captureThreadInstructions(w)); return id
        },
        async close() { calls.closed++ },
      }
    },
  }
}
async function refused(promise: Promise<unknown>, code: string) {
  try { await promise; throw Error("unexpected success") } catch (error: any) {
    expect(error.code).toBe(code); expect(String(error)).not.toContain("/Users/")
  }
}

test("branch preview is exact and read-only, malformed creation requests never allocate a thread", async () => {
  const { ResearchBranchService } = await api(), f = fixture(), native = factory(), service = new ResearchBranchService(f.w, native.create)
  const before = fs.readdirSync(f.w.codexHome).sort(), preview = service.preview(f.threadId, f.runId, f.receipt.result.sha256)
  expect(preview.basis.source).toMatchObject({ workspaceId: path.basename(f.w.root), threadId: f.threadId, runId: f.runId, resultSHA256: f.receipt.result.sha256 })
  expect(preview.basis.spec).toEqual(f.receipt.spec)
  expect(fs.readdirSync(f.w.codexHome).sort()).toEqual(before)
  const body = { clientActionId: randomUUID(), expectedResultSHA256: f.receipt.result.sha256, expectedBasisSHA256: preview.basisSHA256, name: "child" }
  for (const request of [null, {}, { ...body, path: f.w.root }, { ...body, approved: true }, { ...body, clientActionId: "../escape" }, { ...body, name: "bad\nname" }, { ...body, expectedBasisSHA256: "bad" }]) await refused(service.create(f.threadId, f.runId, request), "branch_invalid")
  expect(native.calls).toEqual({ allocated: 0, started: 0, closed: 0 })
  expect(listWorkspaces().map(w => w.id)).toEqual([path.basename(f.w.root)])
}, 30_000)

test("branch creation copies frozen facts, creates one new thread, publishes last and is durable idempotent", async () => {
  const { ResearchBranchService, readResearchBranchOrigin } = await api(), f = fixture(), native = factory(), service = new ResearchBranchService(f.w, native.create)
  const preview = service.preview(f.threadId, f.runId, f.receipt.result.sha256)
  const request = { clientActionId: randomUUID(), expectedResultSHA256: f.receipt.result.sha256, expectedBasisSHA256: preview.basisSHA256, name: "independent child" }
  native.setIntercept(async child => {
    expect(workspaceExists(path.basename(child.root))).toBe(false)
    expect(fs.existsSync(path.join(child.inputs, "research-branch.json"))).toBe(true)
    expect(readLedger(child, f.threadId)).toEqual([])
  })
  const result = await service.create(f.threadId, f.runId, request), child = workspacePaths(result.child.workspace.id)
  expect(result.creationGrantsExecution).toBe(false); expect(result.child.threadId).not.toBe(f.threadId)
  expect(result.source.runId).toBe(f.runId); expect(result.source.resultSHA256).toBe(f.receipt.result.sha256)
  expect(workspaceExists(result.child.workspace.id)).toBe(true)
  expect(readLedger(child, result.child.threadId)).toEqual([])
  for (const input of f.receipt.prepared.inputs) expect(fs.readFileSync(path.join(child.inputs, input.inputName))).toEqual(fs.readFileSync(path.join(f.w.inputs, ".ks-managed", f.runId, "inputs", input.inputName)))
  expect(readResearchBranchOrigin(child)).toEqual(result)
  expect(await new ResearchBranchService(f.w, native.create).create(f.threadId, f.runId, request)).toEqual(result)
  await refused(service.create(f.threadId, f.runId, { ...request, name: "different action body" }), "branch_changed")
  expect(native.calls).toEqual({ allocated: 1, started: 1, closed: 0 })
  expect(native.names).toEqual([request.name])
  // 历史读取只依赖child固定副本；不从parent live回填。
  fs.renameSync(f.w.root, f.w.root + ".saved")
  expect(readResearchBranchOrigin(child)).toEqual(result)
}, 30_000)

test("stale review hashes reject before allocation; source drift during new thread closes only that child", async () => {
  const { ResearchBranchService } = await api(), f = fixture(), native = factory(), service = new ResearchBranchService(f.w, native.create)
  const preview = service.preview(f.threadId, f.runId, f.receipt.result.sha256)
  const request = { clientActionId: randomUUID(), expectedResultSHA256: f.receipt.result.sha256, expectedBasisSHA256: preview.basisSHA256, name: "changed source" }
  await refused(service.create(f.threadId, f.runId, { ...request, expectedBasisSHA256: "0".repeat(64) }), "branch_changed")
  expect(native.calls.started).toBe(0)
  native.setIntercept(async () => { fs.writeFileSync(path.join(f.w.codexHome, "harness-runs", f.runId, "result.json"), "changed private result") })
  await refused(service.create(f.threadId, f.runId, request), "branch_changed")
  expect(native.calls).toEqual({ allocated: 1, started: 1, closed: 1 })
  expect(listWorkspaces().map(w => w.id)).toEqual([path.basename(f.w.root)])
}, 30_000)

test("abort while creating thread leaves no published workspace and restart never repeats an incomplete action", async () => {
  const { ResearchBranchService } = await api(), f = fixture(), native = factory(), service = new ResearchBranchService(f.w, native.create), controller = new AbortController()
  const preview = service.preview(f.threadId, f.runId, f.receipt.result.sha256)
  const request = { clientActionId: randomUUID(), expectedResultSHA256: f.receipt.result.sha256, expectedBasisSHA256: preview.basisSHA256, name: "cancelled child" }
  let entered!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve }), held = new Promise<void>(resolve => { release = resolve })
  native.setIntercept(async () => { entered(); await held })
  const pending = service.create(f.threadId, f.runId, request, { signal: controller.signal })
  await started
  expect(service.hasPending()).toBe(true)
  await refused(service.create(f.threadId, f.runId, request), "branch_running")
  expect(service.hasPending()).toBe(true)
  controller.abort(); release(); await refused(pending, "branch_cancelled")
  expect(service.hasPending()).toBe(false)
  expect(native.calls.closed).toBe(1)
  expect(listWorkspaces().map(w => w.id)).toEqual([path.basename(f.w.root)])
  await refused(new ResearchBranchService(f.w, native.create).create(f.threadId, f.runId, request), "branch_incomplete")
  expect(native.calls.started).toBe(1)
}, 30_000)

test("bounded cancellation and timeout settle after close without waiting for a late start result", async () => {
  const { ResearchBranchService } = await api()
  for (const reason of ["abort", "timeout"]) {
    const f = fixture(), native = factory(), controller = new AbortController(), service = new ResearchBranchService(f.w, native.create)
    const preview = service.preview(f.threadId, f.runId, f.receipt.result.sha256)
    const request = { clientActionId: randomUUID(), expectedResultSHA256: f.receipt.result.sha256, expectedBasisSHA256: preview.basisSHA256, name: "late start" }
    let entered!: () => void, release!: () => void, expire!: () => void
    const started = new Promise<void>(resolve => { entered = resolve }), held = new Promise<void>(resolve => { release = resolve }), schedule = globalThis.setTimeout
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay: number, ...args: any[]) => {
      if (delay === 300_000) expire = callback
      return (schedule as any)(callback, delay, ...args)
    }) as any)
    native.setIntercept(async () => { entered(); await held })
    const observed = service.create(f.threadId, f.runId, request, { signal: controller.signal }).then(() => "completed", (error: any) => error.code)
    await started
    if (reason === "abort") controller.abort(); else expire()
    let outcome: unknown
    try { outcome = await Promise.race([observed, Bun.sleep(80).then(() => "still_pending")]) }
    finally { release(); await observed; timer.mockRestore() }
    expect(outcome).toBe(reason === "abort" ? "branch_cancelled" : "branch_timeout")
    expect(native.calls.closed).toBe(1); expect(service.hasPending()).toBe(false)
    expect(listWorkspaces().map(w => w.id)).toEqual([path.basename(f.w.root)])
    // 同一测试的下一轮使用另一个data目录，避免父ID夹具冲突。
    process.env.KILLSTATA_DATA_DIR = fs.mkdtempSync(path.join(ROOT, ".cache/research-branches-"))
  }
}, 30_000)

test("workspace index already committed stays successful even if its own temp cleanup fails", async () => {
  const { ResearchBranchService, readResearchBranchOrigin } = await api(), f = fixture(), native = factory(), service = new ResearchBranchService(f.w, native.create)
  const preview = service.preview(f.threadId, f.runId, f.receipt.result.sha256)
  const request = { clientActionId: randomUUID(), expectedResultSHA256: f.receipt.result.sha256, expectedBasisSHA256: preview.basisSHA256, name: "committed index" }
  let childRoot = "", injected = false
  native.setIntercept(async w => { childRoot = w.root })
  const unlink = fs.unlinkSync, trap = spyOn(fs, "unlinkSync").mockImplementation((file: any) => {
    if (childRoot && path.dirname(String(file)) === childRoot && fs.existsSync(path.join(childRoot, "workspace.json"))) {
      injected = true; throw Object.assign(Error("synthetic temp cleanup failure"), { code: "EACCES" })
    }
    return unlink(file)
  })
  let result
  try { result = await service.create(f.threadId, f.runId, request) } finally { trap.mockRestore() }
  expect(injected).toBe(true); expect(native.calls.closed).toBe(0)
  expect(readResearchBranchOrigin(workspacePaths(result.child.workspace.id))).toEqual(result)
  expect(await service.create(f.threadId, f.runId, request)).toEqual(result)
  expect(native.calls.started).toBe(1)
}, 30_000)

test("foreign workspace index rejects creation, stays unpublished and cannot replay a failed action", async () => {
  const { ResearchBranchService } = await api(), f = fixture(), native = factory(), service = new ResearchBranchService(f.w, native.create)
  const preview = service.preview(f.threadId, f.runId, f.receipt.result.sha256)
  const request = { clientActionId: randomUUID(), expectedResultSHA256: f.receipt.result.sha256, expectedBasisSHA256: preview.basisSHA256, name: "foreign index" }
  let childId = ""
  native.setIntercept(async w => {
    childId = path.basename(w.root)
    fs.writeFileSync(path.join(w.root, "workspace.json"), JSON.stringify({ id: childId, name: "foreign", createdAt: 0 }) + "\n", { mode: 0o600 })
  })
  await refused(service.create(f.threadId, f.runId, request), "branch_changed")
  expect(workspaceExists(childId)).toBe(false)
  await refused(new ResearchBranchService(f.w, native.create).create(f.threadId, f.runId, request), "branch_incomplete")
  expect(native.calls).toEqual({ allocated: 1, started: 1, closed: 1 })
}, 30_000)

test("branch catalog is scoped, explicit about unreadable records and read-only", async () => {
  const { ResearchBranchService } = await api(), f = fixture(), native = factory(), service = new ResearchBranchService(f.w, native.create)
  expect(typeof (service as any).candidates).toBe("function")
  const before = fs.readdirSync(f.w.codexHome).sort(), candidate = service.candidates(f.threadId)
  expect(candidate.runs).toHaveLength(1); expect(candidate.runs[0]).toMatchObject({ runId: f.runId, resultSHA256: f.receipt.result.sha256, eligible: true })
  expect(candidate.nextOffset).toBeNull(); expect(candidate.unavailable).toBe(0)
  expect(service.candidates(randomUUID()).runs).toEqual([])
  const other = path.join(f.w.codexHome, "harness-runs", randomUUID()); fs.mkdirSync(other)
  fs.writeFileSync(path.join(other, "completed.json"), JSON.stringify({ threadId: randomUUID(), arbitraryForeign: true }) + "\n", { mode: 0o600 })
  expect(service.candidates(f.threadId).runs).toHaveLength(1)
  fs.writeFileSync(path.join(other, "completed.json"), "not JSON")
  expect(service.candidates(f.threadId).unavailable).toBe(1)
  expect(service.candidates(f.threadId, 1).runs).toEqual([])
  expect(() => service.candidates(f.threadId, -1)).toThrow(); expect(() => service.candidates(f.threadId, NaN)).toThrow()
  expect(fs.readdirSync(f.w.codexHome).sort()).toEqual(before); expect(native.calls.started).toBe(0)
  const preview = service.preview(f.threadId, f.runId, f.receipt.result.sha256)
  expect(preview.card.rows.map(row => row.label)).toContain("样本范围")
  expect(preview.card.rows.map(row => row.value)).toContain(f.receipt.spec.sample)
}, 30_000)

test("branch history projects the current action, completion and unavailable child without restarting", async () => {
  const { ResearchBranchService } = await api(), f = fixture(), native = factory(), service = new ResearchBranchService(f.w, native.create)
  expect(typeof (service as any).history).toBe("function")
  expect(service.history(f.threadId, f.runId)).toEqual({ entries: [], nextOffset: null })
  const preview = service.preview(f.threadId, f.runId, f.receipt.result.sha256)
  const body = { clientActionId: randomUUID(), expectedResultSHA256: f.receipt.result.sha256, expectedBasisSHA256: preview.basisSHA256, name: "durable history" }
  let entered!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve }), held = new Promise<void>(resolve => { release = resolve })
  native.setIntercept(async () => { entered(); await held })
  const creating = service.create(f.threadId, f.runId, body); await started
  expect(service.history(f.threadId, f.runId).entries[0]).toMatchObject({ clientActionId: body.clientActionId, name: body.name, status: "creating", record: null })
  release(); const result = await creating
  const entry = new ResearchBranchService(f.w, native.create).history(f.threadId, f.runId).entries[0]!
  expect(entry.status).toBe("created"); expect(entry.record).toEqual(result)
  expect(service.history(f.threadId, f.runId, 1).entries).toEqual([])
  const child = workspacePaths(result.child.workspace.id); fs.renameSync(child.root, child.root + ".saved")
  expect(service.history(f.threadId, f.runId).entries[0]).toMatchObject({ status: "unavailable", record: result })
  expect(native.calls.started).toBe(1)
  expect(() => service.history(f.threadId, f.runId, -1)).toThrow()
}, 30_000)

test("origin details keep the full original card after parent removal and reject changed visible facts", async () => {
  const module = await api(), { ResearchBranchService } = module, f = fixture(), native = factory(), service = new ResearchBranchService(f.w, native.create)
  expect(typeof (module as any).readResearchBranchOriginDetails).toBe("function")
  const preview = service.preview(f.threadId, f.runId, f.receipt.result.sha256)
  const record = await service.create(f.threadId, f.runId, { clientActionId: randomUUID(), expectedResultSHA256: f.receipt.result.sha256, expectedBasisSHA256: preview.basisSHA256, name: "origin details" })
  const child = workspacePaths(record.child.workspace.id)
  fs.renameSync(f.w.root, f.w.root + ".saved")
  expect(module.readResearchBranchOriginDetails(child)).toEqual({ record, preview })
  fs.chmodSync(path.join(child.inputs, "research-branch.json"), 0o644); fs.writeFileSync(path.join(child.inputs, "research-branch.json"), "forged visible basis")
  expect(() => module.readResearchBranchOriginDetails(child)).toThrow()
}, 30_000)
