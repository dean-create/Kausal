// 仅替身factory/exec与合成文件；不启动Native或真实资源试验。
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import * as childProcess from "node:child_process"
const parent = process.env.KILLSTATA_CANARY_TEST_ROOT ?? path.resolve(import.meta.dir, "../../.cache/resource-canary-tests")
const factoryFile = fs.realpathSync(path.resolve(import.meta.dir, "../../apps/gateway/src/method-check-worker.ts"))
const originalFactory = { ...await import(factoryFile) }
const LIMIT = 1024*1024
let state: any, saved: Record<string, string | undefined>, spawn: ReturnType<typeof spyOn>
const frame = (mode: string, values: any = {}) => ({ schema: "killstata_offline_resource_canary", version: 1, mode, event: "result", result: "blocked", reason: mode+"_denied",
  soft: 0, hard: 0, attempted: true, childCreated: false, childWaited: false, childExitCode: null, bytes: null, cpuSeconds: null, ...values })
const lines = (...values: any[]) => values.map(value => JSON.stringify(value)).join("\n")+"\n"
mock.module(factoryFile, () => ({ startMethodCheckWorker: async (id: string, denied: string[]) => {
  state.factories++; state.denied = denied
  if (state.factoryError) throw Object.assign(Error("PRIVATE_CONSTRUCTOR"), { code: state.factoryError })
  const root = path.join(process.env.KILLSTATA_DATA_DIR!, "probes", id)
  const p = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const dir of Object.values(p)) fs.mkdirSync(dir, { recursive: true })
  state.paths = p; state.onFactory?.()
  return { worker: { paths: p, async runVerificationCommand(command: string[], cwd: string, env: any, timeout: number, signal: AbortSignal, current: () => boolean) {
    const mode = command[4]!; state.calls.push({ command, cwd, env, timeout, signal }); state.events.push(mode)
    state.onCall?.(mode, command, signal, current)
    if (state.throwExec) throw Object.assign(Error("PRIVATE_EXEC"), { code: state.throwExec })
    let stdout = lines(frame(mode)), exitCode: number | null = 0
    if (mode === "cpu") { stdout = lines(frame(mode, { event: "armed", result: null, reason: "limit_armed", soft: 1, hard: 2 }), frame(mode, { event: "soft", result: null, reason: "soft_signal", soft: 1, hard: 2, cpuSeconds: 1.01 })); exitCode = 137 }
    if (mode === "file") { stdout = lines(frame(mode, { result: "enforced", reason: "file_limit_enforced", soft: LIMIT, hard: LIMIT, bytes: LIMIT })); if (!state.missingFile) fs.writeFileSync(path.join(p.repro, "resource-canary-file.bin"), Buffer.alloc(state.wrongSize ? 1 : LIMIT)) }
    if (mode === "fork" && state.allowed) stdout = lines(frame(mode, { result: "allowed", reason: "fork_allowed", childCreated: true, childWaited: true, childExitCode: 0 }))
    if (mode === "fork" && state.waitFailed) stdout = lines(frame(mode, { result: "unavailable", reason: "child_wait_failed", childCreated: true }))
    if (mode === "cpu" && state.fakeCpu) { stdout = lines(frame(mode, { result: "enforced", reason: "limit_armed", soft: 1, hard: 2 })); exitCode = 0 }
    if (mode === "cpu" && state.noSoft) stdout = lines(frame(mode, { event: "armed", result: null, reason: "limit_armed", soft: 1, hard: 2 }))
    if (state.noTerminal) exitCode = null
    if (state.overOutput) stdout = "x".repeat(200001)
    return { exitCode, stdout, stderr: "", timedOut: !!state.timedOut }
  } }, assertNoModelRequests() { state.events.push("no-model"); if (state.modelRequest) throw Object.assign(Error("PRIVATE_MODEL"), { code: "method_check_model_request" }) }, async close() { state.events.push("close"); state.closed = true; if (state.modelRequestOnClose) state.modelRequest = true; if (state.closeError) throw Error("PRIVATE_CLEANUP") } }
} }))
afterAll(() => mock.module(factoryFile, () => originalFactory))
beforeEach(() => {
  fs.mkdirSync(parent, { recursive: true }); const directory = fs.mkdtempSync(path.join(parent, "case-"))
  saved = Object.fromEntries(["KILLSTATA_DATA_DIR", "KILLSTATA_PYTHON"].map(key => [key, process.env[key]]))
  process.env.KILLSTATA_DATA_DIR = path.join(directory, "data"); process.env.KILLSTATA_PYTHON = path.join(directory, "synthetic-python")
  fs.writeFileSync(process.env.KILLSTATA_PYTHON, "trusted binary pin fixture")
  state = { factories: 0, calls: [], events: [], closed: false }
  spyOn(process, "geteuid").mockReturnValue(501)
  spawn = spyOn(childProcess, "spawn").mockImplementation((() => { throw Error("Native forbidden in unit") }) as any)
})
afterEach(() => { expect(spawn).not.toHaveBeenCalled(); mock.restore(); for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value })
async function api() { expect(fs.existsSync(path.join(import.meta.dir, "resource-canary.ts")), "restricted canary runner is missing").toBe(true); return import("./resource-canary") }

test("四固定独立命令/真实终态/close后文件证据，只返回局部能力不授执行权", async () => {
  const { runResourceCanary } = await api(), report = await runResourceCanary()
  expect(state.calls.map((call: any) => call.command[4])).toEqual(["fork", "spawn", "cpu", "file"])
  expect(state.calls.every((call: any) => call.command.length === 5 && call.command[0] === process.env.KILLSTATA_PYTHON && call.command[1] === "-I" && call.command[2] === "-B" && call.cwd === state.paths.repro && call.timeout > 0 && call.timeout <= 10000)).toBe(true)
  expect(fs.statSync(state.calls[0].command[3]).mode & 0o777).toBe(0o444)
  expect(state.closed).toBe(true); expect(report.cleanup).toBe("confirmed"); expect(report.outcome).toBe("observed")
  expect(report.capabilities).toEqual({ forkBlocked: true, spawnBlocked: true, cpuHardLimit: true, fileLimit: true })
  expect(report.authority).toBe("none"); expect(report.unverified).toContain("scientific_threads")
  expect(JSON.stringify(report)).not.toContain("offline_passed")
})
test("意外允许的固定子wait确认后如实false", async () => {
  state.allowed = true; const report = await (await api()).runResourceCanary()
  expect(report.outcome).toBe("observed"); expect(report.capabilities.forkBlocked).toBe(false)
  expect(report.modes.fork.childWaited).toBe(true); expect(state.closed).toBe(true)
})
for (const kind of ["fakeCpu", "noSoft", "missingFile", "wrongSize", "noTerminal", "overOutput"] as const) test(`${kind}不能靠JSON或缺证据肯定能力`, async () => {
  state[kind] = true; const report = await (await api()).runResourceCanary()
  expect(report.outcome).toBe("unavailable"); expect(state.closed).toBe(true)
  if (kind === "fakeCpu" || kind === "noSoft") expect(report.capabilities.cpuHardLimit).toBeNull()
  if (kind === "missingFile" || kind === "wrongSize") expect(report.capabilities.fileLimit).toBeNull()
  expect(JSON.stringify(report)).not.toContain("PRIVATE_")
})
for (const kind of ["waitFailed", "closeError", "modelRequest", "timedOut"] as const) test(`${kind}不能输出可用能力或省略清理`, async () => {
  state[kind] = true; const report = await (await api()).runResourceCanary()
  expect(report.outcome).not.toBe("observed"); expect(state.closed).toBe(true)
  if (kind === "waitFailed" || kind === "closeError") { expect(report.cleanup).toBe("unconfirmed"); expect(Object.values(report.capabilities).every(value => value === null)).toBe(true) }
  expect(JSON.stringify(report)).not.toContain("PRIVATE_")
})
test("取消/当前性变化与stage漂移只终止自有句柄且不继续后续mode", async () => {
  const controller = new AbortController(); state.onCall = () => controller.abort()
  const report = await (await api()).runResourceCanary({ signal: controller.signal })
  expect(report.outcome).toBe("cancelled"); expect(state.calls).toHaveLength(1); expect(state.closed).toBe(true)
})
test("stage内容变化拒绝，原源码不修改", async () => {
  state.onCall = (_mode: string, command: string[]) => { fs.chmodSync(command[3]!, 0o600); fs.writeFileSync(command[3]!, "tampered stage") }
  const report = await (await api()).runResourceCanary()
  expect(report.outcome).toBe("unavailable"); expect(state.calls).toHaveLength(1); expect(state.closed).toBe(true)
})
test("早期abort/非当前/自由argv选项均0factory", async () => {
  const run = (await api()).runResourceCanary, controller = new AbortController(); controller.abort()
  expect((await run({ signal: controller.signal })).outcome).toBe("cancelled")
  expect((await run({ isCurrent: () => false })).outcome).toBe("unavailable")
  expect((await run({ command: ["PRIVATE_ARGV"] } as any)).outcome).toBe("unavailable")
  expect(state.factories).toBe(0)
})
test("原helper取消异常保持cancelled而非泛化unavailable", async () => {
  const controller = new AbortController(); state.onCall = () => controller.abort(); state.throwExec = "verification_cancelled"
  const report = await (await api()).runResourceCanary({ signal: controller.signal })
  expect(report.outcome).toBe("cancelled"); expect(state.closed).toBe(true)
})
test("构造阶段cleanup_unconfirmed不能被无handle的finally覆盖", async () => {
  state.factoryError = "method_check_cleanup_unconfirmed"
  const report = await (await api()).runResourceCanary()
  expect(report.cleanup).toBe("unconfirmed"); expect(report.outcome).toBe("unavailable")
  expect(Object.values(report.capabilities).every(value => value === null)).toBe(true)
})
test("close后发现模型请求时聚合能力必须全部撤为unknown", async () => {
  state.modelRequestOnClose = true
  const report = await (await api()).runResourceCanary()
  expect(state.closed).toBe(true); expect(report.outcome).toBe("unavailable")
  expect(Object.values(report.capabilities).every(value => value === null)).toBe(true)
})
