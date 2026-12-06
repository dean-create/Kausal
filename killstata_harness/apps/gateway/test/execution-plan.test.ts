import { expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { confirmMainSpec, currentMainSpec, parseMainSpec, readLedger, reusableMainSpec, specCard } from "../src/ledger"

const legacy = () => ({ dependent: "y", explanatory: ["x"], controls: ["size"], sample: "年度企业面板；执行细目见同卡", fixedEffects: ["firm", "year"], clusterBy: ["firm"], inference: "企业聚类；具体修正见执行细目", identification: "条件相关" })
const plan = (): any => ({ reads: [{ name: "a", inputName: "panel.csv" }, { name: "b", inputName: "controls.xlsx" }], steps: [
  { kind: "merge", left: "a", right: "b", output: "ab", on: ["firm", "year"], relationship: "one_to_one", how: "left" },
  { kind: "filter", input: "ab", output: "f", predicates: [{ column: "year", op: "ge", value: 2010 }] },
  { kind: "winsor", input: "f", output: "w", columns: ["size"], lower: .01, upper: .99 },
  { kind: "unit", input: "w", output: "u", column: "size", factor: .0001, from: "元", to: "万元" },
], data: "u", model: { vcov: "CRV1", weights: { column: "freq", type: "fweights" } } })
const spec = () => ({ ...legacy(), execution: plan() })
const parse = (change: (s: any) => void) => { const s = spec(); change(s); return () => parseMainSpec(s) }

test("旧卡保持原值；多表四种处理展开全部实际默认但不补来源或权限", () => {
  expect(parseMainSpec(legacy())).toEqual(legacy())
  const r = parseMainSpec(spec()) as any
  expect(r.execution).toMatchObject({ version: 1, model: { engine: "pyfixest.feols", intercept: true, fixef_rm: "singleton", collin_tol: 1e-9,
    vcov: "CRV1", weights: { column: "freq", type: "fweights" }, ssc: { k_adj: true, k_fixef: "nonnested", G_adj: true, G_df: "min" } } })
  expect(r.execution.steps[0].suffixes).toEqual(["", "_right"])
  expect(r.execution.steps[1]).toMatchObject({ match: "all", missing: "exclude" })
  expect(r.execution.steps[2]).toMatchObject({ by: [], interpolation: "linear", missing: "preserve" })
  expect(JSON.stringify(r.execution)).not.toMatch(/sha256|approved|runId/)
})

test("未知字段/类型/枚举与非有限值真正拒绝，不静默当默认", () => {
  for (const change of [
    (s: any) => { s.execution.approved = true }, (s: any) => { s.execution.model.vcov = "unknown" },
    (s: any) => { delete s.execution.model.vcov }, (s: any) => { s.execution.model.intercept = null },
    (s: any) => { s.execution.model.weights.type = "unknown" }, (s: any) => { s.execution.model.ssc = { k_adj: "true" } },
    (s: any) => { s.execution.steps[3].factor = NaN }, (s: any) => { s.execution.steps[2].upper = .001 },
    (s: any) => { s.execution.steps[1].predicates[0].value = null }, (s: any) => { s.execution.steps[0].how = "dedupe" },
    (s: any) => { s.execution.reads[0].inputName = "../private.csv" }, (s: any) => { s.execution.model.inputSHA256 = "a".repeat(64) },
    (s: any) => { s.execution.steps[2].columns = ["x", "x"] }, (s: any) => { s.execution.steps[1].predicates[0].op = "eval" },
  ]) expect(parse(change)).toThrow(/execution/)
})

test("真实列名/上游帧/聚类与规格一致，不从自由文字填参数", () => {
  for (const change of [
    (s: any) => { s.clusterBy = [] }, (s: any) => { s.execution.model.vcov = "iid" },
    (s: any) => { s.controls = ["x"] }, (s: any) => { s.explanatory = ["x", "x"] },
    (s: any) => { s.execution.steps[0].left = "future" }, (s: any) => { s.execution.steps[0].output = "a" },
    (s: any) => { s.execution.data = "absent" }, (s: any) => { s.execution.model.dependent = "other_y" },
    (s: any) => { s.dependent = 1 }, (s: any) => { s.fixedEffects = ["f".repeat(257)] },
  ]) expect(parse(change)).toThrow()
  const s = spec(); s.dependent = " y "; expect(parseMainSpec(s).dependent).toBe(" y ")
  const noCluster = spec(); noCluster.clusterBy = []; noCluster.execution.model.vcov = "iid"; noCluster.fixedEffects = []
  expect((parseMainSpec(noCluster) as any).execution.model.vcov).toBe("iid")
  expect(specCard(parseMainSpec(noCluster)).rows.map(r => r.value).join("\n")).toContain("无FE，不适用")
})

test("异名键完整对应；精确Int64与显式ISO日期不被数值/日期猜测吞并", () => {
  const s = spec(); delete s.execution.steps[0].on; s.execution.steps[0].leftOn = ["firm", "year"]; s.execution.steps[0].rightOn = ["company", "period"]
  s.execution.steps[1].predicates = [{ column: "id", op: "eq", value: { type: "integer", value: "9007199254740993" } }, { column: "date", op: "ge", value: { type: "date", value: "2024-02-29" } }]
  const p = (parseMainSpec(s) as any).execution
  expect(p.steps[0]).toMatchObject({ leftOn: ["firm", "year"], rightOn: ["company", "period"] }); expect(p.steps[0].on).toBeUndefined()
  expect(p.steps[1].predicates).toEqual(s.execution.steps[1].predicates)
  for (const value of [9007199254740992, { type: "integer", value: "1" }, { type: "integer", value: "09007199254740993" }, { type: "integer", value: "9223372036854775808" }, { type: "date", value: "2023-02-29" }, { type: "date", value: "02/03/2024" }]) {
    s.execution.steps[1].predicates[0].value = value; expect(() => parseMainSpec(s)).toThrow()
  }
  const both = spec(); both.execution.steps[0].leftOn = ["firm"]; expect(() => parseMainSpec(both)).toThrow()
})

test("同卡展示全部步骤/单位/默认，数量大时不截断最后控制项", () => {
  const s = spec(); s.controls = Array.from({ length: 30 }, (_, i) => `c${i}`)
  const parsed = parseMainSpec(s), rows = specCard(parsed).rows, shown = rows.map(r => `${r.label}:${r.value}`).join("\n")
  for (const term of ["controls.xlsx", "one_to_one", "left", "2010", "0.01", "0.99", "元", "万元", "0.0001", "fweights", "CRV1", "nonnested", "singleton", "1e-9", "c29"]) expect(shown).toContain(term)
  for (const [key, value] of Object.entries((parsed as any).execution.model.ssc)) expect(shown).toContain(`${key}=${value}`)
})

test("执行卡保留列数组边界，单列含顿号与两列可辨，legacy展示不变", () => {
  const one = spec(), two = spec(); one.explanatory = ["x、z"]; two.explanatory = ["x", "z"]
  const a = parseMainSpec(one), b = parseMainSpec(two)
  expect(a.explanatory).not.toEqual(b.explanatory); expect(specCard(a)).not.toEqual(specCard(b))
  const card = specCard(a)
  expect(card.rows.find(r => r.label === "核心解释变量")!.value).toBe('["x、z"]')
  expect(card.rows.find(r => r.label === "控制变量")!.value).toBe('["size"]')
  expect(card.rows.find(r => r.label === "固定效应")!.value).toBe('["firm","year"]')
  expect(card.rows.find(r => r.label === "推断方式")!.value).toContain('聚类：["firm"]')
  expect(specCard(parseMainSpec(legacy())).rows.find(r => r.label === "固定效应")!.value).toBe("firm、year")
})

test("规范化同义默认复用不可变确认，实质变更生成新决定，线程不串", () => {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), "ks-spec-")), w = { root } as any
  try {
    mkdirSync(path.join(root, "outputs")); const thread = randomUUID()
    const first = confirmMainSpec(w, thread, "turn-1", parseMainSpec(spec()))
    const before = readFileSync(path.join(root, "ledger", `${thread}.json`))
    const equal = spec(); equal.inference = " 企业聚类；具体修正见执行细目  "; equal.execution.model.intercept = true; equal.execution.version = 1; equal.execution.steps[0].suffixes = ["", "_right"]
    const second = confirmMainSpec(w, thread, "turn-2", parseMainSpec(equal))
    expect(second).toEqual(first); expect(reusableMainSpec(w, thread, parseMainSpec(equal))).toEqual(first); expect(readFileSync(path.join(root, "ledger", `${thread}.json`))).toEqual(before)
    expect(readLedger(w, thread)).toHaveLength(1)
    equal.execution.model.weights.type = "aweights"
    const third = confirmMainSpec(w, thread, "turn-3", parseMainSpec(equal))
    expect(third.id).not.toBe(first.id); expect(currentMainSpec(w, thread)!.id).toBe(third.id)
    expect(confirmMainSpec(w, randomUUID(), "turn-4", parseMainSpec(equal)).id).not.toBe(third.id)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("同一毫秒实质改变不覆盖旧确认，回到旧方案也不能借较早确认跳过当前卡", () => {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), "ks-spec-")), w = { root } as any, thread = randomUUID()
  const clock = spyOn(Date, "now").mockReturnValue(1)
  try {
    const first = confirmMainSpec(w, thread, "a", parseMainSpec(spec())), changed = spec(); changed.execution.model.weights = null
    const second = confirmMainSpec(w, thread, "b", parseMainSpec(changed))
    expect(second.id).not.toBe(first.id); expect(currentMainSpec(w, thread)!.id).toBe(second.id)
    expect(readLedger(w, thread)).toHaveLength(2); expect(reusableMainSpec(w, thread, parseMainSpec(spec()))).toBeUndefined()
  } finally { clock.mockRestore(); rmSync(root, { recursive: true, force: true }) }
})

test("缺失或不支持的字段报错精确指出路径、缺失/非法键及允许键列表", () => {
  const missingReadName = spec()
  delete missingReadName.execution.reads[0].name
  missingReadName.execution.reads[0].sheet = "Data_可读"
  let msg1 = ""
  try { parseMainSpec(missingReadName) } catch (e) { msg1 = (e as Error).message }
  expect(msg1).toContain("execution.reads[0]")
  expect(msg1).toContain("sheet")
  expect(msg1).toContain("name")

  const badModel = spec()
  badModel.execution.model = { formula: "y ~ x" }
  let msg2 = ""
  try { parseMainSpec(badModel) } catch (e) { msg2 = (e as Error).message }
  expect(msg2).toContain("execution.model")
  expect(msg2).toContain("formula")
  expect(msg2).toContain("vcov")
})

test("新增四类确定性清洗算子(coerce_numeric/pad_code/deduplicate/dropna)与acknowledgeSampleLoss解析及负控", () => {
  const s = spec()
  s.execution.steps = [
    { kind: "coerce_numeric", input: "a", output: "c", columns: ["x"] },
    { kind: "pad_code", input: "c", output: "p", columns: ["firm"], width: 6 },
    { kind: "deduplicate", input: "p", output: "d", subset: ["firm", "year"] },
    { kind: "dropna", input: "d", output: "u", subset: ["y", "x"] },
  ]
  s.execution.acknowledgeSampleLoss = true
  const parsed = parseMainSpec(s)
  expect(parsed.execution?.acknowledgeSampleLoss).toBe(true)
  expect(specCard(parsed).rows.map(r => `${r.label}:${r.value}`).join("\n")).toContain("acknowledgeSampleLoss=true")
  const noAck = structuredClone(s); delete noAck.execution.acknowledgeSampleLoss
  expect(specCard(parseMainSpec(noAck)).rows.map(r => r.value).join("\n")).not.toContain("acknowledgeSampleLoss")
  expect(parsed.execution?.steps[0]).toEqual({ kind: "coerce_numeric", input: "a", output: "c", columns: ["x"], on_error: "null", strip_commas: true })
  expect(parsed.execution?.steps[1]).toEqual({ kind: "pad_code", input: "c", output: "p", columns: ["firm"], width: 6, fillchar: "0", side: "left" })
  expect(parsed.execution?.steps[2]).toEqual({ kind: "deduplicate", input: "p", output: "d", subset: ["firm", "year"], keep: "first", missing: "preserve", order_by: [] })
  expect(parsed.execution?.steps[3]).toEqual({ kind: "dropna", input: "d", output: "u", subset: ["y", "x"], how: "any" })

  for (const bad of [
    (x: any) => { x.execution.steps[1].width = 0 },
    (x: any) => { x.execution.steps[1].fillchar = "00" },
    (x: any) => { x.execution.steps[2].keep = "invalid" },
    (x: any) => { x.execution.steps[2].order_by = [{ column: "x", ascending: true }, { column: "x", ascending: false }] },
    (x: any) => { x.execution.steps[3].how = "none" },
    (x: any) => { x.execution.acknowledgeSampleLoss = "yes" },
  ]) {
    const mutated = structuredClone(s)
    bad(mutated)
    expect(() => parseMainSpec(mutated)).toThrow()
  }
})

test("受管 execution 报错精确指出文件名误填、未定义别名、不支持算子及 vcov/clusterBy 冲突，Schema 含引导说明", async () => {
  const { executionPlanSchema } = await import("../src/execution-plan")
  const capture = (change: (s: any) => void) => {
    const s = spec()
    change(s)
    try { parseMainSpec(s); return "" } catch (e) { return (e as Error).message }
  }

  const fileAsData = capture(s => { s.execution.data = "did.xlsx" })
  expect(fileAsData).toContain("execution.data")
  expect(fileAsData).toContain("英文表别名")
  expect(fileAsData).not.toContain("execution.frame")

  const missingAlias = capture(s => { s.execution.data = "missing_df" })
  expect(missingAlias).toContain("execution.data")
  expect(missingAlias).toContain("missing_df")
  expect(missingAlias).toContain("u")

  const badStepKind = capture(s => { s.execution.steps = [{ op: "mutate", name: "rel_time" }] })
  expect(badStepKind).toContain("execution.steps[0].kind")
  expect(badStepKind).toContain("merge、filter、winsor")
  expect(badStepKind).toContain("execution.steps 设为 []")

  const vcovObj = capture(s => { s.execution.model = { vcov: { CRV1: "firm" } } })
  expect(vcovObj).toContain("execution.model.vcov")
  expect(vcovObj).toContain("clusterBy")

  const vcovMismatch = capture(s => { s.clusterBy = []; s.execution.model = { vcov: "CRV1" } })
  expect(vcovMismatch).toContain("execution.model.vcov")
  expect(vcovMismatch).toContain("clusterBy")

  const props = executionPlanSchema.properties as Record<string, any>
  for (const key of ["reads", "steps", "data", "model"]) {
    expect(typeof props[key].description).toBe("string")
    expect(props[key].description.length).toBeGreaterThan(10)
  }
})

test("pyfixest.feols 引擎家族校验：默认 pyfixest.feols，兼容 @0.60.0/@0.70.0，拒绝旧版与非法标签", () => {
  const legacySnap = spec()
  legacySnap.execution.model.engine = "pyfixest.feols@0.60.0"
  expect((parseMainSpec(legacySnap) as any).execution.model.engine).toBe("pyfixest.feols@0.60.0")

  const upgradedSnap = spec()
  upgradedSnap.execution.model.engine = "pyfixest.feols@0.70.0"
  expect((parseMainSpec(upgradedSnap) as any).execution.model.engine).toBe("pyfixest.feols@0.70.0")

  for (const badEngine of ["pyfixest.feols@0.59.0", "pyfixest.feols@0.71.0", "pyfixest.feols@1.0.0", "pyfixest.feols@99.0.0", "pyfixest.feols@future", "pyfixest.feols@latest", "pyfixest.fepois", "pyfixest.feols@0.70", ""]) {
    const mutated = spec()
    mutated.execution.model.engine = badEngine
    expect(() => parseMainSpec(mutated)).toThrow(/engine/)
  }
})
