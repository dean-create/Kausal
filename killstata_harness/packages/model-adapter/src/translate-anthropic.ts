import type { ReasoningDialect, ReasoningEffort } from "../../contract/src"
import { AdapterRequestError, estimateChatInputTokens, fitOutputTokenCap, requiresAdaptiveThinking } from "./translate"

const MAX_SIGNATURE_CACHE = 512
const SCOPED_SIG_PREFIX = "ks-sig-v1:"
type ScopedSignature = { sig: string; scope?: string }
const signatureById = new Map<string, ScopedSignature>()
const signatureByText = new Map<string, ScopedSignature>()

function setBounded(map: Map<string, ScopedSignature>, key: string, value: ScopedSignature) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > MAX_SIGNATURE_CACHE) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

export function encodeScopedSignature(signature: string, scope?: string): string {
  if (!signature || !scope) return signature
  return `${SCOPED_SIG_PREFIX}${scope}:${signature}`
}

function decodeScopedSignature(raw: string, currentScope?: string): string | undefined {
  if (!raw) return undefined
  if (!raw.startsWith(SCOPED_SIG_PREFIX)) return currentScope ? undefined : raw
  const rest = raw.slice(SCOPED_SIG_PREFIX.length)
  const sep = rest.indexOf(":")
  if (sep <= 0) return undefined
  const savedScope = rest.slice(0, sep)
  const sig = rest.slice(sep + 1)
  if (!sig || !currentScope || savedScope !== currentScope) return undefined
  return sig
}

export function rememberThinkingSignature(id: string | undefined, thinking: string, signature: string, scope?: string) {
  if (!signature || !thinking) return
  const entry: ScopedSignature = { sig: signature, ...(scope ? { scope } : {}) }
  if (id) setBounded(signatureById, id, entry)
  setBounded(signatureByText, thinking, entry)
}

function lookupThinkingSignature(id: unknown, thinking: string, currentScope?: string): string | undefined {
  const match = (entry: ScopedSignature | undefined) => {
    if (!entry) return undefined
    if (currentScope ? entry.scope !== currentScope : entry.scope !== undefined) return undefined
    return entry.sig
  }
  if (typeof id === "string" && id) {
    const byId = match(signatureById.get(id))
    if (byId) return byId
  }
  return thinking ? match(signatureByText.get(thinking)) : undefined
}

export function anthropicMessagesURL(baseURL: string): string {
  const clean = baseURL.trim().replace(/\/+$/, "")
  if (/\/messages$/i.test(clean)) return clean
  if (/\/v\d+(?:beta\d*)?$/i.test(clean)) return `${clean}/messages`
  return `${clean}/v1/messages`
}

export function anthropicModelsURL(baseURL: string): string {
  const clean = baseURL.trim().replace(/\/+$/, "").replace(/\/messages$/i, "")
  if (/\/models$/i.test(clean)) return clean
  if (/\/v\d+(?:beta\d*)?$/i.test(clean)) return `${clean}/models`
  return `${clean}/v1/models`
}

function imageUrlOf(c: any): string {
  if (typeof c?.image_url === "string") return c.image_url
  if (typeof c?.image_url?.url === "string") return c.image_url.url
  return ""
}

function toAnthropicImage(url: string) {
  const match = /^data:([^;]+);base64,(.+)$/i.exec(url)
  if (match) {
    const rawMedia = (match[1] || "image/png").toLowerCase()
    const media_type = rawMedia === "image/jpg" ? "image/jpeg" : rawMedia
    return { type: "image", source: { type: "base64", media_type, data: match[2] } }
  }
  return { type: "image", source: { type: "url", url } }
}

function extractTextParts(content: unknown): string[] {
  if (typeof content === "string") return content ? [content] : []
  if (!Array.isArray(content)) return []
  const out: string[] = []
  for (const part of content) {
    if (typeof part === "string") { if (part) out.push(part); continue }
    if (!part || typeof part !== "object") continue
    const t = (part as any).type
    if ((t === "input_text" || t === "output_text" || t === "reasoning_text" || t === "text") && typeof (part as any).text === "string" && (part as any).text) {
      out.push((part as any).text)
    }
  }
  return out
}

function safeToolInput(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>
  if (typeof raw !== "string" || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {}
  return {}
}

export type AnthropicTranslateOptions = {
  model?: string
  imageInput?: boolean
  extraBody?: Record<string, unknown>
  reasoningEffort?: ReasoningEffort | null
  reasoningDialect?: ReasoningDialect
  maxOutputTokens?: number | null
  contextWindow?: number | null
  defaultMaxTokens?: number
  signatureScope?: string
  disableCacheControl?: boolean
}

type AnthropicMessage = { role: "user" | "assistant"; content: any[] }

export function toAnthropicRequest(body: any, opts: AnthropicTranslateOptions = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new AdapterRequestError("请求体必须是 JSON 对象")
  if (body.input !== undefined && !Array.isArray(body.input)) throw new AdapterRequestError("input 必须是数组")
  if (body.tools !== undefined && !Array.isArray(body.tools)) throw new AdapterRequestError("tools 必须是数组")
  const system: Array<{ type: "text"; text: string; cache_control?: { type: "ephemeral" } }> = []
  if (typeof body?.instructions === "string" && body.instructions) {
    system.push({ type: "text", text: body.instructions })
  }

  const messages: AnthropicMessage[] = []
  let seenUserMessage = false
  let lastHumanUserIdx = -1
  let pendingAssistantBlocks: any[] = []

  const appendUserBlocks = (blocks: any[]) => {
    if (!blocks.length) return
    const prev = messages.at(-1)
    if (prev && prev.role === "user") prev.content.push(...blocks)
    else messages.push({ role: "user", content: blocks })
  }

  const flushAssistant = () => {
    // Thinking-only assistant turns (or thinking without valid signature) cannot be sent alone to Anthropic.
    const hasNonThinking = pendingAssistantBlocks.some((b) => b.type !== "thinking" && b.type !== "redacted_thinking")
    if (!hasNonThinking) {
      pendingAssistantBlocks = []
      return
    }
    const prev = messages.at(-1)
    if (prev && prev.role === "assistant") {
      prev.content.push(...pendingAssistantBlocks)
    } else {
      messages.push({ role: "assistant", content: pendingAssistantBlocks })
    }
    pendingAssistantBlocks = []
  }

  const resolvedModel = opts.model ?? body?.model
  const keepAdaptiveOnOff = requiresAdaptiveThinking(resolvedModel)

  for (const item of body?.input ?? []) {
    if (!item || typeof item !== "object") continue
    const itemType = item.type

    if (itemType === "reasoning") {
      if (opts.reasoningEffort === "off" && !keepAdaptiveOnOff) continue
      const thinking = extractTextParts(item.content).join("")
      const sig = typeof item.encrypted_content === "string" && item.encrypted_content
        ? decodeScopedSignature(item.encrypted_content, opts.signatureScope)
        : lookupThinkingSignature(item.id, thinking, opts.signatureScope)
      if (thinking && sig) {
        pendingAssistantBlocks.push({ type: "thinking", thinking, signature: sig })
      }
      continue
    }

    if (itemType === "function_call" || itemType === "custom_tool_call") {
      const input = itemType === "custom_tool_call"
        ? { input: typeof item.input === "string" ? item.input : "" }
        : safeToolInput(item.arguments)
      pendingAssistantBlocks.push({ type: "tool_use", id: item.call_id, name: item.name, input })
      continue
    }

    if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
      flushAssistant()
      let blockContent: string | any[]
      if (typeof item.output === "string") {
        blockContent = item.output
      } else if (Array.isArray(item.output)) {
        const parts: any[] = []
        for (const p of item.output) {
          if (!p || typeof p !== "object") continue
          if ((p.type === "input_text" || p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
            parts.push({ type: "text", text: p.text })
          } else if (p.type === "input_image") {
            if (opts.imageInput === false) throw new AdapterRequestError("当前模型不支持图片输入")
            const url = imageUrlOf(p)
            if (!url) throw new AdapterRequestError("图片地址无效")
            parts.push(toAnthropicImage(url))
          }
        }
        blockContent = parts.length ? parts : ""
      } else {
        blockContent = item.output == null ? "" : JSON.stringify(item.output)
      }
      appendUserBlocks([{ type: "tool_result", tool_use_id: item.call_id, content: blockContent }])
      continue
    }

    if (itemType === "message" || (!itemType && typeof item.role === "string")) {
      const role = item.role
      if (role === "system" || role === "developer") {
        const texts = extractTextParts(item.content)
        if (!seenUserMessage) {
          for (const text of texts) system.push({ type: "text", text })
        } else if (texts.length) {
          flushAssistant()
          appendUserBlocks([{ type: "text", text: `<system_update>\n${texts.join("\n")}\n</system_update>` }])
        }
        continue
      }
      if (role === "user") {
        seenUserMessage = true
        flushAssistant()
        const blocks: any[] = []
        if (typeof item.content === "string") {
          if (item.content) blocks.push({ type: "text", text: item.content })
        } else if (Array.isArray(item.content)) {
          for (const p of item.content) {
            if (typeof p === "string") { if (p) blocks.push({ type: "text", text: p }); continue }
            if (!p || typeof p !== "object") continue
            if ((p.type === "input_text" || p.type === "output_text" || p.type === "text") && typeof p.text === "string" && p.text) {
              blocks.push({ type: "text", text: p.text })
            } else if (p.type === "input_image") {
              if (opts.imageInput === false) throw new AdapterRequestError("当前模型不支持图片输入")
              const url = imageUrlOf(p)
              if (!url) throw new AdapterRequestError("图片地址无效")
              blocks.push(toAnthropicImage(url))
            }
          }
        }
        appendUserBlocks(blocks)
        if (blocks.length) lastHumanUserIdx = messages.length - 1
        continue
      }
      if (role === "assistant") {
        for (const text of extractTextParts(item.content)) {
          pendingAssistantBlocks.push({ type: "text", text })
        }
        continue
      }
    }

    throw new AdapterRequestError(`不支持的输入项类型: ${String(itemType ?? item.role)}`)
  }

  flushAssistant()

  const imageInput = opts.imageInput ?? true
  const tools: any[] = []
  const droppedTools: string[] = []
  const customTools = new Set<string>()
  for (const t of body?.tools ?? []) {
    if (!t || typeof t !== "object") continue
    if (t.type === "function") {
      if (!imageInput && t.name === "view_image") {
        droppedTools.push("view_image")
        continue
      }
      tools.push({
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        input_schema: t.parameters ?? { type: "object", properties: {} },
      })
    } else if (t.type === "custom") {
      customTools.add(t.name)
      tools.push({
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        input_schema: { type: "object", properties: { input: { type: "string" } }, required: ["input"] },
      })
    } else if (typeof t.type === "string") {
      droppedTools.push(t.type)
    }
  }

  const isPositiveSafeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0
  const explicitMax = isPositiveSafeInt(opts.maxOutputTokens) ? opts.maxOutputTokens : undefined
  const bodyMax = isPositiveSafeInt(body?.max_output_tokens) ? body.max_output_tokens : undefined
  const chat: any = {
    model: opts.model ?? body?.model,
    max_tokens: explicitMax ?? bodyMax ?? (opts.defaultMaxTokens ?? 8192),
    messages,
    stream: true,
  }
  if (system.length) chat.system = system
  if (tools.length) {
    chat.tools = tools
    chat.tool_choice = { type: body?.tool_choice === "none" ? "none" : "auto" }
  }

  if (!opts.disableCacheControl) {
    if (tools.length) tools[tools.length - 1].cache_control = { type: "ephemeral" }
    if (system.length) system[system.length - 1]!.cache_control = { type: "ephemeral" }
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]!
      if (msg.role !== "user" || !Array.isArray(msg.content)) continue
      for (let j = msg.content.length - 1; j >= 0; j--) {
        const block = msg.content[j]
        if (block && typeof block === "object" && block.type !== "thinking" && block.type !== "redacted_thinking") {
          block.cache_control = { type: "ephemeral" }
          break
        }
      }
      break
    }
  }

  const missingCurrentTurnThinking = messages.slice(lastHumanUserIdx + 1).some((m) =>
    m.role === "assistant"
    && Array.isArray(m.content)
    && m.content.some((b: any) => b?.type === "tool_use")
    && m.content[0]?.type !== "thinking"
    && m.content[0]?.type !== "redacted_thinking",
  )

  const effort = opts.reasoningEffort
  const dialect = opts.reasoningDialect ?? "none"
  const effectiveOff = effort === "off" && !keepAdaptiveOnOff
  if (effort && dialect !== "none" && !(!effectiveOff && missingCurrentTurnThinking)) {
    if (effectiveOff) {
      chat.thinking = { type: "disabled" }
    } else if (dialect === "dashscope" || dialect === "thinking-toggle") {
      chat.thinking = { type: "enabled" }
    } else if (dialect === "anthropic-adaptive" || dialect === "openai-effort") {
      const normalizedEffort = effort === "off" || effort === "minimal" ? "low" : effort
      chat.thinking = { type: "adaptive" }
      chat.output_config = { effort: normalizedEffort }
    } else {
      chat.thinking = { type: "enabled" }
      chat.output_config = { effort: effort === "off" || effort === "minimal" ? "low" : effort }
    }
  }

  if (opts.extraBody) Object.assign(chat, opts.extraBody)
  if (isPositiveSafeInt(opts.contextWindow) && isPositiveSafeInt(chat.max_tokens)) {
    chat.max_tokens = fitOutputTokenCap(chat.max_tokens, estimateChatInputTokens(chat), opts.contextWindow)
  }
  return { chat, droppedTools, customTools }
}
