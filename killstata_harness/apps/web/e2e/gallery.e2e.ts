// 状态画廊（?ks-gallery=1）：每个部件的每种状态一次看全。检查：全部区块渲染、axe 无严重问题（含所有状态的对比度）、
// 各宽度与 200% 缩放下没有横向滚动、减少动画生效、内部路径不出现、视觉回归（与基准图逐区块比对）。
// 更新基准图：UPDATE_BASELINE=1 bun apps/web/e2e/gallery.e2e.ts（改了界面、确认新样子是对的再更新，并看一眼 git diff 里的图）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { check, finish, launchApp } from "./lib"

const dark = process.env.E2E_DARK === "1"; const theme = dark ? "dark" : "light"
const SECTIONS = [
  "用户与回答",
  "过程步骤",
  "提问与审批",
  "方案",
  "模型结果卡",
  "结果对比与系数图",
  "提示与标记",
  "数据画像",
  "数据字典",
  "交付卡片",
  "研究体检与门禁",
  "AR-F置信集",
  "排错日志视图",
]
const VISUAL = path.join(import.meta.dir, "fixtures/visual"); const UPDATE = process.env.UPDATE_BASELINE === "1"
const axeFile = path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js")
const LEAK = /\/Users\/|\/private\/|\.killstata-harness|\.kausal(?:-app)?|workspaces\/[0-9a-f]{8}-|\/var\/folders/

const app = await launchApp({ dark, bypassCSP: true }); const { page, ctx } = app // axe 要注入脚本，和其他审计测试一样绕过 CSP
await page.emulateMedia({ reducedMotion: "reduce" }) // 动画静止，截图才稳定；同时验证 prefers-reduced-motion 真的生效
const origin = new URL(page.url()).origin
const open = async (w: number, h = 900) => { await page.setViewportSize({ width: w, height: h }); await page.goto(`${origin}/?ks-gallery=1`); await page.locator("main[aria-label=状态画廊]").waitFor(); await page.waitForTimeout(300) }

/** 用浏览器自己的 canvas 比较两张 PNG：不引入图像库。返回差异像素占比（尺寸不同视为完全不同）。 */
async function diffRatio(a: Buffer, b: Buffer): Promise<number> {
  const p = await ctx.newPage()
  try {
    return await p.evaluate(async ([x, y]) => {
      const load = (b64: string) => new Promise<HTMLImageElement>((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = "data:image/png;base64," + b64 })
      const [ia, ib] = await Promise.all([load(x!), load(y!)]); if (ia.width !== ib.width || ia.height !== ib.height) return 1
      const px = (i: HTMLImageElement) => { const c = document.createElement("canvas"); c.width = i.width; c.height = i.height; const g = c.getContext("2d")!; g.drawImage(i, 0, 0); return g.getImageData(0, 0, i.width, i.height).data }
      const da = px(ia), db = px(ib); let bad = 0
      for (let k = 0; k < da.length; k += 4) if (Math.abs(da[k]! - db[k]!) + Math.abs(da[k + 1]! - db[k + 1]!) + Math.abs(da[k + 2]! - db[k + 2]!) > 24) bad++
      return bad / (da.length / 4)
    }, [a.toString("base64"), b.toString("base64")] as const)
  } finally { await p.close() }
}
async function visual(name: string, shot: Buffer) {
  const file = path.join(VISUAL, `${theme}-${name}.png`)
  if (UPDATE || !existsSync(file)) { mkdirSync(VISUAL, { recursive: true }); writeFileSync(file, shot); check(`视觉基准已${UPDATE ? "更新" : "新建"}：${name}`, true); return }
  const r = await diffRatio(readFileSync(file), shot)
  check(`视觉回归：${name}（差异 ${(r * 100).toFixed(2)}%，上限 0.30%）`, r <= 0.003, `与基准图差异 ${(r * 100).toFixed(2)}%`)
}

await open(1360)
for (const s of SECTIONS) check(`区块已渲染：${s}`, (await page.locator(`section[aria-label="${s}"]`).count()) === 1)
// 显示规则（展开前检查，展开后预览就不显示了）：思考折叠行只显示一行预览，去掉粗体标记；流式时是最近写完的那段的首行；过程组标题按类别写
{
  const sec = page.locator('section[aria-label="过程步骤"]'); const t = await sec.innerText()
  check("流式思考折叠行：预览是最近写完的段落首行", t.includes("Planning the regression") && !t.includes("Looking at the data"), t.slice(0, 300))
  check("思考预览去掉了粗体标记，原文（带标记）要展开才看得到", !/\*\*/.test(t))
  await sec.getByRole("button", { name: /^查看了文件、运行了程序、整理了文件等/ }).click()
  const t2 = await sec.innerText()
  check("已完成思考的预览取首行（展开过程组后）", t2.includes("Check the inputs first") && !t2.includes("The inputs folder is empty, so there is no data") && !/\*\*/.test(t2.split("整理了文件等")[1]?.split("\n").slice(0, 6).join("\n") ?? "**"), t2.slice(0, 500))
  check("过程组标题按类别写（最多三类，更多加“等”）", t.includes("查看了文件、运行了程序、整理了文件等") && t.includes("执行了命令、查看了文件") && t.includes("运行了程序"), t.slice(0, 600))
}
// 过程步骤默认收起：全部展开，让展开后的内容也进入检查
for (let round = 0; round < 10; round++) { const closed = page.locator('main button[aria-expanded="false"]'); const n = await closed.count(); if (!n) break; for (let i = 0; i < n; i++) await closed.nth(0).click({ timeout: 2000 }).catch(() => {}) }
await page.waitForTimeout(200)
const text = await page.locator("main").innerText()
check("展开所有步骤后，画廊文字里没有内部路径、工作区 ID（命令、输出、回溯里的路径都被改写）", !LEAK.test(text), text.match(LEAK)?.[0])
{ const missing = ["输入目录", "输出目录", "技能目录", "运行环境"].filter((w) => !text.includes(w)); check("路径被改写成用户的说法", missing.length === 0, "缺少：" + missing.join("、")) }
check("减少动画生效：转圈图标没有动画", await page.evaluate(() => [...document.querySelectorAll(".spin, .pulse-dot, .rise")].every((e) => getComputedStyle(e).animationName === "none")))

// axe：整页（所有状态）
await page.addScriptTag({ path: axeFile })
const violations = await page.evaluate(async () => { const r = await (window as any).axe.run(document, { resultTypes: ["violations"] }); return r.violations.filter((v: any) => v.impact === "serious" || v.impact === "critical").map((v: any) => `${v.id}: ${v.nodes.slice(0, 3).map((n: any) => n.target.join(" ")).join(" | ")}`) })
check(`axe 无严重问题：所有状态${dark ? "（深色）" : ""}`, violations.length === 0, violations.join("\n"))

// 视觉回归：宽屏逐区块
for (const s of SECTIONS) await visual(`1360-${s}`, await page.locator(`section[aria-label="${s}"]`).screenshot())

// 各宽度与 200% 缩放（680px ≈ 1360px 放大到 200%）：不能有横向滚动
for (const w of [375, 680, 768, 1360, 1920]) {
  await open(w); const over = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }))
  check(`${w}px${w === 680 ? "（相当于 200% 缩放）" : ""}：页面没有横向滚动`, over.sw <= over.cw, `scrollWidth ${over.sw} > ${over.cw}`)
}
await open(375); await visual("375-整页", await page.screenshot({ fullPage: true }))
check("页面没有脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
