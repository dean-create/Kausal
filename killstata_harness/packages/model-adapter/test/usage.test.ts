import { describe, expect, test } from "bun:test"
import { parseReportedUsage } from "../src/usage"

describe("raw usage：统一严格解析", () => {
  test("120包含cache80/reason5，不重复加；总量可从完整input/output得到", () => {
    expect(parseReportedUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20, completion_tokens_details: { reasoning_tokens: 5 } })).toEqual({ input: 100, output: 20, total: 120, cachedInput: 80, reasoningOutput: 5 })
    expect(parseReportedUsage({ prompt_tokens: 10, completion_tokens: 2 })).toEqual({ input: 10, output: 2, total: 12, cachedInput: null, reasoningOutput: null })
    expect(parseReportedUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } })).toEqual({ input: 0, output: 0, total: 0, cachedInput: 0, reasoningOutput: null })
  })
  test("missing/partial、负数、非数字、非整数、溢出与矛盾total真的拒绝", () => {
    for (const raw of [undefined, null, [], {}, { prompt_tokens: 10 }, { completion_tokens: 2 }, { prompt_tokens: -1, completion_tokens: 0 }, { prompt_tokens: "10", completion_tokens: 2 }, { prompt_tokens: 1.5, completion_tokens: 2 }, { prompt_tokens: Infinity, completion_tokens: 2 }, { prompt_tokens: Number.MAX_SAFE_INTEGER, completion_tokens: 1 }, { prompt_tokens: 10, completion_tokens: 2, total_tokens: 99 }, { prompt_tokens: 10, completion_tokens: 2, total_tokens: null }]) expect(parseReportedUsage(raw)).toBeUndefined()
  })
  test("缓存多种字段必须一致且不超过input，reasoning不超过output", () => {
    const base = { prompt_tokens: 100, completion_tokens: 20 }
    expect(parseReportedUsage({ ...base, prompt_tokens_details: { cached_tokens: 80 } })!.cachedInput).toBe(80)
    expect(parseReportedUsage({ ...base, cached_tokens: 80 })!.cachedInput).toBe(80)
    for (const extra of [{ prompt_cache_hit_tokens: 101 }, { prompt_cache_hit_tokens: -1 }, { prompt_cache_hit_tokens: 80, prompt_tokens_details: { cached_tokens: 70 } }, { prompt_tokens_details: "bad" }, { completion_tokens_details: { reasoning_tokens: 21 } }, { completion_tokens_details: { reasoning_tokens: "5" } }]) expect(parseReportedUsage({ ...base, ...extra })).toBeUndefined()
  })
})
