// 通用「UI 几何与视觉自检守卫」E2E 套件：
// Part A（仅浅色进程执行）：反向造错自测，证明守卫能确定性拦截全部 5 类缺陷且在干净页零误报。
// Part B（浅色/深色各独立进程，由 E2E_DARK=1 切换）：对真实 Kausal 核心状态、浮层、设置中心、窄屏抽屉与状态画廊执行全量几何+对比度+运行时扫描。
import { ask, check, finish, idle, launchApp, say, send } from "./lib"
import { assertUiClean, attachRuntimeErrorGuard, auditUiGeometryAndContrast, formatUiViolations } from "./ui-guard"

const dark = process.env.E2E_DARK === "1"
const tag = dark ? "深色" : "浅色"

const app = await launchApp({ dark, bypassCSP: true })
const { page, ctx, script } = app

// Part A：反向造错自测（在独立空白标签页运行，不污染真实应用状态）
if (!dark) {
  const synth = await ctx.newPage()
  await synth.setViewportSize({ width: 800, height: 600 })
  await synth.emulateMedia({ reducedMotion: "reduce" })
  const rt = attachRuntimeErrorGuard(synth)

  // A0. 干净基线页：必须 0 违规
  await synth.setContent(`<!doctype html><html lang="zh"><body style="margin:0;background:#ffffff;color:#111827;font:14px/1.5 sans-serif;padding:24px;">
    <main>
      <h1>干净页面</h1>
      <button type="button" style="background:#1d4ed8;color:#ffffff;padding:8px 16px;border:0;border-radius:6px;">主按钮</button>
    </main>
  </body></html>`)
  const rClean = await auditUiGeometryAndContrast(synth, "合成·干净基线", { runtimeGuard: rt, waitMs: 20 })
  check("反向自测·干净基线零误报", rClean.ok, formatUiViolations(rClean.violations))

  // A1. 视口横向溢出
  await synth.setContent(`<!doctype html><html lang="zh"><body style="margin:0;background:#ffffff;color:#111827;">
    <div style="width:1600px;height:40px;background:#e5e7eb;">超宽元素</div>
  </body></html>`)
  const rOver = await auditUiGeometryAndContrast(synth, "合成·视口溢出", { checkContrast: false, waitMs: 20 })
  check("反向自测·拦截视口横向溢出", !rOver.ok && rOver.counts.overflow >= 1, JSON.stringify(rOver.counts))

  // A2. 浮层超出视口边界
  await synth.setContent(`<!doctype html><html lang="zh"><body style="margin:0;background:#ffffff;color:#111827;">
    <div role="menu" style="position:fixed;top:20px;left:720px;width:220px;height:120px;background:#fff;border:1px solid #ccc;">
      <button type="button" style="background:#111;color:#fff;padding:6px 10px;">菜单项</button>
    </div>
  </body></html>`)
  const rOut = await auditUiGeometryAndContrast(synth, "合成·浮层越界", { checkContrast: false, checkOverflow: false, waitMs: 20 })
  check("反向自测·拦截浮层越出视口", !rOut.ok && rOut.counts.floating >= 1, JSON.stringify(rOut.counts))

  // A3. 浮层被 overflow:hidden 祖先裁切
  await synth.setContent(`<!doctype html><html lang="zh"><body style="margin:0;background:#ffffff;color:#111827;padding:40px;">
    <div id="clip-box" style="position:relative;overflow:hidden;width:140px;height:48px;border:1px solid #999;">
      <div role="menu" style="position:absolute;top:0;left:0;width:280px;height:120px;background:#fff;border:1px solid #333;">被裁切浮层</div>
    </div>
  </body></html>`)
  const rClip = await auditUiGeometryAndContrast(synth, "合成·浮层被裁切", { checkContrast: false, waitMs: 20 })
  check("反向自测·拦截浮层被 overflow:hidden 裁切", !rClip.ok && rClip.counts.floating >= 1, JSON.stringify(rClip.counts))

  // A4. 交互按钮被普通遮挡层盖住
  await synth.setContent(`<!doctype html><html lang="zh"><body style="margin:0;background:#ffffff;color:#111827;padding:40px;">
    <div style="position:relative;width:220px;height:60px;">
      <button id="covered-btn" type="button" style="width:160px;height:40px;background:#1d4ed8;color:#fff;border:0;">被遮挡按钮</button>
      <div id="blocker" style="position:absolute;inset:0;background:rgba(255,0,0,0.2);">遮挡层</div>
    </div>
  </body></html>`)
  const rOcc = await auditUiGeometryAndContrast(synth, "合成·按钮遮挡", { checkContrast: false, waitMs: 20 })
  check("反向自测·拦截按钮被遮挡", !rOcc.ok && rOcc.counts.occlusion >= 1, JSON.stringify(rOcc.counts))

  // A4b. 祖先伪元素遮罩覆盖子按钮（回归验证不因 hit.contains(el) 漏报）
  await synth.setContent(`<!doctype html><html lang="zh"><head><style>
    #pseudo-wrap { position: relative; width: 220px; height: 60px; }
    #pseudo-wrap::after { content: ""; position: absolute; inset: 0; background: rgba(0,0,0,0.2); }
  </style></head><body style="margin:0;background:#ffffff;color:#111827;padding:40px;">
    <div id="pseudo-wrap">
      <button type="button" style="width:160px;height:40px;background:#1d4ed8;color:#fff;border:0;">被伪元素遮挡按钮</button>
    </div>
  </body></html>`)
  const rPseudoOcc = await auditUiGeometryAndContrast(synth, "合成·伪元素遮挡", { checkContrast: false, waitMs: 20 })
  check("反向自测·拦截祖先伪元素遮挡按钮", !rPseudoOcc.ok && rPseudoOcc.counts.occlusion >= 1, JSON.stringify(rPseudoOcc.counts))

  // A5. 低对比度文字
  await synth.setContent(`<!doctype html><html lang="zh"><body style="margin:0;background:#ffffff;padding:24px;font:14px sans-serif;">
    <p style="color:#cccccc;background:#ffffff;">几乎看不清的浅灰文字</p>
  </body></html>`)
  const rCon = await auditUiGeometryAndContrast(synth, "合成·低对比度", { checkOverflow: false, checkFloating: false, checkOcclusion: false, waitMs: 20 })
  check("反向自测·拦截低对比度文字", !rCon.ok && rCon.counts.contrast >= 1, JSON.stringify(rCon.counts))

  // A6. 运行时 console.error 与未捕获异常
  rt.drain()
  await synth.evaluate(() => {
    console.error("synthetic-guard-console-error")
    setTimeout(() => { throw new Error("synthetic-guard-pageerror") }, 0)
  })
  await synth.waitForTimeout(60)
  const rRt = await auditUiGeometryAndContrast(synth, "合成·运行时错误", {
    checkOverflow: false,
    checkFloating: false,
    checkOcclusion: false,
    checkContrast: false,
    runtimeGuard: rt,
    waitMs: 10,
  })
  check("反向自测·拦截 console.error 与 pageerror", !rRt.ok && rRt.counts.runtime >= 2, JSON.stringify(rRt.counts))

  rt.detach()
  await synth.close()
}

// Part B：真实 Kausal 应用全场景扫描
await page.emulateMedia({ reducedMotion: "reduce" })
const runtimeGuard = attachRuntimeErrorGuard(page)
const auditOpts = { runtimeGuard, waitMs: 120 }

// 1. 桌面端首页空状态
await assertUiClean(page, `${tag}·桌面首页`, auditOpts)

// 2. 桌面端核心浮层：模型级联菜单、斜杠指令菜单、新建项目弹窗、全局指令面板（显式等待可见，禁止静默跳过）
const modelTrigger = page.locator('button[title*="点击切换模型"]').first()
await modelTrigger.waitFor({ state: "visible", timeout: 5000 })
await modelTrigger.click()
await page.locator('[role="menu"][aria-label="切换模型"]').first().waitFor({ state: "visible", timeout: 5000 })
await assertUiClean(page, `${tag}·模型切换浮层`, auditOpts)
await page.keyboard.press("Escape")
await page.waitForTimeout(80)

const composerBox = page.getByLabel("研究问题")
await composerBox.click()
await composerBox.fill("/")
const slashList = page.locator('[role="listbox"]').first()
await slashList.waitFor({ state: "visible", timeout: 5000 })
await assertUiClean(page, `${tag}·斜杠指令浮层`, auditOpts)
await composerBox.fill("")
await page.keyboard.press("Escape")

await page.getByRole("button", { name: "新建项目", exact: true }).click()
await page.getByRole("dialog", { name: "创建项目" }).waitFor({ state: "visible", timeout: 5000 })
await assertUiClean(page, `${tag}·创建项目对话框`, auditOpts)
await page.keyboard.press("Escape")
await page.waitForTimeout(80)

await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k")
const palette = page.getByRole("dialog", { name: "全局搜索与快捷指令" })
await palette.waitFor({ state: "visible", timeout: 5000 })
await assertUiClean(page, `${tag}·全局指令面板`, auditOpts)
await page.keyboard.press("Escape")
await page.waitForTimeout(80)

// 3. 对话态（提问卡 + 回答含表格与数学公式 + 右侧画布 4 标签）
const ANSWER_MD = "已完成基准估计，$\\hat{\\beta}_1 = 0.142$（$p < 0.01$）。\n\n| 变量 | 系数 | 标准误 |\n|---|---:|---:|\n| 核心处理项 | 0.142 | 0.038 |\n| 固定效应 | 是 | — |\n"
script.push(ask("按哪一层聚类标准误？", ["城市层", "省份层"]), say(ANSWER_MD), say(ANSWER_MD))
await send(page, "请执行基准回归")
await page.waitForSelector("text=按哪一层聚类标准误")
await assertUiClean(page, `${tag}·提问卡片`, auditOpts)

await page.getByText("省份层", { exact: true }).first().click()
await page.getByRole("button", { name: "提交回答" }).click()
await page.waitForSelector("text=已完成基准估计", { timeout: 60000 })
await idle(page)
await assertUiClean(page, `${tag}·对话与结果排版`, auditOpts)

await page.getByRole("button", { name: "打开交付与文件" }).click()
await page.waitForTimeout(180)
for (const tabName of ["数据", "结果", "产物", "审计"] as const) {
  const tab = page.getByRole("tab", { name: new RegExp(`^${tabName}(\\s+\\d+)?$`) }).first()
  check(`画布标签存在：${tabName}（${tag}）`, (await tab.count()) === 1)
  await tab.click()
  await assertUiClean(page, `${tag}·画布·${tabName}`, auditOpts)
}
await page.getByRole("button", { name: "收起交付与文件" }).click()
await page.waitForTimeout(120)

// 4. 9 栏设置中心全页签扫描
await page.getByRole("button", { name: "模型设置" }).click()
const settingsDlg = page.getByRole("dialog").first()
await settingsDlg.waitFor()
for (const tabName of ["通用", "模型", "环境", "MCP", "项目与数据", "研究约定", "期刊排版", "技能", "方法与模板"] as const) {
  const navBtn = settingsDlg.getByRole("button", { name: tabName, exact: true }).first()
  check(`设置页签存在：${tabName}（${tag}）`, (await navBtn.count()) === 1)
  await navBtn.click()
  await assertUiClean(page, `${tag}·设置·${tabName}`, auditOpts)
}
await page.keyboard.press("Escape")
await page.waitForTimeout(120)

// 5. 200% 缩放近似宽度（680px）与窄屏手机（390px + 左右抽屉）
await page.setViewportSize({ width: 680, height: 700 })
await assertUiClean(page, `${tag}·680px 缩放对话`, auditOpts)

await page.setViewportSize({ width: 390, height: 780 })
await assertUiClean(page, `${tag}·390px 窄屏对话`, auditOpts)

const openLeftBtn = page.getByRole("button", { name: "打开研究列表" })
await openLeftBtn.waitFor({ state: "visible", timeout: 5000 })
await openLeftBtn.click()
await page.waitForTimeout(200)
await assertUiClean(page, `${tag}·390px 左侧抽屉`, auditOpts)
await page.keyboard.press("Escape")
await page.waitForTimeout(120)

const openPanelBtn = page.getByRole("button", { name: "打开交付与文件" })
await openPanelBtn.waitFor({ state: "visible", timeout: 5000 })
await openPanelBtn.click()
await page.waitForTimeout(200)
await assertUiClean(page, `${tag}·390px 右侧抽屉`, auditOpts)
await page.keyboard.press("Escape")
await page.waitForTimeout(120)

// 6. 状态画廊（覆盖全部组件与异常卡片形态）
const origin = new URL(page.url()).origin
for (const width of [1360, 375] as const) {
  await page.setViewportSize({ width, height: 900 })
  await page.goto(`${origin}/?ks-gallery=1`)
  await page.locator("main[aria-label=状态画廊]").waitFor()
  await assertUiClean(page, `${tag}·状态画廊 ${width}px`, auditOpts)
}

// 7. 兜底运行时无遗留错误
const trailingErrors = runtimeGuard.drain()
check(`全流程零遗留运行时错误（${tag}）`, trailingErrors.length === 0 && app.errors.length === 0, [...trailingErrors.map((e) => e.message), ...app.errors].join(" | "))

runtimeGuard.detach()
await app.close()
finish()
