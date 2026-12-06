import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import * as prefsMod from "../src/prefs"
import * as storeMod from "../src/store"
import * as ItemsMod from "../src/components/Items"

const { StepGroup } = ItemsMod
const reasoningText = (ItemsMod as any).reasoningText as ((item: storeMod.Item) => string) | undefined

const restores: (() => void)[] = []
afterEach(() => {
  for (const r of restores.splice(0)) r()
})

function mockUi(steps: prefsMod.Steps) {
  const state: any = { readOnlyDemo: false, focusStep: undefined }
  const h1 = spyOn(prefsMod, "usePrefs").mockImplementation((pick: any) =>
    pick({ theme: "light", fontSize: 15, steps, settingsTab: "model" }),
  )
  const h2 = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(state))
  restores.push(() => h1.mockRestore(), () => h2.mockRestore())
}

describe("reasoningText 思考文本提取与合并", () => {
  test("兼容字符串/对象多段思考并以空行分隔，优先使用完整落盘内容，空字段时回退流式增量", () => {
    expect(typeof reasoningText).toBe("function")
    expect(reasoningText!({ id: "r1", type: "reasoning", liveReasoning: "流式思考片段" })).toBe("流式思考片段")
    expect(reasoningText!({ id: "r2", type: "reasoning", content: ["第一段思考", "第二段思考"] })).toBe("第一段思考\n\n第二段思考")
    expect(reasoningText!({
      id: "r3",
      type: "reasoning",
      liveReasoning: "不完整流式",
      content: [{ type: "reasoning_text", text: "完整第一段" }, { type: "reasoning_text", text: "完整第二段" }],
    })).toBe("完整第一段\n\n完整第二段")
    expect(reasoningText!({ id: "r4", type: "reasoning", content: [], summary: [] })).toBe("")
    expect(reasoningText!({ id: "r5", type: "reasoning", liveReasoning: "  \n\t " })).toBe("")
  })
})

describe("StepGroup 思考过程展示（标准 / 紧凑 / 详细 + 进行中 / 已完成）", () => {
  const pureReasoning: storeMod.Item[] = [
    {
      id: "rs_1",
      type: "reasoning",
      content: [{ type: "reasoning_text", text: "**先检查数据结构**\n第二行具体分析细节" }],
    },
  ]
  const mixedSteps: storeMod.Item[] = [
    ...pureReasoning,
    {
      id: "cmd_1",
      type: "commandExecution",
      status: "completed",
      command: "ls ../inputs",
      exitCode: 0,
    },
  ]

  test("标准模式 + 进行中（纯思考）：默认展开，直接显示思考原文且不显示多余 第 1 步", () => {
    mockUi("standard")
    const html = renderToStaticMarkup(createElement(StepGroup, { items: pureReasoning, live: true }))
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain("正在思考分析")
    expect(html).toContain('aria-label="思考过程原文"')
    expect(html).toContain("第二行具体分析细节")
    expect(html).not.toContain("第 1 步")
  })

  test("标准模式 + 已完成（纯思考）：收起成一行并展示 1 行思考预览，不直接暴露多行正文", () => {
    mockUi("standard")
    const html = renderToStaticMarkup(createElement(StepGroup, { items: pureReasoning, live: false }))
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain("思考过程")
    expect(html).toContain("先检查数据结构")
    expect(html).not.toContain("第二行具体分析细节")
    expect(html).not.toContain('aria-label="思考过程原文"')
  })

  test("紧凑模式 + 已完成（纯思考）：收起成一行且不露出思考预览", () => {
    mockUi("compact")
    const html = renderToStaticMarkup(createElement(StepGroup, { items: pureReasoning, live: false }))
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain("思考过程")
    expect(html).not.toContain("先检查数据结构")
    expect(html).not.toContain("第二行具体分析细节")
  })

  test("详细模式 + 已完成（纯思考）：直接展开思考正文，无需二次点击内部折叠行", () => {
    mockUi("detailed")
    const html = renderToStaticMarkup(createElement(StepGroup, { items: pureReasoning, live: false }))
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('aria-label="思考过程原文"')
    expect(html).toContain("第二行具体分析细节")
    const nestedButtons = html.match(/<button\b/g) ?? []
    expect(nestedButtons.length).toBe(1)
  })

  test("标准模式 + 已完成（思考 + 命令混合）：收起并隐藏命令，折叠行不露出思考预览尾巴", () => {
    mockUi("standard")
    const html = renderToStaticMarkup(createElement(StepGroup, { items: mixedSteps, live: false }))
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain("查看了文件")
    expect(html).toContain("1 步")
    expect(html).not.toContain("先检查数据结构")
    expect(html).not.toContain("ls ../inputs")
  })

  test("标准模式 + 纯思考但仅含英文草稿：中文界面折叠行不露出英文草稿尾巴", () => {
    mockUi("standard")
    const engReasoning = [{ id: "r_eng", type: "reasoning", content: ["Need ensure detail defined later; we redefine coef_table"], summary: [] }]
    const html = renderToStaticMarkup(createElement(StepGroup, { items: engReasoning, live: false }))
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain("思考过程")
    expect(html).not.toContain("Need ensure detail")
  })

  test("自愈失败不显示外层失败徽章，未自愈失败保留外层警告", () => {
    mockUi("standard")
    const failedCmd = { id: "c1", type: "commandExecution", turnId: "t1", command: "python analysis.py", status: "completed", exitCode: 1 }
    const okCmd = { id: "c2", type: "commandExecution", turnId: "t1", command: "python analysis.py", status: "completed", exitCode: 0 }
    const htmlHealed = renderToStaticMarkup(createElement(StepGroup, { items: [failedCmd, okCmd], live: false, unrecoveredFailed: 0 }))
    expect(htmlHealed).not.toContain("步失败")
    const htmlUnhealed = renderToStaticMarkup(createElement(StepGroup, { items: [failedCmd], live: false, unrecoveredFailed: 1 }))
    expect(htmlUnhealed).toContain("1 步失败")
  })

  test("详细模式 + 已完成（思考 + 命令混合）：展开命令及思考子行，思考子行箭头可见（非 opacity-0）", () => {
    mockUi("detailed")
    const html = renderToStaticMarkup(createElement(StepGroup, { items: mixedSteps, live: false }))
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain("ls ../inputs")
    expect(html).toContain("思考过程")
    expect(html).toContain("opacity-70")
  })

  test("只有空思考条目时不渲染任何内容", () => {
    mockUi("standard")
    const html = renderToStaticMarkup(createElement(StepGroup, { items: [{ id: "empty_r", type: "reasoning", content: [], summary: [] }], live: false }))
    expect(html).toBe("")
  })

  test("等待提问卡片时（waiting: true）：纯思考自动收起不占视野，含命令步骤组仍保持展开", () => {
    mockUi("standard")
    const engReasoning = [{ id: "r_wait", type: "reasoning", content: ["We need continue grill-me."], summary: [] }]
    const htmlPure = renderToStaticMarkup(createElement(StepGroup, { items: engReasoning, live: true, waiting: true }))
    expect(htmlPure).toContain('aria-expanded="false"')
    expect(htmlPure).toContain("思考过程")
    expect(htmlPure).not.toContain('aria-label="思考过程原文"')

    const htmlMixed = renderToStaticMarkup(createElement(StepGroup, { items: mixedSteps, live: true, waiting: true }))
    expect(htmlMixed).toContain('aria-expanded="true"')
    expect(htmlMixed).toContain("ls ../inputs")
  })

  test("中文界面标准模式 + 进行中纯英文草稿：默认收起不糊脸，详细模式仍展开", () => {
    const engReasoning = [{ id: "r_live_eng", type: "reasoning", content: ["We need respond in Chinese, use skill grill-me."], summary: [] }]
    mockUi("standard")
    const htmlStd = renderToStaticMarkup(createElement(StepGroup, { items: engReasoning, live: true, waiting: false }))
    expect(htmlStd).toContain('aria-expanded="false"')
    expect(htmlStd).not.toContain('aria-label="思考过程原文"')

    mockUi("detailed")
    const htmlDet = renderToStaticMarkup(createElement(StepGroup, { items: engReasoning, live: true, waiting: false }))
    expect(htmlDet).toContain('aria-expanded="true"')
    expect(htmlDet).toContain("We need respond in Chinese")
  })
})
