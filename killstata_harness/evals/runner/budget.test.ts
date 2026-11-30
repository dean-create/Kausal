import { describe, expect, test } from "bun:test"
import { appendFileSync, chmodSync, closeSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { BudgetOwner } from "./budget"

const ROOT = path.resolve(import.meta.dir, "../..")
const control = () => mkdtempSync(path.join(ROOT, ".cache/budget-owner-test-"))
const HEADER = { ownerId: "synthetic-test-owner", limit: 1000 }
const expected = (limit = 1000) => ({ expectedOwnerId: HEADER.ownerId, expectedLimit: limit })
const grant = (extra: object = {}) => ({ batchId: "batch-1", manifestSha256: "a".repeat(64), approvalRef: "synthetic-human-reference", model: "fake-model", endpointId: "fake-loopback", maxRequests: 10, maxInputBytes: 1000, maxOutputTokens: 20, reservationTokens: 200, ...extra })
const request = (requestId = "request-1", extra: object = {}) => ({ requestId, batchId: "batch-1", experimentId: "experiment-1", role: "primary", model: "fake-model", endpointId: "fake-loopback", inputBytes: 100, maxOutputTokens: 20, ...extra })
const usage = (input = 100, output = 20) => ({ prompt_tokens: input, completion_tokens: output, total_tokens: input + output, prompt_cache_hit_tokens: 80, completion_tokens_details: { reasoning_tokens: 5 } })
function fresh(limit = 1000) { const dir = control(); BudgetOwner.create(dir, { ...HEADER, limit }); return { dir, owner: BudgetOwner.open(dir, expected(limit)) } }
const ledger = (dir: string) => path.join(dir, "ledger.jsonl")

describe("固定预算owner：初始化与准入", () => {
  test("必须显式create，不认领非空目录，不在open缺失时造零历史", () => {
    const dir = control(); expect(() => BudgetOwner.open(dir, expected())).toThrow()
    expect(existsSync(ledger(dir))).toBe(false)
    writeFileSync(path.join(dir, "user-file"), "keep")
    expect(() => BudgetOwner.create(dir, HEADER)).toThrow()
    expect(readFileSync(path.join(dir, "user-file"), "utf8")).toBe("keep")
    const other = control(); BudgetOwner.create(other, HEADER)
    expect(() => BudgetOwner.create(other, HEADER)).toThrow()
    expect(lstatSync(ledger(other)).mode & 0o777).toBe(0o600)
    expect(lstatSync(other).mode & 0o777).toBe(0o700)
    expect(() => BudgetOwner.open(other, { ...expected(), expectedLimit: 999 })).toThrow()
    expect(() => BudgetOwner.open(other, { ...expected(), expectedOwnerId: "different" })).toThrow()
  })
  test("grant完全重复幂等，不重置调用数；冲突grant锁住owner", () => {
    const { dir, owner } = fresh()
    try {
      owner.registerBatch(grant())
      const before = readFileSync(ledger(dir), "utf8")
      owner.registerBatch(grant())
      expect(readFileSync(ledger(dir), "utf8")).toBe(before)
      owner.reserve(request())
      expect(() => owner.registerBatch(grant({ maxRequests: 100 }))).toThrow()
      expect(owner.snapshot().blocked).toBe(true)
      expect(() => owner.reserve(request("other"))).toThrow()
    } finally { owner.close() }
  })
  test("授权范围/计数/字节/output cap在fetch前拒绝，不扣费或无故锁死", () => {
    const { owner } = fresh()
    try {
      owner.registerBatch(grant({ maxRequests: 1 }))
      for (const altered of [{ batchId: "unapproved" }, { model: "other" }, { endpointId: "other" }, { inputBytes: 1001 }, { maxOutputTokens: 21 }, { inputBytes: -1 }, { inputBytes: "10" }, { inputBytes: Infinity }]) expect(() => owner.reserve(request("bad", altered))).toThrow()
      expect(owner.snapshot()).toMatchObject({ knownSpent: 0, outstandingReservation: 0, blocked: false, requestCount: 0 })
      owner.reserve(request())
      expect(() => owner.reserve(request("next"))).toThrow()
      expect(owner.snapshot()).toMatchObject({ outstandingReservation: 200, blocked: false, requestCount: 1 })
    } finally { owner.close() }
  })
  test("120含cache80/reason5只扣120，先有fsync reserve记录再返回", () => {
    const { dir, owner } = fresh()
    try {
      owner.registerBatch(grant())
      const reservation = owner.reserve(request())
      const rows = readFileSync(ledger(dir), "utf8").trim().split("\n").map((l) => JSON.parse(l))
      expect(rows.at(-1)).toMatchObject({ kind: "reserve", seq: reservation.seq, requestId: "request-1", reservationTokens: 200 })
      expect(owner.snapshot()).toMatchObject({ knownSpent: 0, outstandingReservation: 200, availableTokens: 800 })
      const settled = owner.settle("request-1", { outcome: "completed", rawUsage: usage() })
      expect(settled).toMatchObject({ outcome: "completed", usage: { input: 100, output: 20, total: 120, cachedInput: 80, reasoningOutput: 5 } })
      expect(owner.snapshot()).toMatchObject({ knownSpent: 120, outstandingReservation: 0, availableTokens: 880, blocked: false })
    } finally { owner.close() }
  })
  test("同进程两个并发reserve80，余100仅一准入；额度不足不伪造消费", async () => {
    const { owner } = fresh(100)
    try {
      owner.registerBatch(grant({ reservationTokens: 80 }))
      const results = await Promise.allSettled([Promise.resolve().then(() => owner.reserve(request("r1"))), Promise.resolve().then(() => owner.reserve(request("r2")))])
      expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1)
      expect(results.filter((x) => x.status === "rejected")).toHaveLength(1)
      expect(owner.snapshot()).toMatchObject({ knownSpent: 0, outstandingReservation: 80, availableTokens: 20, blocked: false })
    } finally { owner.close() }
  })
  test("重复requestId拒绝；跨experiment仍共享同owner额度", () => {
    const { owner } = fresh(100)
    try {
      owner.registerBatch(grant({ reservationTokens: 80 }))
      owner.reserve(request())
      expect(() => owner.reserve(request())).toThrow()
      expect(() => owner.reserve(request("r2", { experimentId: "new-experiment" }))).toThrow()
      expect(owner.snapshot()).toMatchObject({ outstandingReservation: 80, requestCount: 1, blocked: false })
    } finally { owner.close() }
  })
})

describe("固定预算owner：终态与未知", () => {
  test("missing/partial/不安全数/total矛盾→unknown保留预留且锁新实验", () => {
    for (const rawUsage of [undefined, {}, { prompt_tokens: 100 }, { completion_tokens: 20 }, { prompt_tokens: -1, completion_tokens: 1 }, { prompt_tokens: "100", completion_tokens: 20 }, { prompt_tokens: Number.MAX_SAFE_INTEGER, completion_tokens: 1 }, { ...usage(), total_tokens: 999 }, { ...usage(), prompt_cache_hit_tokens: 101 }, { ...usage(), completion_tokens_details: { reasoning_tokens: 21 } }]) {
      const { owner } = fresh()
      try {
        owner.registerBatch(grant()); owner.reserve(request())
        expect(owner.settle("request-1", { outcome: "completed", rawUsage })).toMatchObject({ outcome: "unknown", usage: null })
        expect(owner.snapshot()).toMatchObject({ knownSpent: 0, outstandingReservation: 200, blocked: true, availableTokens: null })
        expect(() => owner.reserve(request("next", { experimentId: "new" }))).toThrow()
      } finally { owner.close() }
    }
  })
  test("有权威终态的max-output incomplete可以known；子项缺失保留null", () => {
    const { owner } = fresh()
    try {
      owner.registerBatch(grant()); owner.reserve(request())
      expect(owner.settle("request-1", { outcome: "incomplete", rawUsage: { prompt_tokens: 10, completion_tokens: 20 } })).toMatchObject({ outcome: "incomplete", usage: { input: 10, output: 20, total: 30, cachedInput: null, reasoningOutput: null } })
      expect(owner.snapshot()).toMatchObject({ knownSpent: 30, outstandingReservation: 0, blocked: false })
    } finally { owner.close() }
  })
  test("流失败即使有中间usage仍unknown；后续inflight可结算但不能新请求", () => {
    const { owner } = fresh()
    try {
      owner.registerBatch(grant()); owner.reserve(request("r1")); owner.reserve(request("r2"))
      owner.settle("r1", { outcome: "unknown", rawUsage: usage(), reason: "stream_failed" })
      owner.settle("r2", { outcome: "completed", rawUsage: usage() })
      expect(owner.snapshot()).toMatchObject({ knownSpent: 120, outstandingReservation: 200, blocked: true })
      expect(() => owner.reserve(request("r3"))).toThrow()
    } finally { owner.close() }
  })
  test("相同终态幂等，冲突终态持久halt且不重复扣费", () => {
    const { dir, owner } = fresh()
    try {
      owner.registerBatch(grant()); owner.reserve(request())
      owner.settle("request-1", { outcome: "completed", rawUsage: usage() })
      const before = readFileSync(ledger(dir), "utf8")
      owner.settle("request-1", { outcome: "completed", rawUsage: usage() })
      expect(readFileSync(ledger(dir), "utf8")).toBe(before)
      expect(() => owner.settle("request-1", { outcome: "completed", rawUsage: usage(100, 21) })).toThrow()
      expect(owner.snapshot()).toMatchObject({ knownSpent: 120, blocked: true })
    } finally { owner.close() }
    const reopened = BudgetOwner.open(dir, expected())
    try { expect(reopened.snapshot()).toMatchObject({ knownSpent: 120, blocked: true }) } finally { reopened.close() }
  })
  test("实耗超reserve甚至limit仍全额known，停止新增而不截成预留", () => {
    const { owner } = fresh(100)
    try {
      owner.registerBatch(grant({ reservationTokens: 80 })); owner.reserve(request())
      owner.settle("request-1", { outcome: "completed", rawUsage: usage() })
      expect(owner.snapshot()).toMatchObject({ limit: 100, knownSpent: 120, outstandingReservation: 0, availableTokens: null, blocked: true })
      expect(() => owner.reserve(request("new"))).toThrow()
    } finally { owner.close() }
  })
  test("额度恰好用尽，不是额度unknown；跨close/open保留累计", () => {
    const { dir, owner } = fresh(120)
    owner.registerBatch(grant({ reservationTokens: 120 })); owner.reserve(request()); owner.settle("request-1", { outcome: "completed", rawUsage: usage() }); owner.close()
    const reopened = BudgetOwner.open(dir, expected(120))
    try {
      expect(reopened.snapshot()).toMatchObject({ knownSpent: 120, outstandingReservation: 0, availableTokens: 0, blocked: false })
      expect(() => reopened.reserve(request("next"))).toThrow()
    } finally { reopened.close() }
  })
  test("重开pending先记unknown保留预留，不因前进程关闭退款", () => {
    const { dir, owner } = fresh()
    owner.registerBatch(grant()); owner.reserve(request()); owner.close()
    const reopened = BudgetOwner.open(dir, expected())
    try {
      expect(reopened.snapshot()).toMatchObject({ knownSpent: 0, outstandingReservation: 200, blocked: true })
      expect(reopened.snapshot().requests[0]).toMatchObject({ status: "unknown" })
      expect(() => reopened.reserve(request("new", { experimentId: "new-experiment" }))).toThrow()
    } finally { reopened.close() }
  })
  test("最大安全整数的超预留known终态也必须能重复幂等", () => {
    const { dir, owner } = fresh(100)
    const reported = { prompt_tokens: Number.MAX_SAFE_INTEGER, completion_tokens: 0, total_tokens: Number.MAX_SAFE_INTEGER }
    try {
      owner.registerBatch(grant({ reservationTokens: 80 })); owner.reserve(request())
      owner.settle("request-1", { outcome: "completed", rawUsage: reported })
      const before = readFileSync(ledger(dir), "utf8")
      expect(() => owner.settle("request-1", { outcome: "completed", rawUsage: reported })).not.toThrow()
      expect(readFileSync(ledger(dir), "utf8")).toBe(before)
      expect(owner.snapshot()).toMatchObject({ knownSpent: Number.MAX_SAFE_INTEGER, blocked: true })
    } finally { owner.close() }
  })
})

describe("固定预算owner：损坏与writer lifetime锁", () => {
  test("坏JSON/seq/version/断尾均拒open，不truncate不跳行", () => {
    for (const alter of [(s: string) => s + "bad\n", (s: string) => s.slice(0, -1), (s: string) => s.replace('"seq":0', '"seq":9'), (s: string) => s.replace('"version":1', '"version":2')]) {
      const { dir, owner } = fresh(); owner.close()
      const changed = alter(readFileSync(ledger(dir), "utf8")); writeFileSync(ledger(dir), changed)
      expect(() => BudgetOwner.open(dir, expected())).toThrow()
      expect(readFileSync(ledger(dir), "utf8")).toBe(changed)
    }
  })
  test("symlink owner/ledger和坏lock拒绝，不写外部目标", () => {
    const dir = control(), outside = control(); writeFileSync(path.join(outside, "sentinel"), "keep")
    symlinkSync(outside, path.join(dir, "owner-link"))
    expect(() => BudgetOwner.create(path.join(dir, "owner-link"), HEADER)).toThrow()
    const { dir: actual, owner } = fresh(); owner.close()
    const original = readFileSync(ledger(actual), "utf8")
    writeFileSync(path.join(actual, ".writer.lock"), "broken")
    expect(() => BudgetOwner.open(actual, expected())).toThrow()
    expect(readFileSync(path.join(actual, ".writer.lock"), "utf8")).toBe("broken")
    expect(readFileSync(ledger(actual), "utf8")).toBe(original)
    expect(readFileSync(path.join(outside, "sentinel"), "utf8")).toBe("keep")
  })
  test("真实已关闭fixture FD造成append失败，原ledger不变且owner halt", () => {
    const { dir, owner } = fresh()
    owner.registerBatch(grant())
    const before = readFileSync(ledger(dir), "utf8")
    // Only this fixture's descriptor: a real EBADF, without patching shared fs or production source.
    closeSync((owner as unknown as { fd: number }).fd)
    expect(() => owner.reserve(request())).toThrow()
    expect(owner.snapshot().blocked).toBe(true)
    expect(() => owner.reserve(request("next"))).toThrow()
    expect(readFileSync(ledger(dir), "utf8")).toBe(before)
    owner.close()
  })
  test("活进程锁拒第二writer；真正子进程死锁恢复仍保pending未知", async () => {
    const dir = control(); BudgetOwner.create(dir, HEADER)
    const code = `import {BudgetOwner} from ${JSON.stringify(path.join(import.meta.dir, "budget.ts"))};const owner=BudgetOwner.open(${JSON.stringify(dir)},${JSON.stringify(expected())});owner.registerBatch(${JSON.stringify(grant())});owner.reserve(${JSON.stringify(request())});console.log('READY');setInterval(()=>{},1000)`
    const child = spawn(process.execPath, ["--no-env-file", "-e", code], { cwd: ROOT, env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = "", stderr = ""; child.stdout.on("data", (b) => stdout += b); child.stderr.on("data", (b) => stderr += b)
    try {
      const until = Date.now() + 10000
      while (!stdout.includes("READY")) { if (child.exitCode !== null || Date.now() > until) throw Error("child failed: " + stderr); await Bun.sleep(20) }
      expect(() => BudgetOwner.open(dir, expected())).toThrow()
      child.kill("SIGKILL"); await new Promise((resolve) => child.on("exit", resolve))
      const owner = BudgetOwner.open(dir, expected())
      try { expect(owner.snapshot()).toMatchObject({ outstandingReservation: 200, knownSpent: 0, blocked: true }); expect(() => owner.reserve(request("after-death"))).toThrow() } finally { owner.close() }
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL") }
  }, 15000)
  test("另一真实进程也不能抢当前lifetime writer锁；close幂等", () => {
    const { dir, owner } = fresh()
    try {
      const code = `import{BudgetOwner}from ${JSON.stringify(path.join(import.meta.dir, "budget.ts"))};try{BudgetOwner.open(${JSON.stringify(dir)},${JSON.stringify(expected())});process.exitCode=1}catch(e){console.log(e.code)}`
      const child = spawnSync(process.execPath, ["--no-env-file", "-e", code], { cwd: ROOT, env: { PATH: process.env.PATH }, encoding: "utf8" })
      expect(child.status).toBe(0); expect(child.stdout).toContain("LOCKED")
      expect(existsSync(path.join(dir, ".writer.lock"))).toBe(true)
    } finally { owner.close(); owner.close() }
    expect(readdirSync(dir)).toEqual(["ledger.jsonl"])
  })
  test("opening guard异常残留保留拒绝，不自动删除或抢占", () => {
    const dir = control(); BudgetOwner.create(dir, HEADER)
    writeFileSync(path.join(dir, ".opening.lock"), "interrupted opening")
    expect(() => BudgetOwner.open(dir, expected())).toThrow()
    expect(readFileSync(path.join(dir, ".opening.lock"), "utf8")).toBe("interrupted opening")
    expect(existsSync(path.join(dir, ".writer.lock"))).toBe(false)
  })
  test("真实只读目录拒open，权限修复之前不改历史", () => {
    const dir = control(); BudgetOwner.create(dir, HEADER)
    const before = readFileSync(ledger(dir), "utf8")
    chmodSync(dir, 0o500)
    try { expect(() => BudgetOwner.open(dir, expected())).toThrow(); expect(readFileSync(ledger(dir), "utf8")).toBe(before) }
    finally { chmodSync(dir, 0o700) }
    const owner = BudgetOwner.open(dir, expected()); owner.close()
  })
  test("活writer期间外部损坏ledger也停，不在坏行后继续追加", () => {
    const { dir, owner } = fresh()
    try {
      owner.registerBatch(grant()); appendFileSync(ledger(dir), "bad\n")
      const before = readFileSync(ledger(dir), "utf8")
      expect(() => owner.reserve(request())).toThrow()
      expect(owner.snapshot().blocked).toBe(true)
      expect(readFileSync(ledger(dir), "utf8")).toBe(before)
    } finally { owner.close() }
  })
  test("snapshot副本不能扩大grant或修改owner额度", () => {
    const { owner } = fresh(100)
    try {
      owner.registerBatch(grant({ reservationTokens: 80 }))
      const view = owner.snapshot(); view.limit = 10000; view.batches[0]!.reservationTokens = 1
      owner.reserve(request())
      expect(() => owner.reserve(request("next"))).toThrow()
      expect(owner.snapshot()).toMatchObject({ limit: 100, outstandingReservation: 80 })
    } finally { owner.close() }
  })
})
