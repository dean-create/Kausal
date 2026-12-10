import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace } from "../src/workspaces"
import { reproEnv } from "../src/codex-home"

const savedData = process.env.KILLSTATA_DATA_DIR
const testDataDir = mkdtempSync(path.join(realpathSync(tmpdir()), "ks-verify-cmd-"))
process.env.KILLSTATA_DATA_DIR = testDataDir
afterEach(() => mock.restore())
afterAll(() => { if (savedData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = savedData; rmSync(testDataDir, { recursive: true, force: true }) })
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
const terminal = (exitCode = 0) => ({ exitCode, stdout: "", stderr: "" })
function fixture() {
  const worker: any = new WorkspaceWorker(createWorkspace("verification command fixture").id, { url: "http://127.0.0.1:1", token: "synthetic", modelId: "synthetic" })
  const calls: { method: string; params: any; timeout?: number }[] = [], executions: ReturnType<typeof deferred<any>>[] = [], events: any[] = []
  let terminate: () => unknown | Promise<unknown> = () => ({})
  const rpc = { request(method: string, params: any, timeout?: number) { calls.push({ method, params, timeout }); if (method === "command/exec") { const pending = deferred<any>(); executions.push(pending); return pending.promise }; if (method === "command/exec/terminate") return Promise.resolve().then(terminate); throw Error("unexpected RPC " + method) } }
  worker.rpc = rpc; worker.active.set("unrelated-research", "original-turn"); worker.subscribe((event: any) => events.push(event))
  worker.monitor.command = () => { throw Error("verification must not count a research command") }
  const controller = new AbortController(), scope = { current: true }
  const notify = (params: any, source = rpc) => worker.onNotification({ method: "command/exec/outputDelta", params }, source)
  const delta = (bytes: Buffer | string, stream = "stdout", source = rpc, processId = calls.find(call => call.method === "command/exec")?.params.processId) => notify({ processId, stream, deltaBase64: (typeof bytes === "string" ? Buffer.from(bytes) : bytes).toString("base64"), capReached: false }, source)
  const run = (signal = controller.signal, current = () => scope.current) => { expect(typeof worker.runVerificationCommand).toBe("function"); return worker.runVerificationCommand(["fixed-cli", "verify"], worker.paths.repro, { FIXED_VERIFICATION: "1" }, 35000, signal, current) as Promise<any> }
  const expectClean = () => { expect(worker.verificationCommands.size).toBe(0); expect(worker.activeTurns()).toEqual([{ threadId: "unrelated-research", turnId: "original-turn" }]); expect(events).toEqual([]); expect(calls.every(call => ["command/exec", "command/exec/terminate"].includes(call.method))).toBe(true) }
  return { worker, rpc, calls, executions, events, controller, scope, run, notify, delta, expectClean, terminate(fn: typeof terminate) { terminate = fn } }
}
async function errorCode(promise: Promise<any>, code: string) { const error = await promise.catch(error => error); expect(error).toMatchObject({ name: "VerificationCommandError", code }); expect(error.message).not.toContain("secret"); expect(error.message).not.toContain("/"); return error }

test("固定repro请求保留原env/cap/timeout，UTF8跨块与BOM原样返回且不进入研究事件", async () => {
  const f = fixture(), pending = f.run(); await tick(); const call = f.calls[0]!
  expect(call).toMatchObject({ method: "command/exec", params: { command: ["fixed-cli", "verify"], cwd: f.worker.paths.repro, env: { ...reproEnv(), FIXED_VERIFICATION: "1" }, permissionProfile: "repro", outputBytesCap: 200000, timeoutMs: 35000, streamStdoutStderr: true }, timeout: 65000 })
  expect(call.params.processId).toMatch(/^[a-f0-9-]{36}$/); expect(call.params).not.toHaveProperty("sandboxPolicy")
  const bytes = Buffer.from("\ufeffA🧪\r\nΩ"), err = Buffer.from("警告🧭")
  f.delta(bytes.subarray(0, 5)); f.delta(bytes.subarray(5)); f.delta(err.subarray(0, 4), "stderr"); f.delta(err.subarray(4), "stderr")
  f.delta("foreign", "stdout", {} as any); f.delta("foreign", "stdout", f.rpc, "another-command")
  f.executions[0]!.resolve(terminal()); expect(await pending).toEqual({ exitCode: 0, stdout: bytes.toString(), stderr: err.toString(), timedOut: false }); f.expectClean()
})
test("早期abort在ensure前拒绝，0执行/0listener", async () => {
  const f = fixture(), ensure = spyOn(f.worker, "ensure"), add = spyOn(f.controller.signal, "addEventListener"); f.controller.abort()
  await errorCode(f.run(), "verification_cancelled"); expect(ensure).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled(); expect(f.calls).toEqual([]); f.expectClean()
})
test("ensure await期间abort，ensure后重新核验且不执行", async () => {
  const f = fixture(), gate = deferred<void>(); f.worker.ensure = async () => gate.promise
  const pending = f.run().catch(error => error); f.controller.abort(); gate.resolve(); await errorCode(pending, "verification_cancelled"); expect(f.calls).toEqual([]); f.expectClean()
})
test("失效workspace在ensure前或之后都拒绝，无成功或执行", async () => {
  for (const after of [false, true]) { const f = fixture(); if (after) f.worker.ensure = async () => { f.scope.current = false }; else f.scope.current = false
    await errorCode(f.run(), "verification_changed"); expect(f.calls).toEqual([]); f.expectClean() }
})
test("取消ack不等于终态：仅原RPC自有ID terminate，原exec结束后才报cancelled并摘listener", async () => {
  const f = fixture(), add = spyOn(f.controller.signal, "addEventListener"), remove = spyOn(f.controller.signal, "removeEventListener"); let finished = false
  const pending = f.run().catch(error => error).then(result => { finished = true; return result }); await tick(); f.delta("READY\n"); f.controller.abort(); await tick()
  expect(f.calls.filter(call => call.method === "command/exec/terminate")).toEqual([{ method: "command/exec/terminate", params: { processId: f.calls[0]!.params.processId }, timeout: 10000 }]); expect(finished).toBe(false)
  f.executions[0]!.resolve(terminal(137)); await errorCode(pending, "verification_cancelled"); expect(add).toHaveBeenCalledTimes(1); expect(remove).toHaveBeenCalledTimes(1); expect(remove.mock.calls[0]![1]).toBe(add.mock.calls[0]![1]); f.expectClean()
})
test("尚未注册的初次terminate失败：只有匹配原RPC+ID的启动delta才重试一次", async () => {
  const f = fixture(); let tries = 0; f.terminate(() => { if (++tries === 1) throw Error(`command/exec/terminate: no active command/exec for process id "${f.calls[0]!.params.processId}"`); return {} })
  const pending = f.run().catch(error => error); await tick(); f.controller.abort(); await tick(); expect(tries).toBe(1)
  f.delta("READY\n", "stdout", {} as any); f.delta("READY\n", "stdout", f.rpc, "other"); await tick(); expect(tries).toBe(1)
  f.delta("READY\n"); await tick(); expect(tries).toBe(2); f.delta("more\n"); await tick(); expect(tries).toBe(2)
  f.executions[0]!.resolve(terminal(137)); await errorCode(pending, "verification_cancelled"); f.expectClean()
})
test("启动delta先于初次terminate失败回调到达，仍只重试一次", async () => {
  const f = fixture(), first = deferred<unknown>(); let tries = 0; f.terminate(() => ++tries === 1 ? first.promise : {})
  const pending = f.run().catch(error => error); await tick(); f.controller.abort(); await tick(); f.delta("READY\n"); first.reject(Error(`command/exec/terminate: no active command/exec for process id "${f.calls[0]!.params.processId}"`)); await tick(); expect(tries).toBe(2)
  f.executions[0]!.resolve(terminal(137)); await errorCode(pending, "verification_cancelled"); f.expectClean()
})
test("已启动后的terminate失败不做盲目重试；exec无真实终态拒绝不能伪报cancelled", async () => {
  const f = fixture(); f.terminate(() => { throw Error("/secret/terminate") }); const pending = f.run().catch(error => error); await tick(); f.delta("READY\n"); f.controller.abort(); await tick(); f.delta("later\n"); await tick()
  expect(f.calls.filter(call => call.method === "command/exec/terminate")).toHaveLength(1); f.executions[0]!.reject(Error("/secret/timeout")); await errorCode(pending, "verification_failed"); f.expectClean()
})
test("初次terminate若不是未注册错误，后续READY也不重试", async () => {
  const f = fixture(); f.terminate(() => { throw Error("/secret/control failed") }); const pending = f.run().catch(error => error); await tick(); f.controller.abort(); await tick(); f.delta("READY\n"); await tick()
  expect(f.calls.filter(call => call.method === "command/exec/terminate")).toHaveLength(1); f.executions[0]!.reject(Error("/secret/no terminal")); await errorCode(pending, "verification_failed"); f.expectClean()
})
test("两个并行验证只取消自身；不同ID输出隔离且不触原研究动作", async () => {
  const f = fixture(), other = new AbortController(), one = f.run().catch(error => error), two = f.run(other.signal); await tick(); const [a, b] = f.calls
  expect(a!.params.processId).not.toBe(b!.params.processId); f.delta("one", "stdout", f.rpc, a!.params.processId); f.delta("two", "stdout", f.rpc, b!.params.processId); f.controller.abort(); await tick()
  expect(f.calls.filter(call => call.method === "command/exec/terminate").map(call => call.params.processId)).toEqual([a!.params.processId]); f.executions[0]!.resolve(terminal(137)); f.executions[1]!.resolve(terminal())
  await errorCode(one, "verification_cancelled"); expect(await two).toMatchObject({ stdout: "two", exitCode: 0 }); f.expectClean()
})
for (const [name, params, code] of [
  ["bad_base64", { stream: "stdout", deltaBase64: "@@secret", capReached: false }, "verification_output_invalid"],
  ["bad_stream", { stream: "private", deltaBase64: "YQ==", capReached: false }, "verification_output_invalid"],
  ["bad_flag", { stream: "stdout", deltaBase64: "YQ==", capReached: "false" }, "verification_output_invalid"],
  ["native_truncated", { stream: "stdout", deltaBase64: "YQ==", capReached: true }, "verification_output_limit"],
  ["over_limit", { stream: "stdout", deltaBase64: Buffer.alloc(200001, 97).toString("base64"), capReached: false }, "verification_output_limit"],
] as const) test(`${name}真拒绝并只取消自身，不能截断成成功`, async () => {
  const f = fixture(); let finished = false; const pending = f.run().catch(error => error).then(result => { finished = true; return result }); await tick(); f.notify({ processId: f.calls[0]!.params.processId, ...params }); await tick()
  expect(f.calls.filter(call => call.method === "command/exec/terminate")).toHaveLength(1); expect(finished).toBe(false); f.executions[0]!.resolve(terminal(137)); await errorCode(pending, code); f.expectClean()
})
test("恰好每流200000字节保留，不把两流误当共享截断", async () => {
  const f = fixture(), pending = f.run(); await tick(); f.delta(Buffer.alloc(200000, 97)); f.delta(Buffer.alloc(200000, 98), "stderr"); f.executions[0]!.resolve(terminal()); const result = await pending
  expect(result.stdout).toBe("a".repeat(200000)); expect(result.stderr).toBe("b".repeat(200000)); expect(f.calls).toHaveLength(1); f.expectClean()
})
test("终态不完整UTF8或非空buffered字段不能伪装无损成功", async () => {
  for (const bad of ["utf8", "buffered"] as const) { const f = fixture(), pending = f.run().catch(error => error); await tick(); if (bad === "utf8") f.delta(Buffer.from([0xf0, 0x9f])); f.executions[0]!.resolve({ ...terminal(), stdout: bad === "buffered" ? "secret" : "" }); await errorCode(pending, "verification_output_invalid"); f.expectClean() }
})
test("原RPC替换后的输出不污染新RPC；原终态也不能发布成功", async () => {
  const f = fixture(), pending = f.run().catch(error => error); await tick(); const nextCalls: any[] = []; f.worker.rpc = { request(...args: any[]) { nextCalls.push(args); return Promise.resolve({}) } }
  f.executions[0]!.resolve(terminal()); await errorCode(pending, "verification_changed"); expect(nextCalls).toEqual([]); f.expectClean()
})
test("workspace在输出await中失效即只取消原自有ID并报changed", async () => {
  const f = fixture(); let finished = false; const pending = f.run().catch(error => error).then(result => { finished = true; return result }); await tick(); f.scope.current = false; f.delta("READY\n"); await tick(); expect(finished).toBe(false); expect(f.calls.filter(call => call.method === "command/exec/terminate")).toHaveLength(1); f.executions[0]!.resolve(terminal(137)); await errorCode(pending, "verification_changed"); f.expectClean()
})
test("清理后无RPC且没有自有job的迟到delta应直接忽略", () => {
  const f = fixture(); f.worker.rpc = undefined
  expect(() => f.worker.onNotification({ method: "command/exec/outputDelta", params: { processId: "unknown", stream: "stdout", deltaBase64: "YQ==", capReached: false } })).not.toThrow()
})
test("Worker cleanup使本地任务失效，不等待原RPC全局超时或谎报cancelled", async () => {
  const f = fixture(), pending = f.run().catch(error => error); await tick(); f.worker.active.clear(); f.worker.cleanup(); await errorCode(pending, "verification_changed"); expect(f.worker.verificationCommands.size).toBe(0); f.executions[0]!.reject(Error("/secret/disconnected"))
})
test("原exec接口仍buffered/repro原样，不接入verification map或stream", async () => {
  const f = fixture(), pending = f.worker.exec(["old"], f.worker.paths.repro, 100, { OLD: "1" }); const call = f.calls[0]!
  expect(call.params).toEqual({ command: ["old"], cwd: f.worker.paths.repro, env: { ...reproEnv(), OLD: "1" }, permissionProfile: "repro", timeoutMs: 100, outputBytesCap: 200000 }); f.executions[0]!.resolve({ exitCode: 0, stdout: "old", stderr: "", }); expect(await pending).toEqual({ exitCode: 0, stdout: "old", stderr: "", timedOut: false }); expect(f.worker.verificationCommands?.size ?? 0).toBe(0)
})
