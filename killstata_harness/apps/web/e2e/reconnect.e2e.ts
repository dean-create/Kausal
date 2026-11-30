// G4：SSE 断线重连、resync、刷新、切换线程、待答请求恢复。
import { answers, ask, check, finish, idle, launchApp, lastAnswer, say, send, slow } from "./lib"
const app = await launchApp(); const { page, script, g } = app
const parts = Array.from({ length: 40 }, (_, i) => `第${i}段。`); const full = parts.join("")
const countOf = (s: string, sub: string) => s.split(sub).length - 1

// 1) 流式中断线 → 自动重连并补发，文本完整且不重复
script.push(slow(parts, 70)); await send(page, "流式一")
await page.waitForSelector("text=第5段"); g.dropEventStreams()
await page.waitForSelector("text=第39段", { timeout: 30000 }); await idle(page)
let t = await lastAnswer(page)
check("断线重连后文本完整", t.includes("第0段") && t.includes("第39段"), t.slice(0, 60))
check("补发不重复", t === full && countOf(t, "第20段") === 1, `长度 ${t.length}/${full.length}`)

// 2) 流式中 resync（缓冲失效）→ 重新读取线程，并在回合结束后对账，最终仍只出现一次
script.push(slow(parts, 70)); await send(page, "流式二")
await page.waitForSelector("text=第8段 >> nth=-1"); g.dropEventStreams({ resync: true })
await page.waitForSelector("text=第39段 >> nth=-1", { timeout: 30000 }); await idle(page); await page.waitForTimeout(800)
const all = await answers(page)
check("resync 后第二轮文本完整且只出现一次", all.filter((a) => a === full).length === 2 && all.length === 2, all.map((a) => a.length))

// 3) 刷新页面（回合进行中）：恢复为运行中，结束后文本完整
script.push(slow(parts, 80)); await send(page, "流式三")
await page.waitForSelector("text=第6段 >> nth=-1"); await page.reload()
await page.getByRole("button", { name: "停止" }).waitFor({ timeout: 15000 })
check("刷新后显示运行中（可停止）", true)
await page.waitForSelector("text=第39段 >> nth=-1", { timeout: 30000 }); await idle(page); await page.waitForTimeout(800)
const afterReload = await answers(page)
check("刷新后最终文本完整且无重复", afterReload.length === 3 && afterReload.every((a) => a === full), afterReload.map((a) => a.length))

// 4) 待答请求：刷新后仍在，且能回答，回答回到原请求
script.push(ask("按哪一层聚类？", ["地区", "省份"]), say("已记录选择"))
await send(page, "需要你问我"); await page.waitForSelector("text=按哪一层聚类")
await page.reload(); await page.waitForSelector("text=按哪一层聚类", { timeout: 15000 })
check("刷新后待答请求仍显示", true)
await page.getByText("省份", { exact: true }).first().click(); await page.getByRole("button", { name: "提交回答" }).click()
await page.waitForSelector("text=已记录选择"); await idle(page)
check("回答回到原请求并继续", app.bodies.at(-1).messages.some((m: any) => m.role === "tool" && JSON.stringify(m.content).includes("省份")))

// 5) 回合运行中切换线程：不串内容，切回后状态正确
script.push(slow(parts, 80)); await send(page, "流式四")
await page.waitForSelector("text=第4段 >> nth=-1")
await page.getByRole("button", { name: "新建研究" }).click(); await page.waitForSelector("text=今天研究什么")
check("新研究页面不显示别的研究的流式内容", (await page.locator("body").innerText()).includes("第4段") === false)
const firstThread = page.locator("nav[aria-label=研究记录] button").first(); await firstThread.click()
await page.waitForSelector("text=第39段 >> nth=-1", { timeout: 30000 }); await idle(page); await page.waitForTimeout(800)
const back = await lastAnswer(page)
check("切回后文本完整", back === full, back.length)
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
