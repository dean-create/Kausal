/** 数值声明；严格schema通过不认证执行来源、实际样本或识别假设。 */
export type ArFInterval = { lower: number | null; upper: number | null; lowerClosed: boolean; upperClosed: boolean }
export type ArFResult = {
  schema: "killstata_ar_f_result"; version: 1; nobs: number; alpha: 0.05; dfn: 1; dfd: number
  confidenceSet: { intervals: ArFInterval[] }
}

export const AR_F_RESULT_MAX_BYTES = 1024 * 1024
const invalid = (): never => { throw new Error("AR-F结果声明无效。") }
function need(value: unknown): asserts value { if (!value) invalid() }
function fields(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  need(value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)))
}
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
/** 只核数值与规范集合，不从schema、nobs或调用者标志签发执行/样本认证。 */
export function parseArFResult(value: unknown): ArFResult {
  fields(value, ["schema", "version", "nobs", "alpha", "dfn", "dfd", "confidenceSet"])
  need(value.schema === "killstata_ar_f_result" && value.version === 1 && typeof value.nobs === "number" && Number.isSafeInteger(value.nobs) && value.nobs > 3 && value.alpha === .05 && value.dfn === 1 && value.dfd === value.nobs - 3)
  fields(value.confidenceSet, ["intervals"])
  const raw = value.confidenceSet.intervals
  need(Array.isArray(raw) && raw.length <= 2)
  const intervals: ArFInterval[] = raw.map(item => {
    fields(item, ["lower", "upper", "lowerClosed", "upperClosed"])
    const { lower, upper, lowerClosed, upperClosed } = item
    need((lower === null ? lowerClosed === false : finite(lower) && lowerClosed === true) && (upper === null ? upperClosed === false : finite(upper) && upperClosed === true))
    need(lower === null || upper === null || (lower as number) <= (upper as number))
    return { lower: lower as number | null, upper: upper as number | null, lowerClosed: lowerClosed as boolean, upperClosed: upperClosed as boolean }
  })
  if (intervals.length === 2) need(intervals[0]!.lower === null && finite(intervals[0]!.upper) && finite(intervals[1]!.lower) && intervals[1]!.upper === null && intervals[0]!.upper! < intervals[1]!.lower!)
  return { schema: "killstata_ar_f_result", version: 1, nobs: value.nobs as number, alpha: .05, dfn: 1, dfd: value.dfd as number, confidenceSet: { intervals } }
}
/** 原始JSON有界且无重复键；可在Node和浏览器共用，不执行包代码。 */
export function parseArFResultText(source: string): ArFResult {
  try {
    need(typeof source === "string" && source.length <= AR_F_RESULT_MAX_BYTES && new TextEncoder().encode(source).byteLength <= AR_F_RESULT_MAX_BYTES && !/[\ud800-\udfff]/u.test(source))
    const stack: (Set<string> | null)[] = []
    for (let i = 0; i < source.length; i++) {
      const char = source[i]
      if (char === '"') {
        const start = i
        for (i++; i < source.length && source[i] !== '"'; i++) if (source[i] === "\\") i++
        let next = i + 1; while (next < source.length && /\s/.test(source[next]!)) next++
        if (source[next] === ":") { const keys = stack.at(-1), key = JSON.parse(source.slice(start, i + 1)); need(keys && !keys.has(key)); keys.add(key) }
      } else if (char === "{" || char === "[") { stack.push(char === "{" ? new Set() : null); need(stack.length <= 64) }
      else if (char === "}" || char === "]") stack.pop()
      else if (char === "-" || char !== undefined && char >= "0" && char <= "9") {
        const start = i
        while (i + 1 < source.length && /[0-9eE+.-]/.test(source[i + 1]!)) i++
        const token = source.slice(start, i + 1)
        // 原始整数不能先被舍入，再改变置信集拓扑；浮点/指数按float64解释。
        if (/^-?(0|[1-9][0-9]*)$/.test(token)) { const number = Number(token); need(Number.isFinite(number) && BigInt(number) === BigInt(token)) }
      }
    }
    return parseArFResult(JSON.parse(source))
  } catch { return invalid() }
}

/** 包外核验收据绑定当前加载的解析逻辑，包括其闭包。 */
export function arFParserImplementation() {
  return [AR_F_RESULT_MAX_BYTES, invalid.toString(), need.toString(), fields.toString(), finite.toString(), parseArFResult.toString(), parseArFResultText.toString()]
}
