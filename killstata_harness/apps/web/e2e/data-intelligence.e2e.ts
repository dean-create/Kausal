// 真实 CSV / 字典记忆与一致性告警 / 阶段投影与质量门禁 / 窄屏与 Axe 无障碍；零外部模型请求。
import { rmSync } from "node:fs"
import path from "node:path"
import type { DataQualityGateSummary, PendingValidator } from "../../../packages/contract/src"
import { check, finish, idle, launchApp, say, send, shot } from "./lib"

const dark = process.env.E2E_DARK === "1"
const app = await launchApp({ dark, bypassCSP: true })
const { page } = app
const startupErrors = [...app.errors]
const scriptErrors: string[] = []
const consoleErrors: { text: string; url: string }[] = []
const expected404Urls = new Set<string>()
let expected404Count = 0

page.on("pageerror", (e) => scriptErrors.push(String(e)))
page.on("console", (m) => {
  if (m.type() === "error") consoleErrors.push({ text: m.text(), url: m.location().url })
})
page.on("response", (r) => {
  if (r.status() === 404 && new URL(r.url()).pathname.endsWith("/branch-origin/details")) {
    expected404Urls.add(r.url())
    expected404Count++
  }
})

const FILE_NAME = "panel_memory.csv"
const CSV_A = [
  "unit_id,year,const_treat,y",
  "1,2020,5,10",
  "1,2021,5,20",
  "2,2020,5,30",
  "2,2021,5,40",
].join("\n") + "\n"
const CSV_B = [
  "unit_id,year,const_treat,y",
  "10,2022,5,50",
  "10,2023,5,60",
  "20,2022,5,70",
  "20,2023,5,80",
].join("\n") + "\n"

const profileRegion = (name: string) => page.getByRole("region", { name: `数据画像详情：${name}`, exact: true })
const dictScope = (name: string) => profileRegion(name).locator(`section[aria-label="变量说明：${name}"]`)
const dictToggle = (name: string) => dictScope(name).getByRole("button", { name: /^变量含义与单位/ })

const openCanvasTab = async (tabPattern: RegExp) => {
  const openBtn = page.getByRole("button", { name: "打开交付与文件", exact: true })
  if (await openBtn.count()) await openBtn.click()
  await page.getByRole("tab", { name: tabPattern }).click()
}

const closeCanvasIfOpen = async () => {
  const closeBtn = page.getByRole("button", { name: "关闭面板", exact: true })
  if (await closeBtn.count()) await closeBtn.click()
}

const getWorkspaceIdByName = (name: string) =>
  page.evaluate(async (targetName) => {
    const list = (await (await fetch("/api/workspaces")).json()) as { id: string; name: string }[]
    const hit = list.find((w) => w.name === targetName)
    if (!hit) throw Error(`workspace not found: ${targetName}`)
    return hit.id
  }, name)

const waitUploaded = (wsId: string, fileName: string) =>
  page.waitForFunction(
    async ({ id, name }) => {
      const files = (await (await fetch(`/api/workspaces/${id}/files`)).json()) as { inputs: { path: string }[] }
      return files.inputs.some((f) => f.path === name)
    },
    { id: wsId, name: fileName },
    { timeout: 30_000 },
  )

const getDictionary = (wsId: string, fileName: string) =>
  page.evaluate(
    async ({ id, name }) =>
      (await fetch(`/api/workspaces/${id}/files/inputs/${encodeURIComponent(name)}/dictionary`)).json(),
    { id: wsId, name: fileName },
  )

const waitSaved = (name: string) =>
  dictScope(name).getByText("已保存你编辑的说明；其余字段仍按原记录保留。", { exact: true }).waitFor({ timeout: 30_000 })

const auditAxe = async (label: string) => {
  await page.waitForTimeout(350)
  await page.addScriptTag({ path: path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js") })
  const bad = await page.evaluate(async () => {
    const r = await (window as any).axe.run(document, { resultTypes: ["violations"] })
    return r.violations
      .filter((v: any) => v.impact === "serious" || v.impact === "critical")
      .map((v: any) => `${v.id}[${v.impact}]`)
  })
  check(`axe 无严重问题（${dark ? "深色" : "浅色"}·${label}）`, bad.length === 0, bad.join(", "))
}

const checkNoHorizontalOverflow = async (label: string) => {
  const overflow = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }))
  check(
    `375px 窄屏无横向滚动（${label}）`,
    overflow.scroll <= overflow.client,
    `scrollWidth=${overflow.scroll}, clientWidth=${overflow.client}`,
  )
}

try {
  // =========================================================================
  // 场景 1：跨研究记忆 + 一致性警告
  // =========================================================================
  const wsA = await getWorkspaceIdByName("默认项目")
  await page.setInputFiles('input[type="file"]', {
    name: FILE_NAME,
    mimeType: "text/csv",
    buffer: Buffer.from(CSV_A),
  })
  await waitUploaded(wsA, FILE_NAME)

  await openCanvasTab(/^数据/)
  check("工作区 A 单文件进入数据页签默认自动展开画像", (await page.getByRole("button", { name: `数据画像：${FILE_NAME}`, exact: true }).getAttribute("aria-expanded")) === "true")
  await profileRegion(FILE_NAME).getByText("4 行 × 4 列", { exact: true }).waitFor({ timeout: 90_000 })
  await dictToggle(FILE_NAME).click()
  await dictScope(FILE_NAME).getByLabel("选择变量", { exact: true }).waitFor({ timeout: 30_000 })

  // 在工作区 A 保存 unit_id / year / const_treat 的部分说明，保留 y 为空
  await dictScope(FILE_NAME).getByLabel("选择变量", { exact: true }).selectOption("unit_id")
  await dictScope(FILE_NAME).getByLabel("变量含义", { exact: true }).fill("企业统一编号")
  await dictScope(FILE_NAME).getByLabel("观测单位", { exact: true }).fill("企业")
  await dictScope(FILE_NAME).getByLabel("实体键", { exact: true }).check()

  await dictScope(FILE_NAME).getByLabel("选择变量", { exact: true }).selectOption("year")
  await dictScope(FILE_NAME).getByLabel("变量含义", { exact: true }).fill("统计年份")
  await dictScope(FILE_NAME).getByLabel("时间口径", { exact: true }).fill("年度")
  await dictScope(FILE_NAME).getByLabel("时间", { exact: true }).check()

  await dictScope(FILE_NAME).getByLabel("选择变量", { exact: true }).selectOption("const_treat")
  await dictScope(FILE_NAME).getByLabel("变量含义", { exact: true }).fill("政策处理分组")
  await dictScope(FILE_NAME).getByLabel("计量单位", { exact: true }).fill("虚拟变量")

  await dictScope(FILE_NAME).getByRole("button", { name: "保存说明", exact: true }).click()
  await waitSaved(FILE_NAME)
  const dictA = await getDictionary(wsA, FILE_NAME)
  check(
    "工作区 A 字典保存成功且 y 列保持为空",
    dictA.dictionary.revision === 1 &&
      dictA.dictionary.columns.find((c: any) => c.name === "unit_id")?.meaning === "企业统一编号" &&
      dictA.dictionary.columns.find((c: any) => c.name === "y")?.meaning === null,
  )

  await closeCanvasIfOpen()

  // 创建工作区 B，上传同名同结构 CSV
  await page.getByRole("button", { name: "新建项目", exact: true }).click()
  await page.getByRole("dialog", { name: "新建项目", exact: true }).waitFor({ timeout: 10_000 })
  await page.getByLabel("名称", { exact: true }).fill("跨研究测试项目B")
  await page.keyboard.press("Enter")
  const wsBBtn = page.getByRole("button", { name: "跨研究测试项目B", exact: true })
  await wsBBtn.waitFor({ timeout: 15_000 })
  await page.waitForFunction(
    () => document.querySelector('button[aria-current="true"]')?.textContent?.includes("跨研究测试项目B"),
    undefined,
    { timeout: 15_000 },
  )
  const wsB = await getWorkspaceIdByName("跨研究测试项目B")

  await page.setInputFiles('input[type="file"]', {
    name: FILE_NAME,
    mimeType: "text/csv",
    buffer: Buffer.from(CSV_B),
  })
  await waitUploaded(wsB, FILE_NAME)

  await openCanvasTab(/^数据/)
  check("工作区 B 单文件进入数据页签默认自动展开画像", (await page.getByRole("button", { name: `数据画像：${FILE_NAME}`, exact: true }).getAttribute("aria-expanded")) === "true")
  await profileRegion(FILE_NAME).getByText("4 行 × 4 列", { exact: true }).waitFor({ timeout: 90_000 })

  // 折叠态即可看到「条历史建议」徽标
  const collapsedToggle = dictToggle(FILE_NAME)
  await page.waitForFunction(
    (name) => {
      const btn = document.querySelector(`section[aria-label="变量说明：${name}"] button`)
      return Boolean(btn && /\d+\s*条历史建议/.test(btn.textContent ?? ""))
    },
    FILE_NAME,
    { timeout: 30_000 },
  )
  const collapsedText = await collapsedToggle.innerText()
  check(
    "折叠状态的「变量含义与单位」按钮直接显示历史建议徽标",
    (await collapsedToggle.getAttribute("aria-expanded")) === "false" && /\d+\s*条历史建议/.test(collapsedText),
    collapsedText,
  )

  // 展开字典并验证跨研究建议与不覆盖草稿行为
  await collapsedToggle.click()
  await dictScope(FILE_NAME).getByLabel("选择变量", { exact: true }).waitFor({ timeout: 30_000 })
  const memoryRegion = dictScope(FILE_NAME).getByRole("region", { name: "跨研究历史建议", exact: true })
  await memoryRegion.waitFor({ timeout: 15_000 })
  const memoryText = await memoryRegion.innerText()
  check(
    "展开字典顶部渲染「跨研究历史建议」并展示来源项目与表名",
    memoryText.includes("默认项目") && memoryText.includes(FILE_NAME),
    memoryText,
  )

  // 先手工填写 unit_id 的变量含义，再一键仅填充空字段到草稿
  await dictScope(FILE_NAME).getByLabel("选择变量", { exact: true }).selectOption("unit_id")
  await dictScope(FILE_NAME).getByLabel("变量含义", { exact: true }).fill("本表手工企业代码")
  await memoryRegion.getByRole("button", { name: "仅填充空字段到草稿", exact: true }).click()

  const draftUnitMeaning = await dictScope(FILE_NAME).getByLabel("变量含义", { exact: true }).inputValue()
  const draftObsUnit = await dictScope(FILE_NAME).getByLabel("观测单位", { exact: true }).inputValue()
  const draftEntityChecked = await dictScope(FILE_NAME).getByLabel("实体键", { exact: true }).isChecked()
  const suggestionNoticeVisible = await memoryRegion.getByText("已填入草稿，请核对后点击“保存说明”确认", { exact: true }).isVisible()
  await dictScope(FILE_NAME).getByLabel("选择变量", { exact: true }).selectOption("year")
  const draftYearMeaning = await dictScope(FILE_NAME).getByLabel("变量含义", { exact: true }).inputValue()
  const draftTimeBasis = await dictScope(FILE_NAME).getByLabel("时间口径", { exact: true }).inputValue()
  const draftTimeChecked = await dictScope(FILE_NAME).getByLabel("时间", { exact: true }).isChecked()
  const beforeExplicitSave = await getDictionary(wsB, FILE_NAME)

  check(
    "「仅填充空字段到草稿」不覆盖已有草稿、填入空字段且未自动落盘",
    suggestionNoticeVisible &&
      draftUnitMeaning === "本表手工企业代码" &&
      draftObsUnit === "企业" &&
      draftEntityChecked &&
      draftYearMeaning === "统计年份" &&
      draftTimeBasis === "年度" &&
      draftTimeChecked &&
      beforeExplicitSave.dictionary.revision === 0 &&
      beforeExplicitSave.dictionary.source === "unconfirmed",
    JSON.stringify({ suggestionNoticeVisible, draftUnitMeaning, draftObsUnit, draftYearMeaning, rev: beforeExplicitSave.dictionary.revision }),
  )

  // 点击「保存说明」后真正落盘
  await dictScope(FILE_NAME).getByRole("button", { name: "保存说明", exact: true }).click()
  await waitSaved(FILE_NAME)
  const afterExplicitSave = await getDictionary(wsB, FILE_NAME)
  check(
    "点击「保存说明」后跨研究草稿真正落盘",
    afterExplicitSave.dictionary.revision === 1 &&
      afterExplicitSave.dictionary.source === "user" &&
      afterExplicitSave.dictionary.columns.find((c: any) => c.name === "unit_id")?.meaning === "本表手工企业代码" &&
      afterExplicitSave.dictionary.columns.find((c: any) => c.name === "unit_id")?.observationUnit === "企业" &&
      afterExplicitSave.dictionary.columns.find((c: any) => c.name === "year")?.meaning === "统计年份",
  )

  // 制造真实结构化 consistencyIssues：为常量列 const_treat 勾选处理变量（error），配合重复实体键 unit_id（warn）
  await dictScope(FILE_NAME).getByLabel("选择变量", { exact: true }).selectOption("const_treat")
  await dictScope(FILE_NAME).getByLabel("处理变量", { exact: true }).check()
  await dictScope(FILE_NAME).getByLabel("选择变量", { exact: true }).selectOption("y")
  await dictScope(FILE_NAME).getByRole("button", { name: "保存说明", exact: true }).click()
  await waitSaved(FILE_NAME)

  const issuesRegion = dictScope(FILE_NAME).getByRole("region", { name: "一致性警告", exact: true })
  await issuesRegion.waitFor({ timeout: 15_000 })
  const issuesText = await issuesRegion.innerText()
  const locateButtons = issuesRegion.getByRole("button", { name: "定位该列", exact: true })
  const locateCount = await locateButtons.count()
  check(
    "「一致性警告」展示至少 1 个 error 与 1 个 warn 且 error 排在 warn 前",
    locateCount >= 2 &&
      issuesText.includes("const_treat") &&
      issuesText.includes("unit_id") &&
      issuesText.indexOf("const_treat") < issuesText.indexOf("unit_id"),
    issuesText,
  )

  // 点击「定位该列」切换到对应变量，且「保存说明」仍可点击完成保存重算
  await locateButtons.first().click()
  const locatedFirst = await dictScope(FILE_NAME).getByLabel("选择变量", { exact: true }).inputValue()
  await locateButtons.nth(1).click()
  const locatedSecond = await dictScope(FILE_NAME).getByLabel("选择变量", { exact: true }).inputValue()
  check("点击「定位该列」可切换到对应变量", locatedFirst === "const_treat" && locatedSecond === "unit_id", `${locatedFirst} -> ${locatedSecond}`)

  await dictScope(FILE_NAME).getByLabel("选择变量", { exact: true }).selectOption("y")
  await dictScope(FILE_NAME).getByLabel("变量含义", { exact: true }).fill("结果变量 Y")
  const saveBtnEnabled = await dictScope(FILE_NAME).getByRole("button", { name: "保存说明", exact: true }).isEnabled()
  const putRecomputed = page.waitForResponse(
    (r) => r.request().method() === "PUT" && r.url().endsWith("/dictionary") && r.status() === 200,
  )
  await dictScope(FILE_NAME).getByRole("button", { name: "保存说明", exact: true }).click()
  const putBody = await (await putRecomputed).json()
  await waitSaved(FILE_NAME)
  check(
    "存在一致性警告时「保存说明」仍可点击并完成保存重算",
    saveBtnEnabled &&
      Array.isArray(putBody.consistencyIssues) &&
      putBody.consistencyIssues.some((i: any) => i.severity === "error" && i.column === "const_treat") &&
      putBody.consistencyIssues.some((i: any) => i.severity === "warn" && i.column === "unit_id"),
  )
  check("场景 1 全程模型请求为零", app.bodies.length === 0)

  // =========================================================================
  // 场景 2：阶段投影 + 质量门禁阻断 + 待核验项异常驱动
  // =========================================================================
  await closeCanvasIfOpen()

  app.script.push(say("已完成基础数据浏览。"))
  await send(page, "请概要查看当前研究数据")
  await idle(page)
  const wcbBadge = page.getByTestId("workflow-stage-badge")
  await wcbBadge.waitFor({ timeout: 10_000 })
  check("含 G<30 簇数据特征时动态挂载待核验胶囊（1 项待核验）", (await wcbBadge.innerText()).includes("待核验"))

  const clearStateHandler = async (route: any) => {
    const res = await route.fetch()
    const json = await res.json()
    await route.fulfill({
      status: res.status(),
      contentType: "application/json",
      body: JSON.stringify({
        ...json,
        dataQualityGate: null,
        pendingValidators: [],
      }),
    })
  }
  await page.route(/\/api\/workspaces\/[^/]+\/state(\?.*)?$/, clearStateHandler)
  await page.getByRole("button", { name: "新建研究", exact: true }).click()
  await page.getByRole("navigation", { name: "研究记录" }).getByRole("button", { name: "请概要查看当前研究数据", exact: true }).click()
  await page.waitForTimeout(150)
  check("正常无异常对话时不显示 workflow-stage-badge（平时零噪音）", (await page.getByTestId("workflow-stage-badge").count()) === 0)
  await page.unroute(/\/api\/workspaces\/[^/]+\/state(\?.*)?$/, clearStateHandler)

  const blockedGate: DataQualityGateSummary = {
    schema: "killstata_data_quality_gate",
    version: 1,
    status: "blocked",
    blocked: true,
    acknowledged: false,
    sourceRows: 120,
    finalRows: 48,
    effectiveRows: 44,
    lossFraction: 0.633,
    threshold: 0.3,
    declaredKeys: ["unit_id", "year"],
    checks: [
      {
        code: "key_uniqueness",
        status: "blocked",
        message: "主键存在重复观测，已阻断固定估计。",
        details: { duplicateRows: 4 },
      },
      {
        code: "excessive_sample_loss",
        status: "warning",
        message: "样本流失比例超过阈值，请核对筛选条件。",
        details: { lossFraction: 0.633 },
      },
    ],
    warnings: ["样本流失比例超过阈值，请核对筛选条件。"],
    blockers: ["主键存在重复观测，已阻断固定估计。"],
  }
  const pendingValidators: PendingValidator[] = [
    {
      id: "pv-read",
      kind: "read_confirmation",
      label: "数据读取待确认",
      status: "pending",
      detail: "请先确认输入表的读取方式",
    },
    {
      id: "pv-oracle",
      kind: "oracle_verification",
      label: "独立复算未完成",
      status: "failed",
      detail: "基准回归尚未通过独立复算核验",
    },
    {
      id: "pv-diag",
      kind: "method_diagnostic",
      label: "必做诊断未完成",
      status: "failed",
      detail: "基准回归尚未附带平行趋势检验",
    },
    {
      id: "pv-repro",
      kind: "reproduction",
      label: "交付复现待核对",
      status: "warning",
      detail: "请查看交付产物复现说明",
    },
  ]

  await page.route(/\/api\/workspaces\/[^/]+\/state(\?.*)?$/, async (route) => {
    const res = await route.fetch()
    const json = await res.json()
    await route.fulfill({
      status: res.status(),
      contentType: "application/json",
      body: JSON.stringify({
        ...json,
        workflowStage: "estimation",
        dataQualityGate: blockedGate,
        pendingValidators,
      }),
    })
  })

  // 通过新建研究再切回原研究触发真实 /api/workspaces/:id/state 刷新
  await page.getByRole("button", { name: "新建研究", exact: true }).click()
  await page.getByRole("navigation", { name: "研究记录" }).getByRole("button", { name: "请概要查看当前研究数据", exact: true }).click()

  const badge = page.getByTestId("workflow-stage-badge")
  await badge.waitFor({ timeout: 15_000 })
  check("质量门禁阻断时顶栏出现「质量门禁已阻断」胶囊", (await badge.innerText()).includes("质量门禁已阻断"))

  // 点击顶栏胶囊自动打开画布「审计」页签并渲染精简「研究体检」卡（无 5 阶段向导、无跨页签按钮）
  await badge.click()
  const auditCard = page.locator('section[aria-label="研究体检"]')
  await auditCard.waitFor({ timeout: 15_000 })
  const auditTabSelected = await page.getByRole("tab", { name: /^审计/ }).getAttribute("aria-selected")
  const auditText = await auditCard.innerText()
  const auditButtons = await auditCard.locator("button").count()
  const auditStepCount = await auditCard.locator('[aria-current="step"]').count()
  check(
    "点击顶栏胶囊自动打开「审计」页签并渲染精简「研究体检」与待核验清单（过滤死胡同 oracle_verification，无5阶段条与跨页签按钮）",
    auditTabSelected === "true" &&
      auditStepCount === 0 &&
      auditButtons === 0 &&
      !["数据核对", "规格设计", "基准估计", "稳健复算", "正式交付"].some((s) => auditText.includes(s)) &&
      auditText.includes("质量门禁已阻断") &&
      auditText.includes("数据读取待确认") &&
      auditText.includes("必做诊断未完成") &&
      !auditText.includes("独立复算未完成") &&
      auditText.includes("交付复现待核对"),
    auditText,
  )

  // 切到「数据」页签看到「数据质量门禁警示」（无跨页签「查看审计详情」按钮）
  await page.getByRole("tab", { name: /^数据/ }).click()
  const gateAlert = page.locator('section[aria-label="数据质量门禁警示"]')
  await gateAlert.waitFor({ timeout: 10_000 })
  const gateAlertText = await gateAlert.innerText()
  const gateAlertButtons = await gateAlert.locator("button").count()
  check(
    "「数据」页签顶部渲染精简「数据质量门禁警示」（无跨页签跳转按钮）",
    gateAlertText.includes("质量门禁已阻断") && gateAlertText.includes("120") && gateAlertText.includes("44") && gateAlertButtons === 0,
    gateAlertText,
  )

  // 验证 4 个极简页签（数据 / 结果 / 产物 / 审计）切换正常
  await page.getByRole("tab", { name: /^产物/ }).click()
  check("可切换到「产物」页签", (await page.getByRole("tab", { name: /^产物/ }).getAttribute("aria-selected")) === "true")
  await page.getByRole("tab", { name: /^结果/ }).click()
  check("可切换到「结果」页签", (await page.getByRole("tab", { name: /^结果/ }).getAttribute("aria-selected")) === "true")
  await page.getByRole("tab", { name: /^审计/ }).click()
  check("可切回「审计」页签", (await page.getByRole("tab", { name: /^审计/ }).getAttribute("aria-selected")) === "true")

  await shot(page, `data-intelligence-desktop-${dark ? "dark" : "light"}.png`)

  // =========================================================================
  // 场景 3：375px 窄屏 + axe-core 无障碍检查（浅/深色）
  // =========================================================================
  await closeCanvasIfOpen()
  await page.setViewportSize({ width: 375, height: 860 })
  await badge.waitFor({ timeout: 10_000 })
  await checkNoHorizontalOverflow("主对话与顶栏胶囊")
  await auditAxe("窄屏主界面")

  await badge.click()
  await auditCard.waitFor({ timeout: 10_000 })
  await checkNoHorizontalOverflow("审计研究体检抽屉")
  await auditAxe("窄屏审计研究体检")

  await page.getByRole("tab", { name: /^数据/ }).click()
  await gateAlert.waitFor({ timeout: 10_000 })
  // 确认数据页签下的字典一致性警告在窄屏同样不溢出且无障碍合规
  const cardToggle = page.getByRole("button", { name: `数据画像：${FILE_NAME}`, exact: true })
  if ((await cardToggle.getAttribute("aria-expanded")) !== "true") {
    await cardToggle.click()
  }
  await profileRegion(FILE_NAME).getByText("4 行 × 4 列", { exact: true }).waitFor({ timeout: 90_000 })
  if ((await dictToggle(FILE_NAME).getAttribute("aria-expanded")) !== "true") {
    await dictToggle(FILE_NAME).click()
  }
  await issuesRegion.waitFor({ timeout: 10_000 })
  await checkNoHorizontalOverflow("数据门禁与字典告警抽屉")
  await auditAxe("窄屏数据门禁与字典告警")
  await shot(page, `data-intelligence-375-${dark ? "dark" : "light"}.png`)

  check("全程仅触发场景 2 的 1 次脚本化模型回复，零外部模型调用", app.bodies.length === 1, `bodies=${app.bodies.length}`)
  const unexpectedConsole = consoleErrors.filter(
    (e) => !(e.text.includes("404 (Not Found)") && expected404Urls.has(e.url)),
  )
  const unexpectedAppErrors = app.errors.length === expected404Count && app.errors.every((e) => e.includes("404 (Not Found)")) ? [] : app.errors
  check(
    "页面全程无未预期脚本或控制台错误（仅允许非分支工作区 /branch-origin/details 404）",
    startupErrors.length === 0 && scriptErrors.length === 0 && unexpectedConsole.length === 0 && unexpectedAppErrors.length === 0,
    [...startupErrors, ...scriptErrors, ...unexpectedConsole.map((e) => `${e.text} ${e.url}`), ...unexpectedAppErrors].join(" | "),
  )
} catch (error) {
  await shot(page, `data-intelligence-failure-${dark ? "dark" : "light"}.png`)
  throw error
} finally {
  for (const w of app.g.workers.values()) {
    await w.stopAndWait().catch(() => {})
  }
  await app.close().catch(() => {})
  const dataDir = process.env.KILLSTATA_DATA_DIR
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
}
finish()
