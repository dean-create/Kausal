import { describe, expect, test } from "bun:test"
import { reconcileDeliveryProse } from "../src/worker"

describe("reconcileDeliveryProse", () => {
  test("passes when prose matches frozen nobs and significance", () => {
    const res = reconcileDeliveryProse(
      "基准回归样本量为 1,250，核心处理变量在 5% 水平上显著促进企业创新。",
      { nobs: 1250, terms: [{ name: "treat", p: 0.023 }] },
      [1250],
    )
    expect(res).toBeNull()
  })

  test("flags mismatched sample size", () => {
    const res = reconcileDeliveryProse(
      "本次回归有效观测数 N = 999，系数为正。",
      { nobs: 1250, terms: [{ name: "treat", p: 0.01 }] },
      [1250],
    )
    expect(res).toContain("999")
    expect(res).toContain("1250")
  })

  test("flags significance claim when all main terms have p >= 0.10", () => {
    const res = reconcileDeliveryProse(
      "政策实施后在 5% 水平上显著提升了地区绿色专利产出。",
      { nobs: 500, terms: [{ name: "const", p: 0.001 }, { name: "treat", p: 0.34 }] },
      [500],
    )
    expect(res).toContain("p 值均 >= 0.10")
  })

  test("does not false-flag negated significance phrasing", () => {
    const res = reconcileDeliveryProse(
      "结果显示政策并未显著提升专利产出，也不在 5% 水平上显著。",
      { nobs: 500, terms: [{ name: "treat", p: 0.42 }] },
      [500],
    )
    expect(res).toBeNull()
  })
})
