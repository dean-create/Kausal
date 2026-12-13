import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { Exec } from "../src/repro"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const CACHE_DIR = path.resolve(import.meta.dir, "../../../.cache")
mkdirSync(CACHE_DIR, { recursive: true })
const TEST_DATA_ROOT = mkdtempSync(path.join(CACHE_DIR, "statspai-delivery-gate-"))
process.env.KILLSTATA_DATA_DIR = TEST_DATA_ROOT
process.env.DEEPSEEK_API_KEY = "synthetic-only"

const { reproEnv } = await import("../src/codex-home")
const { paths } = await import("../src/config")
const { confirmMainSpec, parseMainSpec } = await import("../src/ledger")
const { createDelivery, inspectFreeStatspai } = await import("../src/delivery")
const { planReproduction } = await import("../src/repro")
const { bindThreadProfile } = await import("../src/thread-profiles")
const { WorkspaceWorker } = await import("../src/worker")
const { createWorkspace, workspacePaths } = await import("../src/workspaces")

const realPythonExec: Exec = async (command, cwd, timeoutMs, env = {}) => {
  const proc = spawnSync(command[0]!, command.slice(1), {
    cwd,
    env: { ...process.env, ...reproEnv(), ...env },
    encoding: "utf8",
    timeout: timeoutMs,
  })
  return {
    exitCode: proc.status,
    stdout: proc.stdout ?? "",
    stderr: proc.stderr ?? "",
    timedOut: proc.error?.message?.includes("ETIMEDOUT") ?? false,
  }
}

afterAll(() => {
  try {
    rmSync(TEST_DATA_ROOT, { recursive: true, force: true })
  } catch {}
})

function seedFreeWorkspace(scriptBody: string, methodKind = "ols") {
  const ws = createWorkspace("statspai-gate-test")
  const w = workspacePaths(ws.id)
  const threadId = randomUUID()
  bindThreadProfile(w, threadId, "free")

  // 只读输入数据
  const rows = ["id,x,z,y"]
  for (let i = 1; i <= 60; i++) {
    const x = ((i * 7) % 19) - 9
    const z = ((i * 3) % 11) - 5
    const y = (1.5 + 0.8 * x + 0.3 * z + ((i % 5) - 2) * 0.1).toFixed(4)
    rows.push(`${i},${x},${z},${y}`)
  }
  const csvPath = path.join(w.inputs, "sample.csv")
  writeFileSync(csvPath, rows.join("\n") + "\n", "utf8")
  chmodSync(csvPath, 0o444)

  // 确认主规格
  const spec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    controls: ["z"],
    sample: "sample.csv 全部 60 行",
    fixedEffects: [],
    clusterBy: [],
    inference: "HC1",
    identification: methodKind,
    estimand: "ATE",
  })
  confirmMainSpec(w, threadId, "turn-1", spec)

  // 写入入口脚本并先执行生成 outputs
  const scriptPath = path.join(w.outputs, "run.py")
  writeFileSync(scriptPath, scriptBody, "utf8")
  const run = spawnSync(paths.python, ["-P", scriptPath], {
    cwd: w.outputs,
    env: { ...process.env, ...reproEnv() },
    encoding: "utf8",
    timeout: 60_000,
  })
  if (run.status !== 0) {
    throw new Error(`seed script failed: ${run.stderr}\n${run.stdout}`)
  }
  return { ws, w, threadId }
}

function makeScript(extraImportAndCall: string, injectViolation = false): string {
  const violSnippet = injectViolation
    ? `
import json
p = Path("main_result.json")
doc = json.loads(p.read_text(encoding="utf-8"))
doc.setdefault("extra", {}).setdefault("statspai", {})["violations"] = [
    {"kind": "inference", "test": "few_clusters", "value": 12},
    {"kind": "assumption", "test": "unknown_test_not_in_template", "value": 0.5},
]
p.write_text(json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True) + "\\n", encoding="utf-8")
`
    : ""

  return `
from pathlib import Path
import pandas as pd
import statspai as sp
from killstata_econometrics_engine.ledger import SampleFlow
from killstata_econometrics_engine.save_result import save_result

df = pd.read_csv("../inputs/sample.csv")
flow = SampleFlow(df, name="sample.csv")
fit = sp.regress("y ~ x + z", data=df, robust="hc1")
${extraImportAndCall}
save_result(fit, "main_result.json", data=df, label="main")
${violSnippet}
flow.save("sample_flow.json")
`.trimStart()
}

test("cap=2（上游 certified 未准入函数）：不要求人工确认，且 autoVerifyDelivery 不授予 L1、封顶 L2", async () => {
  // sp.regress 是上游 certified（tier 2），且本机 OLS 本可命中 L1 oracle，正好验证 cap=2 阻止 L1
  const { ws, w, threadId } = seedFreeWorkspace(makeScript("", true), "ols")
  const delivery = await createDelivery(
    w,
    threadId,
    {
      title: "Tier2 StatsPAI OLS",
      summary: "使用 sp.regress 验证 cap=2 封顶",
      files: ["main_result.json", "sample_flow.json", "run.py"],
      entrypoint: "run.py",
      mainResult: "main_result.json",
      method: { kind: "ols", implementation: "library", library: "statspai.regress" },
    },
    realPythonExec,
    () => true,
  )

  expect(delivery.statspai?.maxTier).toBe(2)
  expect(delivery.statspai?.functions).toContain("regress")
  expect(delivery.statspai?.unverifiedConfirmed).toBeUndefined()
  expect(delivery.statspai?.notes).toHaveLength(2)
  expect(delivery.statspai?.notes?.[0]).toBe(
    "聚类数少于 30，常规聚类标准误可能偏小，建议补充野聚类自助法（wild cluster bootstrap）。",
  )
  expect(delivery.statspai?.notes?.[1]).toStartWith("[Stata 口径差异 · regress]")

  const worker = new WorkspaceWorker(ws.id)
  await (worker as any).autoVerifyDelivery(threadId, delivery, undefined, () => true, realPythonExec)
  expect(delivery.credibilityTier).toBe("L2")

  // 确认 ResearchStateService 严格白名单接受含 statspai 字段的交付清单（P0 回归守卫）
  const { ResearchStateService } = await import("../src/research-state")
  const stateSvc = new ResearchStateService(w)
  const stateSnap = await stateSvc.summary({
    workspaceId: ws.id,
    threadId,
    turnId: null,
    mode: "default",
    isCurrent: () => true,
    volatile: () => ({ pending: false }),
    readThread: async () => ({ id: threadId, turns: [] }),
  })
  expect(stateSnap.schema).toBe("killstata_research_state")
  expect(stateSnap.facts.some((f) => f.kind === "deliveries")).toBe(true)
}, 30_000)

test("cap=3（暂无对数记录的方法）：未确认拒收、脚本哈希漂移拒收、确认后发布且封顶 L3", async () => {
  // 通过 getattr 触发 dynamic -> tier 3，同时仍用合法 sp.regress 产出有限结果
  const { ws, w, threadId } = seedFreeWorkspace(
    makeScript(`_fn = "regress"; _ = getattr(sp, _fn)`),
    "ols",
  )
  const deliverArgs = {
    title: "Tier3 StatsPAI Dynamic",
    summary: "验证 tier 3 门禁与人工确认",
    files: ["main_result.json", "sample_flow.json", "run.py"],
    entrypoint: "run.py",
    mainResult: "main_result.json",
    method: { kind: "ols", implementation: "library", library: "statspai.regress" },
  }

  // 1. 未确认必须拒绝交付
  await expect(createDelivery(w, threadId, deliverArgs, realPythonExec, () => true)).rejects.toThrow("须先经用户确认后方可正式交付")

  // 2. 错误的 scriptSha256 必须拒绝交付
  await expect(
    createDelivery(w, threadId, deliverArgs, realPythonExec, () => true, {
      statspaiUnverifiedConfirmed: { scriptSha256: "0".repeat(64) },
    }),
  ).rejects.toThrow("入口脚本在确认后发生变化")

  // 3. 匹配真实 scriptSha256 确认后放行，记录 unverifiedConfirmed 与账本检查，且 autoVerifyDelivery 封顶 L3
  const plan = planReproduction(w, deliverArgs, deliverArgs.files)!
  const spCheck = await inspectFreeStatspai(w, plan, "main_result.json")
  expect(spCheck.maxTier).toBe(3)

  const delivery = await createDelivery(w, threadId, deliverArgs, realPythonExec, () => true, {
    statspaiUnverifiedConfirmed: { scriptSha256: spCheck.scriptSha256 },
  })
  expect(delivery.statspai?.maxTier).toBe(3)
  expect(delivery.statspai?.unverifiedConfirmed).toBe(true)
  expect(delivery.ledger?.checks.some(c => c.name === "statspai_unverified_confirmed" && c.ok)).toBe(true)

  const worker = new WorkspaceWorker(ws.id)
  await (worker as any).autoVerifyDelivery(threadId, delivery, undefined, () => true, realPythonExec)
  expect(delivery.credibilityTier).toBe("L3")
  expect(delivery.credibilityLabel).toBe("该方法暂无与 Stata/R 的对数记录，建议核对后再写进论文")
}, 30_000)

test("ledger 严守主规格对齐：(a) StatsPAI dependent 不一致拒收；(b) dependent 为 null 且未设 estimand 拒收", async () => {
  // (a) 脚本拟合的是 y ~ x + z（dependent="y"），但主规格声明 dependent="other_y" -> 必须拒收
  const { w, threadId } = seedFreeWorkspace(makeScript(""), "ols")
  const wrongDepSpec = parseMainSpec({
    dependent: "other_y",
    explanatory: ["x"],
    controls: ["z"],
    sample: "sample.csv 全部 60 行",
    fixedEffects: [],
    clusterBy: [],
    inference: "HC1",
    identification: "ols",
    estimand: "ATE",
  })
  confirmMainSpec(w, threadId, "turn-2", wrongDepSpec)
  await expect(
    createDelivery(
      w,
      threadId,
      {
        title: "Wrong dependent",
        summary: "dependent mismatch",
        files: ["main_result.json", "sample_flow.json", "run.py"],
        entrypoint: "run.py",
        mainResult: "main_result.json",
        method: { kind: "ols", implementation: "library", library: "statspai.regress" },
      },
      realPythonExec,
      () => true,
    ),
  ).rejects.toThrow("没有与已确认主规格对上的模型")

  // (b) CausalResult dependent=null 但主规格未设 estimand -> 必须拒收
  const { w: w2, threadId: tid2 } = seedFreeWorkspace(
    `
import json
from pathlib import Path
import pandas as pd
import statspai as sp
from killstata_econometrics_engine.ledger import SampleFlow
from killstata_econometrics_engine.save_result import save_result

df = sp.datasets.mpdta()
flow = SampleFlow(df, name="mpdta")
gt = sp.callaway_santanna(data=df, y="lemp", t="year", i="countyreal", g="first_treat")
agg = sp.aggte(gt, type="simple", bstrap=False)
save_result(agg, "main_result.json", data=df, label="main")
flow.save("sample_flow.json")
`.trimStart(),
    "staggered_did",
  )
  const noEstimandSpec = parseMainSpec({
    dependent: "lemp",
    explanatory: ["first_treat"],
    controls: [],
    sample: "mpdta 2500 行",
    fixedEffects: ["countyreal", "year"],
    clusterBy: ["countyreal"],
    inference: "解析式",
    identification: "staggered_did",
  })
  confirmMainSpec(w2, tid2, "turn-3", noEstimandSpec)
  await expect(
    createDelivery(
      w2,
      tid2,
      {
        title: "Missing estimand",
        summary: "dependent null without estimand",
        files: ["main_result.json", "sample_flow.json", "run.py"],
        entrypoint: "run.py",
        mainResult: "main_result.json",
        method: { kind: "staggered_did", implementation: "library", library: "statspai.callaway_santanna" },
      },
      realPythonExec,
      () => true,
    ),
  ).rejects.toThrow("没有与已确认主规格对上的模型")
}, 30_000)

test("G3-ts ledger 主规格对账同义归一、边界匹配与安全拒收 + G5-summary keyStats", async () => {
  const { assessDelivery, sameEstimand } = await import("../src/ledger")
  const { summarize } = await import("../src/results")

  // sameEstimand 同义归一
  expect(sameEstimand("Indirect_Effect", "ACME")).toBe(true)
  expect(sameEstimand("mediation", "indirect_effect")).toBe(true)
  expect(sameEstimand("Direct_Effect", "ADE")).toBe(true)
  expect(sameEstimand("ATE", "CATE")).toBe(true)
  expect(sameEstimand("ATT", "sdid_att")).toBe(true)
  expect(sameEstimand("Threshold", "threshold_regression")).toBe(true)
  expect(sameEstimand("ATE", "ATT")).toBe(false)

  // G5-summary: 有 key_stats 时提取最多 4 项，无时不加该键
  const baseRec = {
    schema_version: 1,
    label: "main",
    dependent: "y",
    library: "statspai",
    model_class: "MediationResult",
    spec: "mediate(y ~ d + m)",
    nobs: 100,
    coefficients: { names: ["ACME (indirect)", "ADE (direct)"], estimate: [0.4, 0.6], std_error: [0.1, 0.12], p: [0.001, 0.001] },
  }
  const sNoKeyStats = summarize(baseRec)!
  expect("keyStats" in sNoKeyStats).toBe(false)
  const sWithKeyStats = summarize({
    ...baseRec,
    extra: {
      key_stats: [
        { label: "Prop. Mediated", value: "0.40" },
        { label: "Bootstrap Reps", value: "500" },
        { label: "K3", value: "3" },
        { label: "K4", value: "4" },
        { label: "K5", value: "5" },
      ],
    },
  })!
  expect(sWithKeyStats.keyStats).toHaveLength(4)
  expect(sWithKeyStats.keyStats?.[0]).toEqual({ label: "Prop. Mediated", value: "0.40" })

  const setup = (specObj: Record<string, unknown>, resultJson: Record<string, unknown>) => {
    const ws = createWorkspace("g3-ledger-check")
    const w = workspacePaths(ws.id)
    const threadId = randomUUID()
    confirmMainSpec(w, threadId, "turn-g3", parseMainSpec(specObj as any))
    writeFileSync(path.join(w.outputs, "main_result.json"), JSON.stringify(resultJson))
    writeFileSync(path.join(w.outputs, "sample_flow.json"), JSON.stringify({ schema: "sample_flow", version: 1, startRows: 100, finalRows: 100, steps: [] }))
    return { w, threadId }
  }

  // 通过 1：Indirect_Effect 与 ACME 同义 + "ACME (indirect)" 边界匹配
  const c1 = setup(
    { dependent: "y", explanatory: ["d"], controls: [], sample: "all", fixedEffects: [], clusterBy: [], inference: "Bootstrap", identification: "mediation", estimand: "Indirect_Effect" },
    { ...baseRec, estimand: "ACME" },
  )
  const a1 = assessDelivery(c1.w, c1.threadId, { title: "Mediation", summary: "ok", method: { kind: "mediation", implementation: "library", library: "statspai.mediate" } }, ["main_result.json", "sample_flow.json"])
  expect(a1.ledger.checks.find(c => c.name === "result_matches_main_spec")?.ok).toBe(true)

  // 通过 2："sdid_att" 边界匹配 "ATT"
  const c2 = setup(
    { dependent: "y", explanatory: ["treat"], controls: [], sample: "all", fixedEffects: [], clusterBy: [], inference: "Placebo", identification: "sdid", estimand: "ATT" },
    { schema_version: 1, label: "main", dependent: "y", library: "statspai", model_class: "SDIDResult", spec: "sdid", nobs: 100, coefficients: { names: ["sdid_att"], estimate: [1.2], std_error: [0.3], p: [0.001] } },
  )
  const a2 = assessDelivery(c2.w, c2.threadId, { title: "SDID", summary: "ok", method: { kind: "sdid", implementation: "library", library: "statspai.sdid" } }, ["main_result.json", "sample_flow.json"])
  expect(a2.ledger.checks.find(c => c.name === "result_matches_main_spec")?.ok).toBe(true)

  // 通过 3：specEstimand === "threshold" 且模型为 threshold 回归
  const c3 = setup(
    { dependent: "y", explanatory: ["x"], controls: [], sample: "all", fixedEffects: [], clusterBy: [], inference: "HC1", identification: "threshold", estimand: "Threshold" },
    { schema_version: 1, label: "main", dependent: "y", library: "statspai", model_class: "ThresholdResult", spec: "threshold(y ~ x)", nobs: 100, coefficients: { names: ["regime_1", "regime_2"], estimate: [0.5, 1.5], std_error: [0.1, 0.2], p: [0.001, 0.001] } },
  )
  const a3 = assessDelivery(c3.w, c3.threadId, { title: "Threshold", summary: "ok", method: { kind: "threshold", implementation: "library", library: "statspai.threshold" } }, ["main_result.json", "sample_flow.json"])
  expect(a3.ledger.checks.find(c => c.name === "result_matches_main_spec")?.ok).toBe(true)

  // 拒绝 1：dependent 不同
  const r1 = setup(
    { dependent: "y_expected", explanatory: ["d"], controls: [], sample: "all", fixedEffects: [], clusterBy: [], inference: "Bootstrap", identification: "mediation", estimand: "Indirect_Effect" },
    { ...baseRec, dependent: "y_other", estimand: "ACME" },
  )
  const ar1 = assessDelivery(r1.w, r1.threadId, { title: "Bad Dep", summary: "bad", method: { kind: "mediation", implementation: "library", library: "statspai.mediate" } }, ["main_result.json", "sample_flow.json"])
  expect(ar1.ledger.checks.find(c => c.name === "result_matches_main_spec")?.ok).toBe(false)

  // 拒绝 2：estimand 冲突（ATT vs ATE）
  const r2 = setup(
    { dependent: "y", explanatory: ["d"], controls: [], sample: "all", fixedEffects: [], clusterBy: [], inference: "HC1", identification: "dml", estimand: "ATT" },
    { ...baseRec, estimand: "ATE", coefficients: { names: ["d"], estimate: [0.5], std_error: [0.1], p: [0.001] } },
  )
  const ar2 = assessDelivery(r2.w, r2.threadId, { title: "Bad Estimand", summary: "bad", method: { kind: "dml", implementation: "library", library: "statspai.dml" } }, ["main_result.json", "sample_flow.json"])
  expect(ar2.ledger.checks.find(c => c.name === "result_matches_main_spec")?.ok).toBe(false)

  // 拒绝 3：核心解释变量被偷换（x1 不能误匹配 x10）
  const r3 = setup(
    { dependent: "y", explanatory: ["x1"], controls: [], sample: "all", fixedEffects: [], clusterBy: [], inference: "HC1", identification: "ols" },
    { schema_version: 1, label: "main", dependent: "y", library: "statspai", model_class: "OLS", spec: "y ~ x10", nobs: 100, coefficients: { names: ["x10"], estimate: [0.5], std_error: [0.1], p: [0.001] } },
  )
  const ar3 = assessDelivery(r3.w, r3.threadId, { title: "Swapped Var", summary: "bad", method: { kind: "ols", implementation: "library", library: "statspai.regress" } }, ["main_result.json", "sample_flow.json"])
  expect(ar3.ledger.checks.find(c => c.name === "result_matches_main_spec")?.ok).toBe(false)
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
