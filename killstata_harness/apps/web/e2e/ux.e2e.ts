// 对话窗口体验（UX 走查转成的回归测试）：用可控假模型模拟真实节奏（首字延迟、逐字输出、思考、多步命令、提问、限流、500），
// 真实 Gateway + 真实 Codex + 真实浏览器。只测窗口行为，不测研究内容。SHOTS 设置时保存截图。
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { chromium } from "playwright-core"
import { chromePath } from "../../gateway/src/env"
import { BUDGET } from "./budgets"
import { check, enterResearch, finish, needBrowser } from "./lib"
needBrowser()

const OUT = process.env.SHOTS; const dark = process.env.E2E_DARK === "1"
process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(tmpdir(), "ks-ux-")); process.env.DEEPSEEK_API_KEY = "fake-ux"
type Chunk = { delta: any; wait?: number }
type Reply = { status?: number; delay?: number; chunks?: Chunk[]; finish?: string }
const queue: Reply[] = []
const enc = new TextEncoder()
const line = (o: any) => enc.encode(`data: ${JSON.stringify(o)}\n\n`)
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
  const u = new URL(req.url)
  if (u.pathname.endsWith("/models")) return Response.json({ data: [{ id: "deepseek-flash", name: "DeepSeek", input_modalities: ["text"] }] })
  await req.json(); const r = queue.shift() ?? text("（默认回复）")
  if (r.status) return new Response(JSON.stringify({ error: { message: r.status === 429 ? "Rate limit reached" : "Internal error" } }), { status: r.status, headers: { "retry-after": "1" } })
  return new Response(new ReadableStream({ async start(c) {
    if (r.delay) await Bun.sleep(r.delay)
    for (const ch of r.chunks ?? []) { c.enqueue(line({ choices: [{ index: 0, delta: ch.delta, finish_reason: null }] })); if (ch.wait) await Bun.sleep(ch.wait) }
    c.enqueue(line({ choices: [{ index: 0, delta: {}, finish_reason: r.finish ?? "stop" }] })); c.enqueue(enc.encode("data: [DONE]\n\n")); c.close()
  } }), { headers: { "content-type": "text/event-stream" } })
} })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
/** 逐字输出：每 n 个字一个分片，间隔 ms（约等于真实模型 30–60 字/秒）。 */
const stream = (s: string, key: "content" | "reasoning_content" = "content", n = 2, ms = 40): Chunk[] => { const out: Chunk[] = []; for (let i = 0; i < s.length; i += n) out.push({ delta: { [key]: s.slice(i, i + n) }, wait: ms }); return out }
function text(s: string, delay = 0, reasoning?: string): Reply { return { delay, chunks: [...(reasoning ? stream(reasoning, "reasoning_content", 4, 30) : []), ...stream(s)] } }
const tool = (name: string, args: object, delay = 600, reasoning?: string): Reply => ({ delay, finish: "tool_calls", chunks: [...(reasoning ? stream(reasoning, "reasoning_content", 4, 30) : []), { delta: { tool_calls: [{ index: 0, id: "c" + Math.random().toString(36).slice(2, 8), type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] })
const exec = (cmd: string, reasoning?: string) => tool("exec_command", { cmd, yield_time_ms: 20000 }, 500, reasoning)

const { startGateway } = await import("../../gateway/src/http")
const g = startGateway({ port: 0 })
const browser = await chromium.launch({ executablePath: chromePath()!, headless: true })
const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 }, colorScheme: dark ? "dark" : "light" })
const page = await ctx.newPage(); const errors: string[] = []
page.on("pageerror", (e) => errors.push(String(e))); page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()) })
const notes: Record<string, unknown> = {}
const shot = async (n: string) => { if (OUT) await page.screenshot({ path: `${OUT}/${n}${dark ? "-dark" : ""}.png` }) }
const box = () => page.getByLabel("研究问题")
const pos = async (tag: string) => { (notes.pos ??= [] as any[]) as any; (notes.pos as any[]).push(tag + ":" + await page.locator("[role=log]").locator("xpath=..").evaluate((el) => `${Math.round(el.scrollTop)}/${Math.round(el.scrollHeight - el.clientHeight)}`).catch(() => "-")) }
const idle = async (ms = 90000) => { await page.waitForSelector('button[aria-label="停止"]', { state: "detached", timeout: ms }) }
async function sendText(t: string) { await box().fill(t); const t0 = Date.now(); await page.keyboard.press("Enter"); return t0 }
/** 从发送到界面出现某个状态的时间。 */
async function until(sel: string, t0: number, ms = 30000) { await page.waitForSelector(sel, { timeout: ms }); return Date.now() - t0 }

await page.goto(g.launchUrl); await enterResearch(page)
await page.evaluate(async () => {
  await fetch("/api/workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "默认项目" }) })
})
await page.reload(); await page.getByLabel("研究问题").waitFor({ timeout: 15000 })

// 1. 首字前的等待：模型 3 秒后才开始输出，界面在这 3 秒里显示什么
queue.push(text("你好！我是 Kausal 研究助手。你可以上传数据、描述研究问题，我会边做边告诉你进展，拿不准的地方会先问你。", 3000))
let t0 = await sendText("你好，介绍一下你能做什么")
notes.userMsgShownMs = await until("[role=log] >> text=你好，介绍一下你能做什么", t0)
notes.stopButtonMs = await until('button[aria-label="停止"]', t0)
await page.waitForTimeout(1200); notes.waitingStateText = (await page.locator("main").innerText()).split("\n").filter((x) => /正在|思考|研究/.test(x)).slice(0, 4)
await shot("ux-01-waiting-first-token")
notes.firstTextMs = await until("text=我是 Kausal", t0)
await page.waitForTimeout(500); await shot("ux-02-streaming")
await idle(); notes.turn1TotalMs = Date.now() - t0

// 2. 长回答（含 Markdown 列表、代码、表格），回答中途向上滚动：不应被拉回底部；出现“回到底部”
const long = Array.from({ length: 14 }, (_, i) => `### 第 ${i + 1} 部分\n\n这是一段比较长的说明文字，用来测试长回答时的滚动体验，模型会一段一段地写出来。\n\n- 要点 A\n- 要点 B\n`).join("\n") + "\n```python\nprint('hello')\n```\n\n| 列 | 值 |\n|---|---:|\n| a | 1.00 |\n| b | 2.50 |\n"
queue.push(text(long, 800, "用户想看一个长回答。我分几个部分写，每部分有要点。"))
t0 = await sendText("给我一个很长的回答，测试一下滚动")
await page.waitForSelector("text=第 3 部分", { timeout: 30000 })
const sc = page.locator("[role=log]").locator("xpath=..")
await page.mouse.move(800, 400); await page.mouse.wheel(0, -500); await page.waitForTimeout(1500)
notes.scrollHeldWhileStreaming = await sc.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight > 200)
notes.backToBottomShown = await page.getByRole("button", { name: "回到底部" }).count() === 1
await shot("ux-03-scrolled-up-while-streaming")
await idle(); await page.getByRole("button", { name: "回到底部" }).click().catch(() => {}); await page.waitForTimeout(600); await shot("ux-04-long-answer-done"); await pos("after-long")

// 3. 多步命令（含失败）+ 思考
queue.push(exec("ls -la && echo 准备", "先看看当前目录里有什么。"), exec("cat 不存在的文件.txt"), exec("python -c \"import time; [print(i) or time.sleep(0.5) for i in range(6)]\"", "上一步失败了，换个方式。"), text("三步都跑完了：第二步因为文件不存在失败，我换了方法继续。", 400))
t0 = await sendText("随便跑几个命令演示一下过程显示")
await page.waitForSelector("text=time.sleep", { timeout: 30000 }); await page.waitForTimeout(800); await shot("ux-05-steps-live"); await pos("steps-live")
await idle(); notes.turn3TotalMs = Date.now() - t0; await page.waitForTimeout(300); await shot("ux-06-steps-done"); await pos("steps-done")

// 4. 模型提问 → 键盘作答
queue.push(tool("request_user_input", { questions: [{ id: "q", header: "确认", question: "你想要简短的回答还是详细的回答？", options: [{ label: "简短", description: "几句话说完" }, { label: "详细", description: "分点展开" }] }] }, 800, "用户没说要多详细，先问一下。"), text("好的，那我简短回答：这是一次界面测试。", 300))
t0 = await sendText("解释一下你是怎么工作的")
notes.questionShownMs = await until("text=你想要简短的回答还是详细的回答", t0)
await page.waitForTimeout(400); await shot("ux-07-question")
notes.composerDisabledWhileAsking = await page.getByRole("button", { name: /^发送/ }).isDisabled().catch(() => "无按钮")
// 不点页面，直接按键：刚发完消息焦点还在输入框，提问卡出现时应让出焦点
notes.composerBlurredOnQuestion = await page.evaluate(() => document.activeElement?.tagName !== "TEXTAREA")
await page.keyboard.press("1"); await page.keyboard.press("Enter")
await page.waitForSelector("text=这是一次界面测试", { timeout: 30000 }); notes.answeredByKeyboard = true; await idle(); await shot("ux-08-after-answer"); await pos("after-answer")

// 5. 运行中插话，然后停止
queue.push(exec("sleep 8 && echo done", "先跑一个慢命令。"), text("收到你的补充，我改成只看前 10 行。", 300))
t0 = await sendText("跑一个慢一点的任务")
await page.waitForSelector("text=sleep 8", { timeout: 30000 }); await page.waitForTimeout(500)
await box().fill("改成只看前 10 行"); await shot("ux-09-steer-typing"); await page.keyboard.press("Control+Enter")
notes.steerShownMs = await until("text=运行中补充", Date.now())
await page.waitForTimeout(400); await shot("ux-10-steer-sent"); await pos("steer")
await idle(); notes.steerReplyVisible = (await page.locator("[role=log]").innerText()).includes("收到你的补充")
queue.push(exec("sleep 20", "很长的任务"))
await sendText("再跑一个很长的任务"); await page.waitForSelector("text=sleep 20", { timeout: 30000 }); await page.waitForTimeout(800)
const s0 = Date.now(); await page.getByRole("button", { name: "停止" }).click(); await idle(15000); notes.stopTookMs = Date.now() - s0
await page.waitForTimeout(400); await shot("ux-11-stopped")
notes.stoppedMarker = await page.locator("[role=log]").getByText("已停止", { exact: true }).count(); await pos("stopped")

// 6. 上游出错：429（Codex 会重试）→ 成功；之后 500 连续失败 → 错误提示与重试
queue.push({ status: 429 }, text("限流之后重试成功了。", 200))
t0 = await sendText("测试一下限流")
await page.waitForSelector("text=限流之后重试成功了", { timeout: 60000 }); notes.rateLimitRecoveredMs = Date.now() - t0; await idle(); await pos("ratelimit")
for (let i = 0; i < 60; i++) queue.push({ status: 500 })
t0 = await sendText("测试一下服务端错误")
await page.waitForSelector("[role=alert]", { timeout: 120000 }); notes.errorShownMs = Date.now() - t0
notes.errorText = (await page.locator("[role=alert]").first().innerText()).slice(0, 160)
notes.retryButton = await page.getByRole("button", { name: "重试" }).count()
await idle(120000).catch(() => {}); await page.waitForTimeout(400)
notes.finalErrorText = (await page.locator("[role=alert]").first().innerText().catch(() => "")).slice(0, 160); notes.retryButtonFinal = await page.getByRole("button", { name: "重试" }).count()
notes.pinnedAtBottom = await page.locator("[role=log]").locator("xpath=..").evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 80)
await shot("ux-12-error")
queue.length = 0

// 7. 刷新：回合进行中刷新页面
queue.push(text("这是一段会被刷新打断显示的回答，".repeat(30), 300))
await sendText("刷新测试"); await page.waitForSelector("text=这是一段会被刷新", { timeout: 30000 })
const r0 = Date.now(); await page.reload(); await page.waitForSelector("[role=log]", { timeout: 20000 }); notes.reloadRestoreMs = Date.now() - r0
notes.runningAfterReload = await page.getByRole("button", { name: "停止" }).waitFor({ timeout: 5000 }).then(() => true).catch(() => false)
await idle(); notes.answerCompleteAfterReload = (await page.locator(".prose-ks").last().innerText()).length > 100

// 8. 方案模式（通过首页上方模式选择器切换，输入框内无重复“先出方案”按钮）
await page.getByRole("button", { name: "新建研究", exact: true }).click()
await page.getByRole("button", { name: /^研究模式：/ }).click()
await page.getByRole("menuitemradio", { name: /方案模式/ }).click()
queue.push(text("我先列个方案，你确认后再做。\n<proposed_plan>\n## 目标\n测试方案卡的显示\n\n## 步骤\n1. 第一步\n2. 第二步\n</proposed_plan>\n", 600))
await sendText("帮我规划一下怎么测试这个界面"); await page.getByRole("region", { name: "研究方案" }).waitFor({ timeout: 30000 }); await idle(); await page.waitForTimeout(300); await shot("ux-13-plan")

// 9. 窄屏
await page.setViewportSize({ width: 390, height: 800 }); await page.waitForTimeout(400); await shot("ux-14-narrow")
notes.narrowNoHScroll = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
notes.narrowStillPinned = await page.getByRole("button", { name: "回到底部" }).count() === 0
// 多行输入
await box().fill("第一行\n第二行\n第三行\n第四行\n第五行\n第六行\n第七行\n第八行\n第九行\n第十行"); await page.waitForTimeout(200); await shot("ux-15-narrow-multiline")
notes.composerHeightPx = await box().evaluate((e) => e.getBoundingClientRect().height)

notes.errors = errors
console.log("UXNOTES " + JSON.stringify(notes))
const n = notes as any
check(`发送后 ${BUDGET.userMsgShownMs}ms 内看到自己的消息和停止按钮`, n.userMsgShownMs < BUDGET.userMsgShownMs && n.stopButtonMs < BUDGET.userMsgShownMs, `${n.userMsgShownMs}/${n.stopButtonMs}`)
check("等首字时对话里有“正在思考”", n.waitingStateText.includes("正在思考"), n.waitingStateText)
check("流式时向上滚动：停止跟随并出现“回到底部”", n.backToBottomShown === true)
check("提问、作答、插话、停止、限流各阶段之后都贴着最新内容", n.pos.every((p: string) => { const [a, b] = p.split(":")[1]!.split("/").map(Number); return b! - a! < 80 }), n.pos)
check("提问卡出现时空输入框让出焦点，数字键直接可用", n.composerBlurredOnQuestion === true, n.composerBlurredOnQuestion)
check("按数字键选好后 Enter 提交", n.answeredByKeyboard === true)
check("插话立即显示", n.steerShownMs < 500, n.steerShownMs)
check(`停止在 ${BUDGET.stopTookMs}ms 内生效`, n.stopTookMs < BUDGET.stopTookMs, n.stopTookMs)
check("被停止的回合标出“已停止”", n.stoppedMarker === 1, n.stoppedMarker)
check("限流后自动重试成功", n.rateLimitRecoveredMs < 15000, n.rateLimitRecoveredMs)
check("重试中的提示是中文", /正在自动重试/.test(n.errorText), n.errorText)
check("最终失败：中文说明 + “重试”按钮，对话仍贴底", /自动重试后仍然失败/.test(n.finalErrorText) && n.retryButtonFinal === 1 && n.pinnedAtBottom, `${n.finalErrorText} ${n.retryButtonFinal} ${n.pinnedAtBottom}`)
check("运行中刷新：恢复为运行中，回答完整", n.runningAfterReload && n.answerCompleteAfterReload)
check("窄屏无横向滚动、缩放后仍贴底", n.narrowNoHScroll && n.narrowStillPinned, `${n.narrowNoHScroll}/${n.narrowStillPinned}`)
check("多行输入最高 240px", n.composerHeightPx <= 241, n.composerHeightPx)
check("页面无脚本错误", errors.length === 0, errors.join(" | "))
await browser.close(); g.stop(); upstream.stop(true); finish()
