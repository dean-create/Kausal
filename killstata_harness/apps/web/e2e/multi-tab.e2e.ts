// G1：多个标签页各开一个项目时，每页一条 SSE 长连接不能占满 Chromium 同源 6 条 HTTP/1.1 连接，
// 否则新标签页的普通请求会一直排队；切回前台后运行中回合与待答请求须靠重连对账恢复。
// 无头 Chromium 各页面都报告 visible，这里改写 document.visibilityState 模拟“切到别的标签页”。
import type { Page } from "playwright-core"
import { answers, ask, check, finish, idle, launchApp, say, send, slow } from "./lib"
const app = await launchApp(); const { page, ctx, script } = app
const { createWorkspace } = await import("../../gateway/src/workspaces")
const origin = new URL(page.url()).origin
const isEvents = (u: string) => new URL(u).pathname.endsWith("/events")
const hide = (p: Page) => p.evaluate(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" })
  Object.defineProperty(document, "hidden", { configurable: true, get: () => true })
  document.dispatchEvent(new Event("visibilitychange"))
})
const show = (p: Page) => p.evaluate(() => {
  delete (document as { visibilityState?: unknown }).visibilityState
  delete (document as { hidden?: unknown }).hidden
  document.dispatchEvent(new Event("visibilitychange"))
})

// 1) 依次打开 7 个标签页，每页一个不同项目；打开新页时上一页转入后台
const pages: Page[] = [page]
for (let i = 2; i <= 7; i++) {
  await hide(pages.at(-1)!)
  const ws = createWorkspace(`项目${i}`)
  const p = await ctx.newPage()
  await p.addInitScript((id) => localStorage.setItem("ks.lastWorkspaceId", id), ws.id)
  const opened = p.waitForRequest((r) => isEvents(r.url()), { timeout: 20_000 }).then(() => true, () => false)
  const loaded = await p.goto(`${origin}/`, { timeout: 20_000 }).then(() => true, () => false)
  check(`第 ${i} 个标签页能打开并订阅事件流`, loaded && await opened)
  pages.push(p)
}
const t0 = Date.now()
const fetched = await pages.at(-1)!.evaluate(() => Promise.race([
  fetch("/api/workspaces").then((r) => r.ok),
  new Promise<boolean>((r) => setTimeout(() => r(false), 10_000)),
]))
check("第 7 个标签页的普通请求不被 SSE 长连接饿死", fetched, `等待 ${Date.now() - t0}ms 仍未返回`)

// 2) 后台标签页里回合流式进行中，切回前台后重连对账：文本完整且只出现一次
const first = pages[0]!
const parts = Array.from({ length: 30 }, (_, i) => `第${i}段。`); const full = parts.join("")
script.push(slow(parts, 120)); await send(first, "后台流式")
await first.waitForTimeout(1200)
const reopened = first.waitForRequest((r) => isEvents(r.url()), { timeout: 10_000 }).then(() => true, () => false)
await show(first)
check("切回前台后重新订阅事件流", await reopened)
await first.waitForSelector("text=第29段 >> nth=-1", { timeout: 30_000 }); await idle(first); await first.waitForTimeout(800)
const all = await answers(first)
check("切回前台后运行中回合文本完整且不重复", all.length === 1 && all[0] === full, all.map((a) => a.length))

// 3) 事件流已因后台关闭期间出现的待答请求，切回前台后仍显示且能回答
const closed = first.waitForEvent("requestfailed", { predicate: (r) => isEvents(r.url()), timeout: 20_000 }).then(() => true, () => false)
await hide(first)
check("后台标签页延时关闭事件流", await closed)
script.push(ask("按哪一层聚类？", ["地区", "省份"]), say("已记录选择"))
await send(first, "需要你问我"); await first.waitForTimeout(1500)
await show(first)
await first.waitForSelector("text=按哪一层聚类", { timeout: 15_000 })
await first.getByText("省份", { exact: true }).first().click(); await first.getByRole("button", { name: "提交回答" }).click()
await first.waitForSelector("text=已记录选择", { timeout: 15_000 }); await idle(first)
check("待答请求切回前台后可回答并回到原请求", app.bodies.at(-1).messages.some((m: any) => m.role === "tool" && JSON.stringify(m.content).includes("省份")))
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
