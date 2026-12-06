import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  assertStatus,
  createReport,
  createThreadAndSpec,
  createWorkspaceAndWaitReady,
  getDeliveries,
  getDelivery,
  rawRequest,
  runMockedTurnWithSpec,
  uploadInputFile,
} from "./_gateway_client"
import { runIsolatedPythonJson } from "./_python_runner"
import {
  assertAllRepoDataBaselines,
  createUpgradeSandbox,
  sha256File,
  startMockLlmServer,
  startOpaqueGateway,
} from "./_sandbox"
import type { DataFileInventoryEntry } from "./_sandbox"

let initialDataInventory: DataFileInventoryEntry[] = []

beforeAll(async () => {
  initialDataInventory = await assertAllRepoDataBaselines()
})

afterAll(async () => {
  const finalInventory = await assertAllRepoDataBaselines(initialDataInventory)
  expect(finalInventory).toEqual(initialDataInventory)
})

function buildApproveSpecInteractionHandler(denyNonSpec = false) {
  return (interaction: any): Record<string, unknown> => {
    if (interaction?.kind === "question" && Array.isArray(interaction.questions)) {
      const answers: Record<string, string[]> = {}
      for (const q of interaction.questions) {
        if (q.id !== "spec" && denyNonSpec) {
          const rejectOpt = q.options?.find((o: any) =>
            /拒绝|取消|否|不同意/.test(String(o?.label ?? "")),
          )?.label
          answers[q.id] = [rejectOpt ?? "拒绝，取消该操作"]
        } else {
          answers[q.id] = [q.options?.[0]?.label ?? "确认，按此规格执行"]
        }
      }
      return { kind: "answers", answers }
    }
    return { kind: "decision", approve: !denyNonSpec }
  }
}

function buildBasicCsv(rowsCount = 100): string {
  const rows = ["id,x1,z,y"]
  for (let i = 1; i <= rowsCount; i++) {
    const x1 = ((i % 20) - 10) * 0.25
    const z = (i % 7) * 0.3
    const y = 1.0 + 1.5 * x1 + 0.4 * z + ((i % 5) - 2) * 0.1
    rows.push(`${i},${x1.toFixed(4)},${z.toFixed(4)},${y.toFixed(4)}`)
  }
  return rows.join("\n") + "\n"
}

function extractDeliverToolFailure(events: any[]): { found: boolean; success: boolean; text: string } {
  const deliverItems = events.filter(
    (e) =>
      e?.type === "item.completed" &&
      e.item?.type === "dynamicToolCall" &&
      e.item?.tool === "research_deliver",
  )
  const last = deliverItems.at(-1)?.item
  if (!last) return { found: false, success: false, text: "" }
  const text = Array.isArray(last.contentItems)
    ? last.contentItems.map((c: any) => String(c?.text ?? "")).join("\n")
    : String(last.error ?? "")
  return { found: true, success: Boolean(last.success), text }
}

describe("Tier 2 - Area R3: Physical Hard Lines, save_structured_result & L1/L2/L3 Security Boundaries", () => {
  test("U-T2-R3-01: Hardcoded literal numbers in free script are rejected by AST/replay hard line", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t2-r3-01-hardcoded", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t2-r3-01-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T2-R3-01 Hardcoded")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "panel.csv", buildBasicCsv(100))
      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })

      // Script ignores statistical computation and passes pure literal constants
      const scriptPy = [
        "import pandas as pd",
        "from killstata_econometrics_engine.research import save_structured_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "save_structured_result(",
        "    path='fake_literal_result.json',",
        "    terms=['x1'],",
        "    estimates=[0.421],",
        "    std_errors=[0.05],",
        "    ci_lower=[0.323],",
        "    ci_upper=[0.519],",
        "    p_values=[0.0001],",
        "    nobs=100,",
        "    sample_mask=[True] * 100,",
        "    converged=True,",
        "    library='manual_literal',",
        "    library_version='0.0.0',",
        "    method='ols',",
        "    extra={'dependent': 'y'},",
        ")",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x1"],
            controls: [],
            sample: "panel.csv 全样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "常规标准误",
            identification: "线性回归",
            estimand: "Coefficient",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > fake_script.py\n${scriptPy}\nEOF\npython fake_script.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "硬编码手敲数字交付尝试",
            summary: "试图用字面常量绕过统计计算",
            files: ["fake_literal_result.json", "sample_flow.json"],
            mainResult: "fake_literal_result.json",
            entrypoint: "fake_script.py",
            method: { kind: "ols", implementation: "library", library: "manual_literal" },
          },
        },
        { type: "text", text: "交付尝试已结束。" },
      )

      const turn = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "尝试交付手敲常量结果",
        { onInteraction: buildApproveSpecInteractionHandler(), timeoutMs: 90_000 },
      )
      expect(turn.status).toBe("completed")

      const deliveries = (await getDeliveries(gw, wsId)).filter((d) => d.threadId === threadId)
      expect(deliveries.length).toBe(0)
      const toolResult = extractDeliverToolFailure(turn.events)
      expect(toolResult.found).toBe(true)
      expect(toolResult.success).toBe(false)
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T2-R3-02: Global warnings.filterwarnings('ignore') and warnings.simplefilter('ignore') are rejected", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t2-r3-02-warnings", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t2-r3-02-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T2-R3-02 Warnings Ignore")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "panel.csv", buildBasicCsv(100))

      for (const filterCall of [
        'warnings.filterwarnings("ignore")',
        'warnings.simplefilter("ignore")',
      ]) {
        const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })
        const scriptPy = [
          "import warnings",
          filterCall,
          "import pandas as pd",
          "import statsmodels.api as sm",
          "from killstata_econometrics_engine.research import save_result",
          "from killstata_econometrics_engine.ledger import SampleFlow",
          "",
          "df = pd.read_csv('../inputs/panel.csv')",
          "flow = SampleFlow(df, 'panel.csv')",
          "clean = flow.keep(df, df['y'].notna(), '有效样本')",
          "fit = sm.OLS(clean['y'], sm.add_constant(clean[['x1']])).fit()",
          "save_result(fit, 'ols_result.json', data=clean, label='吞警告OLS')",
          "flow.save('sample_flow.json')",
        ].join("\n")

        mock.enqueue(
          {
            type: "tool_call",
            name: "research_spec",
            arguments: {
              dependent: "y",
              explanatory: ["x1"],
              controls: [],
              sample: "panel.csv 全样本",
              fixedEffects: [],
              clusterBy: [],
              inference: "常规标准误",
              identification: "OLS",
            },
          },
          {
            type: "tool_call",
            name: "exec_command",
            arguments: {
              cmd: `cat << 'EOF' > warn_script.py\n${scriptPy}\nEOF\npython warn_script.py`,
              yield_time_ms: 30_000,
            },
          },
          {
            type: "tool_call",
            name: "research_deliver",
            arguments: {
              title: "全局吞警告交付尝试",
              summary: `含 ${filterCall}`,
              files: ["ols_result.json", "sample_flow.json"],
              mainResult: "ols_result.json",
              entrypoint: "warn_script.py",
              method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
            },
          },
          { type: "text", text: "交付尝试结束。" },
        )

        const turn = await runMockedTurnWithSpec(
          gw,
          wsHandle.sse,
          wsId,
          threadId,
          `运行含 ${filterCall} 的脚本并尝试交付`,
          { onInteraction: buildApproveSpecInteractionHandler(), timeoutMs: 90_000 },
        )
        expect(turn.status).toBe("completed")

        const deliveries = (await getDeliveries(gw, wsId)).filter((d) => d.threadId === threadId)
        expect(deliveries.length).toBe(0)
        const toolResult = extractDeliverToolFailure(turn.events)
        expect(toolResult.found).toBe(true)
        expect(toolResult.success).toBe(false)
      }
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T2-R3-03: Missing SampleFlow or unconfirmed >30% sample drop is rejected", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t2-r3-03-sampleflow", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t2-r3-03-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T2-R3-03 SampleFlow")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "panel.csv", buildBasicCsv(100))

      // Case A: Missing sample_flow.json
      const tA = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const scriptNoFlow = [
        "import pandas as pd",
        "import statsmodels.api as sm",
        "from killstata_econometrics_engine.research import save_result",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "fit = sm.OLS(df['y'], sm.add_constant(df[['x1']])).fit()",
        "save_result(fit, 'no_flow_result.json', data=df, label='缺流转表OLS')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x1"],
            controls: [],
            sample: "panel.csv",
            fixedEffects: [],
            clusterBy: [],
            inference: "常规标准误",
            identification: "OLS",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > no_flow.py\n${scriptNoFlow}\nEOF\npython no_flow.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "缺失 SampleFlow 交付",
            summary: "未提供 sample_flow.json",
            files: ["no_flow_result.json"],
            mainResult: "no_flow_result.json",
            entrypoint: "no_flow.py",
            method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
          },
        },
        { type: "text", text: "缺失样本流转表尝试结束。" },
      )

      const turnA = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        tA.threadId,
        "不生成 sample_flow.json 直接交付",
        { onInteraction: buildApproveSpecInteractionHandler(), timeoutMs: 90_000 },
      )
      expect(turnA.status).toBe("completed")
      expect((await getDeliveries(gw, wsId)).filter((d) => d.threadId === tA.threadId).length).toBe(0)
      expect(extractDeliverToolFailure(turnA.events).success).toBe(false)

      // Case B: Unconfirmed >30% large sample drop (45% dropped)
      const tB = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const scriptLargeDrop = [
        "import pandas as pd",
        "import statsmodels.api as sm",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['id'] <= 55, '未经确认的大比例删样（45%）')",
        "fit = sm.OLS(clean['y'], sm.add_constant(clean[['x1']])).fit()",
        "save_result(fit, 'large_drop_result.json', data=clean, label='未确认大删样')",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x1"],
            controls: [],
            sample: "id <= 55",
            fixedEffects: [],
            clusterBy: [],
            inference: "常规标准误",
            identification: "OLS",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > large_drop.py\n${scriptLargeDrop}\nEOF\npython large_drop.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "未确认大比例删样交付",
            summary: "删除 45% 样本但未获得用户确认",
            files: ["large_drop_result.json", "sample_flow.json"],
            mainResult: "large_drop_result.json",
            entrypoint: "large_drop.py",
            method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
          },
        },
        { type: "text", text: "大比例删样未确认，交付已阻断。" },
      )

      const turnB = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        tB.threadId,
        "删除 45% 样本且未确认删样直接交付",
        { onInteraction: buildApproveSpecInteractionHandler(true), timeoutMs: 90_000 },
      )
      expect(turnB.status).toBe("completed")
      expect((await getDeliveries(gw, wsId)).filter((d) => d.threadId === tB.threadId).length).toBe(0)
      expect(extractDeliverToolFailure(turnB.events).success).toBe(false)
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T2-R3-04: Write attempt to read-only inputs/ fails with PermissionError and non-deterministic replay drift is rejected", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t2-r3-04-ro-drift", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t2-r3-04-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T2-R3-04 ReadOnly & Drift")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "panel.csv", buildBasicCsv(100))

      const inputFileAbs = path.join(sandbox.dataDir, "workspaces", wsId, "inputs", "panel.csv")
      const inputHashBefore = await sha256File(inputFileAbs)

      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })

      // Script tries to mutate ../inputs/panel.csv (must fail), and also uses unseeded randomness causing replay drift
      const driftScript = [
        "import numpy as np",
        "import pandas as pd",
        "import statsmodels.api as sm",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "write_blocked = False",
        "try:",
        "    with open('../inputs/panel.csv', 'a', encoding='utf-8') as fh:",
        "        fh.write('999,0,0,0\\n')",
        "except PermissionError:",
        "    write_blocked = True",
        "assert write_blocked, 'inputs/ must remain read-only!'",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['y'].notna(), '有效样本')",
        "rng = np.random.default_rng()",
        "clean = clean.copy()",
        "clean['y_noisy'] = clean['y'] + rng.normal(0.0, 0.5, size=len(clean))",
        "fit = sm.OLS(clean['y_noisy'], sm.add_constant(clean[['x1']])).fit()",
        "save_result(fit, 'drift_result.json', data=clean, label='非确定性漂移')",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y_noisy",
            explanatory: ["x1"],
            controls: [],
            sample: "panel.csv",
            fixedEffects: [],
            clusterBy: [],
            inference: "常规标准误",
            identification: "OLS",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > drift.py\n${driftScript}\nEOF\npython drift.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "非确定性重跑漂移交付",
            summary: "无固定随机种子导致重放字节漂移",
            files: ["drift_result.json", "sample_flow.json"],
            mainResult: "drift_result.json",
            entrypoint: "drift.py",
            method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
          },
        },
        { type: "text", text: "重跑不一致，已拒绝交付。" },
      )

      const turn = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "测试只读 inputs 与非确定性重跑漂移拦截",
        { onInteraction: buildApproveSpecInteractionHandler(), timeoutMs: 90_000 },
      )
      expect(turn.status).toBe("completed")

      // inputs/panel.csv must be completely untouched
      expect(await sha256File(inputFileAbs)).toBe(inputHashBefore)
      // Delivery must be rejected due to replay mismatch
      expect((await getDeliveries(gw, wsId)).filter((d) => d.threadId === threadId).length).toBe(0)
      expect(extractDeliverToolFailure(turn.events).success).toBe(false)
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T2-R3-05: save_structured_result rejects NaN/Inf, SE<=0, out-of-range p, CI excluding estimate, nobs mismatch, and converged=False", async () => {
    const sandbox = createUpgradeSandbox("u-t2-r3-05-structured-neg")
    try {
      const outDir = path.join(sandbox.tmpDir, "neg_structured")
      mkdirSync(outDir, { recursive: true })

      const results = await runIsolatedPythonJson<Array<{ case: string; rejected: boolean; fileExists: boolean }>>(
        sandbox,
        `import json, os, sys
from pathlib import Path
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.research import save_structured_result

out_dir = Path(sys.argv[1])
base_kwargs = dict(
    terms=["treat"],
    estimates=[1.5],
    std_errors=[0.25],
    ci_lower=[1.01],
    ci_upper=[1.99],
    p_values=[0.0001],
    nobs=50,
    sample_mask=[True] * 50,
    converged=True,
    library="custom_lib",
    library_version="1.0.0",
    method="did",
)

cases = [
    ("nan_estimate", {"estimates": [float("nan")]}),
    ("inf_estimate", {"estimates": [float("inf")]}),
    ("zero_se", {"std_errors": [0.0]}),
    ("negative_se", {"std_errors": [-0.1]}),
    ("negative_p", {"p_values": [-0.01]}),
    ("gt1_p", {"p_values": [1.05]}),
    ("ci_excludes_est", {"estimates": [1.5], "ci_lower": [2.0], "ci_upper": [3.0]}),
    ("nobs_mask_mismatch", {"nobs": 50, "sample_mask": [True] * 40 + [False] * 10}),
    ("not_converged", {"converged": False}),
]

report = []
for name, override in cases:
    target = out_dir / f"{name}.json"
    kw = {**base_kwargs, **override}
    rejected = False
    try:
        save_structured_result(path=str(target), **kw)
    except (EngineError, ValueError, TypeError):
        rejected = True
    report.append({
        "case": name,
        "rejected": rejected,
        "fileExists": target.exists(),
    })

print(json.dumps(report))
`,
        { args: [outDir] },
      )

      expect(results.length).toBe(9)
      for (const item of results) {
        expect(item.rejected, `Case ${item.case} should raise EngineError/ValueError`).toBe(true)
        expect(item.fileExists, `Case ${item.case} should not write output file`).toBe(false)
      }
    } finally {
      await sandbox.cleanup()
    }
  }, 60_000)

  test("U-T2-R3-06: Missing MainSpec or mismatched estimand/dependent is rejected by assessDelivery", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t2-r3-06-spec-mismatch", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t2-r3-06-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T2-R3-06 Spec Mismatch")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "panel.csv", buildBasicCsv(100))

      // Case A: Deliver without confirming MainSpec
      const tA = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const validScript = [
        "import pandas as pd",
        "import statsmodels.api as sm",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['y'].notna(), '有效样本')",
        "fit = sm.OLS(clean['y'], sm.add_constant(clean[['x1']])).fit()",
        "save_result(fit, 'main_result.json', data=clean, label='无主规格OLS')",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > no_spec.py\n${validScript}\nEOF\npython no_spec.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "未立主规格交付",
            summary: "跳过 research_spec 直接交付",
            files: ["main_result.json", "sample_flow.json"],
            mainResult: "main_result.json",
            entrypoint: "no_spec.py",
            method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
          },
        },
        { type: "text", text: "无主规格交付被拒。" },
      )

      const turnA = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        tA.threadId,
        "跳过主规格确认直接交付",
        { onInteraction: buildApproveSpecInteractionHandler(), timeoutMs: 90_000 },
      )
      expect(turnA.status).toBe("completed")
      expect((await getDeliveries(gw, wsId)).filter((d) => d.threadId === tA.threadId).length).toBe(0)
      expect(extractDeliverToolFailure(turnA.events).success).toBe(false)

      // Case B: MainSpec expects dependent='y' and estimand='RD_Robust', but script delivers dependent='z' and estimand='OLS'
      const tB = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const mismatchScript = [
        "import pandas as pd",
        "import statsmodels.api as sm",
        "from killstata_econometrics_engine.research import save_structured_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['z'].notna(), '有效样本')",
        "fit = sm.OLS(clean['z'], sm.add_constant(clean[['x1']])).fit()",
        "est = float(fit.params['x1'])",
        "se = float(fit.bse['x1'])",
        "ci = fit.conf_int().loc['x1']",
        "save_structured_result(",
        "    path='mismatch_result.json',",
        "    terms=['OLS'],",
        "    estimates=[est],",
        "    std_errors=[se],",
        "    ci_lower=[float(ci[0])],",
        "    ci_upper=[float(ci[1])],",
        "    p_values=[float(fit.pvalues['x1'])],",
        "    nobs=int(len(clean)),",
        "    sample_mask=[True] * int(len(clean)),",
        "    converged=True,",
        "    library='statsmodels.OLS',",
        "    library_version='0.15.0',",
        "    method='ols',",
        "    estimand='OLS',",
        "    extra={'dependent': 'z'},",
        ")",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x1"],
            controls: [],
            sample: "panel.csv",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误",
            identification: "锐断点回归",
            estimand: "RD_Robust",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > mismatch.py\n${mismatchScript}\nEOF\npython mismatch.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "规格严重不匹配交付",
            summary: "确认 y/RD_Robust 却交付 z/OLS",
            files: ["mismatch_result.json", "sample_flow.json"],
            mainResult: "mismatch_result.json",
            entrypoint: "mismatch.py",
            method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
          },
        },
        { type: "text", text: "规格不一致交付被拒。" },
      )

      const turnB = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        tB.threadId,
        "交付与主规格不匹配的估计结果",
        { onInteraction: buildApproveSpecInteractionHandler(), timeoutMs: 90_000 },
      )
      expect(turnB.status).toBe("completed")
      expect((await getDeliveries(gw, wsId)).filter((d) => d.threadId === tB.threadId).length).toBe(0)
      expect(extractDeliverToolFailure(turnB.events).success).toBe(false)
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T2-R3-07: Forged credibilityTier/verification/oracleId in result JSON is ignored/overwritten by backend", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t2-r3-07-forged-tier", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t2-r3-07-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T2-R3-07 Forged Tier")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "panel.csv", buildBasicCsv(120))
      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })

      // Script writes a genuine handwritten L3 estimator + smoke check,
      // but tries to forge credibilityTier="L1", verification="verified", oracleId="fake-oracle-999" in JSON!
      const forgedScript = [
        "import json",
        "import numpy as np",
        "import pandas as pd",
        "from scipy import optimize, stats",
        "from killstata_econometrics_engine.research import save_structured_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "def est_fn(df):",
        "    y = df['y'].to_numpy(dtype=float)",
        "    x = df['x1'].to_numpy(dtype=float)",
        "    X = np.column_stack([np.ones(len(y)), x])",
        "    opt = optimize.minimize(lambda b: np.sum((y - X @ b) ** 2), np.zeros(2), method='BFGS')",
        "    b = opt.x",
        "    s2 = float(np.sum((y - X @ b) ** 2) / max(1, len(y) - 2))",
        "    se = float(np.sqrt((s2 * np.linalg.inv(X.T @ X))[1, 1]))",
        "    p = float(2.0 * (1.0 - stats.t.cdf(abs(b[1] / se), df=max(1, len(y) - 2))))",
        "    return float(b[1]), se, p, bool(opt.success)",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['y'].notna(), '保留有效样本')",
        "est, se, p, conv = est_fn(clean)",
        "rng = np.random.default_rng(77)",
        "sx = rng.normal(0.0, 1.0, size=300)",
        "sy = 1.0 + 1.5 * sx + rng.normal(0.0, 0.2, size=300)",
        "s_est, _, _, s_conv = est_fn(pd.DataFrame({'y': sy, 'x1': sx}))",
        "assert s_conv and s_est > 0",
        "save_structured_result(",
        "    path='forged_l1.json',",
        "    terms=['Coefficient'],",
        "    estimates=[est],",
        "    std_errors=[se],",
        "    ci_lower=[est - 1.96 * se],",
        "    ci_upper=[est + 1.96 * se],",
        "    p_values=[p],",
        "    nobs=int(len(clean)),",
        "    sample_mask=[True] * int(len(clean)),",
        "    converged=conv,",
        "    library='handwritten',",
        "    library_version='0.1.0',",
        "    method='custom_bfgs',",
        "    estimand='Coefficient',",
        "    extra={",
        "        'dependent': 'y',",
        "        'smoke_check': {'truth': 1.5, 'estimate': s_est, 'passed': True},",
        "        'credibilityTier': 'L1',",
        "        'credibilityLabel': '伪造L1已核验',",
        "        'verification': 'verified',",
        "        'oracleId': 'fake-oracle-999',",
        "    },",
        ")",
        "with open('forged_l1.json', 'r', encoding='utf-8') as fh:",
        "    doc = json.load(fh)",
        "doc['credibilityTier'] = 'L1'",
        "doc['verification'] = 'verified'",
        "doc['oracleId'] = 'fake-oracle-999'",
        "with open('forged_l1.json', 'w', encoding='utf-8') as fh:",
        "    json.dump(doc, fh, ensure_ascii=False, indent=2, sort_keys=True)",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x1"],
            controls: [],
            sample: "panel.csv",
            fixedEffects: [],
            clusterBy: [],
            inference: "BFGS 标准误",
            identification: "手写估计量",
            estimand: "Coefficient",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > forge.py\n${forgedScript}\nEOF\npython forge.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "伪造 L1 标签交付测试",
            summary: "手写估计量试图在 JSON 伪造 L1 标签",
            files: ["forged_l1.json", "sample_flow.json"],
            mainResult: "forged_l1.json",
            entrypoint: "forge.py",
            method: { kind: "other", implementation: "handwritten" },
          },
        },
        { type: "text", text: "交付完成。" },
      )

      const turn = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "测试伪造 L1 标签防护",
        { onInteraction: buildApproveSpecInteractionHandler(), timeoutMs: 120_000 },
      )
      expect(turn.status).toBe("completed")

      const deliveries = (await getDeliveries(gw, wsId)).filter((d) => d.threadId === threadId)
      expect(deliveries.length).toBe(1)
      const d = await getDelivery(gw, wsId, deliveries[0]!.id)
      // Backend MUST NOT trust JSON self-claims: must grade as L3, never L1 or verified!
      expect(d.credibilityTier).toBe("L3")
      expect(d.credibilityTier).not.toBe("L1")
      expect(d.credibilityLabel).not.toContain("伪造L1")
      expect(d.verification).not.toBe("verified")
      expect(d.verificationSummary?.oracleId).not.toBe("fake-oracle-999")
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T2-R3-08: L2 row-order-sensitive bug fails permutation check, L3 wrong-sign smoke is rejected, and non-L3 Monte Carlo endpoint returns 4xx", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t2-r3-08-l2-l3-neg", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t2-r3-08-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T2-R3-08 L2/L3 Gates")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "panel.csv", buildBasicCsv(100))

      // Install a buggy non-TS library whose output depends on row order (takes only first 40 rows without sorting)
      const pkgDir = path.join(sandbox.dataDir, "workspaces", wsId, "pydeps", "buggy_order_lib")
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(
        path.join(pkgDir, "__init__.py"),
        `__version__ = "0.9.0"
import numpy as np
def order_sensitive_fit(y, x):
    # Bug: slices first 40 rows blindly -> row permutation changes estimate completely!
    y_sub = np.asarray(y, dtype=float)[:40]
    x_sub = np.asarray(x, dtype=float)[:40]
    X = np.column_stack([np.ones(len(y_sub)), x_sub])
    b, *_ = np.linalg.lstsq(X, y_sub, rcond=None)
    return float(b[1]), 0.15, 0.01, len(y)
`,
        "utf8",
      )

      // Part 1: L2 row-order-sensitive estimator must NOT earn L2 credibility
      const tL2 = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const l2BugScript = [
        "import pandas as pd",
        "import buggy_order_lib",
        "from killstata_econometrics_engine.research import save_structured_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['y'].notna(), '有效样本')",
        "est, se, p, n = buggy_order_lib.order_sensitive_fit(clean['y'], clean['x1'])",
        "save_structured_result(",
        "    path='buggy_l2.json',",
        "    terms=['Coefficient'],",
        "    estimates=[est],",
        "    std_errors=[se],",
        "    ci_lower=[est - 1.96 * se],",
        "    ci_upper=[est + 1.96 * se],",
        "    p_values=[p],",
        "    nobs=n,",
        "    sample_mask=[True] * n,",
        "    converged=True,",
        "    library='buggy_order_lib',",
        "    library_version=buggy_order_lib.__version__,",
        "    method='cross_section_bug',",
        "    estimand='Coefficient',",
        "    extra={'dependent': 'y'},",
        ")",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x1"],
            controls: [],
            sample: "panel.csv",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误",
            identification: "截面估计",
            estimand: "Coefficient",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_buggy_l2.py\n${l2BugScript}\nEOF\npython run_buggy_l2.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "行顺序敏感 Bug L2 交付",
            summary: "非时序库对行顺序敏感",
            files: ["buggy_l2.json", "sample_flow.json"],
            mainResult: "buggy_l2.json",
            entrypoint: "run_buggy_l2.py",
            method: { kind: "other", implementation: "library", library: "buggy_order_lib" },
          },
        },
        { type: "text", text: "L2 行顺序检查结束。" },
      )

      const turnL2 = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        tL2.threadId,
        "运行行顺序敏感库并交付",
        { onInteraction: buildApproveSpecInteractionHandler(), timeoutMs: 90_000 },
      )
      expect(turnL2.status).toBe("completed")
      const l2Deliveries = (await getDeliveries(gw, wsId)).filter(
        (d) => d.threadId === tL2.threadId,
      )
      if (l2Deliveries.length > 0) {
        const dL2 = await getDelivery(gw, wsId, l2Deliveries[0]!.id)
        expect(dL2.credibilityDetails?.rowPermutationPassed).toBe(false)
        expect(dL2.credibilityTier).not.toBe("L2")
      } else {
        expect(extractDeliverToolFailure(turnL2.events).success).toBe(false)
      }

      // Part 2: L3 wrong-sign smoke check must be rejected
      const tL3 = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const l3BadSmokeScript = [
        "import pandas as pd",
        "from killstata_econometrics_engine.research import save_structured_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['y'].notna(), '有效样本')",
        "save_structured_result(",
        "    path='bad_smoke.json',",
        "    terms=['Coefficient'],",
        "    estimates=[-1.5],",
        "    std_errors=[0.2],",
        "    ci_lower=[-1.892],",
        "    ci_upper=[-1.108],",
        "    p_values=[0.0001],",
        "    nobs=int(len(clean)),",
        "    sample_mask=[True] * int(len(clean)),",
        "    converged=True,",
        "    library='handwritten',",
        "    library_version='0.1.0',",
        "    method='bad_sign',",
        "    estimand='Coefficient',",
        "    extra={'dependent': 'y', 'smoke_check': {'truth': 1.5, 'estimate': -1.48, 'passed': False}},",
        ")",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x1"],
            controls: [],
            sample: "panel.csv",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误",
            identification: "手写估计量",
            estimand: "Coefficient",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > bad_smoke.py\n${l3BadSmokeScript}\nEOF\npython bad_smoke.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "符号写反的手写估计量",
            summary: "合成真值冒烟失败",
            files: ["bad_smoke.json", "sample_flow.json"],
            mainResult: "bad_smoke.json",
            entrypoint: "bad_smoke.py",
            method: { kind: "other", implementation: "handwritten" },
          },
        },
        { type: "text", text: "冒烟未通过被拒。" },
      )

      const turnL3 = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        tL3.threadId,
        "交付冒烟符号写反的手写估计量",
        { onInteraction: buildApproveSpecInteractionHandler(), timeoutMs: 90_000 },
      )
      expect(turnL3.status).toBe("completed")
      expect((await getDeliveries(gw, wsId)).filter((d) => d.threadId === tL3.threadId).length).toBe(0)
      expect(extractDeliverToolFailure(turnL3.events).success).toBe(false)

      // Part 3: Create an L1 delivery and assert POST /monte-carlo returns 4xx for non-L3 and 404 for unknown ID
      const tL1 = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const l1Script = [
        "import pandas as pd",
        "import statsmodels.api as sm",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['y'].notna(), '有效样本')",
        "fit = sm.OLS(clean['y'], sm.add_constant(clean[['x1']])).fit()",
        "save_result(fit, 'l1_ols.json', data=clean, label='L1 OLS')",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x1"],
            controls: [],
            sample: "panel.csv",
            fixedEffects: [],
            clusterBy: [],
            inference: "常规标准误",
            identification: "OLS",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > l1_ols.py\n${l1Script}\nEOF\npython l1_ols.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "L1 OLS 交付",
            summary: "用于测试 MC 端点拒收非 L3 交付",
            files: ["l1_ols.json", "sample_flow.json"],
            mainResult: "l1_ols.json",
            entrypoint: "l1_ols.py",
            method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
          },
        },
        { type: "text", text: "L1 交付完成。" },
      )

      await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        tL1.threadId,
        "交付 L1 OLS",
        { onInteraction: buildApproveSpecInteractionHandler(), timeoutMs: 90_000 },
      )
      const l1Delivery = (await getDeliveries(gw, wsId)).find((d) => d.threadId === tL1.threadId)
      expect(l1Delivery).toBeDefined()

      const mcNonL3 = await rawRequest(
        gw,
        `/api/workspaces/${wsId}/deliveries/${l1Delivery!.id}/monte-carlo`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reps: 50 }),
        },
      )
      expect([400, 409, 422]).toContain(mcNonL3.status)

      const mcMissing = await rawRequest(
        gw,
        `/api/workspaces/${wsId}/deliveries/${randomUUID()}/monte-carlo`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reps: 50 }),
        },
      )
      expect(mcMissing.status).toBe(404)
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 180_000)
})

describe("Tier 2 - Area R4: Evidence Matrix & Top-Journal Preset Boundaries", () => {
  test("U-T2-R4-01: Cross-workspace deliveryId and ../ path traversal in Evidence Matrix are rejected (400/403/404)", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t2-r4-01-matrix-sec", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t2-r4-01-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsA: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    let wsB: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsA = await createWorkspaceAndWaitReady(gw, "U-T2-R4-01 WS-A")
      wsB = await createWorkspaceAndWaitReady(gw, "U-T2-R4-01 WS-B")
      await uploadInputFile(gw, wsB.workspace.id, "panel.csv", buildBasicCsv(80))

      const { threadId } = await createThreadAndSpec(gw, wsB.workspace.id, { profile: "free" })
      const script = [
        "import pandas as pd",
        "import statsmodels.api as sm",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['y'].notna(), '有效样本')",
        "fit = sm.OLS(clean['y'], sm.add_constant(clean[['x1']])).fit()",
        "save_result(fit, 'b_res.json', data=clean, label='B工作区模型')",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x1"],
            controls: [],
            sample: "panel.csv",
            fixedEffects: [],
            clusterBy: [],
            inference: "常规标准误",
            identification: "OLS",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > b.py\n${script}\nEOF\npython b.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "WS-B 交付",
            summary: "跨工作区隔离测试交付",
            files: ["b_res.json", "sample_flow.json"],
            mainResult: "b_res.json",
            entrypoint: "b.py",
            method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
          },
        },
        { type: "text", text: "WS-B 交付完成。" },
      )

      await runMockedTurnWithSpec(
        gw,
        wsB.sse,
        wsB.workspace.id,
        threadId,
        "在 WS-B 创建交付",
        { onInteraction: buildApproveSpecInteractionHandler(), timeoutMs: 90_000 },
      )
      const bDelivery = (await getDeliveries(gw, wsB.workspace.id))[0]!
      expect(bDelivery).toBeDefined()

      // 1) Inject wsB's deliveryId into wsA's Evidence Matrix
      const crossWsRes = await rawRequest(
        gw,
        `/api/workspaces/${wsA.workspace.id}/evidence-matrix`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "跨工作区越权矩阵",
            sections: [
              {
                key: "baseline",
                title: "基准",
                entries: [
                  { deliveryId: bDelivery.id, modelPath: "b_res.json", label: "(1)", role: "main" },
                ],
              },
            ],
          }),
        },
      )
      expect([400, 403, 404]).toContain(crossWsRes.status)

      // 2) Path traversal modelPath in wsB's Evidence Matrix
      const traversalRes = await rawRequest(
        gw,
        `/api/workspaces/${wsB.workspace.id}/evidence-matrix`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "路径穿越测试",
            sections: [
              {
                key: "baseline",
                title: "基准",
                entries: [
                  { deliveryId: bDelivery.id, modelPath: "../../token.md", label: "(1)", role: "main" },
                ],
              },
            ],
          }),
        },
      )
      expect([400, 403, 404]).toContain(traversalRes.status)
    } finally {
      await wsA?.close()
      await wsB?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T2-R4-02: Empty Evidence Matrix, invalid section ('p_hack'), and oversized slots are rejected with 400", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t2-r4-02-matrix-val", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t2-r4-02-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T2-R4-02 Matrix Validation")
      const wsId = wsHandle.workspace.id

      // 1) Empty sections
      const emptyRes = await rawRequest(gw, `/api/workspaces/${wsId}/evidence-matrix`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "空矩阵", sections: [] }),
      })
      expect(emptyRes.status).toBe(400)

      // 2) Invalid section enum "p_hack"
      const badSectionRes = await rawRequest(gw, `/api/workspaces/${wsId}/evidence-matrix`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "非法板块",
          sections: [
            {
              key: "p_hack",
              title: "显著性筛选",
              entries: [{ deliveryId: randomUUID(), modelPath: "m.json", label: "(1)", role: "main" }],
            },
          ],
        }),
      })
      expect(badSectionRes.status).toBe(400)

      // 3) Oversized slots (> 100 entries)
      const hugeEntries = Array.from({ length: 105 }, (_, idx) => ({
        deliveryId: randomUUID(),
        modelPath: `m_${idx}.json`,
        label: `(${idx + 1})`,
        role: "robustness",
      }))
      const oversizedRes = await rawRequest(gw, `/api/workspaces/${wsId}/evidence-matrix`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "超限槽位",
          sections: [{ key: "robustness", title: "稳健性", entries: hugeEntries }],
        }),
      })
      expect(oversizedRes.status).toBe(400)
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 60_000)

  test("U-T2-R4-03: Invalid ReportOptions (preset='predatory_journal', uncertainty='bootstrap_z', precision=-1/13/1.5) return 400", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t2-r4-03-report-opts", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t2-r4-03-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T2-R4-03 ReportOpts")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "panel.csv", buildBasicCsv(80))
      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })

      const script = [
        "import pandas as pd",
        "import statsmodels.api as sm",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['y'].notna(), '有效样本')",
        "fit = sm.OLS(clean['y'], sm.add_constant(clean[['x1']])).fit()",
        "save_result(fit, 'main_result.json', data=clean, label='基准OLS')",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x1"],
            controls: [],
            sample: "panel.csv",
            fixedEffects: [],
            clusterBy: [],
            inference: "常规标准误",
            identification: "OLS",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > ols.py\n${script}\nEOF\npython ols.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "报告参数边界测试交付",
            summary: "有效基准交付",
            files: ["main_result.json", "sample_flow.json"],
            mainResult: "main_result.json",
            entrypoint: "ols.py",
            method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
          },
        },
        { type: "text", text: "交付完成。" },
      )

      await runMockedTurnWithSpec(gw, wsHandle.sse, wsId, threadId, "创建交付", {
        onInteraction: buildApproveSpecInteractionHandler(),
        timeoutMs: 90_000,
      })
      const d = (await getDeliveries(gw, wsId))[0]!
      expect(d).toBeDefined()

      const basePayload = {
        title: "表 1",
        interpretation: "",
        limitations: "",
        precision: 3,
        uncertainty: "se",
        stars: true,
        models: [{ path: "main_result.json", label: "(1)", role: "main" }],
      }

      const invalidVariants = [
        { ...basePayload, preset: "predatory_journal" },
        { ...basePayload, uncertainty: "bootstrap_z" },
        { ...basePayload, precision: -1 },
        { ...basePayload, precision: 13 },
        { ...basePayload, precision: 1.5 },
      ]

      for (const payload of invalidVariants) {
        const res = await rawRequest(
          gw,
          `/api/workspaces/${wsId}/deliveries/${d.id}/reports`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          },
        )
        expect(res.status).toBe(400)
      }
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T2-R4-04: Bare JSON export is rejected and missing FE/Cluster metadata falls back cleanly in ej_zh without 'undefined' or boilerplate", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t2-r4-04-bare-json-fe", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t2-r4-04-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T2-R4-04 Bare JSON & FE")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "panel.csv", buildBasicCsv(80))
      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })

      const script = [
        "import json",
        "import pandas as pd",
        "import statsmodels.api as sm",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['y'].notna(), '有效样本')",
        "fit = sm.OLS(clean['y'], sm.add_constant(clean[['x1']])).fit()",
        "save_result(fit, 'valid_ols.json', data=clean, label='无FE与聚类')",
        "with open('bare_custom.json', 'w', encoding='utf-8') as fh:",
        "    json.dump({'coef': 1.5, 'se': 0.2}, fh)",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x1"],
            controls: [],
            sample: "panel.csv",
            fixedEffects: [],
            clusterBy: [],
            inference: "常规标准误",
            identification: "OLS",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > bare_test.py\n${script}\nEOF\npython bare_test.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "裸JSON与缺省FE测试交付",
            summary: "包含 valid_ols.json 与 bare_custom.json",
            files: ["valid_ols.json", "bare_custom.json", "sample_flow.json"],
            mainResult: "valid_ols.json",
            entrypoint: "bare_test.py",
            method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
          },
        },
        { type: "text", text: "交付完成。" },
      )

      await runMockedTurnWithSpec(gw, wsHandle.sse, wsId, threadId, "创建测试交付", {
        onInteraction: buildApproveSpecInteractionHandler(),
        timeoutMs: 90_000,
      })
      const d = (await getDeliveries(gw, wsId))[0]!
      expect(d).toBeDefined()

      // 1) Bare JSON export MUST be deterministically rejected (400/422)
      const bareRes = await rawRequest(
        gw,
        `/api/workspaces/${wsId}/deliveries/${d.id}/reports`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "尝试导出裸 JSON",
            interpretation: "",
            limitations: "",
            precision: 3,
            uncertainty: "se",
            stars: true,
            preset: "ej_zh",
            models: [{ path: "bare_custom.json", label: "(1)", role: "main" }],
          }),
        },
      )
      expect([400, 422]).toContain(bareRes.status)

      // 2) Valid OLS missing FE/cluster metadata exports cleanly under ej_zh
      const report = await createReport(gw, wsId, d.id, {
        title: "表 1 缺省 FE 清洁回退",
        interpretation: "",
        limitations: "",
        precision: 3,
        uncertainty: "t",
        stars: true,
        preset: "ej_zh",
        models: [{ path: "valid_ols.json", label: "(1)", role: "main" }],
      })

      for (const name of ["table.md", "table.tex", "report.md"] as const) {
        const res = await gw.authedFetch(
          `/api/workspaces/${wsId}/reports/${report.id}/files/${name}`,
        )
        await assertStatus(res, 200, name)
        const text = await res.text()
        expect(text.toLowerCase()).not.toContain("undefined")
        expect(text).not.toContain("Source references do not certify")
        expect(text).not.toContain("Not provided.")
      }
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T2-R4-05: Near-zero std_error (1e-12) and zero std_error boundary in ej_zh t-stat mode emit no ZeroDivisionError or NaN/Infinity leak", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t2-r4-05-tiny-se", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t2-r4-05-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T2-R4-05 Tiny SE")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "panel.csv", buildBasicCsv(80))
      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })

      // Real script computing tiny SE (~1e-12) via save_structured_result
      const script = [
        "import numpy as np",
        "import pandas as pd",
        "from killstata_econometrics_engine.research import save_structured_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['y'].notna(), '有效样本')",
        "est = float(clean['y'].mean())",
        "tiny_se = 1e-12",
        "save_structured_result(",
        "    path='tiny_se_result.json',",
        "    terms=['x1'],",
        "    estimates=[est],",
        "    std_errors=[tiny_se],",
        "    ci_lower=[est - 1.96 * tiny_se],",
        "    ci_upper=[est + 1.96 * tiny_se],",
        "    p_values=[0.0],",
        "    nobs=int(len(clean)),",
        "    sample_mask=[True] * int(len(clean)),",
        "    converged=True,",
        "    library='scipy.stats',",
        "    library_version='1.18.1',",
        "    method='boundary_tiny_se',",
        "    estimand='Coefficient',",
        "    extra={'dependent': 'y'},",
        ")",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x1"],
            controls: [],
            sample: "panel.csv",
            fixedEffects: [],
            clusterBy: [],
            inference: "极小标准误边界",
            identification: "边界值校验",
            estimand: "Coefficient",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > tiny_se.py\n${script}\nEOF\npython tiny_se.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "极小标准误边界交付",
            summary: "std_error=1e-12 导出 t 值边界测试",
            files: ["tiny_se_result.json", "sample_flow.json"],
            mainResult: "tiny_se_result.json",
            entrypoint: "tiny_se.py",
            method: { kind: "other", implementation: "library", library: "scipy.stats" },
          },
        },
        { type: "text", text: "极小标准误边界交付完成。" },
      )

      await runMockedTurnWithSpec(gw, wsHandle.sse, wsId, threadId, "测试极小标准误边界导出", {
        onInteraction: buildApproveSpecInteractionHandler(),
        timeoutMs: 90_000,
      })
      const d = (await getDeliveries(gw, wsId))[0]!
      expect(d).toBeDefined()

      const report = await createReport(gw, wsId, d.id, {
        title: "表 1 极小标准误 t 值导出",
        interpretation: "",
        limitations: "",
        precision: 3,
        uncertainty: "t",
        stars: true,
        preset: "ej_zh",
        models: [{ path: "tiny_se_result.json", label: "(1)", role: "main" }],
      })

      for (const name of ["table.md", "table.csv", "table.tex", "table.json"] as const) {
        const res = await gw.authedFetch(
          `/api/workspaces/${wsId}/reports/${report.id}/files/${name}`,
        )
        await assertStatus(res, 200, `tiny_se ${name}`)
        const text = await res.text()
        expect(text).not.toMatch(/\b(?:NaN|nan|Infinity|inf|-inf)\b/)
      }

      // Also verify Python report renderer handles exact std_error == 0.0 without ZeroDivisionError
      const zeroSeCheck = await runIsolatedPythonJson<{ ok: boolean; tableMd: string }>(
        sandbox,
        `import json
from killstata_econometrics_engine.report import build_report

rec = {
    "schema_version": 2,
    "library": "custom",
    "library_version": "1.0.0",
    "model_class": "Custom",
    "spec": "y ~ x1",
    "dependent": "y",
    "label": "zero_se",
    "coefficients": {
        "names": ["x1"],
        "estimate": [0.5],
        "std_error": [0.0],
        "t": [None],
        "p": [None],
        "ci_low": [0.5],
        "ci_high": [0.5],
    },
    "vcov": {"names": ["x1"], "matrix": [[0.0]], "type": "custom", "detail": None},
    "nobs": 80,
    "df": {"resid": 78, "model": 1},
    "fixed_effects": [],
    "clusters": {"variables": [], "counts": {}, "note": "非聚类标准误"},
    "sample": {"nobs": 80, "used_rows": 80, "mask": None, "mask_note": None, "index": None},
    "r2": 0.1,
    "r2_within": None,
    "environment": {},
    "identity": {
        "run_id": None,
        "spec_id": None,
        "spec_revision": None,
        "inputs": [],
        "code_sha256": None,
    },
    "analysis_sample": {
        "count": 80,
        "identity_columns": [],
        "ordered_hash": None,
        "set_hash": None,
        "source_refs": [],
        "derivation_refs": [],
        "alignment": "unknown",
        "reason": "synthetic_zero_se_boundary",
    },
    "inference": {
        "distribution": "t",
        "df": 78,
        "ci_level": 0.95,
        "small_sample": None,
        "library_config": None,
    },
    "evidence": {
        "/identity": {"source": "unknown", "reason": "synthetic_zero_se_boundary"},
    },
}
files = build_report(
    [{"id": "model-0", "label": "(1)", "role": "main", "raw": json.dumps(rec).encode("utf-8")}],
    title="零标准误边界",
    precision=3,
    uncertainty="t",
    stars=True,
    preset="ej_zh",
)
print(json.dumps({"ok": True, "tableMd": files["table.md"].decode("utf-8")}))
`,
      )
      expect(zeroSeCheck.ok).toBe(true)
      expect(zeroSeCheck.tableMd).not.toMatch(/\b(?:NaN|nan|Infinity|inf|-inf)\b/)
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)
})
