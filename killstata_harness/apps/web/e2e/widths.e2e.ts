// 整个应用在各宽度（375/680≈200% 缩放/768/1280/1920）下：用真实录像（plan-mode：有思考、命令、方案）回放后逐档检查。
import { check, finish, launchApp } from "./lib"
import { expandAll, feed, loadSession, prepare } from "./replay-lib"

const dark = process.env.E2E_DARK === "1"
const app = await launchApp({ dark }); const { page } = app
const s = loadSession("plan-mode"); const thread = await prepare(page); await feed(page, s, thread); await page.waitForTimeout(400); await expandAll(page)
for (const [w, h, note] of [[375, 740, "手机"], [680, 430, "≈200% 缩放"], [768, 900, "平板竖屏"], [1280, 800, "笔记本"], [1920, 1080, "大屏"]] as const) {
  await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(250)
  const m = await page.evaluate(() => {
    const box = document.querySelector("textarea")?.getBoundingClientRect(); const log = document.querySelector("[role=log]")?.getBoundingClientRect()
    return { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, ih: window.innerHeight, box: box && { top: box.top, bottom: box.bottom, left: box.left, right: box.right }, log: log && { left: log.left, right: log.right },
      wide: [...document.querySelectorAll<HTMLElement>("main *")].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX === "visible" && e.getBoundingClientRect().right > document.documentElement.clientWidth + 1).length }
  })
  check(`${w}px ${note}：页面没有横向滚动`, m.sw <= m.cw, `scrollWidth ${m.sw} > ${m.cw}`)
  check(`${w}px ${note}：输入框完整在视口内`, !!m.box && m.box.top >= 0 && m.box.bottom <= m.ih && m.box.left >= 0 && m.box.right <= m.cw, JSON.stringify(m.box))
  check(`${w}px ${note}：对话栏没有超出屏幕`, !!m.log && m.log.left >= 0 && m.log.right <= m.cw + 1, JSON.stringify(m.log))
  check(`${w}px ${note}：没有元素溢出屏幕右侧`, m.wide === 0, `${m.wide} 个`)
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/widths-${w}${dark ? "-dark" : ""}.png` })
}
check("页面没有脚本错误", app.errors.filter((e) => !/status of 500/.test(e)).length === 0, app.errors.join(" | "))
await app.close(); finish()
