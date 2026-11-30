// 真实上传/读取确认/受限Python画像；模型上游只接本机假服务且应为0请求。
import { readFileSync, mkdtempSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { check, finish, launchApp, shot } from "./lib"

const dark = process.env.E2E_DARK === "1"
const app = await launchApp({ key: false, dark, bypassCSP: true })
const { page } = app
const startupErrors = [...app.errors]
const scriptErrors: string[] = [], consoleErrors: { text: string; url: string }[] = [], expected409 = new Set<string>()
page.on("pageerror", error => scriptErrors.push(String(error)))
page.on("console", message => { if (message.type() === "error") consoleErrors.push({ text: message.text(), url: message.location().url }) })
page.on("response", response => { if (response.status() === 409 && new URL(response.url()).pathname.endsWith("/files/inputs/leading-zero.xlsx/data-profile")) void response.json().then(body => { if (body.code === "inputs_unconfirmed") expected409.add(response.url()) }) })
const fixtures = path.resolve(import.meta.dir, "../../../engine/tests/fixtures")
const files = ["synthetic_panel_predictors.csv", "synthetic_panel_outcomes.csv"]
const before = files.map(name => readFileSync(path.join(fixtures, name)))
const ready = (name: string) => page.getByRole("region", { name: `数据画像详情：${name}`, exact: true })

try {
  await page.setInputFiles('input[type="file"]', files.map(name => path.join(fixtures, name)))
  await page.waitForFunction(async () => {
    const workspaces = await (await fetch("/api/workspaces")).json()
    const listing = await (await fetch(`/api/workspaces/${workspaces[0].id}/files`)).json()
    return listing.inputs.length === 2
  })
  const openBtn = page.getByRole("button", { name: "打开交付与文件", exact: true })
  if (await openBtn.count()) await openBtn.click()
  await page.getByRole("tab", { name: /^数据/ }).click()
  for (const [name, rows] of [[files[0]!, 48], [files[1]!, 50]] as const) {
    await page.getByRole("button", { name: `数据画像：${name}`, exact: true }).click()
    await ready(name).getByText(`${rows} 行 × 3 列`, { exact: true }).waitFor({ timeout: 90000 })
    check(`${name}实际读出${rows}行与full范围`, (await ready(name).innerText()).includes(`全量统计：${rows} 行`))
    check(`${name}明确来源和语义仍待核对`, (await ready(name).innerText()).includes("来源尚未独立核对"))
    await ready(name).getByText("当前读取方式", { exact: true }).click()
    check("CSV实际默认读法与NA口径可查", (await ready(name).innerText()).includes("读取方式未由你确认") && (await ready(name).innerText()).includes("NA"))
  }
  check("统计没有调用模型", app.bodies.length === 0)
  check("公开CSV夹具字节不变", files.every((name, index) => readFileSync(path.join(fixtures, name)).equals(before[index]!)))
  await shot(page, `data-profile-${dark ? "dark" : "light"}-csv.png`)

  await page.setInputFiles('input[type="file"]', { name: "large-identifiers.csv", mimeType: "text/csv", buffer: Buffer.from("unit_id,x\n9007199254740992,0.5\n9007199254740993,1.5\n") })
  await page.getByRole("button", { name: "数据画像：large-identifiers.csv", exact: true }).click()
  await ready("large-identifiers.csv").getByText("2 行 × 2 列", { exact: true }).waitFor({ timeout: 90000 })
  await ready("large-identifiers.csv").locator('section[aria-label="列分布"] details > summary').filter({ hasText: "unit_id" }).click()
  const exactText = await ready("large-identifiers.csv").innerText()
  check("相邻大整数在实际界面各自完整显示", exactText.includes("9007199254740992") && exactText.includes("9007199254740993"))
  check("实际界面明确统计为浮点近似", exactText.includes("浮点近似"))
  const exactWire = await page.evaluate(async () => {
    const id = (await (await fetch("/api/workspaces")).json())[0].id
    return (await fetch(`/api/workspaces/${id}/files/inputs/large-identifiers.csv/data-profile?column=unit_id`)).json()
  })
  check("HTTP/JSON到JS的大整数值与极值仍精确", exactWire.status === "ready" && exactWire.profile.version === 2 &&
    JSON.stringify(exactWire.profile.columns[0].topValues.map((v: any) => v.value).sort()) === JSON.stringify(["9007199254740992", "9007199254740993"]) &&
    exactWire.profile.columns[0].numeric.min === "9007199254740992" && exactWire.profile.columns[0].numeric.max === "9007199254740993")
  check("真实画像未将相邻大整数误合成重复键", exactWire.profile.keyCandidates.some((k: any) => k.columns.length === 1 && k.columns[0] === "unit_id" && k.distinctNonNullKeys === 2 && k.duplicateRows === 0))

  const dir = mkdtempSync(path.join(process.env.TMPDIR!, "data-profile-xlsx-")), workbook = path.join(dir, "leading-zero.xlsx")
  const python = process.env.KILLSTATA_PYTHON
  if (!python || !path.isAbsolute(python)) throw Error("真实画像测试需要显式managed Python")
  const generated = spawnSync(python, ["-I", "-B", "-c", "from openpyxl import Workbook;import sys;w=Workbook();s=w.active;s.title='数据';s.append(['unit_id','year','x']);s.append(['0001',2020,1]);s.append(['0002',2021,2]);w.save(sys.argv[1])", workbook], { encoding: "utf8" })
  check("合成Excel生成成功", generated.status === 0, generated.stderr)
  await page.setInputFiles('input[type="file"]', workbook)
  const dialog = page.getByRole("dialog", { name: "确认数据读取方式：leading-zero.xlsx", exact: true })
  await dialog.waitFor({ timeout: 90000 })
  const workspace = await page.evaluate(async () => (await (await fetch("/api/workspaces")).json())[0].id)
  const refusal = await page.evaluate(async id => {
    const r = await fetch(`/api/workspaces/${id}/files/inputs/leading-zero.xlsx/data-profile?refresh=1`)
    return { status: r.status, body: await r.json() }
  }, workspace)
  check("未确认Excel真实接口409拒绝", refusal.status === 409 && refusal.body.code === "inputs_unconfirmed")
  await dialog.getByRole("button", { name: "稍后", exact: true }).click()
  await page.getByRole("button", { name: "数据画像：leading-zero.xlsx", exact: true }).click()
  await ready("leading-zero.xlsx").getByText("先确认读取方式，再生成数据画像。", { exact: true }).waitFor()
  check("未确认时不会显示成功画像", (await ready("leading-zero.xlsx").getByText("2 行 × 3 列", { exact: true }).count()) === 0)
  await ready("leading-zero.xlsx").getByRole("button", { name: "确认读取方式", exact: true }).click()
  await dialog.waitFor()
  check("复用原读取确认且仅一张对话框", await page.getByRole("dialog", { name: /^确认数据读取方式/ }).count() === 1)
  await dialog.getByRole("button", { name: "确认读取方式", exact: true }).click()
  await dialog.waitFor({ state: "detached" })
  await ready("leading-zero.xlsx").getByText("2 行 × 3 列", { exact: true }).waitFor({ timeout: 90000 })
  await ready("leading-zero.xlsx").getByText("当前读取方式", { exact: true }).click()
  check("确认后的实际读取方式可见", (await ready("leading-zero.xlsx").innerText()).includes("读取方式已由你确认"))
  await ready("leading-zero.xlsx").locator('section[aria-label="列分布"] details > summary').filter({ hasText: "unit_id" }).click()
  const zeros = ready("leading-zero.xlsx").locator("dl > div").filter({ hasText: "保留前导零" }).first()
  check("前导零保留计数来自实际画像", (await zeros.innerText()).includes("2"))
  check("CSV和Excel实际体检仍零模型请求", app.bodies.length === 0)
  await shot(page, `data-profile-${dark ? "dark" : "light"}-excel.png`)

  await page.setInputFiles('input[type="file"]', { name: "macro-alias.xlsm", mimeType: "application/vnd.ms-excel.sheet.macroEnabled.12", buffer: readFileSync(workbook) })
  const macroDialog = page.getByRole("dialog", { name: "确认数据读取方式：macro-alias.xlsm", exact: true })
  await macroDialog.waitFor({ timeout: 90000 })
  await macroDialog.getByRole("button", { name: "确认读取方式", exact: true }).click()
  await macroDialog.waitFor({ state: "detached" })
  await page.getByRole("button", { name: "数据画像：macro-alias.xlsm", exact: true }).click()
  const unsupportedMacro = (await ready("macro-alias.xlsm").innerText()).includes("暂不支持")
  check("xlsm沿现Excel格式提供画像而非误拒", !unsupportedMacro)
  if (!unsupportedMacro) {
    await ready("macro-alias.xlsm").getByText("2 行 × 3 列", { exact: true }).waitFor({ timeout: 90000 })
    check("同工作簿字节的xlsm真实读出两行", true)
  }

  await page.addScriptTag({ path: path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js") })
  const violations = await page.evaluate(async () => (await (window as any).axe.run(document, { resultTypes: ["violations"] })).violations.filter((v: any) => v.impact === "serious" || v.impact === "critical").map((v: any) => v.id))
  check(`画像实际卡${dark ? "深" : "浅"}色axe无严重问题`, violations.length === 0, violations)
  await page.getByRole("button", { name: "关闭面板", exact: true }).click()
  await page.setViewportSize({ width: 375, height: 860 })
  await page.getByRole("button", { name: "打开交付与文件", exact: true }).click()
  await page.getByRole("tab", { name: /^数据/ }).click()
  const narrow = page.getByRole("button", { name: `数据画像：${files[0]}`, exact: true })
  await narrow.focus(); await narrow.press("Enter")
  await ready(files[0]!).getByText("48 行 × 3 列", { exact: true }).waitFor({ timeout: 90000 })
  check("375px键盘可展开数据画像", await narrow.getAttribute("aria-expanded") === "true")
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
  check("375px页面无横向滚动", !overflow)
  await shot(page, `data-profile-${dark ? "dark" : "light"}-375.png`)
  const unexpected = consoleErrors.filter(message => !(message.text === "Failed to load resource: the server responded with a status of 409 (Conflict)" && expected409.has(message.url)))
  check("页面无脚本错误，已证实的读取确认409单列", startupErrors.length === 0 && scriptErrors.length === 0 && unexpected.length === 0, [...startupErrors, ...scriptErrors, ...unexpected.map(error => `${error.text} ${error.url}`)].join(" | "))
} finally { await app.close() }
finish()
