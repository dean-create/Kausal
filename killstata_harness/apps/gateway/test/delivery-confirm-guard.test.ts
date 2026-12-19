import { afterAll, afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { captureEnvSnapshot, restoreEnvSnapshot } from "../../../scripts/test-env-isolation"
import { AnswerReceiptError, readAnswerReceipt } from "../src/answer-receipts"
import { reproEnv } from "../src/codex-home"
import { paths } from "../src/config"
import { confirmMainSpec, parseMainSpec } from "../src/ledger"
import { bindThreadProfile } from "../src/thread-profiles"
import { WorkspaceWorker } from "../src/worker"
import {
  DELIVERY_REFUSAL_STOP_DIRECTIVE,
  DeliveryConfirmRefusalGuard,
  formatDeliveryConfirmRefusal,
  SAMPLE_DROP_APPROVE_LABEL,
  STATSPAI_APPROVE_LABEL,
  validateClosedToolCardAnswers,
} from "../src/worker-notices"
import { createWorkspace, workspacePaths } from "../src/workspaces"

const envSnapshot = captureEnvSnapshot()
const CACHE_DIR = path.resolve(import.meta.dir, "../../../.cache")
const tempDirs: string[] = []

function makeDataRoot(prefix: string): string {
  mkdirSync(CACHE_DIR, { recursive: true })
  const dir = mkdtempSync(path.join(CACHE_DIR, prefix))
  tempDirs.push(dir)
  process.env.KILLSTATA_DATA_DIR = dir
  process.env.DEEPSEEK_API_KEY = "synthetic-only"
  return dir
}

afterEach(() => {
  restoreEnvSnapshot(envSnapshot)
})

afterAll(() => {
  restoreEnvSnapshot(envSnapshot)
  while (tempDirs.length) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    } catch {}
  }
})

function seedSampleCsv(inputsDir: string, rowsCount = 100, offset = 0) {
  const rows = ["id,x,y"]
  for (let i = 1; i <= rowsCount; i++) {
    const x = ((i * 7 + offset) % 19) - 9
    const y = (1.5 + 0.8 * x + ((i % 5) - 2) * 0.1).toFixed(4)
    rows.push(`${i},${x},${y}`)
  }
  const csv = path.join(inputsDir, "sample.csv")
  if (existsSync(csv)) {
    try {
      chmodSync(csv, 0o644)
    } catch {}
  }
  writeFileSync(csv, rows.join("\n") + "\n", "utf8")
  chmodSync(csv, 0o444)
}

function createWorkerHarness(label: string) {
  makeDataRoot(`delivery-confirm-guard-${label}-`)
  const ws = createWorkspace(`guard-${label}`)
  const w = workspacePaths(ws.id)
  seedSampleCsv(w.inputs, 100)
  const replies: { id: unknown; body: any }[] = []
  const engineSrc = path.resolve(import.meta.dir, "../../../engine/src")

  const worker = new WorkspaceWorker(
    ws.id,
    { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.166.0" },
    () => {},
  )
  const fakeRpc = {
    async request(method: string, params: any) {
      if (method === "thread/start" || method === "thread/fork") return { thread: { id: randomUUID() } }
      if (method === "thread/resume" || method === "thread/read") return { thread: { id: params?.threadId, turns: [] } }
      if (method === "turn/start") return { turn: { id: randomUUID() } }
      if (method === "command/exec") {
        const proc = spawnSync(params.command[0], params.command.slice(1), {
          cwd: params.cwd,
          env: { ...process.env, ...reproEnv(), ...(params.env ?? {}), PYTHONPATH: engineSrc },
          encoding: "utf8",
          timeout: params.timeoutMs ?? 60_000,
        })
        return { exitCode: proc.status ?? 1, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "" }
      }
      return {}
    },
    respond(id: unknown, body: any) {
      replies.push({ id, body })
    },
    close() {},
    async closeAndWait() {},
  }
  ;(worker as any).rpc = fakeRpc

  const waitForReply = async (id: string, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const hit = replies.find((r) => r.id === id)
      if (hit) return hit
      await Bun.sleep(15)
    }
    throw new Error(`Timed out waiting for reply ${id}`)
  }

  return { ws, w, worker, fakeRpc, replies, waitForReply, engineSrc }
}

function writeAndRunScript(
  outputsDir: string,
  engineSrc: string,
  filename: string,
  script: string,
) {
  const full = path.join(outputsDir, filename)
  writeFileSync(full, script, "utf8")
  const run = spawnSync(paths.python, ["-P", full], {
    cwd: outputsDir,
    env: { ...process.env, ...reproEnv(), PYTHONPATH: engineSrc },
    encoding: "utf8",
    timeout: 60_000,
  })
  if (run.status !== 0) {
    throw new Error(`script failed: ${run.stderr}\n${run.stdout}`)
  }
}

test("封闭选项校验：Gateway 确认卡拒收自由文本/空选/多选且保留挂起态，不破坏 requestUserInput 与 research_spec", async () => {
  const { w, worker, waitForReply, engineSrc } = createWorkerHarness("closed-opts")
  const tid = randomUUID()
  const turnId = "turn-closed-1"
  bindThreadProfile(w, tid, "free")
  ;(worker as any).active.set(tid, turnId)
  confirmMainSpec(
    w,
    tid,
    turnId,
    parseMainSpec({
      dependent: "y",
      explanatory: ["x"],
      controls: [],
      sample: "N<=100",
      fixedEffects: [],
      clusterBy: [],
      inference: "HC1",
      identification: "ols",
      estimand: "ATE",
    }),
  )

  writeAndRunScript(
    w.outputs,
    engineSrc,
    "drop_only.py",
    `import json, pandas as pd, statsmodels.formula.api as smf
from pathlib import Path
from killstata_econometrics_engine.research import save_result

df_raw = pd.read_csv(Path("inputs/sample.csv") if Path("inputs/sample.csv").exists() else Path("../inputs/sample.csv"))
df_sub = df_raw.iloc[:50].copy()
fit = smf.ols("y ~ x", data=df_sub).fit(cov_type="HC1")
Path("sample_flow.json").write_text(json.dumps({
    "schema": "sample_flow",
    "version": 1,
    "name": "drop",
    "startRows": int(len(df_raw)),
    "finalRows": int(len(df_sub)),
    "steps": [{"reason": "filter", "kind": "sample_filter", "before": int(len(df_raw)), "after": int(len(df_sub)), "dropped": int(len(df_raw) - len(df_sub))}],
}), encoding="utf-8")
save_result(fit, "main.json", data=df_sub)
`,
  )

  try {
    await (worker as any).onDynamicTool({
      id: "deliver-closed",
      method: "item/tool/call",
      params: {
        tool: "research_deliver",
        threadId: tid,
        turnId,
        arguments: {
          title: "Closed Option Check",
          summary: "verify isOther=false strict option validation",
          files: ["main.json", "sample_flow.json", "drop_only.py"],
          entrypoint: "drop_only.py",
          mainResult: "main.json",
          method: { kind: "ols", implementation: "library", library: "statsmodels.ols" },
        },
      },
    })

    const pending = worker.pendingInteractions()
    expect(pending).toHaveLength(1)
    const iaId = pending[0]!.id

    // 自由文本、空选、缺键、多选均须以 AnswerReceiptError("answer_invalid") 拒绝，且不消耗挂起卡、不写 receipt
    for (const badReply of [
      { kind: "answers" as const, answers: { sample_drop_confirm: ["同意按上述设定执行。"] } },
      { kind: "answers" as const, answers: { sample_drop_confirm: [] } },
      { kind: "answers" as const, answers: {} },
      { kind: "answers" as const, answers: { sample_drop_confirm: [SAMPLE_DROP_APPROVE_LABEL, "拒绝，取消该操作"] } },
    ]) {
      let caught: unknown
      try {
        worker.reply(iaId, badReply)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(AnswerReceiptError)
      expect((caught as AnswerReceiptError).code).toBe("answer_invalid")
      expect(worker.pendingInteractions()).toHaveLength(1)
      expect(readAnswerReceipt(w, tid, iaId)).toBeNull()
    }

    // 精确选项仍可正常提交并拒绝（触发强制停止文案）
    worker.reply(iaId, { kind: "answers", answers: { sample_drop_confirm: ["拒绝，取消该操作"] } })
    const refused = await waitForReply("deliver-closed")
    expect(refused.body.success).toBe(false)
    expect(refused.body.contentItems[0].text).toContain("未确认")
    expect(refused.body.contentItems[0].text).toContain(DELIVERY_REFUSAL_STOP_DIRECTIVE)
    expect(worker.pendingInteractions()).toHaveLength(0)

    // 回归护栏 1：原生 item/tool/requestUserInput（即使 isOther=false）仍允许自定义回答文本
    await (worker as any).onServerRequest({
      id: "native-q-1",
      method: "item/tool/requestUserInput",
      params: {
        threadId: tid,
        turnId,
        questions: [{ id: "q1", header: "聚类", question: "按哪层聚类？", isOther: false, options: [{ label: "省份", description: "省级" }] }],
      },
    })
    const nativePending = worker.pendingInteractions()[0]!
    expect(() => worker.reply(nativePending.id, { kind: "answers", answers: { q1: ["按城市层面聚类"] } })).not.toThrow()
    expect(worker.pendingInteractions()).toHaveLength(0)

    // 回归护栏 2：research_spec（isOther=true）仍允许提交自定义修改意见
    await (worker as any).onDynamicTool({
      id: "spec-free-text",
      method: "item/tool/call",
      params: {
        tool: "research_spec",
        threadId: tid,
        turnId,
        arguments: {
          dependent: "y",
          explanatory: ["x"],
          controls: [],
          sample: "N<=100",
          fixedEffects: [],
          clusterBy: [],
          inference: "HC1",
          identification: "ols",
        },
      },
    })
    const specPending = worker.pendingInteractions()[0]!
    expect(() => worker.reply(specPending.id, { kind: "answers", answers: { spec: ["请改为聚类到企业层面"] } })).not.toThrow()
    const specReply = await waitForReply("spec-free-text")
    expect(JSON.parse(specReply.body.contentItems[0].text).userFeedback).toBe("请改为聚类到企业层面")
  } finally {
    await worker.stopAndWait()
  }
}, 60_000)

test("单回合重复拒绝断路器：大删样连续拒绝 2 次后第 3 次直接熔断；跨回合/改主规格/改输入均自动重置", async () => {
  const { w, worker, waitForReply, engineSrc } = createWorkerHarness("drop-breaker")
  const tid = randomUUID()
  let turnId = "turn-breaker-1"
  bindThreadProfile(w, tid, "free")
  ;(worker as any).active.set(tid, turnId)
  confirmMainSpec(
    w,
    tid,
    turnId,
    parseMainSpec({
      dependent: "y",
      explanatory: ["x"],
      controls: [],
      sample: "N<=100",
      fixedEffects: [],
      clusterBy: [],
      inference: "HC1",
      identification: "ols",
      estimand: "ATE",
    }),
  )

  writeAndRunScript(
    w.outputs,
    engineSrc,
    "drop_loop.py",
    `import json, pandas as pd, statsmodels.formula.api as smf
from pathlib import Path
from killstata_econometrics_engine.research import save_result

df_raw = pd.read_csv(Path("inputs/sample.csv") if Path("inputs/sample.csv").exists() else Path("../inputs/sample.csv"))
df_sub = df_raw.iloc[:55].copy()
fit = smf.ols("y ~ x", data=df_sub).fit(cov_type="HC1")
Path("sample_flow.json").write_text(json.dumps({
    "schema": "sample_flow",
    "version": 1,
    "name": "drop",
    "startRows": int(len(df_raw)),
    "finalRows": int(len(df_sub)),
    "steps": [{"reason": "filter", "kind": "sample_filter", "before": int(len(df_raw)), "after": int(len(df_sub)), "dropped": int(len(df_raw) - len(df_sub))}],
}), encoding="utf-8")
save_result(fit, "main.json", data=df_sub)
`,
  )

  const deliverArgs = {
    title: "Breaker Drop Delivery",
    summary: "test refusal circuit breaker",
    files: ["main.json", "sample_flow.json", "drop_loop.py"],
    entrypoint: "drop_loop.py",
    mainResult: "main.json",
    method: { kind: "ols", implementation: "library", library: "statsmodels.ols" },
  }

  const callDeliver = (id: string) =>
    (worker as any).onDynamicTool({
      id,
      method: "item/tool/call",
      params: { tool: "research_deliver", threadId: tid, turnId, arguments: deliverArgs },
    })

  try {
    // 第 1 次拒绝
    await callDeliver("drop-1")
    expect(worker.pendingInteractions()).toHaveLength(1)
    worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { sample_drop_confirm: ["拒绝，取消该操作"] } })
    const r1 = await waitForReply("drop-1")
    expect(r1.body.success).toBe(false)
    expect(r1.body.contentItems[0].text).toContain(DELIVERY_REFUSAL_STOP_DIRECTIVE)

    // 第 2 次拒绝
    await callDeliver("drop-2")
    expect(worker.pendingInteractions()).toHaveLength(1)
    worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { sample_drop_confirm: ["拒绝，取消该操作"] } })
    const r2 = await waitForReply("drop-2")
    expect(r2.body.success).toBe(false)
    expect(r2.body.contentItems[0].text).toContain(DELIVERY_REFUSAL_STOP_DIRECTIVE)

    // 第 3 次：同一回合同一 ackKey 必须直接熔断，严禁再次弹窗！
    await callDeliver("drop-3-tripped")
    expect(worker.pendingInteractions()).toHaveLength(0)
    const r3 = await waitForReply("drop-3-tripped")
    expect(r3.body.success).toBe(false)
    expect(r3.body.contentItems[0].text).toContain("熔断拦截")
    expect(r3.body.contentItems[0].text).toContain(DELIVERY_REFUSAL_STOP_DIRECTIVE)

    // 重置验证 1：同回合修改主规格（specId 变更）-> 断路器自动重置并可正常重新弹窗
    confirmMainSpec(
      w,
      tid,
      turnId,
      parseMainSpec({
        dependent: "y",
        explanatory: ["x"],
        controls: [],
        sample: "修改后的主规格样本说明",
        fixedEffects: [],
        clusterBy: [],
        inference: "HC1",
        identification: "ols",
        estimand: "ATT",
      }),
    )
    await callDeliver("drop-4-after-spec-change")
    expect(worker.pendingInteractions()).toHaveLength(1)
    worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { sample_drop_confirm: ["拒绝，取消该操作"] } })
    await waitForReply("drop-4-after-spec-change")
    await callDeliver("drop-5-after-spec-change-2")
    worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { sample_drop_confirm: ["拒绝，取消该操作"] } })
    await waitForReply("drop-5-after-spec-change-2")
    // 再次确认已在新 spec 下熔断
    await callDeliver("drop-6-tripped-again")
    expect(worker.pendingInteractions()).toHaveLength(0)
    expect((await waitForReply("drop-6-tripped-again")).body.contentItems[0].text).toContain("熔断拦截")

    // 重置验证 2：同回合修改输入文件 -> inputsFingerprint 变更，断路器自动重置
    seedSampleCsv(w.inputs, 100, 3)
    writeAndRunScript(
      w.outputs,
      engineSrc,
      "drop_loop.py",
      readFileSync(path.join(w.outputs, "drop_loop.py"), "utf8"),
    )
    await callDeliver("drop-7-after-input-change")
    expect(worker.pendingInteractions()).toHaveLength(1)
    worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { sample_drop_confirm: ["拒绝，取消该操作"] } })
    await waitForReply("drop-7-after-input-change")
    await callDeliver("drop-8-after-input-change-2")
    worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { sample_drop_confirm: ["拒绝，取消该操作"] } })
    await waitForReply("drop-8-after-input-change-2")
    await callDeliver("drop-9-tripped-again")
    expect(worker.pendingInteractions()).toHaveLength(0)

    // 重置验证 3：回合结束并进入新回合 -> 绝不跨回合误杀，弹窗且用户确认后正常发布交付
    ;(worker as any).onNotification({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } })
    turnId = "turn-breaker-2"
    ;(worker as any).active.set(tid, turnId)
    await callDeliver("drop-10-new-turn")
    expect(worker.pendingInteractions()).toHaveLength(1)
    worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { sample_drop_confirm: [SAMPLE_DROP_APPROVE_LABEL] } })
    const r10 = await waitForReply("drop-10-new-turn")
    expect(r10.body.success).toBe(true)
    const parsed = JSON.parse(r10.body.contentItems[0].text)
    expect(parsed.provenance).toBe("script_reproduced")
    expect(parsed.reproduction.status).toBe("reproduced")
  } finally {
    await worker.stopAndWait()
  }
}, 90_000)

test("单回合重复拒绝断路器：statspai_unverified_confirm 连续拒绝 2 次后熔断，新回合恢复可确认", async () => {
  const { w, worker, waitForReply, engineSrc } = createWorkerHarness("sp-breaker")
  const tid = randomUUID()
  let turnId = "turn-sp-1"
  bindThreadProfile(w, tid, "free")
  ;(worker as any).active.set(tid, turnId)
  confirmMainSpec(
    w,
    tid,
    turnId,
    parseMainSpec({
      dependent: "y",
      explanatory: ["x"],
      controls: [],
      sample: "N=100",
      fixedEffects: [],
      clusterBy: [],
      inference: "HC1",
      identification: "ols",
      estimand: "ATE",
    }),
  )

  writeAndRunScript(
    w.outputs,
    engineSrc,
    "sp_unverified.py",
    `import pandas as pd, statspai as sp
from pathlib import Path
from killstata_econometrics_engine.research import SampleFlow, save_result

df = pd.read_csv(Path("inputs/sample.csv") if Path("inputs/sample.csv").exists() else Path("../inputs/sample.csv"))
flow = SampleFlow(df, name="sample.csv")
_fn = "regress"
fit = getattr(sp, _fn)("y ~ x", data=df, robust="hc1")
save_result(fit, "main.json", data=df, label="main")
flow.save("sample_flow.json")
`,
  )

  const deliverArgs = {
    title: "Tier3 Breaker Test",
    summary: "verify statspai_unverified_confirm breaker",
    files: ["main.json", "sample_flow.json", "sp_unverified.py"],
    entrypoint: "sp_unverified.py",
    mainResult: "main.json",
    method: { kind: "ols", implementation: "library", library: "statspai.regress" },
  }

  const callDeliver = (id: string) =>
    (worker as any).onDynamicTool({
      id,
      method: "item/tool/call",
      params: { tool: "research_deliver", threadId: tid, turnId, arguments: deliverArgs },
    })

  try {
    await callDeliver("sp-1")
    const p1 = worker.pendingInteractions()
    expect(p1).toHaveLength(1)
    expect((p1[0] as any).questions[0].id).toBe("statspai_unverified_confirm")
    // 自由文本拒收
    expect(() => worker.reply(p1[0]!.id, { kind: "answers", answers: { statspai_unverified_confirm: ["同意继续"] } })).toThrow(AnswerReceiptError)
    expect(worker.pendingInteractions()).toHaveLength(1)

    // 显式拒绝 1 次
    worker.reply(p1[0]!.id, { kind: "answers", answers: { statspai_unverified_confirm: ["取消交付"] } })
    const r1 = await waitForReply("sp-1")
    expect(r1.body.success).toBe(false)
    expect(r1.body.contentItems[0].text).toContain(DELIVERY_REFUSAL_STOP_DIRECTIVE)

    // 显式拒绝第 2 次
    await callDeliver("sp-2")
    expect(worker.pendingInteractions()).toHaveLength(1)
    worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { statspai_unverified_confirm: ["取消交付"] } })
    await waitForReply("sp-2")

    // 第 3 次直接熔断拦截
    await callDeliver("sp-3-tripped")
    expect(worker.pendingInteractions()).toHaveLength(0)
    const r3 = await waitForReply("sp-3-tripped")
    expect(r3.body.success).toBe(false)
    expect(r3.body.contentItems[0].text).toContain("熔断拦截")

    // 新回合重置后批准交付成功
    ;(worker as any).onNotification({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } })
    turnId = "turn-sp-2"
    ;(worker as any).active.set(tid, turnId)
    await callDeliver("sp-4-new-turn")
    expect(worker.pendingInteractions()).toHaveLength(1)
    worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { statspai_unverified_confirm: [STATSPAI_APPROVE_LABEL] } })
    const r4 = await waitForReply("sp-4-new-turn")
    expect(r4.body.success).toBe(true)
    expect(JSON.parse(r4.body.contentItems[0].text).provenance).toBe("script_reproduced")
  } finally {
    await worker.stopAndWait()
  }
}, 90_000)

test("纯单元测试：DeliveryConfirmRefusalGuard、validateClosedToolCardAnswers 与提示词/技能纪律约束", () => {
  const guard = new DeliveryConfirmRefusalGuard(2)
  expect(guard.isTripped("t1", "s1", "k1")).toBe(false)
  expect(guard.recordRefusal("t1", "s1", "k1")).toBe(1)
  expect(guard.isTripped("t1", "s1", "k1")).toBe(false)
  expect(guard.recordRefusal("t1", "s1", "k1")).toBe(2)
  expect(guard.isTripped("t1", "s1", "k1")).toBe(true)
  expect(guard.isTripped("t1", "s2", "k1")).toBe(false)
  expect(guard.isTripped("t1", "s1", "k2")).toBe(false)
  guard.clearThread("t1")
  expect(guard.isTripped("t1", "s1", "k1")).toBe(false)

  expect(formatDeliveryConfirmRefusal("sample_drop", false)).toContain("严禁重复调用 research_deliver 或 research_spec")
  expect(formatDeliveryConfirmRefusal("statspai_unverified", true)).toContain("熔断拦截")

  const closedErr = validateClosedToolCardAnswers(
    {
      questions: [{
        id: "c1",
        header: "确认",
        question: "继续？",
        isOther: false,
        options: [{ label: "是", description: "" }, { label: "否", description: "" }],
      }],
    },
    { c1: ["自由文本"] },
  )
  expect(closedErr).not.toBeNull()
  expect(
    validateClosedToolCardAnswers(
      {
        questions: [{
          id: "c1",
          header: "确认",
          question: "继续？",
          isOther: false,
          options: [{ label: "是", description: "" }, { label: "否", description: "" }],
        }],
      },
      { c1: ["是"] },
    ),
  ).toBeNull()

  const base = readFileSync(path.join(paths.harnessRoot, "config/base-instructions.md"), "utf8")
  expect(Buffer.byteLength(base, "utf8")).toBeLessThan(65536)
  expect(base).toContain("<!-- managed-only-start -->")
  expect(base).toContain("<!-- managed-only-end -->")
  const freePart = base.replace(/\n*<!-- managed-only-start -->[\s\S]*?<!-- managed-only-end -->\n*/g, "\n")
  expect(freePart).toContain("from killstata_econometrics_engine.research import read_table, SampleFlow, DataChecks, checked_merge, save_result, fit_fe, fit_panel, fit_iv_2sls")
  expect(freePart).toContain("allow_alternate_sheet=True")
  expect(freePart).toContain("主规格必须严格遵从用户指定")
  expect(freePart).toContain("严禁连续 5 次以上微补丁反复重跑")
  expect(freePart).toContain("`research_deliver` 重放通过且 `research_report` 完成后立即总结收尾结束本回合")

  const panelSkill = readFileSync(path.join(paths.harnessRoot, "skills/panel-fe/SKILL.md"), "utf8")
  expect(panelSkill).toContain('fixef_rm="singleton"')
  expect(panelSkill).toContain('fixef_rm="none"')
})
