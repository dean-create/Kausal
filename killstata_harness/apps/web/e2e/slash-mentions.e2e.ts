// Phase 4：输入框 / 斜杠指令与技能胶囊 + @ 文件夹钻取与模糊高亮 E2E
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { check, finish, launchApp } from "./lib"

const srcDir = mkdtempSync(path.join(tmpdir(), "ks-e2e-slash-src-"))
mkdirSync(path.join(srcDir, "panel_2020"), { recursive: true })
writeFileSync(path.join(srcDir, "baseline.csv"), "id,y,x\n1,2,3\n")
writeFileSync(path.join(srcDir, "panel_2020", "firm.csv"), "id,t,y\n1,2020,10\n")
writeFileSync(path.join(srcDir, "ignore.bin"), "binary")

const app = await launchApp({ seedWorkspace: false })
const { page } = app

try {
  // 创建绑定只读本地目录的项目并刷新载入
  const created = await page.evaluate(async (dir) => {
    const res = await fetch("/api/workspaces/from-local-dir", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "目录项目", path: dir }),
    })
    return { status: res.status, body: await res.json() }
  }, srcDir)
  check("创建绑定本地工作目录的项目成功", created.status === 201 || created.status === 200, JSON.stringify(created))

  await page.reload()
  await page.getByLabel("研究问题").waitFor()

  const input = page.getByLabel("研究问题")

  // 1. / 菜单展示 常用指令（无 /delete）与 技能 分组
  await input.click()
  await input.fill("/")
  const slashMenu = page.getByRole("listbox", { name: "斜杠指令与技能" })
  await slashMenu.waitFor()
  const slashText = await slashMenu.innerText()
  check("斜杠菜单展示 常用指令 与 技能 两个分组", slashText.includes("常用指令") && slashText.includes("技能"))
  check("常用指令不含 /delete 且包含 /plan、/grill-me、/compact、/skills、/mcp", !slashText.includes("/delete") && slashText.includes("/plan") && slashText.includes("/grill-me") && slashText.includes("/compact") && slashText.includes("/skills") && slashText.includes("/mcp"))

  // 首页空状态（无 threadId）点击 /grill-me 行内插入 `/grill-me `，不弹悬浮胶囊
  const grillOption = slashMenu.getByRole("option", { name: /\/grill-me/ }).first()
  await grillOption.waitFor()
  await grillOption.click()
  await slashMenu.waitFor({ state: "detached" })
  check("首页空状态点击 /grill-me 行内插入 /grill-me 且不弹悬浮胶囊", (await input.inputValue()) === "/grill-me " && (await page.getByRole("button", { name: "移除技能：grill-me" }).count()) === 0, await input.inputValue())

  // 选择 /did 行内插入 `/did `
  await input.fill("/did")
  const didOption = slashMenu.getByRole("option", { name: /\/did/ }).first()
  await didOption.waitFor()
  await didOption.click()
  await slashMenu.waitFor({ state: "detached" })
  check("选择 /did 后行内插入 /did ", (await input.inputValue()) === "/did ", await input.inputValue())

  // 选择 /model 仅行内插入 `/model ` 不立即跳页，按 Enter 发送后才打开模型设置
  await input.fill("/model")
  const modelOption = slashMenu.getByRole("option", { name: /\/model/ }).first()
  await modelOption.waitFor()
  await modelOption.click()
  await slashMenu.waitFor({ state: "detached" })
  check("选择 /model 仅行内插入 /model 不提前打开设置", (await input.inputValue()) === "/model " && (await page.getByRole("dialog", { name: "模型设置" }).count()) === 0, await input.inputValue())
  await input.press("Enter")
  const settingsDlg = page.getByRole("dialog", { name: "模型设置" })
  await settingsDlg.waitFor()
  check("按 Enter 发送 /model 后打开模型设置并清空输入框", (await input.inputValue()) === "")
  await page.keyboard.press("Escape")
  await settingsDlg.waitFor({ state: "detached" })

  // 2. @ 菜单展示文件夹（sourceDirs）与受支持文件（IMPORT_EXTS），过滤不支持扩展名，并高亮匹配字符
  await input.fill("@")
  const mentionMenu = page.getByRole("listbox", { name: "引用项目文件" })
  await mentionMenu.waitFor()
  const mentionAllText = await mentionMenu.innerText()
  check("@ 菜单展示文件夹 panel_2020/ 与受支持数据文件 baseline.csv，过滤 ignore.bin",
    mentionAllText.includes("panel_2020/")
    && mentionAllText.includes("baseline.csv")
    && !mentionAllText.includes("ignore.bin"),
    mentionAllText)

  await input.fill("@panel")
  const highlighted = mentionMenu.locator("mark")
  await highlighted.first().waitFor()
  check("@ 模糊匹配使用 <mark> 高亮匹配字符", (await highlighted.first().innerText()).toLowerCase() === "panel")

  // Tab 在文件夹行原地钻取 @panel_2020/
  await page.keyboard.press("Tab")
  check("文件夹行按 Tab 原地钻取为 @panel_2020/", (await input.inputValue()) === "@panel_2020/", await input.inputValue())
  check("钻取后菜单展示子目录内文件 firm.csv", (await mentionMenu.innerText()).includes("firm.csv"))

  // 重新输入 @panel 后按 Enter 插入带尾空格的文件夹引用
  await input.fill("@panel")
  await mentionMenu.waitFor()
  await page.keyboard.press("Enter")
  await mentionMenu.waitFor({ state: "detached" })
  check("文件夹行按 Enter 插入 @panel_2020/ 引用", (await input.inputValue()) === "@panel_2020/ ", JSON.stringify(await input.inputValue()))

  check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
} finally {
  await app.close()
  rmSync(srcDir, { recursive: true, force: true })
}
finish()
