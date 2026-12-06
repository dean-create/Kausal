// 模型列表是声明，不替换手工模型，默认直接支持图片发送（无勾选框）；兼容极简模型页、375px 零溢出与 axe 无障碍门禁。
import { check, finish, launchApp } from "./lib"
import { mkdirSync } from "node:fs"
import path from "node:path"

const axe = process.env.SETTINGS_AXE === "1", dark = process.env.E2E_DARK === "1"
const app = await launchApp({ dark, bypassCSP: axe }), { page } = app
const requests: any[] = []
page.on("request", (request) => { if (request.method() === "PUT" && new URL(request.url()).pathname === "/api/settings") requests.push(request.postDataJSON()) })
try {
  await page.getByRole("button", { name: "模型设置", exact: true }).click()
  const modelsDlg = page.getByRole("dialog", { name: "模型设置", exact: true }); await modelsDlg.waitFor()

  // 1. 手工填写未列出的模型：保存 null 声明，同时默认支持发送图片
  await modelsDlg.getByText("手动填写模型 ID", { exact: true }).click()
  await modelsDlg.getByLabel("模型 ID", { exact: true }).fill("manual-unlisted-model")
  const manualSaved = page.waitForResponse((r) => r.request().method() === "PUT" && new URL(r.url()).pathname === "/api/settings")
  await modelsDlg.getByRole("button", { name: "使用此模型", exact: true }).click()
  const manualPersisted = await (await manualSaved).json()
  check("手工模型未知声明保存null，默认支持发送图片", requests.at(-1)?.model === "manual-unlisted-model" && requests.at(-1)?.modelInfo?.contextWindow === null && requests.at(-1)?.modelInfo?.images === null && manualPersisted.modelInfo?.contextWindow === null && manualPersisted.modelInfo?.images === null && manualPersisted.imageInputEnabled === true)

  // 2. 在 DeepSeek 内联配置中测试自定义地址：不显示“环境变量 · 只读”，输入框可编辑；读取列表不替换用户手工模型、不冒称“连接成功”
  check("环境变量后备厂商不显示“环境变量 · 只读”且不显示断开按钮", !(await modelsDlg.innerText()).includes("环境变量 · 只读") && (await modelsDlg.getByRole("button", { name: "断开 深度求索（DeepSeek）" }).count()) === 0)
  await modelsDlg.getByRole("button", { name: "编辑 深度求索（DeepSeek）", exact: true }).click()
  const expandedText = await modelsDlg.innerText()
  check("环境变量后备时 API 密钥输入框始终可写，且不显示只读提示与步骤条", !(await modelsDlg.getByLabel("API 密钥").isDisabled()) && !expandedText.includes("环境变量（只读）") && !expandedText.includes("启动环境变量优先于本地凭据文件") && !expandedText.includes("1 密钥"))
  await modelsDlg.getByText("自定义设置", { exact: true }).click()
  await modelsDlg.getByLabel("自定义地址（可选）", { exact: true }).fill(app.upstream.url.toString().replace(/\/$/, "") + "/v1")
  const listed = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/settings/test")
  await modelsDlg.getByRole("button", { name: "测试连接", exact: true }).click()
  await listed
  check("列表读取成功不冒称工具可用", (await modelsDlg.innerText()).includes("模型列表读取成功") && !(await modelsDlg.innerText()).includes("连接成功"))
  const saved = page.waitForResponse((response) => response.request().method() === "PUT" && new URL(response.url()).pathname === "/api/settings")
  await modelsDlg.getByRole("button", { name: "保存设置", exact: true }).click()
  await saved
  await modelsDlg.getByRole("button", { name: "编辑 深度求索（DeepSeek）", exact: true }).waitFor()
  check("读取列表不替换用户手工模型", requests.at(-1)?.model === "manual-unlisted-model")

  // 3. 验证已移除能力自检入口与“允许发送图片”勾选框
  check("模型设置已移除能力自检与图片勾选框", (await modelsDlg.getByRole("button", { name: "能力自检" }).count()) === 0 && (await modelsDlg.getByLabel("允许发送图片").count()) === 0)

  // 4. 在 DeepSeek 内联配置中验证清空地址不意外折叠自定义设置、旧地址迟到响应不污染新地址声明、保存新地址清零旧声明
  await modelsDlg.getByRole("button", { name: "编辑 深度求索（DeepSeek）", exact: true }).click()
  const provSection = modelsDlg.getByRole("region", { name: "模型提供商" })
  const customDetails = provSection.locator("details")
  if (!(await customDetails.evaluate((el) => (el as HTMLDetailsElement).open))) await modelsDlg.getByText("自定义设置", { exact: true }).click()
  await modelsDlg.getByLabel("自定义地址（可选）", { exact: true }).fill("")
  check("清空自定义地址时自定义设置保持展开不丢失焦点", await customDetails.evaluate((el) => (el as HTMLDetailsElement).open))
  let release = () => {}, captured = () => {}
  const held = new Promise<void>((resolve) => { release = resolve }), arrived = new Promise<void>((resolve) => { captured = resolve })
  await page.route("**/api/settings/test", async (route) => { captured(); await held; await route.fulfill({ json: { ok: true, models: [{ id: "manual-unlisted-model", name: "旧地址声明", contextWindow: 65536, images: true }] } }) }, { times: 1 })
  const stale = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/settings/test")
  await modelsDlg.getByRole("button", { name: "测试连接", exact: true }).click(); await arrived
  await modelsDlg.getByLabel("自定义地址（可选）", { exact: true }).fill(app.upstream.url.toString().replace(/\/$/, "") + "/changed-v1")
  release(); await stale; await page.waitForTimeout(80)
  check("旧地址迟到声明不展示为新地址能力", !(await modelsDlg.innerText()).includes("旧地址声明") && !(await modelsDlg.innerText()).includes("模型列表读取成功"))
  const changedSaved = page.waitForResponse((response) => response.request().method() === "PUT" && new URL(response.url()).pathname === "/api/settings")
  await modelsDlg.getByRole("button", { name: "保存设置", exact: true }).click(); await changedSaved
  await modelsDlg.getByRole("button", { name: "编辑 深度求索（DeepSeek）", exact: true }).waitFor()
  check("新地址保存不借旧声明", requests.at(-1)?.modelInfo?.contextWindow === null && requests.at(-1)?.modelInfo?.images === null)

  // 5. 375px 窄屏零溢出 + Axe 无严重无障碍问题（覆盖模型与厂商统一页与内联展开态）
  const checkLayoutAndAxe = async (name: string, dlg: ReturnType<typeof page.getByRole>) => {
    const noOverflow = await dlg.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && [...el.querySelectorAll("div")].every((node) => node.scrollWidth <= node.clientWidth + 1)) && await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
    check(`375px ${name}没有内部横向溢出`, noOverflow)
    if (axe) {
      await dlg.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))))
      await page.addScriptTag({ path: path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js") })
      const violations = await page.evaluate(async () => ((await (window as any).axe.run(document, { resultTypes: ["violations"] })).violations as any[]).filter((v) => ["serious", "critical"].includes(v.impact)).map((v) => v.id))
      check(`${name} axe无严重问题`, violations.length === 0, violations)
    }
  }
  await page.setViewportSize({ width: 375, height: 812 })
  await checkLayoutAndAxe("模型设置页（收起态）", modelsDlg)
  await modelsDlg.getByRole("button", { name: "编辑 深度求索（DeepSeek）", exact: true }).click()
  await modelsDlg.getByLabel("API 密钥").waitFor()
  await checkLayoutAndAxe("模型设置页（内联展开态）", modelsDlg)
  if (process.env.SHOTS) { mkdirSync(process.env.SHOTS, { recursive: true }); await page.screenshot({ path: path.join(process.env.SHOTS, `settings-declaration-${dark ? "dark" : "light"}.png`) }) }
  await page.keyboard.press("Escape")
  check("设置操作不发模型聊天请求且无脚本错误", app.bodies.length === 0 && app.errors.length === 0, app.errors)
} finally {
  for (const worker of app.g.workers.values()) await worker.ensure().catch(() => {})
  for (const worker of app.g.workers.values()) await worker.stopAndWait()
  await app.close()
}
finish()
