// 设置页与偏好：两项导航（通用设置/模型）、ModelChip 上拉菜单、语言、外观、字号步进、工作步骤展示、快捷键内嵌编辑与生效、繁忙排队发送；偏好存在浏览器里，刷新后还在。
import { call, check, finish, idle, launchApp, say, send, slow } from "./lib"

process.env.KILLSTATA_GATE = "off"
const app = await launchApp({ dark: false }); const { page, script } = app
const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor)
const attr = () => page.evaluate(() => document.documentElement.getAttribute("data-theme"))
// 设置按钮打开“上次停留的那一页”：已配置默认落在模型页，之后是上次切到的页
const open = async () => { await page.getByRole("button", { name: "模型设置" }).click(); await page.getByRole("dialog").waitFor() }

// 输入框右下角上下文圆环与模型上拉面板（悬浮深色胶囊提示 + 三级级联菜单）
const ring = page.getByRole("button", { name: /^上下文窗口：/ })
check("输入框右下角展示上下文窗口圆环", (await ring.count()) === 1)
await ring.hover()
const ringTip = page.getByRole("tooltip")
await ringTip.waitFor()
const tipText = (await ringTip.innerText()).trim()
const tipBox = await ringTip.boundingBox()
check(
  "悬浮上下文圆环展示深色胶囊提示且不溢出视口",
  /\d+\.\d% · .+ \/ .+ 上下文已使用/.test(tipText) && !!tipBox && tipBox.x >= 0 && tipBox.x + tipBox.width <= 1360,
  `${tipText} | ${JSON.stringify(tipBox)}`,
)
await ring.click()
const ringDlg = page.getByRole("dialog", { name: "上下文窗口用量" })
await ringDlg.waitFor()
check("点击打开圆环弹窗时悬浮提示条自动隐藏", (await ringTip.count()) === 0)
await ringDlg.getByRole("button", { name: "256K" }).click()
await page.waitForFunction(async () => ((await (await fetch("/api/health")).json()).contextWindow) === 262144)
check("上下文圆环可快捷切换 256K 并同步到 /api/health", true)
await ringDlg.getByRole("button", { name: "512K" }).click()
await page.waitForFunction(async () => ((await (await fetch("/api/health")).json()).contextWindow) === 524288)
await page.keyboard.press("Escape"); await ringDlg.waitFor({ state: "detached" })

// 输入框右下角显示当前模型：打开上拉菜单一键切模型、调思考强度与上下文窗口、Esc 还焦点、管理入口回退焦点、375px 双按钮不左溢
const health = await page.evaluate(async () => (await fetch("/api/health")).json())
const chip = page.getByRole("button", { name: /^当前模型：/ })
const expectedLabel = health.modelName || health.model
check("输入框右下角显示当前模型", (await chip.innerText()).trim() === expectedLabel && expectedLabel.length > 0, `${await chip.innerText()} vs ${expectedLabel}`)
await chip.click()
const menu = page.getByRole("menu", { name: "切换模型" }); await menu.waitFor()
await menu.getByRole("menuitem", { name: /思考强度/ }).click()
await menu.getByRole("group", { name: "快捷推理档位" }).getByRole("menuitemradio", { name: "高", exact: true }).click()
await page.waitForFunction(async () => ((await (await fetch("/api/settings")).json()).reasoningEffort) === "high")
check("底部模型小页面可直接选择思考强度并持久化", true)
await menu.getByRole("menuitem", { name: /上下文窗口/ }).click()
await menu.getByRole("group", { name: "快捷上下文窗口" }).getByRole("menuitemradio", { name: "1M" }).click()
await page.waitForFunction(async () => ((await (await fetch("/api/settings")).json()).contextWindowLimit) === 1048576)
check("底部模型小页面可直接选择上下文窗口并持久化", true)
await menu.getByRole("group", { name: "快捷上下文窗口" }).getByRole("menuitemradio", { name: "512K" }).click()
await page.waitForFunction(async () => ((await (await fetch("/api/settings")).json()).contextWindowLimit) === 524288)
// 三级级联菜单：悬浮非当前模型预览详情并在三级子菜单一步切换模型+上下文窗口，再切回原模型自动恢复独立记忆
await menu.getByRole("menuitemradio", { name: /DeepSeek-V4-Pro/ }).hover()
await menu.getByRole("menuitem", { name: /上下文窗口/ }).hover()
await menu.getByRole("group", { name: "快捷上下文窗口" }).waitFor()
const wideBox = await menu.boundingBox()
check("桌面端三级级联浮层完整落在视口内", !!wideBox && wideBox.x >= 0 && wideBox.x + wideBox.width <= 1360, JSON.stringify(wideBox))
await menu.getByRole("group", { name: "快捷上下文窗口" }).getByRole("menuitemradio", { name: "256K" }).click()
await page.waitForFunction(async () => {
  const s = await (await fetch("/api/settings")).json()
  return s.model === "deepseek-v4-pro" && s.contextWindowLimit === 262144
})
check("悬浮预览非当前模型并在三级菜单直选上下文可一步切换生效", (await chip.innerText()).trim() === "DeepSeek-V4-Pro")
await menu.getByRole("menuitemradio", { name: /DeepSeek-V4\.1-Flash/ }).click()
await menu.waitFor({ state: "detached" })
await page.waitForFunction(async () => {
  const s = await (await fetch("/api/settings")).json()
  return s.model === "deepseek-flash" && s.contextWindowLimit === 524288 && s.reasoningEffort === "high"
})
check("切回原模型自动恢复其独立记忆的思考强度与上下文窗口", (await chip.innerText()).trim() === "DeepSeek-V4.1-Flash")
await chip.click(); await menu.waitFor()
await menu.getByRole("menuitemradio", { name: /DeepSeek-V4-Pro/ }).click()
await menu.waitFor({ state: "detached" })
await page.waitForFunction((target) => document.body.innerText.includes(target), "DeepSeek-V4-Pro")
check("ModelChip 上拉菜单可直接切换模型并刷新徽标", (await chip.innerText()).trim() === "DeepSeek-V4-Pro")
await chip.click(); await menu.waitFor()
check("重新打开菜单显示新选中项 aria-checked", await menu.getByRole("menuitemradio", { name: /DeepSeek-V4-Pro/ }).getAttribute("aria-checked") === "true")
await page.keyboard.press("Escape"); await menu.waitFor({ state: "detached" })
check("Esc 关闭 ModelChip 菜单后焦点回到按钮", await page.evaluate(() => document.activeElement?.getAttribute("aria-label")?.startsWith("当前模型：") === true))
await chip.click(); await menu.waitFor()
await menu.getByRole("menuitemradio", { name: /DeepSeek-V4\.1-Flash/ }).click(); await menu.waitFor({ state: "detached" })
await chip.click(); await menu.waitFor()
await menu.getByRole("menuitem", { name: "管理厂商与模型…" }).click()
await page.getByRole("dialog", { name: "模型设置" }).waitFor(); check("点模型名上拉菜单并经管理入口打开“模型”设置页", true)
await page.keyboard.press("Escape"); await page.getByRole("dialog").waitFor({ state: "detached" })
check("经 ModelChip 打开设置后 Esc 关闭焦点回到 ModelChip", await page.evaluate(() => document.activeElement?.getAttribute("aria-label")?.startsWith("当前模型：") === true))

// 375px 窄屏且运行中“停止 + 发送”并存时，ModelChip 上拉菜单不左溢视口
await page.setViewportSize({ width: 375, height: 812 })
script.push(slow(["思考中…", "完成。"], 400))
await send(page, "启动慢速回合")
await page.getByRole("button", { name: "停止" }).waitFor()
await page.getByLabel("研究问题").fill("窄屏补充文字")
await ring.hover()
await ringTip.waitFor()
const narrowTipBox = await ringTip.boundingBox()
check("375px 窄屏下上下文圆环胶囊提示不溢出视口", !!narrowTipBox && narrowTipBox.x >= 0 && narrowTipBox.x + narrowTipBox.width <= 375, JSON.stringify(narrowTipBox))
await chip.click(); await menu.waitFor()
const menuBox = await menu.boundingBox()
check("375px 窄屏双按钮并存下 ModelChip 上拉菜单不溢出视口", !!menuBox && menuBox.x >= 0 && menuBox.x + menuBox.width <= 375, JSON.stringify(menuBox))
await page.keyboard.press("Escape"); await menu.waitFor({ state: "detached" })
await page.getByLabel("研究问题").fill("")
await idle(page)
await page.setViewportSize({ width: 1360, height: 860 })
await open()
check("设置窗口有左侧导航：通用、模型", await page.getByRole("navigation", { name: "设置分类" }).getByRole("button").allInnerTexts().then((t) => t.join(",") === "通用,模型"))
check("已配置模型时默认落在“模型”页", (await page.getByRole("dialog", { name: "模型设置" }).count()) === 1)
await page.getByRole("button", { name: "通用" }).click(); await page.getByRole("dialog", { name: "通用设置" }).waitFor()
for (const w of ["语言", "外观", "字号大小", "工作步骤展示", "快捷键", "繁忙时的发送行为", "当前版本"]) {
  check(`通用设置有“${w}”`, (await page.getByRole("dialog").innerText()).includes(w))
}
const generalText = await page.getByRole("dialog").innerText()
check(
  "通用设置已去掉冗余副标题与啰嗦语言解释",
  !generalText.includes("自定义工作台语言") && !generalText.includes("学术报告与计量诊断保持规范口径"),
)
check(
  "通用设置主页面收起具体键帽，仅提供“编辑快捷键”入口",
  (await page.getByRole("button", { name: "编辑快捷键" }).count()) === 1 && (await page.getByRole("dialog").locator("kbd").count()) === 0,
)

// 语言切换与持久化
await page.getByLabel("语言").selectOption("en")
check(
  "切换语言为 English：更新 <html lang> 并即时翻译设置页",
  (await page.evaluate(() => document.documentElement.lang)) === "en" && (await page.getByRole("dialog").innerText()).includes("Edit shortcuts"),
)
await page.reload(); await page.waitForTimeout(500)
check("刷新后英文偏好仍在", (await page.evaluate(() => document.documentElement.lang)) === "en")
await page.getByRole("button", { name: "Settings" }).click()
await page.getByRole("dialog", { name: "General settings" }).waitFor()
await page.getByLabel("Language").selectOption("zh")
check("切回简体中文：<html lang> 恢复 zh-CN", (await page.evaluate(() => document.documentElement.lang)) === "zh-CN")

// 外观
const light = await bg()
await page.getByRole("radio", { name: "深色" }).check({ force: true })
const dark = await bg()
check("选“深色”：写到 <html data-theme> 且背景变深（系统是浅色也一样）", (await attr()) === "dark" && dark !== light && Number(dark.match(/\d+/)![0]) < 60, `${light} → ${dark}`)
await page.getByRole("radio", { name: "浅色" }).check({ force: true })
check("选“浅色”：背景回到浅色", (await attr()) === "light" && (await bg()) === light)
await page.getByRole("radio", { name: "跟随系统" }).check({ force: true })
check("选“跟随系统”：不再写 data-theme", (await attr()) === null)
await page.getByRole("radio", { name: "深色" }).check({ force: true })
await page.reload(); await page.waitForTimeout(500)
check("刷新后外观还在", (await attr()) === "dark")
await open(); await page.getByRole("button", { name: "通用" }).click(); await page.getByRole("radio", { name: "跟随系统" }).check({ force: true })

// 字号：步进按钮与数字输入夹在 12–20 之内，写到回答正文
await page.getByLabel("字号大小").fill("18")
check("字号写到 CSS 变量", (await page.evaluate(() => document.documentElement.style.getPropertyValue("--ks-content-size"))) === "18px")
await page.getByRole("button", { name: "增大字号" }).click()
check("字号加号步进 +1px", (await page.evaluate(() => document.documentElement.style.getPropertyValue("--ks-content-size"))) === "19px")
await page.getByRole("button", { name: "减小字号" }).click()
check("字号减号步进 -1px", (await page.evaluate(() => document.documentElement.style.getPropertyValue("--ks-content-size"))) === "18px")
await page.getByLabel("字号大小").fill("99")
check("字号超出范围时夹到 20", (await page.evaluate(() => document.documentElement.style.getPropertyValue("--ks-content-size"))) === "20px")
await page.getByLabel("字号大小").fill("16")

// 快捷键：页内切换编辑器（弹窗固定尺寸不变）、Esc 仅取消录制不关弹窗、改绑 Alt+S 真实生效、恢复默认
const boxBefore = await page.getByRole("dialog").locator(":scope > div").last().boundingBox()
await page.getByRole("button", { name: "编辑快捷键" }).click()
await page.getByRole("button", { name: "返回" }).waitFor()
const boxAfter = await page.getByRole("dialog").locator(":scope > div").last().boundingBox()
check(
  "点击“编辑快捷键”在右侧页内切换，展示键帽且弹窗尺寸保持不变",
  (await page.getByRole("dialog").locator("kbd").count()) >= 5 &&
    !!boxBefore && !!boxAfter &&
    Math.abs(boxBefore.width - boxAfter.width) <= 2 &&
    Math.abs(boxBefore.height - boxAfter.height) <= 2,
  `${JSON.stringify(boxBefore)} -> ${JSON.stringify(boxAfter)}`,
)
const toggleRec = page.getByRole("button", { name: "录制快捷键：收起 / 展开研究栏" })
await toggleRec.click()
check("点击键位进入录制态", (await toggleRec.innerText()).includes("按下组合键"))
await page.keyboard.press("Escape")
check("录制态按 Esc 仅取消录制，不关闭设置弹窗", (await page.getByRole("dialog").count()) === 1 && !(await toggleRec.innerText()).includes("按下组合键"))
await toggleRec.click()
await page.keyboard.press("Alt+s")
check("改绑 Alt+S 成功写入键帽", (await toggleRec.innerText()).includes("S"))
await page.keyboard.press("Escape"); await page.getByRole("dialog").waitFor({ state: "detached" })
check("关闭设置前侧边栏处于展开态", (await page.locator('aside[aria-label="研究列表"]').count()) === 1)
await page.keyboard.press("Alt+s")
check("自定义快捷键 Alt+S 真实收起研究栏", (await page.locator('aside[aria-label="研究列表"]').count()) === 0)
await page.keyboard.press("Alt+s")
check("再次按 Alt+S 真实展开研究栏", (await page.locator('aside[aria-label="研究列表"]').count()) === 1)
await open()
await page.getByRole("button", { name: "编辑快捷键" }).click()
await page.getByRole("button", { name: "恢复默认" }).click()
check("点击“恢复默认”后按钮禁用", await page.getByRole("button", { name: "恢复默认" }).isDisabled())
await page.getByRole("button", { name: "返回" }).click()

// 工作步骤展示
script.push(call("exec_command", { cmd: "echo hello-steps", yield_time_ms: 2000 }), say("## 结果\n\n完成。"))
await page.keyboard.press("Escape"); await page.getByRole("dialog").waitFor({ state: "detached" })
await send(page, "跑一步命令"); await idle(page)
const proseSize = await page.locator(".prose-ks").last().evaluate((el) => getComputedStyle(el).fontSize)
check("回答正文用了设置的字号", proseSize === "16px", proseSize)
const visible = async (text: string) => (await page.locator("[role=log]").innerText()).includes(text)
check("标准：运行完成后步骤收起（看不到命令）", !(await visible("echo hello-steps")))
await open(); await page.getByRole("button", { name: "通用" }).click(); await page.getByLabel("工作步骤展示").selectOption("detailed"); await page.keyboard.press("Escape")
check("详细：运行完成后步骤保持展开（看得到命令）", await visible("echo hello-steps"))
await open(); await page.getByRole("button", { name: "通用" }).click(); await page.getByLabel("工作步骤展示").selectOption("standard"); await page.keyboard.press("Escape")
check("改回标准：步骤又收起", !(await visible("echo hello-steps")))

// 繁忙时的发送行为（默认“排队发送”）：运行中按 Enter 入队不调 /steer，首轮结束后自动发出并完成
let steerSeen = false
page.on("request", (r) => { if (r.url().includes("/steer")) steerSeen = true })
script.push(call("exec_command", { cmd: "sleep 3", yield_time_ms: 30000 }), say("首轮完成"))
script.push(say("排队第二轮完成"))
const box = page.getByLabel("研究问题")
const accepted = page.waitForResponse((r) => r.url().includes("/turns") && r.request().method() === "POST")
await box.fill("排队第一问"); await page.keyboard.press("Enter"); await accepted
await page.getByRole("button", { name: "停止" }).waitFor()
await box.fill("QUEUE-E2E-2 排队第二问"); await page.keyboard.press("Enter")
const queueBox = page.getByRole("region", { name: "待发队列" })
await queueBox.waitFor()
check("默认排队发送：运行中按 Enter 入待发队列且不发 /steer", (await queueBox.innerText()).includes("QUEUE-E2E-2") && !steerSeen)
await page.getByText("排队第二轮完成").waitFor({ timeout: 30000 })
await idle(page)
check("首轮正常完成后自动发出队列消息并清空队列", (await queueBox.count()) === 0 && (await visible("QUEUE-E2E-2")))

// 默认直接发送图片 + 非多模态模型返回 400 时的中文兜底提示
const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==", "base64")
await page.getByRole("button", { name: "新建研究" }).click()
await page.getByRole("heading", { name: "Kausal 研究助手" }).waitFor()
const fileInput = page.locator('input[type="file"]')
await fileInput.setInputFiles({ name: "chart.png", mimeType: "image/png", buffer: tinyPng })
await page.getByLabel("待发送图片").waitFor()
const beforeImg = app.bodies.length
script.push(say("已识别到附图"))
await send(page, "请看这张图")
await page.getByText("已识别到附图").waitFor({ timeout: 30000 })
await idle(page)
const imgReq = app.bodies.slice(beforeImg).some((b) => JSON.stringify(b).includes("image_url"))
check("默认直接支持发送图片到上游（无需勾选开关）", imgReq)

await page.getByRole("button", { name: "新建研究" }).click()
await page.getByRole("heading", { name: "Kausal 研究助手" }).waitFor()
await fileInput.setInputFiles({ name: "chart2.png", mimeType: "image/png", buffer: tinyPng })
await page.getByLabel("待发送图片").waitFor()
script.push({ status: 400, body: JSON.stringify({ error: { message: "unknown variant `image_url`, expected `text`" } }) })
await send(page, "非多模态兜底测试")
await page.getByText(/当前模型不支持图片理解（非多模态模型）/).waitFor({ timeout: 30000 })
check("非多模态模型拒收图片时展示中文兜底提示", true)

check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close()

// 没配置模型时：直接落在“模型”页并展开 DeepSeek 密钥填写卡，仍可切到“通用设置”
const bare = await launchApp({ key: false })
await bare.page.getByRole("button", { name: "模型设置" }).click(); await bare.page.getByRole("dialog", { name: "模型设置" }).waitFor()
check("未配置模型：打开设置直接落在“模型”页并内联展开密钥输入", (await bare.page.getByLabel("API 密钥").count()) === 1)
await bare.page.getByRole("button", { name: "通用" }).click(); await bare.page.getByRole("dialog", { name: "通用设置" }).waitFor()
check("未配置模型：可以切到“通用设置”", (await bare.page.getByRole("dialog").innerText()).includes("外观"))
await bare.close(); finish()
