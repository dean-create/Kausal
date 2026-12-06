// D1：主规格卡（提问卡里的只读规格）、审计页研究决定账本与汇总筛选、严格受管交付卡复现徽章/异常告警/重算与版本信息。
import { spawnSync } from "node:child_process"
import { readdirSync } from "node:fs"
import path from "node:path"
import type { Page } from "playwright-core"
import { call, check, finish, idle, launchApp, say, send, shot } from "./lib"

const dark = process.env.E2E_DARK === "1"
const app = await launchApp({ bypassCSP: true, dark }); const { page, script } = app
const axeFile = path.resolve(import.meta.dir, "../node_modules/axe-core/axe.min.js")
async function audit(p: Page, name: string) {
  await p.waitForTimeout(450); await p.addScriptTag({ path: axeFile })
  const res = await p.evaluate(async () => (await (window as any).axe.run(document, { resultTypes: ["violations"] })).violations.map((v: any) => ({ id: v.id, impact: v.impact, nodes: v.nodes.slice(0, 2).map((n: any) => n.target.join(" ")) })))
  const bad = res.filter((v: any) => v.impact === "serious" || v.impact === "critical")
  check(`axe 无严重问题：${name}`, bad.length === 0, bad.map((v: any) => `${v.id} ${v.nodes.join(" | ")}`).join("\n"))
}
const lastToolOutput = (body: any): string => {
  const msgs: any[] = Array.isArray(body?.messages) ? body.messages : []
  const last = [...msgs].reverse().find((m) => m.role === "tool")
  return typeof last?.content === "string" ? last.content : ""
}
const SPEC = { dependent: "y", explanatory: ["x"], controls: [], sample: "全部 200 个企业-年观测", fixedEffects: ["firm", "year"], clusterBy: ["firm"], inference: "企业层面聚类稳健标准误", identification: "只做条件相关，不作因果解释" }

// =========================================================================
// 阶段 1（标准模式）：主规格卡修改→确认、研究决定账本（用户确认/模型默认/原话核对/样本流转）与汇总筛选
// =========================================================================
script.push(say("准备")); await send(page, "准备"); await idle(page)
const root = path.join(process.env.KILLSTATA_DATA_DIR!, "workspaces"); const out = path.join(root, readdirSync(root)[0]!, "outputs")
const py = process.env.KILLSTATA_PYTHON ?? path.join(process.env.HOME!, ".killstata-harness/runtime/venv/bin/python")
const engine = path.resolve(import.meta.dir, "../../../engine/src")
const r = spawnSync(py, ["-c", `
import warnings; warnings.filterwarnings("ignore")
import numpy as np, pandas as pd, pyfixest as pf
from killstata_econometrics_engine.research import save_result
from killstata_econometrics_engine.ledger import SampleFlow
g = np.random.default_rng(1); n, t = 40, 5
df = pd.DataFrame({"firm": np.repeat(np.arange(n), t), "year": np.tile(np.arange(2015, 2015 + t), n)})
df["x"] = g.normal(size=len(df)); df["y"] = 2 * df.x + g.normal(size=len(df))
raw = pd.concat([df, df.iloc[:10]]); flow = SampleFlow(raw, "合成原始表")
d2 = flow.keep(raw, ~raw.duplicated(["firm", "year"]), "删除重复的企业-年份")
m = pf.feols("y ~ x | firm + year", d2, vcov={"CRV1": "firm"}); save_result(m, "main_result.json", data=d2, label="主规格"); flow.save("sample_flow.json")
from killstata_econometrics_engine.dataprep import DataChecks, checked_merge
ck = DataChecks(); ind = pd.DataFrame({"firm": np.arange(n), "year": 2015, "ind": "A"}); checked_merge(d2[d2.year == 2015][["firm", "year", "x"]], ind, ["firm", "year"], relationship="one_to_one", checks=ck, left_name="财务", right_name="行业")
ck.variable(pd.DataFrame({"assets": [1.2e4] * 25 + [1.2e8] * 25}), "assets", unit="元", min=0); ck.save("data_checks.json")
open("report.md", "w").write("# 研究说明\\n\\n本文件用于记录研究设计与账本同步。\\n")
`], { cwd: out, env: { ...process.env, PYTHONPATH: engine }, encoding: "utf8" })
check("测试产物由真实引擎生成", r.status === 0, r.stderr.slice(-300))

const rec = "from killstata_econometrics_engine.ledger import record_decision as r; r('missing_handling','删除缺失值','常见做法'); r('sample_filter','剔除金融业','用户要求',user_quote='请剔除金融业样本')"
script.push(
  call("research_spec", SPEC),
  call("research_spec", SPEC),
  call("exec_command", { cmd: `python -c "${rec}"`, yield_time_ms: 8000 }),
  call("research_deliver", { title: "说明文档交付", summary: "同步账本的非估计说明交付", files: ["report.md"] }),
  say("已记录账本与说明交付"),
)
await send(page, "请剔除金融业样本，估计 x 对 y 的影响")
const card = page.getByRole("group", { name: "主规格卡" }).or(page.locator("dl[aria-label=主规格卡]"))
await card.first().waitFor({ timeout: 60000 })
check("提问卡里显示主规格卡的各字段", (await card.first().innerText()).includes("识别假设") && (await card.first().innerText()).includes("企业层面聚类稳健标准误"))
await shot(page, "ledger-1-spec-card.png"); await audit(page, `${dark ? "深色" : "浅色"}·主规格卡`)
// 第一次：需要修改（写意见）→ 模型重新提交 → 第二次：确认
await page.getByLabel("其他回答").fill("聚类改成按地区"); await page.getByRole("button", { name: "提交回答" }).click()
await card.first().waitFor({ timeout: 60000 })
await page.getByText("确认，按此规格执行").click(); await page.getByRole("button", { name: "提交回答" }).click()
await idle(page, 120000)
check("说明交付成功并同步账本", (await page.locator("body").innerText()).includes("说明文档交付"))

// 打开右侧画布并切到“审计”页签
const openCanvasBtn = page.getByRole("button", { name: "打开交付与文件" })
if (await openCanvasBtn.count()) await openCanvasBtn.click()
const canvas = page.locator("aside[aria-label=交付与文件]")
await canvas.waitFor()
await canvas.getByRole("tab", { name: /^审计/ }).click()
await canvas.getByText("研究决定账本").waitFor({ timeout: 15000 })
const panel = await canvas.innerText()
check("审计面板：用户确认的主规格标为“你确认”", panel.includes("主规格") && panel.includes("你确认"), panel)
check("审计面板：模型默认的决定标为“模型默认”", panel.includes("删除缺失值") && panel.includes("模型默认"), panel)
check("审计面板：引用的用户原话核对通过 → “你确认”", panel.includes("剔除金融业"), panel)
check("审计面板：样本流转的步骤与样本数变化进入账本", panel.includes("删除重复的企业-年份") && panel.includes("210 → 200"), panel)
// 顶部汇总条与仅看模型默认筛选
const modelFilterBtn = canvas.getByRole("button", { name: /^模型默认 \d+$/ })
check("审计面板顶部展示“你确认 N · 模型默认 M”汇总条", /你确认 \d+/.test(panel) && (await modelFilterBtn.count()) === 1, panel)
await modelFilterBtn.click()
const filteredPanel = await canvas.innerText()
check("点击“模型默认”仅展示模型默认决定，再点恢复全量", (await modelFilterBtn.getAttribute("aria-pressed")) === "true" && filteredPanel.includes("删除缺失值") && !filteredPanel.includes("剔除金融业"), filteredPanel)
await modelFilterBtn.click()
await shot(page, "ledger-2-decisions.png"); await audit(page, `${dark ? "深色" : "浅色"}·审计面板`)

// 在“产物”页签核查普通文档交付卡带 12 位技能与提示词版本
await canvas.getByRole("tab", { name: /^产物/ }).click()
const docCard = canvas.locator("article", { hasText: "说明文档交付" }).first()
await docCard.waitFor({ timeout: 15000 })
await docCard.locator("details > summary", { hasText: /^展开全部/ }).click(); await page.waitForTimeout(150)
const docExpanded = await docCard.innerText()
check("交付卡：带技能与提示词版本（12 位十六进制）", /技能与提示词版本 [0-9a-f]{12}/.test(docExpanded), docExpanded)

// =========================================================================
// 阶段 2（严格受管模式）：上传 CSV → 带 execution 主规格卡 → research_run → 受管交付卡告警/重跑/版本
// =========================================================================
await canvas.getByRole("button", { name: "关闭面板" }).click()
await page.getByRole("button", { name: "新建研究", exact: true }).click()
await page.getByText("今天研究什么？", { exact: true }).waitFor()
// 前端已收敛为单一标准工作流，历史受管后端能力通过 API 创建受管线程并加载验证
await page.evaluate(async () => {
  const ws = (await (await fetch("/api/workspaces")).json())[0].id
  await fetch(`/api/workspaces/${ws}/threads`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ profile: "managed" }),
  })
})
await page.reload()
await page.getByRole("button", { name: /未命名研究|新研究/ }).first().click()

// 上传真实合成面板 CSV
const csvRows = ["firm_id,year,y,x"]
for (let f = 1; f <= 8; f++) {
  for (const yr of [2020, 2021, 2022]) {
    const x = f * 0.7 + (yr - 2020) * 1.1 + ((f * (yr - 2019)) % 5) * 0.45
    const y = 3.0 * x + f * 2 + (yr - 2020) + ((f + yr) % 3) * 0.15
    csvRows.push(`${f},${yr},${y.toFixed(6)},${x.toFixed(6)}`)
  }
}
await page.setInputFiles('input[type="file"]', { name: "panel.csv", mimeType: "text/csv", buffer: Buffer.from(csvRows.join("\n") + "\n") })
await page.getByRole("button", { name: "panel.csv", exact: true }).waitFor({ timeout: 30000 })

const MANAGED_SPEC = {
  dependent: "y",
  explanatory: ["x"],
  controls: [],
  sample: "8家企业 2020-2022 面板（24行）",
  fixedEffects: ["firm_id", "year"],
  clusterBy: ["firm_id"],
  inference: "按企业聚类稳健标准误 CRV1",
  identification: "双向固定效应（受管交付验收）",
  execution: {
    version: 1,
    reads: [{ name: "main", inputName: "panel.csv" }],
    steps: [],
    data: "main",
    model: { engine: "pyfixest.feols@0.60.0", intercept: true, weights: null, vcov: "CRV1", ssc: { k_adj: true, k_fixef: "full", G_adj: true, G_df: "min" }, fixef_rm: "singleton", collin_tol: 1e-10 },
  },
}

script.push(
  call("research_spec", MANAGED_SPEC),
  (body) => {
    const specReply = JSON.parse(lastToolOutput(body))
    if (!specReply?.confirmed || !specReply?.specId) throw new Error(`managed spec not confirmed: ${JSON.stringify(specReply)}`)
    return call("research_run", { specId: specReply.specId })
  },
  (body) => {
    const runReply = JSON.parse(lastToolOutput(body))
    if (runReply?.status !== "completed" || !runReply?.runId) throw new Error(`research_run failed: ${JSON.stringify(runReply)}`)
    const canonicalFiles = (runReply.artifacts ?? []).map((a: any) => a.path)
    return call("research_deliver", {
      title: "受管主规格结果",
      summary: "严格受管主规格估计结果",
      runId: runReply.runId,
      mainResult: runReply.result.path,
      files: canonicalFiles,
      method: { kind: "did", implementation: "library", library: "pyfixest.feols" },
    })
  },
  say("严格受管主规格已交付。"),
)

await send(page, "请跑受管回归并交付")
await card.first().waitFor({ timeout: 60000 })
check("受管主规格卡展示公式与识别字段", (await card.first().innerText()).includes("双向固定效应（受管交付验收）"))
await audit(page, `${dark ? "深色" : "浅色"}·受管主规格卡`)
await page.getByText("确认，按此规格执行").click(); await page.getByRole("button", { name: "提交回答" }).click()
await idle(page, 120000)
check("受管估计交付成功", (await page.locator("body").innerText()).includes("受管主规格结果"))

// 打开画布“产物”页签验证交付卡
await page.locator("[role=log]").getByRole("button", { name: "查看结果" }).last().click()
await canvas.waitFor()
const managedCard = canvas.locator("article", { hasText: "受管主规格结果" }).first()
await managedCard.waitFor({ timeout: 15000 })
const managedText = await managedCard.innerText()
check("受管交付卡显示“已复现”徽章并正面警示缺失必做诊断（did 缺 pretrend）", managedText.includes("已复现") && managedText.includes("缺少必做诊断：pretrend"), managedText)
await managedCard.locator("details > summary", { hasText: /^展开全部/ }).click(); await page.waitForTimeout(200)
const managedExpanded = await managedCard.innerText()
check("受管交付卡展开详情说明复现限度且模型结果文件复现一致", managedExpanded.includes("结论未经独立核验") && managedExpanded.includes("不说明研究结论成立") && managedExpanded.includes("model.result.json：一致"), managedExpanded)

const stateManaged = await page.evaluate(async () => {
  const ws = (await (await fetch("/api/workspaces")).json())[0].id
  return (await fetch(`/api/workspaces/${ws}/state`)).json()
})
const mDelivery = stateManaged.deliveries.find((d: any) => d.title === "受管主规格结果")
check(
  "后端受管交付账本完整记录受管 runId、产品摘要、复现一致与证据清单",
  mDelivery?.reproduction?.status === "reproduced" &&
    typeof mDelivery?.ledger?.managed?.runId === "string" &&
    /^[0-9a-f]{64}$/.test(String(mDelivery?.environment?.productDigest ?? "")) &&
    Array.isArray(mDelivery?.ledger?.evidence) &&
    mDelivery.ledger.evidence.some((e: any) => e.name === "reproduction" && e.status === "present"),
  JSON.stringify(mDelivery?.ledger),
)
await shot(page, "ledger-3-delivery.png"); await audit(page, `${dark ? "深色" : "浅色"}·受管交付卡`)
check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
await app.close(); finish()
