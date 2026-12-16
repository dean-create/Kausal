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
export type TranslateOptions = { model?: string; imageInput?: boolean; maxTokensField?: "max_tokens" | "max_completion_tokens"; maxOutputTokens?: number | null; extraBody?: Record<string, unknown>; reasoningEffort?: ReasoningEffort | null; reasoningDialect?: ReasoningDialect }
const imageUrl = (c: any): string => (typeof c.image_url === "string" ? c.image_url : c.image_url?.url ?? "")
const customParams = { type: "object", properties: { input: { type: "string", description: "工具的完整文本输入，按工具说明的格式书写" } }, required: ["input"], additionalProperties: false }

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
    if (activeTurn && pending.reasoning && pending.calls.length > 0 && opts.reasoningEffort !== "off" && opts.reasoningDialect !== "none") m.reasoning_content = pending.reasoning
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
      chat.reasoning_effort = effort === "off" ? "none" : effort
    }
  }
  if (opts.extraBody) Object.assign(chat, opts.extraBody)
  return { chat, droppedTools: dropped, customTools }
}
