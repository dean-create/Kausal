// 生成图标文件（favicon、apple-touch-icon、logo-96）：黑底圆角方块 + 浅色 Kausal 几何徽标。
// 界面里的标志不用这些图片：Logo 组件直接画同一份矢量路径（src/logo-art.ts，跟着文字颜色，深浅色都合适）。
// 用法：bun apps/web/scripts/make-logo.ts（需要 Chromium，只用来把 SVG 画成 PNG）。
import path from "node:path"
import { chromium } from "playwright-core"
import { chromePath } from "../../gateway/src/env"
import { logoPath } from "../src/logo-art"

const OUT = path.resolve(import.meta.dir, "../public")
const TILE = "#111113", INK = "#f4f4f6"
/** scale 倍放大的 Kausal 几何徽标，居中放在 size×size 的方块里。 */
const icon = (size: number, scale: number, rounded: boolean) => {
  const pad = (size - 24 * scale) / 2
  const r = rounded ? ` rx="${Math.round(size * 0.22)}"` : ""
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect width="${size}" height="${size}" fill="${TILE}"${r}/><g transform="translate(${pad} ${pad}) scale(${scale})"><path fill="${INK}" d="${logoPath()}"/></g></svg>`
}
const browser = await chromium.launch({ executablePath: chromePath()!, headless: true })
async function png(file: string, size: number, scale: number, rounded: boolean) {
  const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 })
  await page.setContent(`<body style="margin:0;background:transparent">${icon(size, scale, rounded)}</body>`)
  await page.screenshot({ path: path.join(OUT, file), omitBackground: true }); await page.close()
}
await png("logo-96.png", 96, 3, true)             // 3 倍：72，四周各 12
await png("favicon.png", 64, 2, true)             // 2 倍：48，四周各 8
await png("apple-touch-icon.png", 180, 6, false)  // 6 倍：144，铺满，圆角交给系统
await browser.close()
console.log("已生成：logo-96.png、favicon.png、apple-touch-icon.png")
