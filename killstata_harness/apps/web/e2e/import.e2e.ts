// 从本机导入数据：侧栏“从本机导入数据”→ 浏览目录 → 勾选文件 → 复制进当前工作区的输入目录；禁区、同名、原文件不变。
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { check, finish, launchApp } from "./lib"

const src = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-e2e-src-")))
mkdirSync(path.join(src, "面板数据")); writeFileSync(path.join(src, "面板数据", "panel.csv"), "id,y\n1,2\n"); writeFileSync(path.join(src, "面板数据", "city.csv"), "c\n1\n"); writeFileSync(path.join(src, "面板数据", "说明.docx"), "x")
const app = await launchApp({}); const { page } = app
const dlg = () => page.getByRole("dialog", { name: "从本机导入数据" })
const before = statSync(path.join(src, "面板数据", "panel.csv")).mtimeMs
try {
  await page.getByRole("button", { name: "从本机导入数据" }).click(); await dlg().waitFor()
  check("对话框说明文件会复制、原文件不改动", (await dlg().innerText()).includes("原文件不会被改动"))
  const path_ = page.getByLabel(/^当前目录/)
  check("打开时显示主目录", ((await path_.inputValue()) || "").startsWith("/"))
  await path_.fill(src); await path_.press("Enter"); await dlg().getByRole("button", { name: /面板数据/ }).waitFor()
  await dlg().getByRole("button", { name: /面板数据/ }).click(); await dlg().getByRole("checkbox", { name: "选择 panel.csv" }).waitFor()
  const names = await dlg().getByRole("checkbox").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")))
  check("只列数据文件（不列 .docx）", names.join(",") === "选择 city.csv,选择 panel.csv", names.join(","))
  check("没选文件时“导入”不可用", await dlg().getByRole("button", { name: "导入", exact: true }).isDisabled())
  await dlg().getByRole("button", { name: "上一级" }).click(); await dlg().getByRole("button", { name: /面板数据/ }).waitFor(); check("上一级回到上层目录", true)
  // 禁区：直接输入我们自己的数据目录
  await path_.fill("/etc"); await path_.press("Enter"); await dlg().getByRole("alert").waitFor()
  check("禁区（/etc）显示不能浏览", (await dlg().getByRole("alert").innerText()).includes("不能浏览"))
  await path_.fill(path.join(src, "面板数据")); await path_.press("Enter"); await dlg().getByRole("checkbox", { name: "选择 panel.csv" }).waitFor()
  await dlg().getByRole("checkbox", { name: "选择 panel.csv" }).check(); await dlg().getByRole("checkbox", { name: "选择 city.csv" }).check()
  check("显示已选 2 个文件", (await dlg().innerText()).includes("已选 2 个文件"))
  await dlg().getByRole("button", { name: "导入", exact: true }).click(); await dlg().waitFor({ state: "detached" })
  await page.getByText("panel.csv").first().waitFor(); check("导入后文件出现在输入框上方的数据文件里", true)
  check("原文件内容和修改时间不变", readFileSync(path.join(src, "面板数据", "panel.csv"), "utf8") === "id,y\n1,2\n" && statSync(path.join(src, "面板数据", "panel.csv")).mtimeMs === before)
  // 再导入同一个文件：失败并说明原因，对话框留着
  await page.getByRole("button", { name: "从本机导入数据" }).click(); await dlg().waitFor()
  await path_.fill(path.join(src, "面板数据")); await path_.press("Enter"); await dlg().getByRole("checkbox", { name: "选择 panel.csv" }).check()
  await dlg().getByRole("button", { name: "导入", exact: true }).click(); await dlg().getByRole("alert").waitFor()
  check("同名文件：显示“没有导入”和原因，对话框保留", (await dlg().getByRole("alert").innerText()).includes("同名文件已存在"))
  await page.keyboard.press("Escape"); await dlg().waitFor({ state: "detached" })
  check("Esc 关闭后焦点回到“从本机导入数据”按钮", await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "从本机导入数据"))
  // 浏览 /etc 被拒绝是这个测试故意触发的：浏览器会为 403 记一条资源错误，恰好一条；其余都不应该有
  const forbidden = app.errors.filter((e) => /status of 403/.test(e))
  check("页面无脚本错误（只有故意触发的那一次 403）", forbidden.length === 1 && app.errors.length === 1, app.errors.join(" | "))
} finally { await app.close(); rmSync(src, { recursive: true, force: true }) }
finish()
