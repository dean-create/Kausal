import {
  CONTEXT_WINDOW_PRESETS,
  type ContextWindowPreset,
  type ModelDeclaration,
  type ModelProtocol,
  type ReasoningEffort,
} from "../../../../packages/contract/src"
import type { ProviderView } from "../api"
import { tr } from "../prefs"

export const CONTEXT_PRESET_OPTIONS: readonly { value: ContextWindowPreset; label: string }[] = [
  { value: 262144, label: "256K" },
  { value: 524288, label: "512K" },
  { value: 1048576, label: "1M" },
]

export const PROTOCOL_LABELS: Record<ModelProtocol, string> = {
  "openai-completions": "OpenAI 兼容",
  "anthropic-messages": "Anthropic 兼容",
}

export const PROTOCOL_SHORT_LABELS: Record<ModelProtocol, string> = {
  "openai-completions": "OpenAI",
  "anthropic-messages": "Anthropic",
}

export const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  off: "关闭",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  max: "极高",
}

export const EFFORT_LABELS_EN: Record<ReasoningEffort, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  max: "Max",
}

export function effortLabel(effort: ReasoningEffort, lang: "zh" | "en" = "zh"): string {
  return lang === "en" ? EFFORT_LABELS_EN[effort] : EFFORT_LABELS[effort]
}

export const ALL_EFFORTS: readonly ReasoningEffort[] = ["off", "minimal", "low", "medium", "high", "max"]

export type ContextWindowOption = { value: number; label: string }
export type EffortOption = { value: ReasoningEffort | null; label: string }

/** 按模型实际声明的上下文上限动态生成合理档位（严格不超过 declared；未知上限时默认 256K / 512K / 1M）。 */
export function contextOptionsForModel(declared: number | null | undefined): ContextWindowOption[] {
  if (typeof declared !== "number" || !Number.isSafeInteger(declared) || declared <= 0) {
    return CONTEXT_PRESET_OPTIONS.map((o) => ({ value: o.value, label: o.label }))
  }
  const presets: number[] =
    declared >= 1_000_000
      ? [262144, 524288, 1048576]
      : declared >= 512_000
        ? [131072, 262144]
        : declared >= 256_000
          ? [131072]
          : declared >= 190_000
            ? [65536, 131072]
            : declared >= 128_000
              ? [65536]
              : declared >= 32_768
                ? [32768]
                : []
  const raw = [...presets.filter((v) => v <= declared), declared]
  const byLabel = new Map<string, number>()
  for (const v of raw) {
    const label = formatContextWindow(v) ?? String(v)
    byLabel.set(label, v)
  }
  return [...byLabel.entries()].map(([label, value]) => ({ value, label }))
}

/** 按模型适配列表解析默认或已记忆的上下文窗口值。 */
export function resolveDefaultContextForModel(declared: number | null | undefined, saved?: number): number {
  const options = contextOptionsForModel(declared)
  if (typeof saved === "number" && options.some((o) => o.value === saved)) return saved
  const underDefault = [...options].reverse().find((o) => o.value <= 524288)
  return (underDefault ?? options.at(-1))!.value
}

/** 按模型声明与厂商思考方言动态适配可选思考强度（与 Gateway resolveUpstreamExecution 保持一致）。 */
export function effortOptionsForModel(
  provider: Pick<ProviderView, "reasoningDialect" | "defaultProtocol"> | undefined,
  info: Pick<ModelDeclaration, "supportedEfforts" | "defaultEffort"> | undefined,
  lang: "zh" | "en" = "zh",
  protocol?: ModelProtocol,
): { supported: boolean; choices: EffortOption[]; defaultValue: ReasoningEffort | null } {
  const effectiveProto = protocol ?? provider?.defaultProtocol ?? "openai-completions"
  const dialect = provider?.reasoningDialect ?? (effectiveProto === "anthropic-messages" ? "anthropic-adaptive" : "none")
  if (dialect === "none") return { supported: false, choices: [], defaultValue: null }
  if (Array.isArray(info?.supportedEfforts) && info.supportedEfforts.length === 0) {
    return { supported: false, choices: [], defaultValue: null }
  }
  const declared = availableEffortsForModel({ reasoningDialect: dialect }, info)
  if (declared) {
    return {
      supported: true,
      choices: declared.map((e) => ({ value: e, label: effortLabel(e, lang) })),
      defaultValue: info?.defaultEffort ?? declared.at(-1) ?? null,
    }
  }
  const defLabel = tr(lang, "默认", "Default")
  if (dialect === "dashscope" || dialect === "thinking-toggle") {
    return {
      supported: true,
      choices: [
        { value: null, label: defLabel },
        { value: "off", label: tr(lang, "关闭", "Off") },
        { value: "high", label: tr(lang, "开启", "On") },
      ],
      defaultValue: null,
    }
  }
  const fallback: readonly ReasoningEffort[] =
    dialect === "deepseek"
      ? ["off", "low", "high", "max"]
      : dialect === "anthropic-adaptive"
        ? ["off", "low", "medium", "high", "max"]
        : ["off", "low", "medium", "high"]
  return {
    supported: true,
    choices: [{ value: null, label: defLabel }, ...fallback.map((e) => ({ value: e, label: effortLabel(e, lang) }))],
    defaultValue: null,
  }
}

export function availableEffortsForModel(
  provider: Pick<ProviderView, "reasoningDialect"> | undefined,
  info: Pick<ModelDeclaration, "supportedEfforts"> | undefined,
): ReasoningEffort[] | null {
  const list = info?.supportedEfforts
  if (!list || list.length === 0) return null
  if (provider?.reasoningDialect === "deepseek" && !list.includes("off")) {
    return ["off", ...list]
  }
  return [...list]
}

const MIN_DECLARED_FOR_PRESET: Record<ContextWindowPreset, number> = {
  262144: 256000,
  524288: 512000,
  1048576: 1000000,
}

export function isPresetOverDeclared(preset: ContextWindowPreset, declared: number | null | undefined): boolean {
  return typeof declared === "number" && Number.isSafeInteger(declared) && declared > 0 && declared < MIN_DECLARED_FOR_PRESET[preset]
}

export function effectiveContextWindow(limit: number | null | undefined, declared: number | null | undefined): number | null {
  if (typeof limit === "number" && typeof declared === "number") return Math.min(limit, declared)
  return limit ?? declared ?? null
}

export function pickAllowedPreset(preferred: ContextWindowPreset, declared: number | null | undefined): ContextWindowPreset | undefined {
  if (!isPresetOverDeclared(preferred, declared)) return preferred
  for (let i = CONTEXT_WINDOW_PRESETS.length - 1; i >= 0; i--) {
    const preset = CONTEXT_WINDOW_PRESETS[i]!
    if (!isPresetOverDeclared(preset, declared)) return preset
  }
  return undefined
}

export function pickModelDeclaration(
  m: Pick<ModelDeclaration, "contextWindow" | "images" | "maxOutputTokens" | "supportedEfforts" | "defaultEffort">,
): ModelDeclaration {
  return {
    contextWindow: m.contextWindow ?? null,
    images: m.images ?? null,
    ...(m.maxOutputTokens !== undefined ? { maxOutputTokens: m.maxOutputTokens } : {}),
    ...(m.supportedEfforts !== undefined ? { supportedEfforts: m.supportedEfforts } : {}),
    ...(m.defaultEffort !== undefined ? { defaultEffort: m.defaultEffort } : {}),
  }
}

export function formatContextWindow(n: number | null | undefined): string | null {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) return null
  if (n >= 1_000_000) {
    const m = n % 1_000_000 === 0 ? n / 1_000_000 : n % 131_072 === 0 ? n / 1_048_576 : n / 1_000_000
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`
  }
  if (n >= 1000) {
    const k = n % 1000 !== 0 && n % 1024 === 0 ? n / 1024 : Math.round(n / 1000)
    return `${k}K`
  }
  return String(n)
}
