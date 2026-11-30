// H2：交付闸门（真实浏览器 + 真实 Codex Stop Hook）。未交付的估计结果被标出；已交付、普通问答不被标。
import { readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { call, check, finish, idle, launchApp, say, send, shot } from "./lib"
const app = await launchApp(); const { page, script, bodies } = app
const RESULT = "回归结果：\n\n| 变量 | 系数 | 标准误 |\n|---|---:|---:|\n| 核心 | 0.123 | 0.045 |\n"
const WARN = "没有走“交付”流程"
const warnCount = () => page.getByText(WARN).count()
const forcedCount = () => bodies.filter((b) => JSON.stringify(b.messages).includes("没有成功调用 research_deliver")).length

// 1) 出结果但不交付：被要求继续一次，两次都不交付 → 回答下方出现警告（只一条）
script.push(say(RESULT), say(RESULT + "\n（没有交付）"))
const n = bodies.length; await send(page, "做个回归"); await idle(page, 60000); await page.getByText(WARN).waitFor({ timeout: 15000 })
check("两次都没交付：模型被要求继续恰好一次", bodies.length - n === 2 && forcedCount() === 1, `${bodies.length - n} 次请求`)
check("回答下方出现“未交付”警告，且只有一条", await warnCount() === 1)
await shot(page, "h2-undelivered.png")
await page.reload(); await page.getByText(WARN).waitFor({ timeout: 15000 }); check("刷新后警告仍在", await warnCount() === 1)

// 2) 普通问答：不触发
script.push(say("固定效应用来控制不随时间变化的个体差异。")); const n2 = bodies.length
await send(page, "什么是固定效应？"); await idle(page); check("普通问答不触发闸门，也没有新增警告", bodies.length - n2 === 1 && await warnCount() === 1)

// 3) 先交付再给结果表：不触发
const wsDir = path.join(process.env.KILLSTATA_DATA_DIR!, "workspaces", readdirSync(path.join(process.env.KILLSTATA_DATA_DIR!, "workspaces"))[0]!)
writeFileSync(path.join(wsDir, "outputs", "report.md"), "# 报告\n")
script.push(call("research_deliver", { title: "界面演示", summary: "合成数据", files: ["report.md"] }), say(RESULT)); const n3 = bodies.length
await send(page, "交付并总结"); await idle(page, 120000); await page.getByText("界面演示").first().waitFor({ timeout: 60000 })
check("已交付后给出结果表：不被拦截，也不新增警告", bodies.length - n3 === 2 && await warnCount() === 1)
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
