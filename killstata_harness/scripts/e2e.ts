// 依次运行 apps/web/e2e/*.e2e.ts（每个独立进程）。需要 CHROME_PATH；未设置时说明并以 0 退出。
import { readdirSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
const dir = path.resolve(import.meta.dir, "../apps/web/e2e")
import { chromePath } from "../apps/gateway/src/env"
const chrome = chromePath()
if (!chrome) { console.log("SKIPPED: 未设置 CHROME_PATH，且 ~/.kausal/browsers（或 ~/.killstata-harness/browsers）下没有 Chromium（bun run setup browser 可安装），浏览器测试未运行"); process.exit(0) }
process.env.CHROME_PATH = chrome; console.log(`Chromium: ${chrome}`)
const only = process.argv[2]
let failed = 0
for (const f of readdirSync(dir).filter((n) => n.endsWith(".e2e.ts") && (!only || n.includes(only)))) {
  console.log(`\n=== ${f} ===`)
  // a11y 分三个进程运行（见 a11y.e2e.ts 开头的说明）
  // agent、ux、replay、gallery、widths、ui-guard 套件按浅色/深色各跑一次
  const parts: Record<string, string>[] = f.startsWith("a11y") ? [{ A11Y_PART: "light" }, { A11Y_PART: "dark" }, { A11Y_PART: "keyboard" }] : f.startsWith("agent") || f.startsWith("ux") || f.startsWith("replay") || f.startsWith("gallery") || f.startsWith("widths") || f.startsWith("ui-guard") ? [{}, { E2E_DARK: "1" }] : [{}]
  for (const part of parts) { const r = spawnSync("bun", ["--no-env-file", path.join(dir, f)], { stdio: "inherit", env: { ...process.env, ...part } }); if (r.status !== 0) failed++ }
}
process.exit(failed ? 1 : 0)
