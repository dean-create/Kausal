// H6：研究约定编辑（真实浏览器）。只验证机制：模板不含内容、保存与读取、超限、新研究注入、键盘与焦点。
import { check, finish, idle, launchApp, say, send, shot } from "./lib"
import { CONVENTIONS_TEMPLATE } from "../src/components/Conventions"
const app = await launchApp({ dark: process.env.E2E_DARK === "1" }); const { page, script, bodies } = app
const open = async () => { await page.getByRole("button", { name: "研究约定", exact: true }).click(); await page.getByRole("dialog", { name: "研究约定" }).waitFor(); await page.waitForTimeout(200) }
const area = page.getByLabel("约定内容（Markdown）")

await open()
check("打开后焦点在文本框", await page.evaluate(() => document.activeElement?.id === "conv"))
check("明确写着修改只对新研究生效", (await page.getByRole("dialog").innerText()).includes("修改只对之后新建的研究生效"))
check("初始为空，不预填任何内容", (await area.inputValue()) === "")
await page.getByRole("button", { name: "插入模板" }).click()
check("模板只有标题，没有任何口径内容", (await area.inputValue()) === CONVENTIONS_TEMPLATE && !/[0-9=]/.test(await area.inputValue()))
await shot(page, "h6-template.png")
await area.fill("## 标准误口径\nE2E-CONV-MARK 由用户填写\n"); await page.getByRole("button", { name: "保存", exact: true }).click(); await page.getByText(/已保存/).waitFor()
check("保存成功并再次提示只对新研究生效", (await page.getByRole("dialog").innerText()).includes("已有研究继续使用创建时的约定"))
await page.keyboard.press("Escape"); await page.waitForTimeout(150)
check("Esc 关闭后焦点回到打开它的“研究约定”按钮", await page.evaluate(() => document.activeElement?.textContent?.trim() === "研究约定"))
await open(); check("重新打开仍是保存的内容", (await area.inputValue()).includes("E2E-CONV-MARK"))
await area.fill("约".repeat(2800))
check("超过 8KB：显示超限提示且保存被禁用", (await page.getByRole("dialog").innerText()).includes("超出上限") && await page.getByRole("button", { name: "保存", exact: true }).isDisabled())
await area.fill("## 标准误口径\nE2E-CONV-MARK 由用户填写\n"); await page.getByRole("button", { name: "保存", exact: true }).click(); await page.getByText(/已保存/).waitFor(); await page.keyboard.press("Escape")

script.push(say("好的")); const n = bodies.length
await page.getByRole("button", { name: "新建研究" }).click(); await send(page, "新研究第一句"); await idle(page)
check("新建的研究：上游请求里带有约定内容", JSON.stringify(bodies[n].messages).includes("E2E-CONV-MARK"))
await page.setViewportSize({ width: 390, height: 780 }); await page.getByRole("button", { name: "打开研究列表" }).click(); await page.getByRole("button", { name: "研究约定", exact: true }).click(); await page.getByRole("dialog", { name: "研究约定" }).waitFor(); await page.waitForTimeout(250)
await shot(page, "h6-narrow.png")
check("窄屏无横向滚动", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
