// 新用量停靠区下的小溢出边界：真实wheel-up不能被near阈值立即恢复为跟随。
import { check, finish, launchApp } from "./lib"
import { prepare } from "./replay-lib"

const app = await launchApp(), { page } = app
const thread = await prepare(page), turnId = "scroll-turn", itemId = "scroll-answer"
const frames = () => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
const append = (text: string) => page.evaluate(({ thread, turnId, itemId, text }) => (window as any).__ksReplay.emit({ type: "item.delta", threadId: thread, turnId, itemId, kind: "text", delta: text }), { thread, turnId, itemId, text })
const scroller = page.locator("[role=log]").locator("xpath=..")
const position = () => scroller.evaluate((el) => ({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight, height: el.clientHeight }))
try {
  await page.evaluate(({ thread, turnId, itemId }) => {
    const emit = (window as any).__ksReplay.emit
    emit({ type: "turn.started", threadId: thread, turnId })
    emit({ type: "item.started", threadId: thread, turnId, item: { id: itemId, type: "agentMessage", text: Array.from({ length: 20 }, (_, i) => `第${i + 1}段：用于验证小溢出时的真实滚动。`).join("\n\n") } })
  }, { thread, turnId, itemId })
  await frames()
  const before = await position(), viewport = page.viewportSize()!
  await page.setViewportSize({ width: viewport.width, height: Math.round(viewport.height + before.max - 65) }); await frames()
  const small = await position(), rect = (await scroller.boundingBox())!
  console.log("SMALL_OVERFLOW", JSON.stringify({ before: small, rect }))
  check("受控正文溢出约65px", small.max >= 60 && small.max <= 70)
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2); await page.mouse.wheel(0, -500)
  await page.evaluate(async ({ thread, turnId, itemId }) => {
    for (let i = 0; i < 14; i++) { (window as any).__ksReplay.emit({ type: "item.delta", threadId: thread, turnId, itemId, kind: "text", delta: `\n\n流式追加${i}：上滚后继续查看原来的内容。` }); await new Promise((r) => setTimeout(r, 100)) }
  }, { thread, turnId, itemId })
  await frames()
  const held = await position()
  console.log("AFTER_STREAM", JSON.stringify(held))
  check("小溢出上滚后，持续流式仍保持原位置", held.top <= 2 && held.max > 80)
  check("上滚后回到底部按钮可用", await page.getByRole("button", { name: "回到底部", exact: true }).count() === 1)
  await page.mouse.wheel(0, 10000); await frames(); await append("\n\n向下到实际底部后继续追加。"); await frames()
  const down = await position()
  check("向下滚到实际底部能恢复跟随", down.max - down.top <= 2)
  await page.mouse.wheel(0, -500); await frames()
  const button = page.getByRole("button", { name: "回到底部", exact: true })
  if (await button.count()) await button.click()
  await append("\n\n显式回到底部后继续追加。"); await frames()
  const explicit = await position()
  check("显式回底也能恢复跟随", explicit.max - explicit.top <= 2)
  check("无模型请求或新脚本错误", app.bodies.length === 0 && app.errors.filter((e) => !e.includes("status of 500")).length === 0, app.errors)
} finally {
  for (const worker of app.g.workers.values()) await worker.ensure().catch(() => {})
  for (const worker of app.g.workers.values()) await worker.stopAndWait()
  await app.close()
}
finish()
