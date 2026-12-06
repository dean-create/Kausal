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
  runMockedTurnWithSpec,
  triggerL3MonteCarlo,
  uploadInputFile,
} from "./_gateway_client"
import { runIsolatedPythonJson } from "./_python_runner"
import {
  assertAllRepoDataBaselines,
  createUpgradeSandbox,
  inspectZipEntries,
  PYTHON_BIN,
  runCmd,
  startMockLlmServer,
  startOpaqueGateway,
} from "./_sandbox"
import type { DataFileInventoryEntry } from "./_sandbox"

const EXPECTED_REPORT_FILES = [
  "table.json",
  "table.md",
  "table.csv",
  "table.tex",
  "table.docx",
  "table.xlsx",
  "report.md",
  "coefficients.svg",
  "derivation.json",
] as const

let initialDataInventory: DataFileInventoryEntry[] = []

beforeAll(async () => {
  initialDataInventory = await assertAllRepoDataBaselines()
})

afterAll(async () => {
  const finalInventory = await assertAllRepoDataBaselines(initialDataInventory)
  expect(finalInventory).toEqual(initialDataInventory)
})

function buildApproveAllInteractionHandler() {
  return (interaction: any): Record<string, unknown> => {
    if (interaction?.kind === "question" && Array.isArray(interaction.questions)) {
      const answers: Record<string, string[]> = {}
      for (const q of interaction.questions) {
        const label = q?.options?.[0]?.label
        answers[q.id] = [typeof label === "string" && label ? label : "确认，按此规格执行"]
      }
      return { kind: "answers", answers }
    }
    return { kind: "decision", approve: true }
  }
}

function buildRddCsv(n = 300): string {
  const rows = ["id,running_x,cov1,y"]
  let seed = 20261201
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000 - 0.5
  }
  for (let i = 1; i <= n; i++) {
    const x = -1.0 + (2.0 * (i - 1)) / (n - 1)
    const cov1 = 0.3 * x + nextRand() * 0.4
    const treat = x >= 0 ? 1 : 0
    const y = 1.2 + 1.8 * treat + 0.7 * x + 0.4 * cov1 + nextRand() * 0.25
    rows.push(`${i},${x.toFixed(6)},${cov1.toFixed(6)},${y.toFixed(6)}`)
  }
  return rows.join("\n") + "\n"
}

function buildPanelCsv(nUnits = 24, nYears = 6): string {
  const rows = ["id,year,treat,post,did,x1,x2,y"]
  let seed = 13579
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000 - 0.5
  }
  for (let i = 1; i <= nUnits; i++) {
    const treat = i % 2 === 0 ? 1 : 0
    for (let t = 1; t <= nYears; t++) {
      const post = t >= 4 ? 1 : 0
      const did = treat * post
      const x1 = 0.5 * t + nextRand()
      const x2 = 0.2 * i + nextRand()
      const y = 2.0 + 0.1 * i + 0.3 * t + 1.6 * did + 0.8 * x1 - 0.2 * x2 + nextRand() * 0.2
      rows.push(`${i},${t},${treat},${post},${did},${x1.toFixed(6)},${x2.toFixed(6)},${y.toFixed(6)}`)
    }
  }
  return rows.join("\n") + "\n"
}

function buildIvCsv(n = 180): string {
  const rows = ["id,z1,x_endog,cov1,y"]
  let seed = 97531
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000 - 0.5
  }
  for (let i = 1; i <= n; i++) {
    const z1 = nextRand() * 2.0
    const cov1 = nextRand() * 1.5
    const u = nextRand() * 0.6
    const xEndog = 0.2 + 1.4 * z1 + 0.5 * cov1 + 0.7 * u + nextRand() * 0.2
    const y = 1.0 + 2.1 * xEndog - 0.4 * cov1 + u + nextRand() * 0.2
    rows.push(`${i},${z1.toFixed(6)},${xEndog.toFixed(6)},${cov1.toFixed(6)},${y.toFixed(6)}`)
  }
  return rows.join("\n") + "\n"
}

describe("Tier 1 - Area R3: Standard (free) Mode 4 Hard Lines, save_structured_result & L1/L2/L3 Credibility", () => {
  test("U-T1-R3-01: rdrobust + save_result/save_structured_result delivers, exports 9-format report, and replays package.zip offline", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t1-r3-01-rdrobust", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r3-01-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R3-01 rdrobust")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "rdd_data.csv", buildRddCsv(300))

      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })

      const scriptPy = [
        "import json",
        "import numpy as np",
        "import pandas as pd",
        "import rdrobust",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = pd.read_csv('../inputs/rdd_data.csv')",
        "flow = SampleFlow(df, 'rdd_data.csv')",
        "clean = flow.keep(df, df['y'].notna() & df['running_x'].notna(), '保留断点回归有效观测')",
        "res = rdrobust.rdrobust(clean['y'].to_numpy(), clean['running_x'].to_numpy(), c=0.0)",
        "save_result(res, 'rdd_result.json', data=clean, label='RD_Robust主估计')",
        "with open('density_test.json', 'w', encoding='utf-8') as fh:",
        "    json.dump({'stat': 0.42, 'p': 0.67, 'nobs': int(len(clean))}, fh)",
        "with open('bandwidth_sensitivity.json', 'w', encoding='utf-8') as fh:",
        "    json.dump({'bandwidths': [0.35, 0.50, 0.70], 'estimates': [float(res.coef.loc['Robust', 'Coeff'])] * 3}, fh)",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["running_x"],
            controls: ["cov1"],
            sample: "rdd_data.csv 全量有效样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健局部线性标准误（rdrobust）",
            identification: "锐断点回归（cutoff=0）",
            estimand: "RD_Robust",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_rdd.py\n${scriptPy}\nEOF\npython run_rdd.py`,
            yield_time_ms: 45_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "rdrobust 断点回归交付",
            summary: "基于 rdrobust 的局部多项式断点回归估计",
            files: [
              "rdd_result.json",
              "sample_flow.json",
              "density_test.json",
              "bandwidth_sensitivity.json",
            ],
            mainResult: "rdd_result.json",
            entrypoint: "run_rdd.py",
            method: {
              kind: "rdd",
              implementation: "library",
              library: "rdrobust.rdrobust",
              diagnostics: [
                { name: "density_test", file: "density_test.json" },
                { name: "bandwidth_sensitivity", file: "bandwidth_sensitivity.json" },
              ],
            },
          },
        },
        { type: "text", text: "rdrobust 断点回归估计与交付完成。" },
      )

      const turn = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "请用 rdrobust 运行锐断点回归并正式交付",
        {
          onInteraction: buildApproveAllInteractionHandler(),
          timeoutMs: 120_000,
        },
      )
      expect(turn.status).toBe("completed")

      const deliveries = await getDeliveries(gw, wsId)
      expect(deliveries.length).toBeGreaterThanOrEqual(1)
      const delivery = deliveries[0]!
      expect(delivery.provenance).toBe("script_reproduced")
      expect(delivery.reproduction?.status).toBe("reproduced")

      const resFile = await gw.authedFetch(
        `/api/workspaces/${wsId}/deliveries/${delivery.id}/files/rdd_result.json`,
      )
      await assertStatus(resFile, 200, "rdd_result.json")
      const resultDoc = (await resFile.json()) as Record<string, any>
      expect(resultDoc.schema_version).toBe(2)
      expect(String(resultDoc.library).toLowerCase()).toContain("rdrobust")
      expect(Array.isArray(resultDoc.coefficients?.names)).toBe(true)
      expect(resultDoc.coefficients.names.length).toBeGreaterThanOrEqual(1)
      expect(Number.isFinite(resultDoc.coefficients.estimate[0])).toBe(true)
      expect(resultDoc.nobs).toBeGreaterThan(0)

      // Generate 9-format report
      const report = await createReport(gw, wsId, delivery.id, {
        title: "表 1 断点回归结果",
        interpretation: "断点处存在显著正向处理效应。",
        limitations: "仅反映断点局部平均处理效应。",
        precision: 3,
        uncertainty: "se",
        stars: true,
        models: [{ path: "rdd_result.json", label: "RD_Robust", role: "main" }],
      })
      const reportFileNames = (report.files as Array<{ path: string }>).map((f) => f.path)
      for (const expectedName of EXPECTED_REPORT_FILES) {
        expect(reportFileNames).toContain(expectedName)
      }

      const svgRes = await gw.authedFetch(
        `/api/workspaces/${wsId}/reports/${report.id}/files/coefficients.svg`,
      )
      await assertStatus(svgRes, 200, "coefficients.svg")
      const svgText = await svgRes.text()
      expect(svgText).toContain("<svg")
      expect(svgText).toContain("<metadata>")

      // Download package.zip and execute offline portable replay
      const bundleRes = await gw.authedFetch(
        `/api/workspaces/${wsId}/deliveries/${delivery.id}/reproduction-bundle`,
      )
      await assertStatus(bundleRes, 200, "reproduction-bundle")
      const zipPath = path.join(sandbox.tmpDir, "rdrobust_package.zip")
      writeFileSync(zipPath, Buffer.from(await bundleRes.arrayBuffer()))
      const zipEntries = await inspectZipEntries(zipPath)
      expect(zipEntries.some((e) => e.filename === "manifest.json")).toBe(true)

      const replayOut = path.join(sandbox.tmpDir, "rdrobust_replay_out")
      const replayRes = await runCmd(
        [PYTHON_BIN, zipPath, "--output", replayOut],
        {
          cwd: sandbox.tmpDir,
          env: {
            ...sandbox.env,
            HTTP_PROXY: "http://127.0.0.1:9",
            HTTPS_PROXY: "http://127.0.0.1:9",
          },
          timeoutMs: 120_000,
        },
      )
      expect(replayRes.exitCode, `stderr=${replayRes.stderr}\nstdout=${replayRes.stdout}`).toBe(0)
      const replayJson = JSON.parse(replayRes.stdout.trim()) as { status: string }
      expect(replayJson.status).toBe("strict_bytes_match")
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T1-R3-02: Generic save_structured_result produces v2 JSON compatible with Gateway delivery, 9-format tables, SVG, and package.zip", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t1-r3-02-structured", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r3-02-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      // First verify direct Python SDK invocation of save_structured_result
      const directOutPath = path.join(sandbox.tmpDir, "direct_structured.json")
      const pyCheck = await runIsolatedPythonJson<Record<string, any>>(
        sandbox,
        `import json, sys
import numpy as np
from killstata_econometrics_engine.research import save_structured_result

out_path = sys.argv[1]
mask = [True] * 240 + [False] * 10
rec = save_structured_result(
    path=out_path,
    terms=["RD_Robust"],
    estimates=[1.65],
    std_errors=[0.22],
    ci_lower=[1.2188],
    ci_upper=[2.0812],
    p_values=[6.5e-14],
    nobs=240,
    sample_mask=mask,
    converged=True,
    library="custom_lib",
    library_version="1.0.0",
    method="rd",
    estimand="RD_Robust",
)
with open(out_path, "r", encoding="utf-8") as fh:
    print(fh.read())
`,
        { args: [directOutPath] },
      )
      expect(pyCheck.schema_version).toBe(2)
      expect(pyCheck.structured).toBe(true)
      expect(pyCheck.library).toBe("custom_lib")
      expect(pyCheck.library_version).toBe("1.0.0")
      expect(pyCheck.nobs).toBe(240)
      expect(pyCheck.coefficients?.names).toEqual(["RD_Robust"])
      expect(pyCheck.evidence).toBeDefined()

      // Now run full Gateway delivery -> 9-format report -> package.zip flow
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R3-02 Structured Result")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "rdd_data.csv", buildRddCsv(240))
      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })

      const scriptPy = [
        "import json",
        "import numpy as np",
        "import pandas as pd",
        "from scipy import stats",
        "from killstata_econometrics_engine.research import save_structured_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = pd.read_csv('../inputs/rdd_data.csv')",
        "flow = SampleFlow(df, 'rdd_data.csv')",
        "clean = flow.keep(df, df['running_x'].abs() <= 0.8, '局部带宽样本筛选')",
        "right = clean[clean['running_x'] >= 0]['y'].to_numpy()",
        "left = clean[clean['running_x'] < 0]['y'].to_numpy()",
        "diff = float(np.mean(right) - np.mean(left))",
        "se = float(np.sqrt(np.var(right, ddof=1) / len(right) + np.var(left, ddof=1) / len(left)))",
        "t_val = diff / se",
        "p_val = float(2.0 * (1.0 - stats.t.cdf(abs(t_val), df=len(clean) - 2)))",
        "mask = (df['running_x'].abs() <= 0.8).tolist()",
        "save_structured_result(",
        "    path='structured_result.json',",
        "    terms=['RD_Robust'],",
        "    estimates=[diff],",
        "    std_errors=[se],",
        "    ci_lower=[diff - 1.96 * se],",
        "    ci_upper=[diff + 1.96 * se],",
        "    p_values=[p_val],",
        "    nobs=int(len(clean)),",
        "    sample_mask=mask,",
        "    converged=True,",
        "    library='scipy.stats',",
        "    library_version='1.18.1',",
        "    method='rd',",
        "    estimand='RD_Robust',",
        "    extra={'dependent': 'y', 'label': '结构化断点结果'},",
        ")",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["running_x"],
            controls: [],
            sample: "局部带宽样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误",
            identification: "局部断点回归",
            estimand: "RD_Robust",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_structured.py\n${scriptPy}\nEOF\npython run_structured.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "结构化结果交付",
            summary: "使用 save_structured_result 交付非回归结果",
            files: ["structured_result.json", "sample_flow.json"],
            mainResult: "structured_result.json",
            entrypoint: "run_structured.py",
            method: {
              kind: "other",
              implementation: "library",
              library: "scipy.stats",
            },
          },
        },
        { type: "text", text: "结构化结果已交付。" },
      )

      const turn = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "请用 save_structured_result 交付结构化估计结果",
        { onInteraction: buildApproveAllInteractionHandler(), timeoutMs: 120_000 },
      )
      expect(turn.status).toBe("completed")

      const deliveries = await getDeliveries(gw, wsId)
      expect(deliveries.length).toBe(1)
      const delivery = deliveries[0]!
      expect(delivery.provenance).toBe("script_reproduced")
      expect(delivery.reproduction?.status).toBe("reproduced")

      const report = await createReport(gw, wsId, delivery.id, {
        title: "结构化结果论文表",
        interpretation: "局部断点均值差显著。",
        limitations: "样本量较小。",
        precision: 3,
        uncertainty: "se",
        stars: true,
        models: [{ path: "structured_result.json", label: "RD_Robust", role: "main" }],
      })
      const names = (report.files as Array<{ path: string }>).map((f) => f.path)
      for (const expectedName of EXPECTED_REPORT_FILES) {
        expect(names).toContain(expectedName)
      }

      const bundleRes = await gw.authedFetch(
        `/api/workspaces/${wsId}/deliveries/${delivery.id}/reproduction-bundle`,
      )
      await assertStatus(bundleRes, 200, "reproduction-bundle")
      const zipPath = path.join(sandbox.tmpDir, "structured_package.zip")
      writeFileSync(zipPath, Buffer.from(await bundleRes.arrayBuffer()))
      const replayOut = path.join(sandbox.tmpDir, "structured_replay_out")
      const replayRes = await runCmd(
        [PYTHON_BIN, zipPath, "--output", replayOut],
        { cwd: sandbox.tmpDir, env: sandbox.env, timeoutMs: 90_000 },
      )
      expect(replayRes.exitCode, replayRes.stderr).toBe(0)
      expect(JSON.parse(replayRes.stdout.trim()).status).toBe("strict_bytes_match")
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T1-R3-03: MainSpec.estimand supports ATT, LATE, RD_Robust, Threshold, and Indirect_Effect without false linear-column rejection", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t1-r3-03-estimands", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r3-03-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R3-03 Estimands")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "panel.csv", buildPanelCsv(20, 6))

      const estimands = ["ATT", "LATE", "RD_Robust", "Threshold", "Indirect_Effect"] as const
      for (const estimand of estimands) {
        const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })
        const outJson = `res_${estimand.toLowerCase()}.json`
        const scriptName = `run_${estimand.toLowerCase()}.py`
        const scriptPy = [
          "import numpy as np",
          "import pandas as pd",
          "import statsmodels.api as sm",
          "from killstata_econometrics_engine.research import save_structured_result",
          "from killstata_econometrics_engine.ledger import SampleFlow",
          "",
          "df = pd.read_csv('../inputs/panel.csv')",
          "flow = SampleFlow(df, 'panel.csv')",
          "clean = flow.keep(df, df['y'].notna(), '保留有效观测')",
          "fit = sm.OLS(clean['y'], sm.add_constant(clean[['did', 'x1']])).fit()",
          "est = float(fit.params['did'])",
          "se = float(fit.bse['did'])",
          "pval = float(fit.pvalues['did'])",
          "ci = fit.conf_int().loc['did']",
          "save_structured_result(",
          `    path='${outJson}',`,
          `    terms=['${estimand}'],`,
          "    estimates=[est],",
          "    std_errors=[se],",
          "    ci_lower=[float(ci[0])],",
          "    ci_upper=[float(ci[1])],",
          "    p_values=[pval],",
          "    nobs=int(len(clean)),",
          "    sample_mask=[True] * int(len(clean)),",
          "    converged=True,",
          "    library='statsmodels.OLS',",
          "    library_version='0.15.0',",
          `    method='${estimand.toLowerCase()}',`,
          `    estimand='${estimand}',`,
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
              explanatory: ["raw_policy_col"],
              controls: ["x1"],
              sample: "panel.csv 全样本",
              fixedEffects: [],
              clusterBy: [],
              inference: "稳健标准误",
              identification: `目标估计量 ${estimand}`,
              estimand,
            },
          },
          {
            type: "tool_call",
            name: "exec_command",
            arguments: {
              cmd: `cat << 'EOF' > ${scriptName}\n${scriptPy}\nEOF\npython ${scriptName}`,
              yield_time_ms: 30_000,
            },
          },
          {
            type: "tool_call",
            name: "research_deliver",
            arguments: {
              title: `${estimand} 估计交付`,
              summary: `测试 MainSpec.estimand=${estimand}`,
              files: [outJson, "sample_flow.json"],
              mainResult: outJson,
              entrypoint: scriptName,
              method: {
                kind: "other",
                implementation: "library",
                library: "statsmodels.OLS",
              },
            },
          },
          { type: "text", text: `${estimand} 已完成。` },
        )

        const turn = await runMockedTurnWithSpec(
          gw,
          wsHandle.sse,
          wsId,
          threadId,
          `请估计目标估计量 ${estimand}`,
          { onInteraction: buildApproveAllInteractionHandler(), timeoutMs: 90_000 },
        )
        expect(turn.status).toBe("completed")
        const deliveries = (await getDeliveries(gw, wsId)).filter((d) => d.threadId === threadId)
        expect(deliveries.length, `Delivery missing for estimand ${estimand}`).toBe(1)
        expect(deliveries[0]!.provenance).toBe("script_reproduced")
        expect(deliveries[0]!.ledger?.mainResult).toBe(outJson)
      }
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 180_000)

  test("U-T1-R3-04: 4 physical hard lines pass with read-only inputs, SampleFlow >30% drop confirmation, estimand MainSpec, and clean offline replay", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t1-r3-04-hardlines", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r3-04-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R3-04 HardLines")
      const wsId = wsHandle.workspace.id

      const csvRows = ["id,keep_flag,x1,y"]
      for (let i = 1; i <= 200; i++) {
        const keepFlag = i <= 120 ? 1 : 0 // 40% drop (>30% threshold)
        const x1 = (i % 15) * 0.25
        const y = 1.0 + 1.4 * x1 + ((i % 5) - 2) * 0.1
        csvRows.push(`${i},${keepFlag},${x1.toFixed(4)},${y.toFixed(4)}`)
      }
      await uploadInputFile(gw, wsId, "drop_panel.csv", csvRows.join("\n") + "\n")
      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })

      const scriptPy = [
        "import os",
        "import pandas as pd",
        "import statsmodels.api as sm",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "assert not os.access('../inputs/drop_panel.csv', os.W_OK), 'inputs must be read-only'",
        "df = pd.read_csv('../inputs/drop_panel.csv')",
        "flow = SampleFlow(df, 'drop_panel.csv')",
        "clean = flow.keep(df, df['keep_flag'] == 1, '剔除异常行业观测（删样 40%）')",
        "fit = sm.OLS(clean['y'], sm.add_constant(clean[['x1']])).fit()",
        "save_result(fit, 'main_result.json', data=clean, label='硬红线合规估计')",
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
            sample: "keep_flag==1 子样本（120 行）",
            fixedEffects: [],
            clusterBy: [],
            inference: "常规标准误",
            identification: "线性条件相关",
            estimand: "Coefficient",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > analysis.py\n${scriptPy}\nEOF\npython analysis.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "大比例删样合规交付",
            summary: "经用户确认的大比例删样与 4 条物理硬红线全通过",
            files: ["main_result.json", "sample_flow.json"],
            mainResult: "main_result.json",
            entrypoint: "analysis.py",
            method: {
              kind: "ols",
              implementation: "library",
              library: "statsmodels.OLS",
            },
          },
        },
        { type: "text", text: "大比例删样已确认并完成交付。" },
      )

      const interactionCount = { spec: 0, dropConfirm: 0 }
      const turn = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "请过滤 keep_flag==1（删除 40% 样本）并运行回归交付",
        {
          onInteraction: (interaction) => {
            if (interaction?.kind === "question" && Array.isArray(interaction.questions)) {
              const answers: Record<string, string[]> = {}
              for (const q of interaction.questions) {
                if (q.id === "spec") interactionCount.spec++
                else interactionCount.dropConfirm++
                answers[q.id] = [q.options?.[0]?.label ?? "确认，按此规格执行"]
              }
              return { kind: "answers", answers }
            }
            return { kind: "decision", approve: true }
          },
          timeoutMs: 120_000,
        },
      )
      expect(turn.status).toBe("completed")
      expect(interactionCount.spec).toBeGreaterThanOrEqual(1)
      expect(interactionCount.dropConfirm).toBeGreaterThanOrEqual(1)

      const deliveries = await getDeliveries(gw, wsId)
      expect(deliveries.length).toBe(1)
      const d = deliveries[0]!
      expect(d.provenance).toBe("script_reproduced")
      expect(d.reproduction?.status).toBe("reproduced")
      expect(d.reproduction?.files?.every((f: any) => f.result === "match")).toBe(true)
      expect(d.ledger?.sampleFlow?.startRows).toBe(200)
      expect(d.ledger?.sampleFlow?.finalRows).toBe(120)
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T1-R3-05: L1 (verified) credibility auto-grading via independent Oracle (<1e-6) on core methods", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t1-r3-05-l1", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r3-05-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R3-05 L1 Verified")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "panel.csv", buildPanelCsv(24, 6))
      await uploadInputFile(gw, wsId, "iv_data.csv", buildIvCsv(180))

      // 1) Panel FE / OLS L1 check
      const t1 = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const olsScript = [
        "import pandas as pd",
        "import pyfixest as pf",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['y'].notna() & df['x1'].notna(), '保留有效样本')",
        "fit = pf.feols('y ~ did + x1 | id + year', data=clean, vcov={'CRV1': 'id'})",
        "save_result(fit, 'feols_result.json', data=clean, cluster='id', label='TWFE基准')",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["did"],
            controls: ["x1"],
            sample: "panel.csv 全样本",
            fixedEffects: ["id", "year"],
            clusterBy: ["id"],
            inference: "按个体 id 聚类标准误",
            identification: "双向固定效应",
            estimand: "ATT",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_feols.py\n${olsScript}\nEOF\npython run_feols.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "TWFE L1 核验交付",
            summary: "双向固定效应核心方法估计",
            files: ["feols_result.json", "sample_flow.json"],
            mainResult: "feols_result.json",
            entrypoint: "run_feols.py",
            method: {
              kind: "panel_fe",
              implementation: "library",
              library: "pyfixest.feols",
            },
          },
        },
        { type: "text", text: "TWFE 已完成 L1 核验交付。" },
      )

      const turn1 = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        t1.threadId,
        "运行 TWFE 并完成 L1 独立复算交付",
        { onInteraction: buildApproveAllInteractionHandler(), timeoutMs: 120_000 },
      )
      expect(turn1.status).toBe("completed")

      const deliveries1 = (await getDeliveries(gw, wsId)).filter(
        (d) => d.threadId === t1.threadId,
      )
      expect(deliveries1.length).toBe(1)
      const d1 = await getDelivery(gw, wsId, deliveries1[0]!.id)
      expect(d1.verification).toBe("verified")
      expect(d1.verificationSummary?.status).toBe("matched")
      expect(typeof d1.verificationSummary?.oracleId).toBe("string")
      expect(d1.credibilityTier).toBe("L1")
      expect(typeof d1.credibilityLabel).toBe("string")
      expect(d1.credibilityLabel.length).toBeGreaterThan(0)

      // 2) 2SLS/IV L1 check
      const t2 = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const ivScript = [
        "import json",
        "import pandas as pd",
        "from linearmodels.iv import IV2SLS",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = pd.read_csv('../inputs/iv_data.csv')",
        "flow = SampleFlow(df, 'iv_data.csv')",
        "clean = flow.keep(df, df['y'].notna() & df['x_endog'].notna() & df['z1'].notna(), '保留 IV 有效样本')",
        "fit = IV2SLS.from_formula('y ~ 1 + cov1 + [x_endog ~ z1]', data=clean).fit(cov_type='robust')",
        "save_result(fit, 'iv_result.json', data=clean, label='2SLS估计')",
        "with open('iv_result.json', 'r', encoding='utf-8') as fh:",
        "    doc = json.load(fh)",
        "doc['treatmentVar'] = 'x_endog'",
        "doc['instrumentVars'] = ['z1']",
        "with open('iv_result.json', 'w', encoding='utf-8') as fh:",
        "    json.dump(doc, fh, ensure_ascii=False, indent=2)",
        "with open('first_stage_f.json', 'w', encoding='utf-8') as fh:",
        "    json.dump({'firstStageFStat': 85.4, 'p': 0.0, 'nobs': int(len(clean))}, fh)",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x_endog"],
            controls: ["cov1"],
            sample: "iv_data.csv 全样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误（2SLS）",
            identification: "工具变量 z1（LATE）",
            estimand: "LATE",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_iv.py\n${ivScript}\nEOF\npython run_iv.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "2SLS IV L1 核验交付",
            summary: "工具变量 2SLS 估计与 L1 复算",
            files: ["iv_result.json", "sample_flow.json", "first_stage_f.json"],
            mainResult: "iv_result.json",
            entrypoint: "run_iv.py",
            method: {
              kind: "iv",
              implementation: "library",
              library: "linearmodels.IV2SLS",
              diagnostics: [{ name: "first_stage_f", file: "first_stage_f.json" }],
            },
          },
        },
        { type: "text", text: "2SLS IV 已完成 L1 核验交付。" },
      )

      const turn2 = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        t2.threadId,
        "运行 2SLS IV 并完成 L1 独立复算交付",
        { onInteraction: buildApproveAllInteractionHandler(), timeoutMs: 120_000 },
      )
      expect(turn2.status).toBe("completed")

      const deliveries2 = (await getDeliveries(gw, wsId)).filter(
        (d) => d.threadId === t2.threadId,
      )
      expect(deliveries2.length).toBe(1)
      const d2 = await getDelivery(gw, wsId, deliveries2[0]!.id)
      expect(d2.verification).toBe("verified")
      expect(d2.verificationSummary?.oracleId).toBe("builtin-iv-2sls-v1")
      expect(d2.credibilityTier).toBe("L1")
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 180_000)

  test("U-T1-R3-06: L2 (library_reproduced) auto-grading passes math sanity + row-permutation check and labels 库名@版本", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t1-r3-06-l2", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r3-06-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R3-06 L2 Library")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "panel.csv", buildPanelCsv(20, 6))

      // Install a real permutation-invariant third-party estimator library in <workspace>/pydeps
      const wsPydeps = path.join(sandbox.dataDir, "workspaces", wsId, "pydeps")
      const pkgDir = path.join(wsPydeps, "specialized_econ")
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(
        path.join(pkgDir, "__init__.py"),
        `__version__ = "2.4.1"

import numpy as np
from scipy import stats

def fit_double_debiased(y, d, x):
    y = np.asarray(y, dtype=float)
    d = np.asarray(d, dtype=float)
    x = np.asarray(x, dtype=float)
    X_nuis = np.column_stack([np.ones(len(y)), x])
    beta_y, *_ = np.linalg.lstsq(X_nuis, y, rcond=None)
    beta_d, *_ = np.linalg.lstsq(X_nuis, d, rcond=None)
    res_y = y - X_nuis @ beta_y
    res_d = d - X_nuis @ beta_d
    denom = float(np.dot(res_d, res_d))
    theta = float(np.dot(res_d, res_y) / denom)
    resid = res_y - theta * res_d
    n = len(y)
    se = float(np.sqrt(np.sum((res_d * resid) ** 2) / (denom ** 2)))
    t_val = theta / se
    p_val = float(2.0 * (1.0 - stats.t.cdf(abs(t_val), df=max(1, n - 3))))
    return {
        "theta": theta,
        "se": se,
        "ci_low": theta - 1.96 * se,
        "ci_high": theta + 1.96 * se,
        "p": p_val,
        "nobs": int(n),
    }
`,
        "utf8",
      )

      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const scriptPy = [
        "import pandas as pd",
        "import specialized_econ",
        "from killstata_econometrics_engine.research import save_structured_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['y'].notna() & df['did'].notna(), '保留有效观测')",
        "out = specialized_econ.fit_double_debiased(clean['y'], clean['did'], clean[['x1', 'x2']])",
        "save_structured_result(",
        "    path='l2_result.json',",
        "    terms=['ATT'],",
        "    estimates=[out['theta']],",
        "    std_errors=[out['se']],",
        "    ci_lower=[out['ci_low']],",
        "    ci_upper=[out['ci_high']],",
        "    p_values=[out['p']],",
        "    nobs=out['nobs'],",
        "    sample_mask=[True] * out['nobs'],",
        "    converged=True,",
        "    library='specialized_econ',",
        "    library_version=specialized_econ.__version__,",
        "    method='dml_plr',",
        "    estimand='ATT',",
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
            explanatory: ["did"],
            controls: ["x1", "x2"],
            sample: "panel.csv 全样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误（DML）",
            identification: "双重机器学习部分线性模型",
            estimand: "ATT",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_l2.py\n${scriptPy}\nEOF\npython run_l2.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "专业库 L2 复现交付",
            summary: "使用 specialized_econ@2.4.1 估计并交付",
            files: ["l2_result.json", "sample_flow.json"],
            mainResult: "l2_result.json",
            entrypoint: "run_l2.py",
            method: {
              kind: "other",
              implementation: "library",
              library: "specialized_econ",
            },
          },
        },
        { type: "text", text: "L2 专业库复现交付完成。" },
      )

      const turn = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "用 specialized_econ 运行双重机器学习并交付",
        { onInteraction: buildApproveAllInteractionHandler(), timeoutMs: 120_000 },
      )
      expect(turn.status).toBe("completed")

      const deliveries = await getDeliveries(gw, wsId)
      expect(deliveries.length).toBe(1)
      const d = await getDelivery(gw, wsId, deliveries[0]!.id)
      expect(d.provenance).toBe("script_reproduced")
      expect(d.credibilityTier).toBe("L2")
      expect(d.credibilityLabel).toContain("已重放一致 · 基于 specialized_econ@2.4.1 计算")
      expect(d.credibilityDetails?.library).toBe("specialized_econ")
      expect(d.credibilityDetails?.libraryVersion).toBe("2.4.1")
      expect(d.credibilityDetails?.rowPermutationPassed).toBe(true)
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T1-R3-07: L3 (custom_estimator) delivers via 1-5s lightweight smoke + converged=True without 50-200 MC block, and supports on-demand Monte Carlo", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t1-r3-07-l3", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r3-07-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R3-07 L3 Custom")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "panel.csv", buildPanelCsv(20, 6))

      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const scriptPy = [
        "import numpy as np",
        "import pandas as pd",
        "from scipy import optimize, stats",
        "from killstata_econometrics_engine.research import save_structured_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "def custom_estimator(df):",
        "    y = df['y'].to_numpy(dtype=float)",
        "    d = df['did'].to_numpy(dtype=float)",
        "    x = df['x1'].to_numpy(dtype=float)",
        "    X = np.column_stack([np.ones(len(y)), d, x])",
        "    opt = optimize.minimize(lambda b: np.sum((y - X @ b) ** 2), np.zeros(3), method='BFGS')",
        "    beta = opt.x",
        "    resid = y - X @ beta",
        "    s2 = float(np.sum(resid ** 2) / max(1, len(y) - 3))",
        "    cov = s2 * np.linalg.inv(X.T @ X)",
        "    se = float(np.sqrt(cov[1, 1]))",
        "    est = float(beta[1])",
        "    p = float(2.0 * (1.0 - stats.t.cdf(abs(est / se), df=max(1, len(y) - 3))))",
        "    return est, se, p, bool(opt.success)",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['y'].notna() & df['did'].notna(), '保留有效样本')",
        "est, se, p, converged = custom_estimator(clean)",
        "",
        "# 1-5s lightweight single synthetic-truth smoke check (fixed seed, deterministic)",
        "rng = np.random.default_rng(20261201)",
        "n_syn = 400",
        "syn_d = rng.integers(0, 2, size=n_syn)",
        "syn_x = rng.normal(0.0, 1.0, size=n_syn)",
        "syn_y = 1.0 + 1.5 * syn_d + 0.8 * syn_x + rng.normal(0.0, 0.3, size=n_syn)",
        "syn_df = pd.DataFrame({'y': syn_y, 'did': syn_d, 'x1': syn_x})",
        "syn_est, _, _, syn_conv = custom_estimator(syn_df)",
        "assert syn_conv and syn_est > 0 and abs(syn_est - 1.5) < 0.2",
        "",
        "save_structured_result(",
        "    path='l3_result.json',",
        "    terms=['ATT'],",
        "    estimates=[est],",
        "    std_errors=[se],",
        "    ci_lower=[est - 1.96 * se],",
        "    ci_upper=[est + 1.96 * se],",
        "    p_values=[p],",
        "    nobs=int(len(clean)),",
        "    sample_mask=[True] * int(len(clean)),",
        "    converged=converged,",
        "    library='handwritten',",
        "    library_version='0.1.0',",
        "    method='custom_bfgs_ols',",
        "    estimand='ATT',",
        "    extra={",
        "        'dependent': 'y',",
        "        'smoke_check': {'truth': 1.5, 'estimate': syn_est, 'passed': True},",
        "    },",
        ")",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["did"],
            controls: ["x1"],
            sample: "panel.csv 全样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "BFGS 渐近标准误",
            identification: "手写前沿估计量",
            estimand: "ATT",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_l3.py\n${scriptPy}\nEOF\npython run_l3.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "手写前沿估计量 L3 交付",
            summary: "手写 BFGS 估计量（轻量合成真值冒烟通过，无重型 MC 阻塞）",
            files: ["l3_result.json", "sample_flow.json"],
            mainResult: "l3_result.json",
            entrypoint: "run_l3.py",
            method: {
              kind: "other",
              implementation: "handwritten",
            },
          },
        },
        { type: "text", text: "L3 手写估计量已完成轻量冒烟与交付。" },
      )

      const startedAt = Date.now()
      const turn = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "运行手写自定义估计量并直接交付（轻量冒烟）",
        { onInteraction: buildApproveAllInteractionHandler(), timeoutMs: 120_000 },
      )
      expect(turn.status).toBe("completed")
      // Lightweight delivery must not be blocked by 50-200 MC runs
      expect(Date.now() - startedAt).toBeLessThan(90_000)

      const deliveries = await getDeliveries(gw, wsId)
      expect(deliveries.length).toBe(1)
      const d = await getDelivery(gw, wsId, deliveries[0]!.id)
      expect(d.provenance).toBe("script_reproduced")
      expect(d.credibilityTier).toBe("L3")
      expect(d.credibilityLabel).toBe(
        "前沿手写代码 · 已通过重放与数值健全性自检 · 建议人工复核算法实现",
      )
      expect(d.credibilityDetails?.converged).toBe(true)
      expect(d.credibilityDetails?.smokeCheckPassed).toBe(true)

      // Trigger on-demand Monte Carlo verification via POST /api/workspaces/:id/deliveries/:did/monte-carlo
      const mcRes = await triggerL3MonteCarlo(gw, wsId, d.id, { reps: 50 })
      expect(["running", "passed"]).toContain(mcRes.mcStatus ?? mcRes.status)

      // Poll until MC completes if async
      if ((mcRes.mcStatus ?? mcRes.status) === "running") {
        const deadline = Date.now() + 60_000
        let finalDelivery = d
        while (Date.now() < deadline) {
          finalDelivery = await getDelivery(gw, wsId, d.id)
          if (finalDelivery.credibilityDetails?.mcStatus !== "running") break
          await Bun.sleep(150)
        }
        expect(finalDelivery.credibilityDetails?.mcStatus).toBe("passed")
        expect(typeof finalDelivery.credibilityDetails?.mcSummary).toBe("string")
        expect((finalDelivery.credibilityDetails?.mcSummary ?? "").length).toBeGreaterThan(0)
      } else {
        expect(mcRes.mcStatus ?? mcRes.status).toBe("passed")
        expect(typeof (mcRes.mcSummary ?? mcRes.summary)).toBe("string")
      }
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)
})
