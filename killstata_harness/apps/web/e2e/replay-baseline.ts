// 用真实录像量化界面现状（不在默认回归里）：bun apps/web/e2e/replay-baseline.ts   SHOTS=目录 保存截图；E2E_DARK=1 深色。
// 输出 JSON：渲染耗时、长任务、交互延迟、泄露的内部路径、可见的英文思考等。改前改后各跑一次做对比。
import { launchApp } from "./lib"
import { expandAll, feed, loadSession, observePerf, prepare, readPerf, SESSIONS, visibleText } from "./replay-lib"

const dark = process.env.E2E_DARK === "1"
const LEAK = /\/Users\/|\/private\/|\.killstata-harness|workspaces\/[0-9a-f]{8}-|\/var\/folders/g
const ENGLISH_RUN = /[A-Za-z][A-Za-z ,.'"?!\-:;()]{40,}/g // 连续 40 字符以上的英文：用来估计“可见的英文思考”
const out: Record<string, unknown> = {}
// 一个进程只起一个 Gateway（模块级的数据目录只在第一次导入时确定）：没指定场景时，每个场景各开一个子进程再合并结果。
if (!process.env.ONLY) {
  for (const name of SESSIONS) {
    const r = Bun.spawnSync(["bun", import.meta.path], { env: { ...process.env, ONLY: name }, stdout: "pipe", stderr: "inherit" })
    try { Object.assign(out, JSON.parse(r.stdout.toString())) } catch { out[name] = { error: r.stdout.toString().slice(-300) } }
  }
  console.log(JSON.stringify(out, null, 1)); process.exit(0)
}

for (const name of process.env.ONLY ? [process.env.ONLY] : SESSIONS) {
  const tStart = Date.now(); const lap = (m: string) => { if (process.env.TIMING) console.error(`[${name}] ${m} ${Date.now() - tStart}ms`) }
  const app = await launchApp({ dark, viewport: { width: 1360, height: 860 } }); const { page } = app
  const bad: string[] = []; page.on("response", (r) => { if (r.status() >= 400) bad.push(`${r.status()} ${r.request().method()} ${r.url().replace(/^https?:\/\/[^/]+/, "").slice(0, 90)}`) })
  lap("launched"); const s = loadSession(name); const thread = await prepare(page); await observePerf(page); lap("prepared")
  const t0 = Date.now(); await feed(page, s, thread); await page.waitForTimeout(400); const applyMs = Date.now() - t0
  lap("fed"); const folded = await visibleText(page); lap("text1")
  const nSteps = await page.locator('main button[aria-expanded="false"]').count()
  const t1 = Date.now(); await expandAll(page); await page.waitForTimeout(200); const expandMs = Date.now() - t1
  lap("expanded"); const open = await visibleText(page)
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/replay-${name}${dark ? "-dark" : ""}.png` })
  lap("shot"); const perf = await readPerf(page)
  const leaks = [...new Set(open.match(LEAK) ?? [])]
  out[name] = {
    events: s.events.length, applyMs, expandedControls: nSteps, expandMs,
    longTasks: perf.longTasks.length, longTaskMaxMs: Math.max(0, ...perf.longTasks),
    interactionMaxMs: Math.max(0, ...perf.interactions), interactions: perf.interactions.length,
    internalPathLeaksFolded: (folded.match(LEAK) ?? []).length, internalPathLeaksExpanded: (open.match(LEAK) ?? []).length, leakSamples: leaks.slice(0, 4),
    englishRunsExpanded: (open.match(ENGLISH_RUN) ?? []).length, textChars: open.length, errors: app.errors.slice(0, 3), failedRequests: [...new Set(bad)].slice(0, 5),
  }
  await app.close()
}
console.log(JSON.stringify(out, null, 1)); process.exit(0)
