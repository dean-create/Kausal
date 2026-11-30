// G5：研究记录与多项目树管理（Web）。
import { ask, check, finish, idle, launchApp, say, send } from "./lib"
const app = await launchApp(); const { page, script } = app
const side = page.locator("nav[aria-label=研究记录]")

script.push(say("回答一")); await send(page, "第一个研究问题"); await idle(page)
await side.getByRole("button", { name: /第一个研究问题/ }).first().waitFor()
// 改名
await page.locator("nav[aria-label=研究记录] >> text=第一个研究问题").first().hover()
await page.getByRole("button", { name: /^重命名：/ }).first().click()
await page.getByRole("dialog", { name: "重命名研究" }).waitFor()
check("重命名对话框聚焦输入框", await page.getByLabel("名称").evaluate((e) => e === document.activeElement))
await page.getByLabel("名称").fill("固定效应基准"); await page.keyboard.press("Enter")
await side.getByRole("button", { name: "固定效应基准", exact: true }).waitFor(); check("研究改名后列表更新", true)
// 空名称不可提交；Esc 关闭
await page.getByRole("button", { name: /^重命名：/ }).first().click(); await page.getByLabel("名称").fill("   ")
check("空名称时确认按钮不可用", await page.getByRole("button", { name: "保存" }).isDisabled()); await page.keyboard.press("Escape")
check("Esc 关闭对话框", await page.getByRole("dialog").count() === 0)
// 归档与恢复
await page.getByRole("button", { name: /^归档：/ }).first().click()
await side.getByRole("button", { name: "固定效应基准", exact: true }).waitFor({ state: "detached" }); check("归档后从列表移到“已归档”（默认隐藏）", true)
await page.getByRole("button", { name: "视图选项" }).click(); await page.getByRole("menuitemradio", { name: "显示已归档" }).click(); await page.getByText("已归档 1", { exact: true }).waitFor()
await page.getByRole("button", { name: /^恢复：/ }).click()
await side.getByRole("button", { name: "固定效应基准", exact: true }).waitFor(); check("恢复后回到列表", true)

// 项目树：默认名改为“默认项目”，支持重命名与平铺多项目
const projectSection = page.locator("section[aria-label=项目]")
await projectSection.getByRole("button", { name: "默认项目", exact: true }).waitFor()
check("首次默认工作区名为“默认项目”（不再误导为“我的研究”）", await projectSection.getByRole("button", { name: "我的研究", exact: true }).count() === 0)
await page.getByRole("button", { name: "项目操作：默认项目", exact: true }).click()
await page.getByRole("menuitem", { name: "重命名项目" }).click()
await page.getByLabel("名称").fill("绿色金融项目"); await page.keyboard.press("Enter")
await projectSection.getByRole("button", { name: "绿色金融项目", exact: true }).waitFor(); check("项目重命名", true)

// 新建第二个项目：两个项目直接在树中平铺可见
await page.getByRole("button", { name: "新建项目", exact: true }).click()
await page.getByRole("dialog", { name: "新建项目" }).waitFor()
await page.getByLabel("名称").fill("能源转型项目"); await page.keyboard.press("Enter")
await projectSection.locator('button[aria-current="true"]', { hasText: "能源转型项目" }).waitFor()
check("多项目直接平铺在侧栏树中", await projectSection.getByRole("button", { name: "绿色金融项目", exact: true }).isVisible() && await projectSection.getByRole("button", { name: "能源转型项目", exact: true }).isVisible())

// 在非当前项目旁直接点 + 新建研究：自动切换项目并进入新研究空白页
await projectSection.getByRole("button", { name: "绿色金融项目", exact: true }).hover()
await page.getByRole("button", { name: "在「绿色金融项目」中添加研究", exact: true }).click()
await projectSection.locator('button[aria-current="true"]', { hasText: "绿色金融项目" }).waitFor()
await page.getByText("今天研究什么？", { exact: true }).waitFor()
await side.getByRole("button", { name: "固定效应基准", exact: true }).waitFor()
check("点击非当前项目旁的 + 直接在该项目下新建研究", true)

// 对抗：项目内有运行中/待决定研究时删除，弹窗应保留并显示 409 错误，不能静默关窗
script.push(ask("确认模型设定？", ["选项A", "选项B"]))
await send(page, "触发待决定"); await page.waitForSelector("text=确认模型设定")
await page.getByRole("button", { name: "项目操作：绿色金融项目", exact: true }).click()
await page.getByRole("menuitem", { name: "删除项目" }).click()
const deleteDlg = page.getByRole("dialog", { name: /删除项目/ })
await deleteDlg.waitFor()
await deleteDlg.getByRole("button", { name: "移到回收站" }).click()
await deleteDlg.getByRole("alert").waitFor()
check("有运行中/待决定研究时删除被拒绝：弹窗保持打开并内联报错", await deleteDlg.isVisible() && (await deleteDlg.getByRole("alert").innerText()).includes("请先停止"))
await deleteDlg.getByRole("button", { name: "取消", exact: true }).click()
await page.locator("main").getByRole("button", { name: "取消", exact: true }).click()
await idle(page)

// 删除项目：先取消再确认，自动切到剩余项目
await page.getByRole("button", { name: "项目操作：绿色金融项目", exact: true }).click()
await page.getByRole("menuitem", { name: "删除项目" }).click()
await deleteDlg.waitFor()
check("删除前有说明且危险按钮", (await deleteDlg.innerText()).includes("trash"))
await deleteDlg.getByRole("button", { name: "取消", exact: true }).click()
check("取消后项目仍在", await projectSection.getByRole("button", { name: "绿色金融项目", exact: true }).isVisible())
await page.getByRole("button", { name: "项目操作：绿色金融项目", exact: true }).click()
await page.getByRole("menuitem", { name: "删除项目" }).click()
await deleteDlg.getByRole("button", { name: "移到回收站" }).click()
await projectSection.locator('button[aria-current="true"]', { hasText: "能源转型项目" }).waitFor()
check("删除后切换到剩余项目，旧项目消失", await projectSection.getByRole("button", { name: "绿色金融项目", exact: true }).count() === 0)

// 删除最后一个项目：进入 0 项目空态（不复活“我的研究”或“默认项目”），可从空态新建
await page.getByRole("button", { name: "项目操作：能源转型项目", exact: true }).click()
await page.getByRole("menuitem", { name: "删除项目" }).click()
await deleteDlg.getByRole("button", { name: "移到回收站" }).click()
await page.getByText("还没有研究项目", { exact: true }).waitFor()
check("删除最后一个项目后进入 0 项目空态，不自动复活默认项目", await page.getByText("暂无项目", { exact: true }).isVisible() && await projectSection.getByRole("button", { name: "默认项目", exact: true }).count() === 0 && await projectSection.getByRole("button", { name: "我的研究", exact: true }).count() === 0)
await page.locator("main").getByRole("button", { name: "新建项目", exact: true }).click()
await page.getByRole("dialog", { name: "新建项目" }).waitFor()
await page.getByLabel("名称").fill("重新开始"); await page.keyboard.press("Enter")
await page.getByText("今天研究什么？", { exact: true }).waitFor()
await projectSection.locator('button[aria-current="true"]', { hasText: "重新开始" }).waitFor()
check("0 项目空态可直接新建项目恢复研究", true)

// 故意触发的那一次 409 会记一条控制台资源错误；其他意外错误必须为 0
const unexpected = app.errors.filter((e) => !/status of 409/.test(e))
check("页面无意外脚本错误（仅预期的那 1 次 409）", unexpected.length === 0 && app.errors.length - unexpected.length === 1, app.errors.join(" | "))
await app.close(); finish()
