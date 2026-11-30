// 发送的反馈：新研究要先建线程，慢（把建线程的请求拖 1.5 秒）时，自己发的话也要立刻显示，并且有“正在思考”；建好之后不重复、不丢。
import { check, finish, idle, launchApp, say } from "./lib"

const app = await launchApp({}); const { page, script } = app
await page.route(/\/api\/workspaces\/[^/]+\/threads$/, async (route) => { if (route.request().method() === "POST") await new Promise((r) => setTimeout(r, 1500)); await route.continue() })
script.push(say("收到。"))
await page.getByLabel("研究问题").fill("请检查数据"); const t0 = Date.now(); await page.keyboard.press("Enter")
await page.locator("[role=log]").getByText("请检查数据").waitFor({ timeout: 5000 }); const shown = Date.now() - t0
check("建线程很慢时，自己的话仍在 300ms 内显示", shown < 300, `${shown}ms`)
check("等待期间有“正在思考”", (await page.locator("[role=log]").innerText()).includes("正在思考"))
await page.getByText("收到。").waitFor({ timeout: 20000 }); await idle(page)
check("建好之后只有一条用户消息（没有重复）", (await page.locator("[role=log]").getByText("请检查数据", { exact: true }).count()) === 1)
check("研究出现在左栏列表里", (await page.getByRole("navigation", { name: "研究记录" }).innerText()).includes("请检查数据"))
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
