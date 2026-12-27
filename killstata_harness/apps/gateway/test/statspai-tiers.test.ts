import { describe, expect, test } from "bun:test"
import {
  classifyStatspaiCalls,
  loadStatspaiAgentCards,
  loadStatspaiCatalog,
  loadUnifiedMethodCatalog,
  STATSPAI_CATEGORY_LABELS,
  translateStatspaiViolations,
} from "../src/statspai-tiers"

describe("statspai-tiers 分类与违背诊断翻译", () => {
  const catalog = loadStatspaiCatalog()

  test("目录可正常加载且包含现代 DID 方法与注册表", () => {
    expect(catalog).not.toBeNull()
    expect(catalog!.statspaiVersion).toBe("1.62.0")
    expect(catalog!.methods.length).toBeGreaterThanOrEqual(5)
    expect(Object.keys(catalog!.registry).length).toBeGreaterThan(1000)
  })

  test("第①档已准入方法及其伴随函数 aggte 判为 tier 1 且无未核验项", () => {
    const res = classifyStatspaiCalls(
      [
        { name: "callaway_santanna", line: 10 },
        { name: "aggte", line: 11 },
      ],
      [],
      catalog,
    )
    expect(res.maxTier).toBe(1)
    expect(res.functions).toEqual(["callaway_santanna", "aggte"])
    expect(res.unverified).toEqual([])
  })

  test("上游 certified 但未准入的方法判为 tier 2", () => {
    const res = classifyStatspaiCalls([{ name: "regress", line: 5 }], [], catalog)
    expect(res.maxTier).toBe(2)
    expect(res.functions).toEqual(["regress"])
    expect(res.unverified).toEqual([])
  })

  test("上游 validated / api_stable / experimental 判为 tier 3 并记入 unverified", () => {
    const res = classifyStatspaiCalls([{ name: "did_multiplegt_dyn", line: 8 }], [], catalog)
    expect(res.maxTier).toBe(3)
    expect(res.functions).toEqual(["did_multiplegt_dyn"])
    expect(res.unverified).toEqual(["did_multiplegt_dyn"])
  })

  test("output/utils 等豁免类别（如 regtable）与显式只读白名单（如 mpdta）判为 tier 0，未登记公开/私有函数一律 fail-closed 判为 tier 3", () => {
    const res = classifyStatspaiCalls(
      [
        { name: "regtable", line: 12 },
        { name: "mpdta", line: 3 },
      ],
      [],
      catalog,
    )
    expect(res.maxTier).toBe(0)
    expect(res.functions).toEqual([])
    expect(res.helpers).toEqual(["regtable", "mpdta"])

    for (const unreg of ["causal", "bayesian_synth", "_internal_estimator"]) {
      const blocked = classifyStatspaiCalls([{ name: unreg, line: 15 }], [], catalog)
      expect(blocked.maxTier).toBe(3)
      expect(blocked.functions).toEqual([unreg])
      expect(blocked.unverified).toEqual([unreg])
      expect(blocked.helpers).toEqual([])
    }
  })

  test("任何动态调用（getattr/importlib 等）强制降为 tier 3", () => {
    const res = classifyStatspaiCalls(
      [{ name: "callaway_santanna", line: 10 }],
      [{ line: 12, reason: "getattr 访问 statspai 成员" }],
      catalog,
    )
    expect(res.maxTier).toBe(3)
    expect(res.unverified).toContain("getattr 访问 statspai 成员")
  })

  test("目录缺失时 fail-closed 降为 tier 3", () => {
    const res = classifyStatspaiCalls([{ name: "callaway_santanna", line: 1 }], [], null)
    expect(res.maxTier).toBe(3)
    expect(res.unverified).toEqual(["callaway_santanna"])
  })

  test("违背诊断仅按 test 字段匹配中文模板，kind 不得命中且未知 test 忽略", () => {
    const templates = {
      pretrend: "处理前平行趋势联合检验显著（p < 0.10），建议补充 HonestDiD。",
      few_clusters: "聚类数少于 30，建议用 wild bootstrap。",
      assumption: "如果误用 kind 匹配就会错误命中这一条。",
    }
    const notes = translateStatspaiViolations(
      [
        { kind: "assumption", test: "unknown_rule_xyz" }, // kind 在 templates 里但 test 不在 -> 必须不命中
        { kind: "assumption", test: "pretrend", value: 0.02 },
        { kind: "inference", test: "few_clusters", value: 12 },
        { kind: "assumption", test: "pretrend", value: 0.01 }, // 重复去重
      ],
      templates,
    )
    expect(notes).toEqual([
      "处理前平行趋势联合检验显著（p < 0.10），建议补充 HonestDiD。",
      "聚类数少于 30，建议用 wild bootstrap。",
    ])
  })

  test("loadStatspaiAgentCards 与 loadUnifiedMethodCatalog 加载全量 1,063 方法并应用 overlapPreferred 自研优先映射", () => {
    const cards = loadStatspaiAgentCards()
    expect(cards.length).toBeGreaterThanOrEqual(1063)
    expect(Object.keys(STATSPAI_CATEGORY_LABELS).length).toBe(52)

    const unified = loadUnifiedMethodCatalog({ catalog, cards })
    expect(unified.length).toBeGreaterThanOrEqual(1063)

    const cs = unified.find((m) => m.fn === "callaway_santanna")
    expect(cs?.tier).toBe(1)
    expect(cs?.familyLabel).toBe("现代交错 DID")
    expect(cs?.signature).toContain("callaway_santanna(")

    const reg = unified.find((m) => m.fn === "regress")
    expect(reg?.preferredImpl).toBe("killstata_econometrics_engine.research.fit_ols")
    const feols = unified.find((m) => m.fn === "feols")
    expect(feols?.preferredImpl).toBe("killstata_econometrics_engine.research.fit_fe")
    const cox = unified.find((m) => m.fn === "cox")
    expect(cox).toBeDefined()
    expect(cox?.familyLabel).toBe("生存与持续期分析")
    expect(cox?.preferredImpl).toBe("statspai.cox")
  })
})
