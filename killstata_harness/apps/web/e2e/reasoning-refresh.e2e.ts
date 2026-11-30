// 回归测试：推理思考流式显示、完成预览/一键展开、偏好三档、SSE resync 对账、多步分隔、窄屏不溢出与整页刷新恢复。
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { chromium, type Browser } from "playwright-core"
import { chromePath } from "../../gateway/src/env"
import { check, enterResearch, finish, idle, needBrowser, send } from "./lib"

needBrowser()

const savedGate = process.env.KILLSTATA_GATE
const data = mkdtempSync(path.join(tmpdir(), "ks-reasoning-e2e-"))
process.env.KILLSTATA_DATA_DIR = data
process.env.DEEPSEEK_API_KEY = "fake-reasoning-e2e"
process.env.KILLSTATA_GATE = "off"

type Chunk = { delta?: any; wait?: number; gate?: () => Promise<void> }
type Reply = { chunks: Chunk[]; finish?: string }
const queue: Reply[] = []
const enc = new TextEncoder()
const line = (o: any) => enc.encode(`data: ${JSON.stringify(o)}\n\n`)
const stream = (s: string, key: "content" | "reasoning_content", n = 4, ms = 15): Chunk[] => {
  const out: Chunk[] = []
  for (let i = 0; i < s.length; i += n) out.push({ delta: { [key]: s.slice(i, i + n) }, wait: ms })
  return out
}
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(req) {
    const u = new URL(req.url)
    if (u.pathname.endsWith("/models")) {
      return Response.json({ data: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576, input_modalities: ["text"] }] })
    }
    await req.json()
    const next = queue.shift() ?? { chunks: stream("默认回复", "content", 10, 0) }
    return new Response(new ReadableStream({
      async start(c) {
        for (const ch of next.chunks) {
          if (ch.gate) await ch.gate()
          if (ch.delta) c.enqueue(line({ choices: [{ index: 0, delta: ch.delta, finish_reason: null }] }))
          if (ch.wait) await Bun.sleep(ch.wait)
        }
        c.enqueue(line({ choices: [{ index: 0, delta: {}, finish_reason: next.finish ?? "stop" }] }))
        c.enqueue(enc.encode("data: [DONE]\n\n"))
        c.close()
      },
    }), { headers: { "content-type": "text/event-stream" } })
  },
})

process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../../gateway/src/http")

let g: ReturnType<typeof startGateway> | undefined
let browser: Browser | undefined

try {
  g = startGateway({ port: 0 })
  browser = await chromium.launch({ executablePath: chromePath()!, headless: true })
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 840 } })
  const page = await ctx.newPage()
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(String(e)))
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()) })

  await page.goto(g.launchUrl)
  await enterResearch(page)

  // 1. 流式纯思考（使用 gate 确保先断言流式展开再放行正文）-> 完成后标准模式保留 1 行预览 -> 单击一次展开原文
  const gate1 = deferred()
  queue.push({
    chunks: [
      ...stream("**流式分析第一行**\n", "reasoning_content", 6, 10),
      ...stream("流式第二行推理细节，用来验证实时与刷新后都可读。", "reasoning_content", 8, 10),
      { gate: () => gate1.promise },
      ...stream("这是第一轮最终回答。", "content", 8, 10),
    ],
  })
  await send(page, "请分析面板数据")
  const livePre = page.locator('pre[aria-label="思考过程原文"]')
  await livePre.waitFor({ timeout: 30_000 })
  await page.getByText("流式分析第一行").waitFor({ timeout: 15_000 })
  check("思考流式输出期间自动展开正文", await livePre.isVisible())
  gate1.resolve()

  await idle(page)
  await page.getByText("这是第一轮最终回答。").waitFor({ timeout: 15_000 })
  const logTextAfterDone = await page.locator("[role=log]").innerText()
  check("完成后标准模式收起正文并保留思考标题与 1 行预览",
    (await livePre.count()) === 0 && logTextAfterDone.includes("思考过程") && logTextAfterDone.includes("流式分析第一行"))

  await page.getByRole("button", { name: /思考过程/ }).first().click()
  await livePre.waitFor({ timeout: 5_000 })
  check("纯思考完成后单击一次即可展开思考过程原文", (await livePre.innerText()).includes("流式第二行推理细节"))
  await page.getByRole("button", { name: /思考过程/ }).first().click()

  // 2. 紧凑 / 详细 / 标准三档切换
  const openPrefs = async () => {
    await page.getByRole("button", { name: "模型设置" }).click()
    await page.getByRole("button", { name: "通用" }).click()
  }
  await openPrefs()
  await page.getByLabel("工作步骤展示").selectOption("compact")
  await page.keyboard.press("Escape")
  const compactLog = await page.locator("[role=log]").innerText()
  check("紧凑模式不露出思考预览", compactLog.includes("思考过程") && !compactLog.includes("流式分析第一行"))

  await openPrefs()
  await page.getByLabel("工作步骤展示").selectOption("detailed")
  await page.keyboard.press("Escape")
  check("详细模式自动展开思考过程原文", await livePre.isVisible() && (await livePre.innerText()).includes("流式第二行推理细节"))

  await openPrefs()
  await page.getByLabel("工作步骤展示").selectOption("standard")
  await page.keyboard.press("Escape")
  check("切回标准模式恢复折叠与 1 行预览", (await livePre.count()) === 0 && (await page.locator("[role=log]").innerText()).includes("流式分析第一行"))

  // 3. 整页刷新后思考过程与预览完整恢复且单击即可展开
  await page.reload()
  await page.getByText("这是第一轮最终回答。").waitFor({ timeout: 20_000 })
  const afterReloadText = await page.locator("[role=log]").innerText()
  check("整页刷新后仍保留思考过程与 1 行预览", afterReloadText.includes("思考过程") && afterReloadText.includes("流式分析第一行"))
  await page.getByRole("button", { name: /思考过程/ }).first().click()
  await livePre.waitFor({ timeout: 5_000 })
  check("刷新后单击一次即可展开完整思考正文", (await livePre.innerText()).includes("流式第二行推理细节"))
  await page.getByRole("button", { name: /思考过程/ }).first().click()

  // 4. SSE resync 确定性触发 reconcile 后，turn.completed 对账不丢失思考
  const gate4 = deferred()
  queue.push({
    chunks: [
      ...stream("重连对账第一行\n", "reasoning_content", 6, 15),
      { gate: () => gate4.promise },
      ...stream("重连对账第二行细节", "reasoning_content", 6, 15),
      ...stream("对账测试回答完成。", "content", 6, 10),
    ],
  })
  await send(page, "测试重连对账")
  await page.getByText("重连对账第一行").waitFor({ timeout: 30_000 })
  const reconnected = page.waitForResponse((r) => r.url().includes("/events") && r.request().method() === "GET")
  g.dropEventStreams({ resync: true })
  await reconnected
  await page.waitForTimeout(150)
  gate4.resolve()

  await idle(page)
  await page.getByText("对账测试回答完成。").waitFor({ timeout: 15_000 })
  await page.waitForTimeout(500)
  const afterReconcileText = await page.locator("[role=log]").innerText()
  check("SSE resync 对账在回合完成后不丢失思考过程", afterReconcileText.includes("重连对账第一行"))
  await page.getByRole("button", { name: /思考过程.*重连对账第一行/ }).click()
  check("resync 对账回合点击可展开完整思考细节", (await page.locator('pre[aria-label="思考过程原文"]').last().innerText()).includes("重连对账第二行细节"))

  // 5. 多步工具回合刷新后各段思考保持段落分隔 + 390px 多类别+失败步骤组不横向溢出
  queue.push(
    {
      finish: "tool_calls",
      chunks: [
        ...stream("第一步先查结构", "reasoning_content", 6, 10),
        { delta: { tool_calls: [{ index: 0, id: "call_step_1", type: "function", function: { name: "exec_command", arguments: JSON.stringify({ cmd: "ls ../inputs", yield_time_ms: 10000 }) } }] } },
      ],
    },
    {
      finish: "tool_calls",
      chunks: [
        { delta: { tool_calls: [{ index: 0, id: "call_step_2", type: "function", function: { name: "exec_command", arguments: JSON.stringify({ cmd: "python -c 'import sys; sys.exit(1)'", yield_time_ms: 10000 }) } }] } },
      ],
    },
    {
      chunks: [
        ...stream("第二步计算系数", "reasoning_content", 6, 10),
        ...stream("多步全部得出结果。", "content", 6, 10),
      ],
    },
  )
  await send(page, "请先检查再总结")
  await page.getByText("多步全部得出结果。").waitFor({ timeout: 45_000 })
  await idle(page)

  // 在尚未刷新前（保留多类别标题+1 步失败+长预览）验证 390px 窄屏无横向溢出
  await page.setViewportSize({ width: 390, height: 800 })
  await page.waitForTimeout(200)
  const overflowInfo = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('[role="log"] button')]
    const wide = btns.find((b) => b.scrollWidth > b.clientWidth + 1)
    return { docOverflow: document.documentElement.scrollWidth > window.innerWidth, btnOverflow: !!wide }
  })
  check("390px 窄屏下多类别+失败步骤组及整页均无横向溢出", !overflowInfo.docOverflow && !overflowInfo.btnOverflow, JSON.stringify(overflowInfo))

  await page.reload()
  await page.getByText("多步全部得出结果。").waitFor({ timeout: 20_000 })
  await page.locator("[role=log]").getByRole("button", { name: /第一步先查结构/ }).last().click()
  const preLocator = page.locator('pre[aria-label="思考过程原文"]').last()
  if (!(await preLocator.isVisible().catch(() => false))) {
    await page.locator("[role=log]").getByText("思考过程").last().click()
  }
  const multiPreText = await preLocator.innerText()
  check("多步工具回合刷新后保留全部思考分段且不粘连",
    multiPreText.includes("第一步先查结构") && multiPreText.includes("第二步计算系数") && !multiPreText.includes("第一步先查结构第二步计算系数"))

  check("页面无脚本或控制台错误", errors.length === 0, errors.join(" | "))
} finally {
  await browser?.close()
  if (g) {
    await Promise.all([...g.workers.values()].map((w) => w.stopAndWait().catch(() => {})))
    g.stop()
  }
  upstream.stop(true)
  rmSync(data, { recursive: true, force: true })
  if (savedGate === undefined) delete process.env.KILLSTATA_GATE
  else process.env.KILLSTATA_GATE = savedGate
}

finish()
