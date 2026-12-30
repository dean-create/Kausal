// G8：无障碍。axe-core 自动审计（浅色/深色/窄屏的主要状态）+ 键盘操作与焦点。
import path from "node:path"
import type { Page } from "playwright-core"
import { ask, call, check, finish, idle, launchApp, say, send } from "./lib"

const axeFile = path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js")
async function audit(page: Page, name: string) {
  await page.waitForTimeout(450) // 等淡入动画结束，否则会按半透明颜色算对比度
  await page.addScriptTag({ path: axeFile })
  const res = await page.evaluate(async () => { const r = await (window as any).axe.run(document, { resultTypes: ["violations"] }); return r.violations.map((v: any) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.slice(0, 3).map((n: any) => n.target.join(" ") + " :: " + (n.failureSummary ?? "").split("\n").slice(1, 3).join(" ")) })) })
  const bad = res.filter((v: any) => v.impact === "serious" || v.impact === "critical"); const minor = res.filter((v: any) => !bad.includes(v))
  for (const v of minor) console.log(`  (提示 ${v.impact}) ${name}: ${v.id} — ${v.help}`)
  check(`axe 无严重问题：${name}`, bad.length === 0, bad.map((v: any) => `${v.id}[${v.impact}] ${v.nodes.join(" | ")}`).join("\n"))
}

// 同一进程里连续启动两个 Gateway 时，第二个的事件流偶发被截断（ERR_INCOMPLETE_CHUNKED_ENCODING，原因未查清，单个主题单独运行 5/5 通过）。
// 所以 scripts/e2e.ts 把浅色、深色、键盘三部分各用一个进程运行（A11Y_PART）；不设置时按原样全部运行。检查项没有减少。
const part = process.env.A11Y_PART
for (const dark of [false, true]) {
  if (part && part !== (dark ? "dark" : "light")) continue
  const tag = dark ? "深色" : "浅色"
  const app = await launchApp({ dark, bypassCSP: true }); const { page, script } = app
  await audit(page, `${tag}·空状态`)
  script.push(ask("按哪一层聚类？", ["地区", "省份"]), say("已记录"))
  await send(page, "做一个回归"); await page.waitForSelector("text=按哪一层聚类"); await audit(page, `${tag}·提问卡片`)
  await page.getByText("省份", { exact: true }).first().click(); await page.getByRole("button", { name: "提交回答" }).click(); await page.waitForSelector("text=已记录"); await idle(page)
  await audit(page, `${tag}·对话`)
  await page.getByRole("button", { name: "模型设置" }).click(); await page.getByRole("dialog").waitFor(); await audit(page, `${tag}·设置`)
  await page.getByRole("button", { name: "期刊排版", exact: true }).click(); await audit(page, `${tag}·设置·期刊排版`)
  await page.getByRole("button", { name: "项目与数据", exact: true }).click(); await audit(page, `${tag}·设置·项目与数据`)
  await page.getByRole("button", { name: "环境", exact: true }).click(); await audit(page, `${tag}·设置·环境`)
  await page.getByRole("button", { name: "方法与模板", exact: true }).click(); await audit(page, `${tag}·设置·方法与模板`)
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "模型设置" }).click(); const convDlg = page.getByRole("dialog"); await convDlg.waitFor(); await convDlg.getByRole("button", { name: "研究约定", exact: true }).click(); await page.getByRole("button", { name: "插入模板" }).click(); await audit(page, `${tag}·研究约定`); await page.keyboard.press("Escape")
  // H2/H5 新增状态：研究计划面板、未交付警告
  const RESULT = "回归结果：\n\n| 变量 | 系数 | 标准误 |\n|---|---:|---:|\n| 核心 | 0.123 | 0.045 |\n"
  script.push(call("update_plan", { explanation: "先看数据", plan: [{ step: "检查数据", status: "completed" }, { step: "基准回归", status: "in_progress" }, { step: "交付", status: "pending" }] }), say(RESULT), say(RESULT))
  await send(page, "做个回归"); await page.getByText("没有走“交付”流程").waitFor({ timeout: 60000 }); await idle(page)
  await page.locator("section[aria-label=研究计划]").getByRole("button").click(); await audit(page, `${tag}·计划面板与未交付警告`)
  await page.setViewportSize({ width: 390, height: 780 }); await audit(page, `${tag}·窄屏对话`)
  await page.getByRole("button", { name: "打开交付与文件" }).click(); await page.waitForTimeout(200); await audit(page, `${tag}·窄屏面板`)
  check(`页面无脚本错误（${tag}）`, app.errors.length === 0, app.errors.join(" | "))
  await app.close()
}

if (!part || part === "keyboard") {
// 键盘与焦点（浅色）
const app = await launchApp(); const { page, script } = app
await page.getByRole("button", { name: "模型设置" }).focus(); await page.keyboard.press("Enter"); await page.getByRole("dialog").waitFor(); await page.waitForTimeout(150)
check("键盘打开设置后焦点进入对话框", await page.evaluate(() => !!document.activeElement?.closest("[role=dialog]")))
const inside: boolean[] = []; for (let i = 0; i < 14; i++) { await page.keyboard.press("Tab"); inside.push(await page.evaluate(() => !!document.activeElement?.closest("[role=dialog]"))) }
check("Tab 循环不会跑出对话框", inside.every(Boolean))
const back: boolean[] = []; for (let i = 0; i < 6; i++) { await page.keyboard.press("Shift+Tab"); back.push(await page.evaluate(() => !!document.activeElement?.closest("[role=dialog]"))) }
check("Shift+Tab 同样被限制在对话框内", back.every(Boolean))
await page.keyboard.press("Escape"); await page.waitForTimeout(150)
check("Esc 关闭后焦点回到触发按钮", await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "模型设置"))
const newProjectBtn = page.getByRole("button", { name: "新建项目", exact: true }); await newProjectBtn.focus(); await page.keyboard.press("Enter"); await page.getByRole("dialog", { name: "创建项目" }).waitFor(); await page.waitForTimeout(150)
check("新建项目对话框聚焦输入框", await page.evaluate(() => document.activeElement?.tagName === "INPUT")); await page.keyboard.press("Escape"); await page.waitForTimeout(150)
check("关闭后焦点回到新建项目按钮", await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "新建项目"))
// 输入：Shift+Enter 换行、Enter 发送、输入法组字中的 Enter 不发送
const box = page.getByLabel("研究问题"); await box.click(); await box.fill("第一行"); await page.keyboard.press("Shift+Enter"); await page.keyboard.type("第二行")
check("Shift+Enter 换行而不发送", (await box.inputValue()) === "第一行\n第二行" && app.bodies.length === 0)
await box.evaluate((el) => { el.dispatchEvent(new CompositionEvent("compositionstart")) })
const cancelled = await box.evaluate((el) => { const ev = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true } as any); el.dispatchEvent(ev); return !ev.defaultPrevented })
check("输入法组字时 Enter 不触发发送", cancelled && app.bodies.length === 0)
script.push(say("好的")); await box.fill("你好"); await page.keyboard.press("Enter"); await idle(page)
check("Enter 发送", app.bodies.length >= 1)
check("全部按钮都有可访问名称", await page.evaluate(() => [...document.querySelectorAll("button")].every((b) => (b.getAttribute("aria-label") || b.textContent || "").trim().length > 0)))
check("对话区有日志角色与状态播报区", await page.locator("[role=log]").count() === 1 && await page.locator("[role=status]").count() >= 1)
check("页面无脚本错误（键盘）", app.errors.length === 0, app.errors.join(" | "))
await app.close()
}
finish()
