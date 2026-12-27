// 首次导览/演示隔离：真实 Gateway + 浏览器，素材是本套件自己的静态夹具，上游始终本机假服务。
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { chromium, type Page } from "playwright-core"
import { check, finish, needBrowser } from "./lib"
import { DEMO_ID, DEMO_ROOT, type DemoRecording } from "../src/demo-format"

needBrowser()
const data = mkdtempSync(path.join(tmpdir(), "ks-onboarding-"))
process.env.KILLSTATA_DATA_DIR = data
let providerCalls = 0, modelDiscoveryCalls = 0
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  const u = new URL(req.url)
  if (req.method === "GET" && u.pathname.endsWith("/models")) {
    modelDiscoveryCalls++
    return Response.json({ data: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", input_modalities: ["text"] }] })
  }
  providerCalls++
  return new Response("offline-only", { status: 503 })
} })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
delete process.env.DEEPSEEK_API_KEY
const { startGateway } = await import("../../gateway/src/http")
const g = startGateway({ port: 0 }), origin = `http://127.0.0.1:${g.server.port}`
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH!, headless: true })
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
function tree(dir: string): string {
  const rows: string[] = []
  const walk = (d: string) => { for (const n of readdirSync(d).sort()) { const f = path.join(d, n), st = lstatSync(f); if (st.isDirectory()) walk(f); else rows.push(`${path.relative(dir, f)}:${st.mode}:${sha(readFileSync(f))}`) } }
  walk(dir); return rows.join("\n")
}
const initial = tree(data)
// 普通运行保留原生CSP；独立axe运行只为注入本机审计脚本绕过CSP，不修改产品响应头。
const axe = process.env.ONBOARDING_AXE === "1"
async function inspect(page: Page, name: string) {
  if (process.env.SHOTS) { mkdirSync(process.env.SHOTS, { recursive: true }); await page.screenshot({ path: path.join(process.env.SHOTS, name + ".png") }) }
  if (!axe) return
  await page.addScriptTag({ path: path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js") })
  const bad = await page.evaluate(async () => {
    const result = await (window as any).axe.run(document, { resultTypes: ["violations"] })
    return result.violations.filter((v: any) => ["serious", "critical"].includes(v.impact)).map((v: any) => `${v.id}: ${v.nodes.map((n: any) => n.target.join(" ")).join(" | ")}`)
  })
  check(`首次导览/演示axe：${name}`, bad.length === 0, bad.join("\n"))
}
const thread = "demo-fixture", turn = "demo-turn"
const recording: DemoRecording = {
  schema: "killstata_demo_recording", version: 1,
  meta: { id: DEMO_ID, title: "合成两表面板", source: "scripted-offline", thread, note: "本套件静态夹具，非真实模型表现。",
    toolchain: { codexVersion: "fixture", pythonVersion: "fixture", engineDigest: "0".repeat(64) },
    facts: { leftRows: 48, rightRows: 50, matchedRows: 48, entityCount: 8, years: [2015, 2020], feCoefficient: 2.5 } },
  events: [
    { t: 0, ev: { seq: 1, type: "turn.started", threadId: thread, turnId: turn } },
    { t: 10, ev: { seq: 2, type: "item.completed", threadId: thread, turnId: turn, item: { id: "demo-user", type: "userMessage", content: [{ type: "text", text: "合并两份合成数据，按实体和年份做固定效应回归。" }] } } },
    { t: 100, ev: { seq: 3, type: "item.completed", threadId: thread, turnId: turn, item: { id: "demo-command", type: "commandExecution", command: "python analysis.py", cwd: "outputs", status: "completed", exitCode: 0, durationMs: 20, aggregatedOutput: "匹配 48 行；仅右表 2 行。" } } },
    { t: 300, ev: { seq: 4, type: "item.completed", threadId: thread, turnId: turn, item: { id: "demo-plan", type: "plan", text: "检查连接键，再拟合固定效应。" } } },
    { t: 400, ev: { seq: 5, type: "interaction.requested", interaction: { id: "demo-question", threadId: thread, turnId: turn, kind: "question", questions: [{ id: "q", header: "预设确认", question: "按实体聚类？", isOther: false, options: [{ label: "是", description: "录制时预设" }] }] } } },
    { t: 1600, ev: { seq: 6, type: "result.saved", result: { id: "demo-result", threadId: thread, turnId: turn, path: "outputs/result.json", modifiedAt: 0, itemId: "demo-command", summary: { label: "演示固定效应", library: "pyfixest", modelClass: "Feols", dependent: "y", spec: "y ~ x | unit_id + year", vcovType: "CRV1", nobs: 48, clusters: { variables: ["unit_id"], counts: { unit_id: 8 } }, fixedEffects: ["unit_id", "year"], termCount: 1, terms: [{ name: "x", estimate: 2.5, stdError: 0.1, p: 0.1 }] } } } },
    { t: 1700, ev: { seq: 7, type: "interaction.resolved", threadId: thread, interactionId: "demo-question" } },
    { t: 1800, ev: { seq: 8, type: "item.completed", threadId: thread, turnId: turn, item: { id: "demo-answer", type: "agentMessage", text: "合成示例完成：匹配48行，固定效应系数2.5。" } } },
    { t: 1900, ev: { seq: 9, type: "turn.completed", threadId: thread, turnId: turn, status: "completed" } },
  ],
}
const files = new Map<string, Uint8Array>([["inputs/predictors.csv", new TextEncoder().encode("unit_id,year,x\nU1,2015,1\n")]])
const bytes = new TextEncoder().encode(JSON.stringify(recording))
const manifest = { schema: "killstata_demo_manifest", version: 1, id: DEMO_ID, recording: { path: "recording.json", sha256: sha(bytes), bytes: bytes.length }, files: [...files].map(([p, b]) => ({ path: p, sha256: sha(b), bytes: b.length, role: "input" })) }
let fault = ""
try {
  for (const configured of [false, true]) {
    if (configured) process.env.DEEPSEEK_API_KEY = "fake-onboarding-key"; else delete process.env.DEEPSEEK_API_KEY
    const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, colorScheme: configured ? "dark" : "light", bypassCSP: axe })
    await ctx.addCookies([{ name: "ks_session", value: g.session, url: origin, httpOnly: true, sameSite: "Strict" }])
    const page = await ctx.newPage(), apiCalls: string[] = [], eventSources: string[] = [], errors: string[] = []
    if (axe) await page.emulateMedia({ reducedMotion: "reduce" })
    page.on("request", (r) => { if (new URL(r.url()).pathname.startsWith("/api")) apiCalls.push(r.url()); if (r.resourceType() === "eventsource") eventSources.push(r.url()) })
    page.on("pageerror", (e) => errors.push(String(e)))
    await page.route(`${origin}${DEMO_ROOT}/**`, async (r) => {
      const p = new URL(r.request().url()).pathname.slice(DEMO_ROOT.length + 1)
      if (p === "manifest.json") { const m = structuredClone(manifest); if (fault === "path") m.files[0]!.path = "../private.csv"; if (fault === "hash") m.recording.sha256 = "f".repeat(64); if (fault === "schema") m.version = 99; if (fault === "size") m.recording.bytes = 100_000_000; await r.fulfill({ contentType: "application/json", body: fault === "json" ? "{" : JSON.stringify(m) }); return }
      if (fault === "missing") { await r.fulfill({ contentType: "text/html", body: "<!doctype html><html>SPA fallback</html>" }); return }
      const b = p === "recording.json" ? bytes : files.get(p)
      await r.fulfill({ status: b ? 200 : 404, contentType: "application/octet-stream", body: b ? Buffer.from(b) : "missing" })
    })
    await page.goto(`${origin}/?ks-welcome=1`)
    const welcome = await page.getByRole("button", { name: "查看录制演示", exact: true }).isVisible().catch(() => false)
    check(`显式导览页${configured ? "有" : "无"}密钥：展示两条入口`, welcome && await page.getByRole("button", { name: "使用自己的模型开始", exact: true }).isVisible())
    await page.waitForTimeout(400)
    check("首次页不请求API、不建立事件流、不创建研究", apiCalls.length === 0 && eventSources.length === 0 && tree(data) === initial)
    if (!welcome) { await ctx.close(); break }
    await inspect(page, `welcome-${configured ? "dark" : "light"}`)
    await page.evaluate(() => localStorage.setItem("ks.decisions", '{"existing":[{"question":"已有决定","answer":"保留","at":1}]}'))
    await page.getByRole("button", { name: "查看录制演示", exact: true }).click()
    await page.getByRole("button", { name: "暂停演示", exact: true }).waitFor()
    check("演示始终标明合成与预设来源", (await page.locator("body").innerText()).includes("录制演示 · 合成数据 · 预设流程"))
    await page.getByRole("button", { name: "暂停演示", exact: true }).click()
    const paused = await page.locator("[role=log]").innerText(); await page.waitForTimeout(350)
    check("暂停后内容不再前进", paused === await page.locator("[role=log]").innerText())
    await inspect(page, `demo-${configured ? "dark" : "light"}`)
    await page.getByRole("button", { name: "继续播放", exact: true }).click()
    await page.getByRole("main", { name: "研究对话", exact: true }).getByText("录制时的确认 · 预设回答", { exact: true }).waitFor()
    await page.evaluate(() => (document.activeElement as HTMLElement)?.blur())
    await page.keyboard.press("1"); await page.keyboard.press("Enter")
    check("录制确认不接受键盘授权", await page.getByRole("button", { name: "提交回答", exact: true }).count() === 0 && apiCalls.length === 0)
    await page.getByText("合成示例完成：匹配48行，固定效应系数2.5。", { exact: true }).waitFor()
    check("真实操作入口全部隐藏", await page.getByRole("button", { name: /^(发送|上传数据|停止|按此执行|修改方案|提交回答|允许一次|拒绝|重试|从这里换个设定重做)$/ }).count() === 0)
    await page.getByRole("button", { name: /运行了程序 · 1 步/ }).click()
    await page.getByRole("button", { name: /运行.*python analysis.py/ }).click()
    check("演示过程可以展开查看", await page.getByText("匹配 48 行；仅右表 2 行。", { exact: true }).isVisible())
    await page.getByRole("button", { name: "在画布中查看与比较", exact: true }).click()
    const demoResults = page.locator('section[aria-label="演示资料"] table.ks-three-line')
    await demoResults.waitFor()
    const demoResultsText = await demoResults.innerText()
    check("结果查看只使用演示内存投影", demoResultsText.includes("演示固定效应") && demoResultsText.includes("2.500") && demoResultsText.includes("CRV1") && apiCalls.length === 0, demoResultsText)
    await inspect(page, `demo-results-${configured ? "dark" : "light"}`)
    await page.getByRole("button", { name: "收起结果", exact: true }).click()
    await page.keyboard.press("1"); await page.keyboard.press("Enter")
    const dropped = await page.evaluateHandle(() => { const d = new DataTransfer(); d.items.add(new File(["a,b\n1,2\n"], "should-not-upload.csv", { type: "text/csv" })); return d })
    await page.dispatchEvent("main", "drop", { dataTransfer: dropped }); await dropped.dispose()
    await page.getByRole("button", { name: "重新播放", exact: true }).click()
    await page.getByText("合成示例完成：匹配48行，固定效应系数2.5。", { exact: true }).waitFor()
    check("重播不重复回答", await page.getByText("合成示例完成：匹配48行，固定效应系数2.5。", { exact: true }).count() === 1)
    await page.reload(); await page.getByRole("button", { name: "暂停演示", exact: true }).waitFor()
    await page.getByRole("button", { name: "退出演示", exact: true }).click()
    await page.getByRole("button", { name: "查看录制演示", exact: true }).waitFor(); await page.waitForTimeout(2200)
    check("直接演示、刷新、离开后无真实副作用", apiCalls.length === 0 && eventSources.length === 0 && providerCalls === 0 && modelDiscoveryCalls === 0 && g.workers.size === 0 && tree(data) === initial)
    check("演示不改已有浏览器决定", await page.evaluate(() => localStorage.getItem("ks.decisions")) === '{"existing":[{"question":"已有决定","answer":"保留","at":1}]}')
    check("375px无横向溢出且无脚本错误", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth) && errors.length === 0, errors)
    if (!configured) for (fault of ["json", "schema", "hash", "path", "size", "missing"]) {
      await page.goto(`${origin}/?ks-demo=1`); await page.getByRole("alert").filter({ hasText: "演示暂不可用" }).waitFor()
      check(`坏素材拒播：${fault}`, await page.getByRole("button", { name: "暂停演示", exact: true }).count() === 0 && apiCalls.length === 0)
    }
    fault = ""
    if (configured) {
      await page.getByRole("button", { name: "使用自己的模型开始", exact: true }).click()
      await page.getByText("今天研究什么？", { exact: true }).waitFor()
      await page.waitForTimeout(2200)
      check("明确选择真实入口后才启动App，演示内容不串入研究", apiCalls.length > 0 && await page.getByText("合成示例完成：匹配48行，固定效应系数2.5。", { exact: true }).count() === 0 && await page.getByRole("button", { name: "发送", exact: true }).count() === 1)
    }
    await ctx.close()
  }
  {
    const directCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" })
    await directCtx.addCookies([{ name: "ks_session", value: g.session, url: origin, httpOnly: true, sameSite: "Strict" }])
    const directPage = await directCtx.newPage()
    await directPage.goto(origin)
    await directPage.getByText("今天研究什么？", { exact: true }).waitFor({ timeout: 15_000 })
    const sawDemoBtn = await directPage.getByRole("button", { name: "查看录制演示", exact: true }).isVisible().catch(() => false)
    check("桌面端/本机首次直接访问根路径直达完整工作台（不弹录制演示导览）", !sawDemoBtn)
    await directCtx.close()
  }
} finally { await browser.close(); for (const w of g.workers.values()) await w.stopAndWait(); g.stop(); upstream.stop(true) }
check("全程没有Provider调用", providerCalls === 0)
finish()
