import { describe, expect, test } from "bun:test"
import { buildBlocks, toolCallDetails, toolFailureDetail } from "../src/components/Items"

const WS = "/Users/alice/.killstata-harness/workspaces/9cf6b652-b381-47a9-9ad4-cc2e795f6b62"

describe("toolFailureDetail", () => {
  test("成功条目或非动态工具条目返回 undefined", () => {
    expect(toolFailureDetail({ id: "1", type: "commandExecution", success: false, result: "boom" })).toBeUndefined()
    expect(toolFailureDetail({ id: "2", type: "dynamicToolCall", tool: "research_spec", success: true, contentItems: [{ type: "inputText", text: '{"error":"ignored"}' }] })).toBeUndefined()
    expect(toolFailureDetail({ id: "3", type: "dynamicToolCall", tool: "research_spec", success: false })).toBeUndefined()
  })

  test("提取 JSON error / message 字段及纯文本失败详情", () => {
    expect(toolFailureDetail({
      id: "4",
      type: "dynamicToolCall",
      tool: "research_spec",
      success: false,
      contentItems: [{ type: "inputText", text: JSON.stringify({ confirmed: false, error: "当前是普通探索研究，不支持带 execution 的受管固定预览" }) }],
    })).toBe("当前是普通探索研究，不支持带 execution 的受管固定预览")

    expect(toolFailureDetail({
      id: "5",
      type: "dynamicToolCall",
      tool: "research_run",
      success: false,
      result: { message: "受管执行未完成：样本列不存在" },
    })).toBe("受管执行未完成：样本列不存在")

    expect(toolFailureDetail({
      id: "6",
      type: "dynamicToolCall",
      tool: "research_deliver",
      success: false,
      contentItems: [{ type: "inputText", text: "交付被拒绝：主规格未确认" }],
    })).toBe("交付被拒绝：主规格未确认")
  })

  test("对失败原因中的工作区与运行环境绝对路径做 tidyPaths 脱敏", () => {
    const detail = toolFailureDetail({
      id: "7",
      type: "dynamicToolCall",
      tool: "research_spec",
      success: false,
      contentItems: [{
        type: "inputText",
        text: JSON.stringify({ error: `读取失败：/private${WS}/inputs/panel.csv 与 ${WS}/outputs/a.json` }),
      }],
    })
    expect(detail).toBe("读取失败：输入目录/panel.csv 与 输出目录/a.json")
    expect(detail).not.toContain("/Users/")
    expect(detail).not.toContain("9cf6b652-b381-47a9-9ad4-cc2e795f6b62")
  })
})

describe("toolCallDetails 与 buildBlocks 中间话术保留", () => {
  test("成功 dynamicToolCall 提取 actionTag、脱敏参数与格式化返回，并截断超长输出", () => {
    const ok = toolCallDetails({
      id: "d1",
      type: "dynamicToolCall",
      tool: "research_inspect",
      success: true,
      arguments: { action: "files", path: `${WS}/inputs/did.xlsx` },
      contentItems: [{ type: "inputText", text: JSON.stringify({ files: [`${WS}/inputs/did.xlsx`], count: 1 }) }],
    })
    expect(ok.actionTag).toBe("files")
    expect(ok.argsText).toContain("输入目录/did.xlsx")
    expect(ok.argsText).not.toContain("/Users/")
    expect(ok.resultText).toContain("输入目录/did.xlsx")
    expect(ok.errorText).toBeUndefined()

    const huge = toolCallDetails({
      id: "d2",
      type: "dynamicToolCall",
      tool: "research_inspect",
      success: true,
      contentItems: [{ type: "inputText", text: "x".repeat(9000) }],
    })
    expect(huge.resultText).toContain("内容较长，已截断")
  })

  test("buildBlocks 仅在同回合后续仍有另一条 agentMessage 时把前序话术并入 steps；弹卡/中断轮唯一话术保留可见", () => {
    const turnOnlyOneMsg = buildBlocks([
      { id: "u1", type: "userMessage", turnId: "t1", content: [{ type: "text", text: "问我几个问题" }] },
      { id: "a1", type: "agentMessage", turnId: "t1", text: "我先快速看一下输入文件名。" },
      { id: "tool1", type: "dynamicToolCall", turnId: "t1", tool: "research_inspect", success: true },
    ])
    expect(turnOnlyOneMsg.map((b) => b.kind)).toEqual(["item", "item", "steps"])

    const turnWithFinalMsg = buildBlocks([
      { id: "u1", type: "userMessage", turnId: "t2", content: [{ type: "text", text: "跑回归" }] },
      { id: "a1", type: "agentMessage", turnId: "t2", text: "我先看一下数据。" },
      { id: "tool1", type: "dynamicToolCall", turnId: "t2", tool: "research_inspect", success: true },
      { id: "a2", type: "agentMessage", turnId: "t2", text: "这是最终分析结论。" },
    ])
    expect(turnWithFinalMsg.map((b) => b.kind)).toEqual(["item", "steps", "item"])
  })
})
