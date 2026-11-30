import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import { paths } from "../src/config"
import * as factory from "../src/method-check-worker"
import * as environment from "../src/env"
import { saveMethodVersion } from "../src/method-packages"
import type { MethodPackageDraft } from "../../../packages/contract/src/method-package"

const ROOT = path.resolve(import.meta.dir, "../../.."), originalRoot = paths.harnessRoot, originalData = process.env.KILLSTATA_DATA_DIR, originalPython = process.env.KILLSTATA_PYTHON
afterEach(() => { mock.restore(); paths.harnessRoot = originalRoot; if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = originalData; if (originalPython === undefined) delete process.env.KILLSTATA_PYTHON; else process.env.KILLSTATA_PYTHON = originalPython })
const sha = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
const doc = (v: unknown) => Buffer.from(JSON.stringify(v) + "\n")
async function api() { expect(fs.existsSync(path.join(ROOT, "apps/gateway/src/method-package-checks.ts")), "method package check service is missing").toBe(true); return import("../src/method-package-checks") }
type Run = { command: string[]; cwd: string; env: Record<string, string>; signal: AbortSignal; current(): boolean }
function fixture() {
  mock.restore(); fs.mkdirSync(path.join(ROOT, ".cache"), { recursive: true }); const data = fs.mkdtempSync(path.join(ROOT, ".cache/package-check-")), root = path.join(data, "workspaces", randomUUID()), runtime = path.join(data, "python"), harness = path.join(data, "harness")
  const w = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), codexHome: path.join(root, "codex-home"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro") }
  for (const directory of Object.values(w)) fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(root, "workspace.json"), doc({ id: path.basename(root), name: "合成自检", createdAt: 0 }))
  const binary = path.join(runtime, "bin/python3"), metadata = path.join(runtime, "lib/site-packages/pandas-2.2.3.dist-info/METADATA"), record = path.join(path.dirname(metadata), "RECORD"), driver = path.join(harness, "config/method-self-check.py")
  for (const file of [binary, metadata, record, driver]) fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(binary, "SYNTHETIC_BINARY_NEVER_EXECUTED"); fs.writeFileSync(metadata, "Metadata-Version: 2.1\nName: pandas\nVersion: 2.2.3\n\n"); fs.writeFileSync(record, "pandas.py,sha256=synthetic,10\n"); fs.writeFileSync(driver, "# synthetic fixed checker, never executed\n")
  process.env.KILLSTATA_DATA_DIR = data; process.env.KILLSTATA_PYTHON = binary; paths.harnessRoot = harness
  const body = "raise RuntimeError('POISON_IF_ANY_PYTHON_EXECUTES')\n", assets = ["method.py", "example.py", "check.py"].map(name => ({ path: name, sha256: sha(body), bytes: Buffer.byteLength(body) }))
  const draft: MethodPackageDraft = { schema: "killstata_method_draft", version: 1, name: "合成包", description: "无原研究数据", tags: [], inputContract: { description: "x", requiredColumns: ["x"], uniqueKeys: [] }, parameters: {}, entrypoint: "method.py", resultAdapter: { kind: "json", path: null }, dependencies: { pandas: "2.2.3" }, syntheticExample: "example.py", selfCheck: "check.py", validatorRef: { id: "unknown-validator", version: "1" }, applicability: "合成", limitations: ["未独立核验"], files: assets }
  for (const asset of assets) fs.writeFileSync(path.join(w.outputs, asset.path), body); const raw = doc(draft); fs.writeFileSync(path.join(w.outputs, "draft.json"), raw)
  const version = saveMethodVersion(w, { draftPath: "draft.json", expectedDraftSHA256: sha(raw), packageId: null, expectedRevision: 0, expectedContentHash: null })
  const privateInput = path.join(w.inputs, "PRIVATE_CANARY.csv"); fs.writeFileSync(privateInput, "PRIVATE_RESEARCH_MUST_NOT_BE_READ\n")
  const env = { schema: "killstata_method_environment", version: 1, pythonVersion: "3.13.0", executable: binary, dependencies: [{ name: "pandas", declared: "2.2.3", actual: "2.2.3" as string | null, metadataPath: metadata as string | null, recordPath: record as string | null }] }
  const state = { calls: [] as Run[], events: [] as string[], closeCalls: 0, closed: false, modelRequests: false, cleanupError: false, result: { exitCode: 0 as number | null, stdout: "script log\n", stderr: "SYNTHETIC_PRIVATE_LOG", timedOut: false }, inspect: undefined as undefined | ((call: Run) => unknown | Promise<unknown>), handle: undefined as any }
  const roots = spyOn(environment, "pythonReadRoots").mockReturnValue([runtime])
  const start = spyOn(factory, "startMethodCheckWorker").mockImplementation(async (id: string, denied: readonly string[]) => {
    expect(denied).toContain(w.root); state.events.push("factory")
    const probeRoot = path.join(data, "probes", id), p = { root: probeRoot, inputs: path.join(probeRoot, "inputs"), outputs: path.join(probeRoot, "outputs"), repro: path.join(probeRoot, "repro"), codexHome: path.join(probeRoot, "codex-home"), deliveries: path.join(probeRoot, "deliveries") }; for (const d of Object.values(p)) fs.mkdirSync(d, { recursive: true, mode: 0o700 })
    const handle = { worker: { paths: p, async runVerificationCommand(command: string[], cwd: string, envVars: Record<string, string>, _timeout: number, signal: AbortSignal, current: () => boolean) { const call = { command, cwd, env: envVars, signal, current }; state.calls.push(call); state.events.push(command[3]!); await state.inspect?.(call); if (signal.aborted) throw Object.assign(Error("PRIVATE_CANARY cancelled"), { code: "verification_cancelled" }); if (command[3] === "environment") return { exitCode: 0, stdout: JSON.stringify(env) + "\n", stderr: "", timedOut: false }; return state.result } }, assertNoModelRequests() { if (state.modelRequests) throw Object.assign(Error("PRIVATE_CANARY model request"), { code: "method_check_model_request" }); state.events.push("no-model") }, async close() { state.closeCalls++; state.events.push("close"); state.closed = true; if (state.cleanupError) throw Error("PRIVATE_CANARY cleanup") } }
    state.handle = handle; return handle as any
  })
  return { data, w, runtime, harness, binary, metadata, record, driver, version, privateInput, env, state, start, roots }
}
async function refused(p: Promise<unknown>, code: string) { try { await p; throw Error("unexpected acceptance") } catch (error) { expect(error).toHaveProperty("code", code); expect(String(error)).not.toContain("PRIVATE_CANARY"); expect(String(error)).not.toContain("/Users/") } }
const args = (f: ReturnType<typeof fixture>) => [f.version.packageId, f.version.contentHash, { kind: "self_check" }] as const

test("闭字段/坏标识符在工厂和记录之前拒绝", async () => {
  const s = await api(), f = fixture(), service = new s.MethodPackageCheckService(f.w)
  for (const request of [null, [], {}, { kind: "independent" }, { kind: "self_check", command: "pass" }, { kind: "self_check", passed: true }, { kind: "self_check", environment: {} }, Object.assign(Object.create({ kind: "self_check" }), { unrelated: true })]) await refused(service.create(f.version.packageId, f.version.contentHash, request), "method_check_invalid")
  await refused(service.create("../bad", f.version.contentHash, { kind: "self_check" }), "method_check_invalid"); expect(f.start).not.toHaveBeenCalled(); expect(service.list(f.version.packageId, f.version.contentHash)).toEqual([])
}, 60_000)

test("确切包/驱动0444暂存，两个固定phase且close确认后才登记passed，原研究数据不读取", async () => {
  const s = await api(), f = fixture(), service = new s.MethodPackageCheckService(f.w), original = fs.readFileSync, reads: string[] = []
  const hook = spyOn(fs, "readFileSync").mockImplementation(((...input: Parameters<typeof fs.readFileSync>) => { reads.push(String(input[0])); return original(...input) }) as typeof fs.readFileSync)
  let record
  try { record = await service.create(...args(f)) } finally { hook.mockRestore() }
  expect(record).toMatchObject({ outcome: "passed", reasonCode: "script_completed", exitCode: 0, packageId: f.version.packageId, contentHash: f.version.contentHash, environment: { dependencies: [{ name: "pandas", declared: "2.2.3", actual: "2.2.3" }] } })
  expect(f.state.closed).toBe(true); expect(f.state.closeCalls).toBe(1); expect(f.state.calls.map(v => v.command[3])).toEqual(["environment", "self_check"]); expect(reads).not.toContain(f.privateInput)
  for (const c of f.state.calls) { expect(c.command.slice(0, 2)).toEqual([f.binary, "-I"]); expect(c.command).toHaveLength(5); expect(c.cwd).toBe(f.state.handle.worker.paths.repro); expect(c.env).toMatchObject({ PYTHONPATH: "", KILLSTATA_ENGINE_METHOD_ROOT: "" }); expect(fs.statSync(c.command[2]!).mode & 0o777).toBe(0o444); const manifest = JSON.parse(fs.readFileSync(c.command[4]!, "utf8")); expect(manifest).toEqual(f.version); for (const asset of manifest.draft.files) expect(fs.statSync(path.join(path.dirname(c.command[4]!), asset.path)).mode & 0o777).toBe(0o444) }
  expect(JSON.stringify(record)).not.toContain("SYNTHETIC_PRIVATE_LOG"); expect(service.list(f.version.packageId, f.version.contentHash)).toEqual([record]); expect(f.start).toHaveBeenCalledTimes(1)
}, 60_000)

test("脚本真实非0保存failed，包自写passed不能变成独立核验", async () => {
  const s = await api(), f = fixture(), service = new s.MethodPackageCheckService(f.w); f.state.result = { exitCode: 7, stdout: '{"passed":true,"independent":"passed"}', stderr: "", timedOut: false }
  const record = await service.create(...args(f)); expect(record).toMatchObject({ outcome: "failed", reasonCode: "script_failed", exitCode: 7 }); const records = await import("../src/method-check-records")
  expect(records.methodQualification(f.version.packageId, f.version.contentHash)).toEqual({ candidate: true, selfCheck: "failed", independent: "unverified" })
}, 60_000)

test("缺依赖/版本不符只运行environment，实际null不补0或版本", async () => {
  const s = await api()
  for (const actual of [null, "9.9.9"]) { const f = fixture(), service = new s.MethodPackageCheckService(f.w); f.env.dependencies[0]!.actual = actual; if (actual === null) { f.env.dependencies[0]!.metadataPath = null; f.env.dependencies[0]!.recordPath = null } else fs.writeFileSync(f.metadata, "Metadata-Version: 2.1\nName: pandas\nVersion: 9.9.9\n\n")
    await refused(service.create(...args(f)), "method_check_unavailable"); expect(f.state.calls).toHaveLength(1); expect(f.state.closeCalls).toBe(1); const record = service.list(f.version.packageId, f.version.contentHash)[0]!
    expect(record).toMatchObject({ outcome: "unavailable", reasonCode: "dependencies_unavailable", exitCode: null }); expect(record.environment!.dependencies[0]!.actual).toBe(actual)
  }
}, 60_000)

test("environment伪字段/错binary/外部metadata/links和真实版本矛盾均拒绝", async () => {
  const s = await api()
  for (const kind of ["extra", "binary", "outside", "symlink", "actual"] as const) { const f = fixture(), service = new s.MethodPackageCheckService(f.w)
    if (kind === "extra") (f.env as any).independent = "passed"; if (kind === "binary") f.env.executable = f.driver
    if (kind === "outside") f.env.dependencies[0]!.metadataPath = path.join(f.w.inputs, "PRIVATE_CANARY.csv")
    if (kind === "symlink") { fs.renameSync(f.metadata, f.metadata + ".saved"); fs.symlinkSync(f.metadata + ".saved", f.metadata) }
    if (kind === "actual") f.env.dependencies[0]!.actual = "9.9.9"
    await refused(service.create(...args(f)), "method_check_output_invalid"); expect(f.state.calls).toHaveLength(1); expect(service.list(f.version.packageId, f.version.contentHash).every(r => r.outcome !== "passed")).toBe(true)
  }
}, 60_000)

test("多个service实例同workspace+包hash互斥，关闭后锁释放", async () => {
  const s = await api(), f = fixture(), first = new s.MethodPackageCheckService(f.w), second = new s.MethodPackageCheckService(f.w); let release!: () => void, entered!: () => void
  const ready = new Promise<void>(r => { entered = r }), gate = new Promise<void>(r => { release = r }); f.state.inspect = async c => { if (c.command[3] === "environment") { entered(); await gate } }
  const pending = first.create(...args(f)); await ready; await refused(second.create(...args(f)), "method_check_running"); release(); await pending; f.state.inspect = undefined
  expect((await second.create(...args(f))).outcome).toBe("passed"); expect(f.start).toHaveBeenCalledTimes(2)
}, 60_000)

test("执行中取消和迟到scope变化不发布passed，未知exitCode保持null", async () => {
  const s = await api()
  for (const kind of ["cancel", "scope", "bad-exit", "timeout"] as const) { const f = fixture(), service = new s.MethodPackageCheckService(f.w), controller = new AbortController(); let current = true
    f.state.inspect = c => { if (c.command[3] === "self_check") { if (kind === "cancel") controller.abort(); if (kind === "scope") current = false } }; if (kind === "bad-exit") f.state.result.exitCode = null; if (kind === "timeout") f.state.result.timedOut = true
    await refused(service.create(...args(f), { signal: controller.signal, isCurrent: () => current }), kind === "cancel" ? "method_check_cancelled" : kind === "scope" ? "method_check_changed" : kind === "timeout" ? "method_check_timeout" : "method_check_output_invalid")
    const record = service.list(f.version.packageId, f.version.contentHash)[0]!; expect(record.outcome).not.toBe("passed"); if (kind === "bad-exit" || kind === "cancel") expect(record.exitCode).toBeNull(); expect(f.state.closeCalls).toBe(1)
  }
}, 60_000)

test("包/暂存/环境/checker在执行期间变化实际拒绝，保留非passed尝试", async () => {
  const s = await api()
  for (const kind of ["package", "staged", "environment", "checker", "python"] as const) { const f = fixture(), service = new s.MethodPackageCheckService(f.w)
    f.state.inspect = c => { if (c.command[3] !== "self_check") return; if (kind === "python") { process.env.KILLSTATA_PYTHON = f.driver; return }; const file = kind === "package" ? path.join(f.data, "method-packages", f.version.packageId, "versions", f.version.contentHash, "check.py") : kind === "staged" ? path.join(path.dirname(c.command[4]!), "check.py") : kind === "environment" ? f.metadata : f.driver; fs.chmodSync(file, 0o600); fs.writeFileSync(file, "changed during candidate execution") }
    await refused(service.create(...args(f)), "method_check_changed"); expect(service.list(f.version.packageId, f.version.contentHash)[0]).toMatchObject({ outcome: "unavailable", reasonCode: "source_changed" }); expect(f.state.closeCalls).toBe(1)
  }
}, 60_000)

test("cleanup未确认或出现模型请求不发布passed，错误不泄露异常原文", async () => {
  const s = await api()
  for (const kind of ["cleanup", "model"] as const) { const f = fixture(), service = new s.MethodPackageCheckService(f.w); if (kind === "cleanup") f.state.cleanupError = true; else f.state.modelRequests = true
    await refused(service.create(...args(f)), kind === "cleanup" ? "method_check_cleanup_unconfirmed" : "method_check_unavailable"); expect(service.list(f.version.packageId, f.version.contentHash)[0]).toMatchObject({ outcome: "unavailable", reasonCode: kind === "cleanup" ? "cleanup_unconfirmed" : "execution_unavailable" })
    if (kind === "cleanup") await refused(service.close(), "method_check_cleanup_unconfirmed"); else await service.close()
  }
}, 60_000)

test("close阻止新任务、取消自有命令并等待工厂清理，不关闭其他service", async () => {
  const s = await api(), f = fixture(), service = new s.MethodPackageCheckService(f.w), other = new s.MethodPackageCheckService(f.w); let entered!: () => void, release!: () => void
  const ready = new Promise<void>(r => { entered = r }), gate = new Promise<void>(r => { release = r }); f.state.inspect = async c => { if (c.command[3] === "environment") { entered(); await gate } }
  const pending = service.create(...args(f)); await ready; const result = pending.catch(e => e); const closing = service.close(); let ended = false; void closing.then(() => { ended = true }); await Promise.resolve(); expect(ended).toBe(false)
  await refused(service.create(...args(f)), "method_check_unavailable"); release(); await closing; expect((await result).code).toBe("method_check_cancelled"); expect(f.state.closeCalls).toBe(1)
  f.state.inspect = undefined; expect((await other.create(...args(f))).outcome).toBe("passed"); await other.close()
}, 60_000)

test("初始化/工厂错误固定映射，close在工厂未返回时仍等待其归还自有句柄", async () => {
  const s = await api(), f = fixture(), service = new s.MethodPackageCheckService(f.w), original = f.start.getMockImplementation()!; let resolve!: () => void
  const gate = new Promise<void>(r => { resolve = r }); f.start.mockImplementation(async (...input: Parameters<typeof factory.startMethodCheckWorker>) => { await gate; return original(...input) })
  const pending = service.create(...args(f)), result = pending.catch(e => e); const closing = service.close(); let done = false; void closing.then(() => { done = true }); await Promise.resolve(); expect(done).toBe(false); resolve(); await closing
  expect((await result).code).toBe("method_check_cancelled"); expect(f.state.closeCalls).toBe(1)
  const next = new s.MethodPackageCheckService(f.w); f.start.mockRejectedValue(Object.assign(Error("PRIVATE_CANARY initialization"), { code: "method_check_unavailable" })); await refused(next.create(...args(f)), "method_check_unavailable"); expect(next.list(f.version.packageId, f.version.contentHash).every(r => r.outcome !== "passed")).toBe(true)
}, 60_000)

test("保存版本新增白名单外文件时拒绝登记passed", async () => {
  const s = await api(), f = fixture(), service = new s.MethodPackageCheckService(f.w)
  f.state.inspect = call => { if (call.command[3] === "self_check") fs.writeFileSync(path.join(f.data, "method-packages", f.version.packageId, "versions", f.version.contentHash, "unexpected.py"), "# unexpected saved source\n") }
  await refused(service.create(...args(f)), "method_check_changed")
  expect(service.list(f.version.packageId, f.version.contentHash)).toMatchObject([{ outcome: "unavailable", reasonCode: "source_changed" }]); await service.close()
}, 60_000)

test("构造清理AggregateError的可信code持续传播到service.close", async () => {
  const s = await api(), f = fixture(), service = new s.MethodPackageCheckService(f.w), constructorError = Error("PRIVATE_CANARY constructor"), cleanupError = Error("PRIVATE_CANARY cleanup")
  const error = Object.assign(new AggregateError([constructorError, cleanupError], "PRIVATE_CANARY failed construction and cleanup"), { code: "method_check_cleanup_unconfirmed" })
  f.start.mockRejectedValue(error)
  await refused(service.create(...args(f)), "method_check_cleanup_unconfirmed"); await refused(service.close(), "method_check_cleanup_unconfirmed")
  expect(service.list(f.version.packageId, f.version.contentHash)).toMatchObject([{ outcome: "unavailable", reasonCode: "cleanup_unconfirmed", exitCode: null }]); expect(error.errors).toEqual([constructorError, cleanupError])
}, 60_000)

test("M3 runtime oracle validator descriptors preserve ar-f independence and delegate cleanly", async () => {
  const s = await api()
  expect(s.supportsRuntimeOracle({ id: "did2s-gmm", version: "1" })).toBe(true)
  expect(s.supportsRuntimeOracle({ id: "iv-2sls", version: "1" })).toBe(true)
  expect(s.supportsRuntimeOracle({ id: "rdd-sharp", version: "1" })).toBe(true)
  expect(s.supportsRuntimeOracle({ id: "psm-matching", version: "1" })).toBe(true)
  expect(s.supportsRuntimeOracle({ id: "ols-free", version: "1" })).toBe(true)
  expect(s.supportsRuntimeOracle({ id: "unknown-validator", version: "1" })).toBe(false)
  expect(s.supportsRuntimeOracle(null)).toBe(false)
  expect(s.resolveRuntimeOracleRef({ id: "did2s-gmm", version: "1" })).toEqual({ method: "did2s", oracleId: "builtin-did2s-v1" })

  const calls: any[] = []
  const fakeService = { async verifyOracle(threadId: string, req: any) { calls.push({ threadId, req }); return { ok: true } as any } } as any
  await refused(s.verifyMethodArtifactWithOracle(fakeService, randomUUID(), { id: "unknown-validator", version: "1" }, { dataPath: "inputs/d.csv", resultPath: "outputs/r.json", expectedResultSHA256: "a".repeat(64), spec: {}, checks: [] }), "method_check_invalid")
  const tid = randomUUID()
  await s.verifyMethodArtifactWithOracle(fakeService, tid, { id: "iv-2sls", version: "1" }, { dataPath: "inputs/d.csv", resultPath: "outputs/r.json", expectedResultSHA256: "a".repeat(64), spec: { dependentVar: "y" }, checks: ["row_permutation"] })
  expect(calls).toHaveLength(1)
  expect(calls[0]!.threadId).toBe(tid)
  expect(calls[0]!.req.method).toBe("iv_2sls")
}, 60_000)
