// D5：熔断后用户看到的：可读的停止说明、已有内容保留、输入框恢复可用，可以继续发消息。
import type { Page } from "playwright-core"
import { call, check, finish, idle, launchApp, say, send, shot } from "./lib"

process.env.KILLSTATA_TURN_MAX_COMMANDS = "3"
const dark = process.env.E2E_DARK === "1"
const app = await launchApp({ bypassCSP: true, dark }); const { page, script } = app
const axeFile = new URL("../node_modules/axe-core/axe.min.js", import.meta.url).pathname
async function audit(p: Page, name: string) {
  await p.waitForTimeout(450); await p.addScriptTag({ path: axeFile })
  const res = await p.evaluate(async () => (await (window as any).axe.run(document, { resultTypes: ["violations"] })).violations.map((v: any) => ({ id: v.id, impact: v.impact, nodes: v.nodes.slice(0, 2).map((n: any) => n.target.join(" ")) })))
  const bad = res.filter((v: any) => v.impact === "serious" || v.impact === "critical")
  check(`axe 无严重问题：${name}`, bad.length === 0, bad.map((v: any) => `${v.id} ${v.nodes.join(" | ")}`).join("\n"))
}
script.push(...Array.from({ length: 8 }, (_, i) => call("exec_command", { cmd: `echo 步骤${i}`, yield_time_ms: 1500 })))
await send(page, "开始一个会陷入循环的研究")
await page.getByText(/命令条数超过上限/).first().waitFor({ timeout: 90000 })
const txt = await page.locator("body").innerText()
check("显示可读的停止原因与上限数值", txt.includes("已停止本轮") && txt.includes("3 条"))
check("说明里写明已有文件保留，并告诉用户可以继续", txt.includes("保留") && txt.includes("新消息"))
await page.getByRole("button", { name: "发送" }).waitFor({ timeout: 20000 })
check("回合已结束，输入框恢复可用（可以发送，没有一直转圈）", true)
await shot(page, "breaker-1-halted.png"); await audit(page, `${dark ? "深色" : "浅色"}·熔断说明`)
// 继续：发一条新消息，新一轮重新计算预算，能正常结束
script.length = 0; script.push(say("好的，换一种做法。"))
await send(page, "换个做法试试"); await idle(page)
check("新一轮重新计算预算，能正常结束", (await page.locator("body").innerText()).includes("换一种做法"))
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
