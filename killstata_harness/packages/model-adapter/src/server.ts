import { createHash } from "node:crypto"
import { AdapterRequestError, toChatRequest } from "./translate"
import { anthropicMessagesURL, toAnthropicRequest } from "./translate-anthropic"
import { encodeSse, parseSse, toResponsesEvents } from "./stream"
import { toAnthropicResponsesEvents } from "./stream-anthropic"
import { parseRequestIdentity, upstreamRequestMeta, type AdapterAccounting, type RawUsageObserver, type UpstreamRequestMeta, type UpstreamTerminal } from "./accounting"
import { parseReportedUsage } from "./usage"

// 同一可信会计策略发生未知或回调失败后，本进程内不能换Adapter继续；重启由持久pending恢复阻断。
const haltedAccounting = new WeakSet<AdapterAccounting>()

export type ModelProtocol = import("../../contract/src").ModelProtocol
export type ReasoningEffort = import("../../contract/src").ReasoningEffort
export type ReasoningDialect = import("../../contract/src").ReasoningDialect
export type ResolveContext = { threadId: string | null; turnId: string | null }
export type Upstream = { baseURL: string; apiKey?: string; model?: string; imageInput?: boolean; maxTokensField?: "max_tokens" | "max_completion_tokens"; maxOutputTokens?: number | null; contextWindow?: number | null; extraBody?: Record<string, unknown>; protocol?: ModelProtocol; reasoningEffort?: ReasoningEffort | null; reasoningDialect?: ReasoningDialect }
export type ProbeWireObserver = { sent(meta: UpstreamRequestMeta, encodedChat: string): void; finished(meta: UpstreamRequestMeta, terminal: UpstreamTerminal): void }
export type AdapterOptions = {
  /** 只有可信实验runner注入；普通产品请求没有实验额度控制。 */
  accounting?: AdapterAccounting
  /** 原始用量的事实观察；失败不能阻止普通研究，预算控制使用上面的独立钩子。 */
  observe?: RawUsageObserver
  /** 私有自检witness；只观察实际fetch与终态，不授予权限或改变会计。 */
  probeObserve?: ProbeWireObserver
  /** 可信后端的同步目标检查；不代替实验预算准入。 */
  requestGuard?: () => boolean
  /** 开发者提案只接收文本；请求体无权开启或关闭。 */
  textOnly?: true | { expectedUserText: string }
  /** 每个请求动态解析上游；提供后覆盖下面的静态字段，保存设置后无需重启。 */
  resolve?: (ctx?: ResolveContext) => Upstream
  upstreamBaseURL?: string; apiKey?: () => string | undefined; port?: number; model?: string; fetchImpl?: typeof fetch; requireToken?: string; imageInput?: boolean; contextWindow?: number | null }

const err = (status: number, message: string, type = "adapter_error") =>
  Response.json({ error: { message, type, code: type } }, { status })

const MAX_FALLBACK_CAP_CACHE = 256
const MAX_TOKEN_FIELD_SRC = "(?:max_tokens|max_completion_tokens|max_output_tokens|最大输出(?:长度|token(?:数)?|令牌数?)?|输出(?:长度|token(?:数)?|上限))"
const MAX_TOKEN_LIMIT_CUE_SRC = "(?:exceed|greater|<=|≤|less than|maximum|at most|too large|must be|range|limit|不能超过|不得超过|不可超过|不超过|不能大于|不得大于|不可大于|不大于|超过|超出|大于|最大(?:值|限制|上限|为|是|允许|支持)|上限|范围|区间|小于(?:等于)?|至多|在\\s*\\d+\\s*(?:到|至|~|～|-)\\s*\\d+)"
const MAX_TOKEN_FIELD_THEN_CUE_RE = new RegExp(`${MAX_TOKEN_FIELD_SRC}[^\\n]{0,120}${MAX_TOKEN_LIMIT_CUE_SRC}`, "i")
const MAX_TOKEN_CUE_THEN_FIELD_RE = new RegExp(`${MAX_TOKEN_LIMIT_CUE_SRC}[^\\n]{0,120}${MAX_TOKEN_FIELD_SRC}`, "i")
const STRICT_LESS_EN_RE = /\bless than\s+(?!or\s+equal\b)(\d{1,7})\b/gi
const STRICT_LESS_ZH_RE = /(?:必须|须|需|应)?小于(?!等于)[\s:：(（]*(\d{1,7})(?!\d)/g
const EXPLICIT_CAP_EN_RE = /(?:<=|at most|less than\s+or\s+equal(?:\s+to)?|max(?:imum)?(?:\s+allowed)?(?:\s*(?:of|is|:))?|limit(?:\s*(?:of|is|:))?)[\s(]*(\d{1,7})\b/gi
const EXPLICIT_CAP_ZH_RE = /(?:≤|不能超过|不得超过|不可超过|不超过|不能大于|不得大于|不可大于|不大于|小于等于|至多(?:为|是)?|最大(?:允许|支持|输出|可输出)?(?:长度|token(?:数)?|值|限制|上限)?(?:为|是|[:：])?|上限(?:为|是|[:：])?|超过(?:上限|最大值|最大限制|限制)?(?:为|是|[:：])?|超出(?:上限|最大值|最大限制|限制)?(?:为|是|[:：])?)[\s:：(（]*(\d{1,7})(?!\d)/g
const BRACKET_RANGE_RE = /(?:\[|\(|【|（)\s*\d+\s*(?:,|，|-|~|～|\.\.|到|至)\s*(\d{1,7})\s*(?:\]|\)|】|）)/g
const KEYWORD_RANGE_RE = /(?:\bfrom\b|\bbetween\b|范围(?:为|是|[:：])?|区间(?:为|是|[:：])?|在)\s*(?:\[|\(|【|（)?\s*\d+\s*(?:,|，|-|~|～|\.\.|and|to|到|至)\s*(\d{1,7})(?!\d)/gi
const TILDE_RANGE_RE = /(?<!\d)\d{1,6}\s*[~～]\s*(\d{1,7})(?!\d)/g
const CONTEXT_OVERFLOW_RE = /context(?:_|\s+)?(?:length|limit|window)|maximum\s+context|input\s+(?:is\s+)?too\s+long|prompt\s+is\s+too\s+long|上下文/i

export function extractFallbackMaxTokens(errorText: string, sentCap: number): number | null {
  if (!Number.isSafeInteger(sentCap) || sentCap <= 1) return null
  const text = errorText.slice(0, 4096)
  if (!MAX_TOKEN_FIELD_THEN_CUE_RE.test(text) && !MAX_TOKEN_CUE_THEN_FIELD_RE.test(text)) return null

  const firstBelowSent = (re: RegExp, adjust = 0): number | null => {
    for (const match of text.matchAll(re)) {
      const parsed = Number(match[1]) + adjust
      if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed < sentCap) return parsed
    }
    return null
  }

  const strictLess = firstBelowSent(STRICT_LESS_EN_RE, -1) ?? firstBelowSent(STRICT_LESS_ZH_RE, -1)
  if (strictLess !== null) return strictLess

  const explicitCap = firstBelowSent(EXPLICIT_CAP_EN_RE) ?? firstBelowSent(EXPLICIT_CAP_ZH_RE)
  if (explicitCap !== null) return explicitCap

  const rangeCap = firstBelowSent(BRACKET_RANGE_RE) ?? firstBelowSent(KEYWORD_RANGE_RE) ?? firstBelowSent(TILDE_RANGE_RE)
  if (rangeCap !== null) return rangeCap

  const halved = Math.min(4096, Math.floor(sentCap / 2))
  return halved >= 1 && halved < sentCap ? halved : Math.max(1, sentCap - 1)
}

function isCacheControlError(errorText: string): boolean {
  return /cache_control|unknown field|extra_forbidden/i.test(errorText)
}

function notifyProbe(callback: () => unknown) {
  try {
    const result = callback()
    if (result instanceof Promise) void Promise.prototype.then.call(result, undefined, () => {})
  } catch { /* 私有controller将缺失/异常witness视为未知，不影响原请求或会计。 */ }
}

export function startAdapter(o: AdapterOptions) {
  const doFetch = o.fetchImpl ?? fetch
  const cacheControlUnsupported = new Set<string>()
  const fallbackMaxTokensCache = new Map<string, number>()
  const rememberFallbackMaxTokens = (cacheKey: string, cap: number) => {
    if (fallbackMaxTokensCache.has(cacheKey)) fallbackMaxTokensCache.delete(cacheKey)
    fallbackMaxTokensCache.set(cacheKey, cap)
    if (fallbackMaxTokensCache.size > MAX_FALLBACK_CAP_CACHE) {
      const oldest = fallbackMaxTokensCache.keys().next().value
      if (oldest !== undefined) fallbackMaxTokensCache.delete(oldest)
    }
  }
  const textOnly = !!o.textOnly, fixedText = typeof o.textOnly === "object" ? o.textOnly.expectedUserText : undefined
  if (typeof o.textOnly === "object" && (typeof fixedText !== "string" || !fixedText || Buffer.byteLength(fixedText) > 256 * 1024)) throw new TypeError("提案文本无效。")
  const targetCurrent = () => {
    try {
      if (o.requestGuard === undefined) return true
      const value: unknown = o.requestGuard()
      // 错传async回调仍立即拒绝；只消纳原生Promise的失败，不执行任意thenable。
      if (value instanceof Promise) void Promise.prototype.then.call(value, undefined, () => {})
      return value === true
    } catch { return false }
  }
  const targetChanged = () => err(409, "自检目标已变化，不会新增上游调用。", "probe_target_changed")
  return Bun.serve({
    hostname: "127.0.0.1", port: o.port ?? 0,
    // Bun 默认空闲超时 10 秒：长上下文下上游首包常超过这个时间，连接会被适配层自己掐断，
    // Codex 就报 "error decoding response body"。取 Bun 允许的最大值 255 秒。
    idleTimeout: 255,
    async fetch(req) {
      const url = new URL(req.url)
      if (req.method !== "POST" || !url.pathname.endsWith("/responses")) return err(404, "not found", "not_found")
      // 适配器只监听回环，但本机其他进程也能访问，因此要求 Gateway 下发的令牌。
      if (o.requireToken && req.headers.get("authorization") !== `Bearer ${o.requireToken}`) return err(401, "适配器令牌无效", "invalid_token")
      const identity = parseRequestIdentity(req.headers)
      const up: Upstream = o.resolve?.(identity) ?? { baseURL: o.upstreamBaseURL ?? "", apiKey: o.apiKey?.(), model: o.model, imageInput: o.imageInput, contextWindow: o.contextWindow }
      const key = up.apiKey
      if (!key) return err(401, "未配置模型密钥", "missing_api_key")
      const cleanKey = key.trim()
      if (!/^[\x21-\x7E]+$/.test(cleanKey)) return err(401, "模型密钥含空格、换行或非英文字符，请在设置中重新粘贴", "invalid_api_key_format")
      let body: any
      try { body = await req.json() } catch { return err(400, "请求体不是合法 JSON", "invalid_request") }
      if (!body || typeof body !== "object" || Array.isArray(body)) return err(400, "请求体必须是 JSON 对象", "invalid_request")
      const isAnthropic = up.protocol === "anthropic-messages"
      const normalizedScopeBase = (up.baseURL ?? "").trim().replace(/\/+$/, "")
      const resolvedModel = up.model ?? body?.model ?? ""
      const cacheControlKey = `${normalizedScopeBase}::${resolvedModel}`
      const disableCacheControl = isAnthropic && cacheControlUnsupported.has(cacheControlKey)
      const signatureScope = isAnthropic
        ? createHash("sha256").update(JSON.stringify([normalizedScopeBase, resolvedModel])).digest("hex").slice(0, 16)
        : undefined
      const effectiveContextWindow = o.accounting ? undefined : up.contextWindow
      const anthropicOpts = { model: up.model, imageInput: up.imageInput, extraBody: up.extraBody, reasoningEffort: up.reasoningEffort, reasoningDialect: up.reasoningDialect, maxOutputTokens: o.accounting ? undefined : up.maxOutputTokens, defaultMaxTokens: o.accounting?.maxOutputTokens, contextWindow: effectiveContextWindow, signatureScope }
      let translated
      try {
        translated = isAnthropic
          ? toAnthropicRequest(body, { ...anthropicOpts, disableCacheControl })
          : toChatRequest(body, { model: up.model, imageInput: up.imageInput, maxTokensField: up.maxTokensField, maxOutputTokens: o.accounting ? undefined : up.maxOutputTokens, contextWindow: effectiveContextWindow, extraBody: up.extraBody, reasoningEffort: up.reasoningEffort, reasoningDialect: up.reasoningDialect })
      } catch (e) {
        if (e instanceof AdapterRequestError) return err(400, e.message, "invalid_request")
        throw e
      }
      if (textOnly) {
        const chat = translated.chat
        const hasToolHistory = (entry: any) =>
          entry?.role === "tool" ||
          entry?.tool_calls ||
          entry?.function_call ||
          (Array.isArray(entry?.content) && entry.content.some((b: any) => b?.type === "tool_use" || b?.type === "tool_result"))
        if (!Array.isArray(chat.messages) || chat.messages.some(hasToolHistory)) return err(400, "仅允许文本请求。", "text_only_history")
        if (fixedText !== undefined) {
          const matchesFixedUserText = (entry: any) => {
            if (entry?.role !== "user") return false
            if (typeof entry.content === "string") return entry.content === fixedText
            if (Array.isArray(entry.content) && entry.content.length === 1 && entry.content[0]?.type === "text") return entry.content[0]?.text === fixedText
            return false
          }
          if (chat.messages.filter(matchesFixedUserText).length !== 1) return err(409, "提案内容与已审阅材料不符。", "text_only_scope")
          chat.messages = [{ role: "user", content: isAnthropic ? [{ type: "text", text: fixedText }] : fixedText }]
        }
        for (const key of ["tools", "tool_choice", "parallel_tool_calls", "functions", "function_call"]) delete chat[key]
      }
      const policy = o.accounting, field = isAnthropic ? "max_tokens" : (up.maxTokensField ?? "max_tokens")
      const applyCachedMaxTokens = (chat: Record<string, any>) => {
        if (policy) return
        const cachedCap = fallbackMaxTokensCache.get(cacheControlKey)
        if (cachedCap === undefined) return
        fallbackMaxTokensCache.delete(cacheControlKey)
        fallbackMaxTokensCache.set(cacheControlKey, cachedCap)
        if (typeof chat[field] === "number" && chat[field] > cachedCap) {
          chat[field] = cachedCap
        }
      }
      applyCachedMaxTokens(translated.chat)
      if (policy) {
        if (haltedAccounting.has(policy)) return err(409, "实验预算状态未知或结算失败，不会新增上游调用。", "experiment_budget_blocked")
        const cap = policy.maxOutputTokens, chat = translated.chat
        if (!Number.isSafeInteger(cap) || cap <= 0) return err(400, "实验输出上限无效", "experiment_request_rejected")
        if (chat[field] === undefined) chat[field] = cap
        const other = field === "max_tokens" ? "max_completion_tokens" : "max_tokens"
        if (isAnthropic) {
          if (chat.max_completion_tokens !== undefined || chat.stream_options !== undefined || !Number.isSafeInteger(chat.max_tokens) || chat.max_tokens <= 0 || chat.max_tokens > cap || chat.stream !== true) return err(400, "最终请求参数超出已批准实验范围", "experiment_request_rejected")
        } else if (chat[other] !== undefined || !Number.isSafeInteger(chat[field]) || chat[field] <= 0 || chat[field] > cap || chat.stream !== true || chat.stream_options?.include_usage !== true) return err(400, "最终请求参数超出已批准实验范围", "experiment_request_rejected")
      }
      const encoded = JSON.stringify(translated.chat)
      const sentCacheControl = isAnthropic && !disableCacheControl && encoded.includes('"cache_control"')
      let meta
      try { meta = upstreamRequestMeta(req.headers, up.baseURL, translated.chat, encoded) } catch { return err(400, "模型服务地址无效", "invalid_endpoint") }
      if (!targetCurrent()) return targetChanged()
      try { await policy?.reserve(meta) } catch { return err(409, "实验请求未获准或预算已阻断，不会新增上游调用。", "experiment_budget_blocked") }
      try { await o.observe?.started(meta) } catch { /* 统计由观察者降为未知，不阻止普通研究。 */ }
      let finalization: Promise<void> | undefined
      const terminal = (value: UpstreamTerminal): Promise<void> => finalization ??= (async () => {
        if (policy && (value.outcome === "unknown" || !parseReportedUsage(value.rawUsage))) haltedAccounting.add(policy)
        try { await policy?.settle(meta, value) }
        catch { if (policy) haltedAccounting.add(policy); throw new Error("实验预算结算失败，已停止新增实验请求。") }
        finally {
          try { await o.observe?.finished(meta, value) } catch { /* 普通统计错误不改变模型响应。 */ }
          notifyProbe(() => o.probeObserve?.finished({ ...meta }, { ...value }))
        }
      })()
      const abort = new AbortController()
      const disconnected = () => { abort.abort(); void terminal({ outcome: "unknown", reason: "request_aborted" }).catch(() => {}) }
      req.signal.addEventListener("abort", disconnected, { once: true })
      if (req.signal.aborted) disconnected()
      const safeError = (text: string) =>
        text
          .replaceAll(key, "[已脱敏]")
          .replace(/\bBearer\s+\S+/gi, "Bearer [已脱敏]")
          .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[已脱敏]")
      if (!targetCurrent()) {
        req.signal.removeEventListener("abort", disconnected)
        try { await terminal({ outcome: "unknown", reason: "target_changed_before_fetch" }) } catch { return err(409, "实验预算结算失败，已停止新增实验请求。", "experiment_budget_blocked") }
        return targetChanged()
      }
      let upstream: Response | Error
      const endpointURL = isAnthropic ? anthropicMessagesURL(up.baseURL) : up.baseURL.replace(/\/$/, "") + "/chat/completions"
      const upstreamHeaders: Record<string, string> = isAnthropic
        ? { "content-type": "application/json", "x-api-key": cleanKey, "anthropic-version": "2023-06-01" }
        : { "content-type": "application/json", authorization: `Bearer ${cleanKey}` }
      const connectTimeoutRaw = Number(process.env.KAUSAL_UPSTREAM_CONNECT_TIMEOUT_MS ?? 30_000)
      const connectTimeoutMs = Number.isFinite(connectTimeoutRaw) && connectTimeoutRaw >= 1000 ? connectTimeoutRaw : 30_000
      const fetchWithConnectTimeout = async (bodyStr: string): Promise<Response> => {
        const timer = setTimeout(() => { if (!abort.signal.aborted) abort.abort(new Error("upstream_connect_timeout")) }, connectTimeoutMs)
        try {
          let pending: Promise<Response>
          try {
            pending = doFetch(endpointURL, {
              method: "POST", headers: upstreamHeaders,
              body: bodyStr, signal: abort.signal, redirect: "manual",
            })
          } finally { notifyProbe(() => o.probeObserve?.sent({ ...meta }, bodyStr)) }
          return await pending
        } finally {
          clearTimeout(timer)
        }
      }
      try {
        upstream = await fetchWithConnectTimeout(encoded)
      } catch (error) { upstream = error instanceof Error ? error : new Error("上游请求失败") }
      if (!(upstream instanceof Error) && !policy && upstream.status === 400 && !req.signal.aborted && !abort.signal.aborted) {
        const sentCap = translated.chat[field]
        const firstText = await upstream.text().catch(() => "")
        const fallbackCap = typeof sentCap === "number" ? extractFallbackMaxTokens(firstText, sentCap) : null
        if (fallbackCap !== null) {
          if (!targetCurrent()) {
            req.signal.removeEventListener("abort", disconnected)
            try { await terminal({ outcome: "unknown", reason: "target_changed_before_retry" }) } catch { return err(409, "实验预算结算失败，已停止新增实验请求。", "experiment_budget_blocked") }
            return targetChanged()
          }
          translated.chat[field] = fallbackCap
          const retryEncoded = JSON.stringify(translated.chat)
          try {
            upstream = await fetchWithConnectTimeout(retryEncoded)
            if (upstream.ok && !CONTEXT_OVERFLOW_RE.test(firstText)) rememberFallbackMaxTokens(cacheControlKey, fallbackCap)
          } catch (error) { upstream = error instanceof Error ? error : new Error("上游请求失败") }
        } else if (sentCacheControl && isCacheControlError(firstText)) {
          if (!targetCurrent()) {
            req.signal.removeEventListener("abort", disconnected)
            try { await terminal({ outcome: "unknown", reason: "target_changed_before_retry" }) } catch { return err(409, "实验预算结算失败，已停止新增实验请求。", "experiment_budget_blocked") }
            return targetChanged()
          }
          const explicitCacheControlErr = /cache_control/i.test(firstText)
          if (explicitCacheControlErr) cacheControlUnsupported.add(cacheControlKey)
          const retryTranslated = toAnthropicRequest(body, { ...anthropicOpts, disableCacheControl: true })
          applyCachedMaxTokens(retryTranslated.chat)
          if (textOnly) {
            if (fixedText !== undefined) retryTranslated.chat.messages = [{ role: "user", content: [{ type: "text", text: fixedText }] }]
            for (const k of ["tools", "tool_choice", "parallel_tool_calls", "functions", "function_call"]) delete retryTranslated.chat[k]
          }
          const retryEncoded = JSON.stringify(retryTranslated.chat)
          try {
            upstream = await fetchWithConnectTimeout(retryEncoded)
            if (upstream.ok) cacheControlUnsupported.add(cacheControlKey)
          } catch (error) { upstream = error instanceof Error ? error : new Error("上游请求失败") }
        } else {
          upstream = new Response(firstText, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers })
        }
      }
      if (upstream instanceof Error) {
        req.signal.removeEventListener("abort", disconnected)
        try { await terminal({ outcome: "unknown", reason: "fetch_failed" }) } catch { return err(409, "实验预算结算失败，已停止新增实验请求。", "experiment_budget_blocked") }
        return err(502, "无法连接模型服务：" + safeError(upstream.message), "upstream_unreachable")
      }
      if (upstream.type === "opaqueredirect" || (upstream.status >= 300 && upstream.status < 400)) {
        const redirectStatus = upstream.status >= 300 && upstream.status < 400 ? upstream.status : 302
        req.signal.removeEventListener("abort", disconnected)
        try { await terminal({ outcome: "unknown", reason: `http_${redirectStatus}` }) } catch { return err(409, "实验预算结算失败，已停止新增实验请求。", "experiment_budget_blocked") }
        return err(policy ? redirectStatus : 502, `模型服务返回重定向（HTTP ${redirectStatus}），为保护凭据已拒绝自动跳转。`, "upstream_redirect")
      }
      if (!upstream.ok || !upstream.body) {
        const text = await upstream.text().catch(() => "")
        const safe = safeError(text).slice(0, 500)
        req.signal.removeEventListener("abort", disconnected)
        try { await terminal({ outcome: "unknown", reason: `http_${upstream.status}` }) } catch { return err(409, "实验预算结算失败，已停止新增实验请求。", "experiment_budget_blocked") }
        // 上游 HTTP 402（余额不足）不可恢复：普通模式下映射为非重试 400（insufficient_quota）让 Codex 立即快速失败，
        // 保留原始 402 诊断文案供 Gateway classifyNotice 归类为 insufficient_balance；实验会计模式保留原状态码与 Retry-After。
        if (!policy && upstream.status === 402) {
          return err(400, `模型服务返回 402：${safe}`, "insufficient_quota")
        }
        // 状态码与 Retry-After 原样透传：429/5xx 由 Codex 重试，这不会重复执行已完成的工具。
        const res = err(upstream.ok ? 502 : upstream.status, `模型服务返回 ${upstream.status}：${safe}`, "upstream_error")
        const retry = upstream.headers.get("retry-after"); if (retry) res.headers.set("retry-after", retry)
        return res
      }
      const events = isAnthropic
        ? toAnthropicResponsesEvents(parseSse(upstream.body, textOnly ? 256 * 1024 : undefined), translated.chat.model, translated.customTools, terminal, safeError, textOnly, signatureScope)
        : toResponsesEvents(parseSse(upstream.body, textOnly ? 256 * 1024 : undefined), translated.chat.model, translated.customTools, terminal, safeError, textOnly)
      const stream = new ReadableStream({
        async start(c) {
          try { for await (const ev of events) c.enqueue(new TextEncoder().encode(encodeSse(ev))); c.close() }
          catch (error) { try { await terminal({ outcome: "unknown", reason: "downstream_failed" }) } catch {} try { c.error(error) } catch {} }
          finally { req.signal.removeEventListener("abort", disconnected) }
        },
        async cancel() { abort.abort(); try { await terminal({ outcome: "unknown", reason: "downstream_cancelled" }) } finally { await events.return(undefined) } },
      })
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
    },
  })
}
