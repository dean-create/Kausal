import { AdapterRequestError, toChatRequest } from "./translate"
import { encodeSse, parseSse, toResponsesEvents } from "./stream"
import { upstreamRequestMeta, type AdapterAccounting, type RawUsageObserver, type UpstreamTerminal } from "./accounting"
import { parseReportedUsage } from "./usage"

// 同一可信会计策略发生未知或回调失败后，本进程内不能换Adapter继续；重启由持久pending恢复阻断。
const haltedAccounting = new WeakSet<AdapterAccounting>()

export type Upstream = { baseURL: string; apiKey?: string; model?: string; imageInput?: boolean; maxTokensField?: "max_tokens" | "max_completion_tokens"; extraBody?: Record<string, unknown> }
export type AdapterOptions = {
  /** 只有可信实验runner注入；普通产品请求没有实验额度控制。 */
  accounting?: AdapterAccounting
  /** 原始用量的事实观察；失败不能阻止普通研究，预算控制使用上面的独立钩子。 */
  observe?: RawUsageObserver
  /** 每个请求动态解析上游；提供后覆盖下面的静态字段，保存设置后无需重启。 */
  resolve?: () => Upstream
  upstreamBaseURL?: string; apiKey?: () => string | undefined; port?: number; model?: string; fetchImpl?: typeof fetch; requireToken?: string; imageInput?: boolean }

const err = (status: number, message: string, type = "adapter_error") =>
  Response.json({ error: { message, type, code: type } }, { status })

export function startAdapter(o: AdapterOptions) {
  const doFetch = o.fetchImpl ?? fetch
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
      const up: Upstream = o.resolve?.() ?? { baseURL: o.upstreamBaseURL ?? "", apiKey: o.apiKey?.(), model: o.model, imageInput: o.imageInput }
      const key = up.apiKey
      if (!key) return err(401, "未配置模型密钥", "missing_api_key")
      let body: any
      try { body = await req.json() } catch { return err(400, "请求体不是合法 JSON", "invalid_request") }
      let translated
      try { translated = toChatRequest(body, { model: up.model, imageInput: up.imageInput, maxTokensField: up.maxTokensField, extraBody: up.extraBody }) } catch (e) {
        if (e instanceof AdapterRequestError) return err(400, e.message, "invalid_request")
        throw e
      }
      const policy = o.accounting, field = up.maxTokensField ?? "max_tokens"
      if (policy) {
        if (haltedAccounting.has(policy)) return err(409, "实验预算状态未知或结算失败，不会新增上游调用。", "experiment_budget_blocked")
        const cap = policy.maxOutputTokens, chat = translated.chat
        if (!Number.isSafeInteger(cap) || cap <= 0) return err(400, "实验输出上限无效", "experiment_request_rejected")
        if (chat[field] === undefined) chat[field] = cap
        const other = field === "max_tokens" ? "max_completion_tokens" : "max_tokens"
        if (chat[other] !== undefined || !Number.isSafeInteger(chat[field]) || chat[field] <= 0 || chat[field] > cap || chat.stream !== true || chat.stream_options?.include_usage !== true) return err(400, "最终请求参数超出已批准实验范围", "experiment_request_rejected")
      }
      const encoded = JSON.stringify(translated.chat)
      let meta
      try { meta = upstreamRequestMeta(req.headers, up.baseURL, translated.chat, encoded) } catch { return err(400, "模型服务地址无效", "invalid_endpoint") }
      try { await policy?.reserve(meta) } catch { return err(409, "实验请求未获准或预算已阻断，不会新增上游调用。", "experiment_budget_blocked") }
      try { await o.observe?.started(meta) } catch { /* 统计由观察者降为未知，不阻止普通研究。 */ }
      let finalization: Promise<void> | undefined
      const terminal = (value: UpstreamTerminal): Promise<void> => finalization ??= (async () => {
        if (policy && (value.outcome === "unknown" || !parseReportedUsage(value.rawUsage))) haltedAccounting.add(policy)
        try { await policy?.settle(meta, value) }
        catch { if (policy) haltedAccounting.add(policy); throw new Error("实验预算结算失败，已停止新增实验请求。") }
        finally { try { await o.observe?.finished(meta, value) } catch { /* 普通统计错误不改变模型响应。 */ } }
      })()
      const abort = new AbortController()
      const disconnected = () => { abort.abort(); void terminal({ outcome: "unknown", reason: "request_aborted" }).catch(() => {}) }
      req.signal.addEventListener("abort", disconnected, { once: true })
      if (req.signal.aborted) disconnected()
      const safeError = (text: string) => text.replaceAll(key, "[已脱敏]")
      const upstream = await doFetch(up.baseURL.replace(/\/$/, "") + "/chat/completions", {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: encoded, signal: abort.signal, ...(policy ? { redirect: "manual" as const } : {}),
      }).catch((e) => e as Error)
      if (upstream instanceof Error) {
        req.signal.removeEventListener("abort", disconnected)
        try { await terminal({ outcome: "unknown", reason: "fetch_failed" }) } catch { return err(409, "实验预算结算失败，已停止新增实验请求。", "experiment_budget_blocked") }
        return err(502, "无法连接模型服务：" + safeError(upstream.message), "upstream_unreachable")
      }
      if (!upstream.ok || !upstream.body) {
        const text = await upstream.text().catch(() => "")
        const safe = safeError(text).slice(0, 500)
        req.signal.removeEventListener("abort", disconnected)
        try { await terminal({ outcome: "unknown", reason: `http_${upstream.status}` }) } catch { return err(409, "实验预算结算失败，已停止新增实验请求。", "experiment_budget_blocked") }
        // 状态码与 Retry-After 原样透传：429/5xx 由 Codex 重试，这不会重复执行已完成的工具。
        const res = err(upstream.ok ? 502 : upstream.status, `模型服务返回 ${upstream.status}：${safe}`, "upstream_error")
        const retry = upstream.headers.get("retry-after"); if (retry) res.headers.set("retry-after", retry)
        return res
      }
      const events = toResponsesEvents(parseSse(upstream.body), translated.chat.model, translated.customTools, terminal, safeError)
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
