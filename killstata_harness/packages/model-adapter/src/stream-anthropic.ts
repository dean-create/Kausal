import type { UpstreamTerminal } from "./accounting"
import { encodeScopedSignature, rememberThinkingSignature } from "./translate-anthropic"

const isUint = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

function unwrapCustomInput(raw: string): string {
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.input === "string") {
      return parsed.input
    }
  } catch {}
  return raw
}

type UsageSnapshot = {
  input_tokens?: unknown
  output_tokens?: unknown
  cache_read_input_tokens?: unknown
  cache_creation_input_tokens?: unknown
}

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

function normalizeAnthropicUsage(startUsage: UsageSnapshot | undefined, deltaUsage: UsageSnapshot | undefined) {
  const inputRaw = deltaUsage?.input_tokens ?? startUsage?.input_tokens
  const outputRaw = deltaUsage?.output_tokens
  const cacheReadRaw = deltaUsage?.cache_read_input_tokens ?? startUsage?.cache_read_input_tokens
  const cacheCreateRaw = deltaUsage?.cache_creation_input_tokens ?? startUsage?.cache_creation_input_tokens
  if (!isUint(inputRaw) || !isUint(outputRaw)) return undefined
  if (cacheReadRaw != null && !isUint(cacheReadRaw)) return undefined
  if (cacheCreateRaw != null && !isUint(cacheCreateRaw)) return undefined
  const cacheRead = (cacheReadRaw as number | null | undefined) ?? 0
  const cacheCreate = (cacheCreateRaw as number | null | undefined) ?? 0
  if (!Number.isSafeInteger(inputRaw + cacheRead + cacheCreate)) return undefined
  const promptTokens = inputRaw + cacheRead + cacheCreate
  if (!Number.isSafeInteger(promptTokens + outputRaw)) return undefined
  const totalTokens = promptTokens + outputRaw
  const rawUsage: Record<string, unknown> = {
    prompt_tokens: promptTokens,
    completion_tokens: outputRaw,
    total_tokens: totalTokens,
  }
  if (cacheReadRaw != null) rawUsage.prompt_tokens_details = { cached_tokens: cacheRead }
  return { rawUsage, cachedTokens: cacheRead, inputTokens: promptTokens, outputTokens: outputRaw, totalTokens }
}

export async function* toAnthropicResponsesEvents(
  chunks: AsyncIterable<string>,
  model: string,
  customTools: Set<string>,
  terminal?: (t: UpstreamTerminal) => void | Promise<void>,
  safeError: (msg: string) => string = (msg) => msg,
  textOnly = false,
  signatureScope?: string,
): AsyncGenerator<{ type: string; [k: string]: unknown }> {
  const uid = (prefix: string) => `${prefix}_${crypto.randomUUID()}`
  const responseId = `resp_${crypto.randomUUID().replace(/-/g, "")}`
  let reasoning: { idx: number; id: string; text: string; signature: string; closed: boolean } | undefined
  let message: { idx: number; id: string; text: string } | undefined
  const calls: Array<{ idx: number; id: string; call_id: string; name: string; seedArgs: string; args: string; custom: boolean }> = []
  const blockToState = new Map<number, { kind: "thinking" | "text" | "tool_use"; callIndex?: number }>()
  const output: any[] = []
  const allocOutputIndex = () => {
    const idx = output.length
    output.push(null)
    return idx
  }

  let startUsage: UsageSnapshot | undefined
  let deltaUsage: UsageSnapshot | undefined
  let stopReason: string | null = null
  let sawStop = false
  let started = false
  let blockedTool = false
  let textBytes = 0
  let settled = false
  const failureCode = "upstream_stream_error"

  const trackTextBytes = (chunk: string) => {
    if (!textOnly || !chunk) return
    textBytes += Buffer.byteLength(chunk)
    if (textBytes > 256 * 1024) throw new Error("文本回复超过限制。")
  }

  function* closeReasoning(): Generator<{ type: string; [k: string]: unknown }> {
    if (!reasoning || reasoning.closed) return
    reasoning.closed = true
    if (reasoning.signature && reasoning.text) {
      rememberThinkingSignature(reasoning.id, reasoning.text, reasoning.signature, signatureScope)
    }
    const encodedSig = reasoning.signature ? encodeScopedSignature(reasoning.signature, signatureScope) : undefined
    const item: any = {
      type: "reasoning",
      id: reasoning.id,
      summary: [],
      content: [{ type: "reasoning_text", text: reasoning.text }],
      ...(encodedSig ? { encrypted_content: encodedSig } : {}),
    }
    output[reasoning.idx] = item
    yield { type: "response.output_item.done", output_index: reasoning.idx, item }
  }

  function* closeMessage(): Generator<{ type: string; [k: string]: unknown }> {
    if (!message) return
    const item = { type: "message", id: message.id, role: "assistant", status: "completed", content: [{ type: "output_text", text: message.text }] }
    const idx = message.idx
    message = undefined
    output[idx] = item
    yield { type: "response.output_item.done", output_index: idx, item }
  }

  const settleOnce = async (t: UpstreamTerminal) => {
    if (settled) return
    settled = true
    await terminal?.(t)
  }

  try {
    yield { type: "response.created", response: { id: responseId, object: "response", status: "in_progress", model, output: [] } }
    for await (const raw of chunks) {
      if (!raw || raw === "[DONE]") continue
      let ev: any
      try { ev = JSON.parse(raw) } catch { throw new Error("上游返回了无效的 JSON 流片段") }
      if (!ev || typeof ev !== "object") continue
      started = true

      if (ev.type === "ping") continue
      if (ev.type === "error") {
        throw new Error(typeof ev.error?.message === "string" ? ev.error.message : "上游流返回错误")
      }
      if (ev.type === "message_start") {
        startUsage = ev.message?.usage
        continue
      }
      if (ev.type === "content_block_start") {
        if (stopReason !== null || sawStop) throw new Error("上游在结束标记之后继续输出")
        const block = ev.content_block
        const blockIndex = typeof ev.index === "number" ? ev.index : blockToState.size
        if (!block || typeof block !== "object") continue
        if (block.type === "thinking") {
          yield* closeMessage()
          if (!reasoning || reasoning.closed) {
            reasoning = { idx: allocOutputIndex(), id: uid("rs"), text: "", signature: "", closed: false }
            yield { type: "response.output_item.added", output_index: reasoning.idx, item: { type: "reasoning", id: reasoning.id, summary: [], content: [] } }
          }
          blockToState.set(blockIndex, { kind: "thinking" })
          if (typeof block.thinking === "string" && block.thinking) {
            trackTextBytes(block.thinking)
            reasoning.text += block.thinking
            yield { type: "response.reasoning_text.delta", item_id: reasoning.id, output_index: reasoning.idx, content_index: 0, delta: block.thinking }
          }
          if (typeof block.signature === "string" && block.signature) reasoning.signature += block.signature
        } else if (block.type === "text") {
          yield* closeReasoning()
          if (!message) {
            message = { idx: allocOutputIndex(), id: uid("msg"), text: "" }
            yield { type: "response.output_item.added", output_index: message.idx, item: { type: "message", id: message.id, role: "assistant", status: "in_progress", content: [] } }
            yield { type: "response.content_part.added", item_id: message.id, output_index: message.idx, content_index: 0, part: { type: "output_text", text: "" } }
          }
          blockToState.set(blockIndex, { kind: "text" })
          if (typeof block.text === "string" && block.text) {
            trackTextBytes(block.text)
            message.text += block.text
            yield { type: "response.output_text.delta", item_id: message.id, output_index: message.idx, content_index: 0, delta: block.text }
          }
        } else if (block.type === "tool_use") {
          if (textOnly) {
            blockedTool = true
            blockToState.set(blockIndex, { kind: "tool_use" })
            continue
          }
          yield* closeReasoning()
          yield* closeMessage()
          const callIndex = calls.length
          const seedArgs = block.input && typeof block.input === "object" && Object.keys(block.input).length > 0
            ? JSON.stringify(block.input)
            : ""
          const call = {
            idx: allocOutputIndex(),
            id: uid("fc"),
            call_id: String(block.id ?? uid("call")),
            name: String(block.name ?? ""),
            seedArgs,
            args: "",
            custom: customTools.has(String(block.name ?? "")),
          }
          calls.push(call)
          blockToState.set(blockIndex, { kind: "tool_use", callIndex })
          if (!call.custom) {
            yield { type: "response.output_item.added", output_index: call.idx, item: { type: "function_call", id: call.id, call_id: call.call_id, name: call.name, arguments: "", status: "in_progress" } }
          } else {
            yield { type: "response.output_item.added", output_index: call.idx, item: { type: "custom_tool_call", id: call.id, call_id: call.call_id, name: call.name, input: "", status: "in_progress" } }
          }
        }
        continue
      }
      if (ev.type === "content_block_delta") {
        if (stopReason !== null || sawStop) throw new Error("上游在结束标记之后继续输出")
        const blockIndex = typeof ev.index === "number" ? ev.index : -1
        const state = blockToState.get(blockIndex)
        const d = ev.delta ?? {}
        if (d.type === "thinking_delta" && typeof d.thinking === "string") {
          yield* closeMessage()
          if (!reasoning || reasoning.closed) {
            reasoning = { idx: allocOutputIndex(), id: uid("rs"), text: "", signature: "", closed: false }
            yield { type: "response.output_item.added", output_index: reasoning.idx, item: { type: "reasoning", id: reasoning.id, summary: [], content: [] } }
          }
          trackTextBytes(d.thinking)
          reasoning.text += d.thinking
          yield { type: "response.reasoning_text.delta", item_id: reasoning.id, output_index: reasoning.idx, content_index: 0, delta: d.thinking }
        } else if (d.type === "signature_delta" && typeof d.signature === "string") {
          if (reasoning) reasoning.signature += d.signature
        } else if (d.type === "text_delta" && typeof d.text === "string") {
          yield* closeReasoning()
          if (!message) {
            message = { idx: allocOutputIndex(), id: uid("msg"), text: "" }
            yield { type: "response.output_item.added", output_index: message.idx, item: { type: "message", id: message.id, role: "assistant", status: "in_progress", content: [] } }
            yield { type: "response.content_part.added", item_id: message.id, output_index: message.idx, content_index: 0, part: { type: "output_text", text: "" } }
          }
          trackTextBytes(d.text)
          message.text += d.text
          yield { type: "response.output_text.delta", item_id: message.id, output_index: message.idx, content_index: 0, delta: d.text }
        } else if (d.type === "input_json_delta" && typeof d.partial_json === "string") {
          if (textOnly) {
            blockedTool = true
            continue
          }
          const call = state?.callIndex !== undefined ? calls[state.callIndex] : calls.at(-1)
          if (call && d.partial_json) {
            call.args += d.partial_json
            if (!call.custom) {
              yield { type: "response.function_call_arguments.delta", item_id: call.id, output_index: call.idx, delta: d.partial_json }
            }
          }
        }
        continue
      }
      if (ev.type === "content_block_stop") {
        if (stopReason !== null || sawStop) throw new Error("上游在结束标记之后继续输出")
        const state = typeof ev.index === "number" ? blockToState.get(ev.index) : undefined
        if (state?.kind === "thinking") yield* closeReasoning()
        continue
      }
      if (ev.type === "message_delta") {
        if (sawStop) throw new Error("上游在结束标记之后继续输出")
        if (typeof ev.delta?.stop_reason === "string") stopReason = ev.delta.stop_reason
        if ("usage" in ev) deltaUsage = ev.usage
        continue
      }
      if (ev.type === "message_stop") {
        sawStop = true
      }
    }

    if (!started) {
      throw new Error("上游没有返回任何数据")
    }
    if (!sawStop || !stopReason) {
      throw new Error("上游流在结束标记之前中断")
    }
    const normalizedUsage = normalizeAnthropicUsage(startUsage, deltaUsage)
    const rawUsage = normalizedUsage ? normalizedUsage.rawUsage : (deltaUsage === null ? null : undefined)
    if (blockedTool || (textOnly && !["end_turn", "stop_sequence", "max_tokens"].includes(stopReason))) {
      const code = blockedTool ? "text_only_tool_call" : "text_only_finish"
      await settleOnce({ outcome: "incomplete", rawUsage, reason: code })
      yield {
        type: "response.failed",
        response: { id: responseId, object: "response", status: "failed", model, output: [], error: { code, message: "文本提案未正常完成。" } },
      }
      return
    }

    if (stopReason === "refusal") {
      await settleOnce({ outcome: "incomplete", rawUsage, reason: "content_filter" })
      yield {
        type: "response.failed",
        response: { id: responseId, object: "response", status: "failed", model, output: [], error: { code: "content_filter", message: "模型服务已拦截或拒绝本次响应（content_filter）。" } },
      }
      return
    }

    let outcome: "completed" | "incomplete"
    if (stopReason === "max_tokens") outcome = "incomplete"
    else if (["end_turn", "tool_use", "stop_sequence", "pause_turn"].includes(stopReason)) outcome = "completed"
    else throw new Error(`上游返回非正常结束原因: ${stopReason}`)

    yield* closeReasoning()
    yield* closeMessage()

    if (outcome === "incomplete") {
      const truncatedCall = calls.find((call) => isTruncatedToolCall(call.name, call.args || call.seedArgs))
      if (truncatedCall) {
        const toolName = safeError(truncatedCall.name.trim() || "unknown").slice(0, 128)
        await settleOnce({ outcome: "incomplete", rawUsage, reason: "truncated_tool_arguments" })
        yield {
          type: "response.failed",
          response: {
            id: responseId,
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
      for (const call of calls) {
        const rawArgs = call.args || call.seedArgs
        const item = !call.custom
          ? { type: "function_call", id: call.id, call_id: call.call_id, name: call.name, arguments: rawArgs, status: "incomplete" }
          : { type: "custom_tool_call", id: call.id, call_id: call.call_id, name: call.name, input: rawArgs, status: "incomplete" }
        output[call.idx] = item
      }
    } else {
      const malformedCall = calls.find((call) => !call.custom && !isValidJsonObjectString(call.args || call.seedArgs))
      if (malformedCall) {
        await settleOnce({ outcome: "incomplete", rawUsage, reason: "malformed_tool_arguments" })
        yield {
          type: "response.failed",
          response: { id: responseId, object: "response", status: "failed", model, output: [], error: { code: "server_error", message: `模型返回的工具调用（${malformedCall.name || "unknown"}）参数不是合法 JSON，可重试。` } },
        }
        return
      }
      for (const call of calls) {
        const rawArgs = call.args || call.seedArgs
        if (!call.custom) {
          const finalArgs = rawArgs.trim() ? rawArgs : "{}"
          const item = { type: "function_call", id: call.id, call_id: call.call_id, name: call.name, arguments: finalArgs, status: "completed" }
          output[call.idx] = item
          yield { type: "response.function_call_arguments.done", item_id: call.id, output_index: call.idx, arguments: finalArgs }
          yield { type: "response.output_item.done", output_index: call.idx, item }
        } else {
          const finalInput = unwrapCustomInput(rawArgs)
          const item = { type: "custom_tool_call", id: call.id, call_id: call.call_id, name: call.name, input: finalInput, status: "completed" }
          output[call.idx] = item
          yield { type: "response.custom_tool_call_input.done", item_id: call.id, output_index: call.idx, input: finalInput }
          yield { type: "response.output_item.done", output_index: call.idx, item }
        }
      }
    }

    await settleOnce({ outcome, rawUsage })

    const responseUsage = normalizedUsage
      ? {
          input_tokens: normalizedUsage.inputTokens,
          output_tokens: normalizedUsage.outputTokens,
          total_tokens: normalizedUsage.totalTokens,
          input_tokens_details: { cached_tokens: normalizedUsage.cachedTokens },
        }
      : undefined

    if (outcome === "incomplete") {
      yield {
        type: "response.incomplete",
        response: {
          id: responseId,
          object: "response",
          status: "incomplete",
          model,
          incomplete_details: { reason: "max_output_tokens" },
          output,
          ...(responseUsage ? { usage: responseUsage } : {}),
        },
      }
    } else {
      yield {
        type: "response.completed",
        response: {
          id: responseId,
          object: "response",
          status: "completed",
          model,
          output,
          ...(responseUsage ? { usage: responseUsage } : {}),
        },
      }
    }
  } catch (err) {
    let rawMsg = err instanceof Error ? err.message : String(err)
    try { await settleOnce({ outcome: "unknown", reason: "upstream_stream_failed" }) } catch { rawMsg = "实验预算结算失败，已停止新增实验请求。" }
    yield {
      type: "response.failed",
      response: {
        id: responseId,
        object: "response",
        status: "failed",
        model,
        error: { code: failureCode, message: safeError(rawMsg) },
        output: output.filter(Boolean),
      },
    }
  } finally {
    if (!settled) await settleOnce({ outcome: "unknown", reason: "stream_abandoned" })
  }
}
