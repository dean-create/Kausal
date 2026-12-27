// 浏览器 E2E 公共部分：假模型 + 真实 Gateway + 真实 Codex + 用 CHROME_PATH 指定的 Chromium。
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { chromium, type Page } from "playwright-core"

export const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
export const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
export const say = (t: string) => sse(d({ content: t }), d({}, "stop"), "[DONE]")
export const call = (name: string, args: object) => sse(d({ tool_calls: [{ index: 0, id: "c" + Math.random().toString(36).slice(2, 8), type: "function", function: { name, arguments: JSON.stringify(args) } }] }), d({}, "tool_calls"), "[DONE]")
export const ask = (question: string, options: string[]) => call("request_user_input", { questions: [{ id: "q", header: "决定", question, options: options.map((o) => ({ label: o, description: o + "的说明" })) }] })
/** 逐段输出文本：每段间隔 ms，便于在流式过程中制造断线。 */
export const slow = (parts: string[], ms = 60) => ({ slow: parts, ms })
export type Reply = string | ReturnType<typeof slow> | { status: number; body: string } | ((body: any) => string | { status: number; body: string })

import { chromePath } from "../../gateway/src/env"
export function needBrowser() {
  const c = chromePath(); if (c) process.env.CHROME_PATH = c
  if (!process.env.CHROME_PATH) { console.log("SKIPPED: 未设置 CHROME_PATH（指向 Chromium/Chrome 可执行文件），浏览器测试未运行"); process.exit(0) }
}
export const checks: { name: string; ok: boolean; detail?: string }[] = []
export const check = (name: string, ok: boolean, detail?: unknown) => { checks.push({ name, ok, detail: ok ? undefined : String(detail ?? "") }); console.log(`${ok ? "✓" : "✗"} ${name}${ok ? "" : "  ← " + String(detail ?? "")}`) }
export function finish() { const bad = checks.filter((c) => !c.ok); console.log(bad.length ? `\n${bad.length}/${checks.length} 项失败` : `\n${checks.length} 项全部通过`); process.exit(bad.length ? 1 : 0) }

/** 桌面端与本机默认直进工作台；若停留在显式首次导览页则点击真实入口。 */
export async function enterResearch(page: Page) {
  const btn = page.getByRole("button", { name: "使用自己的模型开始", exact: true })
  if (await btn.isVisible().catch(() => false)) await btn.click()
  await page.waitForSelector("text=今天研究什么")
}

export async function launchApp(opts: { key?: boolean; viewport?: { width: number; height: number }; dark?: boolean; bypassCSP?: boolean; seedWorkspace?: string | false } = {}) {
  needBrowser()
  const dataDir = mkdtempSync(path.join(tmpdir(), "ks-e2e-"))
  process.env.KILLSTATA_DATA_DIR = dataDir
  process.env.KAUSAL_DATA_DIR = dataDir
  delete process.env.UPSTREAM_BASE_URL
  if (opts.key !== false) process.env.DEEPSEEK_API_KEY = "fake-e2e-key"; else delete process.env.DEEPSEEK_API_KEY
  const script: Reply[] = []; const bodies: any[] = []
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
    const u = new URL(req.url)
    if (u.pathname.endsWith("/models")) return Response.json({ data: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576, input_modalities: ["text", "image"] }, { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", input_modalities: ["text"] }] })
    const body = await req.json(); bodies.push(body)
    const r = script.shift() ?? say("默认回复"); const v = typeof r === "function" ? r(body) : r
    if (typeof v === "string") return new Response(v, { headers: { "content-type": "text/event-stream" } })
    if ("status" in v) return new Response(v.body, { status: v.status, headers: { "content-type": "application/json" } })
    const enc = new TextEncoder()
    return new Response(new ReadableStream({ async start(c) { for (const part of v.slow) { c.enqueue(enc.encode(sse(d({ content: part })))); await Bun.sleep(v.ms) } c.enqueue(enc.encode(sse(d({}, "stop"), "[DONE]"))); c.close() } }), { headers: { "content-type": "text/event-stream" } })
  } })
  process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
  const { startGateway } = await import("../../gateway/src/http")
  const g = startGateway({ port: 0 })
  if (opts.seedWorkspace !== false) {
    const { createWorkspace } = await import("../../gateway/src/workspaces")
    createWorkspace(opts.seedWorkspace ?? "默认项目")
  }
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH!, headless: true })
  const ctx = await browser.newContext({ viewport: opts.viewport ?? { width: 1360, height: 860 }, colorScheme: opts.dark ? "dark" : "light", bypassCSP: opts.bypassCSP })
  const page = await ctx.newPage()
  const errors: string[] = []
  page.on("requestfailed", (r) => { if (process.env.E2E_DEBUG) console.log("requestfailed", r.url().replace(/^https?:\/\/[^/]+/, ""), r.failure()?.errorText) }); page.on("pageerror", (e) => errors.push(String(e))); page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()) })
  await page.goto(g.launchUrl)
  await enterResearch(page)
  return { g, page, script, bodies, errors, upstream, browser, ctx, async close() { await browser.close(); await Promise.all([...g.workers.values()].map((w) => w.stopAndWait().catch(() => {}))); g.stop(); upstream.stop(true) } }
}
/** 提交并等到服务端受理（POST /turns 返回），避免后续等待在回合开始前就误判为“已空闲”。 */
export async function send(page: Page, text: string) {
  const accepted = page.waitForResponse((r) => r.url().includes("/turns") && r.request().method() === "POST", { timeout: 90_000 })
  await page.getByLabel("研究问题").fill(text); await page.keyboard.press("Enter"); await accepted
}
export const lastAnswer = (page: Page) => page.locator(".prose-ks").last().innerText()
export const answers = (page: Page) => page.locator(".prose-ks").allInnerTexts()
export async function idle(page: Page, ms = 40000) {
  await page.getByRole("button", { name: "停止" }).waitFor({ timeout: 3000 }).catch(() => {}) // 回合很短时可能已结束
  await page.getByRole("button", { name: "发送" }).waitFor({ timeout: ms })
}

/** 截图仅在设置了 SHOTS 目录时保存，避免测试在仓库里留下文件。 */
export async function shot(page: Page, name: string) { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}` }) }
