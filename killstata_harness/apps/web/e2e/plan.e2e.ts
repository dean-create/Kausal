// H5：研究计划面板（真实浏览器 + 真实 Codex update_plan）。
import { call, check, finish, idle, launchApp, say, send, shot } from "./lib"
const app = await launchApp({ dark: process.env.E2E_DARK === "1" }); const { page, script } = app
const plan = (steps: [string, string][], explanation?: string) => call("update_plan", { explanation, plan: steps.map(([step, status]) => ({ step, status })) })
const panel = page.locator("section[aria-label=研究计划]")

script.push(say("你好")); await send(page, "你好"); await idle(page)
check("没有计划时不显示计划面板", await panel.count() === 0)

script.push(plan([["检查数据结构", "in_progress"], ["基准回归", "pending"], ["稳健性检验", "pending"], ["交付", "pending"]], "先看数据，再估计"),
  call("exec_command", { cmd: "sleep 3", yield_time_ms: 30000 }),
  plan([["检查数据结构", "completed"], ["基准回归", "in_progress"], ["稳健性检验", "pending"], ["交付", "pending"]]), call("exec_command", { cmd: "sleep 3", yield_time_ms: 30000 }), say("做完了"))
await send(page, "做研究"); await panel.waitFor({ timeout: 30000 })
check("运行中计划默认展开，显示 4 个步骤和说明", await panel.locator("li").count() === 5 && (await panel.innerText()).includes("先看数据，再估计"))
check("首次计划：已完成 0/4，第 1 步进行中", (await panel.innerText()).includes("已完成 0/4") && await panel.getByLabel("进行中").count() === 1)
await shot(page, "h5-running.png")
await panel.getByText("已完成 1/4").waitFor({ timeout: 30000 })
check("计划更新后：已完成 1/4，第 2 步进行中", await panel.getByLabel("已完成").count() === 1 && await panel.getByLabel("进行中").count() === 1 && await panel.getByLabel("待办").count() === 2)
await idle(page, 60000)
check("回合结束后计划收起，只留进度", !(await panel.innerText()).includes("基准回归") && (await panel.innerText()).includes("已完成 1/4"))
await panel.getByRole("button").click(); check("点击可展开", (await panel.innerText()).includes("稳健性检验"))
await shot(page, "h5-expanded.png")
await page.reload(); await panel.waitFor({ timeout: 15000 }); check("刷新后计划仍在", (await panel.innerText()).includes("已完成 1/4"))
await page.getByRole("button", { name: "新建研究" }).click(); await page.waitForSelector("text=今天研究什么"); check("新研究里没有别的研究的计划", await panel.count() === 0)
await page.setViewportSize({ width: 390, height: 780 }); await page.getByRole("button", { name: "打开研究列表" }).click(); await page.locator("nav[aria-label=研究记录] button:visible").first().click()
await panel.waitFor({ timeout: 15000 }); await panel.getByRole("button").click(); await page.waitForTimeout(400); await shot(page, "h5-narrow.png")
check("窄屏无横向滚动", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
