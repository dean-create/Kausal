import { describe, expect, test } from "bun:test"
import { commandKind, formatElapsed, groupTitle, reasoningPreview } from "../src/display"

describe("reasoningPreview：思考折叠行的预览", () => {
  test("已完成：取首个非空行，去掉粗体标记和标题井号", () => {
    expect(reasoningPreview("\n\n**检查数据**\n后面是细节\n更多", false)).toBe("检查数据")
    expect(reasoningPreview("## Plan the analysis\nstep one", false)).toBe("Plan the analysis")
  })
  test("已完成：只有一整行长文也整行返回（截断交给界面省略号，不在这里硬截）", () => {
    const long = "x".repeat(300)
    expect(reasoningPreview(long, false)).toBe(long)
  })
  test("流式：最后一行还没写完不显示，取最近一个“已写完首行”的段落", () => {
    expect(reasoningPreview("先看数据", true)).toBe("")
    expect(reasoningPreview("先看数据\n正在写第二", true)).toBe("先看数据")
    expect(reasoningPreview("先看数据\n细节\n\n再做回归\n还在写", true)).toBe("再做回归")
    expect(reasoningPreview("先看数据\n\n再做回归\n\n第三段还没写完", true)).toBe("再做回归")
  })
  test("流式：段落内部的后续行不当作新预览", () => {
    expect(reasoningPreview("标题\n细节一\n细节二\n未完", true)).toBe("标题")
  })
  test("空文本和只有空白：空串", () => {
    expect(reasoningPreview("", false)).toBe("")
    expect(reasoningPreview(" \n \n", false)).toBe("")
  })
})

describe("commandKind / groupTitle：过程组标题按做了什么类别写", () => {
  test("命令分类", () => {
    expect(commandKind("ls -la")).toBe("look")
    expect(commandKind("cat a.txt")).toBe("look")
    expect(commandKind("python run.py")).toBe("run")
    expect(commandKind("mkdir out")).toBe("organize")
    expect(commandKind("echo hi")).toBe("exec")
  })
  test("按数量从多到少，同数量按出现顺序", () => {
    expect(groupTitle(["look", "run", "look"])).toBe("查看了文件、运行了程序")
    expect(groupTitle(["run", "look"])).toBe("运行了程序、查看了文件")
  })
  test("最多写三类，超过加“等”", () => {
    expect(groupTitle(["look", "run", "edit"])).toBe("查看了文件、运行了程序、修改了文件")
    expect(groupTitle(["look", "run", "edit", "exec"])).toBe("查看了文件、运行了程序、修改了文件等")
  })
  test("没有任何操作（只有思考）写“思考过程”", () => {
    expect(groupTitle([])).toBe("思考过程")
  })
})

describe("formatElapsed：已用时间", () => {
  test("秒、分、小时，不补前导零，最少 1 秒", () => {
    expect(formatElapsed(0)).toBe("1秒")
    expect(formatElapsed(999)).toBe("1秒")
    expect(formatElapsed(12_400)).toBe("12秒")
    expect(formatElapsed(65_000)).toBe("1分5秒")
    expect(formatElapsed(600_000)).toBe("10分0秒")
    expect(formatElapsed(3_600_000 + 120_000)).toBe("1小时2分")
  })
})
