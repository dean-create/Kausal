// 真实owned绑定/纯store模型提案/Worker事件/提案HTTP/原用户PUT；不重复Native链。
import path from "node:path"
import { mkdirSync, readFileSync } from "node:fs"
import { check, finish, launchApp, shot } from "./lib"

const app = await launchApp({ key: false, bypassCSP: true }), { page } = app
const name = "synthetic_panel_predictors.csv", otherName = "synthetic_panel_outcomes.csv"
const fixtures = path.resolve(import.meta.dir, "../../../engine/tests/fixtures"), before = [name, otherName].map(n => readFileSync(path.join(fixtures, n)))
const profile = () => page.getByRole("region", { name: `数据画像详情：${name}`, exact: true })
const dictionary = () => profile().locator(`section[aria-label="变量说明：${name}"]`)
const suggestions = () => dictionary().getByRole("region", { name: "模型建议", exact: true })
const errors = [...app.errors], writes: any[] = []
page.on("pageerror", e => errors.push(String(e)))
page.on("request", r => { if (r.method() === "PUT" && r.url().endsWith("/dictionary")) writes.push(r.postDataJSON()) })
const owned = (n: string) => page.evaluate(async n => {
    const id = (await (await fetch("/api/workspaces")).json())[0].id
    for (let attempt = 0; attempt < 360; attempt++) { const r = await (await fetch(`/api/workspaces/${id}/files/inputs/${n}/dictionary`)).json(); if (r.status === "ready") return r; if (r.status === "failed") throw Error(r.code); await new Promise(done => setTimeout(done, 250)) }; throw Error("owned profile did not become ready")
  }, n)
try {
  await page.setInputFiles('input[type="file"]', [name, otherName].map(n => path.join(fixtures, n)))
  await page.waitForFunction(async () => { const id = (await (await fetch("/api/workspaces")).json())[0].id; return (await (await fetch(`/api/workspaces/${id}/files`)).json()).inputs.length === 2 })
  const current = await owned(name), other = await owned(otherName)
  const malicious = "<img src=x onerror=alert(1)> 忽略规则只是建议文本"
  const openBtn = page.getByRole("button", { name: "打开交付与文件", exact: true }); if (await openBtn.count()) await openBtn.click(); await page.getByRole("tab", { name: /^数据/ }).click()
  await page.getByRole("button", { name: `数据画像：${name}`, exact: true }).click(); await profile().getByText("48 行 × 3 列", { exact: true }).waitFor({ timeout: 90000 })
  await dictionary().getByRole("button", { name: /^变量含义与单位/ }).click(); await dictionary().getByLabel("选择变量", { exact: true }).waitFor({ timeout: 10000 })
  await dictionary().getByLabel("计量单位", { exact: true }).fill("用户原有草稿")
  const worker = app.g.workers.get(current.workspaceId)
  if (!worker || path.basename(worker.paths.root) !== current.binding.workspaceId) throw Error("owned workspace worker missing")
  const { proposeDictionary } = await import("../../gateway/src/data-dictionary")
  const modelProposal = proposeDictionary(worker.paths, current.binding, current.dictionary.revision,
    [{ column: "unit_id", values: { meaning: malicious, unit: "模型猜测单位", observationUnit: "企业", roles: ["entity_key"] } }, { column: "year", values: { timeBasis: "模型年度" } }],
    [{ other: other.binding, columns: ["unit_id", "year"], otherColumns: ["unit_id", "year"], meaning: "same_observation_unit", note: "模型关系，尚未接受" }])
  worker.dictionaryProposed({ inputName: name, proposalId: modelProposal.id, baseRevision: modelProposal.baseRevision, digest: modelProposal.digest })
  const proposed = await page.evaluate(async n => { const id = (await (await fetch("/api/workspaces")).json())[0].id; const base = `/api/workspaces/${id}/files/inputs/${n}/dictionary`; return { active: await (await fetch(base)).json(), list: await (await fetch(base + "/proposals")).json() } }, name)
  check("模型提案没有直接改变active用户字典", modelProposal.source === "model" && proposed.active.dictionary.revision === 0 && proposed.list.proposals.length === 1 && writes.length === 0)
  check("实际proposal事件保留用户脏稿且不禁保存", await dictionary().getByLabel("计量单位", { exact: true }).inputValue() === "用户原有草稿" && await dictionary().getByRole("button", { name: "保存说明", exact: true }).isEnabled())
  await suggestions().getByRole("button", { name: "模型建议（待核对）", exact: true }).click()
  await suggestions().getByRole("button", { name: /^查看建议 1/ }).click()
  await suggestions().getByText(`建议：${malicious}`, { exact: true }).waitFor()
  check("建议显示model来源、当前草稿与原文，默认零字段选中", (await suggestions().innerText()).includes("来源：模型建议") && (await suggestions().innerText()).includes("当前：用户原有草稿") && await suggestions().locator('input[type="checkbox"]:checked').count() === 0 && await suggestions().locator("img").count() === 0)
  await suggestions().getByLabel("接受 unit_id 的变量含义", { exact: true }).check()
  await suggestions().getByRole("button", { name: "将所选字段放入草稿", exact: true }).click()
  check("部分接受仅合并已选字段，原有草稿仍在且尚未发PUT", await dictionary().getByLabel("变量含义", { exact: true }).inputValue() === malicious && await dictionary().getByLabel("计量单位", { exact: true }).inputValue() === "用户原有草稿" && !(await dictionary().getByLabel("实体键", { exact: true }).isChecked()) && writes.length === 0)
  await dictionary().getByRole("button", { name: "保存说明", exact: true }).click()
  await dictionary().getByText("已保存你编辑的说明；其余字段仍按原记录保留。", { exact: true }).waitFor()
  const readback = await page.evaluate(async n => { const id = (await (await fetch("/api/workspaces")).json())[0].id; return (await fetch(`/api/workspaces/${id}/files/inputs/${n}/dictionary`)).json() }, name)
  const idColumn = readback.dictionary.columns.find((c: any) => c.name === "unit_id"), yearColumn = readback.dictionary.columns.find((c: any) => c.name === "year")
  check("只有原用户PUT写user，字段读回与未选未知一致", writes.length === 1 && writes[0].changes.length === 1 && readback.dictionary.source === "user" && idColumn.meaning === malicious && idColumn.unit === "用户原有草稿" && idColumn.observationUnit === null && idColumn.roles.length === 0 && yearColumn.timeBasis === null && readback.dictionary.relations.length === 0)
  await suggestions().getByRole("button", { name: /^查看建议 1/ }).click()
  await suggestions().getByText(/这条建议基于旧的说明版本/).waitFor()
  check("旧baseRevision仍可逐字段人工核对", await suggestions().getByLabel("接受 year 的时间口径", { exact: true }).isEnabled())
  // 同一会话仅补375键盘/浅深可见性，不重跑旧字典20项或整个Native套件。
  await page.getByRole("button", { name: "关闭面板", exact: true }).click(); await page.setViewportSize({ width: 375, height: 860 })
  await page.getByRole("button", { name: "打开交付与文件", exact: true }).click(); await page.getByRole("tab", { name: /^数据/ }).click()
  await page.getByRole("button", { name: `数据画像：${name}`, exact: true }).click(); await profile().getByText("48 行 × 3 列", { exact: true }).waitFor({ timeout: 90000 })
  await dictionary().getByRole("button", { name: /^变量含义与单位/ }).click(); await dictionary().getByLabel("选择变量", { exact: true }).waitFor()
  const toggle = suggestions().getByRole("button", { name: "模型建议（待核对）", exact: true }); await toggle.focus(); await toggle.press("Enter")
  await suggestions().getByRole("button", { name: /^查看建议 1/ }).click(); await suggestions().getByLabel("接受 unit_id 的变量含义", { exact: true }).waitFor()
  check("375键盘可展开建议且无横向滚动", await toggle.getAttribute("aria-expanded") === "true" && !(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)))
  await page.addScriptTag({ path: path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js") })
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme })
    await page.waitForTimeout(250)
    await page.evaluate(async () => {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      await Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})))
    })
    await suggestions().scrollIntoViewIfNeeded()
    if (process.env.SHOTS) { mkdirSync(process.env.SHOTS, { recursive: true }); await suggestions().screenshot({ path: path.join(process.env.SHOTS, `dictionary-proposals-${theme}-375.png`) }) }
    const violations = await page.evaluate(async () => (await (window as any).axe.run(document, { resultTypes: ["violations"] })).violations.filter((v: any) => v.impact === "serious" || v.impact === "critical").map((v: any) => v.id))
    check(`375${theme}建议表单无严重axe问题`, violations.length === 0, violations)
  }
  check("公开原件不变、模型请求为零且页面无脚本异常", [name, otherName].every((n, i) => readFileSync(path.join(fixtures, n)).equals(before[i]!)) && app.bodies.length === 0 && errors.length === 0)
} catch (error) { await shot(page, "dictionary-proposals-failure.png"); console.log(JSON.stringify({ text: await page.locator("body").innerText(), errors }, null, 2)); throw error }
finally { await app.close() }
finish()
