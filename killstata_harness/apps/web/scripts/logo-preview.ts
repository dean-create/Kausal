// 标志预览：放大、24px、16px、浅色深色底各一份。用法：bun apps/web/scripts/logo-preview.ts 输出.png
import path from "node:path"
import { chromium } from "playwright-core"
import { chromePath } from "../../gateway/src/env"
import { logoPath } from "../src/logo-art"
const mark = (size: number, color: string) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24"><path fill="${color}" d="${logoPath()}"/></svg>`
const html = `<body style="margin:0;display:flex;font:13px sans-serif">
<div style="background:#fff;padding:20px;width:330px">${mark(312, "#111")}<div style="display:flex;gap:16px;align-items:flex-end;margin-top:12px">${mark(96, "#111")}${mark(48, "#111")}${mark(24, "#111")}${mark(16, "#111")}</div></div>
<div style="background:#16161a;padding:20px;width:330px">${mark(312, "#f2f2f5")}<div style="display:flex;gap:16px;align-items:flex-end;margin-top:12px">${mark(96, "#f2f2f5")}${mark(48, "#f2f2f5")}${mark(24, "#f2f2f5")}${mark(16, "#f2f2f5")}</div></div></body>`
const b = await chromium.launch({ executablePath: chromePath()!, headless: true })
const p = await b.newPage({ viewport: { width: 740, height: 520 }, deviceScaleFactor: 2 })
await p.setContent(html); await p.screenshot({ path: path.resolve(process.argv[2]!) }); await b.close()
