import { expect, test } from "bun:test"
import { WorkspaceWorker } from "../src/worker"
import { reproEnv } from "../src/codex-home"

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes }); return { promise, resolve } }
const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
const terminal = (exitCode = 0) => ({ exitCode, stdout: "", stderr: "" })
type Context = Readonly<{ rpcEpoch: string; processId: string; nativePid: number }>
type Observer = { onBound(context: Context): void; onBytes(context: Context & Readonly<{ stream: "stdout" | "stderr" }>, bytes: Buffer): void }
function fixture(pid: unknown = 4321, rejectChild = false) {
  // No constructor, workspace IO, Native, process sampling or signals.
  const worker: any = Object.create(WorkspaceWorker.prototype)
  worker.verificationCommands = new Map(); worker.rpcInstances = new WeakMap(); worker.ensure = async () => {}
  const calls: { method: string; params: any; timeout?: number; rpc: any }[] = [], executions: ReturnType<typeof deferred<any>>[] = []
  let childReads = 0
  const makeRPC = () => {
    const rpc: any = { get child() { childReads++; if (rejectChild) throw Error("child must not be read"); return { pid } }, request(method: string, params: any, timeout?: number) {
      calls.push({ method, params, timeout, rpc })
      if (method === "command/exec") { const pending = deferred<any>(); executions.push(pending); return pending.promise }
      if (method === "command/exec/terminate") return Promise.resolve({})
      throw Error("unexpected RPC")
    } }
    return rpc
  }
  const rpc = makeRPC(); worker.rpc = rpc
  const controller = new AbortController(), scope = { current: true }
  const run = (observer?: Observer) => worker.runVerificationCommand(["fixed-cli", "verify"], "/synthetic/repro", { FIXED_VERIFICATION: "1" }, 35000, controller.signal, () => scope.current, observer) as Promise<any>
  const notify = (params: any, source = rpc) => worker.onNotification({ method: "command/exec/outputDelta", params }, source)
  const delta = (text: string | Buffer, stream = "stdout", source = rpc, processId = calls.find(call => call.method === "command/exec")?.params.processId) => notify({ processId, stream, deltaBase64: (typeof text === "string" ? Buffer.from(text) : text).toString("base64"), capReached: false }, source)
  const finishAll = () => { for (const pending of executions) pending.resolve(terminal()) }
  return { worker, rpc, makeRPC, calls, executions, controller, scope, run, notify, delta, finishAll, childReads: () => childReads }
}
function expectError(error: any, code: string) { expect(error).toMatchObject({ name: "VerificationCommandError", code }); expect(error.message).not.toContain("secret"); expect(error.message).not.toContain("/") }

test("旧六参无observer不读child，原请求与流式结果保持", async () => {
  const f = fixture(undefined, true), pending = f.run(); await tick(); const call = f.calls[0]!
  expect(call.method).toBe("command/exec"); expect(call.timeout).toBe(65000)
  expect(call.params).toEqual({ command: ["fixed-cli", "verify"], cwd: "/synthetic/repro", env: { ...reproEnv(), FIXED_VERIFICATION: "1" }, permissionProfile: "repro", processId: call.params.processId, streamStdoutStderr: true, timeoutMs: 35000, outputBytesCap: 200000 })
  f.delta("\ufeffA🧪\r\nΩ"); f.delta("警告", "stderr"); f.finishAll()
  expect(await pending).toEqual({ exitCode: 0, stdout: "\ufeffA🧪\r\nΩ", stderr: "警告", timedOut: false }); expect(f.childReads()).toBe(0); expect(f.worker.verificationCommands.size).toBe(0)
})

test("bound在submit前且RPC epoch稳定，冻结context与bytes副本不污染结果", async () => {
  const f = fixture(), bounds: Context[] = [], observed: { context: any; bytes: Buffer; original: string }[] = []
  const observer: Observer = { onBound(context) { expect(f.calls.filter(call => call.method === "command/exec")).toHaveLength(bounds.length); expect(Object.isFrozen(context)).toBe(true); bounds.push(context) }, onBytes(context, bytes) {
    expect(Object.isFrozen(context)).toBe(true); observed.push({ context, bytes, original: bytes.toString("hex") }); bytes.fill(120)
  } }
  const pending = f.run(observer); await tick(); f.delta("answer"); f.delta("warning", "stderr"); f.finishAll(); expect(await pending).toMatchObject({ stdout: "answer", stderr: "warning" })
  expect(bounds).toHaveLength(1); expect(bounds[0]).toEqual({ rpcEpoch: expect.stringMatching(/^[a-f0-9-]{36}$/), processId: f.calls[0]!.params.processId, nativePid: 4321 })
  expect(observed.map(value => [value.context.stream, value.original])).toEqual([["stdout", Buffer.from("answer").toString("hex")], ["stderr", Buffer.from("warning").toString("hex")]])
  expect(Object.keys(observed[0]!.context).sort()).toEqual(["nativePid", "processId", "rpcEpoch", "stream"])
  expect(observed[0]!.context).toMatchObject(bounds[0]!); expect(observed[0]!.context).not.toBe(bounds[0]); observed[0]!.bytes.fill(121)
  f.worker.bootId = "changed"; const second = f.run(observer); await tick(); f.executions[1]!.resolve(terminal()); await second
  f.worker.rpc = f.makeRPC(); const third = f.run(observer); await tick(); f.executions[2]!.resolve(terminal()); await third
  expect(bounds[1]!.rpcEpoch).toBe(bounds[0]!.rpcEpoch); expect(bounds[2]!.rpcEpoch).not.toBe(bounds[0]!.rpcEpoch); expect(new Set(bounds.map(value => value.processId)).size).toBe(3)
})

test("bound抛错或async/thenable/其他返回值在submit前固定拒绝", async () => {
  let thenReads = 0
  for (const callback of [() => { throw Error("/secret/bound") }, () => Promise.reject(Error("/secret/async")), () => ({ get then() { thenReads++; throw Error("must not execute thenable") } }), () => 1]) {
    const f = fixture(), pending = f.run({ onBound: callback as any, onBytes() {} }).catch(error => error); await tick(); f.finishAll(); const outcome = await pending
    expectError(outcome, "verification_failed"); expect(f.calls).toEqual([]); expect(f.worker.verificationCommands.size).toBe(0)
  }
  expect(thenReads).toBe(0)
})

test("bound回调重入取消或切换scope/RPC，重新核验而不提交", async () => {
  for (const action of ["abort", "scope", "rpc"] as const) {
    const f = fixture(), pending = f.run({ onBound() { if (action === "abort") f.controller.abort(); else if (action === "scope") f.scope.current = false; else f.worker.rpc = f.makeRPC() }, onBytes() { throw Error("unexpected bytes") } }).catch(error => error)
    await tick(); f.finishAll(); expectError(await pending, action === "abort" ? "verification_cancelled" : "verification_changed"); expect(f.calls).toEqual([]); expect(f.worker.verificationCommands.size).toBe(0)
  }
})

test("bytes回调抛错/async/thenable只取消原UUID，等原终态且无后续交付", async () => {
  let thenReads = 0
  for (const callback of [() => { throw Error("/secret/bytes") }, () => Promise.reject(Error("/secret/async")), () => ({ get then() { thenReads++; throw Error("must not execute thenable") } })]) {
    const f = fixture(); let delivered = 0, settled = false
    const pending = f.run({ onBound() {}, onBytes() { delivered++; return callback() as any } }).catch(error => error).then(value => { settled = true; return value }); await tick()
    const original = f.calls[0]!; f.delta("first"); f.delta("late"); await tick(); const beforeTerminal = settled
    f.executions[0]!.resolve(terminal(137)); const error = await pending
    expect(delivered).toBe(1); expect(beforeTerminal).toBe(false); expectError(error, "verification_failed")
    expect(f.calls.filter(call => call.method === "command/exec/terminate")).toEqual([{ method: "command/exec/terminate", params: { processId: original.params.processId }, timeout: 10000, rpc: f.rpc }])
    f.delta("after terminal"); expect(delivered).toBe(1); expect(f.worker.verificationCommands.size).toBe(0)
  }
  expect(thenReads).toBe(0)
})

test("bytes取消重入或换scope/RPC后不再交付，取消只用捕获的RPC与UUID", async () => {
  for (const action of ["abort", "scope", "rpc"] as const) {
    const f = fixture(); let delivered = 0
    const pending = f.run({ onBound() {}, onBytes() { delivered++; if (action === "abort") f.controller.abort(); else if (action === "scope") f.scope.current = false; else f.worker.rpc = f.makeRPC() } }).catch(error => error)
    await tick(); const original = f.calls[0]!; f.delta("first"); f.delta("late"); f.delta("new rpc", "stdout", f.worker.rpc); await tick(); f.executions[0]!.resolve(terminal(137))
    expectError(await pending, action === "abort" ? "verification_cancelled" : "verification_changed"); expect(delivered).toBe(1)
    const cancellations = f.calls.filter(call => call.method === "command/exec/terminate"); expect(cancellations).toHaveLength(1); expect(cancellations[0]!.rpc).toBe(original.rpc); expect(cancellations[0]!.params).toEqual({ processId: original.params.processId })
  }
})

test("外来RPC/UUID及终态后输出不给observer，校验失败/超cap后也不再交付", async () => {
  const f = fixture(); let delivered = 0
  const pending = f.run({ onBound() {}, onBytes() { delivered++ } }); await tick()
  f.delta("foreign rpc", "stdout", f.makeRPC()); f.delta("foreign UUID", "stdout", f.rpc, "another-command"); expect(delivered).toBe(0)
  f.delta("valid"); f.finishAll(); await pending; f.delta("late"); expect(delivered).toBe(1)
  for (const [params, code] of [
    [{ stream: "private", deltaBase64: "YQ==", capReached: false }, "verification_output_invalid"],
    [{ stream: "stdout", deltaBase64: "@@", capReached: false }, "verification_output_invalid"],
    [{ stream: "stdout", deltaBase64: "YQ==", capReached: true }, "verification_output_limit"],
    [{ stream: "stdout", deltaBase64: Buffer.alloc(200001, 97).toString("base64"), capReached: false }, "verification_output_limit"],
  ] as const) {
    const bad = fixture(); let count = 0; const result = bad.run({ onBound() {}, onBytes() { count++ } }).catch(error => error); await tick()
    bad.notify({ processId: bad.calls[0]!.params.processId, ...params }); bad.delta("later"); bad.finishAll(); expectError(await result, code); expect(count).toBe(0)
  }
})

test("observer缺原nativePid时拒绝且不执行，不凭文本补身份", async () => {
  for (const pid of [null, 0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const f = fixture(pid); let bound = 0; const result = f.run({ onBound() { bound++ }, onBytes() {} }).catch(error => error); await tick(); f.finishAll()
    expectError(await result, "verification_failed"); expect(bound).toBe(0); expect(f.calls).toEqual([])
  }
})
