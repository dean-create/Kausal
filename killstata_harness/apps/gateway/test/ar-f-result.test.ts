import { expect, test } from "bun:test"
import * as contract from "../../../packages/contract/src/arci"
const c = contract as any, interval = (lower: number | null, upper: number | null) => ({ lower, upper, lowerClosed: lower !== null, upperClosed: upper !== null })
const result = (intervals: unknown[] = [interval(-3.389335720865065, .7322548454408885)]) => ({ schema: "killstata_ar_f_result", version: 1, nobs: 1000, alpha: .05, dfn: 1, dfd: 997, confidenceSet: { intervals } })
const message = "AR-F结果声明无效。"
test("AR-F同一数值声明保留完整置信集合和原始精度，不提升来源", () => {
  expect(typeof c.parseArFResult).toBe("function")
  for (const parts of [[], [interval(null,null)], [interval(1,2)], [interval(null,0),interval(2,null)], [interval(null,1)], [interval(1,null)], [interval(1,1)]]) {
    const value = result(parts), parsed = c.parseArFResult(value)
    expect(parsed).toEqual(value); expect(parsed).not.toHaveProperty("provenanceVerified")
    expect(c.parseArFResultText(JSON.stringify(value))).toEqual(value)
  }
})
test("坏计数、拓扑、额外资格与非有限端点真正拒绝", () => {
  const base = result(), invalid = [null, [], { ...base, nobs: true }, { ...base, nobs: 3 }, { ...base, nobs: Number.MAX_SAFE_INTEGER + 1 }, { ...base, alpha: .1 }, { ...base, dfn: 2 }, { ...base, dfd: 998 }, { ...base, passed: true }, { ...base, provenance_verified: true }, { ...base, confidenceSet: { intervals: [], known: true } },
    ...[[interval(2,1)], [interval(null,1),interval(1,null)], [interval(0,1),interval(2,3)], [interval(null,0),interval(2,null),interval(3,4)], [{...interval(null,1),lowerClosed:true}], [{...interval(0,1),upperClosed:false}], [interval(NaN,1)], [interval(0,Infinity)], [{...interval(0,1),lower:false}]].map(parts=>result(parts))]
  for (const value of invalid) expect(()=>c.parseArFResult(value)).toThrow(message)
  expect(c.parseArFResult({...base,version:1e0,nobs:1000.0})).toEqual(base)
})
test("JSON原始文本拒重复/转义重复键、UTF16坏值、过大输入，1MiB边界接受", () => {
  expect(typeof c.parseArFResultText).toBe("function")
  const raw = JSON.stringify(result()), duplicate = raw.slice(0,-1)+',"alpha":0.05}'
  for (const value of [duplicate, raw.slice(0,-1)+',"alph\\u0061":0.05}', raw.replace('"lowerClosed":true','"lowerClosed":true,"lowerClosed":true'), raw.replace('"nobs":1000','"nobs":1e999'), raw.replace('"alpha":0.05','"alpha":NaN'), raw.replace('killstata_ar_f_result','\ud800'), raw+' '.repeat(1024*1024-raw.length+1), '\ufeff'+raw]) expect(()=>c.parseArFResultText(value)).toThrow(message)
  expect(c.parseArFResultText(raw+' '.repeat(1024*1024-raw.length))).toEqual(result())
})

test("整数端点不能经float64有损转换把逆序或区间伪装成单点", () => {
  const base = JSON.stringify(result([interval(0,1)]))
  for (const [lower,upper] of [["9007199254740993","9007199254740992"],["9007199254740992","9007199254740993"]]) {
    const raw = base.replace('"lower":0', '"lower":'+lower).replace('"upper":1', '"upper":'+upper)
    expect(()=>c.parseArFResultText(raw)).toThrow(message)
  }
  const exact = result([interval(1e20,1e20)])
  expect(c.parseArFResultText(JSON.stringify(exact))).toEqual(exact)
  expect(c.parseArFResultText(JSON.stringify(result([interval(1e100,1e100)])))).toEqual(result([interval(1e100,1e100)]))
})
