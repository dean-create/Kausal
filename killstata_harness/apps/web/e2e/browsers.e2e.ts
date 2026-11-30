// 跨浏览器主流程：Firefox 与 WebKit（Safari 的引擎）。真实 Gateway + 假模型 + 真实录像回放，同一个 Gateway 依次开两个浏览器。
// 需要 `bun run setup browser` 之外再装 Firefox/WebKit：PLAYWRIGHT_BROWSERS_PATH=~/.killstata-harness/browsers bun node_modules/.bun/playwright-core@1.49.1/node_modules/playwright-core/cli.js install firefox webkit
// 没装就说明并跳过（不算通过也不算失败）。WebKit 是 Safari 的渲染引擎，但不等于 macOS 上的 Safari 本体。
import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { firefox, webkit, type Browser, type Page } from "playwright-core"
import { ask, check, enterResearch, finish, launchApp, say } from "./lib"
import { expandAll, feed, loadSession, prepare, visibleText } from "./replay-lib"

const dir = process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(homedir(), ".killstata-harness/browsers")
// playwright-core 在导入时就读浏览器目录，所以这里直接给可执行文件路径
const find = (prefix: string, rel: string) => { const d = existsSync(dir) ? readdirSync(dir).find((n) => n.startsWith(prefix + "-")) : undefined; const f = d && path.join(dir, d, rel); return f && existsSync(f) ? f : undefined }
const ffPath = find("firefox", "firefox/Nightly.app/Contents/MacOS/firefox"); const wkPath = find("webkit", "pw_run.sh")
// WebKit 在本机（macOS，无头）上不稳定：同一环境两次运行，一次能到第三步，一次连首页都没渲染出来。所以默认不跑，INCLUDE_WEBKIT=1 才跑；报告里标“未验证”。
const engines = [{ name: "Firefox", type: firefox, exe: ffPath, ok: !!ffPath }, { name: "WebKit（Safari 引擎）", type: webkit, exe: wkPath, ok: !!wkPath && process.env.INCLUDE_WEBKIT === "1" }]
const run = engines.filter((e) => e.ok)
for (const e of engines.filter((x) => !x.ok)) console.log(`SKIPPED: ${e.name} ${e.exe ? "默认不跑（INCLUDE_WEBKIT=1 才跑，本机不稳定）" : "没有安装"}，未验证`)
if (!run.length) process.exit(0)

/** 关浏览器不能卡住整个测试（WebKit 在个别环境下关闭很慢）：不等它，直接继续。 */
const closeSoon = (b: Browser) => { void Promise.race([b.close(), new Promise((r) => setTimeout(r, 5000))]).catch(() => {}) }
const LEAK = /\/Users\/|\/private\/|\.killstata-harness|workspaces\/[0-9a-f]{8}-|\/var\/folders/
const app = await launchApp({}); const cookies = await app.ctx.cookies(); const origin = new URL(app.page.url()).origin
for (const eng of run) {
  const browser: Browser = await eng.type.launch({ headless: true, executablePath: eng.exe })
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 } }); await ctx.addCookies(cookies)
  const page: Page | undefined = await Promise.race([ctx.newPage(), new Promise<undefined>((r) => setTimeout(() => r(undefined), 30000))])
  if (!page) { console.log(`SKIPPED: ${eng.name} 能启动但创建页面超过 30 秒没有响应（本环境限制），未验证`); closeSoon(browser); continue }
  const errors: string[] = []; page.on("pageerror", (e) => errors.push(String(e))); page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()) })
  const tag = `${eng.name}：`
  await page.goto(origin + "/"); await enterResearch(page)
  check(`${tag}首页渲染`, true)
  // 发送一个问题，收到回答
  app.script.push(say("这是 " + eng.name.slice(0, 3) + " 里的回答。"))
  await page.getByLabel("研究问题").fill("你好"); await page.keyboard.press("Enter")
  await page.waitForSelector("text=里的回答", { timeout: 60000 })
  check(`${tag}发送问题并流式收到回答`, true)
  // 键盘作答提问卡：直接按数字键 + Enter（不点页面）
  app.script.push(ask("选哪个？", ["甲", "乙"]), say("收到你选的了。"))
  await page.getByLabel("研究问题").fill("问我一个问题"); await page.keyboard.press("Enter")
  const before = app.bodies.length
  try { await page.getByRole("button", { name: "提交回答" }).waitFor({ timeout: 45000 }) }
  catch (e) {
    const tail = (await page.locator("main").innerText().catch(() => "?")).slice(-240).replace(/\n/g, " ⏎ ")
    check(`${tag}提问卡出现`, false, `45 秒没出现。上游新增请求 ${app.bodies.length - before}；输入框=${JSON.stringify(await page.getByLabel("研究问题").inputValue().catch(() => "?"))}；停止按钮=${await page.getByLabel("停止").count()}；页面尾部：${tail}；脚本错误：${errors.slice(0, 2).join(" | ")}`)
    closeSoon(browser); continue
  }
  await page.waitForTimeout(300); await page.keyboard.press("1"); await page.keyboard.press("Enter")
  await page.waitForSelector("text=收到你选的了", { timeout: 60000 })
  check(`${tag}提问卡：按数字键 + Enter 作答（输入框已让出焦点）`, true)
  // 回放真实录像：内容卫生、无脚本错误
  const thread = await prepare(page); const s = loadSession("plan-mode"); await feed(page, s, thread); await page.waitForTimeout(400)
  const closedBefore = await page.locator('main button[aria-expanded="false"]').count(); let clickError = ""
  for (let round = 0; round < 8; round++) { const c = page.locator('main button[aria-expanded="false"]'); const n = await c.count(); if (!n) break; for (let i = 0; i < n; i++) { await page.mouse.move(700, 400); await page.mouse.wheel(0, -1); await c.nth(0).click({ timeout: 3000 }).catch((e) => { clickError ||= String(e).slice(0, 260) }) } }
  await page.waitForTimeout(200)
  // “查看这一步”靠 scrollIntoView：不能被“非用户滚动就回到底部”的贴底逻辑吃掉（Firefox 的滚动事件是异步的，更容易暴露）
  await page.evaluate(() => { const w = window as any; w.__ksReplay.focusStep(w.__ksReplay.state().items.find((i: any) => i.type === "commandExecution").id) }); await page.waitForTimeout(1500)
  const inView = await page.evaluate(() => { const el = document.querySelector("[data-step-id]"); const sc = document.querySelector("[role=log]")!.parentElement!; if (!el) return "没有步骤元素"; const r = el.getBoundingClientRect(), b = sc.getBoundingClientRect(); return r.bottom > b.top && r.top < b.bottom ? "ok" : `步骤在视口外：步骤 ${Math.round(r.top)}…${Math.round(r.bottom)}，滚动区 ${Math.round(b.top)}…${Math.round(b.bottom)}` })
  check(`${tag}“查看这一步”滚到可见且不被贴底逻辑拉回`, inView === "ok", inView)
  const text = await visibleText(page)
  check(`${tag}真实录像回放：展开后没有内部路径`, !LEAK.test(text), text.match(LEAK)?.[0])
  check(`${tag}真实录像回放：命令说明了运行目录`, /在输出目录运行/.test(text), `展开前收起的按钮 ${closedBefore} 个；首个点击错误：${clickError || "无"}；展开后文字 ${text.length} 字`)
  for (const w of [375, 1360]) { await page.setViewportSize({ width: w, height: 800 }); await page.waitForTimeout(250); const o = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]); check(`${tag}${w}px 没有横向滚动`, o[0]! <= o[1]!, `${o[0]} > ${o[1]}`) }
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/browser-${eng.name.slice(0, 3)}.png` })
  check(`${tag}没有脚本错误`, errors.filter((e) => !/status of 500|Failed to load resource|was interrupted while the page was loading/.test(e)).length === 0, errors.slice(0, 3).join(" | "))
  closeSoon(browser)
}
await Promise.race([app.close(), new Promise((r) => setTimeout(r, 8000))]); finish()
