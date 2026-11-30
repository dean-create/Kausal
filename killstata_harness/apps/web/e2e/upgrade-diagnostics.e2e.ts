// Opaque-box Web UI Diagnostics & Workflow E2E suite (Features 6, 11).
// Zero external network calls: scripted local Bun.serve upstream + real Gateway + built apps/web/dist.
import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { chromePath } from "../../gateway/src/env"
import { check, finish, idle, launchApp, say, send, shot } from "./lib"

const STRICT_UPGRADE = process.env.KILLSTATA_E2E_UPGRADE_STRICT === "1"
const dark = process.env.E2E_DARK === "1"

if (STRICT_UPGRADE && !process.env.CHROME_PATH && !chromePath()) {
  check("STRICT 模式要求设置 CHROME_PATH 或安装可用 Chrome/Chromium", false, "CHROME_PATH unset")
  finish()
}

let app: Awaited<ReturnType<typeof launchApp>> | undefined
const scriptErrors: string[] = []
const consoleErrors: { text: string; url: string }[] = []
const expected409 = new Set<string>()

try {
  app = await launchApp({ bypassCSP: true, dark })
  const { page } = app
  const startupErrors = [...app.errors]

  page.on("pageerror", (error) => scriptErrors.push(String(error)))
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push({ text: message.text(), url: message.location().url })
  })
  page.on("response", (response) => {
    if (response.status() === 409 && new URL(response.url()).pathname.endsWith("/diagnostics/export")) {
      expected409.add(response.url())
    }
  })

  // Tier 1: Create real workspace + thread + completed turn so Gateway records outcomes/usage/bindings
  app.script.push(say("已完成诊断基线检查。"))
  await send(page, "检查数据与运行状态")
  await idle(page)
  check("首轮对话正常完成且仅发1次上游模型请求", app.bodies.length === 1)

  const wsInfo = await page.evaluate(async () => {
    const workspaces = await (await fetch("/api/workspaces")).json()
    const wsId = workspaces[0]?.id as string
    const threads = await (await fetch(`/api/workspaces/${wsId}/threads`)).json()
    const state = await (await fetch(`/api/workspaces/${wsId}/state`)).json()
    return { wsId, threadId: threads[0]?.id as string, state }
  })
  check("Gateway 返回合法工作区与线程 ID", Boolean(wsInfo.wsId && wsInfo.threadId))

  // Feature 6 probe on /api/workspaces/:id/state
  if ("workflowStage" in wsInfo.state || "dataQualityGate" in wsInfo.state) {
    check("F6 Gateway /state 暴露阶段感知字段", typeof wsInfo.state.workflowStage === "string")
  } else if (STRICT_UPGRADE) {
    check("F6 Gateway /state 暴露阶段感知字段", false, "missing workflowStage / dataQualityGate")
  } else {
    console.info("[AWAITING_M2] F6 /state workflowStage & dataQualityGate pending M2")
  }

  // Open Settings -> 通用 tab
  await page.getByRole("button", { name: "模型设置" }).click()
  const settingsDialog = page.getByRole("dialog")
  await settingsDialog.waitFor({ timeout: 15000 })
  await settingsDialog.getByRole("button", { name: "通用", exact: true }).click()

  const diagToggle = settingsDialog.getByRole("button", { name: /^运行排错日志$|^本轮排错日志$/ })
  await diagToggle.waitFor({ timeout: 15000 })
  check("设置通用页正常挂载运行排错日志面板", (await diagToggle.count()) > 0)

  const mounted = (await diagToggle.count()) > 0
  if (!mounted) {
    if (STRICT_UPGRADE) {
      check("设置通用页已挂载运行排错日志面板", false, "未找到 运行排错日志 / 本轮排错日志 按钮")
    } else {
      console.info("[AWAITING_M4] GeneralSettings.tsx has not yet mounted <Diagnostics />")
    }
  } else {
    // End-to-end Gateway sanitization: append synthetic canary row into workspace outcomes/*.jsonl before reading
    const outcomesDir = path.join(process.env.KILLSTATA_DATA_DIR!, "workspaces", wsInfo.wsId, "outcomes")
    mkdirSync(outcomesDir, { recursive: true })
    appendFileSync(
      path.join(outcomesDir, `${wsInfo.threadId}.jsonl`),
      JSON.stringify({
        at: Date.now(),
        threadId: wsInfo.threadId,
        turnId: null,
        kind: "delivery_refused",
        secretLeak: "sk-CANARY_WEB_SECRET_999999",
        privatePath: "/Users/canary_web/private.csv",
      }) + "\n",
    )

    // Tier 1: Real Gateway Diagnostics Read -> Preview -> Download JSON
    await diagToggle.first().click()
    await settingsDialog.getByRole("button", { name: "读取诊断" }).click()
    const diagSection = settingsDialog.locator('section[aria-label="运行排错日志"], section[aria-label="本轮排错日志"]').first()
    await diagSection.getByText("观察事实", { exact: true }).waitFor({ timeout: 15000 })
    const diagText = await diagSection.innerText()
    check(
      "诊断读取显示观察事实、候选原因与缺覆盖范围",
      diagText.includes("候选原因（尚未复现）") && diagText.includes("缺覆盖与记录范围"),
    )

    await diagSection.getByRole("button", { name: "预览导出内容", exact: true }).click()
    const previewPre = diagSection.getByLabel("白名单JSON预览", { exact: true })
    await previewPre.waitFor({ timeout: 10000 })
    const previewText = await previewPre.innerText()
    const parsedPreview = JSON.parse(previewText)
    check(
      "白名单预览包含 killstata_diagnostics_export 且零私密/路径泄露",
      parsedPreview.schema === "killstata_diagnostics_export" &&
        parsedPreview.ruleVersion === "s11-a@1" &&
        "observed" in parsedPreview &&
        "candidateCauses" in parsedPreview &&
        Array.isArray(parsedPreview.reproducedEvidence) &&
        parsedPreview.reproducedEvidence.length === 0 &&
        !previewText.includes("sk-CANARY_WEB_SECRET_999999") &&
        !previewText.includes("/Users/canary_web/private.csv") &&
        !previewText.includes(wsInfo.wsId) &&
        !previewText.includes(wsInfo.threadId) &&
        !previewText.includes("fake-e2e-key") &&
        !previewText.includes("/Users/") &&
        !previewText.includes("/var/folders/"),
    )

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      diagSection.getByRole("button", { name: "确认下载 JSON", exact: true }).click(),
    ])
    check("诊断导出文件名正确", download.suggestedFilename() === "kausal-diagnostics.json")
    const dlPath = await download.path()
    const exported = JSON.parse(readFileSync(dlPath!, "utf8"))
    check(
      "导出 JSON 符合 s11-a@1 白名单契约且 reproducedEvidence 为空",
      exported.schema === "killstata_diagnostics_export" &&
        exported.version === 1 &&
        exported.ruleVersion === "s11-a@1" &&
        Array.isArray(exported.reproducedEvidence) &&
        exported.reproducedEvidence.length === 0 &&
        (!("proposalEligible" in exported) || exported.proposalEligible === false),
    )

    // Tier 2 Adversarial 1: Canary field injection in GET /diagnostics never appears in preview
    const baselineView = await page.evaluate(async ({ wsId, threadId }) => {
      const res = await fetch(`/api/workspaces/${wsId}/threads/${threadId}/diagnostics`)
      return res.json()
    }, wsInfo)

    await page.route("**/diagnostics", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...baselineView, privateRaw: "SECRET_CANARY_SK_999" }),
      })
    }, { times: 1 })
    await page.getByRole("button", { name: "读取诊断" }).click()
    await diagSection.getByRole("button", { name: "预览导出内容", exact: true }).click()
    const afterCanaryPreview = await previewPre.innerText()
    check("对抗用例1：服务端未知字段 SECRET_CANARY_SK_999 不进入白名单预览", !afterCanaryPreview.includes("SECRET_CANARY_SK_999"))

    // Tier 2 Adversarial 2: 409 diagnostics_changed clears preview & hides private error path
    await page.route("**/diagnostics/export", async (route) => {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ code: "diagnostics_changed", error: "PRIVATE_LEAK_PATH /secret/file" }),
      })
    }, { times: 1 })
    await diagSection.getByRole("button", { name: "确认下载 JSON", exact: true }).click()
    await diagSection.getByRole("alert").waitFor({ timeout: 10000 })
    const alert409 = await diagSection.getByRole("alert").innerText()
    check(
      "对抗用例2：导出 409 清理预览、提示重读且不泄露内部路径",
      alert409.includes("诊断记录已变化") &&
        !alert409.includes("PRIVATE_LEAK_PATH") &&
        (await previewPre.count()) === 0,
    )

    // Tier 2 Adversarial 3: Wrong scope.threadId rejected by client guard
    await page.route("**/diagnostics", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...baselineView,
          scope: { ...baselineView.scope, threadId: "99999999-9999-4999-8999-999999999999" },
        }),
      })
    }, { times: 1 })
    await page.getByRole("button", { name: "读取诊断" }).click()
    await diagSection.getByRole("alert").waitFor({ timeout: 10000 })
    check(
      "对抗用例3：错误 scope.threadId 被客户端严格拒绝",
      (await diagSection.getByRole("alert").innerText()).includes("归属或格式不一致"),
    )

    // Tier 2 Adversarial 4: Non-empty reproducedEvidence / tampered exportPreview schema rejected by client guard
    await page.route("**/diagnostics", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...baselineView,
          reproducedEvidence: [{ code: "tampered" }],
          exportPreview: { ...baselineView.exportPreview, schema: "tampered_schema" },
        }),
      })
    }, { times: 1 })
    await page.getByRole("button", { name: "读取诊断" }).click()
    await diagSection.getByRole("alert").waitFor({ timeout: 10000 })
    check(
      "对抗用例4：篡改 reproducedEvidence 或 exportPreview.schema 被客户端拒绝",
      (await diagSection.getByRole("alert").innerText()).includes("归属或格式不一致"),
    )

    await shot(page, `upgrade-diagnostics-${dark ? "dark" : "light"}.png`)
  }

  // Tier 3 & 4: Axe accessibility audit + 375px narrow viewport + zero extra model calls
  await page.addScriptTag({ path: path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js") })
  const violations = await page.evaluate(async () =>
    (await (window as any).axe.run(document, { resultTypes: ["violations"] })).violations
      .filter((v: any) => v.impact === "serious" || v.impact === "critical")
      .map((v: any) => v.id),
  )
  check(`设置通用页${dark ? "深" : "浅"}色 axe 无严重问题`, violations.length === 0, violations)

  await page.setViewportSize({ width: 375, height: 860 })
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
  check("375px 窄屏无横向溢出", !overflow)
  check("读取与导出诊断全程不触发额外模型调用", app.bodies.length === 1)

  const unexpected = consoleErrors.filter(
    (m) => !(m.text.includes("409 (Conflict)") && expected409.has(m.url)),
  )
  check(
    "页面无未预期脚本或控制台错误",
    startupErrors.length === 0 && scriptErrors.length === 0 && unexpected.length === 0,
    [...startupErrors, ...scriptErrors, ...unexpected.map((e) => `${e.text} ${e.url}`)].join(" | "),
  )
} finally {
  if (app) {
    for (const w of app.g.workers.values()) {
      await w.stopAndWait().catch(() => {})
    }
    await app.close().catch(() => {})
  }
  const dataDir = process.env.KILLSTATA_DATA_DIR
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
}
finish()
