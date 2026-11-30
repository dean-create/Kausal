import { afterEach, expect, spyOn, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import { paths } from "../src/config"
import type { MethodCheckRecord } from "../../../packages/contract/src/method-package"
import { AR_F_CASE_IDS, AR_F_QUALIFIER, arFQualificationCase, arFQualificationReference } from "../src/method-ar-f-oracle"
import { compareArFResults } from "../src/arci-comparison"

const ROOT = path.resolve(import.meta.dir, "../../.."), originalRoot = paths.harnessRoot, originalData = process.env.KILLSTATA_DATA_DIR, originalPython = process.env.KILLSTATA_PYTHON
afterEach(() => { paths.harnessRoot = originalRoot; if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = originalData; if (originalPython === undefined) delete process.env.KILLSTATA_PYTHON; else process.env.KILLSTATA_PYTHON = originalPython })
const sha = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
async function api() { expect(fs.existsSync(path.join(ROOT, "apps/gateway/src/method-check-records.ts")), "method check records are missing").toBe(true); return import("../src/method-check-records") }
function fixture() {
  fs.mkdirSync(path.join(ROOT, ".cache"), { recursive: true }); const root = fs.mkdtempSync(path.join(ROOT, ".cache/check-records-")), runtime = path.join(root, "python"), harness = path.join(root, "harness")
  const binary = path.join(runtime, "bin/python3"), metadata = path.join(runtime, "lib/site-packages/pandas-2.2.3.dist-info/METADATA"), record = path.join(path.dirname(metadata), "RECORD"), driver = path.join(harness, "config/method-self-check.py")
  for (const file of [binary, metadata, record, driver]) fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(binary, "SYNTHETIC_BINARY_NEVER_EXECUTED"); fs.writeFileSync(metadata, "Metadata-Version: 2.1\nName: pandas\nVersion: 2.2.3\n\n"); fs.writeFileSync(record, "pandas.py,sha256=synthetic,10\n"); fs.writeFileSync(driver, "# synthetic fixed checker, never executed\n")
  process.env.KILLSTATA_DATA_DIR = root; process.env.KILLSTATA_PYTHON = binary; paths.harnessRoot = harness
  const packageId = randomUUID(), workspaceId = randomUUID(), hash = sha("method-version")
  const environmentPins = [binary, metadata, record].map(file => ({ path: file, sha256: sha(fs.readFileSync(file)), bytes: fs.statSync(file).size }))
  return { root, runtime, harness, binary, metadata, record, driver, packageId, workspaceId, hash, environmentPins }
}
function candidate(s: Awaited<ReturnType<typeof api>>, f: ReturnType<typeof fixture>, delta: Partial<MethodCheckRecord> = {}) {
  const dependencies = [{ name: "pandas", declared: "2.2.3", actual: "2.2.3" }], environment = { fingerprint: s.methodEnvironmentFingerprint({ pythonVersion: "3.13.0", dependencies }, f.environmentPins), pythonVersion: "3.13.0", dependencies }
  const record: MethodCheckRecord = { schema: "killstata_method_check", version: 1, checkId: randomUUID(), workspaceId: f.workspaceId, packageId: f.packageId, contentHash: f.hash, kind: "self_check", outcome: "passed", reasonCode: "script_completed", exitCode: 0, startedAt: 10, completedAt: 20, checkerSHA256: sha(fs.readFileSync(f.driver)), environment, ...delta }
  return { record, evidence: { environmentPins: f.environmentPins, stdout: "SYNTHETIC_PRIVATE_OUTPUT", stderr: "SYNTHETIC_PRIVATE_ERROR" } }
}
const directory = (f: ReturnType<typeof fixture>, id: string) => path.join(f.root, "method-packages", f.packageId, "checks", id)
function refuses(run: () => unknown, expected?: string) { try { run(); throw Error("unexpected acceptance") } catch (error) { expect(error).toHaveProperty("code"); if (expected) expect(error).toHaveProperty("code", expected); expect(String(error)).not.toContain("PRIVATE_CANARY"); expect(String(error)).not.toContain("/Users/") } }

test("无记录资格not_run且纯只读，私有收据最后注册并按workspace过滤", async () => {
  const s = await api(), f = fixture()
  expect(s.methodQualification(f.packageId, f.hash)).toEqual({ candidate: true, selfCheck: "not_run", independent: "unverified" }); expect(s.readMethodCheckRecords(f.workspaceId, f.packageId, f.hash)).toEqual([])
  expect(fs.existsSync(path.join(f.root, "method-packages"))).toBe(false)
  const c = candidate(s, f); expect(s.saveMethodCheckRecord(c.record, c.evidence)).toEqual(c.record)
  expect(s.readMethodCheckRecords(f.workspaceId, f.packageId, f.hash)).toEqual([c.record]); expect(s.readMethodCheckRecords(randomUUID(), f.packageId, f.hash)).toEqual([])
  expect(JSON.stringify(s.readMethodCheckRecords(f.workspaceId, f.packageId, f.hash))).not.toContain("SYNTHETIC_PRIVATE")
  expect(s.methodQualification(f.packageId, f.hash)).toEqual({ candidate: true, selfCheck: "passed", independent: "unverified" })
  for (const file of fs.readdirSync(directory(f, c.record.checkId))) expect(fs.statSync(path.join(directory(f, c.record.checkId), file)).mode & 0o777).toBe(0o600)
  const raw = fs.readFileSync(path.join(directory(f, c.record.checkId), "record.json")); refuses(() => s.saveMethodCheckRecord(c.record, c.evidence)); expect(fs.readFileSync(path.join(directory(f, c.record.checkId), "record.json"))).toEqual(raw)
}, 30_000)

test("伪资格、坏退出码、矛盾outcome、未知字段与超限证据在登记前拒绝", async () => {
  const s = await api(), f = fixture(), c = candidate(s, f)
  for (const bad of [{ ...c.record, independent: "passed" }, { ...c.record, outcome: "passed", exitCode: null }, { ...c.record, exitCode: -1 }, { ...c.record, exitCode: NaN }, { ...c.record, outcome: "failed", exitCode: 0, reasonCode: "script_failed" }, { ...c.record, completedAt: 9 }, { ...c.record, environment: { ...c.record.environment!, dependencies: [{ name: "pandas", declared: "2.2.3", actual: null }] } }, { ...c.record, environment: { ...c.record.environment!, fingerprint: "0".repeat(64) } }]) refuses(() => s.saveMethodCheckRecord(bad as MethodCheckRecord, c.evidence))
  refuses(() => s.saveMethodCheckRecord(c.record, { ...c.evidence, stdout: "x".repeat(200001) })); refuses(() => s.saveMethodCheckRecord(c.record, { ...c.evidence, independent: "passed" } as any))
  expect(s.readMethodCheckRecords(f.workspaceId, f.packageId, f.hash)).toEqual([])
}, 30_000)

test("取消/失败尝试不抹去仍有效旧成功，首次真实脚本失败有独立failed状态", async () => {
  const s = await api(), f = fixture(), success = candidate(s, f); s.saveMethodCheckRecord(success.record, success.evidence)
  for (const change of [{ outcome: "failed", reasonCode: "script_failed", exitCode: 1 }, { outcome: "cancelled", reasonCode: "cancelled", exitCode: null }]) { const c = candidate(s, f, { ...change, completedAt: 30 } as Partial<MethodCheckRecord>); s.saveMethodCheckRecord(c.record, c.evidence) }
  expect(s.readMethodCheckRecords(f.workspaceId, f.packageId, f.hash)).toHaveLength(3); expect(s.methodQualification(f.packageId, f.hash).selfCheck).toBe("passed")
  const failed = candidate(s, f, { contentHash: sha("failed-only"), outcome: "failed", reasonCode: "script_failed", exitCode: 2 }); s.saveMethodCheckRecord(failed.record, failed.evidence)
  expect(s.methodQualification(f.packageId, failed.record.contentHash)).toEqual({ candidate: true, selfCheck: "failed", independent: "unverified" })
  expect(s.methodQualification(f.packageId, sha("new version")).selfCheck).toBe("stale")
}, 30_000)

test("环境或checker绑定字节改变为stale，无法读取为unavailable，GET不执行任何程序", async () => {
  const s = await api()
  for (const kind of ["environment", "checker", "missing"] as const) {
    const f = fixture(), c = candidate(s, f); s.saveMethodCheckRecord(c.record, c.evidence)
    if (kind === "environment") fs.writeFileSync(f.metadata, "Metadata-Version: 2.1\nName: pandas\nVersion: 3.0.0\n\n")
    if (kind === "checker") fs.writeFileSync(f.driver, "# changed fixed driver\n")
    if (kind === "missing") fs.renameSync(f.record, f.record + ".saved")
    const open = spyOn(globalThis.Bun, "spawn").mockImplementation(() => { throw Error("PRIVATE_CANARY program execution") })
    try { expect(s.methodQualification(f.packageId, f.hash)).toEqual({ candidate: true, selfCheck: kind === "missing" ? "unavailable" : "stale", independent: "unverified" }); expect(open).not.toHaveBeenCalled() } finally { open.mockRestore() }
  }
}, 30_000)

test("保存passed必须核实际checker/pins，拒绝不受信路径与符号/硬链接", async () => {
  const s = await api()
  for (const kind of ["checker", "bytes", "outside", "symbolic", "hardlink"] as const) {
    const f = fixture(), c = candidate(s, f)
    if (kind === "checker") c.record.checkerSHA256 = "0".repeat(64)
    if (kind === "bytes") c.evidence.environmentPins[0]!.bytes++
    if (kind === "outside") c.evidence.environmentPins[1]!.path = path.join(f.root, "PRIVATE_CANARY")
    if (kind === "symbolic") { fs.renameSync(f.metadata, f.metadata + ".saved"); fs.symlinkSync(f.metadata + ".saved", f.metadata) }
    if (kind === "hardlink") fs.linkSync(f.metadata, f.metadata + ".saved")
    refuses(() => s.saveMethodCheckRecord(c.record, c.evidence)); expect(s.readMethodCheckRecords(f.workspaceId, f.packageId, f.hash)).toEqual([])
  }
}, 30_000)

test("包外资格复核三组新矩阵，拒固定答案伪通过并投影版本、验证器和环境失效", async () => {
  const s = await api(), f = fixture(), c = candidate(s, f), seed = "abc1".repeat(16)
  const driver = path.join(f.harness, "config/method-run.py")
  fs.writeFileSync(driver, "# original driver\n"); fs.writeFileSync(path.join(f.harness, "codex.lock"), "synthetic lock\n")
  s.saveMethodCheckRecord(c.record, c.evidence)
  expect(s.methodQualification(f.packageId, f.hash).independent).toBe("unverified")
  const check: MethodCheckRecord = { ...c.record, checkId: randomUUID(), kind: "independent", reasonCode: "comparison_matched", completedAt: 100,
    checkerSHA256: s.readIndependentMethodControls().sha256, suite: { ...AR_F_QUALIFIER, cases: AR_F_CASE_IDS.map(id => ({ id, status: "matched" })) } }
  const results = AR_F_CASE_IDS.map(id => { const reference = arFQualificationReference(seed, id); return { id, frameSHA256: arFQualificationCase(seed, id).sha256, reference, output: JSON.stringify(reference) } })
  const evidence = { ...c.evidence, independent: { seed, results } }, fixed = results[2]!.output
  const fixedResults = results.map(row => ({ ...row, output: fixed }))
  refuses(() => s.saveMethodCheckRecord(check, { ...c.evidence, independent: { seed, results: fixedResults } }))
  refuses(() => s.saveMethodCheckRecord(check, { ...c.evidence, independent: { seed: "a".repeat(64), results } }))
  expect(s.methodQualification(f.packageId, f.hash).independent).toBe("unverified")
  expect(s.saveMethodCheckRecord(check, evidence)).toEqual(check)
  expect(s.methodQualification(f.packageId, f.hash).independent).toBe("passed")
  expect(s.methodQualification(f.packageId, sha("another version")).independent).toBe("stale")
  fs.writeFileSync(driver, "# changed driver\n"); expect(s.methodQualification(f.packageId, f.hash).independent).toBe("stale")
  fs.writeFileSync(driver, "# original driver\n")
  const original = fs.readFileSync(f.metadata); fs.writeFileSync(f.metadata, "Metadata-Version: 2.1\nName: pandas\nVersion: 3.0.0\n\n")
  expect(s.methodQualification(f.packageId, f.hash).independent).toBe("stale"); fs.writeFileSync(f.metadata, original)
  const cases = results.map(row => ({ id: row.id, status: compareArFResults(JSON.parse(fixed), row.reference).status as "matched" | "mismatched" }))
  expect(cases.map(c => c.status)).toEqual(["mismatched", "mismatched", "matched"])
  const mismatch = { ...check, checkId: randomUUID(), completedAt: 101, outcome: "failed" as const, reasonCode: "comparison_mismatched" as const, suite: { ...AR_F_QUALIFIER, cases } }
  s.saveMethodCheckRecord(mismatch, { ...c.evidence, independent: { seed, results: fixedResults } })
  expect(s.methodQualification(f.packageId, f.hash)).toEqual({ candidate: true, selfCheck: "passed", independent: "failed" })
  expect(s.readMethodCheckRecords(f.workspaceId, f.packageId, f.hash)).toEqual([mismatch, check, c.record])
  expect(s.readMethodCheckRecords(randomUUID(), f.packageId, f.hash)).toEqual([])
}, 30_000)

test("保存登记前后scope变更均拒绝并撤回本次record，不覆盖旧记录", async () => {
  const s = await api(), f = fixture(), old = candidate(s, f); s.saveMethodCheckRecord(old.record, old.evidence)
  for (const threshold of [1, 2, 3]) {
    const c = candidate(s, f); let calls = 0
    refuses(() => s.saveMethodCheckRecord(c.record, c.evidence, () => { if (++calls === threshold) throw new s.MethodCheckError("method_check_changed") }), "method_check_changed")
    expect(s.readMethodCheckRecords(f.workspaceId, f.packageId, f.hash)).toEqual([old.record])
  }
}, 30_000)

test("坏私有JSON/伪字段/链接与登记不完整不回退或伪造passed", async () => {
  const s = await api()
  for (const kind of ["duplicate", "extra", "hardlink", "evidence", "unregistered"] as const) {
    const f = fixture(), c = candidate(s, f); s.saveMethodCheckRecord(c.record, c.evidence); const dir = directory(f, c.record.checkId), file = path.join(dir, "record.json")
    if (kind === "duplicate") fs.writeFileSync(file, '{"outcome":"failed","outcome":"passed"}')
    if (kind === "extra") fs.writeFileSync(file, JSON.stringify({ ...c.record, independent: "passed" }))
    if (kind === "hardlink") fs.linkSync(file, path.join(f.root, "alias.json"))
    if (kind === "evidence") fs.writeFileSync(path.join(dir, "evidence.json"), "{}"); if (kind === "unregistered") fs.renameSync(file, path.join(dir, "record.saved"))
    if (kind === "unregistered") { expect(s.readMethodCheckRecords(f.workspaceId, f.packageId, f.hash)).toEqual([]); expect(s.methodQualification(f.packageId, f.hash).selfCheck).toBe("not_run") }
    else { refuses(() => s.readMethodCheckRecords(f.workspaceId, f.packageId, f.hash)); expect(s.methodQualification(f.packageId, f.hash).selfCheck).toBe("unavailable") }
  }
}, 30_000)

test("即使私有evidence遭伪造，资格读取也不先读取受信Python根之外文件", async () => {
  const s = await api(), f = fixture(), c = candidate(s, f); s.saveMethodCheckRecord(c.record, c.evidence)
  const external = path.join(f.root, "outside/pandas-2.2.3.dist-info/METADATA"); fs.mkdirSync(path.dirname(external), { recursive: true }); fs.writeFileSync(external, fs.readFileSync(f.metadata))
  c.evidence.environmentPins = c.evidence.environmentPins.map(pin => pin.path === f.metadata ? { ...pin, path: external } : pin)
  c.record.environment!.fingerprint = s.methodEnvironmentFingerprint(c.record.environment!, c.evidence.environmentPins)
  const dir = directory(f, c.record.checkId); fs.writeFileSync(path.join(dir, "record.json"), JSON.stringify(c.record) + "\n"); const proof = { ...c.evidence, environmentPins: [...c.evidence.environmentPins].sort((a, b) => a.path < b.path ? -1 : 1) }; fs.writeFileSync(path.join(dir, "evidence.json"), JSON.stringify(proof) + "\n")
  const original = fs.openSync, opened: string[] = [], hook = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => { if (String(args[0]) === external) opened.push(external); return original(...args) }) as typeof fs.openSync)
  try { expect(s.methodQualification(f.packageId, f.hash).selfCheck).toBe("unavailable"); expect(opened).toEqual([]) } finally { hook.mockRestore() }
}, 30_000)
