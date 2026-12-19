// Chat Completions SSE → Responses SSE 事件。
import type { UpstreamTerminal } from "./accounting"
type Ev = { type: string; [k: string]: unknown }

export const DEFAULT_MAX_SSE_EVENT_BYTES = 8 * 1024 * 1024
export const DEFAULT_SSE_CHUNK_IDLE_TIMEOUT_MS = 180_000

export type ParseSseOptions = {
  maxEventBytes?: number
  chunkIdleTimeoutMs?: number
}

function resolveDefaultChunkIdleTimeoutMs(): number {
  const raw = Number(process.env.KAUSAL_UPSTREAM_STREAM_IDLE_TIMEOUT_MS)
  return Number.isFinite(raw) && raw >= 1000 ? raw : DEFAULT_SSE_CHUNK_IDLE_TIMEOUT_MS
}

export async function* parseSse(
  body: ReadableStream<Uint8Array>,
  maxEventBytesOrOpts?: number | ParseSseOptions,
): AsyncGenerator<string> {
  const maxEventBytes = typeof maxEventBytesOrOpts === "number"
    ? maxEventBytesOrOpts
    : (maxEventBytesOrOpts?.maxEventBytes ?? DEFAULT_MAX_SSE_EVENT_BYTES)
  const chunkIdleTimeoutMs = typeof maxEventBytesOrOpts === "object" && maxEventBytesOrOpts !== null && maxEventBytesOrOpts.chunkIdleTimeoutMs !== undefined
    ? maxEventBytesOrOpts.chunkIdleTimeoutMs
    : resolveDefaultChunkIdleTimeoutMs()

  const reader = body.getReader(); const dec = new TextDecoder(); let buf = ""
  const readChunk = async () => {
    if (!Number.isFinite(chunkIdleTimeoutMs) || chunkIdleTimeoutMs <= 0) return reader.read()
    const pending = reader.read()
    void pending.catch(() => {})
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("上游流式响应空闲超时。")), chunkIdleTimeoutMs)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  try { while (true) {
    const { value, done } = await readChunk()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let i
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + (buf[i] === "\r" ? 4 : 2))
      if (Buffer.byteLength(block) > maxEventBytes) throw new Error("文本事件超过限制。")
      const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n")
      if (data) yield data
    }
    if (Buffer.byteLength(buf) > maxEventBytes) throw new Error("文本事件超过限制。")
  } } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
}

const hasNonEmptyUsage = (u: unknown): u is Record<string, unknown> =>
  Boolean(u && typeof u === "object" && !Array.isArray(u) && Object.keys(u).length > 0)

function isValidJsonObjectString(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return true
  try {
    const parsed = JSON.parse(trimmed)
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed))
  } catch {
    return false
  }
}

function isTruncatedToolCall(name: string, rawArgs: string): boolean {
  if (!name.trim()) return true
  const trimmed = rawArgs.trim()
  if (!trimmed) return true
  return !isValidJsonObjectString(trimmed)
}

export async function* toResponsesEvents(chunks: AsyncIterable<string>, model: string, customTools: ReadonlySet<string> = new Set(), onTerminal?: (terminal: UpstreamTerminal) => void | Promise<void>, safeError: (message: string) => string = (s) => s, textOnly = false): AsyncGenerator<Ev> {
  const respId = "resp_" + crypto.randomUUID().replaceAll("-", "").slice(0, 24)
  const output: any[] = []
  let reasoning: { idx: number; id: string; text: string } | undefined
  let message: { idx: number; id: string; text: string } | undefined
  type StreamCall = { idx: number; id: string; call_id: string; hasExplicitId: boolean; name: string; args: string }
  const calls: StreamCall[] = []
  const callById = new Map<string, StreamCall>()
  const activeCallByIndex = new Map<number, StreamCall>()
  let lastCall: StreamCall | undefined
  let usage: any; let terminalUsage: unknown; let finish: string | undefined; let started = false
  let terminalObserved = false
  let blockedTool = false, textBytes = 0, refusal = ""
  let terminalResult: Promise<void> | undefined
  const terminal = (value: UpstreamTerminal): Promise<void> => terminalResult ??= (async () => { terminalObserved = true; await onTerminal?.(value) })()
  const uid = (p: string) => p + "_" + crypto.randomUUID().replaceAll("-", "").slice(0, 20)

  const closeReasoning = function* (): Generator<Ev> {
    if (!reasoning) return
    const item = { type: "reasoning", id: reasoning.id, summary: [], content: [{ type: "reasoning_text", text: reasoning.text }] }
    output[reasoning.idx] = item
    yield { type: "response.output_item.done", output_index: reasoning.idx, item }
    reasoning = undefined
  }
  const closeMessage = function* (): Generator<Ev> {
    if (!message) return
    const item = { type: "message", id: message.id, role: "assistant", status: "completed", content: [{ type: "output_text", text: message.text, annotations: [] }] }
    output[message.idx] = item
    yield { type: "response.output_item.done", output_index: message.idx, item }
    message = undefined
  }

  try {
    for await (const data of chunks) {
      if (data === "[DONE]") break
      const chunk = JSON.parse(data)
      if (chunk.error) throw new Error(chunk.error.message ?? "上游返回错误")
      if (!started) { started = true; yield { type: "response.created", response: { id: respId, object: "response", status: "in_progress", model, output: [] } } }
      if (hasNonEmptyUsage(chunk.usage)) usage = chunk.usage
      const choice = chunk.choices?.[0]
      if (Object.hasOwn(chunk, "usage") && (finish || choice?.finish_reason)) {
        if (hasNonEmptyUsage(chunk.usage) || terminalUsage === undefined) terminalUsage = chunk.usage
      }
      if (!choice) continue
      const d = choice.delta ?? {}
      if (finish && (d.content || d.refusal || d.reasoning_content || d.reasoning || d.reasoning_details?.length || d.tool_calls?.length)) throw new Error("上游在结束标记之后继续输出")
      if (textOnly && (d.function_call != null || d.tool_calls != null && (!Array.isArray(d.tool_calls) || d.tool_calls.length > 0) || choice.finish_reason === "tool_calls" || choice.finish_reason === "function_call")) blockedTool = true
      if (blockedTool) {
        if (choice.finish_reason) finish = choice.finish_reason
        continue
      }
      const thinking: string = typeof d.reasoning_content === "string" ? d.reasoning_content
        : typeof d.reasoning === "string" ? d.reasoning
        : Array.isArray(d.reasoning_details) ? d.reasoning_details.map((r: any) => (typeof r?.text === "string" ? r.text : "")).join("") : ""
      if (textOnly && (textBytes += Buffer.byteLength(thinking) + (typeof d.content === "string" ? Buffer.byteLength(d.content) : 0) + (typeof d.refusal === "string" ? Buffer.byteLength(d.refusal) : 0)) > 256 * 1024) throw new Error("文本回复超过限制。")
      if (typeof d.refusal === "string" && d.refusal && refusal.length < 1024) refusal += d.refusal.slice(0, 1024 - refusal.length)
      if (thinking) {
        if (!reasoning) {
          reasoning = { idx: output.length, id: uid("rs"), text: "" }; output.push(null)
          yield { type: "response.output_item.added", output_index: reasoning.idx, item: { type: "reasoning", id: reasoning.id, summary: [], content: [] } }
        }
        reasoning.text += thinking
        yield { type: "response.reasoning_text.delta", item_id: reasoning.id, output_index: reasoning.idx, content_index: 0, delta: thinking }
      }
      if (typeof d.content === "string" && d.content) {
        yield* closeReasoning()
        if (!message) {
          message = { idx: output.length, id: uid("msg"), text: "" }; output.push(null)
          yield { type: "response.output_item.added", output_index: message.idx, item: { type: "message", id: message.id, role: "assistant", status: "in_progress", content: [] } }
          yield { type: "response.content_part.added", item_id: message.id, output_index: message.idx, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }
        }
        message.text += d.content
        yield { type: "response.output_text.delta", item_id: message.id, output_index: message.idx, content_index: 0, delta: d.content }
      }
      const deltaCalls = Array.isArray(d.tool_calls) ? d.tool_calls : []
      for (let tcPos = 0; tcPos < deltaCalls.length; tcPos++) {
        const tc = deltaCalls[tcPos]
        if (!tc || typeof tc !== "object") continue
        yield* closeReasoning(); yield* closeMessage()
        const rawIdx = typeof tc.index === "number" && Number.isInteger(tc.index) && tc.index >= 0 ? tc.index : undefined
        const rawId = typeof tc.id === "string" && tc.id.trim() ? tc.id.trim() : undefined
        let call: StreamCall | undefined
        if (rawId) {
          call = callById.get(rawId)
          if (!call && rawIdx !== undefined) {
            const existingAtIdx = activeCallByIndex.get(rawIdx)
            if (existingAtIdx && !existingAtIdx.hasExplicitId) {
              call = existingAtIdx
              call.call_id = rawId
              call.hasExplicitId = true
              callById.set(rawId, call)
            }
          }
        } else if (rawIdx !== undefined) {
          call = activeCallByIndex.get(rawIdx)
        } else if (tc.function?.name && lastCall && lastCall.name && lastCall.args.trim()) {
          call = undefined
        } else {
          call = lastCall ?? activeCallByIndex.get(tcPos)
        }
        if (!call) {
          call = { idx: output.length, id: uid("fc"), call_id: rawId ?? uid("call"), hasExplicitId: Boolean(rawId), name: tc.function?.name ?? "", args: "" }
          output.push(null)
          calls.push(call)
          if (rawId) callById.set(rawId, call)
          activeCallByIndex.set(rawIdx ?? tcPos, call)
          if (!customTools.has(call.name)) yield { type: "response.output_item.added", output_index: call.idx, item: { type: "function_call", id: call.id, call_id: call.call_id, name: call.name, arguments: "", status: "in_progress" } }
          else yield { type: "response.output_item.added", output_index: call.idx, item: { type: "custom_tool_call", id: call.id, call_id: call.call_id, name: call.name, input: "", status: "in_progress" } }
        } else if (rawIdx !== undefined) {
          activeCallByIndex.set(rawIdx, call)
        }
        lastCall = call
        if (tc.function?.name && !call.name) call.name = tc.function.name
        const frag = tc.function?.arguments
        if (typeof frag === "string" && frag) {
          call.args += frag
          if (!customTools.has(call.name)) yield { type: "response.function_call_arguments.delta", item_id: call.id, output_index: call.idx, delta: frag }
        }
      }
      if (choice.finish_reason) finish = choice.finish_reason
    }
    if (!started) throw new Error("上游没有返回任何数据")
    if (!finish) throw new Error("上游流在 finish_reason 之前中断")
    if (/^malformed_(?:response|function_call)$/i.test(finish) || finish === "error") {
      await terminal({ outcome: "incomplete", rawUsage: terminalUsage, reason: "malformed_response" })
      yield { type: "response.failed", response: { id: respId, object: "response", status: "failed", model, output: [], error: { code: "server_error", message: `模型返回畸形响应（${finish}），可重试。` } } }
      return
    }
    if (blockedTool || textOnly && finish !== "stop" && finish !== "length") {
      const code = blockedTool ? "text_only_tool_call" : "text_only_finish"
      await terminal({ outcome: "incomplete", rawUsage: terminalUsage, reason: code })
      yield { type: "response.failed", response: { id: respId, object: "response", status: "failed", model, output: [], error: { code, message: "文本提案未正常完成。" } } }
      return
    }
    if (finish === "content_filter" || (refusal.trim().length > 0 && !message && calls.length === 0)) {
      const detail = refusal.trim() ? `：${safeError(refusal.trim()).slice(0, 300)}` : ""
      await terminal({ outcome: "incomplete", rawUsage: terminalUsage, reason: "content_filter" })
      yield { type: "response.failed", response: { id: respId, object: "response", status: "failed", model, output: [], error: { code: "content_filter", message: `模型服务已拦截或拒绝本次响应（content_filter）${detail}` } } }
      return
    }
    yield* closeReasoning(); yield* closeMessage()
    const orderedCalls = [...calls].sort((a, b) => a.idx - b.idx)
    if (finish === "length") {
      const truncatedCall = orderedCalls.find((call) => isTruncatedToolCall(call.name, call.args))
      if (truncatedCall) {
        const toolName = safeError(truncatedCall.name.trim() || "unknown").slice(0, 128)
        await terminal({ outcome: "incomplete", rawUsage: terminalUsage, reason: "truncated_tool_arguments" })
        yield {
          type: "response.failed",
          response: {
            id: respId,
            object: "response",
            status: "failed",
            model,
            output: [],
            error: {
              code: "server_error",
              message: `单步输出超限导致工具调用参数截断，请精简思考或缩短单次脚本后重试（工具：${toolName}）。`,
            },
          },
        }
        return
      }
    } else {
      const malformedCall = orderedCalls.find((call) => !customTools.has(call.name) && !isValidJsonObjectString(call.args))
      if (malformedCall) {
        await terminal({ outcome: "incomplete", rawUsage: terminalUsage, reason: "malformed_tool_arguments" })
        yield { type: "response.failed", response: { id: respId, object: "response", status: "failed", model, output: [], error: { code: "server_error", message: `模型返回的工具调用（${malformedCall.name || "unknown"}）参数不是合法 JSON，可重试。` } } }
        return
      }
    }
    for (const call of orderedCalls) {
      // 截断片段仅留终态诊断；output_item.done 会触发 Native 工具派发。
      if (finish === "length") {
        output[call.idx] = { type: customTools.has(call.name) ? "custom_tool_call" : "function_call", id: call.id, call_id: call.call_id, name: call.name,
          ...(customTools.has(call.name) ? { input: call.args } : { arguments: call.args }), status: "incomplete" }
        continue
      }
      if (customTools.has(call.name)) {
        let input = call.args
        try { const v = JSON.parse(call.args); if (typeof v?.input === "string") input = v.input } catch { /* 保留原文，由工具自身拒绝格式错误 */ }
        const item = { type: "custom_tool_call", id: call.id, call_id: call.call_id, name: call.name, input, status: "completed" }
        output[call.idx] = item
        yield { type: "response.custom_tool_call_input.done", item_id: call.id, output_index: call.idx, input }
        yield { type: "response.output_item.done", output_index: call.idx, item }
        continue
      }
      const finalArgs = call.args.trim() ? call.args : "{}"
      const item = { type: "function_call", id: call.id, call_id: call.call_id, name: call.name, arguments: finalArgs, status: "completed" }
      output[call.idx] = item
      yield { type: "response.function_call_arguments.done", item_id: call.id, output_index: call.idx, arguments: item.arguments }
      yield { type: "response.output_item.done", output_index: call.idx, item }
    }
    const u = usage ? { input_tokens: usage.prompt_tokens ?? 0, output_tokens: usage.completion_tokens ?? 0, total_tokens: usage.total_tokens ?? 0,
      input_tokens_details: { cached_tokens: cachedTokens(usage) }, output_tokens_details: { reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens ?? 0 } } : undefined
    const status = finish === "length" ? "incomplete" : "completed"
    await terminal({ outcome: status, rawUsage: terminalUsage })
    yield { type: finish === "length" ? "response.incomplete" : "response.completed",
      response: { id: respId, object: "response", status, model, output, ...(u ? { usage: u } : {}), ...(finish === "length" ? { incomplete_details: { reason: "max_output_tokens" } } : {}) } }
  } catch (e) {
    let message = (e as Error).message
    try { await terminal({ outcome: "unknown", rawUsage: usage, reason: "upstream_stream_failed" }) } catch { message = "实验预算结算失败，已停止新增实验请求。" }
    yield { type: "response.failed", response: { id: respId, object: "response", status: "failed", model, output: [], error: { code: "upstream_stream_error", message: safeError(message) } } }
  } finally { if (!terminalObserved) await terminal({ outcome: "unknown", reason: "stream_abandoned" }) }
}

/** 各家缓存命中字段不同：DeepSeek 用 prompt_cache_hit_tokens，OpenAI 兼容的用 prompt_tokens_details.cached_tokens。 */
export const cachedTokens = (u: any): number => Number(u?.prompt_cache_hit_tokens ?? u?.prompt_tokens_details?.cached_tokens ?? u?.cached_tokens ?? 0) || 0

export const encodeSse = (ev: Ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`
