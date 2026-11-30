import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

async function api() {
  expect(existsSync(path.resolve(import.meta.dir, "../src/branch-comparison-model.ts")), "pure comparison module missing").toBe(true)
  return import("../src/branch-comparison-model")
}
async function fixture() {
  const index = JSON.parse(readFileSync(process.env.KILLSTATA_MANAGED_V2_TEST_FIXTURE ?? path.resolve(".cache/managed-v2-frozen-fixture.json"), "utf8"))
  const { readCompletedManagedRun } = await import(path.resolve("apps/gateway/src/managed-run.ts"))
  const receipt = readCompletedManagedRun(index.w, index.runId)
  expect(receipt.version).toBe(2)
  expect(receipt.observations.fit.physical_count).toBe(48)
  expect(receipt.resultRecord.coefficients.estimate).toEqual([2.5])
  const parent = { spec: receipt.spec, observations: receipt.observations, resultRecord: receipt.resultRecord }
  return { parent, child: structuredClone(parent) }
}

test("公开冻结v2实际回执同源匹配；JSON键序中性，说明文字不代替实际规格", async () => {
  const { compareResearchBranchRuns } = await api(), { parent, child } = await fixture()
  child.spec.execution.model = Object.fromEntries(Object.entries(child.spec.execution.model).reverse())
  const before = JSON.stringify([parent, child]), result = compareResearchBranchRuns(parent, child)
  expect(result.changes).toEqual([])
  expect(result.sample).toEqual({ status: "matched", parentPhysical: 48, childPhysical: 48, parentNobs: 48, childNobs: 48, intersection: 48, parentOnly: 0, childOnly: 0, sameOrder: true, reason: null })
  expect(result.inference).toEqual({ comparable: true, reasons: [] })
  expect(result.coefficients).toHaveLength(1)
  expect(result.coefficients[0]).toMatchObject({ name: '"x"', parent: { estimate: 2.5 }, child: { estimate: 2.5 }, estimateDelta: 0 })
  expect(JSON.stringify([parent, child])).toBe(before)
  child.spec.sample = "模型声称另一组样本"
  expect(compareResearchBranchRuns(parent, child).sample.status).toBe("matched")
  expect(compareResearchBranchRuns(parent, child).changes).toEqual([{ field: "sample", parent: JSON.stringify(parent.spec.sample), child: JSON.stringify(child.spec.sample) }])
  child.spec.execution.model.intercept = false
  const changed = compareResearchBranchRuns(parent, child)
  expect(changed.changes.map(v => v.field)).toEqual(["execution", "sample"])
  expect(changed.inference.comparable).toBe(false)
})

test("同N第二来源换行须报告实际交集；重排同集合单列顺序，统计N独立", async () => {
  const { compareResearchBranchRuns } = await api(), { parent, child } = await fixture()
  const namespace = child.observations.fit.actual.components[1].namespace
  child.observations.fit.used_mapping[0][1] = `row:v2:${namespace}:999`
  const changed = compareResearchBranchRuns(parent, child)
  expect(changed.sample).toMatchObject({ status: "changed", parentPhysical: 48, childPhysical: 48, intersection: 47, parentOnly: 1, childOnly: 1, sameOrder: false })
  expect(changed.inference.comparable).toBe(false)
  expect(changed.inference.reasons.join("；")).toContain("样本")
  child.observations.fit.used_mapping = structuredClone(parent.observations.fit.used_mapping).reverse()
  expect(compareResearchBranchRuns(parent, child).inference.comparable).toBe(true)
  child.observations.fit.statistical_nobs = 96
  const reordered = compareResearchBranchRuns(parent, child)
  expect(reordered.sample).toMatchObject({ status: "matched", parentNobs: 48, childNobs: 96, intersection: 48, parentOnly: 0, childOnly: 0, sameOrder: false })
  expect(reordered.inference.comparable).toBe(false)
})

test("组件表头逐字段一致才算交集；缺映射、重复tuple或坏namespace保守不可比", async () => {
  const { compareResearchBranchRuns } = await api(), original = await fixture()
  for (const edit of [
    (r: any) => { r.observations.fit.actual.components[1].namespace = "0".repeat(64) },
    (r: any) => { r.observations.fit.actual.components[1].column = "other" },
    (r: any) => { r.observations.fit.actual.components[1].source_ref = "other" },
    (r: any) => { delete r.observations.fit.actual.components[1].namespace },
    (r: any) => { delete r.observations.fit.used_mapping },
    (r: any) => { r.observations.fit.used_mapping[0] = [...r.observations.fit.used_mapping[1]] },
    (r: any) => { r.observations.fit.used_mapping[0][1] = "row:v2:" + "0".repeat(64) + ":1" },
  ]) {
    const child = structuredClone(original.child); edit(child)
    const result = compareResearchBranchRuns(original.parent, child)
    expect(result.sample.status).toBe("not_comparable")
    expect(result.sample.intersection).toBeNull(); expect(result.sample.parentOnly).toBeNull(); expect(result.sample.childOnly).toBeNull(); expect(result.sample.sameOrder).toBeNull()
    expect(result.sample.reason).toMatch(/[来源组件映射身份]/)
    expect(result.inference.comparable).toBe(false)
  }
})

test("完整term名对齐并保父顺序；缺term与缺推断值保持null，不修改记录", async () => {
  const { compareResearchBranchRuns } = await api(), { parent, child } = await fixture()
  parent.resultRecord.coefficients = { names: ['"x"', "z"], estimate: [2.5, 4], std_error: [.2, .3], ci_low: [2, 3], ci_high: [3, 5] }
  child.resultRecord.coefficients = { names: ["new", '"x"'], estimate: [8, 3.5], std_error: [null, .4], ci_low: [null, 2.5] }
  const before = JSON.stringify([parent, child]), result = compareResearchBranchRuns(parent, child)
  expect(result.coefficients).toEqual([
    { name: '"x"', parent: { estimate: 2.5, standardError: .2, ciLow: 2, ciHigh: 3 }, child: { estimate: 3.5, standardError: .4, ciLow: 2.5, ciHigh: null }, estimateDelta: 1 },
    { name: "z", parent: { estimate: 4, standardError: .3, ciLow: 3, ciHigh: 5 }, child: null, estimateDelta: null },
    { name: "new", parent: null, child: { estimate: 8, standardError: null, ciLow: null, ciHigh: null }, estimateDelta: null },
  ])
  expect(JSON.stringify([parent, child])).toBe(before)
})

test("实际推断元数据、库与规格任一缺失或变化均给中文不可比原因", async () => {
  const { compareResearchBranchRuns } = await api(), original = await fixture()
  for (const edit of [
    (r: any) => { r.resultRecord.vcov.detail = "HC1" },
    (r: any) => { r.resultRecord.clusters.variables = ["year"] },
    (r: any) => { r.resultRecord.clusters.counts.unit_id = null },
    (r: any) => { r.resultRecord.inference.distribution = "unknown" },
    (r: any) => { delete r.resultRecord.inference.df },
    (r: any) => { r.resultRecord.inference.ci_level = null },
    (r: any) => { r.resultRecord.inference.small_sample = null },
    (r: any) => { delete r.resultRecord.inference.library_config.ssc },
    (r: any) => { r.observations.fit.inference.df = 12 },
    (r: any) => { r.observations.fit.library_version = "other" },
    (r: any) => { r.observations.fit.parameters.dependent = "other" },
    (r: any) => { r.observations.fit.parameters.controls = ["z"] },
    (r: any) => { r.observations.fit.parameters.model.weights = { column: "freq", type: "fweights" } },
    (r: any) => { delete r.observations.fit.parameters.model.weights },
    (r: any) => { r.observations.fit.parameters.fixedEffects = [] },
  ]) {
    const child = structuredClone(original.child); edit(child)
    const result = compareResearchBranchRuns(original.parent, child)
    expect(result.inference.comparable).toBe(false)
    expect(result.inference.reasons.join("；")).toMatch(/[样本推断聚类协方差规格库权重实际]/)
  }
  const parent = structuredClone(original.parent), child = structuredClone(original.child)
  delete parent.resultRecord.inference.library_config; delete child.resultRecord.inference.library_config
  expect(compareResearchBranchRuns(parent, child).inference.comparable).toBe(false)
})

test("重复term、缺estimate、非finite数与非法实际计数确实拒绝", async () => {
  const { compareResearchBranchRuns } = await api(), original = await fixture()
  for (const edit of [
    (r: any) => { r.resultRecord.coefficients.names.push(r.resultRecord.coefficients.names[0]) },
    (r: any) => { r.resultRecord.coefficients.estimate[0] = null },
    (r: any) => { r.resultRecord.coefficients.estimate[0] = Infinity },
    (r: any) => { r.resultRecord.coefficients.std_error[0] = NaN },
    (r: any) => { r.resultRecord.coefficients.ci_low[0] = "2.0" },
    (r: any) => { r.observations.fit.statistical_nobs = NaN },
    (r: any) => { r.observations.fit.physical_count = -1 },
  ]) {
    const child = structuredClone(original.child); edit(child)
    expect(() => compareResearchBranchRuns(original.parent, child)).toThrow()
  }
})

test("双方同样缺少实际推断子字段或均为unknown仍不可比；非聚类G明确不适用可保留null", async () => {
  const { compareResearchBranchRuns } = await api(), original = await fixture()
  for (const edit of [
    (r: any) => { delete r.resultRecord.inference.library_config.ssc.k_adj },
    (r: any) => { delete r.resultRecord.inference.small_sample.df_k },
    (r: any) => { delete r.resultRecord.inference.small_sample.effective_G },
    (r: any) => { r.resultRecord.vcov.detail = "unknown"; r.resultRecord.inference.library_config.vcov_detail = "unknown" },
  ]) {
    const { parent, child } = structuredClone(original)
    for (const r of [parent, child]) { edit(r); r.observations.fit.inference = structuredClone(r.resultRecord.inference) }
    expect(compareResearchBranchRuns(parent, child).inference.comparable).toBe(false)
  }
  const { parent, child } = structuredClone(original)
  for (const r of [parent, child]) {
    r.spec.clusterBy = []; r.spec.execution.model.vcov = "iid"
    r.observations.fit.parameters.clusterBy = []; r.observations.fit.parameters.model.vcov = "iid"
    r.resultRecord.clusters = { variables: [], counts: {}, note: null }; r.resultRecord.vcov.type = "iid"; r.resultRecord.vcov.detail = "iid"
    r.resultRecord.inference.small_sample.effective_G = null
    r.resultRecord.inference.library_config.vcov_type = "iid"; r.resultRecord.inference.library_config.vcov_detail = "iid"
    r.observations.fit.inference = structuredClone(r.resultRecord.inference)
  }
  expect(compareResearchBranchRuns(parent, child).inference.comparable).toBe(true)
})

test("同规格与实际样本下代码SHA差异可见；缺失或非法SHA不授机械可比", async () => {
  const { compareResearchBranchRuns } = await api(), { parent, child } = await fixture()
  child.observations.codeSHA256 = "0".repeat(64)
  const result = compareResearchBranchRuns(parent, child)
  expect(result.changes).toEqual([{ field: "codeSHA256", parent: parent.observations.codeSHA256, child: child.observations.codeSHA256 }])
  expect(result.sample.status).toBe("matched")
  expect(result.inference).toEqual({ comparable: false, reasons: ["执行代码版本不同。"] })
  for (const value of [undefined, "BAD", "A".repeat(64)]) {
    child.observations.codeSHA256 = value
    const invalid = compareResearchBranchRuns(parent, child)
    expect(invalid.inference.comparable).toBe(false)
    expect(invalid.inference.reasons).toContain("执行代码版本缺少可核验的关键信息。")
  }
})
