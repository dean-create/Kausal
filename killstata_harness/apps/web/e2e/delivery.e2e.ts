// G6：交付面板（复现徽章、预览、交付包下载）。脚本与数据都是合成的，只验证界面与链路。
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { call, check, finish, idle, launchApp, say, send, shot } from "./lib"
const app = await launchApp({ viewport: { width: 1360, height: 860 } }); const { page, script } = app
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64")

// 先建线程，拿到工作区目录
script.push(say("准备")); await send(page, "准备"); await idle(page)
const dirs = (await import("node:fs")).readdirSync(path.join(process.env.KILLSTATA_DATA_DIR!, "workspaces")); const wsDir = path.join(process.env.KILLSTATA_DATA_DIR!, "workspaces", dirs[0]!)
mkdirSync(path.join(wsDir, "inputs"), { recursive: true }); writeFileSync(path.join(wsDir, "inputs", "data.csv"), "x,y\n1,2\n2,4\n")
const out = path.join(wsDir, "outputs")
writeFileSync(path.join(out, "run.py"), `open("table.csv","w").write('变量,系数,标准误\\n"核心, 解释变量",0.123,0.045\\n观测数,9545,\\n')\nopen("report.md","w").write("# 基准回归\\n\\n| 变量 | 数值 |\\n|---|---:|\\n| 核心 | 0.123 |\\n\\n- 地区固定效应\\n")\nimport base64\nopen("fig.png","wb").write(base64.b64decode("${png.toString("base64")}"))\n`)
writeFileSync(path.join(out, "table.csv"), '变量,系数,标准误\n"核心, 解释变量",0.123,0.045\n观测数,9545,\n')
writeFileSync(path.join(out, "report.md"), "# 基准回归\n\n| 变量 | 数值 |\n|---|---:|\n| 核心 | 0.123 |\n\n- 地区固定效应\n"); writeFileSync(path.join(out, "fig.png"), png)
writeFileSync(path.join(out, "noisy.py"), `import time\nopen("n.csv","w").write(str(time.time_ns()))\n`); writeFileSync(path.join(out, "n.csv"), "1")
const deliver = (a: object) => call("research_deliver", a)
script.push(deliver({ title: "基准回归（界面演示）", summary: "合成数据，仅用于界面演示，不是研究结果。", files: ["table.csv", "report.md", "fig.png"], entrypoint: "run.py" }), say("已交付"))
await send(page, "交付第一份"); await idle(page, 120000)
await page.getByText("基准回归（界面演示）").first().waitFor({ timeout: 60000 })
const viewBtn = page.locator("[role=log]").getByRole("button", { name: "查看结果" })
check("对话里有交付卡片且可打开结果", (await viewBtn.count()) === 1)
await viewBtn.click()
const canvas = page.locator("aside[aria-label=交付与文件]")
await canvas.waitFor()
const deliveryCard = () => canvas.locator("article", { hasText: "基准回归（界面演示）" }).first()
await deliveryCard().waitFor()
check("显示“脚本重放已复现”徽章", (await deliveryCard().getByText("脚本重放已复现", { exact: true }).count()) === 1)
const expandDetails = async () => {
  const details = deliveryCard().locator("details").first()
  if (!(await details.evaluate((el) => (el as HTMLDetailsElement).open))) {
    await details.locator("summary").click()
    await page.waitForTimeout(150)
  }
}
await expandDetails()
check("说明里写明复现不代表结论成立", (await deliveryCard().innerText()).includes("不说明研究结论成立"))
await shot(page, "13-delivery.png")
// 预览（从交付卡片文件行进入，含预览顶栏复制与返回）
await deliveryCard().getByRole("button", { name: /^table\.csv/ }).click(); await canvas.getByRole("table").waitFor()
const cells = await canvas.getByRole("cell").allInnerTexts()
check("CSV 预览：引号内的逗号没有被拆开且提供复制按钮", cells.includes("核心, 解释变量") && cells.includes("0.123") && (await canvas.getByRole("button", { name: "复制" }).count()) === 1, cells.join("|"))
await shot(page, "14-preview-csv.png")
await canvas.getByRole("button", { name: "返回" }).click()
await expandDetails()
await deliveryCard().getByRole("button", { name: /^report\.md/ }).click(); await canvas.getByRole("heading", { name: "基准回归", exact: true }).waitFor()
check("Markdown 预览渲染标题与表格", (await canvas.getByRole("table").count()) === 1)
await shot(page, "15-preview-md.png")
await canvas.getByRole("button", { name: "返回" }).click()
await expandDetails()
await deliveryCard().getByRole("button", { name: /^fig\.png/ }).click(); await canvas.locator("img[alt='fig.png']").last().waitFor()
check("图片预览可见", await canvas.locator("img[alt='fig.png']").last().evaluate((e: HTMLImageElement) => e.complete && e.naturalWidth > 0))
await canvas.getByRole("button", { name: "返回" }).click()
// 下载交付包（无 save_result 论文表时正面提供“下载交付包”，指向复现包 zip）
const [dl] = await Promise.all([page.waitForEvent("download"), deliveryCard().getByRole("link", { name: "下载交付包" }).click()])
check("交付包下载成功", (dl.suggestedFilename() ?? "").startsWith("复现包-") && dl.suggestedFilename().endsWith(".zip"), dl.suggestedFilename())
// 复现不一致
script.push(deliver({ title: "不一致演示", summary: "s", files: ["n.csv"], entrypoint: "noisy.py" }), say("已交付"))
await send(page, "交付第二份"); await idle(page, 120000)
await canvas.locator("article", { hasText: "不一致演示" }).getByText("复现不一致", { exact: true }).waitFor({ timeout: 60000 })
check("复现不一致被如实标出", true)
await shot(page, "16-delivery-mismatch.png")
// 窄屏
await page.setViewportSize({ width: 390, height: 780 }); await page.getByRole("button", { name: "打开交付与文件" }).click(); await page.waitForTimeout(250)
await shot(page, "17-delivery-narrow.png")
check("窄屏无横向滚动", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
