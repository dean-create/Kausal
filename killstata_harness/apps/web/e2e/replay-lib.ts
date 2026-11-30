// 回放：把真实会话录像（scripts/record-session.ts 录的 Gateway 事件）按原样喂给真实界面。
// 真实 Gateway + 真实浏览器；事件通过 ?ks-replay=1 才暴露的钩子注入，线程 ID 换成当前新建的线程。
import { readFileSync } from "node:fs"
import path from "node:path"
import type { Page } from "playwright-core"

export const SESSIONS = ["greeting-capabilities", "ask-user", "plan-mode", "command-steps", "steer-and-stop"] as const
export type Session = { meta: { scenario: string; thread: string; events: number; note: string }; events: { t: number; ev: any }[] }
export const loadSession = (name: string): Session => JSON.parse(readFileSync(path.join(import.meta.dir, "fixtures/sessions", name + ".json"), "utf8"))

/** 打开带钩子的页面，新建一个线程并打开它，返回线程 ID。 */
export async function prepare(page: Page): Promise<string> {
  const origin = new URL(page.url()).origin
  await page.goto(`${origin}/?ks-replay=1`)
  for (let i = 0; i < 100 && !(await page.evaluate(() => !!(window as any).__ksReplay?.state().workspaceId)); i++) await page.waitForTimeout(100) // 不用 waitForFunction：CSP 不允许字符串求值
  const ws = await page.evaluate(() => (window as any).__ksReplay.state().workspaceId as string)
  const thread = await page.evaluate(async (w) => (await (await fetch(`/api/workspaces/${w}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()).id as string, ws)
  await page.evaluate((t) => (window as any).__ksReplay.open(t), thread)
  return thread
}

/** 注入 [from, to) 区间的事件。speed>0 时按录像里的真实时间间隔（除以 speed）逐条注入；speed=0 一次性注入。 */
export async function feed(page: Page, s: Session, thread: string, o: { from?: number; to?: number; speed?: number } = {}) {
  const evs = s.events.slice(o.from ?? 0, o.to ?? s.events.length).map((x) => ({ t: x.t, ev: JSON.parse(JSON.stringify(x.ev).replaceAll(s.meta.thread, thread)) }))
  await page.evaluate(([list, speed]) => new Promise<void>((done) => {
    const w = window as any; if (!speed) { for (const x of list) w.__ksReplay.emit(x.ev); done(); return }
    const base = list[0]?.t ?? 0; let i = 0
    const step = () => { const start = performance.now(); while (i < list.length && (list[i].t - base) / speed <= performance.now() - start0) w.__ksReplay.emit(list[i++].ev); if (i >= list.length) done(); else setTimeout(step, 8) }
    const start0 = performance.now(); step()
  }), [evs, o.speed ?? 0] as const)
}

/** 展开所有过程步骤，再读整页可见文字（用于检查不该出现的内容）。 */
export async function expandAll(page: Page) {
  for (let round = 0; round < 6; round++) {
    const closed = page.locator('main button[aria-expanded="false"]'); const n = await closed.count(); if (!n) break
    for (let i = 0; i < n; i++) await closed.nth(0).click({ timeout: 2000 }).catch(() => {})
  }
}
/** 整页可见文字。屏幕阅读器专用的播报区（sr-only / role=status）不算：它只在状态变化时才有文字，会让“流式”和“一次性”不可比。 */
export const visibleText = (page: Page) => page.evaluate(() => {
  const hidden = [...document.querySelectorAll<HTMLElement>("main .sr-only, main [role=status]")]; const prev = hidden.map((e) => e.style.display)
  hidden.forEach((e) => { e.style.display = "none" }); const main = document.querySelector("main") as HTMLElement | null
  if (!main) throw new Error("页面上没有 main：根节点可能已卸载（渲染崩溃？）body 内容：" + document.body.innerText.slice(0, 200).replace(/\n/g, " ⏎ ") + " | root 子节点数：" + (document.getElementById("root")?.childElementCount ?? -1))
  const text = main.innerText
  hidden.forEach((e, i) => { e.style.display = prev[i]! }); return text
})
/** 页面里装一个性能观察器：长任务和事件延迟（INP 的数据来源）。 */
export async function observePerf(page: Page) {
  await page.evaluate(() => {
    const w = window as any; w.__perf = { longTasks: [] as number[], events: [] as number[] }
    try { new PerformanceObserver((l) => { for (const e of l.getEntries()) w.__perf.longTasks.push(Math.round(e.duration)) }).observe({ type: "longtask", buffered: true }) } catch { /* 不支持 */ }
    try { new PerformanceObserver((l) => { for (const e of l.getEntries() as any[]) if (e.interactionId) w.__perf.events.push(Math.round(e.duration)) }).observe({ type: "event", durationThreshold: 16, buffered: true } as any) } catch { /* 不支持 */ }
  })
}
export const readPerf = (page: Page) => page.evaluate(() => { const p = (window as any).__perf; return { longTasks: p.longTasks as number[], interactions: p.events as number[] } })
