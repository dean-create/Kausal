import { rejectLegacyRealEntry } from "../../../evals/runner/experiment"
rejectLegacyRealEntry("web-real")
// 以下保留旧走查作历史；未来真实Web批次另接受控入口，无审批不读取key或启动浏览器。
// 真实模型的对话窗口体验走查（花钱，不在默认回归里）：bun apps/web/e2e/real.ts
// 需要 DEEPSEEK_API_KEY（环境变量或 killstata_harness/.env，由 bun 自动读取）；只聊天，不做计量研究。密钥不输出。
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { chromium } from "playwright-core"
import { chromePath } from "../../gateway/src/env"
import { enterResearch } from "./lib"

if (!process.env.DEEPSEEK_API_KEY) { console.log("SKIPPED: 未设置 DEEPSEEK_API_KEY，真实模型走查未运行（未验证）"); process.exit(0) }
if (!chromePath()) { console.log("SKIPPED: 没有 Chromium（bun run setup browser）"); process.exit(0) }
process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(tmpdir(), "ks-real-")); delete process.env.UPSTREAM_BASE_URL
const OUT = process.env.SHOTS; const dark = process.env.E2E_DARK === "1"
const { startGateway } = await import("../../gateway/src/http")
const g = startGateway({ port: 0 })
const browser = await chromium.launch({ executablePath: chromePath()!, headless: true })
const page = await (await browser.newContext({ viewport: { width: 1360, height: 860 }, colorScheme: dark ? "dark" : "light" })).newPage()
const errors: string[] = []; page.on("pageerror", (e) => errors.push(String(e))); page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()) })
const R: Record<string, unknown> = {}
const shot = async (n: string) => { if (OUT) await page.screenshot({ path: `${OUT}/real-${n}${dark ? "-dark" : ""}.png` }) }
const box = () => page.getByLabel("研究问题")
const idle = async (ms = 120000) => { await page.waitForSelector('button[aria-label="停止"]', { timeout: 8000 }).catch(() => {}); await page.waitForSelector('button[aria-label="停止"]', { state: "detached", timeout: ms }).catch(() => {}) }
/** 等本轮出现新的回答文字（超过 n 个字）：以发送前的回答条数为基线，避免把上一轮旧文字当成本轮输出。 */
const grow = async (base: number, n: number, ms = 60000) => {
  const end = Date.now() + ms
  while (Date.now() < end) { const c = await count(); if (c > base && (await prose().innerText()).length > n) return; await page.waitForTimeout(80) }
}
const count = () => page.locator(".prose-ks").count()
/** 等本轮结束；途中出现模型提问就按 1 回答（记录次数与耗时），出现审批就允许一次。 */
const handled = { asked: 0, approvals: 0 }
async function settle(ms = 120000) {
  const end = Date.now() + ms
  await page.waitForSelector('button[aria-label="停止"]', { timeout: 8000 }).catch(() => {})
  while (Date.now() < end) {
    if (!(await page.locator('button[aria-label="停止"]').count())) return true
    if (await page.getByRole("button", { name: "提交回答" }).count()) { handled.asked++; await page.keyboard.press("1"); await page.keyboard.press("Enter"); await page.waitForTimeout(600) }
    else if (await page.getByRole("button", { name: "允许一次" }).count()) { handled.approvals++; await page.getByRole("button", { name: "允许一次" }).click(); await page.waitForTimeout(600) }
    else await page.waitForTimeout(150)
  }
  return false
}
const prose = () => page.locator(".prose-ks").last()
async function send(t: string) { await box().fill(t); const t0 = Date.now(); await page.keyboard.press("Enter"); return t0 }
const notice = async () => (await page.locator("main [role=alert], main [role=status]").allInnerTexts().catch(() => [])).join(" | ").slice(0, 200)
async function newChat() { await page.goto(g.launchUrl.split("?")[0] + "?" + g.launchUrl.split("?")[1]).catch(() => {}); }

await page.goto(g.launchUrl); await enterResearch(page)

// 1. 首字延迟、输出速度、总时长
{
  const t0 = await send("用三句话介绍你自己，不要用列表。")
  await page.waitForSelector("[role=log] >> text=用三句话介绍你自己", { timeout: 10000 }); const userMs = Date.now() - t0
  let first = 0, lastLen = 0, lastT = 0, maxGap = 0
  const end = Date.now() + 90000
  while (Date.now() < end) {
    const n = await page.locator(".prose-ks").count() ? (await prose().innerText()).length : 0
    if (n && !first) first = Date.now() - t0
    if (n !== lastLen) { if (lastT) maxGap = Math.max(maxGap, Date.now() - lastT); lastLen = n; lastT = Date.now() }
    if (!(await page.locator('button[aria-label="停止"]').count())) break
    await page.waitForTimeout(80)
  }
  const total = Date.now() - t0
  R["1_greeting"] = { userMsgMs: userMs, firstTextMs: first, totalMs: total, chars: lastLen, charsPerSec: lastLen && first ? Math.round(lastLen / ((total - first) / 1000)) : null, maxStallMs: maxGap, notice: await notice() }
  R["1_text"] = (await prose().innerText()).slice(0, 160)
  await shot("1-greeting")
}

// 2. 长输出时往上翻：是否被拉回
{
  const b = await count(); const t0 = await send("写一段约 400 字的短文，主题是为什么做研究要先把问题问清楚。分成 4 段。")
  await grow(b, 120)
  const sc = page.locator("[role=log]").locator("xpath=..")
  await sc.hover(); await page.mouse.wheel(0, -2000)
  const top0 = await sc.evaluate((e) => Math.round(e.scrollTop)); await page.waitForTimeout(2500)
  const top1 = await sc.evaluate((e) => Math.round(e.scrollTop))
  const stillRunning = (await page.locator('button[aria-label="停止"]').count()) > 0
  R["2_scrollUp"] = { afterWheel: top0, after2_5s: top1, heldPosition: Math.abs(top1 - top0) < 40, wasStillStreaming: stillRunning, backToBottomButton: await page.getByLabel("回到底部").count() }
  await shot("2-scrolled-up")
  await page.getByLabel("回到底部").click().catch(() => {}); await idle(); R["2_totalMs"] = Date.now() - t0
}

// 3. 运行中插话
{
  const b = await count(); await send("写一个 300 字的故事，主角是一只猫。")
  await page.waitForSelector('button[aria-label="停止"]', { timeout: 10000 })
  await grow(b, 30)
  const t1 = Date.now(); await box().fill("补充：主角改成一只狗。"); await page.keyboard.press("Enter")
  await page.waitForSelector("[role=log] >> text=补充：主角改成一只狗", { timeout: 8000 }); const shown = Date.now() - t1
  await idle()
  const last = (await page.locator(".prose-ks").allInnerTexts()).slice(b).join("\n")
  R["3_steer"] = { supplementShownMs: shown, newAnswers: (await count()) - b, mentionsDog: /狗/.test(last), mentionsCat: /猫/.test(last), notice: await notice() }
  await shot("3-steer")
}

// 4. 停止
{
  const b = await count(); await send("写一个 500 字的故事，主角是一只兔子。")
  await page.waitForSelector('button[aria-label="停止"]', { timeout: 10000 }); await grow(b, 40)
  const textBeforeStop = (await count()) > b; const t1 = Date.now(); await page.getByLabel("停止").click()
  await page.waitForSelector('button[aria-label="停止"]', { state: "detached", timeout: 15000 }); const stopMs = Date.now() - t1
  await page.waitForTimeout(300)
  R["4_stop"] = { textBeforeStop, stopMs, stoppedMarker: await page.getByText("已停止").count(), partialKept: (await count()) > b ? (await prose().innerText()).length : 0 }
  await shot("4-stopped")
}

// 5. 先出方案
{
  const tog = page.getByRole("button", { name: "先出方案" })
  await tog.click(); const pressedBefore = await tog.getAttribute("aria-pressed")
  const t0 = await send("我想比较两种学习方法对考试成绩的影响，先给我一个简短的分析方案，不要执行。")
  await settle()
  const card = await page.getByRole("button", { name: /按此执行/ }).count()
  R["5_plan"] = { pressedBefore, totalMs: Date.now() - t0, planCard: card, pressedAfter: (await tog.count()) ? await tog.getAttribute("aria-pressed") : "无开关", notice: await notice() }
  await shot("5-plan")
  if (card) {
    await page.getByRole("button", { name: /按此执行/ }).click(); await page.waitForTimeout(600)
    R["5_executeStarted"] = (await page.locator('button[aria-label="停止"]').count()) > 0
    await settle()
  } else R["5_noCardAnswer"] = (await prose().innerText()).slice(0, 120)
  if ((await tog.count()) && (await tog.getAttribute("aria-pressed")) === "true") await tog.click()
}

// 6. 模型主动提问
{
  const a0 = handled.asked; const t0 = Date.now()
  await box().fill("我想给朋友推荐一本书，但你不知道他的口味。请不要猜，用提问工具问我他喜欢哪类书（给出 3 个选项），拿到答案后再推荐一本。"); await page.keyboard.press("Enter")
  const asked = await page.waitForSelector("text=提交回答", { timeout: 60000 }).then(() => true).catch(() => false)
  const afterMs = Date.now() - t0
  if (asked) {
    await shot("6-ask")
    const logTailVisible = await page.evaluate(() => { const l = document.querySelector("[role=log]")!.parentElement!; return Math.round(l.scrollHeight - l.scrollTop - l.clientHeight) })
    await page.keyboard.press("1"); await page.keyboard.press("Enter"); handled.asked++
    await page.waitForSelector("text=提交回答", { state: "detached", timeout: 5000 }).catch(() => {})
    await settle(); R["6_ask"] = { asked, afterMs, distFromBottomWhenAsked: logTailVisible, decisionLine: await page.getByText("已确认").count(), final: (await prose().innerText()).slice(0, 100) }
  } else { await settle(); R["6_ask"] = { asked, afterMs, reply: (await prose().innerText()).slice(0, 100) } }
}

// 7. 一次最小的命令步骤（不涉及研究）
{
  const t0 = await send("运行命令 echo hello-ux 并告诉我输出。")
  const needApprove = await page.waitForSelector("text=允许一次", { timeout: 30000 }).then(() => true).catch(() => false)
  if (needApprove) { await shot("7-approval"); await page.getByRole("button", { name: "允许一次" }).click() }
  await settle()
  R["7_command"] = { needApprove, totalMs: Date.now() - t0, stepSummary: await page.getByText(/运行了 \d+ 步/).first().innerText().catch(() => "无"), answer: (await prose().innerText()).slice(0, 100) }
  await shot("7-command")
}

// 8. 运行中刷新
{
  await send("数到 20，每个数字单独一行。")
  await page.waitForSelector('button[aria-label="停止"]', { timeout: 10000 }); await page.waitForTimeout(1500)
  await page.reload(); await page.waitForSelector("[role=log]", { timeout: 15000 })
  const resumed = (await page.locator('button[aria-label="停止"]').count()) > 0 || (await page.locator('button[aria-label="发送"]').count()) > 0
  await settle(); R["8_reload"] = { uiBack: resumed, finalHas20: /20/.test(await prose().innerText().catch(() => "")) }
}

R.autoHandled = handled; R.pageErrors = errors.slice(0, 5)
console.log(JSON.stringify(R, null, 2))
await browser.close(); g.stop(); process.exit(0)
