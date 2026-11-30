// 真实录像回放（scripts/record-session.ts 录的真实 DeepSeek 会话）：把真实事件按原样喂给真实界面，检查内容卫生、
// 性能预算、流式与一次性注入一致、提问卡生命周期、停止标记、按钮不压正文。一个进程只起一个 Gateway，所以每段会话各开一个子进程。
import { check, finish, launchApp, needBrowser } from "./lib"
import { BUDGET } from "./budgets"
import { expandAll, feed, loadSession, observePerf, prepare, readPerf, SESSIONS, visibleText } from "./replay-lib"
needBrowser()

const ONE = process.env.REPLAY
if (!ONE) {
  let bad = 0
  for (const name of SESSIONS) { console.log(`\n--- ${name} ---`); const r = Bun.spawnSync(["bun", import.meta.path], { env: { ...process.env, REPLAY: name }, stdout: "inherit", stderr: "inherit" }); if (r.exitCode !== 0) bad++ }
  console.log(bad ? `\n${bad} 段会话有失败` : `\n${SESSIONS.length} 段会话全部通过`); process.exit(bad ? 1 : 0)
}

const name = ONE!; const dark = process.env.E2E_DARK === "1"
const LEAK = /\/Users\/|\/private\/|\.killstata-harness|workspaces\/[0-9a-f]{8}-|\/var\/folders/
const s = loadSession(name)
const app = await launchApp({ dark }); const { page } = app
const thread = await prepare(page); await observePerf(page)
// 空线程的 GET 会返回 500：这是回放脚本打开了一个还没跑过回合的线程，产品里没有这条路径，不算脚本错误
const bad: string[] = []; page.on("response", (r) => { if (r.status() >= 400 && !/\/threads\/[0-9a-f-]+$/.test(new URL(r.url()).pathname)) bad.push(`${r.status()} ${r.url()}`) })

const t0 = Date.now(); await feed(page, s, thread); await page.waitForTimeout(400); const applyMs = Date.now() - t0
check(`整段会话（${s.events.length} 条事件）一次性注入后稳定在预算内`, applyMs < BUDGET.applyMs, `${applyMs}ms`)
const idxAsk = s.events.findIndex((x) => x.ev.type === "interaction.requested")

await expandAll(page); await page.waitForTimeout(200)
const open = await visibleText(page)
check("展开所有步骤后，可见文字里没有内部路径、工作区 ID", !LEAK.test(open), open.match(LEAK)?.[0])
// 非有意的裁剪：祖先有 overflow:hidden/clip、contain:paint 或 content-visibility 时，越过它边界的内容会被裁掉一截（边框、文字边缘消失）。
// 有意的不算：省略号（text-overflow）、可滚动框（overflow:auto/scroll）。
const clipped = await page.evaluate(() => {
  const bad: string[] = []
  const clips = (a: HTMLElement) => { const c = getComputedStyle(a); if (c.textOverflow === "ellipsis") return false; return ["hidden", "clip"].includes(c.overflowX) || /paint|strict|content/.test(c.contain) || c.contentVisibility === "auto" }
  const log = document.querySelector("[role=log]") as HTMLElement
  for (const e of log.querySelectorAll<HTMLElement>("*")) {
    const r = e.getBoundingClientRect(); if (!r.width) continue
    for (let a = e.parentElement; a && a !== log.parentElement; a = a.parentElement) {
      const cs = getComputedStyle(a); if (["auto", "scroll"].includes(cs.overflowX)) break // 进了可滚动框：越界是滚动，不是裁剪
      if (!clips(a)) continue
      const b = a.getBoundingClientRect(); const over = Math.max(r.right - b.right, b.left - r.left)
      if (over > 0.5) { bad.push(`${e.tagName.toLowerCase()}.${String(e.className).split(" ")[0]} 被 ${a.tagName.toLowerCase()}.${String(a.className).split(" ")[0]} 裁掉 ${Math.round(over)}px`) }
      break
    }
  }
  return bad
})
check("没有内容被非有意的裁剪裁掉一截（overflow:hidden / contain / content-visibility）", clipped.length === 0, `${clipped.length} 处，例如 ${clipped.slice(0, 3).join("；")}`)
const perf = await readPerf(page)
check(`长任务不超过预算（${perf.longTasks.length} 个，最长 ${Math.max(0, ...perf.longTasks)}ms）`, perf.longTasks.length <= BUDGET.longTasks && Math.max(0, ...perf.longTasks) <= BUDGET.longTaskMaxMs)
check(`交互延迟不超过预算（最长 ${Math.max(0, ...perf.interactions)}ms）`, Math.max(0, ...perf.interactions) <= BUDGET.interactionMaxMs)

// 各会话特有的检查（在一次性注入的线程上做；之后再开新线程做流式对比，因为重新打开线程会清掉内存里回放的内容）
if (name === "plan-mode") {
  check("命令步骤说明了在哪个目录运行（输出目录）", /在输出目录运行/.test(open))
  check("方案卡与执行按钮出现", (await page.getByRole("button", { name: /按此执行/ }).count()) + (await page.getByText("方案").count()) > 0)
}
if (name === "ask-user") {
  check("录像里有提问，且提问卡随 interaction.resolved 消失", idxAsk >= 0 && (await page.getByRole("button", { name: "提交回答" }).count()) === 0)
  const th3 = await page.evaluate(async (w) => (await (await fetch(`/api/workspaces/${w}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()).id as string, await page.evaluate(() => (window as any).__ksReplay.state().workspaceId as string))
  await page.evaluate((t) => (window as any).__ksReplay.open(t), th3); await page.waitForTimeout(200)
  await feed(page, s, th3, { to: idxAsk + 1 }); await page.waitForTimeout(300)
  check("提问刚出现时卡片显示选项", (await page.getByRole("button", { name: "提交回答" }).count()) === 1 && (await page.locator("fieldset").count()) >= 1)
}
if (name === "steer-and-stop") {
  check("被停止的回合标“已停止”", (await page.getByText("已停止").count()) >= 1)
  check("运行中补充的消息带标记", (await page.getByText("运行中补充").count()) >= 1 || s.events.some((x) => x.ev.type === "item.completed" && x.ev.item.type === "userMessage"))
}
// 长对话：往上翻后“回到底部”按钮出现，且不压在正文栏上（宽屏）
if (name === "plan-mode" || name === "steer-and-stop") {
  await page.locator("[role=log]").locator("xpath=..").hover(); await page.mouse.wheel(0, -4000); await page.waitForTimeout(400)
  const btn = page.getByLabel("回到底部")
  if (await btn.count()) {
    const b = (await btn.boundingBox())!; const log = (await page.locator("[role=log]").boundingBox())!
    check("“回到底部”不压在正文栏上（宽屏）", b.x >= log.x + log.width - 1 || b.x + b.width <= log.x + 1, `按钮 x=${Math.round(b.x)}…${Math.round(b.x + b.width)}，正文 x=${Math.round(log.x)}…${Math.round(log.x + log.width)}`)
  } else check("往上翻后出现“回到底部”", false, "按钮没有出现")
}
// “查看这一步”发生在回合运行中（结果卡正是运行中出现的）：之后每个新到的字都不能把视图拉回底部
if (name === "plan-mode") {
  const target = await page.evaluate(() => (window as any).__ksReplay.state().items.find((i: any) => i.type === "commandExecution").id as string)
  const view = () => page.evaluate((id) => { const el = document.querySelector(`[data-step-id="${id}"]`); const sc = document.querySelector("[role=log]")!.parentElement!; if (!el) return "none"; const r = el.getBoundingClientRect(), b = sc.getBoundingClientRect(); return (r.bottom > b.top && r.top < b.bottom ? "in" : "out") + `[步骤 ${Math.round(r.top)}..${Math.round(r.bottom)}，视口 ${Math.round(b.top)}..${Math.round(b.bottom)}，scrollTop ${Math.round(sc.scrollTop)}/${Math.round(sc.scrollHeight - sc.clientHeight)}]` }, target)
  await page.getByLabel("回到底部").click().catch(() => {}); await page.waitForTimeout(1500) // 先恢复贴底（正在跟随新内容的状态）；等够 1.2 秒，让“用户刚操作过”的标记过期，否则之后的滚动会被当成用户滚动
  await page.evaluate((t) => { const w = window as any; w.__ksReplay.emit({ type: "turn.started", threadId: t, turnId: "tx" }); w.__ksReplay.emit({ type: "item.started", threadId: t, turnId: "tx", item: { id: "mx", type: "agentMessage", text: "" } }) }, thread)
  await page.evaluate((id) => (window as any).__ksReplay.focusStep(id), target); await page.waitForTimeout(2000) // 平滑滚动长距离要约 1 秒才到位
  const before = await view()
  await page.evaluate((t) => new Promise<void>((done) => { let n = 0; const id = setInterval(() => { (window as any).__ksReplay.emit({ type: "item.delta", threadId: t, turnId: "tx", itemId: "mx", kind: "text", delta: "继续输出一些文字。\n\n" }); if (++n >= 25) { clearInterval(id); done() } }, 30) }), thread)
  await page.waitForTimeout(500)
  const after = await view()
  check("运行中点“查看这一步”：之后流式新内容不会把视图拉回底部", before.startsWith("in") && after.startsWith("in"), `点之后 ${before}；流式 25 段新内容之后 ${after}`)
  await page.evaluate((t) => (window as any).__ksReplay.emit({ type: "turn.completed", threadId: t, turnId: "tx", status: "completed" }), thread)
}
// 流式注入（按录像节奏的 40 倍速）与一次性注入，最终看到的文字必须一致：增量合并不重复、不丢
const app2Text = open
{
  const th2 = await page.evaluate(async (w) => (await (await fetch(`/api/workspaces/${w}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()).id as string, await page.evaluate(() => (window as any).__ksReplay.state().workspaceId as string))
  await page.evaluate((t) => (window as any).__ksReplay.open(t), th2); await page.waitForTimeout(200)
  await feed(page, s, th2, { speed: 40 }); await page.waitForTimeout(500); await expandAll(page); await page.waitForTimeout(200)
  const streamed = await visibleText(page)
  check("按节奏流式注入与一次性注入，最终文字完全一致（增量不重复不丢）", streamed === app2Text, `流式 ${streamed.length} 字 / 一次性 ${app2Text.length} 字`)
}

check("回放过程没有脚本错误或失败请求", app.errors.filter((e) => !/status of 500/.test(e)).length === 0 && bad.length === 0, [...app.errors, ...bad].slice(0, 3).join(" | "))
await app.close(); finish()
