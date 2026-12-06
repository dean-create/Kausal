// 生成图标文件（favicon、apple-touch-icon、logo-96）：黑底圆角方块 + 浅色像素鲨鱼标志。
// 界面里的标志不用这些图片：Logo 组件直接画同一份矢量路径（src/logo-art.ts，跟着文字颜色，深浅色都合适）。
// 用法：bun apps/web/scripts/make-logo.ts（需要 Chromium，只用来把 SVG 画成 PNG）。
import { writeFileSync } from "node:fs"
import path from "node:path"
import { chromium } from "playwright-core"
import { chromePath } from "../../gateway/src/env"
import { logoPath } from "../src/logo-art"

const OUT = path.resolve(import.meta.dir, "../public")
const TILE = "#111113", INK = "#f4f4f6"
/** scale 倍放大的像素鲨鱼标志，居中放在 size×size 的方块里。 */
const icon = (size: number, scale: number, rounded: boolean) => {
  const pad = (size - 24 * scale) / 2
  const r = rounded ? ` rx="${Math.round(size * 0.22)}"` : ""
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect width="${size}" height="${size}" fill="${TILE}"${r}/><g transform="translate(${pad} ${pad}) scale(${scale})"><path fill="${INK}" d="${logoPath()}"/></g></svg>`
}
const iconScaled = (size: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64"><rect width="64" height="64" fill="${TILE}" rx="14"/><g transform="translate(8 8) scale(2)"><path fill="${INK}" d="${logoPath()}"/></g></svg>`
const maskSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#000" d="${logoPath()}"/></svg>`
const browser = await chromium.launch({ executablePath: chromePath()!, headless: true })
async function renderPngBuffer(size: number, svg: string): Promise<Buffer> {
  const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 })
  await page.setContent(`<body style="margin:0;background:transparent">${svg}</body>`)
  const buf = await page.screenshot({ omitBackground: true })
  await page.close()
  return Buffer.from(buf)
}
async function png(file: string, size: number, scale: number, rounded: boolean) {
  const buf = await renderPngBuffer(size, icon(size, scale, rounded))
  writeFileSync(path.join(OUT, file), buf)
}
function buildIco(frames: Array<{ size: number; png: Buffer }>): Buffer {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(frames.length, 4)
  const entries: Buffer[] = []
  let offset = 6 + frames.length * 16
  for (const frame of frames) {
    const entry = Buffer.alloc(16)
    entry.writeUInt8(frame.size >= 256 ? 0 : frame.size, 0)
    entry.writeUInt8(frame.size >= 256 ? 0 : frame.size, 1)
    entry.writeUInt8(0, 2)
    entry.writeUInt8(0, 3)
    entry.writeUInt16LE(1, 4)
    entry.writeUInt16LE(32, 6)
    entry.writeUInt32LE(frame.png.length, 8)
    entry.writeUInt32LE(offset, 12)
    entries.push(entry)
    offset += frame.png.length
  }
  return Buffer.concat([header, ...entries, ...frames.map((f) => f.png)])
}
await png("logo-96.png", 96, 3, true)                        // 3 倍：72，四周各 12
await png("favicon.png", 64, 2, true)                        // 2 倍：48，四周各 8
await png("kausal-shark-64.png", 64, 2, true)                // 全新路径名，避开浏览器对 /favicon.png 的旧域名缓存
await png("kausal-shark-icon-512.png", 512, 16, true)        // 512×512 高清图标
await png("apple-touch-icon.png", 180, 6, false)             // 6 倍：144，铺满，圆角交给系统
await png("apple-touch-icon-precomposed.png", 180, 6, false) // Safari precomposed touch icon
await png("kausal-shark-180.png", 180, 6, false)             // 兼容保留
await png("kausal-shark-touch-180.png", 180, 6, false)       // 全新路径名，避开 Safari Touch Icons Cache 冲突
writeFileSync(path.join(OUT, "favicon.svg"), icon(64, 2, true) + "\n", "utf8")
writeFileSync(path.join(OUT, "kausal-shark-mask.svg"), maskSvg + "\n", "utf8")
const icoFrames = await Promise.all([16, 32, 64].map(async (size) => ({ size, png: await renderPngBuffer(size, iconScaled(size)) })))
writeFileSync(path.join(OUT, "favicon.ico"), buildIco(icoFrames))
await browser.close()
console.log("已生成：favicon.ico、logo-96.png、favicon.png、favicon.svg、kausal-shark-64.png、kausal-shark-icon-512.png、apple-touch-icon.png、apple-touch-icon-precomposed.png、kausal-shark-180.png、kausal-shark-touch-180.png、kausal-shark-mask.svg")
