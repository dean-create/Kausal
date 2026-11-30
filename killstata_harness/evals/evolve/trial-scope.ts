// A data commitment only; no manifest readiness, approval or execution authority.
import { createHash } from "node:crypto"
import { types } from "node:util"

const FIELDS = ["experimentId", "provider", "sourcePins", "scorer", "scorerV2", "roles", "model", "baseURL", "maxRequests", "maxInputBytes", "maxOutputTokens", "reservationTokens", "estimatedTokens", "stopConditions", "cases"] as const
const DOMAIN = "KillStata.evolution.trial-scope.v1\0", MAX_BYTES = 256 * 1024
const TRIAL_PATH = /^\.evolution\/trials\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/manifest\.json$/
const SHA = /^[a-f0-9]{64}$/
export class TrialScopeError extends Error {
  readonly code = "TRIAL_SCOPE"
  constructor() { super("受控实验范围数据无效。"); this.name = "TrialScopeError" }
}
function need(value: unknown): asserts value { if (!value) throw new TrialScopeError() }
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !types.isProxy(value) && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))
}
/** Node defines the number encoding; object keys are lexically sorted, arrays stay ordered. */
function canonical(value: unknown): string {
  const parts: string[] = [], ancestors = new Set<object>(); let bytes = 0, nodes = 0
  const emit = (part: string) => { bytes += Buffer.byteLength(part); need(bytes <= MAX_BYTES); parts.push(part) }
  const string = (s: string) => { need(s.length <= MAX_BYTES && Buffer.from(s).toString("utf8") === s); emit(JSON.stringify(s)) }
  function visit(v: unknown, depth: number) {
    need(depth <= 64 && ++nodes <= 65536)
    if (v === null) { emit("null"); return }
    if (typeof v === "string") { string(v); return }
    if (typeof v === "number") { need(Number.isFinite(v)); emit(JSON.stringify(v)); return }
    if (typeof v === "boolean") { emit(v ? "true" : "false"); return }
    need(typeof v === "object" && !types.isProxy(v) && !ancestors.has(v))
    const array = Array.isArray(v)
    need(array ? Object.getPrototypeOf(v) === Array.prototype : object(v))
    const descriptors = Object.getOwnPropertyDescriptors(v), keys = Reflect.ownKeys(v)
    need(keys.every(k => typeof k === "string"))
    ancestors.add(v)
    try {
      if (array) {
        const length = descriptors.length!.value as number
        need(keys.length === length + 1); emit("[")
        for (let i = 0; i < length; i++) { const d = descriptors[String(i)]; need(d && "value" in d && d.enumerable); if (i) emit(","); visit(d.value, depth + 1) }
        emit("]")
      } else {
        const sorted = (keys as string[]).sort(); emit("{")
        for (const [i, key] of sorted.entries()) { const d = descriptors[key]!; need("value" in d && d.enumerable); if (i) emit(","); string(key); emit(":"); visit(d.value, depth + 1) }
        emit("}")
      }
    } finally { ancestors.delete(v) }
  }
  visit(value, 0); return parts.join("")
}

export function trialScopeSHA256(preOrFinalManifest: unknown, expectedTrialPath: string): string {
  try {
    need(typeof expectedTrialPath === "string" && TRIAL_PATH.test(expectedTrialPath))
    canonical(preOrFinalManifest) // Reject non-JSON data without invoking getters or toJSON.
    need(object(preOrFinalManifest)); const m = preOrFinalManifest
    need(FIELDS.every(k => Object.hasOwn(m, k)) && object(m.scorerV2) && object(m.sourcePins))
    const pins = m.sourcePins
    need(Object.values(pins).every(v => typeof v === "string" && SHA.test(v)))
    const final = Object.hasOwn(m, "controlledTrial")
    if (final) {
      const link = m.controlledTrial
      need(object(link) && Object.keys(link).length === 2 && Object.hasOwn(link, "path") && Object.hasOwn(link, "sha256") && link.path === expectedTrialPath && typeof link.sha256 === "string" && SHA.test(link.sha256) && Object.hasOwn(pins, expectedTrialPath) && pins[expectedTrialPath] === link.sha256)
    } else need(!Object.hasOwn(pins, expectedTrialPath))
    const scope: Record<string, unknown> = Object.create(null), keptPins: Record<string, unknown> = Object.create(null)
    for (const key of Object.keys(pins)) if (!final || key !== expectedTrialPath) keptPins[key] = pins[key]
    for (const key of FIELDS) scope[key] = key === "sourcePins" ? keptPins : m[key]
    return createHash("sha256").update(DOMAIN).update(canonical(scope)).digest("hex")
  } catch (error) { if (error instanceof TrialScopeError) throw error; throw new TrialScopeError() }
}
