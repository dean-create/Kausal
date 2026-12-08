// 可恢复的统计投影；Codex上下文不等于实际消费，不参与实验预算结算。
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import path from "node:path"
import type { ThreadUsageSnapshot, TokenCounts, TurnTelemetry, UsageTiming } from "../../../packages/contract/src"
import type { UpstreamRequestMeta, UpstreamTerminal } from "../../../packages/model-adapter/src/accounting"
import { ProviderUsageJournal } from "./provider-usage"

const MAX_BYTES = 64 * 1024
const MAX_TURNS_TELEMETRY = 200
const id = (v: unknown): v is string => typeof v === "string" && /^[0-9a-zA-Z-]{1,80}$/.test(v)
const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const uint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const nullable = (v: unknown) => v === null || uint(v)
const empty = (): TokenCounts => ({ input: null, output: null, total: null, cachedInput: null })
const consumption = (turnId: string | null): ThreadUsageSnapshot["consumption"] => ({ source: "unknown", turnId, turn: empty(), cumulative: empty(), complete: false })
const copy = <T>(v: T): T => structuredClone(v)
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

function tokenCounts(raw: unknown, codex: boolean): TokenCounts | undefined {
  if (codex && raw == null) return empty()
  if (!obj(raw)) return undefined
  const keys = codex ? ["inputTokens", "outputTokens", "totalTokens", "cachedInputTokens", "cacheWriteInputTokens", "reasoningOutputTokens"] : ["input", "output", "total", "cachedInput"]
  if (keys.some((k) => !(codex && raw[k] === undefined) && !nullable(raw[k]))) return undefined
  return { input: raw[keys[0]!] ?? null, output: raw[keys[1]!] ?? null, total: raw[keys[2]!] ?? null, cachedInput: raw[keys[3]!] ?? null }
}
function timing(raw: unknown): UsageTiming | undefined {
  if (!obj(raw) || !id(raw.turnId) || !["running", "waiting", "ended", "unknown"].includes(raw.phase) ||
    ![raw.startedAt, raw.phaseSince, raw.activeMs, raw.waitingMs].every(nullable) || !uint(raw.observedAt) ||
    raw.startedAt !== null && raw.startedAt > raw.observedAt || raw.phaseSince !== null && raw.phaseSince > raw.observedAt) return undefined
  return { turnId: raw.turnId, phase: raw.phase, startedAt: raw.startedAt, phaseSince: raw.phaseSince, activeMs: raw.activeMs, waitingMs: raw.waitingMs, observedAt: raw.observedAt }
}
function context(turnId: string, raw: unknown): ThreadUsageSnapshot["codexContext"] | undefined {
  if (!obj(raw)) return undefined
  const total = tokenCounts(raw.total, true), last = tokenCounts(raw.last, true), window = raw.modelContextWindow ?? null
  if (!total || !last || !nullable(window)) return undefined
  return { turnId, total, last, modelContextWindow: window }
}
function turnTelemetryEntry(raw: unknown): TurnTelemetry | undefined {
  if (!obj(raw) || !id(raw.turnId) || !["running", "waiting", "ended", "unknown"].includes(raw.phase) ||
    ![raw.elapsedMs, raw.activeMs, raw.waitingMs, raw.inputTokens, raw.outputTokens, raw.totalTokens, raw.cachedInputTokens].every(nullable) ||
    (raw.reasoningTokens !== undefined && !nullable(raw.reasoningTokens)) ||
    (raw.partial !== undefined && typeof raw.partial !== "boolean") ||
    !["provider_reported", "unknown"].includes(raw.source)) return undefined
  if (raw.source === "unknown" && (raw.partial === true || raw.inputTokens !== null || raw.outputTokens !== null || raw.totalTokens !== null || raw.cachedInputTokens !== null || (raw.reasoningTokens !== undefined && raw.reasoningTokens !== null))) {
    return undefined
  }
  if (raw.inputTokens !== null && raw.outputTokens !== null && raw.totalTokens !== null && raw.inputTokens + raw.outputTokens !== raw.totalTokens) {
    return undefined
  }
  if (raw.inputTokens !== null && raw.cachedInputTokens !== null && raw.cachedInputTokens > raw.inputTokens) {
    return undefined
  }
  return {
    turnId: raw.turnId,
    phase: raw.phase,
    elapsedMs: raw.elapsedMs,
    activeMs: raw.activeMs,
    waitingMs: raw.waitingMs,
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    totalTokens: raw.totalTokens,
    cachedInputTokens: raw.cachedInputTokens,
    ...(raw.reasoningTokens !== undefined ? { reasoningTokens: raw.reasoningTokens } : {}),
    ...(raw.partial === true ? { partial: true } : {}),
    source: raw.source,
  }
}
function snapshot(raw: unknown, threadId: string): ThreadUsageSnapshot | undefined {
  if (!obj(raw) || raw.schema !== "killstata_usage_snapshot" || raw.version !== 1 || raw.threadId !== threadId || !uint(raw.revision) || raw.revision < 1 ||
    !uint(raw.updatedAt) || raw.availability !== "available" || raw.warning !== undefined) return undefined
  const c = raw.consumption
  if (!obj(c) || !["unknown", "provider_reported"].includes(c.source) || typeof c.complete !== "boolean" || !(c.turnId === null || id(c.turnId))) return undefined
  const turn = tokenCounts(c.turn, false), cumulative = tokenCounts(c.cumulative, false)
  if (!turn || !cumulative || c.source === "unknown" && (c.complete || !equal(turn, empty()) || !equal(cumulative, empty()))) return undefined
  for (const value of [turn, cumulative]) if (value.input !== null && value.output !== null && value.total !== null && value.input + value.output !== value.total || value.input !== null && value.cachedInput !== null && value.cachedInput > value.input) return undefined
  const t = raw.timing === null ? null : timing(raw.timing)
  if (t === undefined || t && t.turnId !== c.turnId) return undefined
  let ctx: ThreadUsageSnapshot["codexContext"] = null
  if (raw.codexContext !== null) {
    const value = raw.codexContext
    if (!obj(value) || !id(value.turnId) || !nullable(value.modelContextWindow)) return undefined
    const total = tokenCounts(value.total, false), last = tokenCounts(value.last, false)
    if (!total || !last) return undefined
    ctx = { turnId: value.turnId, total, last, modelContextWindow: value.modelContextWindow }
  }
  let turns: TurnTelemetry[] | undefined
  if (raw.turns !== undefined) {
    if (!Array.isArray(raw.turns) || raw.turns.length > MAX_TURNS_TELEMETRY) return undefined
    const parsed: TurnTelemetry[] = []
    for (const item of raw.turns) {
      const entry = turnTelemetryEntry(item)
      if (!entry) return undefined
      parsed.push(entry)
    }
    turns = parsed
  }
  return {
    schema: "killstata_usage_snapshot",
    version: 1,
    threadId,
    revision: raw.revision,
    updatedAt: raw.updatedAt,
    availability: "available",
    codexContext: ctx,
    consumption: { source: c.source, turnId: c.turnId, turn, cumulative, complete: c.complete },
    timing: t,
    ...(turns !== undefined ? { turns } : {}),
  }
}

export class UsageStore {
  private readonly root: string
  private readonly directory: string
  private readonly provider: ProviderUsageJournal
  private seen = new Set<string>()
  private recoveryPending = new Set<string>()
  private revisions = new Map<string, number>()
  private failures = new Map<string, ThreadUsageSnapshot>()
  private pendingTiming = new Map<string, { timing: UsageTiming; turns: TurnTelemetry[]; updatedAt: number }>()
  private lastTimingFlushAt = new Map<string, number>()
  private static readonly TIMING_FLUSH_INTERVAL_MS = 10_000
  constructor(workspaceRoot: string, private onChange?: (s: ThreadUsageSnapshot) => void, private now: () => number = Date.now) {
    this.root = path.resolve(workspaceRoot); this.directory = path.join(this.root, "usage")
    this.provider = new ProviderUsageJournal(this.root)
  }
  private stamp(previous = 0) { const n = this.now(); return uint(n) ? Math.max(previous, n) : previous }
  private notify(value: ThreadUsageSnapshot) { try { this.onChange?.(copy(value)) } catch { /* 统计订阅失败不能影响普通研究。 */ } }
  private file(threadId: string) { return path.join(this.directory, `${threadId}.json`) }
  private checkDirectory(create = false) {
    const root = lstatSync(this.root)
    if (!root.isDirectory() || root.isSymbolicLink()) throw Error("unsafe root")
    let dir
    try { dir = lstatSync(this.directory) } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
      if (!create) return false
      mkdirSync(this.directory, { mode: 0o700 }); dir = lstatSync(this.directory)
    }
    if (!dir.isDirectory() || dir.isSymbolicLink()) throw Error("unsafe usage directory")
    return true
  }
  private unavailable(threadId: string, warning: string, previous?: ThreadUsageSnapshot) {
    const old = this.failures.get(threadId)
    if (old?.warning === warning) return old
    const revision = Math.min(Number.MAX_SAFE_INTEGER, (this.revisions.get(threadId) ?? 0) + 1)
    this.revisions.set(threadId, revision)
    const t = previous?.timing
    const value: ThreadUsageSnapshot = { schema: "killstata_usage_snapshot", version: 1, threadId, revision, updatedAt: this.stamp(previous?.updatedAt), availability: "unavailable", warning,
      codexContext: null, consumption: consumption(previous?.consumption.turnId ?? null), timing: t ? { ...t, phase: "unknown", phaseSince: null, observedAt: this.stamp(t.observedAt) } : null }
    this.failures.set(threadId, value); this.notify(value)
    return value
  }
  /** 只读有界的同一文件描述符；不跟随快照符号链接。 */
  private load(threadId: string): ThreadUsageSnapshot | undefined {
    let fd: number | undefined
    try {
      if (!this.checkDirectory()) {
        if (this.seen.has(threadId)) throw Error("missing known history")
        return undefined
      }
      const file = this.file(threadId)
      let stat
      try { stat = lstatSync(file) } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT" && !this.seen.has(threadId) && !this.provider.has(threadId)) return undefined; throw e }
      if (!stat.isFile() || stat.isSymbolicLink()) throw Error("unsafe snapshot")
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const opened = fstatSync(fd)
      if (!opened.isFile() || opened.size > MAX_BYTES) throw Error("invalid snapshot size")
      const bytes = Buffer.alloc(MAX_BYTES + 1), length = readSync(fd, bytes, 0, bytes.length, 0)
      if (length > MAX_BYTES || length !== opened.size) throw Error("snapshot changed during read")
      let value = snapshot(JSON.parse(bytes.subarray(0, length).toString("utf8")), threadId)
      if (!value) throw Error("invalid snapshot")
      this.revisions.set(threadId, Math.max(this.revisions.get(threadId) ?? 0, value.revision))
      if (!this.seen.has(threadId)) {
        this.seen.add(threadId)
        if (value.timing?.phase === "running" || value.timing?.phase === "waiting") this.recoveryPending.add(threadId)
      }
      const previous = value
      const hasProvider = this.provider.has(threadId)
      if (hasProvider) value = { ...value, consumption: this.provider.consumption(threadId, value.consumption.turnId) }
      else if (value.consumption.source === "provider_reported") throw Error("missing raw history")
      if (this.recoveryPending.has(threadId) && value.timing) value = { ...value, timing: { ...value.timing, phase: "unknown" as const, phaseSince: null, observedAt: this.stamp(value.timing.observedAt) } }
      if (value.turns !== undefined || hasProvider || (this.recoveryPending.has(threadId) && value.timing)) {
        const recoveredTurns = (value.turns ?? []).map((entry) =>
          this.recoveryPending.has(threadId) && (entry.phase === "running" || entry.phase === "waiting")
            ? { ...entry, phase: "unknown" as const }
            : entry,
        )
        const synced = this.reconcileTurns(recoveredTurns, threadId, value.timing, hasProvider)
        if (synced.length > 0 || value.turns !== undefined) value = { ...value, turns: synced }
      }
      if (!equal(value, previous)) {
        if (this.commit(value, previous)) { this.recoveryPending.delete(threadId); return value }
        return this.failures.get(threadId)
      }
      return value
    } catch { return this.unavailable(threadId, "用量记录不可读取，已保留原文件；当前统计未知。") }
    finally { if (fd !== undefined) closeSync(fd) }
  }
  private reconcileTurns(existing: readonly TurnTelemetry[], threadId: string, activeTiming: UsageTiming | null, hasProvider: boolean): TurnTelemetry[] {
    const byTurn = hasProvider ? this.provider.turnConsumptions(threadId) : {}
    const list: TurnTelemetry[] = existing.map((entry) => {
      if (!hasProvider) return entry
      const { reasoningTokens: _prevReasoning, partial: _prevPartial, ...baseEntry } = entry
      const c = byTurn[entry.turnId]
      if (!c) {
        return {
          ...baseEntry,
          inputTokens: null,
          outputTokens: null,
          totalTokens: null,
          cachedInputTokens: null,
          source: "unknown",
        }
      }
      return {
        ...baseEntry,
        inputTokens: c.input,
        outputTokens: c.output,
        totalTokens: c.total,
        cachedInputTokens: c.cachedInput,
        ...(c.source !== "unknown" && c.reasoningTokens !== null ? { reasoningTokens: c.reasoningTokens } : {}),
        ...(c.source !== "unknown" && c.partial ? { partial: true } : {}),
        source: c.source,
      }
    })
    if (activeTiming) {
      const c = byTurn[activeTiming.turnId]
      const elapsedMs = activeTiming.activeMs
      const idx = list.findIndex((e) => e.turnId === activeTiming.turnId)
      const prevReasoning = idx >= 0 ? list[idx]!.reasoningTokens : undefined
      const reasoning = c ? c.reasoningTokens : (prevReasoning ?? null)
      const nextEntry: TurnTelemetry = {
        turnId: activeTiming.turnId,
        phase: activeTiming.phase,
        elapsedMs,
        activeMs: activeTiming.activeMs,
        waitingMs: activeTiming.waitingMs,
        inputTokens: c ? c.input : null,
        outputTokens: c ? c.output : null,
        totalTokens: c ? c.total : null,
        cachedInputTokens: c ? c.cachedInput : null,
        ...(reasoning !== null && reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
        ...(c?.source === "provider_reported" && c.partial ? { partial: true } : {}),
        source: c ? c.source : "unknown",
      }
      if (idx >= 0) list[idx] = nextEntry
      else list.push(nextEntry)
    }
    return list.length > MAX_TURNS_TELEMETRY ? list.slice(-MAX_TURNS_TELEMETRY) : list
  }
  private fresh(threadId: string): ThreadUsageSnapshot {
    return { schema: "killstata_usage_snapshot", version: 1, threadId, revision: 0, updatedAt: 0, availability: "available", codexContext: null, consumption: consumption(null), timing: null }
  }
  private commit(value: ThreadUsageSnapshot, previous?: ThreadUsageSnapshot): boolean {
    const threadId = value.threadId, temp = path.join(this.directory, `.usage-${randomBytes(12).toString("hex")}.tmp`)
    let fd: number | undefined, created = false
    try {
      const revision = (this.revisions.get(threadId) ?? 0) + 1
      if (!uint(revision)) throw Error("revision exhausted")
      this.checkDirectory(true)
      if (existsSync(this.file(threadId))) { const stat = lstatSync(this.file(threadId)); if (!stat.isFile() || stat.isSymbolicLink()) throw Error("unsafe snapshot") }
      value.revision = revision; value.updatedAt = this.stamp(previous?.updatedAt)
      let serialized = JSON.stringify(value) + "\n"
      while (Buffer.byteLength(serialized, "utf8") > MAX_BYTES - 1024 && Array.isArray(value.turns) && value.turns.length > 1) {
        value.turns.shift()
        serialized = JSON.stringify(value) + "\n"
      }
      fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); created = true
      writeFileSync(fd, serialized); fsyncSync(fd); closeSync(fd); fd = undefined
      this.checkDirectory()
      renameSync(temp, this.file(threadId)); created = false
      this.pendingTiming.delete(threadId)
      this.lastTimingFlushAt.set(threadId, this.now())
      this.revisions.set(threadId, revision); this.seen.add(threadId); this.failures.delete(threadId); this.notify(value)
      return true
    } catch { this.unavailable(threadId, "用量记录无法保存，已保留原文件；当前统计未知。", previous); return false }
    finally { if (fd !== undefined) closeSync(fd); if (created) try { unlinkSync(temp) } catch { /* 仅清理本次创建的临时文件。 */ } }
  }
  beginTurn(threadId: string, turnId: string, rawTiming: UsageTiming): boolean {
    const t = timing(rawTiming)
    if (!id(threadId) || !id(turnId) || !t || t.turnId !== turnId) return false
    const previous = this.load(threadId)
    if (previous?.availability === "unavailable" || previous?.timing?.turnId === turnId) return false
    try {
      this.provider.beginTurn(threadId, turnId)
      const base = previous ?? this.fresh(threadId)
      const turns = this.reconcileTurns(base.turns ?? [], threadId, t, this.provider.has(threadId))
      return this.commit({ ...base, consumption: this.provider.consumption(threadId, turnId), timing: t, turns }, previous)
    } catch { this.unavailable(threadId, "原始用量记录无法保存，已保留原文件；当前统计未知。", previous); return false }
  }
  updateTiming(threadId: string, rawTiming: UsageTiming, opts?: { throttleMs?: number }): boolean {
    const t = timing(rawTiming)
    if (!id(threadId) || !t) return false
    const previous = this.load(threadId)
    if (!previous || previous.availability !== "available" || previous.consumption.turnId !== t.turnId) return false
    const mem = this.pendingTiming.get(threadId)
    const old = (mem && mem.timing.turnId === t.turnId ? mem.timing : previous.timing)
    if (old && (t.observedAt < old.observedAt || old.phase === "ended" && t.phase !== "ended" ||
      old.activeMs !== null && t.activeMs !== null && t.activeMs < old.activeMs || old.waitingMs !== null && t.waitingMs !== null && t.waitingMs < old.waitingMs)) return false
    if (equal(old, t)) return false
    const turns = this.reconcileTurns(previous.turns ?? [], threadId, t, this.provider.has(threadId))
    const throttleMs = opts?.throttleMs ?? 0
    const nowMs = this.now()
    const lastFlush = this.lastTimingFlushAt.get(threadId) ?? 0
    const mustFlush = throttleMs <= 0 || t.phase === "ended" || !old || old.phase !== t.phase || (nowMs - lastFlush) >= throttleMs
    if (mustFlush) {
      return this.commit({ ...previous, timing: t, turns }, previous)
    }
    const nextRevision = (this.revisions.get(threadId) ?? previous.revision) + 1
    const updatedAt = this.stamp(mem?.updatedAt ?? previous.updatedAt)
    this.revisions.set(threadId, nextRevision)
    this.pendingTiming.set(threadId, { timing: t, turns, updatedAt })
    this.notify({ ...previous, revision: nextRevision, updatedAt, timing: t, turns })
    return true
  }
  updateContext(threadId: string, turnId: string, rawCodexUsage: unknown): boolean {
    if (!id(threadId) || !id(turnId)) return false
    const ctx = context(turnId, rawCodexUsage)
    if (!ctx) return false
    const previous = this.load(threadId)
    if (previous?.availability === "unavailable" || previous?.consumption.turnId && previous.consumption.turnId !== turnId || equal(previous?.codexContext, ctx)) return false
    return this.commit({ ...(previous ?? this.fresh(threadId)), codexContext: ctx }, previous)
  }
  /** 仅由Core创建/分叉成功后调用，已有历史不能事后升级为fresh。 */
  registerFreshThread(threadId: string): boolean {
    if (!id(threadId)) return false
    const previous = this.load(threadId)
    // fork响应前可能先收到继承context；它不构成新thread的Core或raw消费历史。
    if (previous && (previous.availability !== "available" || previous.timing !== null || previous.consumption.turnId !== null || previous.consumption.source !== "unknown" || previous.codexContext === null)) return false
    try { if (!this.provider.registerFresh(threadId)) return false; return this.commit(previous ?? this.fresh(threadId), previous) }
    catch { this.unavailable(threadId, "原始用量记录无法建立，已保留原文件；当前统计未知。", previous); return false }
  }
  requestStarted(meta: UpstreamRequestMeta): boolean { return this.requestFact(meta, () => this.provider.started(meta)) }
  requestFinished(meta: UpstreamRequestMeta, terminal: UpstreamTerminal): boolean { return this.requestFact(meta, () => this.provider.finished(meta, terminal)) }
  /** 覆盖缺口不分配用量，不改变Core当前回合或计时。 */
  markCoverageGap(threadId: string): boolean {
    if (!id(threadId)) return false
    const previous = this.load(threadId)
    if (previous?.availability === "unavailable") return false
    try {
      if (!this.provider.markCoverageGap(threadId)) return false
      const base = previous ?? this.fresh(threadId)
      const turns = base.turns !== undefined ? this.reconcileTurns(base.turns, threadId, base.timing, this.provider.has(threadId)) : undefined
      return this.commit({ ...base, consumption: this.provider.consumption(threadId, base.consumption.turnId), ...(turns !== undefined ? { turns } : {}) }, previous)
    } catch { this.unavailable(threadId, "用量观察缺口无法保存，已保留原文件；当前统计未知。", previous); return false }
  }
  private requestFact(meta: UpstreamRequestMeta, change: () => boolean): boolean {
    if (!id(meta.threadId) || !id(meta.turnId)) return false
    const threadId = meta.threadId, previous = this.load(threadId)
    if (previous?.availability === "unavailable") return false
    try {
      if (!change()) return false
      const base = previous ?? this.fresh(threadId)
      const hasProvider = this.provider.has(threadId)
      const turns = base.turns !== undefined || hasProvider ? this.reconcileTurns(base.turns ?? [], threadId, base.timing, hasProvider) : undefined
      return this.commit({ ...base, consumption: this.provider.consumption(threadId, base.consumption.turnId), ...(turns !== undefined ? { turns } : {}) }, previous)
    } catch { this.unavailable(threadId, "原始用量记录不可读写，已保留原文件；当前统计未知。", previous); return false }
  }
  readTurnTelemetry(threadId: string): Record<string, TurnTelemetry> {
    const snap = this.read(threadId)
    if (!snap || snap.availability !== "available" || !Array.isArray(snap.turns)) return {}
    const out: Record<string, TurnTelemetry> = {}
    for (const entry of snap.turns) out[entry.turnId] = entry
    return out
  }
  read(threadId: string): ThreadUsageSnapshot | undefined {
    if (!id(threadId)) return undefined
    const value = this.load(threadId)
    const failed = this.failures.get(threadId)
    if (failed) return copy(failed)
    if (!value) return undefined
    const mem = this.pendingTiming.get(threadId)
    if (mem && value.availability === "available" && value.consumption.turnId === mem.timing.turnId) {
      return copy({
        ...value,
        revision: Math.max(value.revision, this.revisions.get(threadId) ?? value.revision),
        updatedAt: Math.max(value.updatedAt, mem.updatedAt),
        timing: mem.timing,
        turns: mem.turns,
      })
    }
    return copy(value)
  }
  list(): ThreadUsageSnapshot[] {
    const ids = new Set([...this.seen, ...this.failures.keys()])
    try { if (this.checkDirectory()) for (const file of readdirSync(this.directory)) { const suffix = file.endsWith(".provider.jsonl") ? ".provider.jsonl" : ".json"; if (file.endsWith(suffix) && id(file.slice(0, -suffix.length))) ids.add(file.slice(0, -suffix.length)) } } catch { /* 有线程身份的错误由read投影为不可用。 */ }
    return [...ids].sort().flatMap((threadId) => { const value = this.read(threadId); return value ? [value] : [] })
  }
}

export { snapshot as validateUsageSnapshot }
