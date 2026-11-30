import { describe, expect, test } from "bun:test"
import { buildCatalog } from "../src/catalog"

const model = (extra: Record<string, unknown> = {}) => ({ id: "synthetic-catalog-model", contextWindow: null, ...extra }) as any
const wire = (models = [model()]) => JSON.parse(JSON.stringify(buildCatalog(models)))

describe("catalog声明与运行选择", () => {
  test("未知窗口显式null覆盖模板，缺省运行图片开关生成仅text", () => {
    const result = wire().models[0]
    expect(result.context_window).toBeNull()
    expect(result.max_context_window).toBeNull()
    expect(result.input_modalities).toEqual(["text"])
  })
  test("只有明确运行开关true暴露image，false仍为text", () => {
    expect(wire([model({ images: true })]).models[0].input_modalities).toEqual(["text", "image"])
    expect(wire([model({ images: false })]).models[0].input_modalities).toEqual(["text"])
  })
  test("合法正safe整数保留，精确model ID不会被替换或规范化", () => {
    for (const value of [1, 32768, Number.MAX_SAFE_INTEGER]) {
      const result = wire([model({ id: "Vendor/Model:v1", contextWindow: value })]).models[0]
      expect(result.slug).toBe("Vendor/Model:v1")
      expect(result.context_window).toBe(value)
      expect(result.max_context_window).toBe(value)
    }
    expect(wire([model({ id: "model-a" }), model({ id: "Model-A" })]).models.map((m: any) => m.slug)).toEqual(["model-a", "Model-A"])
  })
  test("空目录、空白/错误ID和重复slug确实拒绝", () => {
    expect(() => buildCatalog([])).toThrow()
    for (const id of ["", "  ", " model", "model ", null, 1, false]) expect(() => buildCatalog([model({ id })])).toThrow()
    expect(() => buildCatalog([model(), model()])).toThrow()
    for (const invalid of [null, undefined, {}]) expect(() => buildCatalog(invalid as any)).toThrow()
  })
  test("窗口只接受null或正safe整数，不把坏值转数字/默认容量", () => {
    for (const value of [undefined, 0, -1, 1.5, "32768", true, false, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, {}, []]) {
      expect(() => buildCatalog([model({ contextWindow: value })])).toThrow()
    }
  })
  test("运行图片开关拒绝null、字符串、数字与对象", () => {
    for (const value of [null, "true", "false", 0, 1, {}, []]) expect(() => buildCatalog([model({ images: value })])).toThrow()
  })
  test("保留原reasoning与搜索关闭行为，不修改调用者输入", () => {
    const input = model({ images: false, contextWindow: 32768 }), before = structuredClone(input)
    const result = buildCatalog([input]).models[0]!
    expect(input).toEqual(before)
    expect(result.default_reasoning_level).toBe("high")
    expect(result.supported_reasoning_levels.map((v: any) => v.effort)).toEqual(["low", "high"])
    expect(result.supports_search_tool).toBe(false)
  })
})
