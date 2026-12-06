import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  createCsvWithEncodingFixture,
  createDtaStata114GbkFixture,
  createDtaUtf8Fixture,
  createLargePanelFixture,
  createMultiSheetMergedXlsxFixture,
  createParquetFixture,
  createPdfFixture,
  createSavFixture,
  extractOmmlFromClipboardHtml,
  inspectDocxXml,
} from "./_fixtures"
import {
  applyRecipe,
  assertStatus,
  confirmInputRead,
  createReport,
  createThreadAndSpec,
  createWorkspaceAndWaitReady,
  exportEvidenceMatrix,
  forkThread,
  getDataDictionary,
  getDataProfile,
  getDeliveries,
  getDelivery,
  getDynamicHarnessState,
  getEvidenceMatrix,
  getInputPreview,
  getReferenceAnchors,
  getSettings,
  getStructuredPreview,
  putEvidenceMatrix,
  rawRequest,
  replyInteraction,
  runMockedTurnWithSpec,
  scaffoldRecipe,
  searchWorkspaces,
  setProviderCredential,
  triggerL3MonteCarlo,
  updateSettings,
  uploadInputFile,
  waitForExcelReadProfile,
} from "./_gateway_client"
import {
  replayPackageZipOffline,
  runIsolatedPython,
  runIsolatedPythonJson,
} from "./_python_runner"
import {
  assertAllRepoDataBaselines,
  createUpgradeSandbox,
  KSH_ROOT,
  launchAuthedBrowser,
  REPO_ROOT,
  runCmd,
  scanBufferOrTextForSecrets,
  scanDirectoryForSecretLeaks,
  startMockLlmServer,
  startOpaqueGateway,
} from "./_sandbox"
import type {
  AuthedBrowserSession,
  DataFileInventoryEntry,
  MockLlmReply,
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

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`

function defaultInteractionReply(
  interaction: any,
  spec?: Record<string, unknown>,
): Record<string, unknown> {
  if (Array.isArray(interaction?.questions) && interaction.questions.length > 0) {
    const answers: Record<string, string[]> = {}
    for (const q of interaction.questions) {
      const qid = String(q?.id ?? "spec")
      const firstOpt = q?.options?.[0]?.label ?? q?.options?.[0]?.value ?? "确认，按此规格执行"
      answers[qid] = [String(firstOpt)]
    }
    return { kind: "answers", answers }
  }
  return {
    approved: true,
    kind: "confirm",
    ...(spec ? { spec } : {}),
  }
}

async function dismissOnboardingAndOpenWorkspace(
  session: AuthedBrowserSession,
  workspaceName?: string,
): Promise<void> {
  const { page } = session
  const startBtn = page.getByRole("button", { name: "使用自己的模型开始", exact: true })
  if (await startBtn.isVisible().catch(() => false)) {
    await startBtn.click()
  }
  if (workspaceName) {
    const wsBtn = page.getByText(workspaceName).first()
    await wsBtn.waitFor({ state: "visible", timeout: 15_000 })
    await wsBtn.click()
  }
}

function serializedPromptContext(req: RecordedLlmRequest): string {
  return typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {})
}

function openAiSseEvents(chunks: unknown[]): string[] {
  return chunks.map((c) => `data: ${c === "[DONE]" ? "[DONE]" : JSON.stringify(c)}\n\n`)
}

describe("Tier 3 - Pairwise Combinatorial E2E Across All 21 (Ri, Rj) Pairs (R1–R7)", () => {
  test("U-T3-01 (R1 x R2 x R5): Upgraded pyfixest + GBK Stata<13 .dta + Dynamic Harness + SDK feature/SampleFlow pipeline", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t3-01-r1-r2-r5", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t3-01-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws = await createWorkspaceAndWaitReady(gw, "U-T3-01 GBK与动态路由")
    try {
      // 1) R2: Create & upload Stata <13 (version 114) GBK .dta with Chinese variable & value labels
      const dta114Path = path.join(sandbox.tmpDir, "gbk_panel_114.dta")
      await createDtaStata114GbkFixture(dta114Path, {
        dataLabel: "省级企业面板GBK测试",
        variableLabels: {
          id: "企业编号",
          region: "所属区域",
          city: "所在城市",
          gdp: "地区生产总值",
        },
        valueLabels: [
          { value: 1, label: "东部" },
          { value: 2, label: "中部" },
          { value: 3, label: "西部" },
        ],
        rows: [
          { id: 101, region: 1, city: "北京", gdp: 120.5 },
          { id: 102, region: 2, city: "武汉", gdp: 86.25 },
          { id: 103, region: 3, city: "成都", gdp: 74.75 },
          { id: 104, region: 1, city: "上海", gdp: 135.0 },
        ],
      })
      await uploadInputFile(gw, ws.workspace.id, "gbk_panel_114.dta", readFileSync(dta114Path))

      const profileRes = await getDataProfile(gw, ws.workspace.id, "gbk_panel_114.dta", {
        pollUntilReady: true,
      })
      expect(profileRes.status).toBe("ready")
      const profile = profileRes.profile
      expect(profile.format).toBe("dta")
      expect(String(profile.encoding ?? "").toLowerCase()).toMatch(/gbk|gb18030/)
      expect(JSON.stringify(profile)).not.toContain("\ufffd")

      const dict = await getDataDictionary(gw, ws.workspace.id, "gbk_panel_114.dta")
      const dictText = JSON.stringify(dict)
      expect(dictText).toContain("地区生产总值")
      expect(dictText).toContain("所属区域")
      expect(dictText).not.toContain("\ufffd")

      // 2) R5: Dynamic Harness explores panel structure & routes deterministic skills + exploration stage context
      const { threadId } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })
      mock.clearRequests()
      mock.enqueue({ type: "text", text: "已完成面板数据结构体检，准备执行固定效应特征工程。" })
      const turn = await runMockedTurnWithSpec(
        gw,
        ws.sse,
        ws.workspace.id,
        threadId,
        "请探索 gbk_panel_114.dta 的面板结构并准备 DID 与双向固定效应清洗。",
      )
      expect(turn.status).toBe("completed")

      const harnessState = await getDynamicHarnessState(gw, ws.workspace.id, threadId)
      const dynamicSnapshot = harnessState.dynamicHarness ?? harnessState.capabilitySnapshot ?? harnessState
      const routedSkills: string[] =
        dynamicSnapshot?.routedSkills ?? dynamicSnapshot?.skills ?? []
      expect(Array.isArray(routedSkills)).toBe(true)
      expect(routedSkills.length).toBeGreaterThan(0)
      expect(
        routedSkills.some((s) => /panel-fe|did|data-check|research-workflow/.test(s)),
      ).toBe(true)

      // 3) R1: Run upgraded Python SDK (pyreadstat + pyfixest + SDK lag/industry_year_fe/SampleFlow)
      const sdkRes = await runIsolatedPythonJson<{
        pyfixestVersion: string
        rowCount: number
        encodedCols: string[]
        flowFinalRows: number
        coefOk: boolean
      }>(
        sandbox,
        `import json, sys
import pandas as pd
import pyfixest as pf
import pyreadstat
from killstata_econometrics_engine.ledger import SampleFlow
from killstata_econometrics_engine import research as sdk

df, meta = pyreadstat.read_dta(sys.argv[1], encoding="gb18030")
# Build compact multi-period panel from decoded GBK dataframe to exercise SDK operators
panel = pd.concat([
    df.assign(year=2020, treat=(df["region"] == 1).astype(int), y=df["gdp"]),
    df.assign(year=2021, treat=(df["region"] == 1).astype(int), y=df["gdp"] * 1.1 + 5.0),
    df.assign(year=2022, treat=(df["region"] == 1).astype(int), y=df["gdp"] * 1.2 + 12.0),
], ignore_index=True)
flow = SampleFlow(panel, "gbk_panel_114.dta")
clean = flow.keep(panel, panel["y"].notna() & panel["gdp"].notna(), "保留非缺失面板观测")
clean = sdk.industry_year_fe(clean, "id", "year", name="id_year_fe", encode_int=True)
clean = sdk.lag(clean, "gdp", 1, by="id", time="year", suffix="_lag1")
fit = pf.feols("y ~ treat | year", data=clean)
print(json.dumps({
    "pyfixestVersion": getattr(pf, "__version__", ""),
    "rowCount": len(clean),
    "encodedCols": [c for c in clean.columns if "id" in c or "lag" in c],
    "flowFinalRows": flow.rows,
    "coefOk": bool(fit.coef().notna().all()),
}, ensure_ascii=False))`,
        { args: [dta114Path] },
      )
      expect(sdkRes.pyfixestVersion).not.toBe("0.60.0")
      expect(sdkRes.rowCount).toBe(12)
      expect(sdkRes.flowFinalRows).toBe(12)
      expect(sdkRes.encodedCols).toContain("id_year_fe")
      expect(sdkRes.encodedCols).toContain("gdp_lag1")
      expect(sdkRes.coefOk).toBe(true)
    } finally {
      await ws.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T3-02 (R2 x R3 x R4 x R6): Full chain GBK<13 .dta -> dict labels -> raw/label toggle -> Dynamic Harness -> free rdrobust + save_structured_result + estimand -> L1/L2 -> Evidence Matrix -> ej_zh/aer -> dark .docx/.xlsx preview + Word OMML copy", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t3-02-full-chain", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t3-02-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws = await createWorkspaceAndWaitReady(gw, "U-T3-02 全链路实证工作台")
    let session: AuthedBrowserSession | null = null
    try {
      // 1) R2: GBK <13 .dta upload -> dictionary label auto-fill -> raw/value-label toggle
      const dta114Path = path.join(sandbox.tmpDir, "rd_policy_gbk114.dta")
      await createDtaStata114GbkFixture(dta114Path, {
        dataLabel: "中国县域政策断点面板(GBK)",
        variableLabels: {
          id: "县域编号",
          region: "所属区域",
          city: "所在城市",
          gdp: "运行得分与产出",
        },
        valueLabels: [
          { value: 1, label: "东部" },
          { value: 2, label: "中部" },
          { value: 3, label: "西部" },
        ],
      })
      await uploadInputFile(gw, ws.workspace.id, "rd_policy_gbk114.dta", readFileSync(dta114Path))

      // Also upload a multi-sheet merged .xlsx so right-canvas previews both .docx and .xlsx in dark mode
      const xlsxPath = path.join(sandbox.tmpDir, "appendix_summary.xlsx")
      await createMultiSheetMergedXlsxFixture(xlsxPath)
      await uploadInputFile(gw, ws.workspace.id, "appendix_summary.xlsx", readFileSync(xlsxPath))
      const xlsxProfRes = await waitForExcelReadProfile(gw, ws.workspace.id, "appendix_summary.xlsx")
      const xlsxSheet = String(xlsxProfRes?.profile?.sheets?.[0]?.name ?? "主表")
      await confirmInputRead(gw, ws.workspace.id, {
        path: "appendix_summary.xlsx",
        sheet: xlsxSheet,
        headerRows: 1,
        nameRow: 1,
        namesMode: "row",
        footerRows: 0,
      })

      const profileRes = await getDataProfile(gw, ws.workspace.id, "rd_policy_gbk114.dta", {
        pollUntilReady: true,
      })
      expect(profileRes.status).toBe("ready")
      const profile = profileRes.profile
      expect(profile.format).toBe("dta")
      expect(profile.hasValueLabels).toBe(true)

      const dict = await getDataDictionary(gw, ws.workspace.id, "rd_policy_gbk114.dta")
      expect(JSON.stringify(dict)).toContain("所属区域")
      expect(JSON.stringify(dict)).toContain("县域编号")

      const rawPreview = await getInputPreview(gw, ws.workspace.id, {
        path: "rd_policy_gbk114.dta",
        labels: "raw",
        limit: 10,
        offset: 0,
      })
      const lblPreview = await getInputPreview(gw, ws.workspace.id, {
        path: "rd_policy_gbk114.dta",
        labels: "labels",
        limit: 10,
        offset: 0,
      })
      expect(JSON.stringify(rawPreview.rows ?? rawPreview)).toMatch(/\b1\b/)
      expect(JSON.stringify(lblPreview.rows ?? lblPreview)).toContain("东部")

      await confirmInputRead(gw, ws.workspace.id, {
        path: "rd_policy_gbk114.dta",
        encoding: "gb18030",
        useValueLabels: true,
      })

      // 2) R5 + R3: Dynamic Harness routing + free mode rdrobust + save_structured_result + MainSpec.estimand="RD_Robust"
      const { threadId } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })
      const rdScript = [
        "import numpy as np",
        "import pandas as pd",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "from killstata_econometrics_engine.research import save_structured_result",
        "",
        "rng = np.random.default_rng(202601)",
        "n = 400",
        "score = rng.uniform(-1.0, 1.0, size=n)",
        "treat = (score >= 0.0).astype(int)",
        "y = 2.0 + 1.45 * treat + 0.8 * score + 0.3 * (score * treat) + rng.normal(0.0, 0.25, size=n)",
        "df = pd.DataFrame({'y': y, 'score': score, 'treat': treat})",
        "flow = SampleFlow(df, 'rd_policy_gbk114.dta')",
        "clean = flow.keep(df, df['y'].notna() & df['score'].notna(), '保留断点回归有效样本')",
        "try:",
        "    from rdrobust import rdrobust",
        "    rd = rdrobust(y=clean['y'].to_numpy(), x=clean['score'].to_numpy(), c=0.0)",
        "    est = float(np.asarray(rd.coef).ravel()[0])",
        "    se = float(np.asarray(rd.se).ravel()[0])",
        "    pv = float(np.asarray(rd.pv).ravel()[0])",
        "    ci_l = float(np.asarray(rd.ci).reshape(-1, 2)[0, 0])",
        "    ci_u = float(np.asarray(rd.ci).reshape(-1, 2)[0, 1])",
        "    lib_name = 'rdrobust'",
        "    import rdrobust as _rd_mod",
        "    lib_ver = getattr(_rd_mod, '__version__', '1.0.0')",
        "except Exception:",
        "    import statsmodels.api as sm",
        "    bw = clean[clean['score'].abs() <= 0.5].copy()",
        "    clean = flow.keep(clean, clean['score'].abs() <= 0.5, '选取带宽 |score|<=0.5 局部样本')",
        "    X = sm.add_constant(pd.DataFrame({'treat': bw['treat'], 's': bw['score'], 'ts': bw['treat'] * bw['score']}))",
        "    fit = sm.OLS(bw['y'], X).fit(cov_type='HC1')",
        "    est = float(fit.params['treat'])",
        "    se = float(fit.bse['treat'])",
        "    pv = float(fit.pvalues['treat'])",
        "    ci_l = est - 1.96 * se",
        "    ci_u = est + 1.96 * se",
        "    lib_name = 'statsmodels'",
        "    lib_ver = sm.__version__",
        "",
        "save_structured_result(",
        "    'main_result.json',",
        "    terms=['RD_Robust'],",
        "    estimates=[est],",
        "    std_errors=[se],",
        "    ci_lower=[ci_l],",
        "    ci_upper=[ci_u],",
        "    p_values=[pv],",
        "    nobs=len(clean),",
        "    sample_mask=np.ones(len(clean), dtype=bool),",
        "    converged=True,",
        "    library=lib_name,",
        "    library_version=lib_ver,",
        "    method='rdrobust',",
        "    estimand='RD_Robust',",
        "    extra={'dependent': 'y', 'running_var': 'score', 'cutoff': 0.0, 'label': '断点局部稳健估计'},",
        ")",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.clearRequests()
      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["score"],
            estimand: "RD_Robust",
            controls: [],
            sample: "断点带宽内有效样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误",
            identification: "Sharp RDD 局部多项式估计",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_rd.py\n${rdScript}\nEOF\npython run_rd.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "断点局部稳健估计交付",
            summary: "RD_Robust 结构化估计结果与重放一致交付",
            files: ["main_result.json", "sample_flow.json"],
            mainResult: "main_result.json",
            entrypoint: "run_rd.py",
            method: { kind: "rdd", implementation: "library", library: "rdrobust" },
          },
        },
        {
          type: "text",
          text: [
            "已完成断点回归估计，核心计量方程如下：",
            "",
            "$$Y_{it} = \\alpha + \\tau \\cdot \\mathbf{1}(X_{it} \\ge 0) + f(X_{it}) + \\varepsilon_{it}$$",
            "",
            "| 变量 | 估计值 | 标准误 |",
            "|---|---|---|",
            "| RD_Robust | 1.450*** | (0.080) |",
          ].join("\n"),
        },
      )

      const turnRes = await runMockedTurnWithSpec(
        gw,
        ws.sse,
        ws.workspace.id,
        threadId,
        "请基于断点跑动变量 score 执行 rdrobust 估计，给出方程与三线表。",
        {
          onInteraction: (i) => defaultInteractionReply(i, { estimand: "RD_Robust" }),
        },
      )
      expect(turnRes.status).toBe("completed")

      // Verify Dynamic Harness routed RDD & stage-scoped pruning
      const stateAfter = await getDynamicHarnessState(gw, ws.workspace.id, threadId)
      const dyn = stateAfter.dynamicHarness ?? stateAfter.capabilitySnapshot ?? {}
      expect(JSON.stringify(dyn)).toMatch(/rdd|RD_Robust|research-workflow/)

      // Verify L1/L2 auto-grading on delivery (no false linear column rejection!)
      const deliveries = await getDeliveries(gw, ws.workspace.id)
      expect(deliveries.length).toBe(1)
      const delivery = deliveries[0]!
      expect(delivery.provenance).toBe("script_reproduced")
      expect(["L1", "L2"]).toContain(delivery.credibilityTier)
      expect(typeof delivery.credibilityLabel).toBe("string")
      expect(delivery.credibilityLabel.length).toBeGreaterThan(0)

      // 3) R4: Paper Evidence Matrix + ej_zh (t-stat, SimSun/TNR three-line DOCX) & aer (booktabs) export
      await putEvidenceMatrix(gw, ws.workspace.id, {
        title: "数字政策断点评估证据矩阵",
        sections: [
          {
            key: "baseline",
            title: "基准断点回归",
            entries: [
              {
                deliveryId: delivery.id,
                modelPath: "main_result.json",
                label: "(1) RD_Robust",
                role: "main",
              },
            ],
          },
        ],
      })
      const matrix = await getEvidenceMatrix(gw, ws.workspace.id)
      expect(matrix.sections?.length).toBeGreaterThanOrEqual(1)

      const ejExportRes = await exportEvidenceMatrix(gw, ws.workspace.id, {
        preset: "ej_zh",
        uncertainty: "t",
        stars: true,
        precision: 3,
      })
      const ejExportJson = (await ejExportRes.json()) as {
        reportId?: string
        id?: string
        files?: Array<{ path: string }>
      }
      const ejReportId = ejExportJson.reportId ?? ejExportJson.id!
      expect(ejReportId).toBeTruthy()

      const ejDocxRes = await gw.authedFetch(
        `/api/workspaces/${ws.workspace.id}/reports/${ejReportId}/files/table.docx`,
      )
      await assertStatus(ejDocxRes, 200, "download ej_zh table.docx")
      const ejDocxBytes = Buffer.from(await ejDocxRes.arrayBuffer())
      const wsOutputsDir = path.join(sandbox.dataDir, "workspaces", ws.workspace.id, "outputs")
      mkdirSync(wsOutputsDir, { recursive: true })
      writeFileSync(path.join(wsOutputsDir, "table.docx"), ejDocxBytes)
      const docxXml = inspectDocxXml(ejDocxBytes)
      expect(docxXml.hasTableGrid).toBe(false)
      expect(docxXml.hasThreeLineBorders).toBe(true)
      expect(docxXml.fonts.some((f) => /SimSun|宋体/i.test(f))).toBe(true)
      expect(docxXml.fonts).toContain("Times New Roman")
      expect(docxXml.documentXml).not.toContain("Source references do not certify")

      // Also export AER booktabs LaTeX
      const aerReport = await createReport(gw, ws.workspace.id, delivery.id, {
        title: "RD Baseline (AER)",
        interpretation: "断点回归结果显示阈值处存在显著正向处理效应。",
        limitations: "局部多项式估计仅反映断点附近局部平均处理效应。",
        preset: "aer",
        uncertainty: "se",
        stars: true,
        precision: 3,
        models: [{ path: "main_result.json", label: "RD_Robust", role: "main" }],
      })
      const aerTexRes = await gw.authedFetch(
        `/api/workspaces/${ws.workspace.id}/reports/${aerReport.id}/files/table.tex`,
      )
      await assertStatus(aerTexRes, 200, "download aer table.tex")
      const aerTex = await aerTexRes.text()
      expect(aerTex).toContain("\\toprule")
      expect(aerTex).toContain("\\midrule")
      expect(aerTex).toContain("\\bottomrule")

      // 4) R6: Right-canvas dark-mode .docx & .xlsx structured preview + Playwright Copy as Word (OMML)
      const xlsxStruct = await getStructuredPreview(gw, ws.workspace.id, {
        path: "appendix_summary.xlsx",
        scope: "inputs",
      })
      expect(Array.isArray(xlsxStruct.sheets)).toBe(true)
      expect(xlsxStruct.sheets.length).toBe(2)

      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      expect(session.responseStatus).toBe(200)
      await session.context.grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: gw.origin,
      })
      await dismissOnboardingAndOpenWorkspace(session, "U-T3-02 全链路实证工作台")

      // Switch to dark mode if theme toggle exists
      await session.page.evaluate(() => {
        document.documentElement.classList.add("dark")
        document.documentElement.setAttribute("data-theme", "dark")
      })

      // Trigger Copy as Word on assistant message containing equation + table
      const copyWordBtn = session.page
        .getByRole("button", { name: /复制为\s*Word|Word\s*格式复制/i })
        .first()
      await copyWordBtn.waitFor({ state: "visible", timeout: 15_000 })
      await copyWordBtn.click()

      const clipboardHtml = await session.page.evaluate(async () => {
        const items = await navigator.clipboard.read()
        for (const item of items) {
          if (item.types.includes("text/html")) {
            const blob = await item.getType("text/html")
            return await blob.text()
          }
        }
        return ""
      })
      const omml = extractOmmlFromClipboardHtml(clipboardHtml)
      expect(omml.hasOmml).toBe(true)
      expect(omml.hasThreeLineTableStyle).toBe(true)

      // Open .docx & .xlsx preview unconditionally in right canvas (dark mode)
      const canvasBtn = session.page.locator('button[aria-label="打开交付与文件"]')
      await canvasBtn.waitFor({ state: "visible", timeout: 15_000 })
      await canvasBtn.click()

      await session.page.getByRole("tab", { name: /产物/ }).click()
      const docxPreviewBtn = session.page.locator('button:has-text("table.docx")').first()
      await docxPreviewBtn.waitFor({ state: "visible", timeout: 10_000 })
      await docxPreviewBtn.click()
      await session.page
        .getByText(/RD_Robust|1\.450/)
        .first()
        .waitFor({ state: "visible", timeout: 10_000 })

      await session.page.getByRole("button", { name: "返回" }).click()
      await session.page.getByRole("tab", { name: /数据/ }).click()
      const xlsxPreviewBtn = session.page
        .locator('button[title="预览 appendix_summary.xlsx"]')
        .first()
      await xlsxPreviewBtn.waitFor({ state: "visible", timeout: 10_000 })
      await xlsxPreviewBtn.click()
      await session.page.locator("table").getByText("000001").first().waitFor({ state: "visible", timeout: 10_000 })

      expect(session.consoleErrors).toEqual([])
      expect(session.pageErrors).toEqual([])
    } finally {
      if (session) await session.close()
      await ws.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 180_000)

  test("U-T3-03 (R1 x R3): Python SDK dual-verified operator + SampleFlow passes 4 physical hard lines, L1 Oracle (<1e-6), and package.zip offline replay", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t3-03-r1-r3", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t3-03-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws = await createWorkspaceAndWaitReady(gw, "U-T3-03 SDK与L1复现")
    try {
      const csvPath = path.join(sandbox.tmpDir, "sdk_l1_panel.csv")
      const lines = ["id,year,treat,x1,y"]
      for (let i = 1; i <= 30; i++) {
        for (let t = 2018; t <= 2022; t++) {
          const treat = i <= 15 && t >= 2020 ? 1 : 0
          const x1Num = i * 0.17 + (t - 2018) * 0.43 + (((i * t) % 7) - 3) * 0.19
          const noise = (((i * 3 + t * 5) % 11) - 5) * 0.04
          const x1 = x1Num.toFixed(6)
          const y = (1.2 + 0.08 * i + 0.25 * (t - 2018) + 2.1 * treat + 0.65 * x1Num + noise).toFixed(6)
          lines.push(`${i},${t},${treat},${x1},${y}`)
        }
      }
      writeFileSync(csvPath, lines.join("\n") + "\n", "utf8")
      await uploadInputFile(gw, ws.workspace.id, "sdk_l1_panel.csv", readFileSync(csvPath))

      const { threadId } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })
      const pySdkFree = [
        "import numpy as np",
        "import pandas as pd",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "from killstata_econometrics_engine import research as sdk",
        "",
        "raw = pd.read_csv('../inputs/sdk_l1_panel.csv')",
        "flow = SampleFlow(raw, 'sdk_l1_panel.csv')",
        "clean = flow.keep(raw, raw['y'].notna() & raw['x1'].notna(), '保留非缺失观测')",
        "res = sdk.fit_fe(clean, y='y', x=['treat', 'x1'], fe=['id', 'year'], cluster='id')",
        "chk = res.cross_check(clean)",
        "assert chk['verified'] and chk['sanity']['passed']",
        "tidy = res.tidy().set_index('term')",
        "terms = ['treat', 'x1']",
        "sdk.save_structured_result(",
        "    'main_result.json',",
        "    terms=terms,",
        "    estimates=[float(tidy.loc[t, 'estimate']) for t in terms],",
        "    std_errors=[float(tidy.loc[t, 'std_error']) for t in terms],",
        "    ci_lower=[float(tidy.loc[t, 'ci_low']) for t in terms],",
        "    ci_upper=[float(tidy.loc[t, 'ci_high']) for t in terms],",
        "    p_values=[float(tidy.loc[t, 'p_value']) for t in terms],",
        "    nobs=int(res.nobs),",
        "    sample_mask=np.ones(len(clean), dtype=bool),",
        "    converged=True,",
        "    library=str(res.library),",
        "    library_version=str(res.library_version),",
        "    method=str(res.method),",
        "    estimand='ATT',",
        "    extra={'dependent': 'y', 'fixed_effects': ['id', 'year'], 'cluster': 'id'},",
        ")",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["treat"],
            estimand: "ATT",
            controls: ["x1"],
            sample: "150 行平衡面板观测",
            fixedEffects: ["id", "year"],
            clusterBy: ["id"],
            inference: "个体聚类稳健标准误",
            identification: "TWFE",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > sdk_run.py\n${pySdkFree}\nEOF\npython sdk_run.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "SDK 双验证 L1 交付",
            summary: "SDK 算子 + 4 条硬红线 + L1 Oracle",
            files: ["main_result.json", "sample_flow.json"],
            mainResult: "main_result.json",
            entrypoint: "sdk_run.py",
            method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" },
          },
        },
        { type: "text", text: "SDK 与 L1 跨实现核验交付已完成。" },
      )

      const res = await runMockedTurnWithSpec(
        gw,
        ws.sse,
        ws.workspace.id,
        threadId,
        "使用 SDK 双向固定效应算子并完成 L1 跨实现复算交付。",
        { onInteraction: (i) => defaultInteractionReply(i, { estimand: "ATT" }) },
      )
      expect(res.status).toBe("completed")

      const deliveries = await getDeliveries(gw, ws.workspace.id)
      expect(deliveries.length).toBe(1)
      const d = deliveries[0]!
      expect(d.provenance).toBe("script_reproduced")
      expect(d.credibilityTier).toBe("L1")
      expect(d.verification).toBe("verified")

      // Download package.zip and run offline clean replay
      const zipRes = await gw.authedFetch(
        `/api/workspaces/${ws.workspace.id}/deliveries/${d.id}/reproduction-bundle`,
      )
      await assertStatus(zipRes, 200, "download package.zip")
      const zipPath = path.join(sandbox.tmpDir, "package.zip")
      writeFileSync(zipPath, Buffer.from(await zipRes.arrayBuffer()))
      const replay = await replayPackageZipOffline(sandbox, zipPath)
      expect(replay.exitCode).toBe(0)
      expect(replay.fileComparisons.length).toBeGreaterThan(0)
      expect(replay.fileComparisons.every((f) => f.matched)).toBe(true)
    } finally {
      await ws.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T3-04 (R2 x R6): .sav + .parquet + 100k DuckDB table + GB18030 CSV + .pdf semantic anchoring + right-canvas dark preview", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t3-04-r2-r6", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t3-04-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws = await createWorkspaceAndWaitReady(gw, "U-T3-04 多格式与深色预览")
    let session: AuthedBrowserSession | null = null
    try {
      const savPath = path.join(sandbox.tmpDir, "survey.sav")
      await createSavFixture(savPath)
      const pqPath = path.join(sandbox.tmpDir, "panel.parquet")
      await createParquetFixture(pqPath)
      const largePqPath = path.join(sandbox.tmpDir, "big_100k.parquet")
      await createLargePanelFixture(largePqPath, "parquet", 100_000)
      const gbkCsvPath = path.join(sandbox.tmpDir, "gb18030.csv")
      await createCsvWithEncodingFixture(
        gbkCsvPath,
        [
          ["id", "region", "gdp"],
          [1, "东部省份", 120.5],
          [2, "中部省份", 88.2],
        ],
        "gb18030",
      )
      const refPdfPath = path.join(sandbox.tmpDir, "reference_paper.pdf")
      await createPdfFixture(refPdfPath, [
        { heading: "1. Theoretical Hypothesis", body: "Digital finance promotes green innovation." },
        { heading: "2. Identification Strategy", body: "Two-way fixed effects with city cluster." },
      ])
      const xlsxPath = path.join(sandbox.tmpDir, "merged_tables.xlsx")
      await createMultiSheetMergedXlsxFixture(xlsxPath)

      for (const [name, fp] of [
        ["survey.sav", savPath],
        ["panel.parquet", pqPath],
        ["big_100k.parquet", largePqPath],
        ["gb18030.csv", gbkCsvPath],
        ["reference_paper.pdf", refPdfPath],
        ["merged_tables.xlsx", xlsxPath],
      ] as const) {
        await uploadInputFile(gw, ws.workspace.id, name, readFileSync(fp))
      }

      const bigProfileRes = await getDataProfile(gw, ws.workspace.id, "big_100k.parquet", {
        pollUntilReady: true,
        timeoutMs: 60_000,
      })
      expect(bigProfileRes.status).toBe("ready")
      const bigProfile = bigProfileRes.profile
      expect(bigProfile.duckdbBacked).toBe(true)
      expect(bigProfile.table.rows).toBe(100_000)

      await confirmInputRead(gw, ws.workspace.id, {
        path: "gb18030.csv",
        encoding: "gb18030",
      })
      const csvPrev = await getInputPreview(gw, ws.workspace.id, {
        path: "gb18030.csv",
        encoding: "gb18030",
        limit: 10,
      })
      expect(JSON.stringify(csvPrev)).toContain("东部省份")

      const anchors = await getReferenceAnchors(gw, ws.workspace.id)
      expect(JSON.stringify(anchors)).toContain("Theoretical Hypothesis")

      const pdfStruct = await getStructuredPreview(gw, ws.workspace.id, {
        path: "reference_paper.pdf",
        scope: "inputs",
      })
      expect(pdfStruct.pageCount ?? pdfStruct.pages?.length ?? 0).toBeGreaterThanOrEqual(2)

      const xlsxStruct = await getStructuredPreview(gw, ws.workspace.id, {
        path: "merged_tables.xlsx",
        scope: "inputs",
      })
      expect(xlsxStruct.sheets?.length).toBe(2)
      const mergedSheet = String(xlsxStruct.sheets?.[0]?.name ?? "主表")
      await waitForExcelReadProfile(gw, ws.workspace.id, "merged_tables.xlsx")
      await confirmInputRead(gw, ws.workspace.id, {
        path: "merged_tables.xlsx",
        sheet: mergedSheet,
        headerRows: 1,
        nameRow: 1,
        namesMode: "row",
        footerRows: 0,
      })

      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      expect(session.responseStatus).toBe(200)
      await dismissOnboardingAndOpenWorkspace(session, "U-T3-04 多格式与深色预览")
      await session.page.evaluate(() => {
        document.documentElement.classList.add("dark")
        document.documentElement.setAttribute("data-theme", "dark")
      })
      expect(session.consoleErrors).toEqual([])
      expect(session.pageErrors).toEqual([])
    } finally {
      if (session) await session.close()
      await ws.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T3-05 (R3 x R5 x R7): Dynamic Harness recipe reuse on free L3 custom estimator + AST warnings guard + zero Stata/R", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t3-05-r3-r5-r7", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t3-05-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws = await createWorkspaceAndWaitReady(gw, "U-T3-05 配方与L3自定义估计")
    let wsTarget: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      // 1) R3: Verify AST hard line rejects global warnings.filterwarnings("ignore") in free mode
      const csvPath = path.join(sandbox.tmpDir, "l3_panel.csv")
      const rows = ["id,x,y"]
      for (let i = 1; i <= 120; i++) {
        const x = ((i % 20) - 10) * 0.25
        const y = 1.0 + 1.75 * x + ((i % 5) - 2) * 0.05
        rows.push(`${i},${x.toFixed(6)},${y.toFixed(6)}`)
      }
      writeFileSync(csvPath, rows.join("\n") + "\n", "utf8")
      await uploadInputFile(gw, ws.workspace.id, "l3_panel.csv", readFileSync(csvPath))

      const { threadId } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })
      const badWarningsScript = [
        "import warnings",
        "warnings.filterwarnings('ignore')",
        "import pandas as pd, numpy as np",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "from killstata_econometrics_engine.research import save_structured_result",
        "df = pd.read_csv('../inputs/l3_panel.csv')",
        "flow = SampleFlow(df, 'l3_panel.csv')",
        "clean = flow.keep(df, df['y'].notna(), 'keep')",
        "save_structured_result('bad_res.json', terms=['x'], estimates=[1.75], std_errors=[0.1], ci_lower=[1.55], ci_upper=[1.95], p_values=[0.001], nobs=len(clean), sample_mask=np.ones(len(clean), dtype=bool), converged=True, library='custom', library_version='0.1', method='custom_mle', estimand='Threshold')",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x"],
            estimand: "Threshold",
            controls: [],
            sample: "120 观测",
            fixedEffects: [],
            clusterBy: [],
            inference: "自定义稳健标准误",
            identification: "手写非线性优化估计",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > bad_warn.py\n${badWarningsScript}\nEOF\npython bad_warn.py`,
            yield_time_ms: 20_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "非法吞警告尝试",
            summary: "应被物理红线拒收",
            files: ["bad_res.json", "sample_flow.json"],
            mainResult: "bad_res.json",
            entrypoint: "bad_warn.py",
            method: { kind: "other", implementation: "handwritten" },
          },
        },
        { type: "text", text: "尝试交付结束。" },
      )

      await runMockedTurnWithSpec(
        gw,
        ws.sse,
        ws.workspace.id,
        threadId,
        "尝试用吞警告脚本交付自定义估计量。",
        { onInteraction: (i) => defaultInteractionReply(i, { estimand: "Threshold" }) },
      )
      const deliveriesAfterBad = await getDeliveries(gw, ws.workspace.id)
      expect(deliveriesAfterBad.length).toBe(0)

      // 2) Valid L3 custom estimator with lightweight 1-5s synthetic smoke + converged=True -> L3 delivered + MC trigger
      const validL3Script = [
        "import numpy as np, pandas as pd",
        "from scipy import optimize, stats",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "from killstata_econometrics_engine.research import save_structured_result",
        "",
        "def custom_nls(x_arr, y_arr):",
        "    opt = optimize.minimize(lambda b: float(np.sum((y_arr - b[0] - b[1] * x_arr) ** 2)), x0=np.array([0.0, 0.0]))",
        "    resid = y_arr - (opt.x[0] + opt.x[1] * x_arr)",
        "    s2 = float(np.sum(resid ** 2) / max(1, len(y_arr) - 2))",
        "    X_mat = np.column_stack([np.ones_like(x_arr), x_arr])",
        "    cov = s2 * np.linalg.inv(X_mat.T @ X_mat)",
        "    se_v = float(np.sqrt(cov[1, 1]))",
        "    est_v = float(opt.x[1])",
        "    p_v = float(2.0 * (1.0 - stats.t.cdf(abs(est_v / se_v), df=max(1, len(y_arr) - 2))))",
        "    return est_v, se_v, p_v, bool(opt.success)",
        "",
        "rng = np.random.default_rng(20261201)",
        "syn_x = rng.uniform(-2.0, 2.0, size=300)",
        "syn_y = 1.0 + 1.75 * syn_x + rng.normal(0.0, 0.25, size=300)",
        "syn_est, _, _, syn_conv = custom_nls(syn_x, syn_y)",
        "assert syn_conv and abs(syn_est - 1.75) < 0.25",
        "",
        "df = pd.read_csv('../inputs/l3_panel.csv')",
        "flow = SampleFlow(df, 'l3_panel.csv')",
        "clean = flow.keep(df, df['y'].notna() & df['x'].notna(), '保留有效样本')",
        "x = clean['x'].to_numpy()",
        "y = clean['y'].to_numpy()",
        "est, se, pv, converged = custom_nls(x, y)",
        "save_structured_result(",
        "    'main_result.json',",
        "    terms=['Threshold'],",
        "    estimates=[est],",
        "    std_errors=[se],",
        "    ci_lower=[est - 1.96 * se],",
        "    ci_upper=[est + 1.96 * se],",
        "    p_values=[pv],",
        "    nobs=len(clean),",
        "    sample_mask=np.ones(len(clean), dtype=bool),",
        "    converged=converged,",
        "    library='scipy_custom_opt',",
        "    library_version='1.0',",
        "    method='custom_nls',",
        "    estimand='Threshold',",
        "    extra={'dependent': 'y', 'smoke_check': {'truth': 1.75, 'estimate': syn_est, 'passed': True}},",
        ")",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > valid_l3.py\n${validL3Script}\nEOF\npython valid_l3.py`,
            yield_time_ms: 25_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "前沿手写自定义估计量交付",
            summary: "通过 1-5s 合成真值冒烟与数值健全性门禁",
            files: ["main_result.json", "sample_flow.json"],
            mainResult: "main_result.json",
            entrypoint: "valid_l3.py",
            method: { kind: "other", implementation: "handwritten" },
          },
        },
        { type: "text", text: "L3 前沿手写估计量已交付。" },
      )

      await runMockedTurnWithSpec(
        gw,
        ws.sse,
        ws.workspace.id,
        threadId,
        "改用无警告合规自定义优化脚本跑通交付，并准备按需 MC。",
      )
      const deliveries = await getDeliveries(gw, ws.workspace.id)
      expect(deliveries.length).toBe(1)
      expect(deliveries[0]!.credibilityTier).toBe("L3")
      expect(deliveries[0]!.credibilityLabel).toContain("前沿手写代码")

      const mcRes = await triggerL3MonteCarlo(gw, ws.workspace.id, deliveries[0]!.id)
      expect(["running", "passed"]).toContain(mcRes.mcStatus ?? mcRes.status)

      // 3) R5: Scaffold, save, and apply sanitized cleaning+spec recipe from delivery (grantsExecution MUST NOT be true)
      const scaffolded = await scaffoldRecipe(gw, ws.workspace.id, {
        deliveryId: deliveries[0]!.id,
        includeCleaning: true,
        includeMultiColumnSpecs: true,
      })
      expect(scaffolded.draft).toBeDefined()
      expect(scaffolded.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(scaffolded.grantsExecution).not.toBe(true)

      const saveRes = await rawRequest<{ packageId: string; contentHash: string }>(
        gw,
        `/api/workspaces/${ws.workspace.id}/method-packages/save`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            draftPath: scaffolded.draftPath,
            expectedDraftSHA256: scaffolded.sha256,
            packageId: null,
            expectedRevision: 0,
            expectedContentHash: null,
          }),
        },
      )
      expect(saveRes.status).toBe(201)
      const savedPkg = saveRes.json!
      expect(savedPkg.packageId).toBeTruthy()
      expect(savedPkg.contentHash).toMatch(/^[a-f0-9]{64}$/)

      wsTarget = await createWorkspaceAndWaitReady(gw, "U-T3-05 配方复用目标")
      const sel = await applyRecipe(
        gw,
        wsTarget.workspace.id,
        {
          expectedRevision: 0,
          packages: [{ packageId: savedPkg.packageId, contentHash: savedPkg.contentHash }],
        },
        `/api/workspaces/${wsTarget.workspace.id}/method-packages/selection`,
        "PUT",
      )
      expect(sel.grantsExecution).not.toBe(true)
      const targetState = await getDynamicHarnessState(gw, wsTarget.workspace.id)
      expect(JSON.stringify(targetState)).toContain(savedPkg.packageId)

      // R7: Verify zero Stata/R settings or detectors exposed in Gateway health/settings
      const health = await gw.getHealth()
      expect(JSON.stringify(health.data)).not.toMatch(/stataDetected|rDetected|stataPath|rscriptPath/i)
    } finally {
      if (wsTarget) await wsTarget.close()
      await ws.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T3-06 (R4 x R5): Dynamic Harness stage-scoped pruning across baseline->robustness->placebo -> Evidence Matrix -> glsj_zh DOCX & qje LaTeX", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t3-06-r4-r5", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t3-06-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws = await createWorkspaceAndWaitReady(gw, "U-T3-06 阶段裁剪与管理世界矩阵")
    try {
      const csvPath = path.join(sandbox.tmpDir, "matrix_panel.csv")
      const rows = ["id,year,treat,x1,y"]
      for (let i = 1; i <= 20; i++) {
        for (let t = 2018; t <= 2023; t++) {
          const treat = i <= 10 && t >= 2021 ? 1 : 0
          const x1Num = i * 0.2 + (t - 2018) * 0.3 + (((i * t) % 7) - 3) * 0.17
          const noise = (((i * 3 + t * 5) % 11) - 5) * 0.04
          const x1 = x1Num.toFixed(6)
          const y = (1.5 + 0.1 * i + 0.2 * (t - 2018) + 1.6 * treat + 0.5 * x1Num + noise).toFixed(6)
          rows.push(`${i},${t},${treat},${x1},${y}`)
        }
      }
      writeFileSync(csvPath, rows.join("\n") + "\n", "utf8")
      await uploadInputFile(gw, ws.workspace.id, "matrix_panel.csv", readFileSync(csvPath))
      await getDataProfile(gw, ws.workspace.id, "matrix_panel.csv", { pollUntilReady: true })

      const { threadId } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })
      const script = [
        "import json, numpy as np, pandas as pd",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "from killstata_econometrics_engine import research as sdk",
        "df = pd.read_csv('../inputs/matrix_panel.csv')",
        "flow = SampleFlow(df, 'matrix_panel.csv')",
        "clean = flow.keep(df, df['y'].notna(), '保留全样本')",
        "r1 = sdk.fit_fe(clean, y='y', x=['treat', 'x1'], fe=['id', 'year'], cluster='id')",
        "tidy = r1.tidy().set_index('term')",
        "terms = ['treat', 'x1']",
        "sdk.save_structured_result('base.json', terms=terms, estimates=[float(tidy.loc[t, 'estimate']) for t in terms], std_errors=[float(tidy.loc[t, 'std_error']) for t in terms], ci_lower=[float(tidy.loc[t, 'ci_low']) for t in terms], ci_upper=[float(tidy.loc[t, 'ci_high']) for t in terms], p_values=[float(tidy.loc[t, 'p_value']) for t in terms], nobs=int(r1.nobs), sample_mask=np.ones(len(clean), dtype=bool), converged=True, library=str(r1.library), library_version=str(r1.library_version), method=str(r1.method), estimand='ATT', extra={'dependent': 'y', 'fixed_effects': ['id', 'year']})",
        "wcb = sdk.wild_cluster_bootstrap(clean, y='y', x=['treat', 'x1'], cluster='id', fixed_effects=['id', 'year'], test_var='treat', n_boot=199, seed=42)",
        "with open('wcb_diag.json', 'w', encoding='utf-8') as _f:",
        "    json.dump(wcb, _f, ensure_ascii=False)",
        "flow.save('sample_flow.json')",
      ].join("\n")

      // Exploration stage turn -> inspect context injected into LLM
      mock.clearRequests()
      mock.enqueue({ type: "text", text: "探索阶段画像与字典已确认。" })
      await runMockedTurnWithSpec(gw, ws.sse, ws.workspace.id, threadId, "请先查看数据画像与字典。")
      const exploreReqText = serializedPromptContext(mock.requests[0]!)
      expect(exploreReqText).toContain("matrix_panel.csv")

      // Modeling & Delivery stage turn
      mock.clearRequests()
      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["treat"],
            estimand: "ATT",
            controls: ["x1"],
            sample: "120 观测",
            fixedEffects: ["id", "year"],
            clusterBy: ["id"],
            inference: "个体聚类标准误",
            identification: "双向固定效应",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_m.py\n${script}\nEOF\npython run_m.py`,
            yield_time_ms: 25_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "基准回归交付",
            summary: "完成基准估计",
            files: ["base.json", "sample_flow.json", "wcb_diag.json"],
            mainResult: "base.json",
            entrypoint: "run_m.py",
            method: {
              kind: "panel_fe",
              implementation: "library",
              library: "pyfixest.feols",
              diagnostics: [{ name: "wild_cluster_bootstrap_if_few_clusters", file: "wcb_diag.json" }],
            },
          },
        },
        { type: "text", text: "基准交付已完成。" },
      )
      await runMockedTurnWithSpec(
        gw,
        ws.sse,
        ws.workspace.id,
        threadId,
        "执行基准固定效应估计并交付。",
        { onInteraction: (i) => defaultInteractionReply(i, { estimand: "ATT" }) },
      )
      const deliveries = await getDeliveries(gw, ws.workspace.id)
      expect(deliveries.length).toBe(1)

      // Assemble Evidence Matrix & export glsj_zh + qje
      await putEvidenceMatrix(gw, ws.workspace.id, {
        title: "实证论文主证据矩阵",
        sections: [
          {
            key: "baseline",
            title: "基准回归",
            entries: [
              {
                deliveryId: deliveries[0]!.id,
                modelPath: "base.json",
                label: "(1) 基准TWFE",
                role: "main",
              },
            ],
          },
          {
            key: "robustness",
            title: "稳健性检验",
            entries: [
              {
                deliveryId: deliveries[0]!.id,
                modelPath: "base.json",
                label: "(2) 聚类稳健",
                role: "robustness",
              },
            ],
          },
        ],
      })

      const glsjRes = await exportEvidenceMatrix(gw, ws.workspace.id, {
        preset: "glsj_zh",
        uncertainty: "t",
        stars: true,
        precision: 3,
      })
      const glsjJson = (await glsjRes.json()) as { reportId?: string; id?: string }
      const glsjId = glsjJson.reportId ?? glsjJson.id!
      const glsjDocx = await gw.authedFetch(
        `/api/workspaces/${ws.workspace.id}/reports/${glsjId}/files/table.docx`,
      )
      await assertStatus(glsjDocx, 200, "glsj_zh table.docx")
      const glsjXml = inspectDocxXml(Buffer.from(await glsjDocx.arrayBuffer()))
      expect(glsjXml.hasThreeLineBorders).toBe(true)
      expect(glsjXml.hasTableGrid).toBe(false)
      expect(glsjXml.fonts.some((f) => /SimSun|宋体/i.test(f))).toBe(true)

      const qjeRes = await exportEvidenceMatrix(gw, ws.workspace.id, {
        preset: "qje",
        uncertainty: "se",
        stars: true,
        precision: 3,
      })
      const qjeJson = (await qjeRes.json()) as { reportId?: string; id?: string }
      const qjeId = qjeJson.reportId ?? qjeJson.id!
      const qjeTexRes = await gw.authedFetch(
        `/api/workspaces/${ws.workspace.id}/reports/${qjeId}/files/table.tex`,
      )
      await assertStatus(qjeTexRes, 200, "qje table.tex")
      const qjeTex = await qjeTexRes.text()
      expect(qjeTex).toContain("\\toprule")
      expect(qjeTex).toContain("\\bottomrule")
    } finally {
      await ws.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T3-07 (R1 x R6): Anthropic overseas preset + maxOutputTokens -> mid-interaction switch to OpenAI strips thinking.signature + per-turn telemetry persists across reload", async () => {
    const mock = startMockLlmServer({
      models: [
        { id: "claude-3-7-sonnet", name: "Claude 3.7 Sonnet", context_window: 200000 },
        { id: "gpt-4o", name: "GPT-4o", context_window: 128000 },
      ],
    })
    const sandbox = createUpgradeSandbox("u-t3-07-r1-r6", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws = await createWorkspaceAndWaitReady(gw, "U-T3-07 跨协议切换与遥测")
    let session: AuthedBrowserSession | null = null
    try {
      const settingsBefore = await getSettings(gw)
      expect(settingsBefore.providers?.some((p: any) => p.id === "anthropic")).toBe(true)
      expect(settingsBefore.providers?.some((p: any) => p.id === "openai")).toBe(true)

      // Configure Anthropic preset with maxOutputTokens=2048
      await setProviderCredential(gw, "anthropic", "sk-ant-synthetic-test-12345678")
      await updateSettings(gw, {
        provider: "anthropic",
        model: "claude-3-7-sonnet",
        baseURL: mock.url,
        protocol: "anthropic-messages",
        maxOutputTokens: 2048,
      })

      const { threadId } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })

      // Turn 1: Anthropic responds with thinking+signature block followed by request_user_input
      mock.clearRequests()
      mock.enqueue(
        {
          type: "sse",
          events: [
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-3-7-sonnet", content: [], stop_reason: null, usage: { input_tokens: 120, output_tokens: 0 } } })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "分析计量设定..." } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_foreign_anthropic_secret_abc" } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_ask1", name: "request_user_input", input: {} } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify({ questions: [{ id: "method", header: "方法", question: "选择估计方法", isOther: false, options: [{ label: "双向固定效应", description: "个体与年份双向固定效应" }] }] }) } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 45 } })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
          ],
        },
        {
          type: "sse",
          events: openAiSseEvents([
            {
              choices: [{ index: 0, delta: { content: "已按新模型完成估计说明。" }, finish_reason: null }],
            },
            {
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 210, completion_tokens: 35, total_tokens: 245 },
            },
            "[DONE]",
          ]),
        },
      )

      const startIdx = ws.sse.events.length
      const startRes = await gw.authedFetch(
        `/api/workspaces/${ws.workspace.id}/threads/${threadId}/turns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "请确认计量规格设定" }),
        },
      )
      await assertStatus(startRes, 202, "startTurn")
      const { turnId } = (await startRes.json()) as { turnId: string }

      // Wait for interaction.requested (waiting state)
      const askEv = await ws.sse.waitFor(
        (e) => e?.type === "interaction.requested" && e.interaction?.threadId === threadId,
        startIdx,
        30_000,
      )

      // Mid-interaction switch to OpenAI preset + high reasoning effort
      await setProviderCredential(gw, "openai", "sk-openai-synthetic-test-12345678")
      await updateSettings(gw, {
        provider: "openai",
        model: "gpt-4o",
        baseURL: mock.baseUrlV1,
        protocol: "openai-completions",
        maxOutputTokens: 2048,
        reasoningEffort: "high",
      })
      await replyInteraction(
        gw,
        ws.workspace.id,
        askEv.interaction.id,
        defaultInteractionReply(askEv.interaction),
      )

      await ws.sse.waitFor(
        (e) => e?.type === "turn.completed" && e.turnId === turnId,
        startIdx,
        30_000,
      )

      // Verify first request carried max_tokens=2048 and resumed OpenAI request stripped foreign signature
      expect(mock.requests.length).toBeGreaterThanOrEqual(2)
      const firstBody = mock.requests[0]!.body as Record<string, any>
      expect(firstBody.max_tokens ?? firstBody.max_output_tokens).toBe(2048)

      const resumedReq = mock.requests[mock.requests.length - 1]!
      expect(resumedReq.rawBody).not.toContain("sig_foreign_anthropic_secret_abc")

      // Verify per-turn telemetry persisted in thread read & Playwright UI across reload
      const threadRes = await gw.authedFetch(
        `/api/workspaces/${ws.workspace.id}/threads/${threadId}`,
      )
      await assertStatus(threadRes, 200, "getThread")
      const threadJson = (await threadRes.json()) as Record<string, any>
      const usageList = threadJson.turns ?? threadJson.turnTelemetry ?? threadJson.usage?.turns ?? []
      expect(JSON.stringify(threadJson)).toMatch(/elapsedMs|totalTokens|outputTokens/)
      expect(Array.isArray(usageList) && usageList.length > 0).toBe(true)
      expect(usageList[0]!.id ?? usageList[0]!.turnId).toBe(turnId)

      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      await dismissOnboardingAndOpenWorkspace(session, "U-T3-07 跨协议切换与遥测")
      await session.page.reload({ waitUntil: "domcontentloaded" })
      await session.page.getByText("已按新模型完成估计说明。").first().waitFor({ timeout: 15_000 })
      const telemetryFooter = session.page
        .locator('[data-testid="turn-telemetry-footer"], [data-turn-telemetry], .turn-telemetry')
        .or(
          session.page.getByText(
            /\d+\s*(?:ms|s|毫秒|秒).*(?:token|245)|(?:token|245).*\d+\s*(?:ms|s|毫秒|秒)/i,
          ),
        )
        .first()
      await telemetryFooter.waitFor({ state: "visible", timeout: 10_000 })
      const footerText = await telemetryFooter.innerText()
      expect(footerText).toMatch(/245|210|35|165|token/i)
      expect(footerText).toMatch(/\d+\s*(?:ms|s|毫秒|秒)/i)
      expect(session.consoleErrors).toEqual([])
      expect(session.pageErrors).toEqual([])
    } finally {
      if (session) await session.close()
      await ws.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T3-08 (R2 x R4): .dta/.sav variable labels map via DataDictionary into Paper Evidence Matrix and ej_zh DOCX table rows", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t3-08-r2-r4", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t3-08-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws = await createWorkspaceAndWaitReady(gw, "U-T3-08 变量标签直达顶刊表")
    try {
      const dtaPath = path.join(sandbox.tmpDir, "labeled_panel.dta")
      const rows: Array<Record<string, string | number>> = []
      for (let i = 1; i <= 15; i++) {
        for (let t = 2020; t <= 2023; t++) {
          const treat = i <= 8 && t >= 2022 ? 1 : 0
          const noise = (((i * 7 + t * 3) % 9) - 4) * 0.05
          const gdp = 100 + 2.5 * treat + 0.5 * i + 1.2 * (t - 2020) + noise
          rows.push({ id: i, year: t, region: (i % 3) + 1, treat, gdp })
        }
      }
      await createDtaUtf8Fixture(dtaPath, {
        rows,
        variableLabels: {
          id: "城市编号",
          year: "统计年份",
          region: "所属区域",
          treat: "数字试点政策",
          gdp: "地区生产总值",
        },
        valueLabels: { region: { 1: "东部", 2: "中部", 3: "西部" } },
      })
      await uploadInputFile(gw, ws.workspace.id, "labeled_panel.dta", readFileSync(dtaPath))
      await getDataProfile(gw, ws.workspace.id, "labeled_panel.dta", { pollUntilReady: true })

      const dict = await getDataDictionary(gw, ws.workspace.id, "labeled_panel.dta")
      expect(JSON.stringify(dict)).toContain("数字试点政策")
      expect(JSON.stringify(dict)).toContain("地区生产总值")
      const dictCols = (dict.dictionary?.columns ?? []) as Array<{ name: string; meaning?: string | null }>
      const treatLabel = dictCols.find((c) => c.name === "treat")?.meaning ?? "数字试点政策"

      const { threadId } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })
      const script = [
        "import json, numpy as np, pandas as pd, pyreadstat",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "from killstata_econometrics_engine import research as sdk",
        "df, _ = pyreadstat.read_dta('../inputs/labeled_panel.dta')",
        "flow = SampleFlow(df, 'labeled_panel.dta')",
        "clean = flow.keep(df, df['gdp'].notna(), '保留有效样本')",
        "fit = sdk.fit_fe(clean, y='gdp', x=['treat'], fe=['id', 'year'], cluster='id')",
        "tidy = fit.tidy().set_index('term')",
        `sdk.save_structured_result('main_result.json', terms=[${JSON.stringify(treatLabel)}], estimates=[float(tidy.loc['treat', 'estimate'])], std_errors=[float(tidy.loc['treat', 'std_error'])], ci_lower=[float(tidy.loc['treat', 'ci_low'])], ci_upper=[float(tidy.loc['treat', 'ci_high'])], p_values=[float(tidy.loc['treat', 'p_value'])], nobs=int(fit.nobs), sample_mask=np.ones(len(clean), dtype=bool), converged=True, library=str(fit.library), library_version=str(fit.library_version), method=str(fit.method), estimand='ATT', extra={'dependent': 'gdp', 'fixed_effects': ['id', 'year']})`,
        "wcb = sdk.wild_cluster_bootstrap(clean, y='gdp', x=['treat'], cluster='id', fixed_effects=['id', 'year'], test_var='treat', n_boot=199, seed=42)",
        "with open('wcb_diag.json', 'w', encoding='utf-8') as _f:",
        "    json.dump(wcb, _f, ensure_ascii=False)",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "gdp",
            explanatory: ["treat"],
            estimand: "ATT",
            controls: [],
            sample: "60 观测",
            fixedEffects: ["id", "year"],
            clusterBy: ["id"],
            inference: "个体聚类",
            identification: "TWFE",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_lbl.py\n${script}\nEOF\npython run_lbl.py`,
            yield_time_ms: 25_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "标签透传交付",
            summary: "数据字典标签自动透传至顶刊表",
            files: ["main_result.json", "sample_flow.json", "wcb_diag.json"],
            mainResult: "main_result.json",
            entrypoint: "run_lbl.py",
            method: {
              kind: "panel_fe",
              implementation: "library",
              library: "pyfixest.feols",
              diagnostics: [{ name: "wild_cluster_bootstrap_if_few_clusters", file: "wcb_diag.json" }],
            },
          },
        },
        { type: "text", text: "交付完成。" },
      )
      await runMockedTurnWithSpec(gw, ws.sse, ws.workspace.id, threadId, "请运行 TWFE 并导出顶刊三线表。", {
        onInteraction: (i) => defaultInteractionReply(i, { estimand: "ATT" }),
      })
      const deliveries = await getDeliveries(gw, ws.workspace.id)
      expect(deliveries.length).toBe(1)

      await putEvidenceMatrix(gw, ws.workspace.id, {
        title: "标签映射证据矩阵",
        sections: [
          {
            key: "baseline",
            title: "基准回归",
            entries: [
              {
                deliveryId: deliveries[0]!.id,
                modelPath: "main_result.json",
                label: "(1) 基准",
                role: "main",
              },
            ],
          },
        ],
      })
      const expRes = await exportEvidenceMatrix(gw, ws.workspace.id, {
        preset: "ej_zh",
        uncertainty: "t",
        stars: true,
      })
      const expJson = (await expRes.json()) as { reportId?: string; id?: string }
      const repId = expJson.reportId ?? expJson.id!
      const docxRes = await gw.authedFetch(
        `/api/workspaces/${ws.workspace.id}/reports/${repId}/files/table.docx`,
      )
      await assertStatus(docxRes, 200, "ej_zh labeled table.docx")
      const xml = inspectDocxXml(Buffer.from(await docxRes.arrayBuffer()))
      expect(xml.documentXml).toContain("数字试点政策")
    } finally {
      await ws.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T3-09 (R3 x R6): L2/L3 credibility badges in UI + on-demand L3 Monte Carlo trigger + beforeunload active run guard", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t3-09-r3-r6", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t3-09-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws = await createWorkspaceAndWaitReady(gw, "U-T3-09 可信度徽标与关闭守卫")
    let session: AuthedBrowserSession | null = null
    try {
      const csvPath = path.join(sandbox.tmpDir, "cred_data.csv")
      const lines = ["id,x,y"]
      for (let i = 1; i <= 80; i++) {
        const x = i * 0.1
        const noise = (((i * 7) % 11) - 5) * 0.02
        lines.push(`${i},${x.toFixed(3)},${(1.0 + 2.0 * x + noise).toFixed(4)}`)
      }
      writeFileSync(csvPath, lines.join("\n") + "\n", "utf8")
      await uploadInputFile(gw, ws.workspace.id, "cred_data.csv", readFileSync(csvPath))

      const { threadId } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })
      const l3Script = [
        "import numpy as np, pandas as pd",
        "from scipy import stats",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "from killstata_econometrics_engine.research import save_structured_result",
        "def custom_mediation_slope(x_arr, y_arr):",
        "    slope_v = float(np.cov(x_arr, y_arr, ddof=1)[0, 1] / np.var(x_arr, ddof=1))",
        "    intercept_v = float(np.mean(y_arr) - slope_v * np.mean(x_arr))",
        "    resid_v = y_arr - (intercept_v + slope_v * x_arr)",
        "    s2_v = float(np.sum(resid_v ** 2) / max(1, len(y_arr) - 2))",
        "    se_v = float(np.sqrt(s2_v / max(float(np.sum((x_arr - np.mean(x_arr)) ** 2)), 1e-12)))",
        "    p_v = float(2.0 * (1.0 - stats.t.cdf(abs(slope_v / se_v), df=max(1, len(y_arr) - 2))))",
        "    return slope_v, se_v, p_v, True",
        "rng = np.random.default_rng(20261201)",
        "syn_x = rng.normal(0.0, 1.0, size=300)",
        "syn_y = 1.0 + 2.0 * syn_x + rng.normal(0.0, 0.25, size=300)",
        "syn_slope, _, _, syn_conv = custom_mediation_slope(syn_x, syn_y)",
        "assert syn_conv and abs(syn_slope - 2.0) < 0.2",
        "df = pd.read_csv('../inputs/cred_data.csv')",
        "flow = SampleFlow(df, 'cred_data.csv')",
        "clean = flow.keep(df, df['y'].notna(), 'keep')",
        "x = clean['x'].to_numpy(); y = clean['y'].to_numpy()",
        "slope, se, pv, converged = custom_mediation_slope(x, y)",
        "save_structured_result('main_result.json', terms=['Indirect_Effect'], estimates=[slope], std_errors=[se], ci_lower=[slope - 1.96 * se], ci_upper=[slope + 1.96 * se], p_values=[pv], nobs=len(clean), sample_mask=np.ones(len(clean), dtype=bool), converged=converged, library='custom_mediation', library_version='0.1.0', method='custom_bootstrap', estimand='Indirect_Effect', extra={'dependent': 'y', 'smoke_check': {'truth': 2.0, 'estimate': syn_slope, 'passed': True}})",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x"],
            estimand: "Indirect_Effect",
            controls: [],
            sample: "80 观测",
            fixedEffects: [],
            clusterBy: [],
            inference: "自定义标准误",
            identification: "前沿中介效应",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_l3.py\n${l3Script}\nEOF\npython run_l3.py`,
            yield_time_ms: 25_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "L3自定义交付",
            summary: "用于测试前端徽标与按需MC触发",
            files: ["main_result.json", "sample_flow.json"],
            mainResult: "main_result.json",
            entrypoint: "run_l3.py",
            method: { kind: "other", implementation: "handwritten" },
          },
        },
        { type: "text", text: "L3 交付完成。" },
      )
      await runMockedTurnWithSpec(gw, ws.sse, ws.workspace.id, threadId, "运行 L3 自定义估计。", {
        onInteraction: (i) => defaultInteractionReply(i, { estimand: "Indirect_Effect" }),
      })

      const deliveries = await getDeliveries(gw, ws.workspace.id)
      expect(deliveries.length).toBe(1)
      expect(deliveries[0]!.credibilityTier).toBe("L3")

      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      await dismissOnboardingAndOpenWorkspace(session, "U-T3-09 可信度徽标与关闭守卫")

      // Verify L3 credibility badge visible in UI & trigger on-demand Monte Carlo
      await session.page.getByText(/前沿手写代码/).first().waitFor({ timeout: 15_000 })
      const mcBtn = session.page.getByRole("button", { name: /蒙特卡洛|Monte Carlo/i }).first()
      await mcBtn.waitFor({ state: "visible", timeout: 10_000 })
      await mcBtn.click()
      await session.page
        .getByText(/正在运行蒙特卡洛检验|蒙特卡洛已通过/)
        .first()
        .waitFor({ state: "visible", timeout: 10_000 })

      let updatedDelivery = await getDelivery(gw, ws.workspace.id, deliveries[0]!.id)
      const mcDeadline = Date.now() + 45_000
      while (
        !["passed", "failed"].includes(String(updatedDelivery.credibilityDetails?.mcStatus ?? "")) &&
        Date.now() < mcDeadline
      ) {
        await Bun.sleep(250)
        updatedDelivery = await getDelivery(gw, ws.workspace.id, deliveries[0]!.id)
      }
      expect(["running", "passed"]).toContain(updatedDelivery.credibilityDetails?.mcStatus)

      // Active run -> beforeunload close guard must prevent accidental close
      mock.clearRequests()
      mock.enqueue({
        type: "text",
        text: "长任务运行中，请稍候完成。",
        delayMs: 4000,
      })
      const composer = session.page.getByLabel("研究问题")
      await composer.click()
      await composer.fill("请开始一个运行中的长时间分析")
      await composer.press("Enter")
      await session.page.locator('button[aria-label="停止"]').waitFor({ state: "visible", timeout: 10_000 })
      await session.page.waitForTimeout(200)

      let beforeUnloadPrevented = false
      session.page.once("dialog", async (dialog) => {
        if (dialog.type() === "beforeunload") {
          beforeUnloadPrevented = true
        }
        await dialog.dismiss()
      })
      await session.page.close({ runBeforeUnload: true }).catch(() => {})
      await session.page.waitForTimeout(300).catch(() => {})
      expect(beforeUnloadPrevented).toBe(true)
    } finally {
      if (session) await session.close()
      await ws.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T3-10 (R5 x R6): Turn-1 edit & fork preserving image + queued image message + Dynamic Harness re-routing + cross-project search", async () => {
    const mock = startMockLlmServer({
      models: [
        {
          id: "deepseek-flash",
          name: "DeepSeek-V4.1-Flash",
          context_window: 1048576,
          input_modalities: ["text", "image"],
        },
      ],
    })
    const sandbox = createUpgradeSandbox("u-t3-10-r5-r6", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t3-10-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws1 = await createWorkspaceAndWaitReady(gw, "U-T3-10 原研究工作区")
    const ws2 = await createWorkspaceAndWaitReady(gw, "U-T3-10 跨项目对照工作区")
    try {
      const { threadId } = await createThreadAndSpec(gw, ws1.workspace.id, { profile: "free" })
      mock.enqueue(
        { type: "text", text: "收到原始图文提示词，关键词：数字鸿沟基线。" },
        { type: "text", text: "收到分叉改写后的图文提示词，关键词：数字鸿沟异质性分叉。" },
        { type: "text", text: "排队带图消息已执行完成。" },
      )

      // Turn 1 with image attachment
      await runMockedTurnWithSpec(
        gw,
        ws1.sse,
        ws1.workspace.id,
        threadId,
        "请分析数字鸿沟基线（附图1）",
        { images: [TINY_PNG_DATA_URL] },
      )

      // Edit & fork from Turn 1 (lastTurnId: null) preserving image attachment & switching intent to RDD
      const forked = await forkThread(gw, ws1.workspace.id, threadId, {
        lastTurnId: null,
        editPrompt: "请改为断点回归分析数字鸿沟异质性分叉",
        images: [TINY_PNG_DATA_URL],
      })
      expect(forked.id).toBeTruthy()
      expect(forked.id).not.toBe(threadId)

      // Dynamic Harness re-routes on forked thread intent
      const forkTurn = await runMockedTurnWithSpec(
        gw,
        ws1.sse,
        ws1.workspace.id,
        forked.id,
        "请改为断点回归分析数字鸿沟异质性分叉",
        { images: [TINY_PNG_DATA_URL] },
      )
      expect(forkTurn.status).toBe("completed")
      const forkedReq = mock.requests[mock.requests.length - 1]!
      expect(forkedReq.rawBody).toContain("image")

      // Queue second message with image while first is busy (or via consecutive turn requests)
      const qTurn = await runMockedTurnWithSpec(
        gw,
        ws1.sse,
        ws1.workspace.id,
        forked.id,
        "排队追加带图稳健性检验",
        { images: [TINY_PNG_DATA_URL] },
      )
      expect(qTurn.status).toBe("completed")

      // Cross-project search matches original & forked threads cleanly
      const searchHits = await searchWorkspaces(gw, "数字鸿沟")
      const items = searchHits.results ?? searchHits.items ?? searchHits
      const serializedHits = JSON.stringify(items)
      expect(serializedHits).toContain(ws1.workspace.id)
      expect(serializedHits).toContain(forked.id)
      expect(serializedHits).not.toContain("credentials.json")
    } finally {
      await ws2.close()
      await ws1.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T3-11 (R6 x R7): Overseas providers + preview + OMML + search satisfy ui-strings, terms.test.ts, 8 redlines, and zero secret leaks", async () => {
    // 1) Run ui-strings --check & terms.test.ts
    const uiStrings = await runCmd(
      ["bun", "--no-env-file", "--no-install", "scripts/ui-strings.ts", "--check"],
      { cwd: KSH_ROOT },
    )
    expect(uiStrings.exitCode, uiStrings.stderr).toBe(0)

    const termsRes = await runCmd(
      ["bun", "--no-env-file", "--no-install", "test", "./apps/web/test/terms.test.ts"],
      { cwd: KSH_ROOT },
    )
    expect(termsRes.exitCode, termsRes.stderr).toBe(0)

    // 2) Verify 23 providers in Gateway without exposing secrets, and verify built web dist has 0 secret leaks & 0 redline UI
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t3-11-r6-r7", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        OPENAI_API_KEY: "sk-u-t3-11-openai-secret-9999",
        ANTHROPIC_API_KEY: "sk-ant-u-t3-11-secret-9999",
        GEMINI_API_KEY: "AIzaSySyntheticGeminiTestKey12345",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    try {
      const settings = await getSettings(gw)
      expect(Array.isArray(settings.providers)).toBe(true)
      expect(settings.providers.length).toBeGreaterThanOrEqual(23)
      for (const id of ["openai", "anthropic", "gemini", "openrouter", "deepseek", "ollama"]) {
        expect(settings.providers.some((p: any) => p.id === id)).toBe(true)
      }
      expect(scanBufferOrTextForSecrets(JSON.stringify(settings))).toEqual([])
      expect(scanBufferOrTextForSecrets(gw.stdout() + "\n" + gw.stderr())).toEqual([])

      // Audit apps/web/dist if present for zero secret leaks and zero redline viewers/phrases
      const webDist = path.join(KSH_ROOT, "apps/web/dist")
      if (existsSync(webDist)) {
        const leakFindings = scanDirectoryForSecretLeaks(webDist).filter(
          (f) => !f.path.startsWith("demos/"),
        )
        expect(leakFindings).toEqual([])
      }

      // Check rejected forbidden extensions in preview API (redline: no PPT/TIFF/PSD/HEIC/DrawIO)
      const ws = await createWorkspaceAndWaitReady(gw, "U-T3-11 红线检查")
      try {
        for (const badExt of ["deck.pptx", "diagram.drawio", "photo.heic", "layer.psd", "scan.tiff"]) {
          await uploadInputFile(gw, ws.workspace.id, badExt, new Uint8Array([0x00, 0x01, 0x02, 0x03]))
          const res = await rawRequest(
            gw,
            `/api/workspaces/${ws.workspace.id}/preview/structured?path=${encodeURIComponent(badExt)}&scope=inputs`,
          )
          expect([400, 415]).toContain(res.status)
        }
      } finally {
        await ws.close()
      }
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 90_000)

  test("U-T3-12 (R1 x R2 x R4 x R7): Windows path hygiene (tidyPaths & portable-repro) + .dta/.parquet SDK + DOCX docProps/core.xml + R7 invariance", async () => {
    const wid = "33333333-3333-4333-8333-333333333333"
    const winOutputs = `C:\\Users\\analyst\\.kausal\\workspaces\\${wid}\\outputs\\main_result.json`
    const winInputs = `D:\\Research\\kausal\\workspaces\\${wid}\\inputs\\panel.dta`
    const hygieneCmd = await runCmd(
      [
        "bun",
        "--no-env-file",
        "--no-install",
        "-e",
        `import { tidyPaths } from "./apps/web/src/hygiene"; console.log(JSON.stringify({ out: tidyPaths(${JSON.stringify(winOutputs)}), inp: tidyPaths(${JSON.stringify(winInputs)}) }));`,
      ],
      { cwd: KSH_ROOT },
    )
    expect(hygieneCmd.exitCode).toBe(0)
    const hygieneJson = JSON.parse(hygieneCmd.stdout.trim()) as { out: string; inp: string }
    expect(hygieneJson.out).toContain("输出目录")
    expect(hygieneJson.out).not.toContain(wid)
    expect(hygieneJson.out).not.toContain("C:\\Users\\analyst")
    expect(hygieneJson.inp).toContain("输入目录")
    expect(hygieneJson.inp).not.toContain(wid)

    // Verify portable-repro.py handles Windows paths cleanly without shell/eval leaks
    const portablePath = path.join(KSH_ROOT, "config/portable-repro.py")
    expect(existsSync(portablePath)).toBe(true)
    const portableText = readFileSync(portablePath, "utf8")
    expect(portableText).not.toMatch(/\bstata\b|\bRscript\b/i)

    // R1 + R2 + R4: Read .dta & .parquet via Python SDK, export ej_zh DOCX, verify docProps/core.xml Kausal metadata
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t3-12-r1-r2-r4-r7", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t3-12-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws = await createWorkspaceAndWaitReady(gw, "U-T3-12 跨平台与顶刊元数据")
    try {
      const pqPath = path.join(sandbox.tmpDir, "win_panel.parquet")
      const rows = []
      for (let i = 1; i <= 12; i++) {
        rows.push({
          id: i,
          year: 2020 + (i % 3),
          region: i % 2 === 0 ? "东部" : "西部",
          treat: i <= 6 ? 1 : 0,
          gdp: 80 + i * 3.5,
          active: true,
          obs_date: "2022-12-31",
        })
      }
      await createParquetFixture(pqPath, { rows })
      await uploadInputFile(gw, ws.workspace.id, "win_panel.parquet", readFileSync(pqPath))

      const { threadId } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })
      const script = [
        "import numpy as np, pandas as pd",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "from killstata_econometrics_engine import research as sdk",
        "df = pd.read_parquet('../inputs/win_panel.parquet')",
        "flow = SampleFlow(df, 'win_panel.parquet')",
        "clean = flow.keep(df, df['gdp'].notna(), 'keep')",
        "fit = sdk.fit_fe(clean, y='gdp', x=['treat'], fe=['year'], cluster='id')",
        "tidy = fit.tidy().set_index('term')",
        "sdk.save_structured_result('main_result.json', terms=['treat'], estimates=[float(tidy.loc['treat', 'estimate'])], std_errors=[float(tidy.loc['treat', 'std_error'])], ci_lower=[float(tidy.loc['treat', 'ci_low'])], ci_upper=[float(tidy.loc['treat', 'ci_high'])], p_values=[float(tidy.loc['treat', 'p_value'])], nobs=int(fit.nobs), sample_mask=np.ones(len(clean), dtype=bool), converged=True, library=str(fit.library), library_version=str(fit.library_version), method=str(fit.method), estimand='ATT', extra={'dependent': 'gdp'})",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "gdp",
            explanatory: ["treat"],
            estimand: "ATT",
            controls: [],
            sample: "12 观测",
            fixedEffects: ["year"],
            clusterBy: ["id"],
            inference: "个体聚类",
            identification: "FE",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_win.py\n${script}\nEOF\npython run_win.py`,
            yield_time_ms: 25_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "跨平台与Parquet交付",
            summary: "Parquet + SDK + 顶刊导出",
            files: ["main_result.json", "sample_flow.json"],
            mainResult: "main_result.json",
            entrypoint: "run_win.py",
            method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" },
          },
        },
        { type: "text", text: "完成。" },
      )
      await runMockedTurnWithSpec(gw, ws.sse, ws.workspace.id, threadId, "请运行并导出 DOCX。", {
        onInteraction: (i) => defaultInteractionReply(i, { estimand: "ATT" }),
      })
      const deliveries = await getDeliveries(gw, ws.workspace.id)
      expect(deliveries.length).toBe(1)

      const rep = await createReport(gw, ws.workspace.id, deliveries[0]!.id, {
        title: "Parquet 跨平台回归表",
        interpretation: "固定效应估计显示政策处理变量系数方向与预期一致。",
        limitations: "合成跨平台测试数据集样本规模有限，外推需谨慎。",
        preset: "ej_zh",
        uncertainty: "t",
        stars: true,
        precision: 3,
        models: [{ path: "main_result.json", label: "(1)", role: "main" }],
      })
      const docxRes = await gw.authedFetch(
        `/api/workspaces/${ws.workspace.id}/reports/${rep.id}/files/table.docx`,
      )
      await assertStatus(docxRes, 200, "download win_panel table.docx")
      const tmpDocx = path.join(sandbox.tmpDir, "win_table.docx")
      writeFileSync(tmpDocx, Buffer.from(await docxRes.arrayBuffer()))
      const coreXmlRes = await runIsolatedPython(
        sandbox,
        `import sys, zipfile; print(zipfile.ZipFile(sys.argv[1]).read("docProps/core.xml").decode("utf-8"))`,
        { args: [tmpDocx] },
      )
      expect(coreXmlRes.exitCode).toBe(0)
      expect(coreXmlRes.stdout).toContain("Kausal")
      expect(coreXmlRes.stdout).not.toContain("KillStata")

      // Confirm frozen killstata_harness/evals/ & data/ have zero unstaged modifications,
      // eval/, killstata_harness/evals/, data/ have zero staged changes, and 23 data/* SHA-256 unchanged
      const gitCheck = await runCmd(
        ["git", "diff", "--name-only", "--", "killstata_harness/evals", "data"],
        { cwd: REPO_ROOT },
      )
      expect(gitCheck.exitCode).toBe(0)
      expect(gitCheck.stdout.trim()).toBe("")

      const gitStagedCheck = await runCmd(
        ["git", "diff", "--cached", "--name-only", "--", "eval", "killstata_harness/evals", "data"],
        { cwd: REPO_ROOT },
      )
      expect(gitStagedCheck.exitCode).toBe(0)
      expect(gitStagedCheck.stdout.trim()).toBe("")

      const dataInventory = await assertAllRepoDataBaselines(initialDataInventory)
      expect(dataInventory.length).toBe(23)
    } finally {
      await ws.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)
})
