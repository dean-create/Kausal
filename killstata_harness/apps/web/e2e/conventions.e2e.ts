// H6：全局研究约定设置页（真实浏览器）。验证机制：模板不含内容、保存与读取、超限、已有研究下一回合生效。
import { check, finish, idle, launchApp, say, send, shot } from "./lib"
import { CONVENTIONS_TEMPLATE } from "../src/components/ConventionsSettings"
const app = await launchApp({ dark: process.env.E2E_DARK === "1" }); const { page, script, bodies } = app

// 先创建一条已有研究，后续验证全局研究约定对已有研究的下一回合立即生效
script.push(say("收到"))
await send(page, "已有研究第一句")
await idle(page)

const open = async () => {
  await page.getByRole("button", { name: "模型设置" }).click()
  const dlg = page.getByRole("dialog")
  await dlg.waitFor()
  await dlg.getByRole("button", { name: "研究约定", exact: true }).click()
  await page.waitForTimeout(200)
}
const area = page.locator("#global-conventions")

await open()
check("初始为空，不预填任何内容", (await area.inputValue()) === "")
await page.getByRole("button", { name: "插入模板" }).click()
check("模板只有标题，没有任何口径内容", (await area.inputValue()) === CONVENTIONS_TEMPLATE && !/[0-9=]/.test(await area.inputValue()))
await shot(page, "h6-template.png")
await area.fill("## 标准误口径\nE2E-CONV-MARK 由用户填写\n")
await page.getByRole("button", { name: "保存", exact: true }).click()
await page.getByText(/已保存/).waitFor()
await page.keyboard.press("Escape"); await page.waitForTimeout(150)

await open()
check("重新打开仍是保存的内容", (await area.inputValue()).includes("E2E-CONV-MARK"))
await area.fill("约".repeat(2800))
check("超过 8KB：显示超限提示且保存被禁用", (await page.getByRole("dialog").innerText()).includes("超出上限") && await page.getByRole("button", { name: "保存", exact: true }).isDisabled())
await area.fill("## 标准误口径\nE2E-CONV-MARK 由用户填写\n")
await page.getByRole("button", { name: "保存", exact: true }).click()
await page.getByText(/已保存/).waitFor()
await page.keyboard.press("Escape"); await page.waitForTimeout(150)

// 在已有研究上发下一回合：上游请求里必须带有更新后的全局研究约定
script.push(say("好的"))
const n = bodies.length
await send(page, "已有研究下一回合")
await idle(page)
check("已有研究下一回合：上游请求里带有最新全局约定内容", JSON.stringify(bodies[n].messages).includes("E2E-CONV-MARK"))

await page.setViewportSize({ width: 390, height: 780 })
await page.getByRole("button", { name: "打开研究列表" }).click()
await page.getByRole("button", { name: "模型设置" }).first().click()
const narrowDlg = page.getByRole("dialog", { name: /设置/ })
await narrowDlg.waitFor()
await narrowDlg.getByRole("button", { name: "研究约定", exact: true }).click()
await page.waitForTimeout(250)
await shot(page, "h6-narrow.png")
check("窄屏无横向滚动", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
