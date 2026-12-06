// W5–W7 前端：先出方案、实时模型结果卡与画布比较、键盘作答、从某步分叉重做、首页简洁度。真实 Codex + 真实 Gateway + 假模型。
import { ask, call, check, finish, idle, launchApp, say, send, shot } from "./lib"
import path from "node:path"
const axeFile = path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js")
async function audit(name: string) {
  await page.waitForTimeout(450); await page.addScriptTag({ path: axeFile })
  const res = await page.evaluate(async () => { const r = await (window as any).axe.run(document, { resultTypes: ["violations"] }); return r.violations.filter((v: any) => v.impact === "serious" || v.impact === "critical").map((v: any) => v.id + ": " + v.nodes.slice(0, 2).map((n: any) => n.target.join(" ")).join(" | ")) })
  check(`axe 无严重问题：${name}${dark ? "（深色）" : ""}`, res.length === 0, res.join("\n"))
}
const dark = process.env.E2E_DARK === "1"
const app = await launchApp({ dark, bypassCSP: true }); const { page, script, bodies } = app
const tag = dark ? "-dark" : ""

// 引导式首页：包含标题、添加数据卡、输入框和场景卡
const homeText = await page.locator("main").innerText()
check("引导式首页包含数据起步引导与核心场景卡", homeText.includes("今天研究什么？") && homeText.includes("基准回归") && homeText.includes("试玩示例数据"), homeText)
await shot(page, `w-home${tag}.png`)

// 方案模式（由首页上方模式选择器切换，输入框内不重复显示“先出方案”）
await page.getByRole("button", { name: /^研究模式：/ }).click()
await page.getByRole("menuitemradio", { name: /方案模式/ }).click()
check("首页模式选择器可切换为方案模式且输入框不重复显示先出方案", (await page.getByRole("button", { name: "研究模式：方案模式" }).count()) === 1 && (await page.getByRole("button", { name: "先出方案" }).count()) === 0)
script.push(say("我先看了数据结构。\n<proposed_plan>\n## 识别策略\n双向固定效应 PLAN-UI-MARK\n\n## 模型设定\n- 因变量 y\n</proposed_plan>\n"))
await send(page, "评估政策效果"); await page.getByRole("region", { name: "研究方案" }).waitFor({ timeout: 60000 }); await idle(page)
check("方案以卡片显示", (await page.getByRole("region", { name: "研究方案" }).innerText()).includes("PLAN-UI-MARK"))
check("请求带上了方案模式说明", JSON.stringify(bodies.at(-1).messages).includes("先出方案"))
await shot(page, `w-plan${tag}.png`)
await audit("方案卡")
const R = (label: string, vcov: string, est: number) => JSON.stringify({ schema_version: 1, label, library: "pyfixest", model_class: "Feols", dependent: "y",
  coefficients: { names: ["treat", "size"], estimate: [est, 0.02], std_error: [0.05, 0.01], p: [0.01, 0.04] }, vcov: { type: vcov }, nobs: 9545,
  clusters: { variables: ["city"], counts: { city: 280 } }, fixed_effects: ["city", "year"] })
script.push(call("exec_command", { cmd: `printf '%s' '${R("基准", "CRV1", 0.123)}' > m1.json && printf '%s' '${R("改聚类", "iid", 0.123)}' > m2.json && echo ok`, yield_time_ms: 20000 }), say("两个模型都估计好了。"))
await page.getByRole("button", { name: "按此执行" }).click()
await page.getByRole("article", { name: "模型结果：基准" }).waitFor({ timeout: 60000 }); await idle(page)
check("“按此执行”切回执行模式", JSON.stringify(bodies.at(-1).messages).includes("当前是执行模式"))
check("执行后旧方案卡不再显示“按此执行”", await page.getByRole("button", { name: "按此执行" }).count() === 0)
const card = page.getByRole("article", { name: "模型结果：基准" })
const cardText = await card.innerText()
check("结果卡显示标准误类型、观测数、聚类数，并标明过程结果", ["CRV1", "9545", "280", "过程结果"].every((x) => cardText.includes(x)), cardText)
check("结果卡里没有显著性星号", !cardText.includes("*"))
// 溯源：结果卡在标题悬停保留来源文件，点“查看这一步”展开并定位到生成它的命令
const cardTitle = (await card.locator("h3").getAttribute("title")) ?? ""
check("结果卡关联来源文件并给出“查看这一步”溯源入口", cardTitle.includes("m1.json") && (await card.getByRole("button", { name: "查看这一步" }).count()) === 1, cardTitle)
{
  const before = await page.locator("[data-step-id][class*=bg-accent-soft]").count()
  await card.getByRole("button", { name: "查看这一步" }).click(); await page.waitForTimeout(500)
  const step = page.locator("[data-step-id]", { hasText: "m1.json" }).first()
  check("点“查看这一步”：对应命令步骤展开并高亮", before === 0 && (await step.locator("button[aria-expanded=true]").count()) === 1 && (await page.locator("[data-step-id][class*=bg-accent-soft]").count()) >= 1)
  await page.waitForTimeout(2200)
  check("高亮只持续一小会儿，之后恢复", (await page.locator("[data-step-id][class*=bg-accent-soft]").count()) === 0)
}
await shot(page, `w-results${tag}.png`)
await audit("结果卡")
await card.getByRole("button", { name: "在画布中查看与比较" }).click()
await page.getByRole("tab", { name: /^结果/ }).waitFor()
check("点击结果卡打开画布的结果页", (await page.getByRole("tab", { name: /^结果/ }).getAttribute("aria-selected")) === "true")
const compareGroup = page.getByRole("group", { name: "模型对比选择" })
await compareGroup.getByRole("button", { name: /改聚类/ }).click()
const canvas = page.locator("aside[aria-label=交付与文件]")
const compareTableText = await canvas.locator("table.ks-three-line").innerText()
check("两个模型并排比较，同名系数对齐且展示 p 值与因变量、无星号", (await canvas.locator("tbody tr").first().innerText()).includes("treat") && compareTableText.includes("p = 0.010") && compareTableText.includes("因变量") && !compareTableText.includes("*") && (await canvas.getByRole("button", { name: "复制表格" }).count()) === 1, compareTableText)
check("标准误类型不同时有提示", (await canvas.getByRole("note").innerText()).includes("标准误类型不同"))
await shot(page, `w-compare${tag}.png`)
await audit("画布比较")
await page.getByRole("button", { name: "关闭面板" }).click()

// 键盘作答
script.push(ask("按哪一层聚类？", ["城市", "省份"]), say("已按省份"))
await send(page, "下一步"); await page.waitForSelector("text=按哪一层聚类", { timeout: 60000 })
await page.locator("body").click({ position: { x: 5, y: 300 } }); await page.keyboard.press("2")
check("数字键选中选项", await page.getByRole("radio", { name: /省份/ }).isChecked())
await page.waitForTimeout(300); await shot(page, `w-ask${tag}.png`)
await audit("键盘提问")
await page.getByRole("radio", { name: /省份/ }).focus(); await page.keyboard.press("Enter")
await page.waitForSelector("text=已按省份", { timeout: 60000 }); await idle(page)
check("Enter 提交回答并继续", JSON.stringify(bodies.at(-1).messages).includes("省份"))
check("流里留下“已确认”的决定", (await page.locator("[role=log]").innerText()).includes("已确认 ·"))

// 分叉：从第二条用户消息处换个设定重做
const threadsBefore = await page.locator("nav[aria-label=研究记录] button[aria-current]").count()
const msgs = page.locator("[role=log]").getByRole("button", { name: "从这里换个设定重做" })
check("每条用户消息都有“换个设定重做”", (await msgs.count()) >= 3)
await page.locator("[role=log]").getByText("下一步", { exact: true }).hover()
await msgs.nth(2).click()
let drafted = ""; for (let i = 0; i < 150 && drafted !== "下一步"; i++) { drafted = await page.getByLabel("研究问题").inputValue(); if (drafted !== "下一步") await page.waitForTimeout(100) }
check("分叉后原问题放进输入框", drafted === "下一步", drafted)
check("分叉后只保留之前的回合（没有被重做的那条）", !(await page.locator("[role=log]").innerText()).includes("已按省份") && (await page.locator("[role=log]").innerText()).includes("两个模型都估计好了"))
check("研究列表里有分叉标记", await page.getByLabel("分叉的研究").count() === 1 && threadsBefore >= 0)
await shot(page, `w-fork${tag}.png`)

// 窄屏
await page.setViewportSize({ width: 390, height: 780 }); await page.waitForTimeout(250)
check("窄屏无横向滚动", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
await shot(page, `w-narrow${tag}.png`)
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
