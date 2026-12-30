// 任何可能含密钥或本机绝对路径的文本在对外之前都经过这里。
import { apiKeyFor, listAllProviders } from "./settings"
export function redact(text: string, extra: string[] = []) {
  const secrets = [...listAllProviders().map((p) => apiKeyFor(p).key), ...extra].filter((k): k is string => !!k && k.length >= 8)
  let out = text; for (const k of secrets) out = out.split(k).join("[已脱敏]")
  return out
    .replace(/\b(?:sk|key|ak)-[A-Za-z0-9_-]{12,}/g, "[已脱敏]")
    .replace(/\bgsk_[A-Za-z0-9_-]{12,}/g, "[已脱敏]")
    .replace(/((?:authorization|x-api-key)["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s"',}]+/gi, "$1[已脱敏]")
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[已脱敏]")
    .replace(/((?:https?|socks5h?):\/\/)[^\s/@"'<>]+@/gi, "$1***@")
    .replace(/([?&](?:token|api[_-]?key|key|password|passwd|secret|auth)=)[^\s&#"',}]+/gi, "$1[已脱敏]")
    .replace(/(^|[\s"'([=:,：（）「」『』【】、；，。])(?:\/(?:Users|home|private|var\/folders|tmp|root)\/[^\s"')\]};:,：（）「」『』【】、；，。]+|[A-Za-z]:\\(?:Users|Windows|Program Files|Temp|tmp)\\[^\s"')\]};:,：（）「」『』【】、；，。]+)/g, "$1[路径已脱敏]")
}
