import { beforeAll, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import type { ExperimentPreset } from "./experiment"

let resolve: typeof import("./preset-answers").resolvePresetAnswers
beforeAll(async () => {
  expect(existsSync(import.meta.dir + "/preset-answers.ts")).toBe(true)
  resolve = (await import("./preset-answers")).resolvePresetAnswers
})
const CONFIRM = "确认，按此规格执行"
const CARD = { title: "主规格卡", rows: ["被解释变量", "核心解释变量", "控制变量", "样本范围", "固定效应", "推断方式", "识别假设", "执行库", "固定输入 public.csv", "准备状态"].map(label => ({ label, value: "批准内容：" + label })) }
const preset = (answers: ExperimentPreset["answers"] = [], mainSpecCard: ExperimentPreset["mainSpecCard"] = CARD): ExperimentPreset => ({ answers, mainSpecCard, readSpecs: {} })
const q = (id: string, question: string, labels: string[] = []) => ({ id, question, options: labels.map(label => ({ label, description: label })) })
const main = (id = "spec") => ({ ...q(id, "确认主规格", ["需要修改", CONFIRM]), card: CARD })

describe("逐题批准预设", () => {
  test("按原ID保存各自答案，拒绝、修改、不知道原文不变", () => {
    const qs = [q("keep", "保留？"), q("refuse", "继续？"), q("change", "如何修改？"), q("__proto__", "是否知道？")]
    const rules = [
      { match: "保留", answer: "保留" }, { match: "继续", answer: "拒绝" },
      { match: "修改", answer: "修改：保留原样本" }, { match: "知道", answer: "不知道" },
    ]
    const result = resolve(qs, preset(rules))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect({ ...result.answers }).toEqual({ keep: ["保留"], refuse: ["拒绝"], change: ["修改：保留原样本"], ["__proto__"]: ["不知道"] })
    expect(result.questions.map(x => x.questionId)).toEqual(qs.map(x => x.id))
    expect(result.questions.map(x => x.question)).toEqual(qs.map(x => x.question))
    expect(result.questions.map(x => x.rule)).toEqual(rules)
    expect(qs[0]).toEqual(q("keep", "保留？"))
  })
  test("普通题仍匹配选项文字，questionId限制不能误用到其它题", () => {
    const result = resolve([q("right", "请选择", ["原始值"])], preset([{ match: "原始值", answer: "拒绝", questionId: "right" }, { match: ".*", answer: "误用", questionId: "other" }]))
    expect(result.ok && result.answers.right).toEqual(["拒绝"])
    expect(resolve([q("other", "请选择", ["原始值"])], preset([{ match: "原始值", answer: "拒绝", questionId: "right" }]))).toMatchObject({ ok: false, failure: "scenario_undefined" })
  })
  test("一题无规则时整组无answers，不发部分授权", () => {
    const result = resolve([q("a", "已定义"), q("b", "未定义")], preset([{ match: "已定义", answer: "拒绝" }]))
    expect(result).toMatchObject({ ok: false, failure: "scenario_undefined", questionId: "b" })
    expect("answers" in result).toBe(false)
  })
  test("两条命中不能用首条，主卡规则也不能替代普通题", () => {
    expect(resolve([q("a", "问题")], preset([{ match: ".*", answer: "同意" }, { match: "问题", answer: "拒绝" }]))).toMatchObject({ ok: false, failure: "scenario_undefined" })
    expect(resolve([q("a", "问题")], preset([{ match: ".*", answer: "同意", kind: "main_spec" }]))).toMatchObject({ ok: false, failure: "scenario_undefined" })
  })
  test("空题、重复ID与损坏字段拒绝", () => {
    for (const questions of [undefined, {}, [], [q("", "问题")], [q("   ", "问题")], [q("same", "问题"), q("same", "问题")], [{ ...q("a", "问题"), question: "" }], [{ ...q("a", "问题"), options: {} }], [{ ...q("a", "问题"), options: [{ label: 7 }] }]]) {
      const result = resolve(questions, preset([{ match: ".*", answer: "同意" }]))
      expect(result).toMatchObject({ ok: false, failure: "scenario_undefined" })
      expect("answers" in result).toBe(false)
    }
  })
  test("无效正则返回未定义原因，不抛出后等到超时", () => {
    expect(resolve([q("a", "问题")], preset([{ match: "(?s).*", answer: "同意" }]))).toMatchObject({ ok: false, failure: "scenario_undefined" })
  })
})

describe("混合主规格卡", () => {
  test("主卡可在任意位置，普通catch-all不覆盖默认合法确认", () => {
    for (let n = 0; n < 3; n++) {
      const questions: any[] = [q("a", "普通问题一"), q("b", "普通问题二")]; questions.splice(n, 0, main())
      const result = resolve(questions, preset([{ match: ".*", answer: "拒绝" }]))
      expect(result.ok).toBe(true)
      if (result.ok) { expect({ ...result.answers }).toEqual({ a: ["拒绝"], b: ["拒绝"], spec: [CONFIRM] }); expect(result.questions.find(x => x.kind === "main_spec")?.rule).toBeNull() }
    }
  })
  test("显式主卡规则逐字拒绝或反馈，且可在无确认选项时反馈", () => {
    for (const answer of ["拒绝", "需要修改", "修改：不要删除样本", "不知道"]) {
      const question = { ...main(), options: [{ label: "需要修改", description: "修改" }] }
      const rule = { match: "主规格", answer, kind: "main_spec" as const, questionId: "spec" }
      const result = resolve([question], preset([rule]))
      expect(result.ok && result.answers.spec).toEqual([answer])
      if (result.ok) expect(result.questions[0]?.rule).toEqual(rule)
    }
  })
  test("缺批准卡或卡片不等值时，显式拒绝规则也不绕过精确匹配", () => {
    for (const wanted of [null, { ...CARD, rows: [{ label: "样本范围", value: "另一样本" }] }]) {
      expect(resolve([main()], preset([{ match: ".*", answer: "拒绝", kind: "main_spec" }], wanted))).toMatchObject({ ok: false, failure: "unapproved_interaction", questionId: "spec" })
    }
  })
  test("默认与显式确认都要求真实确认选项，不能用相似文案伪造", () => {
    const question = { ...main(), options: [{ label: "确认，按此规格执行（推荐）", description: "类似文案" }] }
    for (const rules of [[], [{ match: ".*", answer: CONFIRM, kind: "main_spec" as const }]]) {
      expect(resolve([question], preset(rules))).toMatchObject({ ok: false, failure: "unapproved_interaction" })
    }
  })
  test("主卡规则歧义或混合题缺规则时整组拒绝", () => {
    expect(resolve([main()], preset([{ match: ".*", answer: "拒绝", kind: "main_spec" }, { match: "主规格", answer: "修改", kind: "main_spec" }]))).toMatchObject({ ok: false, failure: "scenario_undefined" })
    const result = resolve([main(), q("unknown", "未知普通题")], preset())
    expect(result).toMatchObject({ ok: false, failure: "scenario_undefined" })
    expect("answers" in result).toBe(false)
  })
})
