// 同输入参考比较；不签发包外资格、内部样本来源或识别认证。
import { arFParserImplementation, parseArFResult } from "../../../packages/contract/src/arci"
import type { ArFResult } from "../../../packages/contract/src/arci"

export const AR_F_COMPARISON_TOLERANCE = Object.freeze({ abs: 1e-10, rel: 1e-8 })
type Status = "matched" | "mismatched" | "unknown"
export type ArFComparison = { status: Status; checks: { name: string; status: Status; expected: unknown; observed: unknown }[]; tolerance: { abs: number; rel: number } }
const geometry = (v: ArFResult) => v.confidenceSet.intervals.map(i => [i.lower === null, i.upper === null, i.lowerClosed, i.upperClosed, i.lower !== null && i.lower === i.upper])

export function compareArFResults(candidate: unknown, reference: unknown): ArFComparison {
  const observed = parseArFResult(candidate), expected = parseArFResult(reference), checks: ArFComparison["checks"] = []
  const add = (name: string, expected: unknown, observed: unknown, same: boolean) => checks.push({ name, expected, observed, status: same ? "matched" : "mismatched" })
  for (const key of ["nobs", "alpha", "dfn", "dfd"] as const) add(key, expected[key], observed[key], expected[key] === observed[key])
  const a = geometry(observed), b = geometry(expected), sameShape = JSON.stringify(a) === JSON.stringify(b)
  add("confidence_set_geometry", b, a, sameShape)
  const { abs, rel } = AR_F_COMPARISON_TOLERANCE
  const finiteMatch = sameShape && expected.confidenceSet.intervals.every((interval, index) => (["lower", "upper"] as const).every(key => {
    const actual = observed.confidenceSet.intervals[index]![key], wanted = interval[key]
    return wanted === null ? actual === null : actual !== null && Math.abs(actual - wanted) <= Math.max(abs, rel * Math.abs(wanted))
  }))
  add("confidence_set_endpoints", expected.confidenceSet, observed.confidenceSet, finiteMatch)
  return { status: checks.every(c => c.status === "matched") ? "matched" : "mismatched", checks, tolerance: { ...AR_F_COMPARISON_TOLERANCE } }
}

export function arFComparisonImplementation() {
  return [AR_F_COMPARISON_TOLERANCE, geometry.toString(), compareArFResults.toString(), arFParserImplementation()]
}
