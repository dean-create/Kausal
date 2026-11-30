import { expect, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { CapabilityStore } from "../src/capabilities"
import { endpointId } from "../../../packages/model-adapter/src/accounting"

const cache = path.resolve(import.meta.dir, "../../../.cache/capability-controller-tests"), file = path.join(import.meta.dir, "../src/capability-controller.ts"), A = "a".repeat(64), B = "b".repeat(64)
fs.mkdirSync(cache, { recursive: true })
async function api() { expect(fs.existsSync(file), "four capability controller is missing").toBe(true); return import("../src/capability-controller") }
type Fault = "none" | "forged_readback" | "wrong_wire_id" | "extra_fetch" | "unknown_cancel" | "cleanup" | "callback_fault" | "missing_prompt_nonce" | "bad_wire_cap" | "late_turn_started" | "parallel_chain" | "legacy_ids" | "legacy_wrong_text" | "legacy_wrong_output" | "legacy_hidden_commands"
function fixture(fault: Fault = "none") {
  const root = fs.mkdtempSync(path.join(cache, "probe-")), store = new CapabilityStore(root), state = { bindingId: A, current: true, inputs: "", captures: 0, workers: 0, threads: 0, actual: 0, interrupts: 0, closed: 0, reserved: [] as any[], settled: [] as any[], privateNonces: [] as string[], observers: [] as any[], metas: [] as any[], inspect: undefined as undefined | ((step: string) => void) }
  const original = { maxOutputTokens: 1024, reserve(meta: any) { state.reserved.push({ ...meta }) }, settle(meta: any, terminal: any) { state.settled.push({ requestId: meta.requestId, outcome: terminal.outcome }) } }
  const metadata = () => ({ availability: "available" as const, bindingId: state.bindingId, providerId: "synthetic", modelId: "synthetic-probe-model" })
  const source = { async metadata() { return metadata() }, async capture(id: string) { state.captures++; if (id !== state.bindingId) return { availability: "unavailable" as const, reasonCode: "binding_mismatch" }; const bindingId = id; return { ...metadata(), upstream: Object.freeze({ baseURL: "https://synthetic.invalid/v1", apiKey: "SYNTHETIC_PRIVATE_KEY", model: "synthetic-probe-model" }), accounting: original, deniedRoots: [], expectedCodexVersion: "0.166.0", isCurrent: () => state.current && state.bindingId === bindingId } } }
  const factory = async (target: any, options: any) => {
    state.workers++; const inputs = path.join(root, "probes", options.runId, "inputs"); state.inputs = inputs; fs.mkdirSync(inputs, { recursive: true }); const histories = new Map<string, any>(), threadOrder = new Map<string, number>(), listeners = new Set<(event: any) => void>(); let seq = 0, active: any = null
    state.observers.push(options.probeObserve)
    const emit = (body: any) => { const event = { ...body, seq: ++seq }; for (const listener of listeners) listener(event) }
    const tools = [{ type: "function", function: { name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } } }]
    const send = async (messages: any[]) => {
      if (!target.isCurrent()) throw Error("finite guard blocked")
      const encoded = JSON.stringify({ model: target.modelId, tools, messages: fault === "missing_prompt_nonce" && active.index === 0 ? [{ role: "user", content: "constant input without challenge" }] : messages, max_tokens: fault === "bad_wire_cap" && active.index === 0 ? 4096 : target.accounting.maxOutputTokens, stream: true, stream_options: { include_usage: true } }), meta = { requestId: randomUUID(), threadId: active.threadId, turnId: active.turnId, model: target.modelId, endpointId: endpointId(target.upstream.baseURL), inputBytes: Buffer.byteLength(encoded), maxOutputTokens: target.accounting.maxOutputTokens, startedAt: Date.now() }
      await target.accounting.reserve(meta); if (!target.isCurrent()) throw Error("second finite guard blocked")
      state.actual++; state.metas.push(meta); options.probeObserve.sent(meta, encoded); state.inspect?.("sent")
      const unknown = fault === "unknown_cancel" && active.index === 3
      const terminal: any = { outcome: unknown ? "unknown" : "completed", rawUsage: unknown ? undefined : { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }, reason: unknown ? "request_aborted" : undefined }
      await target.accounting.settle(meta, terminal)
      if (fault === "callback_fault" && active.index === 0) Object.defineProperty(terminal, "rawUsage", { get() { throw Error("PRIVATE_CALLBACK_FAULT") } })
      options.probeObserve.finished(meta, terminal)
    }
    const item = (threadId: string, turnId: string, value: any, started = false) => { emit({ type: started ? "item.started" : "item.completed", threadId, turnId, item: structuredClone(value) }); const list = histories.get(threadId).items, at = list.findIndex((v: any) => v.id === value.id); if (at === -1) list.push(structuredClone(value)); else list[at] = structuredClone(value) }
    const command = (threadId: string, turnId: string, cmd: string, output: string) => { const id = "native-" + randomUUID(), value = { id, type: "commandExecution", command: "different shell wrapper: " + cmd, status: "inProgress", exitCode: null, aggregatedOutput: "" }; item(threadId, turnId, value, true); item(threadId, turnId, { ...value, status: "completed", exitCode: 0, aggregatedOutput: output + "\n" }); return id }
    const read = (cmd: string) => { const m = /^\/bin\/cat '(.+)'$/.exec(cmd); if (!m) throw Error("unexpected fixed cat"); return fs.readFileSync(m[1]!, "utf8").trim() }
    const finish = (threadId: string, turnId: string, answer?: string, status = "completed") => { if (answer !== undefined) item(threadId, turnId, { type: "agentMessage", id: "answer-" + randomUUID(), text: JSON.stringify({ answer }) }); histories.get(threadId).status = status; emit({ type: "turn.completed", threadId, turnId, status }); if (fault === "late_turn_started" && active.index === 0) emit({ type: "turn.started", threadId, turnId }) }
    const actor = async (threadId: string, turnId: string, prompt: string, index: number) => {
      active = { threadId, turnId, index }; if (!(fault === "late_turn_started" && index === 0)) emit({ type: "turn.started", threadId, turnId }); const messages: any[] = [{ role: "user", content: prompt }]
      await send(messages)
      if (fault === "extra_fetch" && index === 0) await send(messages)
      if (index === 0) { const nonce = /CAP_[a-f0-9]+/.exec(prompt)?.[0]; if (!nonce) throw Error("missing synthetic challenge"); state.privateNonces.push(nonce); finish(threadId, turnId, nonce); return }
      if (index === 3) { item(threadId, turnId, { type: "commandExecution", id: "cancel-" + randomUUID(), command: "private wrapped sleep", status: "inProgress", exitCode: null, aggregatedOutput: "" }, true); return }
      const first = /\/bin\/cat '[^']+'/.exec(prompt)?.[0]; if (!first) throw Error("missing fixed cat challenge"); const one = read(first), call1 = "wire-" + randomUUID()
      if (!(fault === "forged_readback" && index === 1)) command(threadId, turnId, first, one)
      messages.push({ role: "assistant", content: null, tool_calls: [{ id: call1, type: "function", function: { name: "exec_command", arguments: JSON.stringify({ cmd: first }) } }] }, { role: "tool", tool_call_id: fault === "wrong_wire_id" && index === 1 ? "wrong-id" : call1, content: "Runtime metadata\nOutput:\n" + one })
      await send(messages)
      if (index === 1) { state.privateNonces.push(one); finish(threadId, turnId, one); return }
      const second = "/bin/cat '" + one + "'", two = read(second), call2 = "wire-" + randomUUID(); command(threadId, turnId, second, two)
      messages.push({ role: "assistant", content: null, tool_calls: [{ id: call2, type: "function", function: { name: "exec_command", arguments: JSON.stringify({ cmd: second }) } }] }, { role: "tool", tool_call_id: call2, content: "Runtime metadata\nOutput:\n" + two })
      if (fault === "parallel_chain") { messages[1].tool_calls.push(...messages[3].tool_calls); messages.splice(3, 1) }
      await send(messages); state.privateNonces.push(two); finish(threadId, turnId, two)
    }
    const readHistory = (threadId: string) => {
      const history = structuredClone(histories.get(threadId)); if (fault.startsWith("legacy_")) history.items.forEach((v: any, i: number) => { v.id = "item-" + (i + 1) })
      if (fault === "legacy_hidden_commands") history.items = history.items.filter((v: any) => v.type !== "commandExecution")
      const answer = history.items.find((v: any) => v.type === "agentMessage"), command = history.items.find((v: any) => v.type === "commandExecution")
      if (fault === "legacy_wrong_text" && answer) answer.text = '{"answer":"wrong-history"}'
      if (fault === "legacy_wrong_output" && command) command.aggregatedOutput = "wrong-history-stdout\n"
      return { turns: [history] }
    }
    const worker = { paths: { root: path.dirname(inputs), inputs }, probeRefusalReason: null, subscribe(listener: (event: any) => void) { listeners.add(listener); return () => listeners.delete(listener) }, async createThread() { const id = randomUUID(); threadOrder.set(id, threadOrder.size); histories.set(id, { id: null, status: "inProgress", items: [] }); state.inspect?.("thread"); state.threads++; return id }, async startTurn(threadId: string, prompt: string) { const turnId = randomUUID(), index = threadOrder.get(threadId)!; histories.get(threadId).id = turnId; queueMicrotask(() => void actor(threadId, turnId, prompt, index).catch(() => finish(threadId, turnId, undefined, "failed"))); return turnId }, async readThread(threadId: string) { return readHistory(threadId) }, async interrupt(threadId: string, turnId: string) { state.interrupts++; state.inspect?.("interrupt"); finish(threadId, turnId, undefined, "interrupted") } }
    return { worker, bindingId: target.bindingId, async close() { state.closed++; state.inspect?.("close"); if (fault === "cleanup") throw Error("PRIVATE_CLEANUP") } }
  }
  return { root, store, source, factory, state, original }
}
async function settled(controller: any) { for (let i = 0; i < 200; i++) { const view = await controller.read(); if (!view.running) return view; await new Promise(r => setTimeout(r, 5)) }; throw Error("finite controller wait exceeded") }

test("四fresh线程顺序7请求，Native/wire ID可不同且close后才落verified，无raw公开", async () => {
  const s = await api(), f = fixture(), controller = new s.CapabilityController(f.source as any, f.store, f.factory as any)
  const start = await controller.start({ bindingId: A, expectedRevision: 0 }); expect(start.running).toBe(true); const view = await settled(controller)
  expect(Object.values(view.snapshot.checks).every((v: any) => v.status === "verified")).toBe(true)
  expect(f.state.actual).toBe(7); expect(f.state.threads).toBe(4); expect(f.state.workers).toBe(1); expect(f.state.closed).toBe(1); expect(f.state.interrupts).toBe(1)
  expect(f.state.reserved).toHaveLength(7); expect(f.state.settled).toHaveLength(7); expect(f.state.reserved.every(v => v.maxOutputTokens === 256)).toBe(true); expect(f.original.maxOutputTokens).toBe(1024)
  expect(view.usage).toEqual({ knownTokens: 84, unknownRequests: 0 }); const output = JSON.stringify(view) + fs.readFileSync(path.join(f.root, "capabilities", A + ".json"), "utf8")
  expect(output.includes("SYNTHETIC_PRIVATE_KEY")).toBe(false); expect(f.state.privateNonces.some(v => output.includes(v))).toBe(false)
  await controller.close()
})

test("capture前同步固定请求primitive，调用者改body不能改成另一binding执行", async () => {
  const s = await api(), f = fixture(), c = new s.CapabilityController(f.source as any, f.store, f.factory as any), body = { bindingId: A, expectedRevision: 0 }, pending = c.start(body)
  body.bindingId = B; f.state.bindingId = B
  await expect(pending).rejects.toHaveProperty("code", "capability_conflict")
  expect(f.state.workers).toBe(0); expect(f.store.read(B).revision).toBe(0); await c.close()
})

test("cleanup失败不保绿，不留永久checking，但再次start与close都明确不可用", async () => {
  const s = await api(), f = fixture("cleanup"), c = new s.CapabilityController(f.source as any, f.store, f.factory as any)
  await c.start({ bindingId: A, expectedRevision: 0 }); const view = await settled(c)
  expect(Object.values(view.snapshot.checks).every((v: any) => v.status === "unknown")).toBe(true)
  await expect(c.start({ bindingId: A, expectedRevision: view.snapshot.revision })).rejects.toHaveProperty("code", "capability_unavailable")
  await expect(c.close()).rejects.toHaveProperty("code", "capability_unavailable")
})

test("challenge目录被换为symlink时不向外部写nonce文件", async () => {
  const s = await api(), f = fixture(), c = new s.CapabilityController(f.source as any, f.store, f.factory as any), protectedDir = path.join(f.root, "protected")
  fs.mkdirSync(protectedDir); fs.writeFileSync(path.join(protectedDir, "keep"), "private sentinel")
  f.state.inspect = step => { if (step === "thread" && f.state.threads === 1) { fs.renameSync(f.state.inputs, f.state.inputs + ".saved"); fs.symlinkSync(protectedDir, f.state.inputs) } }
  await c.start({ bindingId: A, expectedRevision: 0 }); const view = await settled(c)
  expect(fs.readdirSync(protectedDir)).toEqual(["keep"]); expect(view.snapshot.checks.tool_readback.status).toBe("unknown"); await c.close()
})

for (const fault of ["missing_prompt_nonce", "bad_wire_cap", "late_turn_started"] as const) test(`${fault}即使最终JSON正确也不签绿，实际sent仍有usage事实`, async () => {
  const s = await api(), f = fixture(fault), c = new s.CapabilityController(f.source as any, f.store, f.factory as any)
  await c.start({ bindingId: A, expectedRevision: 0 }); const view = await settled(c)
  expect(view.snapshot.checks.text_reply.status).toBe("unknown"); expect(view.snapshot.checks.text_reply.evidence.modelRequests).toBe(1); expect(view.usage).toEqual({ knownTokens: 12, unknownRequests: 0 }); expect(f.state.actual).toBe(1); await c.close()
})

for (const fault of ["forged_readback", "wrong_wire_id"] as const) test(`${fault}不能仅凭nonce正文或wire自报验证工具回读`, async () => {
  const s = await api(), f = fixture(fault), c = new s.CapabilityController(f.source as any, f.store, f.factory as any)
  await c.start({ bindingId: A, expectedRevision: 0 }); const view = await settled(c)
  expect(view.snapshot.checks.tool_readback.status).toBe("unknown"); expect(view.snapshot.checks.tool_chain.reasonCode).toBe("not_checked"); expect(f.state.actual).toBe(3); expect(f.state.closed).toBe(1); await c.close()
})

test("额外fetch在原reserve之前被挡，callback自身异常也绝不保绿", async () => {
  for (const fault of ["extra_fetch", "callback_fault"] as const) { const s = await api(), f = fixture(fault), c = new s.CapabilityController(f.source as any, f.store, f.factory as any); await c.start({ bindingId: A, expectedRevision: 0 }); const view = await settled(c)
    expect(view.snapshot.checks.text_reply.status).toBe("unknown"); expect(f.state.actual).toBe(1); expect(f.state.reserved).toHaveLength(1); expect(f.state.settled).toHaveLength(1); expect(view.snapshot.checks.tool_readback.reasonCode).toBe("not_checked"); if (fault === "callback_fault") expect(view.usage).toEqual({ knownTokens: 0, unknownRequests: 1 }); await c.close()
  }
})

test("cancel探针只有已知终态才interrupt；unknown留原会计并停止，不补成功", async () => {
  const s = await api(), f = fixture("unknown_cancel"), c = new s.CapabilityController(f.source as any, f.store, f.factory as any)
  await c.start({ bindingId: A, expectedRevision: 0 }); const view = await settled(c)
  expect(f.state.interrupts).toBe(0); expect(view.snapshot.checks.turn_cancel).toMatchObject({ status: "unknown", reasonCode: "usage_unknown", evidence: { modelRequests: 1, toolReceipts: 0 } }); expect(view.usage).toEqual({ knownTokens: 72, unknownRequests: 1 }); expect(f.state.settled.at(-1)?.outcome).toBe("unknown"); await c.close()
})

test("关闭确认前Store仍全pending，关闭时换binding不写新CAS", async () => {
  const s = await api(), f = fixture(), c = new s.CapabilityController(f.source as any, f.store, f.factory as any)
  f.state.inspect = step => { if (step === "close") { expect(Object.values(f.store.read(A).checks).every(v => v.reasonCode === "pending")).toBe(true); f.state.bindingId = B; f.state.current = false } }
  await c.start({ bindingId: A, expectedRevision: 0 }); const view = await settled(c)
  expect(view.target.bindingId).toBe(B); expect(view.snapshot.revision).toBe(0); expect(Object.values(f.store.read(A).checks).every(v => v.reasonCode === "pending")).toBe(true); await c.close()
})

test("异步capture开始即占位，close等待其终态，late capture不begin或开worker", async () => {
  const s = await api(), f = fixture(), capture = f.source.capture.bind(f.source); let entered!: () => void, release!: () => void
  const ready = new Promise<void>(r => { entered = r }), gate = new Promise<void>(r => { release = r }); f.source.capture = async id => { entered(); await gate; return capture(id) }
  const c = new s.CapabilityController(f.source as any, f.store, f.factory as any), pending = c.start({ bindingId: A, expectedRevision: 0 }); await ready
  await expect(c.start({ bindingId: A, expectedRevision: 0 })).rejects.toHaveProperty("code", "capability_conflict"); const closing = c.close(); let done = false; void closing.then(() => { done = true }); await Promise.resolve(); expect(done).toBe(false)
  release(); await expect(pending).rejects.toHaveProperty("code", "capability_conflict"); await closing; expect(f.state.workers).toBe(0); expect(f.store.read(A).revision).toBe(0)
})

test("重启pending只恢复unknown，既有green也不保留，GET不capture并不填usage0", async () => {
  const s = await api(), f = fixture(); f.store.begin(A, "old-run", 0); f.store.record(A, "old-run", "text_reply", { status: "verified", reasonCode: "probe_passed", checkedAt: 1000, evidence: { modelRequests: 1, toolReceipts: 0 } })
  const c = new s.CapabilityController(f.source as any, f.store, f.factory as any), view = await c.read()
  expect(Object.values(view.snapshot!.checks).every(v => v.status === "unknown" && v.reasonCode === "probe_failed")).toBe(true); expect(view.usage).toBeNull(); expect(f.state.captures).toBe(0); expect(f.state.workers).toBe(0); await c.close()
})

test("旧run晚wire不能覆盖新run或改变其usage，陈旧cancel拒绝", async () => {
  const s = await api(), f = fixture(), c = new s.CapabilityController(f.source as any, f.store, f.factory as any); await c.start({ bindingId: A, expectedRevision: 0 }); const first = await settled(c), oldObserver = f.state.observers[0], oldMeta = f.state.metas[0]
  await c.start({ bindingId: A, expectedRevision: first.snapshot.revision }); oldObserver.sent(oldMeta, "invalid stale raw"); oldObserver.finished(oldMeta, { outcome: "unknown" })
  await expect(c.cancel({ bindingId: A, runId: first.snapshot.runId })).rejects.toHaveProperty("code", "capability_conflict"); const second = await settled(c)
  expect(second.snapshot.runId).not.toBe(first.snapshot.runId); expect(Object.values(second.snapshot.checks).every((v: any) => v.status === "verified")).toBe(true); expect(second.usage).toEqual({ knownTokens: 84, unknownRequests: 0 }); expect(f.state.captures).toBe(2); await c.close()
})

test("start/cancel闭字段与revision真拒，不接受target/key/checks/预算参数", async () => {
  const s = await api(), f = fixture(), c = new s.CapabilityController(f.source as any, f.store, f.factory as any)
  for (const extra of [{ target: {} }, { key: "private" }, { checks: {} }, { maxRequests: 100 }]) await expect(c.start({ bindingId: A, expectedRevision: 0, ...extra })).rejects.toHaveProperty("code", "capability_invalid")
  await expect(c.start({ bindingId: A, expectedRevision: 1 })).rejects.toHaveProperty("code", "capability_conflict"); await expect(c.cancel({ bindingId: A, runId: "old", target: {} })).rejects.toHaveProperty("code", "capability_invalid"); expect(f.state.captures).toBe(0); await c.close()
})

test("chain第三wire并行重写两call不能证明首回读后第二调用", async () => {
  const s = await api(), f = fixture("parallel_chain"), c = new s.CapabilityController(f.source as any, f.store, f.factory as any)
  try {
    await c.start({ bindingId: A, expectedRevision: 0 }); const view = await settled(c)
    expect(view.snapshot.checks.text_reply.status).toBe("verified"); expect(view.snapshot.checks.tool_readback.status).toBe("verified")
    expect(view.snapshot.checks.tool_chain).toMatchObject({ status: "unknown", reasonCode: "probe_failed", evidence: { modelRequests: 3, toolReceipts: 2 } })
    expect(view.snapshot.checks.turn_cancel.reasonCode).toBe("not_checked"); expect(f.state.actual).toBe(6); expect(f.state.closed).toBe(1)
    expect(view.usage).toEqual({ knownTokens: 72, unknownRequests: 0 })
  } finally { await c.close() }
})

test("legacyIDs只重编号时四项按同turn有序语义验证", async () => {
  const s = await api(), f = fixture("legacy_ids"), c = new s.CapabilityController(f.source as any, f.store, f.factory as any)
  try {
    await c.start({ bindingId: A, expectedRevision: 0 }); const view = await settled(c)
    expect(Object.values(view.snapshot.checks).every((v: any) => v.status === "verified")).toBe(true)
    expect(f.state.actual).toBe(7); expect(f.state.threads).toBe(4); expect(f.state.interrupts).toBe(1); expect(f.state.closed).toBe(1)
    expect(view.usage).toEqual({ knownTokens: 84, unknownRequests: 0 })
  } finally { await c.close() }
})

test("legacyIDs历史答案正文错配仍拒绝", async () => {
  const s = await api(), f = fixture("legacy_wrong_text"), c = new s.CapabilityController(f.source as any, f.store, f.factory as any)
  try {
    await c.start({ bindingId: A, expectedRevision: 0 }); const view = await settled(c)
    expect(view.snapshot.checks.text_reply).toMatchObject({ status: "unknown", reasonCode: "probe_failed" }); expect(view.snapshot.checks.tool_readback.reasonCode).toBe("not_checked")
    expect(f.state.actual).toBe(1); expect(f.state.closed).toBe(1); expect(view.usage).toEqual({ knownTokens: 12, unknownRequests: 0 })
  } finally { await c.close() }
})

test("legacyIDs历史command stdout错配仍拒绝", async () => {
  const s = await api(), f = fixture("legacy_wrong_output"), c = new s.CapabilityController(f.source as any, f.store, f.factory as any)
  try {
    await c.start({ bindingId: A, expectedRevision: 0 }); const view = await settled(c)
    expect(view.snapshot.checks.text_reply.status).toBe("verified"); expect(view.snapshot.checks.tool_readback).toMatchObject({ status: "unknown", reasonCode: "probe_failed", evidence: { modelRequests: 2, toolReceipts: 1 } })
    expect(view.snapshot.checks.tool_chain.reasonCode).toBe("not_checked"); expect(f.state.actual).toBe(3); expect(f.state.closed).toBe(1); expect(view.usage).toEqual({ knownTokens: 36, unknownRequests: 0 })
  } finally { await c.close() }
})

test("legacy_hidden_commands四phase含cancel空工具投影仍核live与wire", async () => {
  const s = await api(), f = fixture("legacy_hidden_commands"), c = new s.CapabilityController(f.source as any, f.store, f.factory as any)
  try {
    await c.start({ bindingId: A, expectedRevision: 0 }); const view = await settled(c)
    expect(Object.values(view.snapshot.checks).every((v: any) => v.status === "verified")).toBe(true)
    expect(f.state.actual).toBe(7); expect(f.state.threads).toBe(4); expect(f.state.interrupts).toBe(1); expect(f.state.closed).toBe(1)
    expect(view.usage).toEqual({ knownTokens: 84, unknownRequests: 0 })
  } finally { await c.close() }
})
