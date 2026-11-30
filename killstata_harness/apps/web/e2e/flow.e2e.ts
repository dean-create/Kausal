// G8：主流程（上传、发送、过程折叠、提问、失败命令、窄屏、刷新恢复、深色）。
import { writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ask, call, check, finish, idle, launchApp, lastAnswer, say, send, sse, d } from "./lib"

// 本测试用的示例回答含“变量|系数”表格，会被交付闸门拦截（有 gate.e2e.ts 单独验证闸门）。这里关闭闸门，保持原来的示例数据与全部断言不变。
process.env.KILLSTATA_GATE = "off"
const app = await launchApp(); const { page, script } = app
check("空状态有引导与示例", (await page.locator("body").innerText()).includes("今天研究什么"))
await page.getByRole("button", { name: /基准回归/ }).click(); await page.waitForTimeout(150); check("点击示例会填入输入框而不是直接发送", (await page.getByLabel("研究问题").inputValue()).includes("双向固定效应") && app.bodies.length === 0); await page.getByLabel("研究问题").fill("")
const f = path.join(tmpdir(), "panel_data.csv"); writeFileSync(f, "a,b\n1,2\n")
await page.setInputFiles("input[type=file]", f); await page.getByText("panel_data.csv").first().waitFor()
check("上传后在输入框上方显示数据文件", true)

script.push(
  sse(d({ reasoning_content: "先看输入目录里的文件。" }), d({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "exec_command", arguments: JSON.stringify({ cmd: "ls ../inputs && python -c \"print('hello')\"", yield_time_ms: 3000 }) } }] }), d({}, "tool_calls"), "[DONE]"),
  call("exec_command", { cmd: "cat /nonexistent-file", yield_time_ms: 2000 }),
  ask("两种聚类层级都可行，但推断不同。这次按哪一层聚类？", ["地区", "省份"]),
  say("## 结果\n\n| 变量 | 系数 |\n|---|---:|\n| x | 0.5 |\n\n这是界面测试文本。"),
)
await send(page, "做一个基准回归"); await page.waitForSelector("text=这次按哪一层聚类", { timeout: 60000 })
check("命令显示为可读命令而不是 shell 包装", (await page.locator("body").innerText()).includes("ls ../inputs") && !(await page.locator("body").innerText()).includes("/bin/zsh -lc"))
check("失败命令标出退出码", (await page.locator("body").innerText()).includes("退出码 1"))
await page.getByText("思考过程").first().click(); await page.getByText("先看输入目录里的文件。").waitFor(); check("思考过程可展开", true)
check("提问卡片固定在输入框上方，不在滚动的对话记录里", await page.locator("[role=log]").getByRole("radio").count() === 0)
await page.locator("nav[aria-label=研究记录]").getByText("做一个基准回归").waitFor({ timeout: 5000 }); check("回合进行中研究已出现在列表里", true)
check("提问卡片显示单选项与自由输入", await page.getByRole("radio").count() === 2 && await page.getByLabel("其他回答").count() === 1)
check("未选择时不能提交", await page.getByRole("button", { name: "提交回答" }).isDisabled())
await page.getByText("地区", { exact: true }).first().click(); await page.getByRole("button", { name: "提交回答" }).click()
await page.getByRole("heading", { name: "结果" }).waitFor({ timeout: 60000 }); await idle(page)
check("Markdown 表格被渲染", await page.getByRole("table").count() === 1)
check("回合结束后过程步骤收起并标出失败数", !(await page.locator("body").innerText()).includes("ls ../inputs") && (await page.locator("body").innerText()).includes("1 步失败"))
await page.getByRole("button", { name: /· \d+ 步/ }).first().click(); check("过程步骤可重新展开", (await page.locator("body").innerText()).includes("ls ../inputs"))
check("回答选项回到了模型", app.bodies.some((b) => b.messages.some((m: any) => m.role === "tool" && JSON.stringify(m.content).includes("地区"))))
// 刷新恢复
await page.reload(); await page.getByRole("heading", { name: "结果" }).waitFor({ timeout: 20000 })
check("刷新后对话完整恢复", (await lastAnswer(page)).includes("界面测试文本"))
check("刷新后仍显示思考过程与预览", (await page.locator("[role=log]").innerText()).includes("先看输入目录里的文件。"))
await page.locator("[role=log]").getByRole("button", { name: /先看输入目录里的文件。/ }).first().click()
const reloadedReasoningPre = page.locator('pre[aria-label="思考过程原文"]')
if (!(await reloadedReasoningPre.isVisible().catch(() => false))) {
  await page.locator("[role=log]").getByText("思考过程").first().click()
}
await reloadedReasoningPre.getByText("先看输入目录里的文件。").waitFor({ timeout: 5000 })
check("刷新后单击思考过程即可展开原文", true)
// 窄屏
await page.setViewportSize({ width: 390, height: 780 }); await page.waitForTimeout(250)
check("窄屏无横向滚动", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
await page.getByRole("button", { name: "打开研究列表" }).click(); await page.getByRole("dialog", { name: "研究列表" }).waitFor(); check("窄屏研究列表抽屉可打开", true)
await page.getByRole("button", { name: "关闭面板" }).click()
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
