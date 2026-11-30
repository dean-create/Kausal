// G8：长对话性能。2000 项历史（拦截线程读取，结构与 Codex ThreadItem 一致）+ 其上的流式输出。
import { check, finish, idle, launchApp, say, send, slow } from "./lib"

const GROUPS = Number(process.env.PERF_GROUPS ?? 400) // 每组 5 项 → 默认 2000 项
const table = "| 变量 | 系数 | 标准误 | t |\n|---|---:|---:|---:|\n| x1 | 0.123 | 0.045 | 2.73 |\n| x2 | -0.456 | 0.078 | -5.85 |\n| 观测数 | 9545 | | |\n"
const history = () => {
  const items: any[] = []
  for (let g = 0; g < GROUPS; g++) {
    items.push({ id: `u${g}`, type: "userMessage", content: [{ type: "text", text: `第${g}组：请继续分析并报告结果。` }] })
    items.push({ id: `r${g}`, type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "先检查样本，再估计模型，再核对标准误。".repeat(8) }] })
    items.push({ id: `c${g}`, type: "commandExecution", status: "completed", exitCode: 0, command: `/bin/zsh -lc "python run_${g}.py"`, aggregatedOutput: "n=9545 clusters=415\n".repeat(20) })
    items.push({ id: `a${g}`, type: "agentMessage", text: `## 第${g}组结果\n\n${table}\n- 固定效应：地区、年份\n- 聚类：地区\n\n以上是第${g}组的演示文本。` })
    items.push({ id: `d${g}`, type: "dynamicToolCall", tool: "research_deliver", success: true })
  }
  return items
}

const app = await launchApp({ bypassCSP: true }); const { page, script } = app
script.push(say("准备")); await send(page, "准备"); await idle(page)
await page.addInitScript(() => {
  const w = window as any; w.__long = []
  new PerformanceObserver((l) => { for (const e of l.getEntries()) w.__long.push(e.duration) }).observe({ entryTypes: ["longtask"] })
  w.__sample = (ms: number) => new Promise<number[]>((res) => { const d: number[] = []; let last = performance.now(); const t0 = last
    const tick = (now: number) => { d.push(now - last); last = now; if (now - t0 < ms) requestAnimationFrame(tick); else res(d) }; requestAnimationFrame(tick) })
})
const synthetic = history()
let serve = true
await page.route(/\/api\/workspaces\/[0-9a-f-]+\/threads\/[0-9a-f-]+$/, async (route) => {
  if (!serve || route.request().method() !== "GET") return route.continue()
  const real = await (await route.fetch()).json()
  await route.fulfill({ json: { turns: [{ id: "synthetic", status: "completed", items: synthetic }, ...real.turns] } })
})
const stats = (d: number[]) => { const s = [...d].sort((a, b) => a - b); return { frames: d.length, p50: +s[Math.floor(s.length * 0.5)]!.toFixed(1), p95: +s[Math.floor(s.length * 0.95)]!.toFixed(1), max: +s.at(-1)!.toFixed(1) } }
const cdp = await page.context().newCDPSession(page); await cdp.send("Performance.enable")
const heap = async () => Math.round((await cdp.send("Performance.getMetrics")).metrics.find((m: any) => m.name === "JSHeapUsedSize")!.value / 1048576)

// 1) 首次渲染
const t0 = Date.now(); await page.reload(); await page.getByText(`第${GROUPS - 1}组结果`).waitFor({ timeout: 60000 })
const renderMs = Date.now() - t0
const dom = await page.evaluate(() => document.querySelectorAll("*").length)
const longLoad = await page.evaluate(() => (window as any).__long.splice(0))
console.log(JSON.stringify({ items: GROUPS * 5, renderMs, domNodes: dom, heapMB: await heap(), longTasksDuringLoad: { count: longLoad.length, maxMs: Math.round(Math.max(0, ...longLoad)) } }))

// 2) 滚动
const scroller = page.locator("[role=log]").locator("xpath=..")
const scrollFrames = page.evaluate(() => (window as any).__sample(2500))
for (let i = 0; i < 10; i++) { await scroller.evaluate((el, top) => (el.scrollTop = top), i % 2 ? 0 : 1e7); await page.waitForTimeout(220) }
const sc = stats(await scrollFrames); const longScroll = await page.evaluate(() => (window as any).__long.splice(0))
console.log(JSON.stringify({ scroll: sc, longTasks: { count: longScroll.length, maxMs: Math.round(Math.max(0, ...longScroll)) } }))

// 3) 其上流式输出 4000 字（每 25ms 4 字）
if (process.env.PROFILE) await cdp.send("Profiler.enable"), await cdp.send("Profiler.start")
serve = true
const parts = Array.from({ length: 1000 }, (_, i) => `字${i % 10}。`.padEnd(4, "。")); script.push(slow(parts, 25))
const streamFrames = page.evaluate(() => (window as any).__sample(5000)); const s0 = Date.now()
await send(page, "流式压力测试")
// 注意：不要在测量期间用 getByRole(name) 轮询——它会为整页节点反复计算可访问名称，自身就造成卡顿。用廉价的 querySelector。
await page.waitForFunction(() => !document.querySelector('button[aria-label="停止"]') && !!document.querySelector('button[aria-label="发送"]'), undefined, { timeout: 60000, polling: 500 }); const streamMs = Date.now() - s0
if (process.env.PROFILE) {
  const { profile } = await cdp.send("Profiler.stop") as any
  const self = new Map<string, number>(); const byId = new Map(profile.nodes.map((n: any) => [n.id, n]))
  const dt = profile.timeDeltas; profile.samples.forEach((id: number, i: number) => { const n: any = byId.get(id); const k = `${n.callFrame.functionName || "(anonymous)"} ${String(n.callFrame.url).split("/").pop()}:${n.callFrame.lineNumber}`; self.set(k, (self.get(k) ?? 0) + dt[i] / 1000) })
  console.log("PROFILE_TOP", JSON.stringify([...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => `${Math.round(v)}ms ${k}`), null, 1))
}
const st = stats(await streamFrames); const longStream = await page.evaluate(() => (window as any).__long.splice(0))
console.log(JSON.stringify({ streaming: st, streamTotalMs: streamMs, longTasks: { count: longStream.length, maxMs: Math.round(Math.max(0, ...longStream)) }, heapMBAfter: await heap() }))

check(`首次渲染 ${GROUPS * 5} 项 < 3000ms（实测 ${renderMs}ms）`, renderMs < 3000, renderMs)
check(`滚动 p95 帧间隔 < 50ms（实测 ${sc.p95}ms）`, sc.p95 < 50, sc.p95)
check(`流式输出 p95 帧间隔 < 50ms（实测 ${st.p95}ms）`, st.p95 < 50, st.p95)
check(`流式输出最长单帧 < 500ms（实测 ${st.max}ms）`, st.max < 500, st.max)
check(`流式输出最长单次阻塞 < 200ms（实测 ${Math.round(Math.max(0, ...longStream))}ms）`, Math.max(0, ...longStream) < 200, Math.max(0, ...longStream))
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
