// Excel 读取确认：上传 → 沙箱解析 → 确认对话框（工作表、表头、列名行、尾注、按文本读的列）→ 确认后才能开始研究。
import { spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Page } from "playwright-core"
import { check, finish, idle, launchApp, say, shot } from "./lib"

const dark = process.env.E2E_DARK === "1"
const app = await launchApp({ bypassCSP: true, dark }); const { page, script } = app
const axeFile = path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js")
async function audit(p: Page, name: string) {
  await p.waitForTimeout(450); await p.addScriptTag({ path: axeFile })
  const res = await p.evaluate(async () => (await (window as any).axe.run(document, { resultTypes: ["violations"] })).violations.map((v: any) => ({ id: v.id, impact: v.impact, nodes: v.nodes.slice(0, 2).map((n: any) => n.target.join(" ")) })))
  const bad = res.filter((v: any) => v.impact === "serious" || v.impact === "critical")
  check(`axe 无严重问题：${name}`, bad.length === 0, bad.map((v: any) => `${v.id} ${v.nodes.join(" | ")}`).join("\n"))
}

const dir = mkdtempSync(path.join(tmpdir(), "ks-read-e2e-")); const file = path.join(dir, "csmar.xlsx")
const py = process.env.KILLSTATA_PYTHON ?? path.join(process.env.HOME!, ".killstata-harness/runtime/venv/bin/python")
spawnSync(py, ["-c", `
from openpyxl import Workbook
wb=Workbook(); ws=wb.active; ws.title="数据"
ws.append(["Stkcd","Accper","ROA"]); ws.append(["证券代码","统计截止日期","总资产净利润率"]); ws.append(["没有单位","没有单位","%"])
for c,r in [("000001",0.0123),("600000",0.0456),("000002",0.0078)]: ws.append([c,"2020-12-31",r])
ws.append(["数据来源：CSMAR"])
h=wb.create_sheet("口径说明"); h.sheet_state="hidden"; h.append(["剔除金融业"])
wb.save(${JSON.stringify(file)})`])

await page.setInputFiles("input[type=file]", file)
const dialog = page.getByRole("dialog", { name: /确认数据读取方式/ })
await dialog.waitFor({ timeout: 60000 })
check("解析完成后自动弹出确认对话框", true)
const text = await dialog.innerText()
check("显示 CSMAR 格式的自动判断", text.includes("CSMAR"))
check("显示隐藏工作表并给出提示", text.includes("口径说明") && text.includes("隐藏"))
check("预览里第 1–3 行标为表头，第 1 行是列名", (await dialog.locator("tbody tr").nth(0).innerText()).includes("列名") && (await dialog.locator("tbody tr").nth(2).innerText()).includes("表头"))
check("末尾来源行标为尾注", (await dialog.locator("tbody tr").nth(6).innerText()).includes("尾注"))
check("带前导零的代码列默认勾选“按文本读”", await dialog.getByRole("checkbox").first().isChecked())
await shot(page, "read-1-dialog.png")
await audit(page, `${dark ? "深色" : "浅色"}·读取确认对话框`)

// 未确认前：关闭对话框，发送不可用
await dialog.getByRole("button", { name: "稍后" }).click()
await page.getByLabel("研究问题").fill("做个描述统计")
check("未确认时发送按钮不可用", await page.getByRole("button", { name: "发送" }).isDisabled())
check("数据标签显示“待确认”", (await page.getByText("待确认").count()) === 1)

// 重新打开，把列名改为第 2 行（中文名），列名随之变化
await page.getByRole("button", { name: "待确认" }).click(); await dialog.waitFor()
await dialog.getByRole("combobox").selectOption("2")
check("改用第 2 行做列名后表头随之变化", (await dialog.locator("thead").innerText()).includes("证券代码"))
await dialog.getByRole("button", { name: "确认读取方式" }).click()
await dialog.waitFor({ state: "detached" })
await page.getByRole("button", { name: /查看读取方式/ }).waitFor()
check("确认后数据标签显示已确认", true)
await shot(page, "read-2-confirmed.png")

script.push(say("收到，按确认的方式读取。"))
await page.getByLabel("研究问题").fill("做个描述统计")
check("确认后可以发送", !(await page.getByRole("button", { name: "发送" }).isDisabled()))
await page.keyboard.press("Enter"); await idle(page)
check("模型收到了问题（回合正常进行）", app.bodies.some((b) => JSON.stringify(b.messages).includes("做个描述统计")))
check("开发者指令里告诉模型用 read_table 按确认方式读取", app.bodies.some((b) => JSON.stringify(b.messages).includes("read_table")))

// 再次打开：显示已确认过的设置
await page.getByRole("button", { name: /查看读取方式/ }).click(); await dialog.waitFor()
check("再次打开时保留已确认的列名行", (await dialog.getByRole("combobox").inputValue()) === "2" && (await dialog.innerText()).includes("已确认过"))
await page.keyboard.press("Escape")
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
