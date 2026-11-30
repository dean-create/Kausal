// 后端可信调用者绑定实验；请求体不能提供owner、批准引用或预算。
import { createHash, randomUUID } from "node:crypto"

export type UpstreamRequestMeta = {
  requestId: string; threadId: string | null; turnId: string | null
  model: string; endpointId: string; inputBytes: number; maxOutputTokens: number | null; startedAt: number
}
export type UpstreamTerminal = { outcome: "completed" | "incomplete" | "unknown"; rawUsage?: unknown; reason?: string }
export type AdapterAccounting = {
  /** 批准范围的输出上限；上游请求未指定时注入，指定更大值时拒绝。 */
  maxOutputTokens: number
  reserve(request: UpstreamRequestMeta): void | Promise<void>
  settle(request: UpstreamRequestMeta, terminal: UpstreamTerminal): void | Promise<void>
}
export type RawUsageObserver = {
  started(request: UpstreamRequestMeta): void | Promise<void>
  finished(request: UpstreamRequestMeta, terminal: UpstreamTerminal): void | Promise<void>
}
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
export function parseRequestIdentity(headers: Headers): { threadId: string | null; turnId: string | null } {
  const thread = headers.get("thread-id"), encoded = headers.get("x-codex-turn-metadata")
  let turn: unknown
  if (encoded && encoded.length <= 8192) { try { turn = JSON.parse(encoded).turn_id } catch { /* 无权威身份时保留未知。 */ } }
  return { threadId: uuid(thread) ? thread : null, turnId: uuid(turn) ? turn : null }
}
export function endpointId(baseURL: string): string {
  const url = new URL(baseURL)
  url.username = ""; url.password = ""; url.search = ""; url.hash = ""; url.pathname = url.pathname.replace(/\/$/, "")
  return "endpoint:" + createHash("sha256").update(url.href.replace(/\/$/, "")).digest("hex")
}
export function upstreamRequestMeta(headers: Headers, baseURL: string, chat: Record<string, any>, body: string): UpstreamRequestMeta {
  const { threadId, turnId } = parseRequestIdentity(headers)
  const caps = [chat.max_tokens, chat.max_completion_tokens].filter((n) => n !== undefined)
  const cap = caps.length === 1 && Number.isSafeInteger(caps[0]) && caps[0] > 0 ? caps[0] : null
  return { requestId: randomUUID(), threadId, turnId, model: typeof chat.model === "string" ? chat.model : "", endpointId: endpointId(baseURL), inputBytes: Buffer.byteLength(body), maxOutputTokens: cap, startedAt: Date.now() }
}
