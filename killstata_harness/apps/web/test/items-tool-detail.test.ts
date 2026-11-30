import { describe, expect, test } from "bun:test"
import { toolFailureDetail } from "../src/components/Items"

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
