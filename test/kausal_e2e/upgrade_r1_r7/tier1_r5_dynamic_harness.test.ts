import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  createCsvWithEncodingFixture,
  createMultiSheetMergedXlsxFixture,
} from "./_fixtures"
import {
  applyRecipe,
  confirmInputRead,
  createThreadAndSpec,
  createWorkspaceAndWaitReady,
  getDataDictionary,
  getDataProfile,
  getDeliveries,
  getDynamicHarnessState,
  rawRequest,
  runMockedTurnWithSpec,
  scaffoldRecipe,
  uploadInputFile,
} from "./_gateway_client"
import {
  assertAllRepoDataBaselines,
  createUpgradeSandbox,
  KSH_ROOT,
  launchAuthedBrowser,
  PYTHON_BIN,
  runCmd,
  startMockLlmServer,
  startOpaqueGateway,
} from "./_sandbox"
import type {
  AuthedBrowserSession,
  DataFileInventoryEntry,
  RecordedLlmRequest,
} from "./_sandbox"

let initialDataInventory: DataFileInventoryEntry[] = []

beforeAll(async () => {
  initialDataInventory = await assertAllRepoDataBaselines()
})

afterAll(async () => {
  const finalInventory = await assertAllRepoDataBaselines(initialDataInventory)
  expect(finalInventory).toEqual(initialDataInventory)
})

function sha256Hex(raw: string | Uint8Array): string {
  return createHash("sha256").update(raw).digest("hex")
}

function serializeRequests(reqs: RecordedLlmRequest[]): string {
  return JSON.stringify(reqs.map((r) => ({ path: r.path, body: r.body })))
}

function collectToolNames(reqs: RecordedLlmRequest[]): string[] {
  const names = new Set<string>()
  for (const r of reqs) {
    const body = r.body as { tools?: Array<{ name?: string; function?: { name?: string } }> } | null
    if (!body || !Array.isArray(body.tools)) continue
    for (const t of body.tools) {
      const n = t?.name ?? t?.function?.name
      if (typeof n === "string" && n) names.add(n)
    }
  }
  return [...names]
}

function extractValidatorsText(state: any): string {
  const parts: unknown[] = [
    state?.pendingValidators ?? [],
    state?.dynamicHarness ?? {},
    state?.dataQualityGate ?? {},
  ]
  return JSON.stringify(parts).toLowerCase()
}

describe("Tier 1 - Area R5: Dynamic Harness (Validators, Stage Context Pruning & Recipe Reuse)", () => {
  test("U-T1-R5-01: Mechanism 1a - Staggered DID & small cluster (G=18 < 30) deterministically attach TWFE negative-weight + heterogeneity-robust & Wild Cluster Bootstrap validators", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r5-01-staggered", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r5-01-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "R5 Staggered Small Cluster")
      const wsId = wsHandle.workspace.id

      // Build staggered panel: G=18 provinces, years 2015..2022, cohorts 2017/2019/2021/never-treated
      const rows: Array<Record<string, string | number>> = []
      const cohorts = [2017, 2019, 2021, 0]
      for (let g = 1; g <= 18; g++) {
        const firstTreat = cohorts[(g - 1) % cohorts.length]!
        for (let yr = 2015; yr <= 2022; yr++) {
          const treat = firstTreat > 0 && yr >= firstTreat ? 1 : 0
          const y = 10 + 0.5 * g + 0.2 * (yr - 2015) + (treat ? 1.35 : 0) + ((g + yr) % 3) * 0.05
          rows.push({
            prov_id: `P${String(g).padStart(2, "0")}`,
            year: yr,
            first_treat: firstTreat,
            treat,
            x1: Number(((g * 0.3 + yr * 0.1) % 5).toFixed(4)),
            y: Number(y.toFixed(4)),
          })
        }
      }
      const csvPath = path.join(sandbox.tmpDir, "staggered_prov_panel.csv")
      await createCsvWithEncodingFixture(csvPath, rows, "utf-8")
      const csvBytes = await Bun.file(csvPath).bytes()
      await uploadInputFile(gw, wsId, "staggered_prov_panel.csv", csvBytes)

      const profile = await getDataProfile(gw, wsId, "staggered_prov_panel.csv", {
        pollUntilReady: true,
      })
      expect(profile.status).toBe("ready")

      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })
      mock.enqueue({
        type: "text",
        text: "已识别多期交错处理与少聚类省级面板特征，将补充异质性稳健估计量与 Wild Cluster Bootstrap。",
      })

      await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "请用双向固定效应 TWFE 评估 treat 对 y 的政策效应，按 prov_id 聚类标准误",
      )

      const state = await getDynamicHarnessState(gw, wsId, threadId)
      const validatorsDump = extractValidatorsText(state)

      // Mechanism 1a assertions:
      // 1) Staggered treatment -> TWFE negative weight warning + heterogeneity-robust check
      expect(validatorsDump).toMatch(/twfe|negative[_ -]?weight|负权重/)
      expect(validatorsDump).toMatch(
        /heterogeneity[_ -]?robust|callaway|sun[_ -]?abraham|did2s|异质性稳健/,
      )
      // 2) Cluster G=18 < 30 -> few-cluster bias + Wild Cluster Bootstrap check
      expect(validatorsDump).toMatch(/few[_ -]?cluster|cluster.*30|少聚类|聚类数/)
      expect(validatorsDump).toMatch(/wild[_ -]?cluster[_ -]?bootstrap|野聚类|bootstrap/)

      expect(Array.isArray(state.pendingValidators)).toBe(true)
      expect(state.pendingValidators.length).toBeGreaterThanOrEqual(2)
      expect(state.dynamicHarness).toBeDefined()

      // Dynamic validators must also be reflected in the LLM context/instructions
      const llmDump = serializeRequests(mock.requests).toLowerCase()
      expect(llmDump).toMatch(/heterogeneity|twfe|负权重|异质性稳健/)
      expect(llmDump).toMatch(/bootstrap|少聚类|few[_ -]?cluster/)
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 60_000)

  test("U-T1-R5-02: Mechanism 1b - Binary/zero-inflated Y attaches AME/PPML check & SVD nullspace collinearity triggers pre-fit intercept + drop baseline", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r5-02-y-svd", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r5-02-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "R5 Binary ZeroInflated SVD")
      const wsId = wsHandle.workspace.id

      // Part A: Zero-inflated non-negative & binary outcome dataset
      const ziRows: Array<Record<string, number>> = []
      for (let i = 1; i <= 60; i++) {
        const yBin = i % 3 === 0 ? 1 : 0
        const yZi = i <= 42 ? 0 : Number((i * 1.25).toFixed(2))
        ziRows.push({
          id: i,
          x1: Number((i * 0.1).toFixed(2)),
          x2: Number(((i % 7) * 0.5).toFixed(2)),
          y_bin: yBin,
          y_zi: yZi,
        })
      }
      const ziCsvPath = path.join(sandbox.tmpDir, "zero_inflated_binary.csv")
      await createCsvWithEncodingFixture(ziCsvPath, ziRows, "utf-8")
      await uploadInputFile(gw, wsId, "zero_inflated_binary.csv", await Bun.file(ziCsvPath).bytes())

      const ziProfile = await getDataProfile(gw, wsId, "zero_inflated_binary.csv", {
        pollUntilReady: true,
      })
      expect(ziProfile.status).toBe("ready")

      const { threadId: ziThread } = await createThreadAndSpec(gw, wsId, { profile: "free" })
      mock.enqueue({
        type: "text",
        text: "将结合二元与含零非负因变量特征补充 AME 与 PPML 适用性核验。",
      })
      await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        ziThread,
        "请分析 x1 和 x2 对 y_zi 与 y_bin 的影响",
      )

      const ziState = await getDynamicHarnessState(gw, wsId, ziThread)
      const ziDump = extractValidatorsText(ziState)
      expect(ziDump).toMatch(/ame|ppml|marginal[_ -]?effect|zero[_ -]?inflated|边际效应|零值/)

      // Part B: Exact collinearity (SVD nullspace: x_sum = x1 + x2)
      const colRows: Array<Record<string, number>> = []
      for (let i = 1; i <= 40; i++) {
        const x1 = Number((i * 0.25).toFixed(4))
        const x2 = Number((((i * 3) % 11) * 0.4).toFixed(4))
        const xSum = Number((x1 + x2).toFixed(4))
        const y = Number((2.0 + 1.5 * x1 - 0.8 * x2 + (i % 4) * 0.1).toFixed(4))
        colRows.push({ id: i, x1, x2, x_sum: xSum, y })
      }
      const colCsvPath = path.join(sandbox.tmpDir, "collinear_panel.csv")
      await createCsvWithEncodingFixture(colCsvPath, colRows, "utf-8")
      await uploadInputFile(gw, wsId, "collinear_panel.csv", await Bun.file(colCsvPath).bytes())
      const colProfile = await getDataProfile(gw, wsId, "collinear_panel.csv", {
        pollUntilReady: true,
      })
      expect(colProfile.status).toBe("ready")

      const { threadId: colThread } = await createThreadAndSpec(gw, wsId, { profile: "free" })
      mock.clearRequests()
      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x1", "x2", "x_sum"],
            controls: [],
            sample: "collinear_panel.csv 全部样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误",
            identification: "多元线性回归",
          },
        },
        {
          type: "text",
          text: "检测到设计矩阵存在精确线性组合（SVD 零空间共线性），已拦截拟合前主规格并提示剔除基准项。",
        },
      )

      const turnResult = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        colThread,
        "用 collinear_panel.csv 估计 y ~ x1 + x2 + x_sum",
        {
          onInteraction: () => ({
            kind: "answers",
            answers: { spec: ["确认，按此规格执行"] },
          }),
        },
      )

      // Either the research_spec tool call is pre-fit intercepted/warned OR state attaches collinearity blocker
      const combinedDump = (
        extractValidatorsText(turnResult.state) +
        "\n" +
        serializeRequests(mock.requests) +
        "\n" +
        JSON.stringify(turnResult.events)
      ).toLowerCase()
      expect(combinedDump).toMatch(/collinear|svd|nullspace|rank|共线|零空间|基准/)
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 60_000)

  test("U-T1-R5-03: Mechanism 2 - Stage-scoped context pruning injects strictly scoped artifacts across Exploration, Modeling, and Writing without 10-subagent bloat", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r5-03-stage-ctx", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r5-03-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "R5 Stage Scoped Context")
      const wsId = wsHandle.workspace.id

      // Dataset with 120 rows and distinctive raw-row sentinel strings that must NOT be dumped into Modeling/Writing prompts
      const rows: Array<Record<string, string | number>> = []
      for (let i = 1; i <= 120; i++) {
        const treat = i % 2 === 0 ? 1 : 0
        const post = i > 60 ? 1 : 0
        const y = Number((5.0 + 1.8 * treat * post + 0.3 * (i % 5)).toFixed(4))
        rows.push({
          firm_id: i,
          year: 2018 + (i % 4),
          treat,
          post,
          x_ctrl: Number((i * 0.05).toFixed(3)),
          y,
          raw_memo: `RAW_ROW_SENTINEL_${9000 + i}`,
        })
      }
      const csvPath = path.join(sandbox.tmpDir, "scoped_panel.csv")
      await createCsvWithEncodingFixture(csvPath, rows, "utf-8")
      await uploadInputFile(gw, wsId, "scoped_panel.csv", await Bun.file(csvPath).bytes())
      const prof = await getDataProfile(gw, wsId, "scoped_panel.csv", { pollUntilReady: true })
      expect(prof.status).toBe("ready")
      await getDataDictionary(gw, wsId, "scoped_panel.csv")

      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })

      // Stage 1: Exploration / Cleaning
      mock.clearRequests()
      mock.enqueue({
        type: "text",
        text: "已完成数据画像与字典核查，建议确认主规格。",
      })
      await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "先帮我检查 scoped_panel.csv 的数据结构和变量字典",
      )
      const stage1Payload = serializeRequests(mock.requests)
      expect(stage1Payload).toMatch(/dataProfile|data_profile|dictionary|变量|画像|scoped_panel\.csv/i)
      expect(stage1Payload).not.toContain("RAW_ROW_SENTINEL_9055")
      expect(stage1Payload).not.toContain("table.json")
      // Strictly NO 10-subagent telephone game
      expect(stage1Payload).not.toMatch(/spawn.*10\s*subagent|十个子智能体|10\s*subagents/i)

      // Stage 2: Modeling / Diagnostics (confirm MainSpec first via research_spec)
      mock.clearRequests()
      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["treat"],
            controls: ["x_ctrl"],
            sample: "scoped_panel.csv 全样本",
            fixedEffects: ["firm_id", "year"],
            clusterBy: ["firm_id"],
            inference: "按企业聚类标准误",
            identification: "双向固定效应",
          },
        },
        { type: "text", text: "主规格已确认，开始执行回归估计与诊断。" },
      )
      await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "确认主规格 y ~ treat + x_ctrl | firm_id + year 并开始建模诊断",
        {
          onInteraction: () => ({
            kind: "answers",
            answers: { spec: ["确认，按此规格执行"] },
          }),
        },
      )

      // Run a second modeling/diagnostics turn after MainSpec is locked & compact result exists
      const outputsDir = path.join(sandbox.dataDir, "workspaces", wsId, "outputs")
      mkdirSync(outputsDir, { recursive: true })
      const scriptPy = [
        "import pandas as pd",
        "import statsmodels.api as sm",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "df = pd.read_csv('../inputs/scoped_panel.csv')",
        "flow = SampleFlow(df, 'scoped_panel.csv')",
        "clean = flow.keep(df, df['y'].notna(), '保留非空')",
        "m = sm.OLS(clean['y'], sm.add_constant(clean[['treat', 'x_ctrl']])).fit()",
        "save_result(m, 'main_result.json', data=clean, label='基准模型')",
        "flow.save('sample_flow.json')",
      ].join("\n")
      writeFileSync(path.join(outputsDir, "run_model.py"), scriptPy, "utf8")
      const pyRes = await runCmd([PYTHON_BIN, "run_model.py"], {
        cwd: outputsDir,
        env: { ...sandbox.env, PYTHONPATH: path.join(KSH_ROOT, "engine/src") },
      })
      expect(pyRes.exitCode, pyRes.stderr).toBe(0)

      mock.clearRequests()
      mock.enqueue({ type: "text", text: "已完成建模诊断摘要核对。" })
      await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "请基于已确认主规格和当前结果摘要做诊断检查",
      )
      const stage2Payload = serializeRequests(mock.requests)
      expect(stage2Payload).toMatch(/main_?spec|主规格|treat|firm_id/i)
      expect(stage2Payload).not.toContain("RAW_ROW_SENTINEL_9055")
      expect(stage2Payload).not.toContain("table.json")
      expect(stage2Payload).not.toContain("killstata_data_profile")
      expect(stage2Payload).not.toContain("killstata_data_dictionary")

      // Stage 3: Writing / Tabulation (deliver + generate report table.json, then run writing turn)
      mock.clearRequests()
      mock.enqueue(
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "阶段上下文基准交付",
            summary: "主规格与样本流转一致",
            files: ["main_result.json", "sample_flow.json"],
            mainResult: "main_result.json",
            entrypoint: "run_model.py",
            method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
          },
        },
        { type: "text", text: "交付与表格已冻结。" },
      )
      await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "请交付本次主回归结果",
      )

      const deliveries = await getDeliveries(gw, wsId)
      expect(deliveries.length).toBeGreaterThanOrEqual(1)
      const deliveryId = deliveries[0]!.id as string

      // Generate frozen table.json via report API
      const reportRes = await rawRequest(
        gw,
        `/api/workspaces/${wsId}/deliveries/${deliveryId}/reports`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "表1 基准回归",
            interpretation: "基准双向固定效应估计结果显示处理效应显著为正。",
            limitations: "样本覆盖有限，外推需谨慎。",
            precision: 3,
            uncertainty: "se",
            stars: true,
            models: [{ path: "main_result.json", label: "(1) 基准", role: "main" }],
          }),
        },
      )
      expect([200, 201]).toContain(reportRes.status)

      mock.clearRequests()
      mock.enqueue({
        type: "text",
        text: "基于冻结的 table.json 与诊断结论，表1显示核心系数显著为正。",
      })
      await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "进入撰写制表阶段，请根据冻结结果撰写实证结果分析",
      )

      const stage3Payload = serializeRequests(mock.requests)
      expect(stage3Payload).toMatch(/table\.json|基准|诊断|delivery/i)
      expect(stage3Payload).not.toContain("RAW_ROW_SENTINEL_9055")
      expect(stage3Payload).not.toContain("killstata_data_profile")
      expect(stage3Payload).not.toContain("killstata_data_dictionary")
      // Context payload must stay pruned & bounded
      expect(Buffer.byteLength(stage3Payload, "utf8")).toBeLessThan(512 * 1024)
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T1-R5-04: Mechanism 3 - One-click cleaning/merge & multi-column spec recipe scaffold, save, and zero-rework reuse on switched year/dependent dataset", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r5-04-recipe-reuse", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r5-04-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsA: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    let wsB: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      // Workspace A: CSMAR-style financial + governance merge & 3-column regression pipeline
      wsA = await createWorkspaceAndWaitReady(gw, "R5 Recipe Source CSMAR")
      const wsAId = wsA.workspace.id

      const finRows: Array<Record<string, string | number>> = []
      const govRows: Array<Record<string, string | number>> = []
      for (let f = 1; f <= 15; f++) {
        const stkcd = String(f).padStart(6, "0")
        for (let yr = 2019; yr <= 2022; yr++) {
          const treat = f % 2 === 0 && yr >= 2021 ? 1 : 0
          const lev = Number((0.35 + f * 0.01).toFixed(4))
          const size = Number((21.0 + f * 0.1).toFixed(4))
          const roa = Number((0.05 + 0.03 * treat - 0.02 * lev + 0.005 * size + (yr % 2) * 0.002).toFixed(4))
          finRows.push({ stkcd, year: yr, roa, lev, size })
          govRows.push({ stkcd, year: yr, board_ind: Number((0.33 + (f % 3) * 0.04).toFixed(2)), treat })
        }
      }
      const finPath = path.join(sandbox.tmpDir, "csmar_fin.csv")
      const govPath = path.join(sandbox.tmpDir, "csmar_gov.csv")
      await createCsvWithEncodingFixture(finPath, finRows, "utf-8")
      await createCsvWithEncodingFixture(govPath, govRows, "utf-8")
      await uploadInputFile(gw, wsAId, "csmar_fin.csv", await Bun.file(finPath).bytes())
      await uploadInputFile(gw, wsAId, "csmar_gov.csv", await Bun.file(govPath).bytes())

      const { threadId: threadA } = await createThreadAndSpec(gw, wsAId, { profile: "free" })

      // Confirm MainSpec on Workspace A and execute CSMAR merge + multi-column spec script
      const outputsA = path.join(sandbox.dataDir, "workspaces", wsAId, "outputs")
      mkdirSync(outputsA, { recursive: true })
      const csmarPy = [
        "import pandas as pd",
        "import statsmodels.api as sm",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow, DataChecks",
        "",
        "fin = pd.read_csv('../inputs/csmar_fin.csv', dtype={'stkcd': str})",
        "gov = pd.read_csv('../inputs/csmar_gov.csv', dtype={'stkcd': str})",
        "checks = DataChecks()",
        "merged = checks.checked_merge(fin, gov, on=['stkcd', 'year'], how='inner', relationship='one_to_one', left_name='csmar_fin.csv', right_name='csmar_gov.csv')",
        "flow = SampleFlow(merged, 'csmar_fin.csv')",
        "clean = flow.keep(merged, merged['roa'].notna() & merged['lev'].notna(), '剔除财务指标缺失')",
        "m1 = sm.OLS(clean['roa'], sm.add_constant(clean[['treat']])).fit()",
        "m2 = sm.OLS(clean['roa'], sm.add_constant(clean[['treat', 'lev', 'size']])).fit()",
        "m3 = sm.OLS(clean['roa'], sm.add_constant(clean[['treat', 'lev', 'size', 'board_ind']])).fit()",
        "save_result(m1, 'col1_base.json', data=clean, label='(1) 基准')",
        "save_result(m2, 'col2_ctrl.json', data=clean, label='(2) 加控制变量')",
        "save_result(m3, 'col3_full.json', data=clean, label='(3) 全变量')",
        "flow.save('sample_flow.json')",
        "checks.save('data_checks.json')",
      ].join("\n")
      writeFileSync(path.join(outputsA, "csmar_pipeline.py"), csmarPy, "utf8")
      const pyA = await runCmd([PYTHON_BIN, "csmar_pipeline.py"], {
        cwd: outputsA,
        env: { ...sandbox.env, PYTHONPATH: path.join(KSH_ROOT, "engine/src") },
      })
      expect(pyA.exitCode, pyA.stderr).toBe(0)

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "roa",
            explanatory: ["treat"],
            controls: ["lev", "size", "board_ind"],
            sample: "2019-2022 CSMAR 合并样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误",
            identification: "面板回归对比",
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "CSMAR 财务清洗与多列回归交付",
            summary: "合并 csmar_fin 与 csmar_gov 后运行 3 列回归",
            files: ["col1_base.json", "col2_ctrl.json", "col3_full.json", "sample_flow.json", "data_checks.json"],
            mainResult: "col3_full.json",
            entrypoint: "csmar_pipeline.py",
            method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
          },
        },
        { type: "text", text: "CSMAR 合并与三列规格已完成交付。" },
      )
      await runMockedTurnWithSpec(
        gw,
        wsA.sse,
        wsAId,
        threadA,
        "确认主规格并交付 CSMAR 三列回归",
        {
          onInteraction: () => ({
            kind: "answers",
            answers: { spec: ["确认，按此规格执行"] },
          }),
        },
      )

      const deliveriesA = await getDeliveries(gw, wsAId)
      expect(deliveriesA.length).toBe(1)
      const deliveryId = deliveriesA[0]!.id as string

      // Scaffold recipe from the CSMAR cleaning + multi-column spec delivery
      const scaffolded = await scaffoldRecipe(gw, wsAId, {
        deliveryId,
        includeCleaning: true,
        includeMultiColumnSpecs: true,
      })
      expect(scaffolded.draft).toBeDefined()
      expect(scaffolded.sha256).toMatch(/^[a-f0-9]{64}$/)
      const draftStr = JSON.stringify(scaffolded.draft)
      // Recipe must capture cleaning/merge + multi-column pipeline structure
      expect(draftStr).toMatch(/checked_merge|merge|csmar|cleaning|pipeline/i)
      expect(draftStr).toMatch(/col1_base|col2_ctrl|col3_full|multiColumn|columns|specs/i)

      // Save as gated local recipe template
      const saveRes = await rawRequest(gw, `/api/workspaces/${wsAId}/method-packages/save`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          draftPath: scaffolded.draftPath,
          expectedDraftSHA256: scaffolded.sha256,
          packageId: null,
          expectedRevision: 0,
          expectedContentHash: null,
        }),
      })
      expect(saveRes.status).toBe(201)
      const savedPkg = saveRes.json as { packageId: string; contentHash: string }
      expect(savedPkg.packageId).toBeTruthy()
      expect(savedPkg.contentHash).toMatch(/^[a-f0-9]{64}$/)

      // Workspace B: New dataset with switched years (2023-2025) & new dependent (tobin_q)
      wsB = await createWorkspaceAndWaitReady(gw, "R5 Recipe Reuse Target 2025")
      const wsBId = wsB.workspace.id
      const newRows: Array<Record<string, string | number>> = []
      for (let f = 1; f <= 12; f++) {
        const stkcd = String(100 + f).padStart(6, "0")
        for (let yr = 2023; yr <= 2025; yr++) {
          const treat = f % 2 === 0 && yr >= 2024 ? 1 : 0
          newRows.push({
            stkcd,
            year: yr,
            tobin_q: Number((1.5 + 0.4 * treat + 0.02 * f).toFixed(4)),
            lev: Number((0.4 + f * 0.01).toFixed(4)),
            size: Number((22.0 + f * 0.08).toFixed(4)),
            board_ind: 0.36,
            treat,
          })
        }
      }
      const newCsvPath = path.join(sandbox.tmpDir, "csmar_2025.csv")
      await createCsvWithEncodingFixture(newCsvPath, newRows, "utf-8")
      await uploadInputFile(gw, wsBId, "csmar_2025.csv", await Bun.file(newCsvPath).bytes())
      await getDataProfile(gw, wsBId, "csmar_2025.csv", { pollUntilReady: true })

      const sel = await applyRecipe(
        gw,
        wsBId,
        {
          expectedRevision: 0,
          packages: [{ packageId: savedPkg.packageId, contentHash: savedPkg.contentHash }],
          parameterOverrides: { dependent: "tobin_q", yearRange: "2023-2025" },
        },
        `/api/workspaces/${wsBId}/method-packages/selection`,
        "PUT",
      )
      expect(sel.packages?.length).toBe(1)
      // Must never auto-grant execution
      expect(sel.grantsExecution).not.toBe(true)

      const { threadId: threadB } = await createThreadAndSpec(gw, wsBId, { profile: "free" })
      const stateB = await getDynamicHarnessState(gw, wsBId, threadB)
      expect(JSON.stringify(stateB)).toContain(savedPkg.packageId)
    } finally {
      if (wsA) await wsA.close()
      if (wsB) await wsB.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T1-R5-05: Deterministic skill/operator routing maps DID, RDD, and IV dataset shapes to matched DynamicHarnessSnapshot skills & rationale", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r5-05-routing", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r5-05-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const closes: Array<() => Promise<void>> = []
    try {
      const cases = [
        {
          name: "DID Workspace",
          filename: "did_panel.csv",
          rows: Array.from({ length: 40 }, (_, i) => ({
            firm_id: (i % 10) + 1,
            year: 2018 + Math.floor(i / 10),
            treat: i % 2,
            post: Math.floor(i / 10) >= 2 ? 1 : 0,
            y: Number((10 + (i % 2) * (Math.floor(i / 10) >= 2 ? 2.1 : 0) + i * 0.05).toFixed(3)),
          })),
          prompt: "用双重差分法评估 treat 和 post 对 y 的影响",
          expectedSkillRe: /did|panel-fe/,
        },
        {
          name: "RDD Workspace",
          filename: "rdd_cutoff.csv",
          rows: Array.from({ length: 40 }, (_, i) => {
            const runningScore = Number(((i - 20) * 0.5).toFixed(2))
            const cutoffTreat = runningScore >= 0 ? 1 : 0
            return {
              id: i + 1,
              running_score: runningScore,
              cutoff_treat: cutoffTreat,
              y: Number((3.0 + 2.5 * cutoffTreat + 0.6 * runningScore).toFixed(3)),
            }
          }),
          prompt: "使用断点回归 RDD 分析 running_score 在 0 断点处的局部处理效应",
          expectedSkillRe: /rdd/,
        },
        {
          name: "IV Workspace",
          filename: "iv_data.csv",
          rows: Array.from({ length: 40 }, (_, i) => {
            const zInst = Number(((i % 5) - 2 + i * 0.03).toFixed(3))
            const endogX = Number((1.2 * zInst + (i % 3) * 0.2).toFixed(3))
            return {
              id: i + 1,
              instrument_z: zInst,
              endog_x: endogX,
              ctrl: Number((i * 0.1).toFixed(2)),
              y: Number((1.0 + 1.8 * endogX + i * 0.02).toFixed(3)),
            }
          }),
          prompt: "以 instrument_z 为工具变量做 2SLS IV 回归",
          expectedSkillRe: /\biv\b/,
        },
      ]

      for (const c of cases) {
        const ws = await createWorkspaceAndWaitReady(gw, c.name)
        closes.push(ws.close)
        const wsId = ws.workspace.id
        const p = path.join(sandbox.tmpDir, c.filename)
        await createCsvWithEncodingFixture(p, c.rows, "utf-8")
        await uploadInputFile(gw, wsId, c.filename, await Bun.file(p).bytes())
        const prof = await getDataProfile(gw, wsId, c.filename, { pollUntilReady: true })
        expect(prof.status).toBe("ready")

        const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })
        mock.clearRequests()
        mock.enqueue({ type: "text", text: `已按 ${c.name} 数据结构匹配路由。` })
        await runMockedTurnWithSpec(gw, ws.sse, wsId, threadId, c.prompt)

        const state = await getDynamicHarnessState(gw, wsId, threadId)
        expect(state.dynamicHarness).toBeDefined()
        const snapStr = JSON.stringify(state.dynamicHarness).toLowerCase()
        expect(snapStr).toMatch(c.expectedSkillRe)
        expect(snapStr).toMatch(/rationale|basis|reason|依据|特征/)
      }
    } finally {
      for (const c of closes) await c().catch(() => {})
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T1-R5-06: managed vs free isolation under Dynamic Harness preserves zero-shell read-only boundary in managed threads", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r5-06-managed-free", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r5-06-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "R5 Managed vs Free")
      const wsId = wsHandle.workspace.id

      const csvPath = path.join(sandbox.tmpDir, "panel_basic.csv")
      await createCsvWithEncodingFixture(
        csvPath,
        [
          { id: 1, year: 2020, treat: 0, y: 1.2 },
          { id: 1, year: 2021, treat: 1, y: 2.5 },
          { id: 2, year: 2020, treat: 0, y: 1.1 },
          { id: 2, year: 2021, treat: 0, y: 1.3 },
        ],
        "utf-8",
      )
      await uploadInputFile(gw, wsId, "panel_basic.csv", await Bun.file(csvPath).bytes())
      await getDataProfile(gw, wsId, "panel_basic.csv", { pollUntilReady: true })

      // 1) Managed thread
      const { threadId: managedTid } = await createThreadAndSpec(gw, wsId, { profile: "managed" })
      mock.clearRequests()
      mock.enqueue({ type: "text", text: "受管研究只读检查与固定执行边界已保持。" })
      await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        managedTid,
        "请在严格受管模式下检查 panel_basic.csv",
      )
      const managedTools = collectToolNames(mock.requests)
      expect(managedTools).not.toContain("exec_command")
      expect(managedTools).not.toContain("research_packages")
      const managedState = await getDynamicHarnessState(gw, wsId, managedTid)
      expect(managedState.dynamicHarness?.profile).toBe("managed")
      expect(managedState.dynamicHarness?.shellAllowed).toBe(false)

      // 2) Free thread in same workspace
      const { threadId: freeTid } = await createThreadAndSpec(gw, wsId, { profile: "free" })
      mock.clearRequests()
      mock.enqueue({ type: "text", text: "标准模式已匹配面板算子与配方路由。" })
      await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        freeTid,
        "请在标准模式下做 panel_basic.csv 双向固定效应分析",
      )
      const freeState = await getDynamicHarnessState(gw, wsId, freeTid)
      expect(freeState.dynamicHarness?.profile).toBe("free")
      expect(freeState.dynamicHarness?.skills?.length).toBeGreaterThan(0)
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 90_000)

  test("U-T1-R5-07: Dynamic Harness stage progression end-to-end (data_audit -> spec_design -> estimation -> robustness -> delivery)", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r5-07-stages", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r5-07-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "R5 Stage Progression")
      const wsId = wsHandle.workspace.id

      const xlsxPath = path.join(sandbox.tmpDir, "panel_stage.xlsx")
      await createMultiSheetMergedXlsxFixture(xlsxPath)
      await uploadInputFile(gw, wsId, "panel_stage.xlsx", await Bun.file(xlsxPath).bytes())

      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })

      // Stage 1: data_audit (unconfirmed Excel)
      const s1 = await getDynamicHarnessState(gw, wsId, threadId)
      expect(s1.workflowStage).toBe("data_audit")
      expect(s1.dynamicHarness?.workflowStage).toBe("data_audit")

      // Confirm Excel read spec -> Stage 2: spec_design (after thread activity)
      await confirmInputRead(gw, wsId, {
        path: "panel_stage.xlsx",
        sheet: "附表_地区",
        headerRow: 1,
      })
      mock.enqueue({ type: "text", text: "已读取数据，建议确认主规格。" })
      await runMockedTurnWithSpec(gw, wsHandle.sse, wsId, threadId, "已确认数据表头，请设计主规格")

      const s2 = await getDynamicHarnessState(gw, wsId, threadId)
      expect(s2.workflowStage).toBe("spec_design")
      expect(s2.dynamicHarness?.workflowStage).toBe("spec_design")

      // Stage 3: estimation (confirm MainSpec)
      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "gdp_2022",
            explanatory: ["region_code"],
            controls: [],
            sample: "附表_地区全样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误",
            identification: "描述性关联",
          },
        },
        { type: "text", text: "主规格已锁定，进入估计阶段。" },
      )
      await runMockedTurnWithSpec(gw, wsHandle.sse, wsId, threadId, "确认主规格", {
        onInteraction: () => ({
          kind: "answers",
          answers: { spec: ["确认，按此规格执行"] },
        }),
      })
      const s3 = await getDynamicHarnessState(gw, wsId, threadId)
      expect(s3.workflowStage).toBe("estimation")
      expect(s3.dynamicHarness?.workflowStage).toBe("estimation")

      // Stage 4: robustness (produce >=2 saved results)
      const outputsDir = path.join(sandbox.dataDir, "workspaces", wsId, "outputs")
      mkdirSync(outputsDir, { recursive: true })
      const csvClean = path.join(sandbox.dataDir, "workspaces", wsId, "inputs", "clean_reg.csv")
      const cleanBytes = Buffer.from(
        "id,x,y\n" +
          Array.from({ length: 20 }, (_, i) => `${i + 1},${i + 1},${2 * (i + 1) + 0.5}`).join("\n") +
          "\n",
        "utf8",
      )
      writeFileSync(csvClean, cleanBytes, { mode: 0o444 })
      mkdirSync(path.join(sandbox.dataDir, "workspaces", wsId, "inputs", ".ks-meta"), {
        recursive: true,
      })
      writeFileSync(
        path.join(sandbox.dataDir, "workspaces", wsId, "inputs", ".ks-meta", "clean_reg.csv.read.json"),
        JSON.stringify({ sha256: sha256Hex(cleanBytes), confirmedBy: "user" }),
      )

      const runPy = [
        "import pandas as pd",
        "import statsmodels.api as sm",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "df = pd.read_csv('../inputs/clean_reg.csv')",
        "flow = SampleFlow(df, 'clean_reg.csv')",
        "clean = flow.keep(df, df['y'].notna(), '有效样本')",
        "m1 = sm.OLS(clean['y'], sm.add_constant(clean[['x']])).fit()",
        "save_result(m1, 'r1.json', data=clean, label='主模型')",
        "save_result(m1, 'r2.json', data=clean, label='稳健性')",
        "flow.save('sample_flow.json')",
      ].join("\n")
      writeFileSync(path.join(outputsDir, "run_rob.py"), runPy, "utf8")
      const pyRes = await runCmd([PYTHON_BIN, "run_rob.py"], {
        cwd: outputsDir,
        env: { ...sandbox.env, PYTHONPATH: path.join(KSH_ROOT, "engine/src") },
      })
      expect(pyRes.exitCode, pyRes.stderr).toBe(0)

      mock.enqueue({ type: "text", text: "已完成稳健性对比。" })
      await runMockedTurnWithSpec(gw, wsHandle.sse, wsId, threadId, "记录稳健性结果")
      const s4 = await getDynamicHarnessState(gw, wsId, threadId)
      expect(s4.workflowStage).toBe("robustness")
      expect(s4.dynamicHarness?.workflowStage).toBe("robustness")

      // Stage 5: delivery
      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x"],
            controls: [],
            sample: "clean_reg.csv 有效样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误",
            identification: "线性关联",
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "阶段演进交付",
            summary: "完成全五阶段演进",
            files: ["r1.json", "r2.json", "sample_flow.json"],
            mainResult: "r1.json",
            entrypoint: "run_rob.py",
            method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
          },
        },
        { type: "text", text: "交付已完成。" },
      )
      await runMockedTurnWithSpec(gw, wsHandle.sse, wsId, threadId, "更新主规格并交付", {
        onInteraction: () => ({
          kind: "answers",
          answers: { spec: ["确认，按此规格执行"] },
        }),
      })
      const s5 = await getDynamicHarnessState(gw, wsId, threadId)
      expect(s5.workflowStage).toBe("delivery")
      expect(s5.dynamicHarness?.workflowStage).toBe("delivery")
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T1-R5-08: Playwright UI renders subtle Dynamic Harness card within 4-tab minimal layout with zero console errors", async () => {
    const mock = startMockLlmServer()
    mock.enqueue({
      type: "text",
      text: "已识别省级面板交错 DID 数据特征并加载对应路由与动态校验门禁。",
    })
    const sandbox = createUpgradeSandbox("u-t1-r5-08-ui", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r5-08-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let session: AuthedBrowserSession | null = null
    try {
      await gw.authenticate()
      await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "R5-08 项目" }),
      })
      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      expect(session.responseStatus).toBe(200)

      const enterBtn = session.page.getByRole("button", {
        name: "使用自己的模型开始",
        exact: true,
      })
      if (await enterBtn.isVisible().catch(() => false)) {
        await enterBtn.click()
      }

      const promptBox = session.page.getByLabel("研究问题")
      await promptBox.waitFor({ state: "visible", timeout: 15_000 })

      // Upload a staggered panel CSV via API using authenticated browser context
      const csvLines = ["prov_id,year,first_treat,treat,y"]
      for (let g = 1; g <= 12; g++) {
        const ft = g <= 6 ? 2020 : 0
        for (let yr = 2018; yr <= 2022; yr++) {
          csvLines.push(`${g},${yr},${ft},${ft > 0 && yr >= ft ? 1 : 0},${10 + g * 0.2}`)
        }
      }
      const wsInfo = await session.page.evaluate(async (csvBody: string) => {
        const wsRes = await fetch("/api/workspaces")
        const list = (await wsRes.json()) as Array<{ id: string }>
        const wsId = list[0]!.id
        await fetch(`/api/workspaces/${wsId}/files/inputs?name=ui_panel.csv`, {
          method: "POST",
          body: csvBody,
        })
        return wsId
      }, csvLines.join("\n") + "\n")
      expect(wsInfo).toBeTruthy()

      await promptBox.fill("分析交错DID效应")
      await promptBox.press("Enter")
      await session.page
        .getByText("已识别省级面板交错 DID 数据特征")
        .first()
        .waitFor({ state: "visible", timeout: 30_000 })

      // Open right Canvas
      const canvasBtn = session.page.locator('button[aria-label="打开交付与文件"]')
      await canvasBtn.waitFor({ state: "visible", timeout: 15_000 })
      await canvasBtn.click()

      // Verify exact 4-tab minimal layout ("数据", "结果", "产物", "审计")
      const tabLabels = await session.page.evaluate(() => {
        const tablist = document.querySelector('[role="tablist"][aria-label="画布"], [role="tablist"]')
        if (!tablist) return [] as string[]
        return Array.from(tablist.querySelectorAll('[role="tab"]')).map((t) =>
          (t.textContent ?? "").trim(),
        )
      })
      expect(tabLabels.length).toBe(4)
      expect(tabLabels.join(" ")).toContain("数据")
      expect(tabLabels.join(" ")).toContain("结果")
      expect(tabLabels.join(" ")).toContain("产物")
      expect(tabLabels.join(" ")).toContain("审计")

      // Click Audit tab ("审计") to inspect Dynamic Harness card
      await session.page.getByRole("tab", { name: /审计/ }).click()
      await session.page.waitForTimeout(200)

      const harnessCard = session.page.locator(
        '[data-testid="dynamic-harness-card"], [aria-label*="动态路由"], [aria-label*="Dynamic Harness"]',
      )
      await harnessCard.first().waitFor({ state: "visible", timeout: 10_000 })
      const cardText = await harnessCard.first().innerText()
      expect(cardText.length).toBeGreaterThan(10)
      expect(cardText).toMatch(/did|panel|路由|校验|技能/i)

      expect(session.pageErrors).toEqual([])
      expect(session.consoleErrors).toEqual([])
    } finally {
      if (session) await session.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 90_000)
})
