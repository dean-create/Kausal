// Responses 请求 → Chat Completions 请求。
export type ChatMessage =
  | { role: "system" | "user"; content: string | unknown[] }
  | { role: "assistant"; content: string | null; reasoning_content?: string; tool_calls?: unknown[] }
  | { role: "tool"; tool_call_id: string; content: string }

export class AdapterRequestError extends Error {}

const textOf = (content: any): string =>
  typeof content === "string" ? content : (content ?? []).map((c: any) => c.text ?? "").join("")

export type ReasoningEffort = import("../../contract/src").ReasoningEffort
export type ReasoningDialect = import("../../contract/src").ReasoningDialect
export type TranslateOptions = { model?: string; imageInput?: boolean; maxTokensField?: "max_tokens" | "max_completion_tokens"; maxOutputTokens?: number | null; contextWindow?: number | null; extraBody?: Record<string, unknown>; reasoningEffort?: ReasoningEffort | null; reasoningDialect?: ReasoningDialect }
const imageUrl = (c: any): string => (typeof c.image_url === "string" ? c.image_url : c.image_url?.url ?? "")
const customParams = { type: "object", properties: { input: { type: "string", description: "工具的完整文本输入，按工具说明的格式书写" } }, required: ["input"], additionalProperties: false }

export const MIN_FITTED_OUTPUT_TOKENS = 256
const IMAGE_TOKEN_ESTIMATE = 1600
// MiniMax M4 / M3.1 系列在官方 API 强制要求自适应思考，发送 thinking.type="disabled" 或 reasoning_effort="none" 会返回 400 (2013)。
const ADAPTIVE_THINKING_REQUIRED_MODEL_RE = /(?:^|\/)minimax-m(?:4|3\.1)(?:$|[-_])/i
export function requiresAdaptiveThinking(modelId: unknown): boolean {
  return typeof modelId === "string" && ADAPTIVE_THINKING_REQUIRED_MODEL_RE.test(modelId.trim())
}

function estimateTextTokens(text: unknown): number {
  if (typeof text !== "string" || !text) return 0
  let ascii = 0
  let nonAscii = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x7f) ascii++
    else nonAscii++
  }
  return Math.ceil(ascii / 3.5 + nonAscii * 1.3)
}

function estimateUnknownTokens(value: unknown, depth = 0): number {
  if (value == null || depth > 32) return 0
  if (typeof value === "string") return estimateTextTokens(value)
  if (typeof value === "number" || typeof value === "boolean") return 2
  if (Array.isArray(value)) {
    let sum = 2
    for (const item of value) sum += estimateUnknownTokens(item, depth + 1)
    return sum
  }
  if (typeof value === "object") {
    let sum = 2
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue
      sum += estimateTextTokens(k) + 1 + estimateUnknownTokens(v, depth + 1)
    }
    return sum
  }
  return 0
}

function estimateContentTokens(content: unknown, depth = 0): number {
  if (depth > 16) return 0
  if (typeof content === "string") return estimateTextTokens(content)
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const part of content) {
    if (typeof part === "string") { total += estimateTextTokens(part); continue }
    if (!part || typeof part !== "object") continue
    const t = (part as any).type
    if (t === "image_url" || t === "image") total += IMAGE_TOKEN_ESTIMATE
    else if (t === "text") total += estimateTextTokens((part as any).text)
    else if (t === "thinking") total += estimateTextTokens((part as any).thinking)
    else if (t === "tool_use") total += 12 + estimateTextTokens((part as any).name) + estimateUnknownTokens((part as any).input)
    else if (t === "tool_result") total += 8 + estimateContentTokens((part as any).content, depth + 1)
    else total += estimateUnknownTokens(part, depth + 1)
  }
  return total
}

/** 估算已转换 OpenAI/Anthropic 请求体的输入 token 数（图片按固定预算计，跳过 Anthropic thinking 签名）。 */
export function estimateChatInputTokens(chat: Record<string, any>): number {
  if (!chat || typeof chat !== "object") return 0
  let total = 0
  if (typeof chat.system === "string") {
    total += estimateTextTokens(chat.system) + 4
  } else if (Array.isArray(chat.system)) {
    for (const block of chat.system) {
      if (typeof block?.text === "string") total += estimateTextTokens(block.text) + 2
    }
  }
  if (Array.isArray(chat.messages)) {
    for (const msg of chat.messages) {
      if (!msg || typeof msg !== "object") continue
      total += 4
      total += estimateContentTokens(msg.content)
      if (typeof msg.reasoning_content === "string") total += estimateTextTokens(msg.reasoning_content)
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          total += 12 + estimateTextTokens(tc?.function?.name) + estimateTextTokens(tc?.function?.arguments)
        }
      }
    }
  }
  if (Array.isArray(chat.tools)) {
    for (const tool of chat.tools) {
      if (!tool || typeof tool !== "object") continue
      total += 16
      if (tool.function && typeof tool.function === "object") {
        total += estimateTextTokens(tool.function.name) + estimateTextTokens(tool.function.description) + estimateUnknownTokens(tool.function.parameters)
      } else {
        total += estimateTextTokens(tool.name) + estimateTextTokens(tool.description) + estimateUnknownTokens(tool.input_schema)
      }
    }
  }
  return total
}

/** 窗口已知且非实验锁定时，当估算输入 + 输出上限超出上下文窗口，动态压低输出上限至剩余窗口（保底 >=1 且永不高于请求上限）。 */
export function fitOutputTokenCap(
  requestedCap: number,
  estimatedInputTokens: number,
  contextWindow: number | null | undefined,
): number {
  if (
    !Number.isSafeInteger(requestedCap) || requestedCap <= 0
    || typeof contextWindow !== "number" || !Number.isSafeInteger(contextWindow) || contextWindow <= 0
  ) {
    return requestedCap
  }
  const inputTokens = Number.isFinite(estimatedInputTokens) && estimatedInputTokens > 0
    ? Math.ceil(estimatedInputTokens)
    : 0
  if (inputTokens + requestedCap <= contextWindow) return requestedCap
  const remaining = contextWindow - inputTokens
  const safeFloor = Math.min(requestedCap, MIN_FITTED_OUTPUT_TOKENS, Math.max(1, Math.floor(contextWindow / 8)))
  if (remaining <= safeFloor) return safeFloor
  return Math.min(requestedCap, remaining)
}

function sanitizeFunctionArguments(raw: unknown): string {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    try { return JSON.stringify(raw) } catch { return "{}" }
  }
  if (typeof raw !== "string") return "{}"
  const trimmed = raw.trim()
  if (!trimmed) return "{}"
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return trimmed
    return JSON.stringify({ _raw: parsed })
  } catch {
    return JSON.stringify({ _malformed_arguments: trimmed.slice(0, 4096) })
  }
}

export function toChatRequest(body: any, opts: TranslateOptions = {}) {
  const imageInput = opts.imageInput ?? true
  const messages: ChatMessage[] = []
  const requireImages = (where: string) => { if (!imageInput) throw new AdapterRequestError(`当前模型不支持图片输入（${where}）；请换用支持图片的模型，或不要附带图片`) }
  const parts = (content: any): string | unknown[] => {
    const list: any[] = typeof content === "string" ? [{ type: "input_text", text: content }] : content ?? []
    if (!list.some((c) => c.type === "input_image")) return textOf(list)
    requireImages("用户消息")
    return list.map((c) => c.type === "input_image" ? { type: "image_url", image_url: { url: imageUrl(c) } } : { type: "text", text: c.text ?? "" })
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new AdapterRequestError("请求体必须是 JSON 对象")
  if (body.input !== undefined && !Array.isArray(body.input)) throw new AdapterRequestError("input 必须是数组")
  if (body.tools !== undefined && !Array.isArray(body.tools)) throw new AdapterRequestError("tools 必须是数组")
  if (typeof body.instructions === "string" && body.instructions) messages.push({ role: "system", content: body.instructions })

  const items: any[] = body?.input ?? []
  let lastUserInputIndex = -1
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (!it || typeof it !== "object") continue
    const t = it.type ?? (it.role ? "message" : undefined)
    if (t === "message" && it.role === "user") { lastUserInputIndex = i; break }
  }
  let activeTurn = lastUserInputIndex === -1

  const resolvedModel = opts.model ?? body.model
  const keepAdaptiveOnOff = opts.reasoningDialect === "openai-effort" && requiresAdaptiveThinking(resolvedModel)
  let pending: { reasoning: string; content: string; calls: any[] } | undefined
  // 工具结果里的图片：Chat 协议的 tool 消息只能是文本，图片要作为 user 消息送达。
  // 同一组并行调用的 tool 消息必须连续，所以图片消息先攒着，等这一组 tool 消息结束后再放出。
  const images: any[] = []
  const drainImages = () => { while (images.length) messages.push(images.shift()) }
  const flush = () => {
    if (!pending) return
    // 只有思考、没有正文也没有工具调用：DeepSeek 会以 400 拒绝这种消息，直接丢弃。
    // 纯文本答复及已完成历史轮次省略 reasoning_content，仅在当前活跃轮次包含工具调用且开启推理时附带。
    if (!pending.content && !pending.calls.length) { pending = undefined; return }
    const m: any = { role: "assistant", content: pending.content || null }
    if (activeTurn && pending.reasoning && pending.calls.length > 0 && (opts.reasoningEffort !== "off" || keepAdaptiveOnOff) && opts.reasoningDialect !== "none") m.reasoning_content = pending.reasoning
    if (pending.calls.length) m.tool_calls = pending.calls
    messages.push(m)
    pending = undefined
  }
  const open = () => (pending ??= { reasoning: "", content: "", calls: [] })

  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (!item || typeof item !== "object") throw new AdapterRequestError("输入项格式无效")
    const type = item.type ?? (item.role ? "message" : undefined)
    if (type !== "function_call_output" && type !== "custom_tool_call_output") drainImages()
    if (type === "reasoning") {
      const chunk = [...(item.content ?? []), ...(item.summary ?? [])].map((c: any) => c.text ?? "").join("")
      open().reasoning += chunk.replace(/ks-sig-v1:[^\s]+/g, "")
    } else if (type === "message" && item.role === "assistant") {
      open().content += textOf(item.content)
    } else if (type === "function_call") {
      const rawArgs = sanitizeFunctionArguments(item.arguments)
      open().calls.push({ id: item.call_id, type: "function", function: { name: item.name, arguments: rawArgs } })
    } else if (type === "custom_tool_call") {
      // 自由文本工具（如 apply_patch）在 Chat 协议里表示为单参数函数。
      open().calls.push({ id: item.call_id, type: "function", function: { name: item.name, arguments: JSON.stringify({ input: item.input ?? "" }) } })
    } else if (type === "function_call_output" || type === "custom_tool_call_output") {
      flush()
      const out = item.output
      if (Array.isArray(out) && out.some((c: any) => c.type === "input_image")) {
        // Chat 协议的 tool 消息只能是文本：文本放 tool 消息，图片随后以 user 消息送达，不丢弃。
        requireImages("工具结果")
        messages.push({ role: "tool", tool_call_id: item.call_id, content: textOf(out) || "（工具返回了图片，见下一条消息）" })
        images.push({ role: "user", content: parts(out) })
      } else messages.push({ role: "tool", tool_call_id: item.call_id, content: typeof out === "string" ? out : textOf(out) })
    } else if (type === "message" && (item.role === "user" || item.role === "developer" || item.role === "system")) {
      flush()
      messages.push({ role: item.role === "user" ? "user" : "system", content: item.role === "user" ? parts(item.content) : textOf(item.content) })
      if (i === lastUserInputIndex) activeTurn = true
    } else {
      throw new AdapterRequestError(`不支持的 Responses 输入项类型：${String(type)}`)
    }
  }
  flush()
  drainImages()

  const customTools = new Set<string>()
  const tools: unknown[] = []
  const dropped: string[] = []
  for (const t of body.tools ?? []) {
    if (t.type === "function") {
      if (!imageInput && t.name === "view_image") { dropped.push("view_image"); continue }
      tools.push({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.parameters ?? { type: "object", properties: {} } } })
    } else if (t.type === "custom") { customTools.add(t.name); tools.push({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: customParams } }) }
    else dropped.push(t.type)
  }

  const chat: any = { model: opts.model ?? body.model, messages, stream: true, stream_options: { include_usage: true } }
  if (tools.length) { chat.tools = tools; chat.tool_choice = body.tool_choice === "none" ? "none" : "auto" }
  const isPositiveSafeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0
  const explicitMax = isPositiveSafeInt(opts.maxOutputTokens) ? opts.maxOutputTokens : undefined
  const bodyMax = isPositiveSafeInt(body.max_output_tokens) ? body.max_output_tokens : undefined
  const cap = explicitMax ?? bodyMax
  if (cap !== undefined) chat[opts.maxTokensField ?? "max_tokens"] = cap
  const effort = opts.reasoningEffort
  const dialect = opts.reasoningDialect ?? "none"
  if (effort && dialect !== "none") {
    if (dialect === "deepseek") {
      if (effort === "off") chat.thinking = { type: "disabled" }
      else { chat.thinking = { type: "enabled" }; chat.reasoning_effort = effort }
    } else if (dialect === "dashscope") {
      chat.enable_thinking = effort !== "off"
    } else if (dialect === "thinking-toggle") {
      chat.thinking = { type: effort === "off" ? "disabled" : "enabled" }
    } else if (dialect === "openai-effort") {
      chat.reasoning_effort = effort === "off" ? (requiresAdaptiveThinking(chat.model) ? "low" : "none") : effort
    }
  }
  if (opts.extraBody) Object.assign(chat, opts.extraBody)
  if (isPositiveSafeInt(opts.contextWindow)) {
    const capFields = (["max_tokens", "max_completion_tokens"] as const).filter((k) => isPositiveSafeInt(chat[k]))
    if (capFields.length) {
      const estimatedInput = estimateChatInputTokens(chat)
      for (const k of capFields) chat[k] = fitOutputTokenCap(chat[k], estimatedInput, opts.contextWindow)
    }
  }
  return { chat, droppedTools: dropped, customTools }
}
