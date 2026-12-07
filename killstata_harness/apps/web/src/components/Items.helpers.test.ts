import { describe, expect, test } from "bun:test"
import type { Delivery } from "../../../../packages/contract/src"
import { isMostlyEnglishReasoning, liveStepActionText, suggestFollowUpActions } from "./Items"

function makeDelivery(overrides: Partial<Delivery> & { method?: string } = {}): Delivery {
  return {
    id: "del-1",
    threadId: "thr-1",
    title: "基准回归结果",
    summary: "",
    createdAt: 1700000000000,
    files: [],
    verification: "unverified",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "" },
    inputs: [],
    environment: {},
    ...overrides,
  }
}

describe("isMostlyEnglishReasoning", () => {
  test("英文思考夹杂少量引号中文仍判为主要英文", () => {
    expect(isMostlyEnglishReasoning('The user just said "你好啊", let me reply warmly in Chinese.')).toBe(true)
    expect(isMostlyEnglishReasoning("Need ensure detail defined later; we redefine coef_table")).toBe(true)
  })

  test("中文为主或中英混合（汉字占比 >= 15%）不判为英文草稿", () => {
    expect(isMostlyEnglishReasoning("先检查面板数据结构，再估计双向固定效应模型。")).toBe(false)
    expect(isMostlyEnglishReasoning("先用 Python 检查面板数据结构，再估计 two-way fixed effects DID 模型")).toBe(false)
  })

  test("拉丁字母不足 20 个或空字符串返回 false", () => {
    expect(isMostlyEnglishReasoning("")).toBe(false)
    expect(isMostlyEnglishReasoning("check data ok")).toBe(false)
  })
})

describe("liveStepActionText", () => {
  test("精准映射 7 类研究工具的实时阶段文案", () => {
    const cases: [string, string][] = [
      ["research_inspect", "正在体检数据"],
      ["research_dictionary", "正在更新变量字典"],
      ["research_spec", "正在拟定主规格"],
      ["research_run", "正在运行计量估计脚本"],
      ["research_deliver", "正在无网干净环境重放核验"],
      ["research_report", "正在生成论文三线表与图表"],
      ["research_packages", "正在检查扩展依赖"],
    ]
    for (const [tool, expected] of cases) {
      expect(liveStepActionText({ id: "t1", type: "dynamicToolCall", tool })).toBe(expected)
    }
  })

  test("运行 python 的命令步骤映射为正在运行计量估计脚本", () => {
    expect(liveStepActionText({ id: "c1", type: "commandExecution", command: "python3 analysis.py" })).toBe("正在运行计量估计脚本")
    expect(liveStepActionText({ id: "c2", type: "commandExecution", command: '/bin/zsh -lc "python run_did.py"' })).toBe("正在运行计量估计脚本")
  })

  test("其他命令与无步骤时回退到默认文案", () => {
    expect(liveStepActionText({ id: "c3", type: "commandExecution", command: "ls ../inputs" })).toBe("正在查看数据与文件")
    expect(liveStepActionText(undefined, undefined)).toBe("正在思考分析")
    expect(liveStepActionText(undefined, "edit")).toBe("正在更新分析脚本")
  })
})

describe("suggestFollowUpActions", () => {
  test("DID / 交错试点交付返回平行趋势、安慰剂检验与打开论文三线表", () => {
    const actions = suggestFollowUpActions(makeDelivery({ title: "低碳城市试点交错 DID 估计" }))
    expect(actions.length).toBe(3)
    expect(actions[0]?.kind).toBe("draft")
    expect(actions[0]?.label).toBe("平行趋势与事件研究")
    expect(actions[1]?.kind).toBe("draft")
    expect(actions[1]?.label).toBe("安慰剂与稳健性检验")
    expect(actions[2]).toEqual({ kind: "matrix", label: "打开论文三线表" })
    if (actions[0]?.kind === "draft") expect(actions[0].prompt).toContain("保留当前主结果")
  })

  test("IV / 2SLS、RDD、PSM 与默认方法均返回 2 分析胶囊 + 1 论文三线表胶囊", () => {
    const iv = suggestFollowUpActions(makeDelivery({ method: "iv_2sls", title: "工具变量估计" }))
    expect(iv.map((a) => a.label)).toEqual(["弱工具与排他性检验", "稳健性与替代估计", "打开论文三线表"])

    const rdd = suggestFollowUpActions(makeDelivery({ title: "断点回归 RDD 主结果" }))
    expect(rdd.map((a) => a.label)).toEqual(["带宽敏感性与密度检验", "协变量平滑与安慰剂断点", "打开论文三线表"])

    const psm = suggestFollowUpActions(makeDelivery({ title: "倾向得分匹配 PSM 评估" }))
    expect(psm.map((a) => a.label)).toEqual(["平衡性与共同支撑检验", "替代匹配稳健性", "打开论文三线表"])

    const fallback = suggestFollowUpActions(makeDelivery({ title: "企业创新面板固定效应回归" }))
    expect(fallback.map((a) => a.label)).toEqual(["稳健性检验", "异质性分组分析", "打开论文三线表"])
  })
})
