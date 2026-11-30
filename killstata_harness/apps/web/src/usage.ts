// 仅投影后端统计及请求来源；不累计模型消费，不管理研究生命周期。
import type { ThreadUsageSnapshot, TokenCounts, TurnLimits, UsageTiming } from "../../../packages/contract/src"

export type UsageProjection = { epoch: number; request: number; eventSequence: number; eventByThread: Record<string, number>; revisionByThread: Record<string, number>; byThread: Record<string, ThreadUsageSnapshot> }
export type UsageRequestToken = { epoch: number; request: number; eventSequence: number }
export const emptyUsage = (epoch = 0): UsageProjection => ({ epoch, request: 0, eventSequence: 0, eventByThread: {}, revisionByThread: {}, byThread: {} })
const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const id = (v: unknown): v is string => typeof v === "string" && /^[0-9a-zA-Z-]{1,80}$/.test(v)
const uint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const nullable = (v: unknown): v is number | null => v === null || uint(v)
const unknownCounts = (): TokenCounts => ({ input: null, output: null, total: null, cachedInput: null })

function counts(raw: unknown, checkTotal = false): TokenCounts | undefined {
  if (!obj(raw) || ![raw.input, raw.output, raw.total, raw.cachedInput].every(nullable) || raw.input !== null && raw.cachedInput !== null && raw.cachedInput > raw.input) return undefined
  if (checkTotal && raw.input !== null && raw.output !== null && raw.total !== null && raw.total !== raw.input + raw.output) return undefined
  return { input: raw.input, output: raw.output, total: raw.total, cachedInput: raw.cachedInput }
}
function timing(raw: unknown): UsageTiming | undefined {
  if (!obj(raw) || !id(raw.turnId) || !["running", "waiting", "ended", "unknown"].includes(raw.phase) ||
    ![raw.startedAt, raw.phaseSince, raw.activeMs, raw.waitingMs].every(nullable) || !uint(raw.observedAt) ||
    raw.startedAt !== null && raw.startedAt > raw.observedAt || raw.phaseSince !== null && raw.phaseSince > raw.observedAt) return undefined
  return { turnId: raw.turnId, phase: raw.phase, startedAt: raw.startedAt, phaseSince: raw.phaseSince, activeMs: raw.activeMs, waitingMs: raw.waitingMs, observedAt: raw.observedAt }
}

export function parseUsageSnapshot(raw: unknown): ThreadUsageSnapshot | undefined {
  if (!obj(raw) || raw.schema !== "killstata_usage_snapshot" || raw.version !== 1 || !id(raw.threadId) || !uint(raw.revision) || !uint(raw.updatedAt) ||
    !["available", "unavailable"].includes(raw.availability) || raw.warning !== undefined && (typeof raw.warning !== "string" || raw.warning.length > 1000)) return undefined
  const c = raw.consumption
  if (!obj(c) || !["unknown", "provider_reported"].includes(c.source) || !(c.turnId === null || id(c.turnId)) || typeof c.complete !== "boolean") return undefined
  const turn = counts(c.turn, true), cumulative = counts(c.cumulative, true)
  if (!turn || !cumulative) return undefined
  if (raw.availability === "available" && c.source === "unknown" && (c.complete || [...Object.values(turn), ...Object.values(cumulative)].some((n) => n !== null))) return undefined
  const t = raw.timing === null ? null : timing(raw.timing)
  if (t === undefined || t !== null && t.turnId !== c.turnId) return undefined
  let context: ThreadUsageSnapshot["codexContext"] = null
  if (raw.codexContext !== null) {
    const ctx = raw.codexContext
    if (!obj(ctx) || !id(ctx.turnId) || !nullable(ctx.modelContextWindow)) return undefined
    const total = counts(ctx.total), last = counts(ctx.last)
    if (!total || !last) return undefined
    context = { turnId: ctx.turnId, total, last, modelContextWindow: ctx.modelContextWindow }
  }
  const unavailable = raw.availability === "unavailable"
  return { schema: "killstata_usage_snapshot", version: 1, threadId: raw.threadId, revision: raw.revision, updatedAt: raw.updatedAt, availability: raw.availability,
    ...(raw.warning !== undefined ? { warning: raw.warning } : {}), codexContext: unavailable ? null : context,
    consumption: unavailable ? { source: "unknown", turnId: c.turnId, turn: unknownCounts(), cumulative: unknownCounts(), complete: false } : { source: c.source, turnId: c.turnId, turn, cumulative, complete: c.complete },
    timing: unavailable && t ? { ...t, phase: "unknown", phaseSince: null } : t }
}

export function parseTurnLimits(raw: unknown): TurnLimits | undefined {
  if (!obj(raw) || raw.schema !== "killstata_turn_limits" || raw.version !== 1 || ![raw.tokens, raw.commands, raw.activeMs, raw.repeatErrors, raw.memoryMB].every((n) => typeof n === "number" && Number.isFinite(n) && n > 0 && n <= Number.MAX_SAFE_INTEGER)) return undefined
  return { schema: "killstata_turn_limits", version: 1, tokens: raw.tokens, commands: raw.commands, activeMs: raw.activeMs, repeatErrors: raw.repeatErrors, memoryMB: raw.memoryMB }
}

export function beginUsageRequest(state: UsageProjection): { state: UsageProjection; token: UsageRequestToken } {
  const next = { ...state, request: state.request + 1 }
  return { state: next, token: { epoch: next.epoch, request: next.request, eventSequence: next.eventSequence } }
}
function replace(state: UsageProjection, value: ThreadUsageSnapshot): UsageProjection {
  const old = state.byThread[value.threadId]
  const revision = Object.hasOwn(state.revisionByThread, value.threadId) ? state.revisionByThread[value.threadId]! : -1
  if (value.availability === "available" && value.revision <= revision || JSON.stringify(old) === JSON.stringify(value)) return state
  return { ...state, byThread: { ...state.byThread, [value.threadId]: value }, revisionByThread: { ...state.revisionByThread, [value.threadId]: Math.max(revision, value.revision) } }
}
export function receiveUsageEvent(state: UsageProjection, raw: unknown): UsageProjection {
  const value = parseUsageSnapshot(raw)
  if (!value) return state
  const next = replace(state, value)
  if (next === state) return state
  const eventSequence = state.eventSequence + 1
  return { ...next, eventSequence, eventByThread: { ...state.eventByThread, [value.threadId]: eventSequence } }
}
export function receiveUsageState(state: UsageProjection, raw: unknown, token: UsageRequestToken): UsageProjection {
  if (token.epoch !== state.epoch || token.request !== state.request || !Array.isArray(raw)) return state
  let next = state
  for (const entry of raw) {
    const value = parseUsageSnapshot(entry)
    if (!value || (state.eventByThread[value.threadId] ?? 0) > token.eventSequence) continue
    next = replace(next, value)
  }
  return next
}

export function projectUsageTiming(value: UsageTiming | null, now: number): Pick<UsageTiming, "phase" | "activeMs" | "waitingMs"> | null {
  if (!value) return null
  const elapsed = uint(now) ? Math.max(0, now - value.observedAt) : 0
  const add = (base: number | null) => base === null ? null : Number.isSafeInteger(base + elapsed) ? base + elapsed : null
  return { phase: value.phase, activeMs: value.phase === "running" ? add(value.activeMs) : value.activeMs, waitingMs: value.phase === "waiting" ? add(value.waitingMs) : value.waitingMs }
}
