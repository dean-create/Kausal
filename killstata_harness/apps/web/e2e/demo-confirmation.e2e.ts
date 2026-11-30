// 正式公开录制播放结束后，仍可只读回看实际设定；不重放确认动作。
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { chromium } from "playwright-core"
import { check, finish, needBrowser } from "./lib"
import { loadDemo, validateDemoRecording } from "../src/demo-loader"

needBrowser()
const data = mkdtempSync(path.join(tmpdir(), "ks-demo-confirmation-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake-demo-confirmation"
let providers = 0
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { providers++; return new Response("offline-only", { status: 503 }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../../gateway/src/http")
const { paths } = await import("../../gateway/src/config")
const loaded = await loadDemo(undefined, (async (url: string | URL | Request) => new Response(readFileSync(path.join(paths.webDist, String(url))))) as typeof fetch)
const question = loaded.recording.events.flatMap(({ ev }) => ev.type === "interaction.requested" && ev.interaction.kind === "question" ? ev.interaction.questions : []).find((q) => q.card)
if (!question?.card) throw new Error("正式录制缺少主规格卡")
const final = loaded.recording.events.flatMap(({ ev }) => ev.type === "item.completed" && ev.item.type === "agentMessage" && ev.item.text ? [ev.item.text as string] : []).at(-1)!
const g = startGateway({ port: 0 }), origin = `http://127.0.0.1:${g.server.port}`
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH!, headless: true })
function tree() {
  const rows: string[] = []
  const walk = (dir: string) => { for (const n of readdirSync(dir).sort()) { const p = path.join(dir, n), st = lstatSync(p); if (st.isDirectory()) walk(p); else rows.push(`${path.relative(data, p)}:${st.mode}:${createHash("sha256").update(readFileSync(p)).digest("hex")}`) } }
  walk(data); return rows.join("\n")
}
const initial = tree()
const axe = process.env.ONBOARDING_AXE === "1"
try {
  for (const dark of [false, true]) {
    const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, colorScheme: dark ? "dark" : "light", bypassCSP: axe })
    await ctx.addCookies([{ name: "ks_session", value: g.session, url: origin, httpOnly: true, sameSite: "Strict" }])
    const page = await ctx.newPage(), api: string[] = [], errors: string[] = []
    page.on("request", (r) => { if (new URL(r.url()).pathname.startsWith("/api/")) api.push(r.url()) })
    page.on("pageerror", (e) => errors.push(String(e)))
    await page.goto(`${origin}/?ks-demo=1`)
    await page.getByText(final, { exact: true }).waitFor()
    await page.getByRole("button", { name: "继续播放", exact: true }).waitFor()
    const toggle = page.getByText("查看演示设定与预设确认", { exact: true })
    const available = await toggle.isVisible()
    check(`播放结束仍有设定回看入口（${dark ? "深" : "浅"}色）`, available)
    if (available) {
      await toggle.click()
      const view = page.getByRole("region", { name: "演示设定与预设确认", exact: true })
      for (const label of ["被解释变量", "固定效应", "推断方式"]) {
        const value = question.card.rows.find((r) => r.label === label)?.value
        if (!value) throw new Error(`正式录制缺少${label}`)
        await view.getByText(value, { exact: true }).scrollIntoViewIfNeeded()
        check(`回看实际${label}（${dark ? "深" : "浅"}色）`, await view.getByText(value, { exact: true }).isVisible())
      }
      check("预设确认不呈现当前授权或表单", await view.getByText("以下是录制时的预设确认，只供回看，不代表你的当前授权。", { exact: true }).isVisible() && await view.locator("form,input,textarea,button").count() === 0)
      check("375px设定卡可滚动且不横向溢出", await view.evaluate((el) => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth))
      if (axe) {
        await page.addScriptTag({ path: path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js") })
        const bad = await page.evaluate(async () => ((await (window as any).axe.run(document, { resultTypes: ["violations"] })).violations as any[]).filter((v) => ["serious", "critical"].includes(v.impact)).map((v) => v.id))
        check(`展开设定卡axe（${dark ? "深" : "浅"}色）`, bad.length === 0, bad)
      }
      if (process.env.SHOTS) { mkdirSync(process.env.SHOTS, { recursive: true }); await page.screenshot({ path: path.join(process.env.SHOTS, `confirmation-${dark ? "dark" : "light"}.png`) }) }
    }
    check("回看不请求API/Provider、不建研究且无脚本错误", api.length === 0 && providers === 0 && g.workers.size === 0 && tree() === initial && errors.length === 0, errors)
    await ctx.close()
  }
  const bad = structuredClone(loaded.recording)
  bad.events = [{ t: 0, ev: { seq: 1, type: "interaction.requested", interaction: { id: "bad", threadId: bad.meta.thread, turnId: "turn", kind: "permissions", reason: { broken: true } } } }] as any
  let rejected = false; try { validateDemoRecording(bad) } catch { rejected = true }
  check("错误对象仍在播放前被拒绝", rejected)
} finally { await browser.close(); g.stop(); upstream.stop(true) }
finish()
