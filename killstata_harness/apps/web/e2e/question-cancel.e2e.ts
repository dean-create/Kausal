// 提问卡片取消回归（真实浏览器 + Gateway + Codex + 假模型）：覆盖普通提问卡、主规格卡、防双击与 500 失败恢复。
import { ask, call, check, finish, idle, launchApp, say, send } from "./lib"

const app = await launchApp()
const { page, script } = app
const box = page.getByLabel("研究问题")
const cancelBtn = page.getByRole("button", { name: "取消", exact: true })
const submitBtn = page.getByRole("button", { name: "提交回答", exact: true })

// 1) 普通提问卡（request_user_input）：未选可取消、防双击重复请求、取消后立即可继续下一轮
script.push(ask("是否需要重新筛选样本？", ["保留全部", "剔除异常"]))
await send(page, "需要确认样本")
await page.waitForSelector("text=是否需要重新筛选样本")
check("普通提问卡未选选项时：取消可用且提交回答禁用", (await cancelBtn.isEnabled()) && (await submitBtn.isDisabled()))

let interruptHits = 0
let releaseRoute!: () => void
let markRouteHit!: () => void
const routeHit = new Promise<void>((resolve) => { markRouteHit = resolve })
await page.route("**/interrupt", async (route) => {
  interruptHits++
  if (interruptHits === 1) {
    await new Promise<void>((done) => {
      releaseRoute = done
      markRouteHit()
    })
  }
  await route.continue()
})
const askInterruptResPromise = page.waitForResponse((r) => r.url().includes("/interrupt") && r.request().method() === "POST")
await cancelBtn.click()
await routeHit
const disabledDuringCancel = await cancelBtn.isDisabled()
await cancelBtn.evaluate((el) => { (el as HTMLButtonElement).click() })
releaseRoute()
const askInterruptRes = await askInterruptResPromise
await page.unroute("**/interrupt")
await submitBtn.waitFor({ state: "detached", timeout: 15000 })
await idle(page)
const stoppedAfterAsk = await page.locator("[role=log]").getByText("已停止", { exact: true }).count()
const declinedAfterAsk = await page.locator("[role=log]").getByText("已取消提问").count()
const placeholderAfterAsk = (await box.getAttribute("placeholder")) ?? ""
check("取消期间按钮禁用防双击，且仅发出 1 次 /interrupt 返回 200", disabledDuringCancel && interruptHits === 1 && askInterruptRes.status() === 200)
check("取消普通提问卡移除待答卡片、在对话流打印已取消卡片、标出已停止并释放输入框", stoppedAfterAsk === 1 && declinedAfterAsk === 1 && !placeholderAfterAsk.includes("先处理") && await page.locator("[role=alert]").count() === 0)

script.push(say("取消后继续"))
await send(page, "换个问题")
await page.waitForSelector("text=取消后继续", { timeout: 30000 })
await idle(page)
check("取消普通提问卡后可立即发起下一轮对话", true)

// 2) 主规格确认卡（research_spec）：取消失败（500）后按钮恢复可用；重试取消成功且账本零污染
const SPEC = { dependent: "y", explanatory: ["x"], controls: [], sample: "全样本", fixedEffects: ["firm", "year"], clusterBy: ["firm"], inference: "企业层面聚类稳健标准误", identification: "条件相关" }
script.push(call("research_spec", SPEC))
await send(page, "先给我看主规格卡")
const specCard = page.getByRole("group", { name: "主规格卡" }).or(page.locator("dl[aria-label=主规格卡]"))
await specCard.first().waitFor({ timeout: 30000 })
check("主规格卡未选选项时：取消可用且提交回答禁用", (await cancelBtn.isEnabled()) && (await submitBtn.isDisabled()))

await page.route("**/interrupt", async (route) => {
  await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "模拟停止失败" }) })
})
const failInterruptPromise = page.waitForResponse((r) => r.url().includes("/interrupt") && r.request().method() === "POST")
await cancelBtn.click()
await failInterruptPromise
const alert = page.locator("[role=alert]").first()
await alert.waitFor({ timeout: 10000 })
check("停止请求 500 时显示错误提示且取消按钮恢复可用、保留卡片", ((await alert.innerText()).includes("模拟停止失败")) && (await cancelBtn.isEnabled()) && (await specCard.first().isVisible()))
await page.getByRole("button", { name: "关闭提示" }).click()
await page.unroute("**/interrupt")

const specInterruptPromise = page.waitForResponse((r) => r.url().includes("/interrupt") && r.request().method() === "POST")
await cancelBtn.click()
const specInterruptRes = await specInterruptPromise
await specCard.first().waitFor({ state: "detached", timeout: 15000 })
await idle(page)
const stoppedAfterSpec = await page.locator("[role=log]").getByText("已停止", { exact: true }).count()
const placeholderAfterSpec = (await box.getAttribute("placeholder")) ?? ""
check("重试取消主规格卡返回 200、移除卡片、标出已停止并恢复输入框", specInterruptRes.status() === 200 && stoppedAfterSpec === 2 && !placeholderAfterSpec.includes("先处理"))

const snapshot = await page.evaluate(async () => {
  const workspaces = await fetch("/api/workspaces").then((r) => r.json())
  const wsId = workspaces[0]?.id
  const st = await fetch(`/api/workspaces/${encodeURIComponent(wsId)}/state`).then((r) => r.json())
  const mainSpecs = Object.values(st.ledger ?? {}).flat().filter((d: any) => d?.kind === "main_spec").length
  return { pendingCount: (st.pending ?? []).length, mainSpecs }
})
check("取消主规格卡后无残留待答且账本零主规格记录", snapshot.pendingCount === 0 && snapshot.mainSpecs === 0, JSON.stringify(snapshot))

script.push(say("主规格取消后继续"))
await send(page, "继续下一问")
await page.waitForSelector("text=主规格取消后继续", { timeout: 30000 })
await idle(page)
check("取消主规格卡后可立即发起下一轮对话", true)

const unexpected = app.errors.filter((e) => !/status of 500/.test(e))
check("页面无意外脚本错误（仅注入的 1 次 500）", unexpected.length === 0 && app.errors.length - unexpected.length === 1, app.errors.join(" | "))
await app.close()
finish()
