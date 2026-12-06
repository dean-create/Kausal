// M6b 浏览器 E2E：23 家内置厂商与 maxOutputTokens、等待期切换模型、Turn-1 原位编辑保图分叉、排队图片附件、侧栏跨项目搜索与运行中关闭确认。
import { ask, check, finish, idle, launchApp, say, slow } from "./lib"

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
)

const app = await launchApp({ bypassCSP: true })
const { page, script, bodies } = app

try {
  // 1) 2 栏设置 + 23 家内置厂商（OpenAI/Anthropic/Gemini/OpenRouter）+ maxOutputTokens 校验与保存
  await page.getByRole("button", { name: "模型设置" }).click()
  const dlg = page.getByRole("dialog", { name: "模型设置" })
  await dlg.waitFor()
  const navButtons = await dlg.locator("nav button").allInnerTexts()
  check("设置展示完整 8 栏导航", navButtons.length === 8 && navButtons.includes("通用") && navButtons.includes("模型") && navButtons.includes("Skill") && navButtons.includes("MCP") && navButtons.includes("研究约定") && navButtons.includes("期刊排版") && navButtons.includes("项目与数据") && navButtons.includes("方法与环境"), navButtons.join(","))

  const moreBtn = dlg.getByRole("button", { name: /更多模型提供商/ })
  if ((await moreBtn.getAttribute("aria-expanded")) === "false") await moreBtn.click()
  const providersText = await dlg.getByRole("region", { name: "模型提供商" }).innerText()
  check("内置厂商列表包含 4 家海外主流预设（OpenAI / Anthropic / Gemini / OpenRouter）", ["OpenAI", "Anthropic", "Gemini", "OpenRouter"].every((k) => providersText.includes(k)), providersText.slice(0, 300))

  await dlg.getByRole("button", { name: "编辑 深度求索（DeepSeek）", exact: true }).click()
  await dlg.getByText("自定义设置", { exact: true }).click()
  const maxOutInput = dlg.getByLabel("最大输出长度（可选）")
  await maxOutInput.fill("0")
  await dlg.getByRole("button", { name: "保存设置" }).click()
  await dlg.getByText("1 到 2,097,152 之间的整数").waitFor()
  check("maxOutputTokens 非法值（0）在保存前拦截报错", true)
  await maxOutInput.fill("4096")
  await dlg.getByRole("button", { name: "保存设置" }).click()
  await dlg.getByText("已保存，下一次对话生效").waitFor()
  const savedSettings = await page.evaluate(async () => (await fetch("/api/settings")).json()) as any
  check("maxOutputTokens 合法值（4096）保存生效", savedSettings.maxOutputTokens === 4096, JSON.stringify(savedSettings.maxOutputTokens))
  await page.keyboard.press("Escape")
  await dlg.waitFor({ state: "detached" })

  // 2) Turn-1 带图提问 + 等待期切换模型 + Turn-1 原位编辑保图分叉 + 排队消息带图发送
  const fileInput = page.locator('input[type="file"]').first()
  await fileInput.setInputFiles({ name: "turn1.png", mimeType: "image/png", buffer: TINY_PNG })
  const promptBox = page.getByLabel("研究问题")
  await promptBox.fill("原始第1轮附图问题")
  script.push(ask("按哪一层聚类？", ["城市", "省份"]), say("等待期切模后回答完成。"))
  await promptBox.press("Enter")
  await page.waitForSelector("text=按哪一层聚类", { timeout: 60000 })

  const switcherBtn = page.locator('button[aria-label^="等待期切换模型："]')
  await switcherBtn.waitFor({ state: "visible", timeout: 10000 })
  await switcherBtn.click()
  const switcherMenu = page.getByRole("menu", { name: "等待期切换模型与思考强度" })
  await switcherMenu.waitFor({ state: "visible" })
  const switchRespPromise = page.waitForResponse((r) => /\/threads\/[^/]+\/model$/.test(new URL(r.url()).pathname) && r.request().method() === "PUT")
  await switcherMenu.getByRole("menuitemradio", { name: "DeepSeek-V4-Pro" }).click()
  const switchResp = await switchRespPromise
  check("等待期切换模型走 PUT /threads/:tid/model 返回 200", switchResp.status() === 200)
  await page.keyboard.press("Escape")

  await page.getByText("城市", { exact: true }).first().click()
  await page.getByRole("button", { name: "提交回答" }).click()
  await page.getByText("等待期切模后回答完成。").waitFor({ timeout: 60000 })
  await idle(page)
  check("等待期切模在恢复后立即生效于后续上游请求", bodies.some((b) => b.model === "deepseek-v4-pro"), bodies.map((b) => b.model).join(","))

  // Turn-1 原位编辑并保留附图分叉重发
  const turn1Bubble = page.locator('[role="log"]').getByText("原始第1轮附图问题").first()
  await turn1Bubble.hover()
  const editBtn = page.locator('[role="log"] button[aria-label="编辑消息"]').first()
  await editBtn.click()
  const inlineArea = page.locator('[role="log"] textarea[aria-label="编辑消息内容"]')
  await inlineArea.waitFor({ state: "visible" })
  check("Turn-1 编辑框预填原提示词且保留附图缩略图", (await inlineArea.inputValue()) === "原始第1轮附图问题" && (await page.locator('[role="log"] img[alt="保留附图 1"]').count()) === 1)
  await inlineArea.fill("分叉修改后的第1轮问题")

  // 先验证 fork 失败时保留编辑态不丢失用户修改
  const forkFailPattern = "**/api/workspaces/*/threads/*/fork"
  await page.route(forkFailPattern, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ code: "fork_failed", error: "分叉暂不可用" }) }))
  await page.locator('[role="log"]').getByRole("button", { name: "保存并发送" }).click()
  await page.getByText("分叉暂不可用").waitFor({ state: "visible", timeout: 5000 })
  check("editAndForkAt 在 fork 失败时保留编辑框与附图不丢失", (await inlineArea.isVisible()) && (await inlineArea.inputValue()) === "分叉修改后的第1轮问题" && (await page.locator('[role="log"] img[alt="保留附图 1"]').count()) === 1)
  await page.unroute(forkFailPattern)

  // 再验证 fork 成功但 startTurn 409 失败时保留改写提示词与附图到分叉输入框，并可恢复发送
  const turnFailPattern = "**/api/workspaces/*/threads/*/turns"
  await page.route(turnFailPattern, (route) => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ code: "inputs_unconfirmed", error: "请先确认数据读取方式" }) }))
  await page.locator('[role="log"]').getByRole("button", { name: "保存并发送" }).click()
  await page.getByText("请先确认数据读取方式").waitFor({ state: "visible", timeout: 10000 })
  check("editAndForkAt 分叉后发送失败仍保留改写提示词与图片附件", (await promptBox.inputValue()) === "分叉修改后的第1轮问题" && (await page.locator('[aria-label="待发送图片"] img').count()) === 1)
  await page.unroute(turnFailPattern)

  script.push(say("分叉重答完成。"))
  await page.getByRole("button", { name: "发送", exact: true }).click()
  await page.getByText("分叉重答完成。").waitFor({ timeout: 60000 })
  await idle(page)
  const forkedReq = bodies.at(-1)
  check("Turn-1 原位编辑分叉保留图片并重发", JSON.stringify(forkedReq).includes("分叉修改后的第1轮问题") && JSON.stringify(forkedReq).includes("image_url"))

  // 排队发送带图消息
  script.push(slow(["慢速第一段", "慢速结束。"], 1500), say("排队带图回答完成。"))
  await promptBox.fill("先跑一个慢速步骤")
  await promptBox.press("Enter")
  await page.getByRole("button", { name: "停止" }).waitFor({ timeout: 10000 })

  // 运行中测试 beforeunload 守卫
  let beforeUnloadPrompted = false
  page.once("dialog", async (dialog) => {
    if (dialog.type() === "beforeunload") beforeUnloadPrompted = true
    await dialog.dismiss()
  })
  await page.close({ runBeforeUnload: true }).catch(() => {})
  if (!page.isClosed()) await page.waitForTimeout(200)
  check("运行中关闭窗口触发 beforeunload 防误触确认", beforeUnloadPrompted)

  await fileInput.setInputFiles({ name: "queued.png", mimeType: "image/png", buffer: TINY_PNG })
  await promptBox.fill("排队发送的带图消息")
  await page.getByRole("button", { name: "排队发送" }).click()
  await page.getByText("排队带图回答完成。").waitFor({ timeout: 60000 })
  await idle(page)
  const queuedReq = bodies.at(-1)
  check("排队消息携带图片附件并在前序结束后自动发出", JSON.stringify(queuedReq).includes("排队发送的带图消息") && JSON.stringify(queuedReq).includes("image_url"))

  // 3) 侧栏跨项目搜索自动展开非当前项目并点击直达研究
  await page.getByRole("button", { name: "新建项目", exact: true }).click()
  const wsDlg = page.getByRole("dialog", { name: "创建项目" })
  await wsDlg.waitFor()
  await wsDlg.getByLabel("项目名称", { exact: true }).fill("绿色金融当前项目")
  await page.keyboard.press("Enter")
  await page.getByRole("button", { name: "绿色金融当前项目", exact: true }).waitFor()

  // 折叠“默认项目”
  const defaultWsBtn = page.getByRole("button", { name: "默认项目", exact: true })
  await defaultWsBtn.click()
  await page.getByRole("button", { name: "绿色金融当前项目", exact: true }).click()

  await page.getByRole("button", { name: "搜索研究" }).click()
  const searchBox = page.getByPlaceholder("搜索研究")

  // 验证搜索项目名时不生成重复的死按钮
  await searchBox.fill("默认项目")
  await page.waitForTimeout(350)
  const defaultWsDupHits = await page.locator("aside nav[aria-label='研究记录'] ~ div button").allInnerTexts()
  check("侧栏搜索项目名称时不产生重复的项目子按钮", !defaultWsDupHits.some((t) => t.includes("默认项目")), defaultWsDupHits.join(" | "))

  await searchBox.fill("分叉修改后的第1轮问题")
  await page.waitForTimeout(350)
  const hitThread = page.locator("aside").getByText("分叉修改后的第1轮问题").first()
  await hitThread.waitFor({ state: "visible", timeout: 10000 })
  await hitThread.click()
  await page.getByText("分叉重答完成。").waitFor({ timeout: 15000 })
  check("侧栏跨项目关键词搜索自动展开非当前项目并点击直达目标研究", true)

  // 验证侧栏搜索回答正文关键词可命中研究
  await page.getByRole("button", { name: "清除搜索" }).click()
  await page.getByRole("button", { name: "搜索研究" }).click()
  const flatSearchBox = page.getByPlaceholder("搜索研究")
  await flatSearchBox.fill("排队带图回答完成")
  await page.waitForTimeout(350)
  const flatHit = page.locator("aside").getByText("排队带图回答完成").first()
  await flatHit.waitFor({ state: "visible", timeout: 10000 })
  const flatEmptyCount = await page.locator("aside").getByText("没有匹配的研究").count()
  check("侧栏搜索回答正文关键词可命中研究", flatEmptyCount === 0 && (await flatHit.isVisible()))

  const unexpectedErrors = app.errors.filter((e) => !/status of (500|409)/.test(e))
  check("页面无意外脚本错误（仅注入的 500 与 409）", unexpectedErrors.length === 0 && app.errors.length - unexpectedErrors.length === 2, app.errors.join(" | "))
} finally {
  await app.close()
}
finish()
