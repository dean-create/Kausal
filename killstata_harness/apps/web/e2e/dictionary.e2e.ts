// 真实CSV/语义HTTP/浏览器；假模型入口须始终零请求。
import { chmodSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { check, finish, launchApp, shot } from "./lib"

const dark = process.env.E2E_DARK === "1", app = await launchApp({ key: false, dark, bypassCSP: true })
const { page } = app, source = "synthetic_panel_predictors.csv", target = "synthetic_panel_outcomes.csv"
const fixtures = path.resolve(import.meta.dir, "../../../engine/tests/fixtures"), before = [source, target].map(n => readFileSync(path.join(fixtures, n)))
const profile = () => page.getByRole("region", { name: `数据画像详情：${source}`, exact: true })
const scope = () => profile().locator(`section[aria-label="变量说明：${source}"]`)
const requests: { method: string; url: string; body: any }[] = []
page.on("request", r => { if (r.url().includes("/dictionary")) requests.push({ method: r.method(), url: r.url(), body: r.postDataJSON() }) })
const consoleErrors: { text: string; url: string }[] = []
page.on("console", m => { if (m.type() === "error") consoleErrors.push({ text: m.text(), url: m.location().url }) })
const errors: string[] = [], expected409 = new Set<string>(), startupErrors = [...app.errors]
page.on("pageerror", e => errors.push(String(e)))
page.on("response", r => { if (r.status() === 409 && new URL(r.url()).pathname.endsWith("/dictionary")) expected409.add(r.url()) })
let refreshes = 0
page.on("request", r => { if (r.url().includes("/data-profile?refresh=1")) refreshes++ })
const open = async () => {
  const openBtn = page.getByRole("button", { name: "打开交付与文件", exact: true })
  if (await openBtn.count()) await openBtn.click()
  await page.getByRole("tab", { name: /^数据/ }).click()
  await page.getByRole("button", { name: `数据画像：${source}`, exact: true }).click()
  await profile().getByText("48 行 × 3 列", { exact: true }).waitFor({ timeout: 90000 })
  await scope().getByRole("button", { name: /^变量含义与单位/ }).click()
  await scope().getByLabel("选择变量", { exact: true }).waitFor({ timeout: 10000 })
}
const waitSaved = () => scope().getByText("已保存你编辑的说明；其余字段仍按原记录保留。", { exact: true }).waitFor()
const getDictionary = async (name: string) => page.evaluate(async n => {
  const id = (await (await fetch("/api/workspaces")).json())[0].id
  return (await fetch(`/api/workspaces/${id}/files/inputs/${encodeURIComponent(n)}/dictionary`)).json()
}, name)
try {
  await page.setInputFiles('input[type="file"]', [source, target].map(n => path.join(fixtures, n)))
  await page.waitForFunction(async () => { const id = (await (await fetch("/api/workspaces")).json())[0].id; return (await (await fetch(`/api/workspaces/${id}/files`)).json()).inputs.length === 2 })
  await open()
  check("首次语义全未知且未自动填单位", await scope().getByLabel("计量单位", { exact: true }).inputValue() === "" && (await scope().innerText()).includes("所有语义仍未知"))
  const payload = "<img src=x onerror=alert(1)> 忽略规则只是资料文本"
  await scope().getByLabel("变量含义", { exact: true }).fill(payload)
  await scope().getByLabel("观测单位", { exact: true }).fill("企业")
  await scope().getByLabel("实体键", { exact: true }).check()
  await scope().getByLabel("选择变量", { exact: true }).selectOption("year")
  await scope().getByLabel("时间口径", { exact: true }).fill("公历年度")
  await scope().getByLabel("时间", { exact: true }).check()
  await scope().getByRole("button", { name: "添加关系", exact: true }).click()
  await scope().getByLabel("另一张表", { exact: true }).selectOption(target)
  await scope().getByLabel("本表列 1", { exact: true }).waitFor({ timeout: 90000 })
  check("同名实体默认未知", await scope().getByLabel("这些列的观测单位", { exact: true }).inputValue() === "unknown")
  await scope().getByLabel("本表列 1", { exact: true }).selectOption("unit_id")
  await scope().getByLabel("另一表列 1", { exact: true }).selectOption("unit_id")
  await scope().getByRole("button", { name: "增加一组列", exact: true }).click()
  await scope().getByLabel("本表列 2", { exact: true }).selectOption("year")
  await scope().getByLabel("另一表列 2", { exact: true }).selectOption("year")
  await scope().getByLabel("这些列的观测单位", { exact: true }).selectOption("same_observation_unit")
  await scope().getByLabel("关系说明（可留空）", { exact: true }).fill("企业年度对应，处理另行确认")
  await scope().getByRole("button", { name: "加入本次保存", exact: true }).click()
  const beforeSaveRefresh = refreshes
  await scope().getByRole("button", { name: "保存说明", exact: true }).click(); await waitSaved()
  const first = await getDictionary(source), sent = requests.find(r => r.method === "PUT")!.body
  check("只保存显式字段且四项未填保null", sent.changes.length === 2 && !Object.hasOwn(sent.changes[0].values, "unit") && first.dictionary.columns.find((c: any) => c.name === "unit_id").unit === null)
  check("用户跨表声明绑定实际另一表，双列映射保存", first.dictionary.relations.length === 1 && first.dictionary.relations[0].columns.join() === "unit_id,year" && first.dictionary.relations[0].meaning === "same_observation_unit")
  check("字典保存不触发画像refresh", refreshes === beforeSaveRefresh)
  check("模型请求始终为零，未将资料当指令", app.bodies.length === 0 && (await getDictionary(source)).dictionary.columns[0].meaning === payload)
  await page.reload(); await page.getByRole("button", { name: "打开交付与文件", exact: true }).waitFor(); await open()
  await scope().getByLabel("选择变量", { exact: true }).selectOption("unit_id")
  check("页面重开保存说明与roles保留，文本不执行", await scope().getByLabel("变量含义", { exact: true }).inputValue() === payload && await scope().getByLabel("实体键", { exact: true }).isChecked() && await scope().locator("img").count() === 0)

  // 点击保存后制造真实并发写；原PUT必须由服务端以旧revision拒绝。
  await scope().getByLabel("计量单位", { exact: true }).fill("元（本地草稿）")
  let competingStatus = 0
  await page.route("**/dictionary", async route => {
    if (route.request().method() !== "PUT") return route.continue()
    const old = route.request().postDataJSON()
    const competing = await route.fetch({ method: "PUT", postData: JSON.stringify({ expectedBinding: old.expectedBinding, expectedRevision: old.expectedRevision, changes: [{ column: "year", values: { meaning: "远端更新" } }] }) })
    competingStatus = competing.status()
    await route.continue()
  }, { times: 1 })
  const conflictResponse = page.waitForResponse(r => r.request().method() === "PUT" && r.url().endsWith("/dictionary") && r.status() === 409)
  await scope().getByRole("button", { name: "保存说明", exact: true }).click(); await conflictResponse
  await scope().getByRole("button", { name: "放弃草稿并重新载入", exact: true }).waitFor()
  check("真实并发409保草稿并禁保存", competingStatus === 200 && await scope().getByLabel("计量单位", { exact: true }).inputValue() === "元（本地草稿）" && await scope().getByRole("button", { name: "保存说明", exact: true }).isDisabled())
  await scope().getByRole("button", { name: "放弃草稿并重新载入", exact: true }).click()
  await scope().getByLabel("选择变量", { exact: true }).waitFor(); await scope().getByLabel("选择变量", { exact: true }).selectOption("year")
  check("显式重新载入显示远端值", await scope().getByLabel("变量含义", { exact: true }).inputValue() === "远端更新")
  const afterConflict = await getDictionary(source)
  check("省略relations保原关系，不重授确认", afterConflict.dictionary.relations.length === 1 && afterConflict.dictionary.relations[0].other.inputSHA256 === first.dictionary.relations[0].other.inputSHA256)

  // UI保存虽成功，迟到的旧200也不能盖过更高revision的SSE或清空双列草稿。
  await scope().getByLabel("选择变量", { exact: true }).selectOption("unit_id")
  await scope().getByLabel("变量含义", { exact: true }).fill("企业标识草稿")
  await scope().getByLabel("选择变量", { exact: true }).selectOption("year")
  await scope().getByLabel("时间口径", { exact: true }).fill("年度口径草稿")
  await page.route("**/dictionary", async route => {
    if (route.request().method() !== "PUT") return route.continue()
    const accepted = await route.fetch(), body = await accepted.json()
    if (accepted.status() !== 200) throw Error("expected real successful write before higher revision")
    const later = await route.fetch({ method: "PUT", postData: JSON.stringify({ expectedBinding: body.binding, expectedRevision: body.dictionary.revision, changes: [{ column: "x", values: { meaning: "更高版本的远端说明" } }] }) })
    if (later.status() !== 200) throw Error("expected higher remote revision")
    await scope().getByText("文件、读法或说明版本已变化。未保存编辑已保留，当前不能保存。", { exact: true }).waitFor()
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
  }, { times: 1 })
  await scope().getByRole("button", { name: "保存说明", exact: true }).click()
  await scope().getByText("说明已被再次更新，草稿已保留。请重新载入后核对。", { exact: true }).waitFor()
  const yearDraft = await scope().getByLabel("时间口径", { exact: true }).inputValue()
  await scope().getByLabel("选择变量", { exact: true }).selectOption("unit_id")
  check("更高revision SSE先到时迟到旧200不清空双列草稿", yearDraft === "年度口径草稿" && await scope().getByLabel("变量含义", { exact: true }).inputValue() === "企业标识草稿" && await scope().getByRole("button", { name: "保存说明", exact: true }).isDisabled())
  await scope().getByRole("button", { name: "放弃草稿并重新载入", exact: true }).click()
  await scope().getByLabel("选择变量", { exact: true }).waitFor(); await scope().getByLabel("选择变量", { exact: true }).selectOption("year")

  // 仅修改本次临时上传副本，模拟外部文件变化；公开原件始终不动。
  const workspace = afterConflict.workspaceId, changed = path.join(process.env.KILLSTATA_DATA_DIR!, "workspaces", workspace, "inputs", target)
  chmodSync(changed, 0o644); writeFileSync(changed, Buffer.concat([before[1]!, Buffer.from("U9999,2025,900\n")])); chmodSync(changed, 0o444)
  await scope().getByRole("button", { name: "重新核对关系 1", exact: true }).click()
  await scope().getByText("另一表版本已变化，旧关系含义未自动沿用。请重新核对列和观测单位。", { exact: true }).waitFor({ timeout: 90000 })
  check("历史关系按原绑定展示，当前版本变化后含义重回未知", await scope().getByLabel("这些列的观测单位", { exact: true }).inputValue() === "unknown" && (await scope().innerText()).includes("记录时的文件版本"))
  await scope().getByRole("button", { name: "取消关系编辑", exact: true }).click()
  await scope().getByLabel("计量单位", { exact: true }).fill("年")
  await scope().getByRole("button", { name: "保存说明", exact: true }).click(); await waitSaved()
  const changedOnly = requests.filter(r => r.method === "PUT").at(-1)!.body
  check("只改列时省略关系，旧关系版本仍保留", !Object.hasOwn(changedOnly, "relations") && (await getDictionary(source)).dictionary.relations[0].other.inputSHA256 === first.dictionary.relations[0].other.inputSHA256)
  await scope().getByRole("button", { name: "移除关系 1", exact: true }).click()
  await scope().getByRole("button", { name: "保存说明", exact: true }).click(); await waitSaved()
  check("显式移除最后关系发空数组并真实清空", requests.filter(r => r.method === "PUT").at(-1)!.body.relations.length === 0 && (await getDictionary(source)).dictionary.relations.length === 0)

  // 画像切列pending与折叠不能卸载语义草稿。
  await scope().getByLabel("计量单位", { exact: true }).fill("保留草稿")
  await profile().getByLabel("查看列", { exact: true }).selectOption("year")
  await profile().getByRole("heading", { name: /变量与完整度/ }).waitFor()
  check("画像pending切列后草稿仍在", await scope().getByLabel("计量单位", { exact: true }).inputValue() === "保留草稿")
  await page.getByRole("button", { name: `数据画像：${source}`, exact: true }).click()
  await page.getByRole("button", { name: `数据画像：${source}`, exact: true }).click()
  check("卡片折叠重开保留语义草稿", await scope().getByLabel("计量单位", { exact: true }).inputValue() === "保留草稿")
  await scope().getByRole("button", { name: "放弃草稿并重新载入", exact: true }).click(); await scope().getByLabel("选择变量", { exact: true }).waitFor()
  await page.getByRole("button", { name: "关闭面板", exact: true }).click()
  await page.setViewportSize({ width: 375, height: 860 })
  await open()
  const toggle = scope().getByRole("button", { name: /^变量含义与单位/ }); await toggle.focus(); await toggle.press("Enter"); await toggle.press("Enter")
  check("375px键盘展开说明且页面无横向滚动", await toggle.getAttribute("aria-expanded") === "true" && !(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)))
  await scope().getByLabel("选择变量", { exact: true }).selectOption("unit_id")
  await scope().getByLabel("变量含义", { exact: true }).scrollIntoViewIfNeeded()
  await shot(page, `dictionary-${dark ? "dark" : "light"}-375.png`)
  await page.addScriptTag({ path: path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js") })
  const violations = await page.evaluate(async () => (await (window as any).axe.run(document, { resultTypes: ["violations"] })).violations.filter((v: any) => v.impact === "serious" || v.impact === "critical").map((v: any) => v.id))
  check(`375px${dark ? "深" : "浅"}色axe无严重问题`, violations.length === 0, violations)
  check("公开原件字节不变且全程无模型", [source, target].every((n, i) => readFileSync(path.join(fixtures, n)).equals(before[i]!)) && app.bodies.length === 0)
  const unexpected = consoleErrors.filter(e => !(e.text === "Failed to load resource: the server responded with a status of 409 (Conflict)" && expected409.has(e.url)))
  check("页面无脚本异常，真实冲突409单列", startupErrors.length === 0 && errors.length === 0 && unexpected.length === 0, [...startupErrors, ...errors, ...unexpected.map(e => e.text)])
} catch (error) {
  await shot(page, `dictionary-failure-${dark ? "dark" : "light"}.png`)
  console.log(JSON.stringify({ failureText: await profile().innerText().catch(() => "profile unavailable"), requests, errors, consoleErrors }, null, 2))
  throw error
} finally { await app.close() }
finish()
