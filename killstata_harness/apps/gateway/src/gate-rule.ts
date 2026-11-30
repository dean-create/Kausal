// 交付闸门的判断规则：确定、保守、不联网。Gateway 与 Stop Hook 脚本共用这一份，避免两处判断不一致。
// 只在“看起来是在报告估计结果”时返回 true：
//   1) Markdown 表格，表头含系数/标准误/coef/std err/p 值等列，且表中至少有一行含数字；
//   2) 带星号的估计值，如 0.123*** （前面不能是 *，避免把 **加粗的数字** 误判）。
// 仅仅提到“系数”“标准误”这些词、没有表格或星号，不触发。
const HEADER_WORDS = /系数|标准误|标准差|估计值|coef|std\.?\s?err|se\b|t\s?值|t-?stat|p\s?值|p-?value|p>\s?\|?t\|?|置信区间|conf\.?\s?int/i
const STARRED = /(?<![*\w.])-?\d*\.\d+\s?\*{1,3}(?![*\w])/

const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim())
const isSeparator = (line: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes("-")

export function looksLikeRegressionResult(text: string | null | undefined): boolean {
  if (!text) return false
  if (STARRED.test(text)) return true
  const lines = text.split("\n")
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i]!.includes("|") || !isSeparator(lines[i + 1]!)) continue
    if (!cells(lines[i]!).some((c) => HEADER_WORDS.test(c))) continue
    for (let j = i + 2; j < lines.length && lines[j]!.includes("|"); j++) if (cells(lines[j]!).some((c) => /\d/.test(c))) return true
  }
  return false
}
