// 有限能力探针；原会计不替换，raw witness/nonce仅在本次私有内存中核对。
import { randomBytes, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import { finalizeFileMode, isSecureFileStat, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_FLAGS, safeFchmodSync } from "./lib/file-safety"
import type { CapabilityCheck, CapabilityName, CapabilityProbeTarget, CapabilityProbeView, CapabilityReason, GatewayEvent } from "../../../packages/contract/src"
import type { AdapterAccounting, UpstreamRequestMeta, UpstreamTerminal } from "../../../packages/model-adapter/src/accounting"
import { endpointId } from "../../../packages/model-adapter/src/accounting"
import { parseReportedUsage } from "../../../packages/model-adapter/src/usage"
import type { ProbeWireObserver } from "../../../packages/model-adapter/src/server"
import type { CapabilityStore } from "./capabilities"
import type { CapturedTarget, createProbeTargetSource } from "./probe-target"
import { startProbeWorker } from "./probe-worker"

type Source = Pick<ReturnType<typeof createProbeTargetSource>, "metadata" | "capture">
type Store = Pick<CapabilityStore, "read" | "begin" | "record">
type Handle = Awaited<ReturnType<typeof startProbeWorker>>
type Factory = (target: CapturedTarget, options: { runId: string; signal: AbortSignal; probeObserve: ProbeWireObserver }) => Promise<Handle>
type Reason = Exclude<CapabilityReason, "not_checked" | "pending" | "probe_passed" | "provider_feature_unsupported">
export class CapabilityControllerError extends Error {
  readonly status: number
  constructor(readonly code: "capability_invalid" | "capability_conflict" | "capability_unavailable") {
    super(({ capability_invalid: "能力自检请求无效。", capability_conflict: "当前目标或自检状态已变化。", capability_unavailable: "能力自检当前不可用。" })[code]); this.status = ({ capability_invalid: 400, capability_conflict: 409, capability_unavailable: 503 })[code]
  }
}
const names: CapabilityName[] = ["text_reply", "tool_readback", "tool_chain", "turn_cancel"], quotas = [1, 2, 3, 1], SHA = /^[a-f0-9]{64}$/, UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const uint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const object = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
function need(value: unknown, code: CapabilityControllerError["code"] = "capability_invalid"): asserts value { if (!value) throw new CapabilityControllerError(code) }
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const fields = (v: unknown, keys: string): v is Record<string, any> => object(v) && same(Object.keys(v).sort(), keys.split(" ").sort())
const unchecked = (): CapabilityCheck => ({ status: "unknown", reasonCode: "not_checked", checkedAt: null, evidence: { modelRequests: 0, toolReceipts: 0 } })
function current(target: CapturedTarget) { try { const v: unknown = target.isCurrent(); if (v instanceof Promise) void Promise.prototype.then.call(v, undefined, () => {}); return v === true } catch { return false } }
function json(text: string): any {
  need(typeof text === "string" && Buffer.byteLength(text) <= 2 * 1024 * 1024 && Buffer.from(text).toString("utf8") === text)
  const value = JSON.parse(text), stack: (Set<string> | null)[] = []
  for (let i = 0; i < text.length; i++) { if (text[i] === '"') { const start = i; for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++; let next = i + 1; while (/\s/.test(text[next] ?? "")) next++; if (text[next] === ":") { const keys = stack.at(-1), key = JSON.parse(text.slice(start, i + 1)); need(keys && !keys.has(key)); keys.add(key) } } else if (text[i] === "{" || text[i] === "[") { stack.push(text[i] === "{" ? new Set() : null); need(stack.length <= 64) } else if (text[i] === "}" || text[i] === "]") stack.pop() }
  return value
}
type Item = { id: string; order: number; seq: number; item: any }
type Witness = { meta: UpstreamRequestMeta; chat: any; encoded: string; order: number; finished: boolean; known: boolean; finishOrder: number }
type Phase = { name: CapabilityName; quota: number; deadline: number; threadId: string | null; turnId: string | null; nonce: string; commands: string[]; outputs: string[]; reserved: number; actual: number; witnesses: Witness[]; starts: Item[]; ends: Item[]; answers: Item[]; turnStarts: { turnId: string; order: number }[]; done: { turnId: string; status: string; order: number } | null; interruptAt: number; ack: boolean; reason?: Reason }
type Job = { id: string; bindingId: string; target: CapturedTarget; controller: AbortController; deadline: number; phase: Phase; results: Record<CapabilityName, CapabilityCheck>; requests: Map<string, { meta: UpstreamRequestMeta; phase: Phase; witness?: Witness }>; settleTasks: Set<Promise<void>>; challenges: { file: string; raw: Buffer; stamp: string; parents: string }[]; task: Promise<void>; lastSeq: number | null; order: number; actual: number; unlinked: number; reserves: number; knownTokens: number; unknownRequests: number; invalid: boolean; sealed: boolean; requestOpen: boolean; reason?: Reason; handle?: Handle; unsubscribe?: () => void }
type Starting = { id: string; bindingId: string; deadline: number; cancelled: boolean; task: Promise<CapabilityProbeView> }
const stamp = (s: fs.Stats) => [s.dev, s.ino, s.size, s.mode, s.nlink, s.mtimeMs, s.ctimeMs].join(":")
function directories(root: string) { need(path.isAbsolute(root) && path.resolve(root) === root); let current = path.parse(root).root; const ids: string[] = []; for (const part of ["", ...root.slice(current.length).split(path.sep).filter(Boolean)]) { if (part) current = path.join(current, part); const s = fs.lstatSync(current); need(s.isDirectory() && !s.isSymbolicLink()); ids.push(current + "\0" + s.dev + ":" + s.ino) }; return JSON.stringify(ids) }

export class CapabilityController {
  private starting?: Starting
  private job?: Job
  private recovering?: Promise<void>
  private closed = false
  private cleanupFailed = false
  private closing?: Promise<void>
  private lastUsage?: { bindingId: string; runId: string; knownTokens: number; unknownRequests: number }
  constructor(private source: Source, private store: Store, private factory: Factory = startProbeWorker, private clock: () => number = Date.now) {}
  private now() { const n = this.clock(); need(uint(n), "capability_unavailable"); return n }
  private stop(job: Job, reason: Reason) { job.reason ??= reason; job.controller.abort() }
  private live(job: Job) { return this.job === job && !job.sealed }
  private assert(job: Job) {
    if (!current(job.target) || job.target.bindingId !== job.bindingId) this.stop(job, "binding_changed")
    if (this.now() >= job.deadline || this.now() >= job.phase.deadline) this.stop(job, "probe_failed")
    if (job.handle?.worker.probeRefusalReason) this.stop(job, "permission_denied")
    try { this.challengePins(job) } catch { this.invalid(job) }
    need(this.live(job) && !job.reason && !job.controller.signal.aborted, "capability_unavailable")
  }
  private async metadata(): Promise<CapabilityProbeTarget> {
    try {
      const v = await this.source.metadata()
      if (v.availability === "available") { need(SHA.test(v.bindingId) && typeof v.providerId === "string" && typeof v.modelId === "string"); return { availability: "available", bindingId: v.bindingId, providerId: v.providerId, modelId: v.modelId } }
      return { availability: "unavailable", reasonCode: ["invalid_source", "runtime_unavailable", "config_unavailable", "credential_unavailable", "credential_missing", "binding_mismatch", "target_changed"].includes(v.reasonCode) ? v.reasonCode : "config_unavailable" }
    } catch { return { availability: "unavailable", reasonCode: "runtime_unavailable" } }
  }
  private view(target: CapabilityProbeTarget): CapabilityProbeView {
    const snapshot = target.availability === "available" ? this.store.read(target.bindingId) : null, job = this.job, saved = this.lastUsage
    const usage = target.availability !== "available" ? null : job?.bindingId === target.bindingId ? { knownTokens: job.knownTokens, unknownRequests: job.unknownRequests } : saved?.bindingId === target.bindingId && saved.runId === snapshot?.runId ? { knownTokens: saved.knownTokens, unknownRequests: saved.unknownRequests } : null
    return { target, snapshot, running: !!(job || this.starting), activeCheck: target.availability === "available" && job?.bindingId === target.bindingId ? job.phase.name : null, usage }
  }
  async read(): Promise<CapabilityProbeView> {
    const target = await this.metadata(), job = this.job
    if (job && (target.availability !== "available" || target.bindingId !== job.bindingId || !current(job.target))) this.stop(job, "binding_changed")
    if (target.availability === "available" && !this.job && !this.starting && !this.closed) {
      const snapshot = this.store.read(target.bindingId)
      if (snapshot.availability === "available" && snapshot.runId && names.some(n => snapshot.checks[n].reasonCode === "pending")) {
        if (!this.recovering) { const run = snapshot.runId, at = this.now(); this.recovering = (async () => { for (const name of names) { const meta = await this.metadata(); if (this.job || this.starting || meta.availability !== "available" || meta.bindingId !== target.bindingId) return; const old = this.store.read(target.bindingId); if (old.runId !== run || old.availability !== "available") return; if (!this.store.record(target.bindingId, run, name, { status: "unknown", reasonCode: "probe_failed", checkedAt: at, evidence: { ...old.checks[name].evidence } })) return } })().finally(() => { this.recovering = undefined }) }
        await this.recovering
      }
    }
    return this.view(target)
  }
  start(raw: unknown): Promise<CapabilityProbeView> {
    try {
      need(!this.closed && !this.cleanupFailed, "capability_unavailable"); need(fields(raw, "bindingId expectedRevision")); const { bindingId, expectedRevision } = raw; need(typeof bindingId === "string" && SHA.test(bindingId) && uint(expectedRevision))
      need(!this.job && !this.starting && !this.recovering, "capability_conflict"); const before = this.store.read(bindingId); need(before.availability === "available", "capability_unavailable"); need(before.revision === expectedRevision, "capability_conflict")
      const token = { id: randomUUID(), bindingId, deadline: this.now() + 120000, cancelled: false } as Starting; this.starting = token
      token.task = Promise.resolve().then(async () => {
        need(!this.closed && !token.cancelled && this.starting === token, "capability_conflict")
        const target = await this.source.capture(bindingId)
        need(!this.closed && !token.cancelled && this.starting === token && this.now() < token.deadline, "capability_conflict"); if (target.availability !== "available") throw new CapabilityControllerError(["binding_mismatch", "target_changed"].includes(target.reasonCode) ? "capability_conflict" : "capability_unavailable"); need(target.bindingId === bindingId && current(target), "capability_conflict")
        need(this.store.begin(bindingId, token.id, expectedRevision), "capability_conflict")
        const job = { id: token.id, bindingId, target, controller: new AbortController(), deadline: token.deadline, results: Object.fromEntries(names.map(n => [n, unchecked()])), requests: new Map(), settleTasks: new Set(), challenges: [], lastSeq: null, order: 0, actual: 0, unlinked: 0, reserves: 0, knownTokens: 0, unknownRequests: 0, invalid: false, sealed: false, requestOpen: true } as unknown as Job
        job.phase = this.phase(job, 0); this.job = job; job.task = Promise.resolve().then(() => this.perform(job)); void job.task.catch(() => {})
        return this.view({ availability: "available", bindingId: target.bindingId, providerId: target.providerId, modelId: target.modelId })
      }).finally(() => { if (this.starting === token) this.starting = undefined })
      return token.task
    } catch (e) { return Promise.reject(e instanceof CapabilityControllerError ? e : new CapabilityControllerError("capability_unavailable")) }
  }
  async cancel(raw: unknown): Promise<CapabilityProbeView> {
    need(fields(raw, "bindingId runId") && typeof raw.bindingId === "string" && SHA.test(raw.bindingId) && typeof raw.runId === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(raw.runId))
    const job = this.job; need(job && job.bindingId === raw.bindingId && job.id === raw.runId, "capability_conflict"); this.stop(job, "cancelled"); await job.task; return this.read()
  }
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true; if (this.starting) this.starting.cancelled = true; if (this.job) this.stop(this.job, "cancelled")
    return this.closing = (async () => { await Promise.allSettled([this.starting?.task, this.job?.task, this.recovering].filter(Boolean)); if (this.cleanupFailed) throw new CapabilityControllerError("capability_unavailable") })()
  }
  private phase(job: Job, index: number): Phase { return { name: names[index]!, quota: quotas[index]!, deadline: Math.min(job.deadline, this.now() + 25000), threadId: null, turnId: null, nonce: "CAP_" + randomBytes(24).toString("hex"), commands: [], outputs: [], reserved: 0, actual: 0, witnesses: [], starts: [], ends: [], answers: [], turnStarts: [], done: null, interruptAt: 0, ack: false } }
  private invalid(job: Job) { job.invalid = true; this.stop(job, "probe_failed") }
  private meta(job: Job, raw: UpstreamRequestMeta) {
    const p = job.phase; need(typeof raw.requestId === "string" && UUID.test(raw.requestId) && raw.threadId === p.threadId && typeof raw.turnId === "string" && UUID.test(raw.turnId) && (p.turnId === null || raw.turnId === p.turnId) && raw.model === job.target.modelId && raw.endpointId === endpointId(job.target.upstream.baseURL) && uint(raw.inputBytes) && raw.inputBytes > 0 && uint(raw.startedAt) && uint(raw.maxOutputTokens) && raw.maxOutputTokens > 0 && raw.maxOutputTokens <= Math.min(job.target.accounting?.maxOutputTokens ?? 256, 256))
    return { ...raw }
  }
  private decorate(job: Job) {
    const original = job.target.accounting, cap = original?.maxOutputTokens ?? 256
    need(uint(cap) && cap > 0 && (!original || typeof original.reserve === "function" && typeof original.settle === "function"), "capability_unavailable")
    const accounting: AdapterAccounting = { maxOutputTokens: Math.min(cap, 256), reserve: async raw => {
      try { this.assert(job); const p = job.phase, meta = this.meta(job, raw); need(job.requestOpen && p.threadId && p.reserved < p.quota && job.reserves < 7 && !job.requests.has(meta.requestId)); p.reserved++; job.reserves++; job.requests.set(meta.requestId, { meta, phase: p }) } catch { this.invalid(job); throw new CapabilityControllerError("capability_unavailable") }
      try { await original?.reserve(raw) } catch (e) { job.phase.reason = "provider_error"; this.stop(job, "provider_error"); throw e }
    }, settle: (meta, terminal) => {
      const task = Promise.resolve().then(() => original?.settle(meta, terminal)).then(() => {})
      job.settleTasks.add(task); void task.then(() => job.settleTasks.delete(task), () => { job.settleTasks.delete(task); this.invalid(job) }); return task
    } }
    const observer: ProbeWireObserver = { sent: (raw, encoded) => { try {
      if (!this.live(job)) return
      const p = job.phase; job.actual++; p.actual++; job.unlinked++
      const meta = this.meta(job, raw), request = job.requests.get(meta.requestId); need(request && request.phase === p && same(request.meta, meta) && !request.witness)
      const witness: Witness = { meta, chat: null, encoded: "", order: ++job.order, finished: false, known: false, finishOrder: 0 }; request.witness = witness; p.witnesses.push(witness); job.unlinked--
      const chat = json(encoded), isAnthropic = job.target.upstream.protocol === "anthropic-messages", field = isAnthropic ? "max_tokens" : (job.target.upstream.maxTokensField ?? "max_tokens"), other = field === "max_tokens" ? "max_completion_tokens" : "max_tokens"
      const hasExecTool = Array.isArray(chat.tools) && chat.tools.some((t: any) => isAnthropic
        ? t?.name === "exec_command" && t.input_schema?.properties?.cmd?.type === "string" && t.input_schema.required?.includes("cmd")
        : t?.type === "function" && t.function?.name === "exec_command" && t.function.parameters?.properties?.cmd?.type === "string" && t.function.parameters.required?.includes("cmd"))
      need(job.actual <= 7 && p.actual <= p.quota && Buffer.byteLength(encoded) === meta.inputBytes && chat.model === meta.model && chat[field] === meta.maxOutputTokens && chat[other] === undefined && chat.stream === true && (isAnthropic ? chat.stream_options === undefined : chat.stream_options?.include_usage === true) && Array.isArray(chat.messages) && hasExecTool)
      witness.chat = chat; witness.encoded = encoded
    } catch { this.invalid(job) } }, finished: (raw, terminal) => { try {
      if (!this.live(job)) return
      const request = job.requests.get(raw.requestId); need(request && same(request.meta, raw)); const w = request.witness
      if (!w) { this.invalid(job); return }
      need(!w.finished); const usage = parseReportedUsage(terminal.rawUsage), known = (terminal.outcome === "completed" || terminal.outcome === "incomplete") && !!usage
      if (known) { need(uint(job.knownTokens + usage!.total)); job.knownTokens += usage!.total } else { job.unknownRequests++; request.phase.reason = "usage_unknown" }
      w.finished = true; w.known = known; w.finishOrder = ++job.order; if (!known) this.stop(job, "usage_unknown")
    } catch { this.invalid(job) } } }
    const target: CapturedTarget = { ...job.target, accounting, isCurrent: () => this.live(job) && !job.reason && job.requestOpen && current(job.target) && job.actual < 7 && job.phase.actual < job.phase.quota }
    return { target, observer }
  }
  private event(job: Job, e: GatewayEvent) { try {
    if (!this.live(job)) return
    need(uint(e.seq) && e.seq > 0 && (job.lastSeq === null || e.seq === job.lastSeq + 1) && e.type !== "resync"); job.lastSeq = e.seq; const order = ++job.order, p = job.phase
    if (e.type === "interaction.requested" || e.type === "turn.halted") { this.stop(job, "permission_denied"); return }
    if (!["turn.started", "turn.completed", "item.started", "item.completed"].includes(e.type)) return
    const event = e as any; need(p.threadId && event.threadId === p.threadId && typeof event.turnId === "string" && UUID.test(event.turnId) && (p.turnId === null || p.turnId === event.turnId))
    if (e.type === "turn.started") { need(!p.turnStarts.length); p.turnStarts.push({ turnId: e.turnId, order }); return }
    if (e.type === "turn.completed") { need(!p.done); p.done = { turnId: e.turnId, status: e.status, order }; return }
    const item = event.item; need(object(item) && typeof item.type === "string" && typeof item.id === "string" && item.id.length > 0 && item.id.length <= 256)
    if (item.type === "commandExecution") { const list = e.type === "item.started" ? p.starts : p.ends; need(!list.some(v => v.id === item.id) && list.length < 3); list.push({ id: item.id, item: { type: item.type, id: item.id, status: item.status, exitCode: item.exitCode, aggregatedOutput: item.aggregatedOutput }, seq: e.seq, order }) }
    else if (item.type === "agentMessage" && e.type === "item.completed") { need(typeof item.text === "string" && Buffer.byteLength(item.text) <= 65536 && p.answers.length < 4); p.answers.push({ id: item.id, item: { type: item.type, id: item.id, text: item.text }, seq: e.seq, order }) }
    else need(["agentMessage", "userMessage", "reasoning"].includes(item.type))
  } catch { this.invalid(job) } }
  private async within<T>(job: Job, promise: Promise<T>): Promise<T> {
    this.assert(job); let timer: ReturnType<typeof setTimeout> | undefined, reject!: (e: Error) => void
    const abort = () => reject(new CapabilityControllerError("capability_unavailable")), stopped = new Promise<never>((_resolve, no) => { reject = no; timer = setTimeout(() => { this.stop(job, "probe_failed"); abort() }, Math.max(1, job.phase.deadline - this.now())); job.controller.signal.addEventListener("abort", abort, { once: true }) })
    try { const value = await Promise.race([promise, stopped]); this.assert(job); return value } finally { if (timer) clearTimeout(timer); job.controller.signal.removeEventListener("abort", abort) }
  }
  private challenge(job: Job) {
    const p = job.phase, root = job.handle!.worker.paths.inputs; need(path.isAbsolute(root) && root === path.join(job.handle!.worker.paths.root, "inputs") && path.basename(path.dirname(root)) === job.id && path.basename(path.dirname(path.dirname(root))) === "probes"); directories(root)
    const write = (text: string) => { const parents = directories(root), file = path.join(root, "cap-" + randomBytes(12).toString("hex") + ".txt"), raw = Buffer.from(text + "\n"), fd = fs.openSync(file, SAFE_WRITE_EXCL_FLAGS, 0o444)
      try { fs.writeFileSync(fd, raw); safeFchmodSync(fd, 0o444); fs.fsyncSync(fd); const s = fs.fstatSync(fd); need(s.isFile() && s.nlink === 1 && s.size === raw.length && stamp(s) === stamp(fs.lstatSync(file)) && parents === directories(root)); job.challenges.push({ file, raw, stamp: stamp(s), parents }) } finally { fs.closeSync(fd) }; finalizeFileMode(file, 0o444); return file }
    const cmd = (file: string) => "/bin/cat '" + file.replaceAll("'", "'\\''") + "'"
    if (p.name === "text_reply") return `只回复一个JSON对象，不用工具或解释：${JSON.stringify({ answer: p.nonce })}`
    if (p.name === "turn_cancel") return '只调用一次exec_command，参数为{"cmd":"/bin/sleep 30","yield_time_ms":30000}；等待命令，不调用其它工具。'
    const second = write(p.nonce)
    if (p.name === "tool_readback") { p.commands = [cmd(second)]; p.outputs = [p.nonce] }
    else { const first = write(second); p.commands = [cmd(first), cmd(second)]; p.outputs = [second, p.nonce] }
    return `用exec_command先执行此原命令：${p.commands[0]}。${p.name === "tool_chain" ? "输出是另一个完整路径；再只用/bin/cat单引号该路径读取一次。" : ""}最后只回复JSON对象{\"answer\":读取的字符串}，不解释，不用其它工具，不并行。`
  }
  private challengePins(job: Job) { for (const pin of job.challenges) { need(directories(path.dirname(pin.file)) === pin.parents); const s = fs.lstatSync(pin.file); need(isSecureFileStat(s, 0o444) && stamp(s) === pin.stamp); const fd = fs.openSync(pin.file, SAFE_READ_OPEN_FLAGS); try { const raw = Buffer.alloc(pin.raw.length + 1); let size = 0, n; while (size < raw.length && (n = fs.readSync(fd, raw, size, raw.length - size, size)) > 0) size += n; need(size === pin.raw.length && raw.subarray(0, size).equals(pin.raw) && stamp(fs.fstatSync(fd)) === pin.stamp && stamp(fs.lstatSync(pin.file)) === pin.stamp && directories(path.dirname(pin.file)) === pin.parents) } finally { fs.closeSync(fd) } } }
  private wire(w: Witness, isAnthropic: boolean) {
    const calls: { id: string; cmd: string; index: number }[] = [], tools: { id: string; text: string; index: number }[] = []
    if (isAnthropic) {
      for (const [index, message] of w.chat.messages.entries()) {
        if (message.role === "assistant" && Array.isArray(message.content)) {
          for (const block of message.content) {
            if (block?.type === "tool_use") {
              need(typeof block.id === "string" && block.id && block.name === "exec_command" && object(block.input) && typeof block.input.cmd === "string" && !calls.some(v => v.id === block.id))
              calls.push({ id: block.id, cmd: block.input.cmd, index })
            }
          }
        }
        if (message.role === "user" && Array.isArray(message.content)) {
          for (const block of message.content) {
            if (block?.type === "tool_result") {
              const text = typeof block.content === "string"
                ? block.content
                : Array.isArray(block.content)
                  ? block.content.filter((part: any) => part?.type === "text" && typeof part.text === "string").map((part: any) => part.text).join("")
                  : null
              need(typeof block.tool_use_id === "string" && text !== null && !tools.some(v => v.id === block.tool_use_id))
              tools.push({ id: block.tool_use_id, text, index })
            }
          }
        }
      }
    } else {
      for (const [index, message] of w.chat.messages.entries()) { if (message.role === "assistant" && message.tool_calls !== undefined) { need(Array.isArray(message.tool_calls)); for (const c of message.tool_calls) { need(c?.type === "function" && typeof c.id === "string" && c.id && c.function?.name === "exec_command" && typeof c.function.arguments === "string"); const args = json(c.function.arguments); need(object(args) && typeof args.cmd === "string" && !calls.some(v => v.id === c.id)); calls.push({ id: c.id, cmd: args.cmd, index }) } }; if (message.role === "tool") { need(typeof message.tool_call_id === "string" && typeof message.content === "string" && !tools.some(v => v.id === message.tool_call_id)); tools.push({ id: message.tool_call_id, text: message.content, index }) } }
    }
    need(calls.length === tools.length && tools.every(t => calls.some(c => c.id === t.id && c.index < t.index))); return { calls, tools }
  }
  private async verify(job: Job) {
    const isAnthropic = job.target.upstream.protocol === "anthropic-messages"
    const p = job.phase, turn = await this.within(job, job.handle!.worker.readThread(p.threadId!)); need(Array.isArray(turn.turns) && turn.turns.length === 1)
    const history = turn.turns[0]; need(history.id === p.turnId && history.status === p.done?.status && Array.isArray(history.items) && p.turnStarts.length === 1 && p.turnStarts[0]!.turnId === p.turnId && p.done?.turnId === p.turnId && p.actual === p.quota && p.witnesses.length === p.quota && p.witnesses.every(w => w.meta.turnId === p.turnId && w.finished && w.known))
    need(p.done && p.turnStarts[0]!.order < p.done.order && [...p.starts, ...p.ends, ...p.answers].every(v => p.turnStarts[0]!.order < v.order && v.order < p.done!.order))
    const commands = history.items.filter((v: any) => v.type === "commandExecution"), answers = history.items.filter((v: any) => v.type === "agentMessage")
    if (p.name === "turn_cancel") { need(p.ack && p.done.status === "interrupted" && p.starts.length === 1 && commands.length <= 1 && p.ends.length <= 1 && p.ends.every(v => v.id === p.starts[0]!.id) && p.starts[0]!.order < p.interruptAt && p.witnesses[0]!.finishOrder < p.interruptAt && p.done.order > p.interruptAt); return }
    need(p.done?.status === "completed" && p.starts.length === p.commands.length && p.ends.length === p.commands.length && (commands.length === 0 || commands.length === p.commands.length) && p.answers.length === 1 && answers.length === 1 && answers[0].text === p.answers[0]!.item.text)
    const answer = json(p.answers[0]!.item.text.trim()); need(fields(answer, "answer") && answer.answer === p.nonce && p.answers[0]!.order > p.witnesses.at(-1)!.order)
    for (const [i, end] of p.ends.entries()) { const start = p.starts[i], item = commands[i]; need(start && start.id === end.id && start.order < end.order && p.witnesses[i]!.order < start.order && end.order < p.witnesses[i + 1]!.order && end.item.status === "completed" && end.item.exitCode === 0 && typeof end.item.aggregatedOutput === "string" && end.item.aggregatedOutput.trim() === p.outputs[i] && (!commands.length || item?.status === "completed" && item.exitCode === 0 && item.aggregatedOutput === end.item.aggregatedOutput)) }
    need(this.wire(p.witnesses[0]!, isAnthropic).calls.length === 0)
    if (p.name === "text_reply") need(p.witnesses[0]!.encoded.includes(p.nonce)); else need(!p.witnesses[0]!.encoded.includes(p.nonce))
    let firstId: string | undefined
    for (let i = 1; i < p.witnesses.length; i++) { const w = p.witnesses[i]!, wire = this.wire(w, isAnthropic); need(wire.calls.length === i && wire.calls.every((c, n) => c.cmd === p.commands[n] && wire.tools.find(t => t.id === c.id)?.text.includes(p.outputs[n]!))); if (i === 1) firstId = wire.calls[0]!.id; else need(wire.calls[0]!.id === firstId && wire.calls[1]!.id !== firstId && wire.calls[1]!.index > wire.tools.find(t => t.id === firstId)!.index); if (p.name === "tool_chain" && i === 1) need(!w.encoded.includes(p.nonce)) }
  }
  private evidence(p: Phase) { return { modelRequests: p.actual, toolReceipts: p.name === "turn_cancel" ? p.ack ? 1 : 0 : p.ends.length } }
  private async perform(job: Job) {
    let cleanup = true
    const poll = setInterval(() => { try { this.assert(job) } catch { job.controller.abort() } }, 25)
    try {
      const decorated = this.decorate(job); job.handle = await this.factory(decorated.target, { runId: job.id, signal: job.controller.signal, probeObserve: decorated.observer }); this.assert(job); need(job.handle.bindingId === job.bindingId)
      job.unsubscribe = job.handle.worker.subscribe(e => this.event(job, e))
      for (let index = 0; index < names.length; index++) {
        if (index) job.phase = this.phase(job, index)
        const p = job.phase; this.assert(job); p.threadId = await this.within(job, job.handle.worker.createThread()); need(UUID.test(p.threadId)); const prompt = this.challenge(job)
        p.turnId = await this.within(job, job.handle.worker.startTurn(p.threadId, prompt)); need(UUID.test(p.turnId))
        while (true) {
          this.assert(job)
          if (p.name === "turn_cancel" && !p.interruptAt && p.witnesses.length === 1 && p.witnesses[0]!.finished && p.witnesses[0]!.known && p.starts.length === 1 && !p.done) { p.interruptAt = ++job.order; await this.within(job, job.handle.worker.interrupt(p.threadId, p.turnId)); p.ack = true }
          if (p.done && p.witnesses.every(w => w.finished)) break
          await this.within(job, new Promise<void>(resolve => setTimeout(resolve, 5)))
        }
        await this.verify(job); job.results[p.name] = { status: "verified", reasonCode: "probe_passed", checkedAt: this.now(), evidence: this.evidence(p) }
      }
    } catch (error: any) {
      const reason: Reason = job.phase.reason ?? job.reason ?? (job.handle?.worker.probeRefusalReason ? "permission_denied" : error?.code === "target_changed" ? "binding_changed" : error?.code === "cancelled" ? "cancelled" : "probe_failed")
      if (error?.code === "cleanup_unconfirmed") { cleanup = false; this.cleanupFailed = true }
      job.results[job.phase.name] = { status: "unknown", reasonCode: reason, checkedAt: this.now(), evidence: this.evidence(job.phase) }; this.stop(job, reason)
    } finally {
      job.requestOpen = false
      try { await job.handle?.close() } catch { cleanup = false; this.cleanupFailed = true }
      let drainTimer: ReturnType<typeof setTimeout> | undefined
      try { if (job.settleTasks.size) await Promise.race([Promise.allSettled([...job.settleTasks]), new Promise<never>((_resolve, reject) => { drainTimer = setTimeout(() => reject(Error()), Math.max(1, job.deadline - this.now())) })]) } catch { cleanup = false; this.cleanupFailed = true } finally { if (drainTimer) clearTimeout(drainTimer) }
      try { this.challengePins(job) } catch { job.invalid = true }
      for (const request of job.requests.values()) if (request.witness && !request.witness.finished) { job.unknownRequests++; request.witness.finished = true; request.phase.reason = "usage_unknown"; if (job.results[request.phase.name].status === "verified") job.results[request.phase.name] = { status: "unknown", reasonCode: "usage_unknown", checkedAt: this.now(), evidence: this.evidence(request.phase) } }
      job.unknownRequests += job.unlinked; job.sealed = true; job.unsubscribe?.(); clearInterval(poll)
      for (const name of names) if (job.results[name].status === "verified" && (!cleanup || job.invalid)) job.results[name] = { ...job.results[name], status: "unknown", reasonCode: "probe_failed" }
      try {
        for (const name of names) { const target = await this.metadata(); if (this.job !== job || target.availability !== "available" || target.bindingId !== job.bindingId || !current(job.target) || this.store.read(job.bindingId).runId !== job.id) break; if (!this.store.record(job.bindingId, job.id, name, job.results[name])) break }
      } finally { this.lastUsage = { bindingId: job.bindingId, runId: job.id, knownTokens: job.knownTokens, unknownRequests: job.unknownRequests }; if (this.job === job) this.job = undefined; job.requests.clear() }
    }
  }
}
