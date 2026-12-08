// 普通统计的原始请求事实；单Gateway进程单写者，不控制预算、请求调度或研究生命周期。
import { accessSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, writeSync, type Stats } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import type { ThreadUsageSnapshot, TokenCounts } from "../../../packages/contract/src"
import type { UpstreamRequestMeta, UpstreamTerminal } from "../../../packages/model-adapter/src/accounting"
import { parseReportedUsage, type ReportedUsage } from "../../../packages/model-adapter/src/usage"

const MAX_BYTES = 16 * 1024 * 1024, MAX_RECORDS = 100_000, MAX_LINE = 4096
const id = (v: unknown): v is string => typeof v === "string" && /^[0-9a-zA-Z-]{1,80}$/.test(v)
const uint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const empty = (): TokenCounts => ({ input: null, output: null, total: null, cachedInput: null })
const unknown = (turnId: string | null): ThreadUsageSnapshot["consumption"] => ({ source: "unknown", turnId, turn: empty(), cumulative: empty(), complete: false })
type Request = { turnId: string; fingerprint: string; status: "pending" | "known" | "unknown"; outcome?: string; usage?: ReportedUsage }
type State = { fresh: boolean; gap: boolean; turns: Set<string>; requests: Map<string, Request> }
type Document = { state: State; stat: Stats; records: number }
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const check = (ok: unknown) => { if (!ok) throw Error("invalid provider usage history") }

function storedUsage(raw: unknown): ReportedUsage | undefined {
  if (!object(raw) || ![raw.input, raw.output, raw.total].every(uint) || ![raw.cachedInput, raw.reasoningOutput].every((v) => v === null || uint(v))) return undefined
  return parseReportedUsage({ prompt_tokens: raw.input, completion_tokens: raw.output, total_tokens: raw.total, prompt_cache_hit_tokens: raw.cachedInput, completion_tokens_details: { reasoning_tokens: raw.reasoningOutput } })
}
function identity(meta: UpstreamRequestMeta): string | undefined {
  if (!id(meta.requestId) || !id(meta.threadId) || !id(meta.turnId) || !uint(meta.startedAt) || !uint(meta.inputBytes) ||
    typeof meta.model !== "string" || meta.model.length > 1000 || !/^endpoint:[a-f0-9]{64}$/.test(meta.endpointId) || !(meta.maxOutputTokens === null || uint(meta.maxOutputTokens) && meta.maxOutputTokens > 0)) return undefined
  return createHash("sha256").update(JSON.stringify([meta.requestId, meta.threadId, meta.turnId, meta.model, meta.endpointId, meta.inputBytes, meta.maxOutputTokens, meta.startedAt])).digest("hex")
}
function apply(state: State, row: any) {
  check(object(row))
  if (row.kind === "coverage_gap") { state.gap = true; return }
  if (row.kind === "turn") { check(id(row.turnId)); state.turns.add(row.turnId); return }
  check(id(row.requestId))
  const previous = state.requests.get(row.requestId)
  if (row.kind === "started") {
    check(id(row.turnId) && typeof row.fingerprint === "string" && /^[a-f0-9]{64}$/.test(row.fingerprint))
    if (previous) { check(previous.turnId === row.turnId && previous.fingerprint === row.fingerprint); return }
    state.requests.set(row.requestId, { turnId: row.turnId, fingerprint: row.fingerprint, status: "pending" }); return
  }
  check(previous && ["finished", "conflict"].includes(row.kind))
  if (!previous) return
  if (row.kind === "conflict") { state.requests.set(row.requestId, { ...previous, status: "unknown", outcome: "unknown", usage: undefined }); return }
  check(["completed", "incomplete", "unknown"].includes(row.outcome))
  const usage = row.outcome === "unknown" ? undefined : storedUsage(row.usage)
  check(row.outcome === "unknown" ? row.usage === undefined : !!usage)
  const next: Request = { ...previous, status: usage ? "known" : "unknown", outcome: row.outcome, usage }
  check(previous.status === "pending" || same(previous, next))
  state.requests.set(row.requestId, next)
}

export class ProviderUsageJournal {
  private readonly directory: string
  private active = new Set<string>()
  private turns = new Map<string, Set<string>>()
  private docCache = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; ino: number; doc: Document }>()
  constructor(private root: string) { this.root = path.resolve(root); this.directory = path.join(this.root, "usage") }
  private file(threadId: string) { return path.join(this.directory, `${threadId}.provider.jsonl`) }
  private directoryReady(create = false) {
    const root = lstatSync(this.root); check(root.isDirectory() && !root.isSymbolicLink())
    let stat
    try { stat = lstatSync(this.directory) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; if (!create) return false; mkdirSync(this.directory, { mode: 0o700 }); stat = lstatSync(this.directory) }
    check(stat.isDirectory() && !stat.isSymbolicLink()); return true
  }
  has(threadId: string): boolean {
    check(id(threadId))
    if (!this.directoryReady()) return false
    try { const s = lstatSync(this.file(threadId)); check(s.isFile() && !s.isSymbolicLink()); return true } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e }
  }
  private load(threadId: string): Document | undefined {
    if (!this.has(threadId)) { this.docCache.delete(threadId); return undefined }
    const cached = this.docCache.get(threadId)
    if (cached) {
      try {
        const s = lstatSync(this.file(threadId))
        if (s.isFile() && !s.isSymbolicLink() && s.size === cached.size && s.mtimeMs === cached.mtimeMs && s.ctimeMs === cached.ctimeMs && s.ino === cached.ino) {
          const lostCached = [...cached.doc.state.requests].filter(([requestId, request]) => request.status === "pending" && !this.active.has(`${threadId}:${requestId}`))
          if (!lostCached.length) return cached.doc
        }
      } catch {}
    }
    const fd = openSync(this.file(threadId), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let document: Document
    try {
      const stat = fstatSync(fd); check(stat.isFile() && stat.size > 0 && stat.size <= MAX_BYTES)
      const bytes = Buffer.alloc(stat.size + 1); let length = 0, n = 0
      while ((n = readSync(fd, bytes, length, bytes.length - length, null)) > 0) length += n
      const after = fstatSync(fd); check(length === stat.size && after.size === stat.size && after.mtimeMs === stat.mtimeMs && after.ctimeMs === stat.ctimeMs)
      const text = bytes.subarray(0, length).toString("utf8"); check(text.endsWith("\n"))
      const lines = text.slice(0, -1).split("\n"); check(lines.length <= MAX_RECORDS && lines.every((line) => Buffer.byteLength(line) <= MAX_LINE))
      const head = JSON.parse(lines[0]!); check(object(head) && head.schema === "killstata_provider_usage" && head.version === 1 && head.threadId === threadId && typeof head.fresh === "boolean")
      const state: State = { fresh: head.fresh, gap: false, turns: new Set(), requests: new Map() }
      for (const line of lines.slice(1)) apply(state, JSON.parse(line))
      document = { state, stat, records: lines.length }
    } finally { closeSync(fd) }
    const lost = [...document.state.requests].filter(([requestId, request]) => request.status === "pending" && !this.active.has(`${threadId}:${requestId}`))
    if (lost.length) {
      const rows = lost.map(([requestId]) => ({ kind: "finished", requestId, outcome: "unknown" }))
      this.append(threadId, document, rows)
      return this.load(threadId)
    }
    this.docCache.set(threadId, { size: document.stat.size, mtimeMs: document.stat.mtimeMs, ctimeMs: document.stat.ctimeMs, ino: document.stat.ino, doc: document })
    return document
  }
  private append(threadId: string, previous: Document | undefined, rows: unknown[], fresh = false) {
    this.docCache.delete(threadId)
    this.directoryReady(true); accessSync(this.directory, constants.W_OK)
    const all = previous ? rows : [{ schema: "killstata_provider_usage", version: 1, threadId, fresh }, ...rows]
    const lines = all.map((row) => JSON.stringify(row)); check(lines.every((line) => Buffer.byteLength(line) <= MAX_LINE))
    const bytes = Buffer.from(lines.join("\n") + "\n")
    check((previous?.stat.size ?? 0) + bytes.length <= MAX_BYTES && (previous?.records ?? 0) + all.length <= MAX_RECORDS)
    const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK | (previous ? 0 : constants.O_CREAT | constants.O_EXCL)
    const fd = openSync(this.file(threadId), flags, 0o600)
    try {
      const opened = fstatSync(fd); check(opened.isFile() && opened.size === (previous?.stat.size ?? 0) && (!previous || opened.ino === previous.stat.ino && opened.dev === previous.stat.dev))
      let offset = 0
      while (offset < bytes.length) { const n = writeSync(fd, bytes, offset, bytes.length - offset, null); check(n > 0); offset += n }
      fsyncSync(fd)
    } finally { closeSync(fd) }
  }
  registerFresh(threadId: string): boolean {
    if (!id(threadId) || this.has(threadId)) return false
    this.append(threadId, undefined, [], true); return true
  }
  beginTurn(threadId: string, turnId: string) {
    check(id(threadId) && id(turnId))
    const turns = this.turns.get(threadId) ?? new Set<string>(); turns.add(turnId); this.turns.set(threadId, turns)
    const previous = this.load(threadId)
    if (previous && !previous.state.turns.has(turnId)) this.append(threadId, previous, [{ kind: "turn", turnId }])
  }
  markCoverageGap(threadId: string): boolean {
    const previous = this.load(threadId)
    if (previous?.state.gap) return false
    this.append(threadId, previous, [{ kind: "coverage_gap" }]); return true
  }
  started(meta: UpstreamRequestMeta): boolean {
    const fingerprint = identity(meta); if (!fingerprint) return false
    const threadId = meta.threadId!, previous = this.load(threadId), old = previous?.state.requests.get(meta.requestId)
    if (old) {
      if (old.fingerprint === fingerprint || old.status === "unknown") return false
      this.append(threadId, previous, [{ kind: "conflict", requestId: meta.requestId }]); this.active.delete(`${threadId}:${meta.requestId}`); return true
    }
    const turns = previous ? [] : [...(this.turns.get(threadId) ?? [])].map((turnId) => ({ kind: "turn", turnId }))
    this.append(threadId, previous, [...turns, { kind: "started", requestId: meta.requestId, turnId: meta.turnId, fingerprint }])
    this.active.add(`${threadId}:${meta.requestId}`); return true
  }
  finished(meta: UpstreamRequestMeta, terminal: UpstreamTerminal): boolean {
    const fingerprint = identity(meta); if (!fingerprint) return false
    const threadId = meta.threadId!, previous = this.load(threadId), old = previous?.state.requests.get(meta.requestId)
    if (!previous || !old || old.status === "unknown") return false
    const usage = ["completed", "incomplete"].includes(terminal.outcome) ? parseReportedUsage(terminal.rawUsage) : undefined
    const outcome = usage ? terminal.outcome : "unknown"
    if (old.fingerprint !== fingerprint || old.status === "known" && !same([old.outcome, old.usage], [outcome, usage])) this.append(threadId, previous, [{ kind: "conflict", requestId: meta.requestId }])
    else {
      if (old.status === "known") return false
      this.append(threadId, previous, [{ kind: "finished", requestId: meta.requestId, outcome, ...(usage ? { usage } : {}) }])
    }
    this.active.delete(`${threadId}:${meta.requestId}`); return true
  }
  consumption(threadId: string, turnId: string | null): ThreadUsageSnapshot["consumption"] {
    const document = this.load(threadId); if (!document || document.state.gap) return unknown(turnId)
    const requests = [...document.state.requests.values()], reported = requests.some((r) => r.status === "known")
    const sum = (rows: Request[], covered: boolean): TokenCounts => {
      if (!covered || !reported || rows.some((r) => r.status !== "known")) return empty()
      const values = rows.map((r) => r.usage!)
      const total = (key: "input" | "output" | "total") => values.reduce((n, value) => n + value[key], 0)
      const result = { input: total("input"), output: total("output"), total: total("total"), cachedInput: values.every((v) => v.cachedInput !== null) ? values.reduce((n, v) => n + v.cachedInput!, 0) : null }
      check([result.input, result.output, result.total].every(uint) && (result.cachedInput === null || uint(result.cachedInput)))
      return result
    }
    const turn = sum(requests.filter((r) => r.turnId === turnId), turnId !== null && (document.state.fresh || document.state.turns.has(turnId)))
    const cumulative = sum(requests, document.state.fresh)
    const source = turn.total !== null || cumulative.total !== null ? "provider_reported" : "unknown"
    return { source, turnId, turn, cumulative, complete: source === "provider_reported" && document.state.fresh && requests.every((r) => r.status === "known") }
  }
  turnConsumptions(threadId: string): Record<string, { input: number | null; output: number | null; total: number | null; cachedInput: number | null; reasoningTokens: number | null; partial?: boolean; source: "provider_reported" | "unknown" }> {
    const document = this.load(threadId)
    if (!document || document.state.gap) return {}
    const requests = [...document.state.requests.values()]
    const turnIds = new Set<string>(document.state.turns)
    for (const r of requests) turnIds.add(r.turnId)
    const out: Record<string, { input: number | null; output: number | null; total: number | null; cachedInput: number | null; reasoningTokens: number | null; partial?: boolean; source: "provider_reported" | "unknown" }> = {}
    for (const tid of turnIds) {
      const rows = requests.filter((r) => r.turnId === tid)
      const covered = document.state.fresh || document.state.turns.has(tid)
      const knownRows = rows.filter((r) => r.status === "known")
      const hasUnknown = rows.length !== knownRows.length
      if (!covered || knownRows.length === 0) {
        out[tid] = { input: null, output: null, total: null, cachedInput: null, reasoningTokens: null, source: "unknown" }
        continue
      }
      const values = knownRows.map((r) => r.usage!)
      const sumKey = (key: "input" | "output" | "total") => values.reduce((n, v) => n + v[key], 0)
      const input = sumKey("input")
      const output = sumKey("output")
      const total = sumKey("total")
      if (total === 0 && input === 0 && output === 0) {
        out[tid] = { input: null, output: null, total: null, cachedInput: null, reasoningTokens: null, source: "unknown" }
        continue
      }
      const cachedInput = values.every((v) => v.cachedInput !== null) ? values.reduce((n, v) => n + v.cachedInput!, 0) : null
      const reasoningTokens = values.every((v) => v.reasoningOutput !== null) ? values.reduce((n, v) => n + v.reasoningOutput!, 0) : null
      check([input, output, total].every(uint) && (cachedInput === null || uint(cachedInput)) && (reasoningTokens === null || uint(reasoningTokens)))
      out[tid] = { input, output, total, cachedInput, reasoningTokens, ...(hasUnknown ? { partial: true } : {}), source: "provider_reported" }
    }
    return out
  }
}
