// 转换前的Provider报数。缺失不补0，细分属于input/output，不重复计入total。
export type ReportedUsage = { input: number; output: number; total: number; cachedInput: number | null; reasoningOutput: number | null }
const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const uint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const optional = (v: unknown): number | null | undefined => v == null ? null : uint(v) ? v : undefined

export function parseReportedUsage(raw: unknown): ReportedUsage | undefined {
  if (!obj(raw) || !uint(raw.prompt_tokens) || !uint(raw.completion_tokens)) return undefined
  const input = raw.prompt_tokens, output = raw.completion_tokens, total = input + output
  if (!uint(total) || raw.total_tokens !== undefined && (!uint(raw.total_tokens) || raw.total_tokens !== total)) return undefined
  for (const details of [raw.prompt_tokens_details, raw.completion_tokens_details]) if (details != null && !obj(details)) return undefined
  const caches = [raw.prompt_cache_hit_tokens, raw.prompt_tokens_details?.cached_tokens, raw.cached_tokens].map(optional)
  if (caches.some((n) => n === undefined || n !== null && n > input)) return undefined
  const present = caches.filter((n): n is number => n !== null && n !== undefined)
  if (present.some((n) => n !== present[0])) return undefined
  const cachedInput = present[0] ?? null, reasoningOutput = optional(raw.completion_tokens_details?.reasoning_tokens)
  const missed = optional(raw.prompt_cache_miss_tokens)
  if (reasoningOutput === undefined || reasoningOutput !== null && reasoningOutput > output || missed === undefined || missed !== null && (missed > input || cachedInput !== null && missed + cachedInput !== input)) return undefined
  return { input, output, total, cachedInput, reasoningOutput }
}
