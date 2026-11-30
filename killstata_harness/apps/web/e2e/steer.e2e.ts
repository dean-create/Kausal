// H3：运行中补充（真实浏览器）。切到“运行中补充”模式测试补充/409回退/待决定卡片优先；切回“排队发送”测试 Ctrl+Enter 立即补充。
import { ask, call, check, finish, idle, launchApp, say } from "./lib"
const app = await launchApp(); const { page, script, bodies } = app
const count = (b: any, needle: string) => JSON.stringify(b.messages).split(needle).length - 1
const box = page.getByLabel("研究问题")
const setBusySend = async (mode: "queue" | "steer") => {
  await page.getByRole("button", { name: "模型设置" }).click()
  await page.getByRole("dialog").waitFor()
  await page.getByRole("button", { name: "通用" }).click()
  await page.getByLabel("繁忙时的发送行为").selectOption(mode)
  await page.keyboard.press("Escape")
  await page.getByRole("dialog").waitFor({ state: "detached" })
}
const startSlow = async (text: string, sec = 4) => { script.push(call("exec_command", { cmd: `sleep ${sec}`, yield_time_ms: 30000 }), say("好的")); const accepted = page.waitForResponse((r) => r.url().includes("/turns") && r.request().method() === "POST"); await box.fill(text); await page.keyboard.press("Enter"); await accepted; await page.getByRole("button", { name: "停止" }).waitFor() }

await setBusySend("steer")

// 1) 运行中补充：标签、输入框清空、上游只看到一次
let n = bodies.length
await startSlow("开始研究"); await page.waitForSelector("text=sleep 4")
check("运行中输入框可输入，提示为补充", (await box.getAttribute("placeholder"))!.includes("补充"))
const steerReq = page.waitForResponse((r) => r.url().includes("/steer"))
await box.fill("STEER-WEB-1 请按省份聚类"); await page.getByRole("button", { name: "发送补充" }).click()
check("补充被受理（202）", (await steerReq).status() === 202)
await page.getByText("运行中补充", { exact: true }).waitFor({ timeout: 10000 }); check("补充的消息标明“运行中补充”", true)
check("发送后输入框已清空", (await box.inputValue()) === "")
await idle(page)
check("上游最后一次请求里补充只出现一次", count(bodies.at(-1), "STEER-WEB-1") === 1 && bodies.slice(n).slice(0, -1).every((b) => count(b, "STEER-WEB-1") === 0))
await page.reload(); await page.getByText("运行中补充", { exact: true }).waitFor({ timeout: 15000 }); check("刷新后仍能标出“运行中补充”", true)

// 2) 回合刚结束：服务端回 no_active_turn → 改为新回合，输入不丢
// 模拟竞态：补充请求在路上时回合恰好结束——等真实回合结束后，再让服务端回 no_active_turn
await page.route("**/steer", async (r) => { await page.waitForSelector('button[aria-label="停止"]', { state: "detached", timeout: 30000 }); await r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "回合刚刚结束，补充没有送达", code: "no_active_turn" }) }) })
n = bodies.length
await startSlow("第二个问题", 3)
script.push(say("新回合收到"))
await box.fill("LATE-STEER-2 补充内容"); await page.keyboard.press("Enter")
await page.getByText("新回合收到").waitFor({ timeout: 60000 }); await idle(page)
const afterLate = bodies.slice(n)
check("补充没有丢：作为新回合送给了模型，且只出现一次", afterLate.filter((b) => count(b, "LATE-STEER-2") >= 1).length >= 1 && count(afterLate.at(-1), "LATE-STEER-2") === 1)
check("界面没有因此留下重复的用户消息", (await page.getByText("LATE-STEER-2 补充内容").count()) === 1)
await page.unroute("**/steer")

// 3) 待决定卡片优先：不能补充
n = bodies.length
script.push(ask("按哪一层聚类？", ["地区", "省份"]), say("已记录"))
const accepted = page.waitForResponse((r) => r.url().includes("/turns") && r.request().method() === "POST"); await box.fill("需要提问"); await page.keyboard.press("Enter"); await accepted
await page.waitForSelector("text=按哪一层聚类")
check("有待决定卡片时提示先处理", (await box.getAttribute("placeholder"))!.includes("先处理"))
let steerSeen = false; page.on("request", (r) => { if (r.url().includes("/steer")) steerSeen = true })
await box.fill("不该发出去"); await page.keyboard.press("Enter"); await page.waitForTimeout(500)
check("此时发送被禁用，没有向服务端发出补充", steerSeen === false && await page.getByRole("button", { name: "发送补充" }).isDisabled())
await page.getByText("省份", { exact: true }).first().click(); await page.getByRole("button", { name: "提交回答" }).click(); await page.waitForSelector("text=已记录"); await idle(page)

// 4) 排队模式下按 Ctrl+Enter 执行另一行为（立即补充）
await setBusySend("queue")
await startSlow("第三个问题", 4); await page.waitForSelector("text=sleep 4")
check("排队模式下运行中占位提示为自动发送", (await box.getAttribute("placeholder"))!.includes("自动发送"))
const altSteer = page.waitForResponse((r) => r.url().includes("/steer"))
await box.fill("ALT-STEER-3 立即补充"); await page.keyboard.press("Control+Enter")
check("排队模式下按 Ctrl+Enter 立即发送补充（202）", (await altSteer).status() === 202)
await idle(page)

// 第 2 步故意让服务端回 409，浏览器会把它记成一条资源加载错误；这是预期的，其他错误仍然算失败
const unexpected = app.errors.filter((e) => !/status of 409/.test(e))
check("页面无脚本错误（除模拟竞态产生的那一次 409）", unexpected.length === 0 && app.errors.length - unexpected.length === 1, app.errors.join(" | "))
await app.close(); finish()
