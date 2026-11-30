// 左栏的行为：搜索（图标展开、过滤、清除、Esc、⌘K）、没有匹配、视图选项三段菜单、⌘B 收起并记住、首页的项目与模式选择、画布全屏与访达入口。
import { check, finish, idle, launchApp, say, send } from "./lib"

process.env.KILLSTATA_NO_OPEN = "1"
const app = await launchApp({}); const { page, script } = app
const nav = page.getByRole("navigation", { name: "研究记录" })
const rows = () => nav.locator("button[aria-current]").count()
const topics = ["检查面板结构", "基准回归口径", "政策评估趋势"]
for (const q of topics) { script.push(say("好的")); await send(page, q); await idle(page); await page.getByRole("button", { name: "新建研究" }).click(); await page.waitForTimeout(250) }
check("三个研究都在列表里", (await rows()) === 3)

// 输入框：没超过最大高度不出滚动条，超过了才出现
const box = page.getByLabel("研究问题")
check("输入框一开始没有滚动条", await box.evaluate((e) => getComputedStyle(e).overflowY === "hidden" && e.offsetWidth === e.clientWidth))
await box.fill("很长的内容\n".repeat(14)); await page.waitForTimeout(150)
check("内容很多时才出现滚动条", await box.evaluate((e) => getComputedStyle(e).overflowY === "auto" && e.scrollHeight > e.clientHeight))
await box.fill("")

// 搜索
check("搜索框默认收起（只有图标）", (await page.getByPlaceholder("搜索研究").count()) === 0)
await page.getByRole("button", { name: "搜索研究" }).click()
check("点图标展开搜索并聚焦", await page.evaluate(() => document.activeElement?.getAttribute("type") === "search"))
await page.keyboard.type("基准")
check("输入后只剩匹配的研究", (await rows()) === 1 && (await nav.innerText()).includes("基准回归口径"))
await page.keyboard.type("zzz")
check("没有匹配时说明没有匹配的研究", (await nav.innerText()).includes("没有匹配的研究") && (await rows()) === 0)
await page.getByRole("button", { name: "清除搜索" }).click()
check("清除搜索：恢复全部并收起搜索框", (await rows()) === 3 && (await page.getByPlaceholder("搜索研究").count()) === 0)
await page.getByRole("button", { name: "搜索研究" }).click(); await page.keyboard.type("政策"); await page.keyboard.press("Escape")
check("Esc 关闭搜索并恢复列表", (await rows()) === 3 && (await page.getByPlaceholder("搜索研究").count()) === 0)
await page.keyboard.press("ControlOrMeta+k")
check("⌘K 展开搜索并聚焦", await page.evaluate(() => document.activeElement?.getAttribute("type") === "search"))
await page.keyboard.press("Escape")

// 视图选项（分组 / 排序 / 已归档三组菜单）
await page.getByRole("button", { name: "视图选项" }).click(); await page.getByRole("menuitemradio", { name: "只看已归档" }).click()
check("只看已归档且没有已归档：写明没有", (await nav.innerText()).includes("没有已归档的研究") && (await rows()) === 0)
await page.getByRole("button", { name: "视图选项" }).click(); await page.getByRole("menuitemradio", { name: "隐藏已归档" }).click()
check("改回隐藏已归档：列表恢复", (await rows()) === 3)
const projectSection = page.locator("section[aria-label=项目]")
await page.getByRole("button", { name: "视图选项" }).click(); await page.getByRole("menuitemradio", { name: "单列表" }).click()
check("切到“单列表”后不再显示项目分组头", (await projectSection.getByRole("button", { name: "默认项目", exact: true }).count()) === 0 && (await rows()) === 3)
await page.getByRole("button", { name: "视图选项" }).click(); await page.getByRole("menuitemradio", { name: "按项目" }).click()
check("切回“按项目”恢复项目分组头", (await projectSection.getByRole("button", { name: "默认项目", exact: true }).count()) === 1)

// 首页的项目选择与研究模式（单项目时也常驻显示所在项目 + 模式切换）
const singleChip = page.getByRole("button", { name: /^研究所在的项目：/ })
check("单项目时首页输入框上方也常驻显示所在项目", (await singleChip.count()) === 1)
const modeChip = page.getByRole("button", { name: /^研究模式：/ })
await modeChip.click()
await page.getByRole("menuitemradio", { name: /方案模式/ }).click()
check("研究模式可切换为方案模式并同步 Composer 切换键", (await page.getByRole("button", { name: "研究模式：方案模式" }).count()) === 1 && (await page.getByRole("button", { name: "先出方案" }).getAttribute("aria-pressed")) === "true")
await page.getByRole("button", { name: "选择新研究模式" }).click()
await page.getByRole("menuitem", { name: /标准模式/ }).click()
check("方案模式下从侧栏下拉点标准模式应清掉 planMode", (await page.getByRole("button", { name: "研究模式：标准模式" }).count()) === 1 && (await page.getByRole("button", { name: "先出方案" }).getAttribute("aria-pressed")) === "false")
await page.getByRole("button", { name: /^研究模式：/ }).click()
await page.getByRole("menuitemradio", { name: /严格受管/ }).click()
check("切换为严格受管后隐藏先出方案按钮", (await page.getByRole("button", { name: "研究模式：严格受管" }).count()) === 1 && (await page.getByRole("button", { name: "先出方案" }).count()) === 0)
await page.getByRole("button", { name: "选择新研究模式" }).click()
await page.getByRole("menuitem", { name: /标准模式/ }).click()
check("侧栏新建研究下拉菜单可切回标准模式并恢复先出方案按钮", (await page.getByRole("button", { name: "研究模式：标准模式" }).count()) === 1 && (await page.getByRole("button", { name: "先出方案" }).count()) === 1)

await page.getByRole("button", { name: "新建项目", exact: true }).click()
await page.getByRole("dialog", { name: "新建项目" }).waitFor()
await page.getByLabel("名称", { exact: true }).fill("第二个项目"); await page.keyboard.press("Enter")
await page.getByRole("button", { name: "第二个项目", exact: true }).waitFor()
const chip = page.getByRole("button", { name: /^研究所在的项目：/ })
check("新建第二个项目后首页显示当前所在项目", (await chip.count()) === 1)
await chip.click(); check("点开列出项目并标出当前这个，且含 + 新建项目入口", (await page.getByRole("option", { selected: true }).count()) === 1 && (await page.getByRole("button", { name: "新建项目…" }).count()) === 1); await page.keyboard.press("Escape")
await page.getByRole("button", { name: "默认项目", exact: true }).click()
await page.getByRole("button", { name: "基准回归口径", exact: true }).waitFor()

// ⌘B 收起并记住
await page.keyboard.press("ControlOrMeta+b")
check("⌘B 收起研究列表，顶栏出现“展开研究列表”", (await page.getByRole("complementary", { name: "研究列表" }).count()) === 0 && (await page.getByRole("button", { name: "展开研究列表" }).count()) === 1)
await page.reload(); await page.waitForTimeout(600)
check("刷新后仍是收起的", (await page.getByRole("complementary", { name: "研究列表" }).count()) === 0)
await page.getByRole("button", { name: "展开研究列表" }).click()
check("点“展开研究列表”恢复；侧栏里有收起按钮", (await page.getByRole("button", { name: "收起研究列表" }).count()) === 1)

// 右侧画布全屏与访达入口（KILLSTATA_NO_OPEN=1 下后端校验并返回 200，不真弹窗）
await page.getByRole("button", { name: "打开交付与文件" }).click()
await page.getByRole("button", { name: "全屏查看" }).waitFor()
await page.getByRole("button", { name: "全屏查看" }).click()
await page.getByRole("button", { name: "退出全屏" }).waitFor()
check("画布全屏模式可切为退出全屏", (await page.getByRole("button", { name: "退出全屏" }).getAttribute("aria-pressed")) === "true")
await page.getByRole("button", { name: "退出全屏" }).click()
await page.getByRole("button", { name: "全屏查看" }).waitFor()
const revealRes = page.waitForResponse((r) => /\/api\/workspaces\/[^/]+\/reveal$/.test(new URL(r.url()).pathname) && r.request().method() === "POST")
await page.getByRole("button", { name: /在访达中打开|打开文件夹/ }).first().click()
check("画布访达打开入口请求成功（200）", (await revealRes).status() === 200)
await page.getByRole("button", { name: "关闭面板" }).click()

check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
