// G8：极简模型设置页（无副标题/步骤条/推理与上下文/图片勾选、API 密钥与测连同行、默认模型下拉、保存密钥清空 DOM、断开恢复、固定 768×616 弹窗、390px 无溢出）。
import { check, finish, launchApp } from "./lib"
const app = await launchApp({ key: false }); const { page } = app
check("未配置密钥时显示提示", await page.getByText("尚未配置模型密钥").count() === 1)
await page.getByRole("button", { name: "模型设置" }).click()
const dlg = page.getByRole("dialog", { name: "模型设置" }); await dlg.waitFor()
await dlg.getByLabel("API 密钥").waitFor()
check("未配置时默认内联展开 DeepSeek 密钥输入", (await dlg.getByLabel("API 密钥").count()) === 1)
const initText = await dlg.innerText()
check(
  "模型设置已去掉副标题、步骤条、推理/上下文与图片勾选框",
  !initText.includes("配置模型厂商密钥与默认模型")
    && !initText.includes("1 密钥")
    && !initText.includes("推理强度")
    && !initText.includes("上下文窗口")
    && !initText.includes("允许发送图片"),
)

// 展开 + 添加模型提供商 -> 内置厂商分类/搜索 -> 选择 Kimi 内联卡片
await dlg.getByRole("button", { name: /添加模型提供商/ }).click()
const addPanel = dlg.getByLabel("添加模型提供商"); await addPanel.waitFor()
check("内置厂商列表不堆满“未实测”标签", !(await addPanel.innerText()).includes("未实测"))
await addPanel.getByRole("searchbox", { name: "搜索厂商" }).fill("豆包")
check("搜索别名可筛选出火山方舟（豆包）", (await addPanel.getByRole("button", { name: "连接 火山方舟（豆包）" }).count()) === 1 && (await addPanel.getByRole("button", { name: "连接 魔搭社区（ModelScope）" }).count()) === 0)
await addPanel.getByRole("searchbox", { name: "搜索厂商" }).fill("")
await addPanel.getByRole("group", { name: "厂商分类" }).getByRole("button", { name: "算力与聚合" }).click()
check("算力与聚合分类展示魔搭社区并过滤官方直连", (await addPanel.getByRole("button", { name: "连接 魔搭社区（ModelScope）" }).count()) === 1 && (await addPanel.getByRole("button", { name: "连接 火山方舟（豆包）" }).count()) === 0)
await addPanel.getByRole("group", { name: "厂商分类" }).getByRole("button", { name: "全部" }).click()

await addPanel.getByRole("button", { name: "连接 Kimi（月之暗面）" }).click()
await addPanel.waitFor({ state: "detached" })
const kimiCard = dlg.getByRole("region", { name: "模型提供商" })
check("模型设置不再展示能力自检按钮", (await dlg.getByRole("button", { name: "能力自检" }).count()) === 0)
check("内联配置区不展示未实测或跨厂商新建研究警告", !(await kimiCard.innerText()).includes("尚未做过真实连通验证") && !(await kimiCard.innerText()).includes("需要新建研究"))
await dlg.getByRole("button", { name: "收起 Kimi（月之暗面）" }).click()
check("收起内联卡片后设置弹窗保持打开", (await dlg.count()) === 1)

// 展开 DeepSeek 内联填写密钥 -> 显示/隐藏 -> 测试连接 -> 保存设置
await dlg.getByRole("button", { name: "编辑 DeepSeek", exact: true }).click()
await dlg.getByLabel("API 密钥").waitFor()
await dlg.getByText("自定义设置", { exact: true }).click()
await dlg.getByLabel("自定义地址（可选）").fill(app.upstream.url.toString().replace(/\/$/, "") + "/v1")
await dlg.getByLabel("API 密钥").fill("sk-UI-SECRET-123456789")
await dlg.getByRole("button", { name: "显示密钥" }).click()
check("输入草稿时可点击小眼睛切换显隐", (await dlg.getByLabel("API 密钥").getAttribute("type")) === "text")
await dlg.getByRole("button", { name: "隐藏密钥" }).click()
check("再次点击隐藏草稿", (await dlg.getByLabel("API 密钥").getAttribute("type")) === "password")
await dlg.getByRole("button", { name: "测试连接" }).click(); await dlg.getByText(/模型列表读取成功/).waitFor()
check("测试连接会先保存刚填的密钥，且输入框被清空", (await dlg.getByLabel("API 密钥").inputValue()) === "")
await dlg.getByLabel("API 密钥").fill("sk-UI-SECRET-987654321")
await dlg.getByRole("button", { name: "保存设置" }).click()
await dlg.getByText("已保存，下一次对话生效").waitFor()

// 再连第二家：使用“仅保存密钥”不切走当前 DeepSeek
await dlg.getByRole("button", { name: /添加模型提供商/ }).click()
await addPanel.getByRole("button", { name: "连接 Kimi（月之暗面）" }).click()
await dlg.getByLabel("API 密钥").fill("sk-KIMI-BACKUP-123456")
await dlg.getByRole("button", { name: "仅保存密钥" }).click()
await dlg.getByText("已保存 Kimi（月之暗面） 密钥").waitFor()
const providersRegion = dlg.getByRole("region", { name: "模型提供商" })
check("仅保存密钥保留原当前厂商，同时将新厂商归入模型提供商列表", (await providersRegion.innerText()).includes("Kimi") && (await providersRegion.innerText()).includes("DeepSeek") && (await providersRegion.innerText()).includes("当前使用"))
await dlg.getByRole("button", { name: "断开 Kimi（月之暗面）" }).click()
await dlg.getByText("已断开 Kimi（月之暗面）").waitFor()

const modelSection = dlg.getByRole("region", { name: "可用模型" })
await modelSection.locator("button[aria-pressed]").nth(1).waitFor()
check("读取到模型列表并可选择", (await modelSection.locator("button[aria-pressed]").count()) === 2)

await page.keyboard.press("Escape"); await dlg.waitFor({ state: "detached" })
check("保存后“未配置密钥”提示消失", await page.getByText("尚未配置模型密钥").count() === 0)
check("DOM 中不含密钥", !(await page.content()).includes("sk-UI-SECRET") && !(await page.content()).includes("sk-KIMI-BACKUP"))

await page.setViewportSize({ width: 390, height: 780 })
await page.getByRole("button", { name: "打开研究列表" }).click()
await page.getByRole("button", { name: "模型设置" }).first().click()
const reopened = page.getByRole("dialog", { name: "模型设置" }); await reopened.waitFor()
check("窄屏设置页无横向滚动", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))

// 验证已连接时卡片默认收起、可展开/收起，断开最后一家后自动展开 DeepSeek
const dsToggle = reopened.getByRole("button", { name: /编辑 DeepSeek/ })
check("已连接时提供商表单默认收起", (await dsToggle.getAttribute("aria-expanded")) === "false")
await dsToggle.click()
check("点击编辑可展开内联配置", (await reopened.getByRole("button", { name: "收起 DeepSeek" }).getAttribute("aria-expanded")) === "true")
await reopened.getByRole("button", { name: "收起 DeepSeek" }).click()
check("再次点击收起内联配置", (await reopened.getByRole("button", { name: "编辑 DeepSeek" }).getAttribute("aria-expanded")) === "false")
await reopened.getByRole("button", { name: "断开 DeepSeek" }).click()
await reopened.getByText("已断开 DeepSeek").waitFor()
check("断开最后一家已连接厂商后自动展开 DeepSeek 密钥填写", (await reopened.getByRole("button", { name: "收起 DeepSeek" }).getAttribute("aria-expanded")) === "true")
await page.keyboard.press("Escape"); await reopened.waitFor({ state: "detached" })
check("断开当前厂商后主界面恢复未配置密钥提示", (await page.getByText("尚未配置模型密钥").count()) === 1)

// 验证极简内联配置：测连后下拉选模型并保存，自动落默认 512K 上下文（不在设置中暴露推理/上下文）
await page.setViewportSize({ width: 1360, height: 860 })
await page.getByRole("button", { name: "模型设置" }).click(); await dlg.waitFor()
await page.route("**/api/settings/test", async (route) => {
  await route.fulfill({
    json: {
      ok: true,
      models: [
        { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", contextWindow: 1048576, images: true, supportedEfforts: ["low", "high", "max"], defaultEffort: "high" },
        { id: "tencent-256k", name: "Tencent 256K", contextWindow: 256000, images: false },
      ],
    },
  })
}, { times: 1 })
await dlg.getByLabel("API 密钥").fill("sk-WIZARD-SECRET-123456")
await dlg.getByRole("button", { name: "测试连接" }).click()
const modelSelect = dlg.getByLabel("选择模型")
await modelSelect.waitFor()
await modelSelect.selectOption("tencent-256k")
await modelSelect.selectOption("deepseek-flash")
await dlg.getByRole("button", { name: "保存设置" }).click()
await dlg.getByText("已保存，下一次对话生效").waitFor()
const persisted = await page.evaluate(async () => (await fetch("/api/settings")).json()) as any
check("保存后生效 DeepSeek-V4.1-Flash、默认 512K 上下文且默认支持图片发送", persisted.model === "deepseek-flash" && persisted.contextWindowLimit === 524288 && persisted.imageInputEnabled === true)

// 验证设置弹窗在切换页签与展开面板时外框宽高固定不动，超出内容仅在右侧滚动区滚动
const anyDlg = page.getByRole("dialog")
const cardSize = () => anyDlg.locator("> div").evaluate((el) => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } })
const sizeDefault = await cardSize()
await anyDlg.getByRole("button", { name: "通用" }).click()
await anyDlg.getByRole("radiogroup", { name: "外观" }).waitFor()
const sizeGeneral = await cardSize()
await anyDlg.getByRole("button", { name: "模型", exact: true }).click()
await dlg.getByRole("button", { name: /添加模型提供商/ }).click()
await addPanel.waitFor()
const sizeExpanded = await cardSize()
const paneScrolls = await dlg.locator(".overflow-y-auto").first().evaluate((el) => el.scrollHeight > el.clientHeight)
check("切换通用/模型页与展开添加面板后，设置弹窗宽高保持固定且右侧内容可滚动",
  sizeDefault.w === 768 && sizeDefault.h === 616
  && Math.abs(sizeGeneral.w - sizeDefault.w) <= 1 && Math.abs(sizeGeneral.h - sizeDefault.h) <= 1
  && Math.abs(sizeExpanded.w - sizeDefault.w) <= 1 && Math.abs(sizeExpanded.h - sizeDefault.h) <= 1
  && paneScrolls,
  JSON.stringify({ sizeDefault, sizeGeneral, sizeExpanded, paneScrolls }))
await addPanel.getByRole("button", { name: "收起添加提供商" }).click()
await addPanel.waitFor({ state: "detached" })

check("重试测例前页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await dlg.getByRole("button", { name: /添加模型提供商/ }).click()
await addPanel.getByRole("button", { name: "自定义模型 API" }).click()
await addPanel.getByLabel("接入名称").fill("自建 Claude 网关")
await addPanel.getByRole("button", { name: "Anthropic 兼容" }).click()
await addPanel.getByLabel("端点地址").fill(app.upstream.url.toString().replace(/\/$/, "") + "/anthropic")
await addPanel.getByLabel("API 密钥").fill("sk-CUSTOM-DRAFT-TEST-99")
await page.route("**/api/settings/test", async (route) => {
  await route.fulfill({
    json: {
      ok: true,
      models: [
        { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", contextWindow: 200000, images: true },
        { id: "claude-opus-4-1", name: "Claude Opus 4.1", contextWindow: 200000, images: true },
      ],
    },
  })
}, { times: 1 })
await addPanel.getByRole("button", { name: "测试连接" }).click()
await addPanel.getByText(/模型列表读取成功/).waitFor()
const customModelSelect = addPanel.getByLabel("选择模型")
await customModelSelect.waitFor()
await customModelSelect.selectOption("claude-opus-4-1")
const beforeSaveProviders = await page.evaluate(async () => (await fetch("/api/settings")).json()) as any
check(
  "自定义模型 API 支持保存前无落盘测试连接并可选模型",
  !beforeSaveProviders.providers.some((p: any) => p.name === "自建 Claude 网关"),
)
await addPanel.getByLabel("API 密钥").fill("short")
const errIdx = app.errors.length
await addPanel.getByRole("button", { name: "保存接入" }).click()
await addPanel.getByText("密钥格式不正确").waitFor()
const expected400 = app.errors.splice(errIdx)
check("密钥格式报错仅触发预期 400 响应", expected400.every((e) => e.includes("400")))
await addPanel.getByLabel("API 密钥").fill("sk-CUSTOM-RETRY-123456")
await addPanel.getByRole("button", { name: "保存接入" }).click()
await dlg.getByRole("button", { name: "删除 自建 Claude 网关" }).waitFor()
check("创建自定义接入时密钥校验失败后重试不产生重复条目", (await dlg.getByRole("button", { name: "删除 自建 Claude 网关" }).count()) === 1)
check("自定义接入保存密钥后 DOM 不含明文密钥", !(await page.content()).includes("sk-CUSTOM-RETRY"))
await dlg.getByRole("button", { name: "删除 自建 Claude 网关" }).click()
await dlg.getByText("已删除 自建 Claude 网关").waitFor()
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
