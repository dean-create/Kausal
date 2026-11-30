// UI投影反例：真实浏览器/Gateway，画像响应由本机route fixture提供；不算Python后端验收。
import path from "node:path"
import type { DataProfileResponse } from "../../../packages/contract/src"
import fixture from "../test/fixtures/data-profile.json"
import { check, finish, launchApp, shot } from "./lib"

const dark = process.env.E2E_DARK === "1", app = await launchApp({ key: false, dark, bypassCSP: true })
const { page } = app, filename = "fixture.csv"
const calls: URL[] = []; let mode: "late" | "ready" | "failed" | "sample" = "late", held: (() => Promise<void>) | undefined
function response(workspaceId: string, jobId: string, newer = true): Extract<DataProfileResponse, { status: "ready" }> {
  const profile = structuredClone(mode === "sample" ? fixture.sample : fixture.full)
  if (newer) profile.inputSHA256 = "e".repeat(64)
  return { schema: "killstata_data_profile_response", version: 1, jobId, status: "ready", profile: profile as any,
    binding: { workspaceId, inputName: filename, inputSHA256: profile.inputSHA256, readSpecHash: profile.readSpecHash, confirmationSHA256: null, calculatorFingerprint: "c".repeat(64) } }
}
function dictResponse(workspaceId: string) {
  const prof = mode === "sample" ? fixture.sample : fixture.full
  const cols = (prof.columns ?? []).map((c: any) => c.name as string)
  const inputSHA256 = "e".repeat(64)
  const readSpecHash = prof.readSpecHash
  const binding = { workspaceId, inputName: filename, inputSHA256, readSpecHash, columns: cols }
  return {
    schema: "killstata_data_dictionary_response",
    version: 1,
    workspaceId,
    inputName: filename,
    jobId: "fixture-dict-job",
    status: "ready",
    binding,
    dictionary: {
      schema: "killstata_data_dictionary",
      version: 1,
      binding,
      revision: 0,
      source: "unconfirmed",
      columns: cols.map((name) => ({ name, meaning: null, unit: null, observationUnit: null, timeBasis: null, roles: [] })),
      relations: [],
      digest: "f".repeat(64),
    },
  }
}
const card = () => page.getByRole("region", { name: `数据画像详情：${filename}`, exact: true })
const button = () => page.getByRole("button", { name: `数据画像：${filename}`, exact: true })
const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
async function dataTab() {
  const open = page.getByRole("button", { name: "打开交付与文件", exact: true })
  if (await open.count()) await open.click()
  await page.getByRole("tab", { name: /^数据/ }).click()
}

try {
  await page.route("**/api/workspaces/*/files", route => route.fulfill({ json: { inputs: [{ path: filename, size: 1234, modifiedAt: 1 }], outputs: [] } }))
  await page.route("**/files/inputs/fixture.csv/dictionary*", async route => {
    const url = new URL(route.request().url())
    const workspaceId = url.pathname.split("/")[3]!
    await route.fulfill({ json: dictResponse(workspaceId) })
  })
  await page.route("**/files/inputs/fixture.csv/data-profile?*", async route => {
    const url = new URL(route.request().url()); calls.push(url)
    const workspaceId = url.pathname.split("/")[3]!
    if (mode === "late") {
      const old = response(workspaceId, "fixture-old", false)
      held = async () => { await route.fulfill({ json: old }).catch(() => {}) }
      return
    }
    const r = response(workspaceId, mode === "failed" ? "fixture-failed" : "fixture-current")
    if (mode === "failed") await route.fulfill({ json: { schema: r.schema, version: r.version, jobId: r.jobId, binding: r.binding, status: "failed", code: "profile_timeout", message: "生成数据画像超时，请重试。" } })
    else {
      const columns = url.searchParams.getAll("column")
      if (columns.length) {
        r.profile.columns = r.profile.columns?.filter(c => columns.includes(c.name))
        r.profile.keyCandidates = r.profile.keyCandidates?.filter(k => k.columns.every(c => columns.includes(c)))
        r.profile.timeCoverage = r.profile.timeCoverage?.filter(t => columns.includes(t.column))
        r.profile.suspicions = r.profile.suspicions?.filter(s => columns.includes(s.column))
      }
      await route.fulfill({ json: r })
    }
  })
  // 即使底层不接受abort，生命周期/文件代次仍必须阻止迟到响应覆盖当前卡。
  await page.addInitScript(() => {
    const original = window.fetch.bind(window)
    window.fetch = (input, init) => original(input, String(input).includes("/data-profile") ? { ...init, signal: undefined } : init)
  })
  await page.reload(); await page.getByRole("heading", { name: "今天研究什么？", exact: true }).waitFor()
  await dataTab()
  check("界面模拟：单文件进入数据页签默认自动展开画像", (await button().getAttribute("aria-expanded")) === "true")
  await card().getByRole("status").waitFor()
  await page.waitForFunction(() => !!document.querySelector('[aria-label="数据画像详情：fixture.csv"]'))
  check("界面模拟：打开只发显式refresh请求", calls.length === 1 && calls[0]!.searchParams.get("refresh") === "1")
  mode = "ready"
  await page.setInputFiles('input[type="file"]', { name: "refresh-marker.csv", mimeType: "text/csv", buffer: Buffer.from("x\n1\n") })
  await card().getByText("48 行 × 3 列", { exact: true }).waitFor()
  const readSummary = card().locator("details > summary", { hasText: "当前读取方式" })
  await readSummary.click()
  await held?.(); await paint()
  const versionTitle = (await readSummary.getAttribute("title")) ?? ""
  check("界面模拟：相同文件列表字段刷新后迟到响应不覆盖新版本（哈希收至悬停 title）", versionTitle.includes("eeeeeeeeeeee") && !versionTitle.includes(fixture.full.inputSHA256.slice(0, 12)), versionTitle)
  const beforeColumns = calls.length
  await card().getByRole("combobox", { name: "查看列", exact: true }).selectOption("x")
  await card().locator('section[aria-label="列分布"] summary').filter({ hasText: /^x/ }).waitFor()
  check("界面模拟：定点选列复用当前job而非refresh", calls.length === beforeColumns + 1 && calls.at(-1)!.searchParams.get("jobId") === "fixture-current" && !calls.at(-1)!.searchParams.has("refresh") && calls.at(-1)!.searchParams.getAll("column").join("") === "x")
  check("界面模拟：选列只渲染所选内容", await card().locator('section[aria-label="列分布"] details').count() === 1)

  await button().click(); mode = "failed"; await button().click()
  await card().getByRole("alert").waitFor(); const failedCalls = calls.length; await paint()
  check("界面模拟：失败显示有限错误且不自动重发", (await card().innerText()).includes("超时") && calls.length === failedCalls)
  mode = "sample"; await card().getByRole("button", { name: "重试", exact: true }).click()
  await card().getByText("抽样统计：10 / 48 行", { exact: true }).waitFor()
  check("界面模拟：手动重试只发一次refresh", calls.length === failedCalls + 1 && calls.at(-1)!.searchParams.get("refresh") === "1")
  check("界面模拟：抽样不显示全表唯一证明", (await card().innerText()).includes("仅抽样，未确认全表唯一") && !(await card().innerText()).includes("全表值唯一"))
  await shot(page, `data-profile-ui-${dark ? "dark" : "light"}-sample.png`)

  const originalWorkspaces = await page.evaluate(async () => (await (await fetch("/api/workspaces")).json()))
  const other = await page.evaluate(async () => (await fetch("/api/workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "画像B" }) })).json())
  await page.reload(); await page.getByRole("heading", { name: "今天研究什么？", exact: true }).waitFor()
  const selectWorkspace = async (name: string) => {
    await page.getByRole("button", { name, exact: true }).click()
    await page.locator('button[aria-current="true"]', { hasText: name }).waitFor()
  }
  await selectWorkspace(originalWorkspaces[0].name)
  mode = "late"; await dataTab()
  check("界面模拟：A 切入单文件数据页签默认自动展开", (await button().getAttribute("aria-expanded")) === "true")
  await card().getByRole("status").waitFor()
  await selectWorkspace(other.name)
  mode = "ready"
  await selectWorkspace(originalWorkspaces[0].name)
  await dataTab()
  await card().getByText("48 行 × 3 列", { exact: true }).waitFor()
  await held?.(); await paint()
  check("界面模拟：A→B→A不把旧job当新画像", (await button().getAttribute("aria-expanded")) === "true" && (await card().getByText("48 行 × 3 列", { exact: true }).count()) === 1)

  await page.goto(new URL("/?ks-gallery=1", page.url()).href)
  const gallery = page.getByRole("main", { name: "状态画廊" })
  await gallery.waitFor(); const profileGallery = gallery.locator('section[aria-label="数据画像"]'); await profileGallery.waitFor()
  for (const summary of await profileGallery.locator("details > summary").all()) await summary.click()
  check("画像画廊实际展开长列与全表读取诊断", (await profileGallery.innerText()).includes("读取诊断（全表）") && (await profileGallery.innerText()).includes("窄屏长列名"))
  await page.addScriptTag({ path: path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js") })
  const violations = await page.evaluate(async () => (await (window as any).axe.run(document, { resultTypes: ["violations"] })).violations.filter((v: any) => v.impact === "serious" || v.impact === "critical").map((v: any) => v.id))
  check(`画像画廊${dark ? "深" : "浅"}色axe无严重问题`, violations.length === 0, violations)
  await page.setViewportSize({ width: 375, height: 860 })
  check("画像画廊375px无横向滚动", await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
  await shot(page, `data-profile-ui-${dark ? "dark" : "light"}-gallery-375.png`)
  if (process.env.SHOTS) {
    await profileGallery.screenshot({ path: path.join(process.env.SHOTS, `data-profile-ui-${dark ? "dark" : "light"}-gallery-expanded-375.png`) })
    await page.screenshot({ path: path.join(process.env.SHOTS, `data-profile-ui-${dark ? "dark" : "light"}-gallery-full-375.png`), fullPage: true })
  }
  check("界面模拟没有调用模型", app.bodies.length === 0)
  check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
} finally { await app.close() }
finish()
