// 上下文窗口圆环（<ContextWindowRing />）与设置 → 通用 → 运行排错日志未知用量边界：真实 Gateway/Codex + 本机假上游。
import { mkdirSync } from "node:fs"
import path from "node:path"
import { check, d, finish, idle, launchApp, say, send, sse } from "./lib"

const axe = process.env.USAGE_AXE === "1"
const dark = process.env.E2E_DARK === "1"
const app = await launchApp({ dark, bypassCSP: true })
const { page, script } = app
const axeFile = path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js")

async function auditAxe(label: string) {
  await page.waitForTimeout(300)
  await page.addScriptTag({ path: axeFile })
  const bad = await page.evaluate(async () => {
    const r = await (window as any).axe.run(document, { resultTypes: ["violations"] })
    return r.violations
      .filter((v: any) => v.impact === "serious" || v.impact === "critical")
      .map((v: any) => `${v.id}: ${v.nodes.slice(0, 2).map((n: any) => n.target.join(" ")).join(" | ")}`)
  })
  check(`axe 无严重问题：${label}${dark ? "（深色）" : ""}`, bad.length === 0, bad.join("\n"))
}

const currentState = () =>
  page.evaluate(async () => {
    const ws = (await (await fetch("/api/workspaces")).json())[0].id as string
    const st = await (await fetch(`/api/workspaces/${ws}/state`)).json()
    return { ws, ...st }
  })

const formatUsed = (n: number) => {
  if (!Number.isFinite(n) || n <= 0) return "0"
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`
  return String(Math.round(n))
}

const ring = () => page.getByRole("button", { name: /^上下文窗口：/ })
const ringDialog = () => page.getByRole("dialog", { name: "上下文窗口用量" })
const ringGroup = () => ringDialog().getByRole("group", { name: "圆环上下文窗口" })

try {
  // 1. 初始首页态：底部上下文圆环显示 0.0% · 0 / 512K，悬浮显示提示条，Esc 隐藏
  await ring().waitFor()
  const initialLabel = (await ring().getAttribute("aria-label")) ?? ""
  check("首页展示底部上下文进度圆环（默认 512K 且初始 0 占用）", initialLabel.includes("0.0% · 0 / 512K"), initialLabel)
  await ring().hover()
  const tip = page.getByRole("tooltip")
  await tip.waitFor()
  const initialTip = (await tip.innerText()).trim()
  check("悬浮上下文圆环展示占比与 token 提示", initialTip === "0.0% · 0 / 512K 上下文已使用", initialTip)
  await page.keyboard.press("Escape")
  check("按 Escape 关闭悬浮提示条", (await tip.count()) === 0)

  // 2. 第一轮：上游返回明确 usage，验证圆环实时更新占用与占比，并支持 256K / 512K / 1M 档位切换与持久化
  script.push(
    sse(
      d({ content: "第一轮已完成，用于验证上下文圆环。" }),
      d({}, "stop"),
      { choices: [], usage: { prompt_tokens: 10000, completion_tokens: 2000, total_tokens: 12000, prompt_cache_hit_tokens: 4000 } },
      "[DONE]",
    ),
  )
  await send(page, "请执行第一轮上下文用量验证")
  await page.getByText("第一轮已完成，用于验证上下文圆环。", { exact: true }).waitFor({ timeout: 60_000 })
  await idle(page)

  // 等待后端 usage 快照带上非零 codexContext.last.total 并投影到前端圆环
  await page.waitForFunction(
    () => {
      const btn = document.querySelector('button[aria-label^="上下文窗口："]')
      const label = btn?.getAttribute("aria-label") ?? ""
      return Boolean(label && !label.includes("0.0% · 0 /"))
    },
    undefined,
    { timeout: 15_000 },
  )
  const st1 = await currentState()
  const usedTokens = Number(st1.usage?.[0]?.codexContext?.last?.total ?? 0)
  const expectedUsed = formatUsed(usedTokens)
  const expectedPct512 = `${((usedTokens / 524288) * 100).toFixed(1)}%`
  const label512 = (await ring().getAttribute("aria-label")) ?? ""
  check(
    "回合完成后上下文圆环实时反映后端上下文占用与百分比",
    usedTokens > 0 && label512.includes(`${expectedPct512} · ${expectedUsed} / 512K`),
    `used=${usedTokens}, label=${label512}`,
  )

  // 打开圆环弹窗，验证 256K / 512K / 1M 三档位与切换联动
  await ring().click()
  await ringDialog().waitFor()
  const dlg512Text = await ringDialog().innerText()
  check(
    "圆环弹窗展示当前占用与 256K/512K/1M 档位",
    dlg512Text.includes(`${expectedUsed} / 512K`) &&
      (await ringGroup().getByRole("button", { name: "256K", exact: true }).count()) === 1 &&
      (await ringGroup().getByRole("button", { name: "512K", exact: true }).getAttribute("aria-pressed")) === "true" &&
      (await ringGroup().getByRole("button", { name: "1M", exact: true }).count()) === 1,
    dlg512Text,
  )

  // 切换到 256K
  await ringGroup().getByRole("button", { name: "256K", exact: true }).click()
  await page.waitForFunction(async () => ((await (await fetch("/api/health")).json()).contextWindow) === 262144)
  const expectedPct256 = `${((usedTokens / 262144) * 100).toFixed(1)}%`
  const dlg256Text = await ringDialog().innerText()
  check(
    "切换至 256K 后弹窗占比与上限同步更新并持久化到 /api/health",
    (await ringGroup().getByRole("button", { name: "256K", exact: true }).getAttribute("aria-pressed")) === "true" &&
      dlg256Text.includes(expectedPct256) &&
      dlg256Text.includes(`${expectedUsed} / 256K`),
    dlg256Text,
  )

  // 切换到 1M
  await ringGroup().getByRole("button", { name: "1M", exact: true }).click()
  await page.waitForFunction(async () => ((await (await fetch("/api/health")).json()).contextWindow) === 1048576)
  const expectedPct1M = `${((usedTokens / 1048576) * 100).toFixed(1)}%`
  const dlg1MText = await ringDialog().innerText()
  check(
    "切换至 1M 后弹窗占比与上限同步更新",
    (await ringGroup().getByRole("button", { name: "1M", exact: true }).getAttribute("aria-pressed")) === "true" &&
      dlg1MText.includes(expectedPct1M) &&
      dlg1MText.includes(`${expectedUsed} / 1M`),
    dlg1MText,
  )

  if (axe) await auditAxe("上下文圆环弹窗")
  await page.keyboard.press("Escape")
  await ringDialog().waitFor({ state: "detached" })

  // 刷新后保留 1M 档位与该研究上下文占用
  await page.reload()
  await page.getByText("第一轮已完成，用于验证上下文圆环。", { exact: true }).waitFor({ timeout: 20_000 })
  await page.waitForFunction(
    (expected) => (document.querySelector('button[aria-label^="上下文窗口："]')?.getAttribute("aria-label") ?? "").includes(expected),
    `${expectedUsed} / 1M`,
    { timeout: 15_000 },
  )
  check("整页刷新后保留上下文档位与当前研究占用", true)

  // 3. 新建空白研究：圆环归零（不串入旧研究占用），且设置 → 通用不挂载无线程的运行排错日志
  await page.getByRole("button", { name: "新建研究", exact: true }).click()
  await page.getByText("今天研究什么？", { exact: true }).waitFor()
  const freshLabel = (await ring().getAttribute("aria-label")) ?? ""
  check("新建空白研究时上下文圆环归零并保持 1M 上限", freshLabel.includes("0.0% · 0 / 1M"), freshLabel)
  await page.getByRole("button", { name: "模型设置" }).click()
  const settings = page.getByRole("dialog")
  await settings.waitFor()
  await settings.getByRole("button", { name: "通用", exact: true }).click()
  check("空白新研究下设置通用页不显示运行排错日志", (await settings.getByRole("button", { name: /^运行排错日志$|^本轮排错日志$/ }).count()) === 0)
  await page.keyboard.press("Escape")
  await settings.waitFor({ state: "detached" })

  // 切回原研究，恢复其上下文占用
  await page.locator('nav[aria-label="研究记录"] button').first().click()
  await page.getByText("第一轮已完成，用于验证上下文圆环。", { exact: true }).waitFor()
  const restoredLabel = (await ring().getAttribute("aria-label")) ?? ""
  check("切回原研究后上下文圆环恢复该研究占用", restoredLabel.includes(`${expectedUsed} / 1M`), restoredLabel)

  // 4. 第二轮：上游缺少 usage → 验证设置 → 通用 → 底部「运行排错日志」的未知用量边界展示
  script.push(say("这一轮缺少上游usage。"))
  await send(page, "请验证缺少上游用量时的边界展示")
  await page.getByText("这一轮缺少上游usage。", { exact: true }).waitFor({ timeout: 60_000 })
  await idle(page)

  await page.getByRole("button", { name: "模型设置" }).click()
  await settings.waitFor()
  await settings.getByRole("button", { name: "通用", exact: true }).click()
  const diagToggle = settings.getByRole("button", { name: "运行排错日志", exact: true })
  await diagToggle.waitFor({ timeout: 15_000 })
  check("设置 → 通用底部挂载「运行排错日志」入口", (await diagToggle.getAttribute("aria-expanded")) === "false")

  await diagToggle.click()
  const diagSection = settings.locator('section[aria-label="运行排错日志"]')
  await diagSection.waitFor()
  await diagSection.getByRole("button", { name: "读取诊断" }).click()
  await diagSection.getByText("观察事实", { exact: true }).waitFor({ timeout: 15_000 })
  const diagText = await diagSection.innerText()
  check(
    "运行排错日志如实展示未核账与未知用量边界（不虚构已核对原请求账或补0）",
    diagText.includes("未核对原请求账，已知/未知/在途请求数仍未知") &&
      diagText.includes("累计 未知 tokens") &&
      diagText.includes("用量来源未知（未核账）") &&
      diagText.includes("暂无原因复现证据"),
    diagText,
  )

  await diagSection.getByRole("button", { name: "预览导出内容", exact: true }).click()
  const previewPre = diagSection.getByLabel("白名单JSON预览", { exact: true })
  await previewPre.waitFor({ timeout: 10_000 })
  const previewRaw = await previewPre.innerText()
  const parsed = JSON.parse(previewRaw)
  check(
    "排错日志白名单导出保持未知用量边界且无密钥泄露",
    parsed.schema === "killstata_diagnostics_export" &&
      parsed.observed?.usage?.source === "unknown" &&
      parsed.observed?.usage?.cumulative?.total === null &&
      parsed.observed?.usage?.rawRequestsVerified === false &&
      parsed.observed?.usage?.knownRequests === null &&
      parsed.observed?.usage?.unknownRequests === null &&
      parsed.observed?.usage?.pendingRequests === null &&
      Array.isArray(parsed.reproducedEvidence) &&
      parsed.reproducedEvidence.length === 0 &&
      !previewRaw.includes("fake-e2e-key"),
    JSON.stringify(parsed.observed?.usage),
  )

  if (axe) await auditAxe("设置通用页运行排错日志")
  if (process.env.SHOTS) {
    mkdirSync(process.env.SHOTS, { recursive: true })
    await page.screenshot({ path: path.join(process.env.SHOTS, `usage-diagnostics-${dark ? "dark" : "light"}.png`) })
  }
  await page.keyboard.press("Escape")
  await settings.waitFor({ state: "detached" })

  // 5. 375px 窄屏：打开上下文圆环弹窗无横向溢出
  await page.setViewportSize({ width: 375, height: 812 })
  await ring().click()
  await ringDialog().waitFor()
  const box = await ringDialog().boundingBox()
  check(
    "375px 窄屏上下文圆环弹窗可见且无横向溢出",
    !!box &&
      box.x >= 0 &&
      box.x + box.width <= 375 &&
      (await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)),
    JSON.stringify(box),
  )
  if (process.env.SHOTS) {
    mkdirSync(process.env.SHOTS, { recursive: true })
    await page.screenshot({ path: path.join(process.env.SHOTS, `usage-ring-375-${dark ? "dark" : "light"}.png`) })
  }
  await page.keyboard.press("Escape")
  await ringDialog().waitFor({ state: "detached" })

  check("页面无脚本错误且仅调用本机假上游 2 次", app.errors.length === 0 && app.bodies.length === 2, `${app.errors.join(" | ")} | bodies=${app.bodies.length}`)
} finally {
  for (const worker of app.g.workers.values()) await worker.ensure().catch(() => {})
  await app.close()
}
finish()
