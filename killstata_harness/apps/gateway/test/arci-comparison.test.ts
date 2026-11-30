import { expect, test } from "bun:test"
import { compareArFResults } from "../src/arci-comparison"

const interval = (lower: number | null, upper: number | null) => ({ lower, upper, lowerClosed: lower !== null, upperClosed: upper !== null })
const value = (intervals = [interval(-1, 1)], nobs = 8) => ({ schema: "killstata_ar_f_result", version: 1, nobs, alpha: .05, dfn: 1, dfd: nobs - 3, confidenceSet: { intervals } })
test("同输入比较完整AR-F置信集；空/全/两射线/点合法但彼此不等价", () => {
  const shapes = [[interval(-1, 1)], [], [interval(null, null)], [interval(null, -2), interval(2, null)], [interval(0, 0)]]
  for (const shape of shapes) expect(compareArFResults(value(shape), value(shape)).status).toBe("matched")
  expect(compareArFResults(value([interval(-1e-12, 1e-12)]), value([interval(0, 0)])).status).toBe("mismatched")
  expect(compareArFResults(value([]), value([interval(null, null)])).status).toBe("mismatched")
  expect(compareArFResults(value([interval(-2, 2)]), value([interval(null, -2), interval(2, null)])).status).toBe("mismatched")
})
test("只有有限端点使用固定容差，N/alpha/df保持精确且不改输入", () => {
  const reference = value(), raw = JSON.stringify(reference)
  expect(compareArFResults(value([interval(-1 + 1e-11, 1)]), reference).status).toBe("matched")
  expect(compareArFResults(value([interval(-.9, 1)]), reference).status).toBe("mismatched")
  expect(compareArFResults(value(undefined, 9), reference).status).toBe("mismatched")
  expect(() => compareArFResults({ ...reference, alpha: .05000000000001 }, reference)).toThrow()
  expect(() => compareArFResults({ ...reference, dfd: 4 }, reference)).toThrow()
  expect(JSON.stringify(reference)).toBe(raw)
})
