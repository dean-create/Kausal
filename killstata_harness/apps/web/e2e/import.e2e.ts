// 创建项目（打开本地文件夹）：侧栏“创建项目”→ 切至“打开本地文件夹”→ 浏览目录 → 一键绑定为只读项目工作目录（不预读 Excel、不阻塞输入框、画布数据栏可按需查看）；禁区拒绝、原文件不变。
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { check, finish, launchApp } from "./lib"

const src = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-e2e-src-")))
mkdirSync(path.join(src, "面板数据"))
writeFileSync(path.join(src, "面板数据", "panel.csv"), "id,y\n1,2\n")
writeFileSync(path.join(src, "面板数据", "survey.xlsx"), "not-parsed-on-open")
writeFileSync(path.join(src, "面板数据", "说明.docx"), "x")
writeFileSync(path.join(src, "面板数据", "notes.exe"), "x")
const app = await launchApp({}); const { page } = app
const dlg = () => page.getByRole("dialog", { name: "创建项目" })
const before = statSync(path.join(src, "面板数据", "panel.csv")).mtimeMs
try {
  await page.getByRole("button", { name: "新建项目", exact: true }).click(); await dlg().waitFor()
  await dlg().getByRole("button", { name: "添加源文件夹", exact: true }).click()
  check("对话框说明设为只读工作目录、不预先读取", (await dlg().innerText()).includes("打开时不预先读取文件"))
  const path_ = page.getByLabel(/^当前目录/)
  await path_.waitFor()
  check("打开时显示主目录", ((await path_.inputValue()) || "").startsWith("/"))
  await path_.fill(src); await path_.press("Enter"); await dlg().getByRole("button", { name: /面板数据/ }).waitFor()
  await dlg().getByRole("button", { name: /面板数据/ }).click(); await dlg().getByText("panel.csv").waitFor()
  const txt = await dlg().innerText()
  check("列出支持的数据与参考文件（含 .xlsx/.docx，不列 .exe）", txt.includes("panel.csv") && txt.includes("survey.xlsx") && txt.includes("说明.docx") && !txt.includes("notes.exe"), txt)
  check("显示当前目录含 3 个数据/参考文件", txt.includes("当前目录含 3 个数据/参考文件"))
  await dlg().getByRole("button", { name: "上一级" }).click(); await dlg().getByRole("button", { name: /面板数据/ }).waitFor(); check("上一级回到上层目录", true)
  // 禁区：直接输入 /etc
  await path_.fill("/etc"); await path_.press("Enter"); await dlg().getByRole("alert").waitFor()
  check("禁区（/etc）显示不能浏览", (await dlg().getByRole("alert").innerText()).includes("不能浏览"))
  check("禁区报错时创建按钮禁用", await dlg().getByRole("button", { name: "创建项目", exact: true }).isDisabled())
  await path_.fill(path.join(src, "面板数据")); await path_.press("Enter"); await dlg().getByText("panel.csv").waitFor()
  await dlg().getByRole("button", { name: "创建项目", exact: true }).click(); await dlg().waitFor({ state: "detached" })
  await page.getByRole("button", { name: "面板数据", exact: true }).first().waitFor()
  // 关键不变量：打开含 .xlsx 的文件夹后，不弹出读取确认弹窗、输入框顶部不堆砌文件标签、可直接输入发送
  await page.waitForTimeout(300)
  check("打开含 Excel 目录不自动弹出读取确认对话框", (await page.getByRole("dialog").count()) === 0)
  check("输入框不堆砌工作目录文件标签", (await page.getByRole("button", { name: "移除数据：survey.xlsx" }).count()) === 0)
  const composer = page.getByLabel("研究问题")
  await composer.fill("先看看工作目录里有哪些文件")
  check("打开含 Excel 目录后发送按钮立即可用", !(await page.getByRole("button", { name: "发送", exact: true }).isDisabled()))
  await composer.fill("")
  // 右侧画布「数据」页签按元数据展示项目工作目录（只读）
  await page.getByRole("button", { name: "打开交付与文件" }).click()
  await page.getByText("项目工作目录（只读）").waitFor()
  await page.getByText("survey.xlsx").first().waitFor()
  check("画布数据页展示只读项目工作目录及文件清单", true)
  check("原文件内容和修改时间不变", readFileSync(path.join(src, "面板数据", "panel.csv"), "utf8") === "id,y\n1,2\n" && statSync(path.join(src, "面板数据", "panel.csv")).mtimeMs === before)
  // Esc 关闭后焦点回到“创建项目”按钮
  await page.getByRole("button", { name: "新建项目", exact: true }).click(); await dlg().waitFor()
  await page.keyboard.press("Escape"); await dlg().waitFor({ state: "detached" })
  check("Esc 关闭后焦点回到“新建项目”按钮", await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "新建项目"))
  // 浏览 /etc 被拒绝是这个测试故意触发的：浏览器会为 403 记一条资源错误，恰好一条；其余都不应该有
  const forbidden = app.errors.filter((e) => /status of 403/.test(e))
  check("页面无脚本错误（只有故意触发的那一次 403）", forbidden.length === 1 && app.errors.length === 1, app.errors.join(" | "))
} finally { await app.close(); rmSync(src, { recursive: true, force: true }) }
finish()
