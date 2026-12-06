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

// 平铺精选 13 家头部厂商：不含冷门三方、搜索别名筛选火山方舟、分类筛选算力与聚合、直接点配置月之暗面
const providersRegion = dlg.getByRole("region", { name: "模型提供商" })
const providersText = await providersRegion.innerText()
check("内置厂商列表不堆满“未实测”标签且隐藏冷门三方平台", !providersText.includes("未实测") && !providersText.includes("无问芯穹") && !providersText.includes("派欧云") && !providersText.includes("七牛云"))
check("DeepSeek 等精选厂商渲染真实 SVG 品牌 Logo", (await providersRegion.locator('svg[data-provider-logo="deepseek"]').count()) === 1)
await providersRegion.getByRole("searchbox", { name: "搜索厂商" }).fill("豆包")
check("搜索别名可筛选出火山方舟（豆包）", (await providersRegion.getByRole("button", { name: "配置 火山方舟（豆包）" }).count()) === 1 && (await providersRegion.getByRole("button", { name: "配置 魔搭社区（ModelScope）" }).count()) === 0)
await providersRegion.getByRole("searchbox", { name: "搜索厂商" }).fill("")
await providersRegion.getByRole("group", { name: "厂商分类" }).getByRole("button", { name: "算力与聚合" }).click()
check("算力与聚合分类展示魔搭社区并过滤官方直连", (await providersRegion.getByRole("button", { name: "配置 魔搭社区（ModelScope）" }).count()) === 1 && (await providersRegion.getByRole("button", { name: "配置 火山方舟（豆包）" }).count()) === 0)
await providersRegion.getByRole("group", { name: "厂商分类" }).getByRole("button", { name: "全部" }).click()

await providersRegion.getByRole("button", { name: "配置 月之暗面（Kimi）" }).click()
check("模型设置不再展示能力自检按钮", (await dlg.getByRole("button", { name: "能力自检" }).count()) === 0)
check("内联配置区不展示未实测或跨厂商新建研究警告", !(await providersRegion.innerText()).includes("尚未做过真实连通验证") && !(await providersRegion.innerText()).includes("需要新建研究"))
await dlg.getByRole("button", { name: "收起 月之暗面（Kimi）" }).click()
check("收起内联卡片后设置弹窗保持打开", (await dlg.count()) === 1)

// 展开深度求索（DeepSeek）内联填写密钥 -> 显示/隐藏 -> 测试连接 -> 保存设置
await dlg.getByRole("button", { name: "配置 深度求索（DeepSeek）", exact: true }).click()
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

// 再连第二家：先展开折叠的“更多模型提供商”，再使用“仅保存密钥”不切走当前深度求索（DeepSeek）
const moreToggle = providersRegion.getByRole("button", { name: /更多模型提供商/ })
check("已有可用供应商时默认折叠未配置厂商列表", (await moreToggle.getAttribute("aria-expanded")) === "false")
await moreToggle.click()
await providersRegion.getByRole("button", { name: "配置 月之暗面（Kimi）" }).click()
await dlg.getByLabel("API 密钥").fill("sk-KIMI-BACKUP-123456")
await dlg.getByRole("button", { name: "仅保存密钥" }).click()
await dlg.getByText("已保存 月之暗面（Kimi） 密钥").waitFor()
check("仅保存密钥保留原当前厂商，同时将新厂商归入模型提供商列表", (await providersRegion.innerText()).includes("Kimi") && (await providersRegion.innerText()).includes("DeepSeek") && (await providersRegion.innerText()).includes("当前使用"))
await dlg.getByRole("button", { name: "断开 月之暗面（Kimi）" }).click()
await dlg.getByText("已断开 月之暗面（Kimi）").waitFor()

const modelSection = dlg.getByRole("region", { name: "可用模型" })
const dsModelsToggle = modelSection.getByRole("button", { name: /展开 深度求索（DeepSeek）/ })
check("选择默认模型默认折叠并在头部显示当前生效模型", (await dsModelsToggle.getAttribute("aria-expanded")) === "false")
await dsModelsToggle.click()
await modelSection.locator("button[aria-pressed]").nth(1).waitFor()
check("展开后读取到模型列表并可选择", (await modelSection.locator("button[aria-pressed]").count()) === 2)
await modelSection.getByRole("button", { name: /收起 深度求索（DeepSeek）/ }).click()
check("可再次折叠默认模型列表", (await modelSection.locator("button[aria-pressed]").count()) === 0)

await page.keyboard.press("Escape"); await dlg.waitFor({ state: "detached" })
check("保存后“未配置密钥”提示消失", await page.getByText("尚未配置模型密钥").count() === 0)
check("DOM 中不含密钥", !(await page.content()).includes("sk-UI-SECRET") && !(await page.content()).includes("sk-KIMI-BACKUP"))

await page.setViewportSize({ width: 390, height: 780 })
await page.getByRole("button", { name: "打开研究列表" }).click()
await page.getByRole("button", { name: "模型设置" }).first().click()
const reopened = page.getByRole("dialog", { name: "模型设置" }); await reopened.waitFor()
check("窄屏设置页无横向滚动", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))

// 验证已连接时卡片默认收起、可展开/收起，断开最后一家后自动展开深度求索（DeepSeek）
const dsToggle = reopened.getByRole("button", { name: /编辑 深度求索（DeepSeek）/ })
check("已连接时提供商表单默认收起", (await dsToggle.getAttribute("aria-expanded")) === "false")
await dsToggle.click()
check("点击编辑可展开内联配置", (await reopened.getByRole("button", { name: "收起 深度求索（DeepSeek）" }).getAttribute("aria-expanded")) === "true")
await reopened.getByRole("button", { name: "收起 深度求索（DeepSeek）" }).click()
check("再次点击收起内联配置", (await reopened.getByRole("button", { name: "编辑 深度求索（DeepSeek）" }).getAttribute("aria-expanded")) === "false")
await reopened.getByRole("button", { name: "断开 深度求索（DeepSeek）" }).click()
await reopened.getByText("已断开 深度求索（DeepSeek）").waitFor()
check("断开最后一家已连接厂商后自动展开 DeepSeek 密钥填写", (await reopened.getByRole("button", { name: "收起 深度求索（DeepSeek）" }).getAttribute("aria-expanded")) === "true")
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

// 验证全视口设置页在切换页签与展开面板时外框宽高保持满视口固定，超出内容仅在右侧滚动区滚动
const anyDlg = page.getByRole("dialog")
const cardSize = () => anyDlg.evaluate((el) => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } })
const sizeDefault = await cardSize()
await anyDlg.getByRole("button", { name: "通用" }).click()
await anyDlg.getByRole("radiogroup", { name: "外观" }).waitFor()
const sizeGeneral = await cardSize()
await anyDlg.getByRole("button", { name: "模型", exact: true }).click()
await dlg.getByRole("button", { name: /自定义模型 API/ }).click()
const addPanel = dlg.getByLabel("添加模型提供商")
await addPanel.waitFor()
const moreBtn = dlg.getByRole("button", { name: /更多模型提供商/ })
if ((await moreBtn.getAttribute("aria-expanded")) === "false") await moreBtn.click()
const sizeExpanded = await cardSize()
const paneScrolls = await dlg.locator(".overflow-y-auto").first().evaluate((el) => el.scrollHeight > el.clientHeight)
check("切换通用/模型页与展开添加面板后，全视口设置页宽高保持固定且右侧内容可滚动",
  sizeDefault.w === 1360 && sizeDefault.h === 860
  && Math.abs(sizeGeneral.w - sizeDefault.w) <= 1 && Math.abs(sizeGeneral.h - sizeDefault.h) <= 1
  && Math.abs(sizeExpanded.w - sizeDefault.w) <= 1 && Math.abs(sizeExpanded.h - sizeDefault.h) <= 1
  && paneScrolls,
  JSON.stringify({ sizeDefault, sizeGeneral, sizeExpanded, paneScrolls }))
await addPanel.getByRole("button", { name: "收起添加提供商" }).click()
await addPanel.waitFor({ state: "detached" })

check("重试测例前页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await dlg.getByRole("button", { name: /自定义模型 API/ }).click()
await addPanel.waitFor()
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

// Phase 4–5：8 栏设置导航、Skill 管理页、MCP 管理页
const expectedTabs = ["通用", "模型", "Skill", "MCP", "研究约定", "期刊排版", "项目与数据", "方法与环境"]
const actualTabs = (await anyDlg.locator("nav button").allInnerTexts()).map((s) => s.trim())
check("设置页展示完整 8 栏导航且 Skill/MCP 位于模型下方", JSON.stringify(actualTabs) === JSON.stringify(expectedTabs), JSON.stringify(actualTabs))

// Skill 页：搜索、来源/范围筛选、开关切换、外部同步开关、新建与删除自定义技能
await anyDlg.getByRole("button", { name: "Skill", exact: true }).click()
const rwSwitch = anyDlg.getByRole("switch", { name: "启用技能 research-workflow" })
await rwSwitch.waitFor()
check("技能页默认加载内置技能 research-workflow", (await rwSwitch.getAttribute("aria-checked")) === "true")

const skillSearch = anyDlg.getByRole("searchbox", { name: "搜索技能" })
await skillSearch.fill("双重差分")
check("技能搜索可按中文描述过滤出 did", (await anyDlg.getByRole("switch", { name: "启用技能 did" }).count()) === 1 && (await rwSwitch.count()) === 0)
await skillSearch.fill("")

await anyDlg.getByLabel("按来源筛选").selectOption("curated")
check("按来源筛选精选开源隐藏内置技能并展示精选开源徽标", (await rwSwitch.count()) === 0 && (await anyDlg.getByText("精选开源").count()) >= 1)
await anyDlg.getByLabel("按来源筛选").selectOption("all")

await anyDlg.getByLabel("按范围筛选").selectOption("global")
check("按范围筛选全局保留全局技能", (await rwSwitch.count()) === 1)
await anyDlg.getByLabel("按范围筛选").selectOption("all")

await rwSwitch.click()
await anyDlg.locator('[aria-label="启用技能 research-workflow"][aria-checked="false"]').waitFor()
check("可将 research-workflow 切换为停用", (await rwSwitch.getAttribute("aria-checked")) === "false")
await rwSwitch.click()
await anyDlg.locator('[aria-label="启用技能 research-workflow"][aria-checked="true"]').waitFor()
check("可将 research-workflow 重新切换为启用", (await rwSwitch.getAttribute("aria-checked")) === "true")

const extSyncSwitch = anyDlg.getByRole("switch", { name: "同步本机 Claude 等外部技能目录" })
const extBefore = await extSyncSwitch.getAttribute("aria-checked")
const extNext = extBefore === "true" ? "false" : "true"
await extSyncSwitch.click()
await anyDlg.locator(`[aria-label="同步本机 Claude 等外部技能目录"][aria-checked="${extNext}"]`).waitFor()
check("可切换同步本机 Claude 等外部技能目录开关", (await extSyncSwitch.getAttribute("aria-checked")) === extNext)
await extSyncSwitch.click()
await anyDlg.locator(`[aria-label="同步本机 Claude 等外部技能目录"][aria-checked="${extBefore}"]`).waitFor()

await anyDlg.getByRole("button", { name: "添加技能" }).click()
await anyDlg.getByRole("menuitem", { name: "新建自定义技能" }).click()
const createSkillDlg = page.getByRole("dialog", { name: "新建自定义技能" })
await createSkillDlg.waitFor()
await createSkillDlg.getByLabel("名称").fill("e2e-custom-skill")
await createSkillDlg.getByLabel("简介").fill("E2E 临时自定义技能")
await createSkillDlg.getByLabel("SKILL.md").fill("# E2E Skill\n\nCustom skill instructions.")
await createSkillDlg.getByRole("button", { name: "保存", exact: true }).click()
await createSkillDlg.waitFor({ state: "detached" })
const customSkillSwitch = anyDlg.getByRole("switch", { name: "启用技能 e2e-custom-skill" })
await customSkillSwitch.waitFor()
check("新建自定义技能后立即出现在列表中", (await customSkillSwitch.count()) === 1)
await anyDlg.getByRole("button", { name: /E2E Skill|e2e-custom-skill/ }).click()
await anyDlg.getByRole("button", { name: "删除", exact: true }).click()
await customSkillSwitch.waitFor({ state: "detached" })
check("删除自定义技能后从列表中移除", (await customSkillSwitch.count()) === 0)

// MCP 页：极简空态、表单新增 STDIO/HTTP、JSON 粘贴导入、密钥脱敏与删除
await anyDlg.getByRole("button", { name: "MCP", exact: true }).click()
await anyDlg.getByText("尚未配置 MCP 服务").waitFor()
check("MCP 页无服务时展示极简空态", (await anyDlg.getByText("尚未配置 MCP 服务").count()) === 1)

await anyDlg.getByRole("button", { name: "添加 MCP" }).click()
await anyDlg.getByRole("menuitem", { name: "表单配置" }).click()
const addMcpDlg = page.getByRole("dialog", { name: "添加 MCP 服务" })
await addMcpDlg.waitFor()
await addMcpDlg.getByLabel("名称").fill("e2e-stdio")
await addMcpDlg.getByLabel("命令").fill("echo")
await addMcpDlg.getByLabel("参数（空格分隔）").fill("hello")
await addMcpDlg.getByRole("button", { name: "+ 添加变量" }).click()
await addMcpDlg.getByPlaceholder("KEY").fill("API_TOKEN")
await addMcpDlg.getByPlaceholder("VALUE").fill("super-secret-mcp-value-123")
await addMcpDlg.getByRole("button", { name: "保存", exact: true }).click()
await addMcpDlg.waitFor({ state: "detached" })
await anyDlg.getByRole("button", { name: "删除 e2e-stdio" }).waitFor()
check("表单新增 STDIO MCP 服务成功且 DOM 不含明文密钥", (await anyDlg.getByText("e2e-stdio").count()) >= 1 && !(await page.content()).includes("super-secret-mcp-value-123"))

await anyDlg.getByRole("button", { name: "编辑 e2e-stdio" }).click()
const editMcpDlg = page.getByRole("dialog", { name: "编辑 MCP 服务" })
await editMcpDlg.waitFor()
check("编辑 MCP 服务时环境变量密钥已脱敏为 ••••••••", (await editMcpDlg.getByPlaceholder("VALUE").inputValue()) === "••••••••")
await editMcpDlg.getByRole("button", { name: "取消", exact: true }).click()
await editMcpDlg.waitFor({ state: "detached" })

await anyDlg.getByRole("button", { name: "添加 MCP" }).click()
await anyDlg.getByRole("menuitem", { name: "表单配置" }).click()
await addMcpDlg.waitFor()
await addMcpDlg.getByLabel("名称").fill("e2e-http")
await addMcpDlg.getByLabel("传输方式").selectOption("http")
await addMcpDlg.getByLabel("URL").fill("https://example.com/mcp")
await addMcpDlg.getByLabel("Bearer Token").fill("bearer-secret-999")
await addMcpDlg.getByRole("button", { name: "保存", exact: true }).click()
await addMcpDlg.waitFor({ state: "detached" })
await anyDlg.getByRole("button", { name: "删除 e2e-http" }).waitFor()
check("表单新增 HTTP MCP 服务成功且 DOM 不含 Bearer Token", (await anyDlg.getByText("e2e-http").count()) >= 1 && !(await page.content()).includes("bearer-secret-999"))

await anyDlg.getByRole("button", { name: "添加 MCP" }).click()
await anyDlg.getByRole("menuitem", { name: "粘贴 JSON 导入" }).click()
const jsonMcpDlg = page.getByRole("dialog", { name: "粘贴 JSON 导入 MCP" })
await jsonMcpDlg.waitFor()
await jsonMcpDlg.getByLabel("JSON").fill(JSON.stringify({ mcpServers: { "e2e-json": { command: "echo", args: ["json-ok"] } } }))
await jsonMcpDlg.getByRole("button", { name: "导入", exact: true }).click()
await jsonMcpDlg.waitFor({ state: "detached" })
await anyDlg.getByRole("button", { name: "删除 e2e-json" }).waitFor()
check("粘贴 mcpServers JSON 导入 MCP 服务成功", (await anyDlg.getByText("e2e-json").count()) >= 1)

await anyDlg.getByRole("button", { name: "删除 e2e-stdio" }).click()
await anyDlg.getByRole("button", { name: "删除 e2e-stdio" }).waitFor({ state: "detached" })
await anyDlg.getByRole("button", { name: "删除 e2e-http" }).click()
await anyDlg.getByRole("button", { name: "删除 e2e-http" }).waitFor({ state: "detached" })
await anyDlg.getByRole("button", { name: "删除 e2e-json" }).click()
await anyDlg.getByRole("button", { name: "删除 e2e-json" }).waitFor({ state: "detached" })
await anyDlg.getByText("尚未配置 MCP 服务").waitFor()
check("删除全部 MCP 服务后恢复极简空态", (await anyDlg.getByText("尚未配置 MCP 服务").count()) === 1)

check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
