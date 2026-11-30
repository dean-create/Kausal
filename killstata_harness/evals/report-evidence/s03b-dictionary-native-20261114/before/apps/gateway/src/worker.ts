// 每个工作区一个 app-server 进程。Gateway 只转发与投影，对话事实以 Codex 为准。
import { randomUUID } from "node:crypto"
import type { Delivery, GatewayEvent, GatewayEventBody, Interaction, InteractionQuestion, InteractionReply, ThreadSummary, TurnMode } from "../../../packages/contract/src"
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { scanResults, snapshotOutputs, type OutputSnapshot } from "./results"
import { model, paths } from "./config"
import { CodexRpc } from "../../../packages/codex-client/src/rpc"
import { parseCodexServerVersion } from "../../../packages/codex-client/src/identity"
import { captureThreadInstructions, developerInstructions, prepareCodexHome, PROBE_INSTRUCTIONS, reproEnv } from "./codex-home"
import { createDelivery, deliverToolSpec } from "./delivery"
import { appendOutcome } from "./outcomes"
import { CONFIRM_LABEL, collectEngineDecisions, confirmMainSpec, parseMainSpec, readAnswers, recordAnswer, specCard, specToolSpec } from "./ledger"
import { descendants, errorSignature, sampleProcesses, TurnMonitor, type Trip } from "./circuit"
import { redact } from "./redact"
import { normalizePlan, savePlan } from "./plans"
import { listUndelivered, markDelivered, recordIfUndelivered, trustOwnHook } from "./gate"
import { createProbePaths, workspacePaths, type WorkspacePaths } from "./workspaces"
import { UsageStore } from "./usage"
import { bindThreadInstructions, readThreadInstructions, readWorkspaceInstructions, type ThreadInstructions, type ThreadInstructionInput } from "./instruction-snapshots"
import type { UpstreamRequestMeta, UpstreamTerminal } from "../../../packages/model-adapter/src/accounting"

/** 补充输入的明确失败原因；Web 据 code 决定是否改为正常发起新回合。 */
export class SteerError extends Error { constructor(readonly code: "no_active_turn" | "turn_mismatch" | "interaction_pending", message: string) { super(message) } }
export class TurnInProgressError extends Error { constructor() { super("这个研究正在运行，请等待完成或先停止") } }
export class ForkError extends Error { constructor(readonly code: "turn_in_progress" | "turn_not_found", message: string) { super(message) } }
export class WorkerInitializationError extends Error {
  constructor(readonly code: "invalid_expected_version" | "version_mismatch" | "initialization_failed") { super("研究进程初始化检查失败。"); this.name = "WorkerInitializationError" }
}

/** 方案模式的说明（Codex 协作模式 Plan 的开发者指令；模型目录里没有内置文本，由这里提供）。 */
export const PLAN_MODE_INSTRUCTIONS = `当前是“先出方案”模式。
- 这一轮不要运行估计、不要写结果文件、不要调用 research_deliver。可以用只读命令查看数据（列名、行数、缺失、取值范围）。
- 拿不准的设定（样本、变量、识别策略、标准误与聚类）用 request_user_input 问用户，不要替用户决定。
- 最后把完整方案放在 <proposed_plan> 与 </proposed_plan> 之间，用 Markdown 分节：研究问题、数据与样本、识别策略、模型设定、稳健性检验、预期交付。方案之外只写一两句话。
- 用户确认后会切换到执行模式再动手。`
export const DEFAULT_MODE_INSTRUCTIONS = "当前是执行模式：按用户的要求和已确认的方案执行。"
/**
 * Codex 的提示是写给开发者的英文：给用户看之前改写成中文，开发期警告不推给用户。返回 null 表示不显示。
 * 只改写已知句式；未知内容原样保留并加前缀，不吞掉信息。
 */
export function humanizeNotice(message: string | undefined, final: boolean): string | null {
  const m = String(message ?? "").trim()
  if (!m) return final ? "运行出错" : null
  if (/^Under-development features enabled/i.test(m)) return null
  const re = /^Reconnecting\.{3}\s*(\d+)\/(\d+)/i.exec(m)
  if (re) return `模型服务暂时没有响应，正在自动重试（${re[1]}/${re[2]}）`
  if (/high demand|temporary errors|stream disconnected|error sending request|internal server error|status 5\d\d/i.test(m)) return "模型服务出错，自动重试后仍然失败。可以稍后点“重试”，或在模型设置里测试连接。"
  if (/rate limit|429|too many requests/i.test(m)) return "模型服务限流，自动重试后仍然失败。请稍后再试。"
  if (/context window|context length|maximum context/i.test(m)) return "对话超出了模型的上下文长度。可以新建研究，或让模型先压缩较早的内容。"
  if (/unauthorized|401|invalid api key|authentication/i.test(m)) return "模型密钥无效或已过期（401），请在模型设置里更新。"
  if (/[\u4e00-\u9fff]/.test(m)) return m
  return `模型服务报错：${m}`
}
const collaborationMode = (mode: TurnMode, selectedModel = model.id) => ({ mode, settings: { model: selectedModel, reasoning_effort: null, developer_instructions: mode === "plan" ? PLAN_MODE_INSTRUCTIONS : DEFAULT_MODE_INSTRUCTIONS } })
const BUFFER = 5000
type Pending = { rpcId: number | string; interaction: Interaction; method: string; /** 动态工具的提问：用答案生成工具结果（不是普通的 requestUserInput 应答）。 */ finish?: (answers: Record<string, string[]>) => unknown }
type ProbeRefusalReason = "command_approval" | "file_change_approval" | "permissions_approval" | "question" | "dynamic_tool" | "unsupported_request"

export class WorkspaceWorker {
  readonly paths: WorkspacePaths
  private readonly probe: boolean
  private probeClosed = false
  private probeRefusal: ProbeRefusalReason | null = null
  get probeRefusalReason(): ProbeRefusalReason | null { return this.probeRefusal }
  bootId = randomUUID().slice(0, 8)
  private rpc?: CodexRpc; private starting?: Promise<void>
  private seq = 0; private buffer: GatewayEvent[] = []
  private listeners = new Set<(e: GatewayEvent) => void>()
  private pending = new Map<string, Pending>()
  /** 回合熔断：预算、命令条数、墙钟、内存、重复错误。超限就中断回合并杀掉遗留进程，已有产物保留。 */
  private monitor = new TurnMonitor((threadId, turnId, trip) => void this.halt(threadId, turnId, trip))
  private readonly usage: UsageStore
  private ticker?: ReturnType<typeof setInterval>
  private async halt(threadId: string, turnId: string, trip: Trip) {
    this.emit({ type: "notice", threadId, level: "error", message: trip.message })
    this.emit({ type: "turn.halted", threadId, turnId, kind: trip.kind, message: trip.message })
    appendOutcome(this.paths, { at: Date.now(), kind: "turn_halted", threadId, turnId, haltKind: trip.kind, message: trip.message })
    // 熔断那一刻已经存在的后代进程：中断只让 Codex 停止回合，没停下来的命令（死循环、占内存的进程）由我们清掉。
    // 只清这一批：延迟期间用户发了新消息、启动的新命令不能被误杀。
    const marked = new Set(descendants(this.rootPid() ?? -1, sampleProcesses()).map((d) => d.pid))
    try { await this.interrupt(threadId, turnId) } catch { /* 回合可能刚好结束 */ }
    setTimeout(() => this.killMarked(marked), 2500)
  }
  private rootPid() { return this.rpc?.child.pid }
  private killMarked(marked: Set<number>) {
    const pid = this.rootPid(); if (!pid) return
    for (const d of descendants(pid, sampleProcesses())) if (marked.has(d.pid)) { try { process.kill(d.pid, "SIGKILL") } catch { /* 已经退出 */ } }
  }
  private memoryMB = () => { const pid = this.rootPid(); return pid ? Math.max(0, ...descendants(pid, sampleProcesses()).map((d) => d.rssMB)) : 0 }
  private waiting(threadId: string) { return [...this.pending.values()].some((p) => p.interaction.threadId === threadId && p.interaction.turnId === this.active.get(threadId)) }
  private publishTiming(threadId: string) { const t = this.monitor.timing(threadId); if (t) this.usage.updateTiming(threadId, t) }
  private waitingChanged(threadId: string) { this.monitor.setWaiting(threadId, this.waiting(threadId)); this.publishTiming(threadId) }
  private startTicker() { if (!this.ticker) this.ticker = setInterval(() => { this.monitor.tick((t) => this.waiting(t), this.memoryMB); for (const id of this.active.keys()) this.publishTiming(id) }, 2000) }
  private loaded = new Set<string>()
  gateHook = false
  /** 回合 → 最后一条助手消息（回合结束时判断是否像估计结果）。 */
  private lastText = new Map<string, string>()
  /** 线程 → 本回合开始前的输出目录快照（只把本回合新写出的结果文件推给前端）。 */
  private turnStart = new Map<string, OutputSnapshot>()

  constructor(readonly id: string, private adapter: { url: string; token: string; modelId?: string; deniedRoots?: string[]; expectedCodexVersion?: string }, options: { purpose?: "probe" } = {}) {
    this.probe = options.purpose === "probe"
    if (this.probe && (typeof adapter.modelId !== "string" || !adapter.modelId || adapter.modelId.trim() !== adapter.modelId || /[\x00-\x1f\x7f]/.test(adapter.modelId))) throw new WorkerInitializationError("initialization_failed")
    if (this.probe && (typeof adapter.expectedCodexVersion !== "string" || parseCodexServerVersion(`killstata/${adapter.expectedCodexVersion} (version-check)`) !== adapter.expectedCodexVersion)) throw new WorkerInitializationError("invalid_expected_version")
    this.paths = this.probe ? createProbePaths(id) : workspacePaths(id)
    this.usage = new UsageStore(this.paths.root, (snapshot) => this.emit({ type: "thread.usage.snapshot", snapshot }))
  }

  // ---- 事件 ----
  private emit(body: GatewayEventBody) {
    const e = { ...body, seq: ++this.seq } as GatewayEvent
    this.buffer.push(e); if (this.buffer.length > BUFFER) this.buffer.shift()
    for (const l of this.listeners) l(e)
  }
  subscribe(l: (e: GatewayEvent) => void) { this.listeners.add(l); return () => this.listeners.delete(l) }
  /** 返回 afterSeq 之后的事件；缓冲不足或换过进程时返回 undefined，要求客户端重新读取。 */
  replay(lastId: string | null): GatewayEvent[] | undefined {
    if (!lastId) return []
    const [boot, s] = lastId.split(":"); const after = Number(s)
    if (boot !== this.bootId || !Number.isInteger(after)) return undefined
    if (after >= this.seq) return []
    const first = this.buffer[0]?.seq ?? this.seq + 1
    if (first > after + 1) return undefined
    return this.buffer.filter((e) => e.seq > after)
  }
  /** 丢弃重放缓冲并更换 bootId：已连接的客户端下次重连会收到 resync。 */
  forceResync() { (this as { bootId: string }).bootId = randomUUID().slice(0, 8); this.buffer = [] }
  pendingInteractions() { return [...this.pending.values()].map((p) => p.interaction) }
  usageSnapshots() { for (const id of this.active.keys()) this.publishTiming(id); return this.usage.list() }
  ownsThread(threadId: string) { return this.loaded.has(threadId) || this.active.has(threadId) }
  usageRequestStarted(meta: UpstreamRequestMeta) { return this.usage.requestStarted(meta) }
  usageRequestFinished(meta: UpstreamRequestMeta, terminal: UpstreamTerminal) { return this.usage.requestFinished(meta, terminal) }
  usageCoverageGap(threadId?: string) {
    const ids = threadId ? [threadId] : new Set([...this.loaded, ...this.usage.list().map((s) => s.threadId)])
    for (const id of ids) this.usage.markCoverageGap(id)
  }

  // ---- 进程 ----
  ensure() {
    if (this.probeClosed || this.probeRefusal !== null) return Promise.reject(new WorkerInitializationError("initialization_failed"))
    if (this.rpc) return Promise.resolve()
    return (this.starting ??= this.start().finally(() => { this.starting = undefined }))
  }
  private async start() {
    const expected = this.adapter.expectedCodexVersion
    if ((this.probe && expected === undefined) || (expected !== undefined && (typeof expected !== "string" || parseCodexServerVersion(`killstata/${expected} (version-check)`) !== expected))) throw new WorkerInitializationError("invalid_expected_version")
    this.emit({ type: "worker.status", status: "starting" })
    prepareCodexHome(this.paths, this.adapter.url, { modelId: this.adapter.modelId, deniedRoots: this.adapter.deniedRoots, ...(this.probe ? { purpose: "probe" as const } : {}) })
    const rpc = new CodexRpc({ KILLSTATA_ADAPTER_TOKEN: this.adapter.token }, this.paths.codexHome, this.paths.outputs)
    rpc.onNotification = (m) => this.onNotification(m)
    rpc.onServerRequest = (m) => void this.onServerRequest(m)
    rpc.onExit = () => { if (this.rpc === rpc) { this.rpc = undefined; this.cleanup() } }
    if (expected === undefined) await rpc.init()
    else {
      let initialized = false
      try {
        await rpc.init(); initialized = true
        if (rpc.serverVersion !== expected) throw new WorkerInitializationError("version_mismatch")
      } catch {
        try { await rpc.closeAndWait() } catch { throw new WorkerInitializationError("initialization_failed") }
        throw new WorkerInitializationError(initialized ? "version_mismatch" : "initialization_failed")
      }
    }
    this.rpc = rpc; this.startTicker()
    // 交付闸门（Stop Hook）：只信任我们自己写的那一条。不可用时退回“只在回合结束时标记”，并明确告知。
    if (!this.probe) {
      this.gateHook = await trustOwnHook(rpc, this.paths).catch(() => false)
      if (!this.gateHook) this.emit({ type: "notice", level: "warning", message: "交付闸门（停止前检查）当前不可用：给出估计结果但没有交付时，只会在回合结束后标记，不会要求模型继续。" })
    }
    this.emit({ type: "worker.status", status: "ready" })
  }
  /** threadId → turnId。startTurn 同步占位，防止同一线程的并发提交。 */
  private active = new Map<string, string>()
  private endedTurns = new Set<string>()
  private rememberEnded(turnId: string) { this.endedTurns.add(turnId); if (this.endedTurns.size > BUFFER) this.endedTurns.delete(this.endedTurns.values().next().value!) }
  activeTurns() { return [...this.active].map(([threadId, turnId]) => ({ threadId, turnId })) }
  hasActive() { return this.active.size > 0 }
  /** 没有运行中的回合时才停止进程，避免打断正在进行的研究。 */
  stopIfIdle() { if (!this.hasActive()) this.stop() }
  /** 进程消失后：待答请求已失效，不能留给用户回答。 */
  private cleanup() {
    this.loaded.clear()
    if (this.ticker) { clearInterval(this.ticker); this.ticker = undefined }
    for (const [threadId, turnId] of this.active) {
      if (turnId !== "pending") this.rememberEnded(turnId)
      const stats = this.monitor.end(threadId)
      if (stats) this.usage.updateTiming(threadId, { ...stats.timing, phase: "unknown", phaseSince: null })
      this.emit({ type: "turn.completed", threadId, turnId, status: "failed", error: "研究进程意外退出，本轮已中止。已有内容保留，可以继续发送新消息。" })
    }
    this.active.clear()
    for (const [id, p] of this.pending) this.emit({ type: "interaction.resolved", interactionId: id, threadId: p.interaction.threadId })
    this.pending.clear()
    this.emit({ type: "worker.status", status: "exited" })
  }
  /** 立即摘掉引用，后续请求会拉起新进程，不会发给正在退出的旧进程。 */
  stop() { const r = this.rpc; if (!r) return; this.rpc = undefined; this.cleanup(); r.close() }
  /** 与 stop 相同，但等进程真正退出后再返回。 */
  async stopAndWait() { const r = this.rpc; if (!r) return; this.rpc = undefined; this.cleanup(); await r.closeAndWait() } // 清理统一走 onExit，待答请求一并作废

  /** 工厂关闭自检后不再重开；普通stop/ensure仍保持可重启。 */
  async closeProbeAndWait() {
    if (this.probe) this.probeClosed = true
    try { await this.starting } catch { /* 初始化失败仍继续确认已挂接进程退出。 */ }
    await this.stopAndWait()
  }

  // ---- 线程 ----
  private threadParams(instructions?: Pick<ThreadInstructionInput, "baseInstructions" | "developerInstructions"> | null) {
    const common = { cwd: this.paths.outputs, permissions: "research", approvalPolicy: "on-request" }
    if (this.probe) return { ...common, baseInstructions: PROBE_INSTRUCTIONS, developerInstructions: developerInstructions(this.paths, { purpose: "probe" }) }
    return { ...common, ...(instructions ? { baseInstructions: instructions.baseInstructions, developerInstructions: instructions.developerInstructions } : {}) }
  }
  private threadInstructions(threadId: string): ThreadInstructions | null {
    const receipt = readThreadInstructions(this.paths, threadId)
    if (!receipt && readWorkspaceInstructions(this.paths)) throw new Error("研究线程的指令记录尚未完成或已缺失，不能继续。")
    return receipt
  }
  async createThread() {
    const instructions = this.probe ? undefined : captureThreadInstructions(this.paths)
    await this.ensure()
    const r = await this.rpc!.request("thread/start", { ...this.threadParams(instructions), dynamicTools: this.probe ? [] : [deliverToolSpec, specToolSpec] })
    if (instructions) bindThreadInstructions(this.paths, r.thread.id, instructions)
    this.loaded.add(r.thread.id)
    this.usage.registerFreshThread(r.thread.id)
    return r.thread.id as string
  }
  async listThreads(archived = false): Promise<ThreadSummary[]> {
    await this.ensure()
    const r = await this.rpc!.request("thread/list", { limit: 100, sortKey: "updated_at", archived })
    const forks = this.forks()
    const summary = (t: any): ThreadSummary => ({ id: t.id, title: t.name || t.preview || "新研究", updatedAt: (t.updatedAt ?? 0) * 1000, ...(forks[t.id] ? { forkedFrom: forks[t.id] } : {}) })
    const list: ThreadSummary[] = (r.data ?? []).map(summary)
    // 刚分叉、还没跑过回合的研究 Codex 暂不列出；按分叉记录补上（已归档或已不存在的跳过）。
    if (!archived) {
      const listed = new Set(list.map((t) => t.id))
      for (const id of Object.keys(forks).filter((x) => !listed.has(x)).slice(-20)) {
        try { const t = (await this.rpc!.request("thread/read", { threadId: id, includeTurns: false })).thread; if (t && !t.archived) list.push(summary(t)) } catch { /* 已删除 */ }
      }
      list.sort((a, b) => b.updatedAt - a.updatedAt)
    }
    return list
  }
  async readThread(threadId: string) {
    await this.ensure()
    const r = await this.rpc!.request("thread/read", { threadId, includeTurns: true })
    return { turns: r.thread.turns ?? [] }
  }
  private async load(threadId: string) {
    if (this.loaded.has(threadId)) return
    const instructions = this.probe ? undefined : this.threadInstructions(threadId)
    await this.rpc!.request("thread/resume", { threadId, ...this.threadParams(instructions) })
    this.loaded.add(threadId)
  }
  private modesFile() { return path.join(this.paths.root, "thread-modes.json") }
  private modes(): Record<string, TurnMode> { try { return existsSync(this.modesFile()) ? JSON.parse(readFileSync(this.modesFile(), "utf8")) : {} } catch { return {} } }
  private setMode(threadId: string, mode: TurnMode) { const f = this.modesFile(); writeFileSync(f + ".tmp", JSON.stringify({ ...this.modes(), [threadId]: mode })); renameSync(f + ".tmp", f) }
  /** 协作模式在 Codex 里跨回合保持，所以只在模式变化时带上（默认模式的线程从不带，保持原有请求不变）。 */
  async startTurn(threadId: string, text: string, mode: TurnMode = "default") {
    if (this.active.has(threadId)) throw new TurnInProgressError()
    this.active.set(threadId, "pending") // 同步占位，期间的第二次提交会被拒绝
    try {
      await this.ensure(); await this.load(threadId)
      if (!this.probe) try { this.turnStart.set(threadId, snapshotOutputs(this.paths)) } catch { /* 快照失败只影响结果卡 */ }
      const prev = this.modes()[threadId] ?? "default"
      const r = await this.rpc!.request("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }], ...(mode !== prev ? { collaborationMode: collaborationMode(mode, this.adapter.modelId) } : {}) })
      if (mode !== prev) this.setMode(threadId, mode)
      if (!this.endedTurns.has(r.turn.id)) this.active.set(threadId, r.turn.id)
      return r.turn.id as string
    } catch (e) { if (this.active.get(threadId) === "pending") this.active.delete(threadId); throw e }
  }
  /** threadId → 已受理的补充请求 ID（去重，防止重复提交）。 */
  private steered = new Map<string, Set<string>>()
  /**
   * 回合运行中补充一句话（turn/steer）。只接受该线程当前的活动回合：
   * 没有活动回合 / 回合 ID 对不上 → SteerError；有待回答的请求时拒绝，必须先处理它；相同 clientRequestId 只受理一次。
   */
  async steer(threadId: string, text: string, expectedTurnId?: string, clientRequestId?: string): Promise<{ turnId: string; deduped: boolean }> {
    const turnId = this.active.get(threadId)
    if (!turnId || turnId === "pending" || !this.rpc) throw new SteerError("no_active_turn", "这个研究当前没有运行中的回合")
    if (expectedTurnId && expectedTurnId !== turnId) throw new SteerError("turn_mismatch", "运行中的回合已经变化，请重新发送")
    if ([...this.pending.values()].some((p) => p.interaction.threadId === threadId)) throw new SteerError("interaction_pending", "请先处理上方等待你决定的请求")
    const seen = this.steered.get(threadId) ?? new Set<string>(); this.steered.set(threadId, seen)
    if (clientRequestId) { if (seen.has(clientRequestId)) return { turnId, deduped: true }; seen.add(clientRequestId); if (seen.size > 100) seen.delete(seen.values().next().value!) }
    try {
      await this.rpc.request("turn/steer", { threadId, expectedTurnId: turnId, input: [{ type: "text", text, text_elements: [] }] })
      return { turnId, deduped: false }
    } catch (e) {
      if (clientRequestId) seen.delete(clientRequestId) // 没有受理，允许重试
      if (/no active turn|expected active turn/i.test((e as Error).message)) throw new SteerError("no_active_turn", "回合刚刚结束，补充没有送达")
      throw e
    }
  }
  private forksFile() { return path.join(this.paths.root, "thread-forks.json") }
  forks(): Record<string, string> { try { return existsSync(this.forksFile()) ? JSON.parse(readFileSync(this.forksFile(), "utf8")) : {} } catch { return {} } }
  /**
   * 从某一回合（含）之后分叉出新研究（thread/fork）：原研究不变，新研究只带到 lastTurnId 为止的记录。
   * 不传开发者指令，新研究沿用原研究创建时的指令与约定。原研究运行中时拒绝。
   */
  async fork(threadId: string, lastTurnId?: string): Promise<string> {
    if (this.active.has(threadId)) throw new ForkError("turn_in_progress", "这个研究正在运行，先停止或等它结束再分叉")
    const instructions = this.probe ? undefined : this.threadInstructions(threadId)
    await this.ensure()
    if (lastTurnId) {
      const turns = (await this.readThread(threadId)).turns
      if (!turns.some((t: any) => t.id === lastTurnId)) throw new ForkError("turn_not_found", "找不到要分叉的那一步")
    }
    const { developerInstructions: _ignored, ...params } = this.threadParams(instructions)
    const r = await this.rpc!.request("thread/fork", { threadId, ...(lastTurnId ? { lastTurnId } : {}), ...params })
    const id = r.thread.id as string
    if (instructions) bindThreadInstructions(this.paths, id, { productDigest: instructions.productDigest, contextDigest: instructions.contextDigest, conventionsText: instructions.conventionsText,
      baseInstructions: instructions.baseInstructions, developerInstructions: instructions.developerInstructions, parentThreadId: threadId })
    this.loaded.add(id)
    this.usage.registerFreshThread(id)
    // 分叉出的线程没有预览文字，直接命名为“原标题（分叉）”，列表里一眼能认出来。
    try {
      const src = (await this.rpc!.request("thread/read", { threadId, includeTurns: false })).thread
      const title = String(src?.name || src?.preview || "研究").slice(0, 80)
      await this.rpc!.request("thread/name/set", { threadId: id, name: `${title}（分叉）` })
    } catch { /* 命名失败不影响分叉 */ }
    const f = this.forksFile(); writeFileSync(f + ".tmp", JSON.stringify({ ...this.forks(), [id]: threadId })); renameSync(f + ".tmp", f)
    const m = this.modes()[threadId]; if (m) this.setMode(id, m)
    return id
  }
  async renameThread(threadId: string, name: string) { await this.ensure(); await this.rpc!.request("thread/name/set", { threadId, name }) }
  async archiveThread(threadId: string) {
    if (this.active.has(threadId)) throw new TurnInProgressError()
    await this.ensure(); await this.rpc!.request("thread/archive", { threadId }); this.loaded.delete(threadId)
  }
  async unarchiveThread(threadId: string) { await this.ensure(); await this.rpc!.request("thread/unarchive", { threadId }) }
  async compact(threadId: string) {
    await this.ensure(); await this.load(threadId)
    await this.rpc!.request("thread/compact/start", { threadId })
  }
  async interrupt(threadId: string, turnId: string) {
    if (!this.rpc) throw new Error("工作区未运行")
    await this.rpc.request("turn/interrupt", { threadId, turnId })
  }

  // ---- 通知投影（白名单） ----
  private onNotification(m: any) {
    const p = m.params ?? {}
    switch (m.method) {
      case "turn/started": {
        const turnId = p.turn.id, previous = this.usage.read(p.threadId)?.timing
        if (this.endedTurns.has(turnId) || this.monitor.timing(p.threadId)?.turnId === turnId || previous && previous.turnId === turnId && (previous.phase === "ended" || previous.phase === "unknown")) return
        this.active.set(p.threadId, p.turn.id); this.monitor.begin(p.threadId, p.turn.id)
        this.emit({ type: "turn.started", threadId: p.threadId, turnId: p.turn.id })
        this.usage.beginTurn(p.threadId, p.turn.id, this.monitor.timing(p.threadId)!)
        return this.waitingChanged(p.threadId)
      }
      case "turn/completed":
        if (this.active.get(p.threadId) !== p.turn.id) return
        this.rememberEnded(p.turn.id)
        this.active.delete(p.threadId); const stats = this.monitor.end(p.threadId)
        if (stats) this.usage.updateTiming(p.threadId, stats.timing)
        appendOutcome(this.paths, { at: Date.now(), kind: "turn_completed", threadId: p.threadId, turnId: p.turn.id, status: p.turn.status, ...(stats ? { commands: stats.commands, tokens: stats.tokens, tokenSource: "codex_context", activeSeconds: Math.round(stats.activeMs / 1000), waitingSeconds: Math.round((stats.timing.waitingMs ?? 0) / 1000) } : {}) })
        if (!this.probe) {
          try { for (const result of scanResults(this.paths, p.threadId, p.turn.id, this.turnStart.get(p.threadId) ?? snapshotOutputs(this.paths))) this.emit({ type: "result.saved", result }) } catch { /* 同上 */ }
          void this.syncLedger(p.threadId, p.turn.id)
          if (p.turn.status === "completed" && recordIfUndelivered(this.paths, p.threadId, p.turn.id, this.lastText.get(p.turn.id))) this.emit({ type: "delivery.missing", threadId: p.threadId, turnId: p.turn.id })
        }
        this.lastText.delete(p.turn.id)
        return this.emit({ type: "turn.completed", threadId: p.threadId, turnId: p.turn.id, status: p.turn.status, error: p.turn.error?.message ? humanizeNotice(p.turn.error.message, true) ?? undefined : undefined })
      case "item/started": if (p.item?.type === "commandExecution") this.monitor.command(p.threadId); return this.emit({ type: "item.started", threadId: p.threadId, turnId: p.turnId, item: p.item })
      case "turn/plan/updated": {
        const plan = normalizePlan({ threadId: p.threadId, turnId: p.turnId, explanation: p.explanation, plan: p.plan }); if (!plan) return
        savePlan(this.paths, plan); return this.emit({ type: "plan.updated", ...plan })
      }
      case "configWarning": case "deprecationNotice": case "guardianWarning":
        // 给开发者看的提示，不打扰用户；配置有问题时靠它定位。
        console.error(`[codex ${this.id}] ${m.method}: ${redact(String(p.summary ?? p.message ?? "").slice(0, 300))}`); return
      case "serverRequest/resolved": {
        // Codex 撤销了一条待答请求（用户停止了回合、回合失败等）：Gateway 不能继续把它当作待答。
        for (const [id, x] of this.pending) if (x.rpcId === p.requestId && x.interaction.threadId === p.threadId) { this.pending.delete(id); this.waitingChanged(p.threadId); this.emit({ type: "interaction.resolved", interactionId: id, threadId: p.threadId }) }
        return
      }
      case "hook/completed":
        if (p.run?.status === "failed") this.emit({ type: "notice", threadId: p.threadId, level: "warning", message: "交付闸门检查没有正常完成，这一轮的结果没有经过闸门检查。" + (p.run.entries?.[0]?.text ? `（${String(p.run.entries[0].text).slice(0, 120)}）` : "") })
        return
      case "item/completed":
        if (p.item?.type === "agentMessage" && typeof p.item.text === "string") this.lastText.set(p.turnId, p.item.text)
        if (p.item?.type === "commandExecution") { const code = p.item.exitCode; const bad = p.item.status === "failed" || (typeof code === "number" && code !== 0); this.monitor.outcome(p.threadId, !bad, bad ? errorSignature(String(p.item.aggregatedOutput ?? ""), code) : "") }
        else if (p.item?.type === "dynamicToolCall" && p.item.success === false) this.monitor.outcome(p.threadId, false, `${p.item.tool}:${errorSignature(JSON.stringify(p.item.contentItems ?? p.item.result ?? ""), null)}`)
        if (!this.probe && p.item?.type === "commandExecution") {
          const endedAt = Date.now(); const by = typeof p.item.id === "string" ? { itemId: p.item.id as string, startedAt: endedAt - Number(p.item.durationMs ?? 0), endedAt } : undefined
          void this.syncLedger(p.threadId, p.turnId)
          try { for (const result of scanResults(this.paths, p.threadId, p.turnId, this.turnStart.get(p.threadId) ?? snapshotOutputs(this.paths), by)) this.emit({ type: "result.saved", result }) }
          catch { /* 结果卡只是投影，扫描失败不影响回合 */ }
        }
        return this.emit({ type: "item.completed", threadId: p.threadId, turnId: p.turnId, item: p.item })
      case "item/agentMessage/delta": return this.emit({ type: "item.delta", threadId: p.threadId, turnId: p.turnId, itemId: p.itemId, kind: "text", delta: p.delta })
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta": return this.emit({ type: "item.delta", threadId: p.threadId, turnId: p.turnId, itemId: p.itemId, kind: "reasoning", delta: p.delta })
      case "item/plan/delta": return this.emit({ type: "item.delta", threadId: p.threadId, turnId: p.turnId, itemId: p.itemId, kind: "plan", delta: p.delta })
      case "item/commandExecution/outputDelta": return this.emit({ type: "item.delta", threadId: p.threadId, turnId: p.turnId, itemId: p.itemId, kind: "output", delta: p.delta })
      case "thread/tokenUsage/updated":
        this.monitor.tokens(p.threadId, p.tokenUsage?.total?.totalTokens, p.tokenUsage?.last?.totalTokens)
        this.usage.updateContext(p.threadId, p.turnId, p.tokenUsage)
        return this.emit({ type: "thread.usage", threadId: p.threadId, turnId: p.turnId, usage: p.tokenUsage })
      case "error": { const message = humanizeNotice(p.error?.message, !p.willRetry); return message ? this.emit({ type: "notice", threadId: p.threadId, level: p.willRetry ? "warning" : "error", message, willRetry: p.willRetry }) : undefined }
      case "warning": { const message = humanizeNotice(p.message, false); return message ? this.emit({ type: "notice", threadId: p.threadId, level: "warning", message }) : undefined }
    }
  }

  // ---- 服务端请求 ----
  private addInteraction(m: any, interaction: Interaction) {
    this.pending.set(interaction.id, { rpcId: m.id, interaction, method: m.method })
    this.waitingChanged(interaction.threadId)
    this.emit({ type: "interaction.requested", interaction })
  }
  private async onServerRequest(m: any) {
    if (this.probe) {
      const rpc = this.rpc
      if (!rpc) return
      let result: unknown
      switch (m.method) {
        case "item/commandExecution/requestApproval": this.probeRefusal ??= "command_approval"; result = { decision: "decline" }; break
        case "item/fileChange/requestApproval": this.probeRefusal ??= "file_change_approval"; result = { decision: "decline" }; break
        case "item/permissions/requestApproval": this.probeRefusal ??= "permissions_approval"; result = { permissions: {}, scope: "turn" }; break
        case "item/tool/call": this.probeRefusal ??= "dynamic_tool"; result = { contentItems: [{ type: "inputText", text: "自检不接受额外交互。" }], success: false }; break
        default: this.probeRefusal ??= m.method === "item/tool/requestUserInput" ? "question" : "unsupported_request"
      }
      try {
        if (result) rpc.respond(m.id, result)
        else rpc.child.stdin!.write(JSON.stringify({ id: m.id, error: { code: -32601, message: "自检不接受额外交互。" } }) + "\n")
      } catch { /* 无法写回拒绝也不授予权限，仍关闭本私有进程。 */ }
      finally { try { await this.stopAndWait() } catch { throw new WorkerInitializationError("initialization_failed") } }
      return
    }
    const p = m.params ?? {}; const id = randomUUID()
    const base = { id, threadId: p.threadId, turnId: p.turnId }
    switch (m.method) {
      case "item/commandExecution/requestApproval":
        return this.addInteraction(m, { ...base, kind: "command", command: p.command ?? "", cwd: p.cwd ?? undefined, reason: p.reason ?? undefined, network: !!p.networkApprovalContext })
      case "item/fileChange/requestApproval":
        return this.addInteraction(m, { ...base, kind: "fileChange", reason: p.reason ?? undefined })
      case "item/permissions/requestApproval":
        return this.addInteraction(m, { ...base, kind: "permissions", reason: p.reason ?? undefined, detail: JSON.stringify(p.permissions ?? {}) })
      case "item/tool/requestUserInput": {
        const questions: InteractionQuestion[] = (p.questions ?? []).map((q: any) => ({ id: q.id, header: q.header, question: q.question, isOther: !!q.isOther, options: q.options ?? [] }))
        return this.addInteraction(m, { ...base, kind: "question", questions })
      }
      case "item/tool/call": return this.onDynamicTool(m)
      default:
        // 未知请求明确拒绝，不默认批准。
        this.rpc?.child.stdin!.write(JSON.stringify({ id: m.id, error: { code: -32601, message: `Gateway 不支持 ${m.method}` } }) + "\n")
    }
  }
  /** 在 repro 权限档案下执行命令（输入只读、仅复现目录可写、无网络）。 */
  private exec = async (command: string[], cwd: string, timeoutMs: number) => {
    if (!this.rpc) throw new Error("工作区进程未运行")
    const r = await this.rpc.request("command/exec", { command, cwd, env: reproEnv(), permissionProfile: "repro", timeoutMs, outputBytesCap: 200_000 }, timeoutMs + 30_000).catch((e: Error) => ({ error: e.message }))
    if ("error" in r) return { exitCode: null, stdout: "", stderr: String(r.error), timedOut: /timeout/i.test(String(r.error)) }
    return { exitCode: r.exitCode as number, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? ""), timedOut: false }
  }
  /** 在沙箱（repro 档案：输入只读、无网络）里生成输入文件的读取说明。 */
  async profileInput(file: string) {
    await this.ensure(); mkdirSync(this.paths.repro, { recursive: true })
    const r = await this.exec([paths.python, "-m", "killstata_econometrics_engine.tables", "profile", file], this.paths.repro, 180_000)
    if (r.exitCode !== 0) throw new Error(r.timedOut ? "解析超时" : redact(r.stderr.slice(-400) || `退出码 ${r.exitCode}`))
    return JSON.parse(r.stdout)
  }
  /** 数据体检只写指定派生文件；stdout保留小清单，不把整表统计塞进RPC输出。 */
  async profileDataInput(file: string, output: string) {
    await this.ensure()
    const code = `import hashlib,json,sys
from killstata_econometrics_engine.data_profile import profile_table
from killstata_econometrics_engine.errors import EngineError
try:
    profile=profile_table(sys.argv[1])
    raw=(json.dumps(profile,ensure_ascii=False,sort_keys=True,allow_nan=False)+"\\n").encode("utf-8")
    if len(raw)>2*1024*1024:
        print(json.dumps({"error":"PROFILE_TOO_LARGE"}));sys.exit(2)
    with open(sys.argv[2],"xb") as stream: stream.write(raw)
    print(json.dumps({"schema":"killstata_data_profile_file","version":1,"path":"profile.json","sha256":hashlib.sha256(raw).hexdigest(),"bytes":len(raw)}))
except EngineError as error:
    print(json.dumps({"error":error.code}));sys.exit(1)
`
    return this.exec([paths.python, "-c", code, file, output], this.paths.repro, 180_000)
  }
  filesChanged() { this.emit({ type: "files.changed" }) }
  dictionaryChanged(change: { inputName: string; revision: number; digest: string }) { this.emit({ type: "dictionary.changed", ...change }) }
  private async onDynamicTool(m: any) {
    const p = m.params
    const respond = (success: boolean, text: string) => this.rpc?.respond(m.id, { contentItems: [{ type: "inputText", text }], success })
    if (p.tool === "research_spec") return this.onSpec(m)
    if (p.tool !== "research_deliver") return respond(false, `未知工具：${p.tool}`)
    try {
      await this.syncLedger(p.threadId, String(p.turnId)) // 交付前先把引擎写下的决定收进账本
      const delivery: Delivery = await createDelivery(this.paths, p.threadId, p.arguments, this.exec)
      markDelivered(this.paths, String(p.turnId))
      appendOutcome(this.paths, { at: Date.now(), kind: "delivery_created", threadId: p.threadId, turnId: String(p.turnId), deliveryId: delivery.id, reproduction: delivery.reproduction.status,
        badFiles: delivery.reproduction.files.filter((f) => f.result === "mismatch" || f.result === "missing").map((f) => `${f.result}:${f.path}`), failedChecks: (delivery.ledger?.checks ?? []).filter((c) => !c.ok).map((c) => c.name), estimation: delivery.ledger?.estimation === true })
      this.emit({ type: "delivery.created", delivery })
      const r = delivery.reproduction
      respond(true, JSON.stringify({ deliveryId: delivery.id, files: delivery.files.map((f) => ({ path: f.path, role: f.role })), verification: "unverified",
        reproduction: { status: r.status, reason: r.reason, files: r.files, stderrTail: r.stderrTail }, note: r.status === "mismatch" || r.status === "failed" ? "复现没有通过，请修正入口脚本后重新交付；不要声称已复现。" : undefined }))
    } catch (e) { appendOutcome(this.paths, { at: Date.now(), kind: "delivery_refused", threadId: p.threadId, turnId: String(p.turnId), reason: (e as Error).message }); respond(false, "交付被拒绝：" + (e as Error).message) }
  }

  /** 主规格卡：把规格显示给用户，等用户确认；确认后才记入账本（decidedBy=user）。工具调用在用户回答前一直挂起。 */
  private onSpec(m: any) {
    const p = m.params; const respond = (success: boolean, body: unknown) => this.rpc?.respond(m.id, { contentItems: [{ type: "inputText", text: JSON.stringify(body) }], success })
    let spec; try { spec = parseMainSpec(p.arguments) } catch (e) { return respond(false, { error: "主规格卡无效：" + (e as Error).message }) }
    const id = randomUUID()
    const interaction: Interaction = { id, threadId: p.threadId, turnId: p.turnId, kind: "question", questions: [{
      id: "spec", header: "确认主规格", question: "请确认这次要估计的主规格。确认后才能交付估计结果；不对的话选“需要修改”并写下要改什么。", isOther: true,
      options: [{ label: CONFIRM_LABEL, description: "按这张卡估计和交付" }, { label: "需要修改", description: "在下面写明要改什么" }], card: specCard(spec) }] }
    this.pending.set(id, { rpcId: m.id, interaction, method: m.method, finish: (answers) => {
      const a = String((answers.spec ?? [])[0] ?? "").trim()
      if (a === CONFIRM_LABEL) {
        const d = confirmMainSpec(this.paths, p.threadId, p.turnId, spec); this.emit({ type: "decision.recorded", threadId: p.threadId, decision: d })
        return { contentItems: [{ type: "inputText", text: JSON.stringify({ confirmed: true, specId: d.id, note: "用户已确认主规格卡。估计、保存结果（save_result）和交付都要按这张卡；要改设定先重新提交并让用户确认。" }) }], success: true }
      }
      const feedback = a === "需要修改" || !a ? "" : a
      return { contentItems: [{ type: "inputText", text: JSON.stringify({ confirmed: false, userFeedback: feedback, note: feedback ? "用户没有确认，请按反馈修改后再次调用 research_spec。" : "用户选了“需要修改”但没写具体意见：先用 request_user_input 问清要改什么，再重新提交。" }) }], success: true }
    } })
    this.waitingChanged(p.threadId)
    this.emit({ type: "interaction.requested", interaction })
  }
  private ledgerSig = new Map<string, string>()
  /** 把引擎写在输出目录里的研究决定收进账本（谁决定由 Gateway 核对）。文件没变化时不做任何事。 */
  async syncLedger(threadId: string, turnId?: string) {
    try {
      const f = path.join(this.paths.outputs, "ledger", "decisions.jsonl"); if (!existsSync(f)) return
      const st = statSync(f); const sig = `${st.size}:${st.mtimeMs}`; if (this.ledgerSig.get(threadId) === sig) return
      this.ledgerSig.set(threadId, sig)
      const turns = (await this.readThread(threadId)).turns ?? []; const texts: string[] = []
      for (const t of turns) for (const it of t.items ?? []) if (it.type === "userMessage") texts.push((it.content ?? []).map((c: any) => c.text ?? "").join(""))
      for (const d of collectEngineDecisions(this.paths, threadId, turnId, [...texts, ...readAnswers(this.paths, threadId)], readThreadInstructions(this.paths, threadId)?.conventionsText ?? "")) this.emit({ type: "decision.recorded", threadId, decision: d })
    } catch { /* 账本收集失败不影响研究；交付前还会再收一次 */ }
  }

  /** 只按原请求 ID 回复；重复或过期回复被拒绝。 */
  reply(interactionId: string, reply: InteractionReply) {
    const p = this.pending.get(interactionId)
    if (!p || !this.rpc) throw new Error("请求不存在或已结束")
    const { interaction } = p
    let result: unknown
    if (interaction.kind === "question") {
      if (reply.kind !== "answers") throw new Error("该请求需要回答")
      const answers = Object.fromEntries(interaction.questions.map((q) => [q.id, { answers: (reply.answers[q.id] ?? []).map(String) }]))
      for (const q of interaction.questions) for (const a of reply.answers[q.id] ?? []) { try { recordAnswer(this.paths, interaction.threadId, q.question, String(a)) } catch { /* 记录失败只影响原话核对 */ } }
      result = p.finish ? p.finish(reply.answers) : { answers }
    } else {
      if (reply.kind !== "decision") throw new Error("该请求需要批准或拒绝")
      if (interaction.kind === "permissions") result = { permissions: reply.approve ? JSON.parse(interaction.detail) : {}, scope: "turn" }
      else result = { decision: reply.approve ? "accept" : "decline" }
    }
    this.pending.delete(interactionId)
    this.waitingChanged(interaction.threadId)
    this.rpc.respond(p.rpcId, result)
    this.emit({ type: "interaction.resolved", interactionId, threadId: interaction.threadId })
  }
}
