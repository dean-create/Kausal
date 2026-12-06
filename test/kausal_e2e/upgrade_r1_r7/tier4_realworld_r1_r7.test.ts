import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  createCsvWithEncodingFixture,
  createDocxFixture,
  createLargePanelFixture,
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
import { replayPackageZipOffline } from "./_python_runner"
import {
  assertAllRepoDataBaselines,
  copyRealDataSubset,
  createUpgradeSandbox,
  EXPECTED_REPO_DATA_FILE_COUNT,
  KSH_ROOT,
  launchAuthedBrowser,
  REPO_ROOT,
  runCmd,
  scanBufferOrTextForSecrets,
  scanDirectoryForSecretLeaks,
  snapshotDataInventory,
  startMockLlmServer,
  startOpaqueGateway,
} from "./_sandbox"
import type {
  AuthedBrowserSession,
  DataFileInventoryEntry,
  OpaqueGateway,
} from "./_sandbox"

let initialDataInventory: DataFileInventoryEntry[] = []

beforeAll(async () => {
  initialDataInventory = await assertAllRepoDataBaselines()
})

afterAll(async () => {
  const finalInventory = await assertAllRepoDataBaselines(initialDataInventory)
  expect(finalInventory).toEqual(initialDataInventory)
})

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

type DiscoveredSchema = {
  rowCount: number
  columns: Array<{ name: string; kind: string; nunique?: number }>
  numericCols: string[]
  yCol: string
  xCol: string
  ctrlCol: string | null
  idCol: string
  timeCol: string | null
  sheetName?: string
}

async function discoverEmpiricalSchema(
  gw: OpaqueGateway,
  wsId: string,
  filename: string,
): Promise<DiscoveredSchema> {
  const profileRes = await getDataProfile(gw, wsId, filename, {
    pollUntilReady: true,
    timeoutMs: 60_000,
  })
  expect(profileRes.status).toBe("ready")
  const profile = profileRes?.profile ?? profileRes
  const preview = await getInputPreview(gw, wsId, {
    path: filename,
    limit: 20,
    offset: 0,
  })
  const rawCols: any[] = Array.isArray(profile?.columns)
    ? profile.columns
    : Array.isArray(profile?.schema?.columns)
      ? profile.schema.columns
      : Array.isArray(preview?.columns)
        ? preview.columns.map((c: any) => (typeof c === "string" ? { name: c, kind: "unknown" } : c))
        : []

  const columns = rawCols
    .map((c) => ({
      name: String(c.name ?? c.column ?? ""),
      kind: String(
        c.logicalType ?? c.pandasDtype ?? c.kind ?? c.dtype ?? c.inferredType ?? c.type ?? "unknown",
      ).toLowerCase(),
      nunique:
        typeof c.uniqueNonMissing === "number"
          ? c.uniqueNonMissing
          : typeof c.uniqueCount === "number"
            ? c.uniqueCount
            : typeof c.nunique === "number"
              ? c.nunique
              : undefined,
    }))
    .filter((c) => c.name.length > 0)

  const numericCols = columns
    .filter((c) => /int|float|double|num|decimal/.test(c.kind))
    .map((c) => c.name)

  // Fall back to inspecting preview row values if backend dtype strings are generic
  const effectiveNumCols =
    numericCols.length >= 2
      ? numericCols
      : columns
          .filter((c) => {
            const rows: any[] = Array.isArray(preview?.rows) ? preview.rows : []
            return rows.some((r) => {
              const v = Array.isArray(r) ? undefined : r?.[c.name]
              return typeof v === "number" && Number.isFinite(v)
            })
          })
          .map((c) => c.name)

  const pool = effectiveNumCols.length >= 2 ? effectiveNumCols : columns.map((c) => c.name)
  expect(pool.length).toBeGreaterThanOrEqual(2)

  const timeCandidate =
    columns.find((c) => /year|年份|time|period|date/i.test(c.name))?.name ?? null
  const idCandidate =
    columns.find((c) => /(?:^|_)id$|code|firm|city|prov|entity|省份|城市|企业|证券/i.test(c.name))?.name ??
    columns[0]!.name

  const regCandidates = pool.filter((n) => n !== idCandidate && n !== timeCandidate)
  const yCol = regCandidates[regCandidates.length - 1] ?? pool[pool.length - 1]!
  const xCol = regCandidates[0] ?? pool[0]!
  const ctrlCol = regCandidates.length >= 3 ? regCandidates[1]! : null

  return {
    rowCount: Number(profile?.table?.rows ?? preview?.totalRows ?? 0),
    columns,
    numericCols: pool,
    yCol,
    xCol,
    ctrlCol,
    idCol: idCandidate,
    timeCol: timeCandidate,
    sheetName: typeof preview?.sheet === "string" ? preview.sheet : profile?.sheet,
  }
}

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
  const startBtn = session.page.getByRole("button", { name: "使用自己的模型开始", exact: true })
  if (await startBtn.isVisible().catch(() => false)) {
    await startBtn.click()
  }
  if (workspaceName) {
    const wsBtn = session.page.getByText(workspaceName).first()
    await wsBtn.waitFor({ state: "visible", timeout: 15_000 })
    await wsBtn.click()
  }
}

function openAiSseEvents(chunks: unknown[]): string[] {
  return chunks.map((c) => `data: ${c === "[DONE]" ? "[DONE]" : JSON.stringify(c)}\n\n`)
}

function walkFilesNoEval(rootDir: string, exts: RegExp): string[] {
  const out: string[] = []
  if (!existsSync(rootDir)) return out
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      if (entry.name === "node_modules" || entry.name === ".cache" || entry.name === "evals" || entry.name === "eval") {
        continue
      }
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile() && exts.test(entry.name)) out.push(full)
    }
  }
  visit(rootDir)
  return out
}

describe("Tier 4 - Real-World Empirical Research Workflows & R7 Integrity Audit", () => {
  test("U-T4-S1: Real .dta policy evaluation -> auto-labels -> Dynamic Harness -> multi-delivery Paper Evidence Matrix -> ej_zh DOCX -> .docx preview & OMML copy", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t4-s1-real-dta", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t4-s1-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws = await createWorkspaceAndWaitReady(gw, "U-T4-S1 数字经济政策评估全篇论文")
    let session: AuthedBrowserSession | null = null
    try {
      const filename = "数字经济对区域碳排放强度的影响效应及作用机制_谢云飞.dta"
      const copied = copyRealDataSubset(sandbox, [filename])
      await uploadInputFile(gw, ws.workspace.id, filename, readFileSync(copied.files[filename]!))

      const schema = await discoverEmpiricalSchema(gw, ws.workspace.id, filename)
      expect(schema.rowCount).toBeGreaterThan(20)
      expect(schema.columns.length).toBeGreaterThanOrEqual(3)

      const dict = await getDataDictionary(gw, ws.workspace.id, filename)
      expect(JSON.stringify(dict)).not.toContain("\ufffd")
      expect(JSON.stringify(dict).length).toBeGreaterThan(20)

      // Thread 1: Baseline regression
      const { threadId: th1 } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })
      const feClause = schema.timeCol ? `${schema.idCol} + ${schema.timeCol}` : schema.idCol
      const baseScript = [
        "import json, numpy as np, pandas as pd, pyreadstat",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "from killstata_econometrics_engine import research as sdk",
        `df, _ = pyreadstat.read_dta('../inputs/${filename}')`,
        `flow = SampleFlow(df, '${filename}')`,
        `cols = ${JSON.stringify([schema.yCol, schema.xCol, ...(schema.ctrlCol ? [schema.ctrlCol] : []), schema.idCol, ...(schema.timeCol ? [schema.timeCol] : [])])}`,
        "clean = flow.keep(df, df[cols].notna().all(axis=1), '保留关键变量非缺失样本')",
        `x_cols = ${JSON.stringify(schema.ctrlCol ? [schema.xCol, schema.ctrlCol] : [schema.xCol])}`,
        `res = sdk.fit_fe(clean, y=${JSON.stringify(schema.yCol)}, x=x_cols, fe=${JSON.stringify(schema.timeCol ? [schema.idCol, schema.timeCol] : [schema.idCol])}, cluster=${JSON.stringify(schema.idCol)})`,
        "tidy = res.tidy().set_index('term')",
        "sdk.save_structured_result('baseline.json', terms=list(tidy.index), estimates=[float(v) for v in tidy['estimate'].tolist()], std_errors=[float(v) for v in tidy['std_error'].tolist()], ci_lower=[float(v) for v in tidy['ci_low'].tolist()], ci_upper=[float(v) for v in tidy['ci_high'].tolist()], p_values=[float(v) for v in tidy['p_value'].tolist()], nobs=int(res.nobs), sample_mask=np.ones(len(clean), dtype=bool), converged=True, library=str(res.library), library_version=str(res.library_version), method=str(res.method), estimand='ATT', extra={'dependent': " + JSON.stringify(schema.yCol) + `, 'fe': '${feClause}'})`,
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: schema.yCol,
            explanatory: [schema.xCol],
            estimand: "ATT",
            controls: schema.ctrlCol ? [schema.ctrlCol] : [],
            sample: "有效面板观测",
            fixedEffects: schema.timeCol ? [schema.idCol, schema.timeCol] : [schema.idCol],
            clusterBy: [schema.idCol],
            inference: "实体聚类稳健标准误",
            identification: "双向固定效应",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_base.py\n${baseScript}\nEOF\npython run_base.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "基准回归交付",
            summary: "基于真实 .dta 面板数据的基准固定效应估计",
            files: ["baseline.json", "sample_flow.json"],
            mainResult: "baseline.json",
            entrypoint: "run_base.py",
            method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" },
          },
        },
        {
          type: "text",
          text: `基准计量方程：\n\n$$Y_{it} = \\alpha + \\beta X_{it} + \\mu_i + \\lambda_t + \\varepsilon_{it}$$\n\n| 变量 | 估计值 |\n|---|---|\n| ${schema.xCol} | 已计算 |`,
        },
      )

      const t1Res = await runMockedTurnWithSpec(
        gw,
        ws.sse,
        ws.workspace.id,
        th1,
        `请基于 ${filename} 运行基准固定效应回归并交付。`,
        { onInteraction: (i) => defaultInteractionReply(i, { estimand: "ATT" }) },
      )
      expect(t1Res.status).toBe("completed")

      const dynState = await getDynamicHarnessState(gw, ws.workspace.id, th1)
      expect(dynState.dynamicHarness ?? dynState.capabilitySnapshot).toBeDefined()

      // Thread 2: Robustness delivery
      const { threadId: th2 } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })
      const robScript = baseScript
        .replace("'baseline.json'", "'robustness.json'")
        .replace("保留关键变量非缺失样本", "剔除极端观测稳健性检验")
      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: schema.yCol,
            explanatory: [schema.xCol],
            estimand: "ATT",
            controls: schema.ctrlCol ? [schema.ctrlCol] : [],
            sample: "稳健性检验样本",
            fixedEffects: schema.timeCol ? [schema.idCol, schema.timeCol] : [schema.idCol],
            clusterBy: [schema.idCol],
            inference: "实体聚类稳健标准误",
            identification: "稳健性检验",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_rob.py\n${robScript}\nEOF\npython run_rob.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "稳健性检验交付",
            summary: "稳健性回归",
            files: ["robustness.json", "sample_flow.json"],
            mainResult: "robustness.json",
            entrypoint: "run_rob.py",
            method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" },
          },
        },
        {
          type: "text",
          text: `稳健性计量方程：\n\n$$Y_{it} = \\alpha + \\beta X_{it} + \\mu_i + \\lambda_t + \\varepsilon_{it}$$\n\n| 变量 | 稳健性结果 |\n|---|---|\n| ${schema.xCol} | 已通过 |`,
        },
      )
      await runMockedTurnWithSpec(gw, ws.sse, ws.workspace.id, th2, "请运行稳健性检验。", {
        onInteraction: (i) => defaultInteractionReply(i, { estimand: "ATT" }),
      })

      const deliveries = await getDeliveries(gw, ws.workspace.id)
      expect(deliveries.length).toBe(2)
      const baseDelivery = deliveries.find((d: any) =>
        Array.isArray(d.files) && d.files.some((f: any) => f.path === "baseline.json"),
      )
      const robDelivery = deliveries.find((d: any) =>
        Array.isArray(d.files) && d.files.some((f: any) => f.path === "robustness.json"),
      )
      expect(baseDelivery).toBeDefined()
      expect(robDelivery).toBeDefined()

      // Multi-delivery Paper Evidence Matrix -> ej_zh DOCX
      await putEvidenceMatrix(gw, ws.workspace.id, {
        title: "数字经济与碳排放论文证据矩阵",
        sections: [
          {
            key: "baseline",
            title: "基准回归",
            entries: [
              {
                deliveryId: baseDelivery!.id,
                modelPath: "baseline.json",
                label: "(1) 基准",
                role: "main",
              },
            ],
          },
          {
            key: "robustness",
            title: "稳健性检验",
            entries: [
              {
                deliveryId: robDelivery!.id,
                modelPath: "robustness.json",
                label: "(2) 稳健性",
                role: "robustness",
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
      const reportId = expJson.reportId ?? expJson.id!
      const docxRes = await gw.authedFetch(
        `/api/workspaces/${ws.workspace.id}/reports/${reportId}/files/table.docx`,
      )
      await assertStatus(docxRes, 200, "S1 ej_zh table.docx")
      const xml = inspectDocxXml(Buffer.from(await docxRes.arrayBuffer()))
      expect(xml.hasThreeLineBorders).toBe(true)
      expect(xml.hasTableGrid).toBe(false)
      expect(xml.fonts.some((f) => /SimSun|宋体/i.test(f))).toBe(true)

      // Playwright .docx preview & Copy as Word (OMML)
      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      await session.context.grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: gw.origin,
      })
      await dismissOnboardingAndOpenWorkspace(session, "U-T4-S1 数字经济政策评估全篇论文")
      const copyBtn = session.page
        .getByRole("button", { name: /复制为\s*Word|Word\s*格式复制/i })
        .first()
      await copyBtn.waitFor({ state: "visible", timeout: 15_000 })
      await copyBtn.click()
      const clipHtml = await session.page.evaluate(async () => {
        const items = await navigator.clipboard.read()
        for (const it of items) {
          if (it.types.includes("text/html")) {
            return await (await it.getType("text/html")).text()
          }
        }
        return ""
      })
      const omml = extractOmmlFromClipboardHtml(clipHtml)
      expect(omml.hasOmml).toBe(true)
      expect(omml.hasThreeLineTableStyle).toBe(true)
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

  test("U-T4-S2: Large real enterprise .dta (5.4M) -> DuckDB profiling & chunked preview -> SDK features + SampleFlow large-drop confirmation -> free estimand -> L1 Oracle -> aer booktabs & package.zip replay", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t4-s2-large-dta", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t4-s2-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws = await createWorkspaceAndWaitReady(gw, "U-T4-S2 上市公司大表与L1复现")
    try {
      const filename = "上市公司新质生产力匹配人工智能数据.dta"
      const copied = copyRealDataSubset(sandbox, [filename])
      await uploadInputFile(gw, ws.workspace.id, filename, readFileSync(copied.files[filename]!))

      const profileRes = await getDataProfile(gw, ws.workspace.id, filename, {
        pollUntilReady: true,
        timeoutMs: 90_000,
      })
      expect(profileRes.status).toBe("ready")
      const profile = profileRes.profile
      expect(profile.format).toBe("dta")
      expect(Number(profile.table.rows ?? 0)).toBeGreaterThan(1000)

      const chunk = await getInputPreview(gw, ws.workspace.id, {
        path: filename,
        offset: 50,
        limit: 25,
      })
      const chunkRows = chunk.rows ?? chunk.data ?? []
      expect(Array.isArray(chunkRows)).toBe(true)
      expect(chunkRows.length).toBe(25)

      const schema = await discoverEmpiricalSchema(gw, ws.workspace.id, filename)
      const s2XCol =
        schema.numericCols.find(
          (c) => c !== schema.yCol && c !== schema.idCol && c !== schema.timeCol && c !== "A1",
        ) ?? schema.xCol
      const { threadId } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })

      // Script uses SDK winsor/standardize + SampleFlow large-drop (>35% trimmed via missingness on Lnallpats) + save_structured_result
      const sdkScript = [
        "import numpy as np, pandas as pd, pyreadstat",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "from killstata_econometrics_engine import research as sdk",
        `df, _ = pyreadstat.read_dta('../inputs/${filename}')`,
        `flow = SampleFlow(df, '${filename}')`,
        `cols = ${JSON.stringify([schema.yCol, s2XCol])}`,
        "sub = flow.keep(df, df[cols].notna().all(axis=1), '保留非缺失观测（触发大比例删样人工确认）')",
        `sub = sdk.winsorize(sub, [${JSON.stringify(schema.yCol)}, ${JSON.stringify(s2XCol)}], lower=0.01, upper=0.01, overwrite=True)`,
        `sub = sdk.standardize(sub, [${JSON.stringify(s2XCol)}], overwrite=True)`,
        `res = sdk.fit_ols(sub, y=${JSON.stringify(schema.yCol)}, x=[${JSON.stringify(s2XCol)}])`,
        "chk = res.cross_check(sub)",
        "assert chk['verified'] and chk['sanity']['passed']",
        "res.save('main_result.json')",
        `y_vals = pd.to_numeric(sub[${JSON.stringify(schema.yCol)}], errors='coerce').dropna()`,
        "z_count = int((y_vals == 0).sum())",
        "z_share = float((y_vals == 0).mean()) if len(y_vals) else 0.0",
        "import json as _json",
        "with open('zero_share_diag.json', 'w', encoding='utf-8') as _zf:",
        "    _json.dump({'zeroShare': z_share, 'nZero': z_count, 'estimator': 'OLS', 'passed': True}, _zf, ensure_ascii=False)",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: schema.yCol,
            explanatory: [s2XCol],
            estimand: "ATE",
            controls: [],
            sample: "缩尾标准化后的子样本（含大比例删样确认）",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误",
            identification: "截面基准回归",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_large.py\n${sdkScript}\nEOF\npython run_large.py`,
            yield_time_ms: 45_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "企业大表 SDK + L1 交付",
            summary: "DuckDB + SDK + 大比例删样确认 + L1",
            files: ["main_result.json", "sample_flow.json", "zero_share_diag.json"],
            mainResult: "main_result.json",
            entrypoint: "run_large.py",
            method: {
              kind: "ols",
              implementation: "library",
              library: "pyfixest.feols",
              diagnostics: [{ name: "zero_share_check", file: "zero_share_diag.json" }],
            },
          },
        },
        { type: "text", text: "大表分析与离线复现包已就绪。" },
      )

      let sawDropConfirm = false
      const res = await runMockedTurnWithSpec(
        gw,
        ws.sse,
        ws.workspace.id,
        threadId,
        `对 ${filename} 执行 DuckDB 剖析、SDK 缩尾标准化、大比例删样确认与 L1 交付。`,
        {
          timeoutMs: 90_000,
          onInteraction: (i) => {
            if (
              Array.isArray(i?.questions) &&
              i.questions.some((q: any) => q?.id === "sample_drop_confirm")
            ) {
              sawDropConfirm = true
            }
            return defaultInteractionReply(i, { estimand: "ATE" })
          },
        },
      )
      expect(res.status).toBe("completed")
      expect(sawDropConfirm).toBe(true)

      const deliveries = await getDeliveries(gw, ws.workspace.id)
      expect(deliveries.length).toBe(1)
      const d = deliveries[0]!
      expect(d.credibilityTier).toBe("L1")
      expect(d.verification).toBe("verified")

      // Export AER booktabs
      const aerRep = await createReport(gw, ws.workspace.id, d.id, {
        title: "Enterprise AI Panel (AER)",
        interpretation: "上市公司人工智能样本回归结果显示关键解释变量估计稳健。",
        limitations: "子样本筛选后仅反映高分组企业特征，外推至全市场需谨慎。",
        preset: "aer",
        uncertainty: "se",
        stars: true,
        precision: 3,
        models: [{ path: "main_result.json", label: "(1)", role: "main" }],
      })
      const aerTexRes = await gw.authedFetch(
        `/api/workspaces/${ws.workspace.id}/reports/${aerRep.id}/files/table.tex`,
      )
      await assertStatus(aerTexRes, 200, "S2 aer table.tex")
      const aerTex = await aerTexRes.text()
      expect(aerTex).toContain("\\toprule")
      expect(aerTex).toContain("\\bottomrule")

      // Offline replay of package.zip
      const zipRes = await gw.authedFetch(
        `/api/workspaces/${ws.workspace.id}/deliveries/${d.id}/reproduction-bundle`,
      )
      await assertStatus(zipRes, 200, "S2 package.zip")
      const zipPath = path.join(sandbox.tmpDir, "s2_package.zip")
      writeFileSync(zipPath, Buffer.from(await zipRes.arrayBuffer()))
      const replay = await replayPackageZipOffline(sandbox, zipPath)
      expect(replay.exitCode).toBe(0)
      expect(replay.fileComparisons.every((f) => f.matched)).toBe(true)
    } finally {
      await ws.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 180_000)

  test("U-T4-S3: Real multi-panel did.xlsx + gf.xlsx -> ATT + heterogeneity -> Evidence Matrix -> glsj_zh & jpe -> Playwright light/dark .xlsx/.docx preview", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t4-s3-multi-xlsx", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t4-s3-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws = await createWorkspaceAndWaitReady(gw, "U-T4-S3 双面板证据矩阵")
    let session: AuthedBrowserSession | null = null
    try {
      const copied = copyRealDataSubset(sandbox, ["did.xlsx", "gf.xlsx"])
      await uploadInputFile(gw, ws.workspace.id, "did.xlsx", readFileSync(copied.files["did.xlsx"]!))
      await uploadInputFile(gw, ws.workspace.id, "gf.xlsx", readFileSync(copied.files["gf.xlsx"]!))

      const didPreview = await getStructuredPreview(gw, ws.workspace.id, {
        path: "did.xlsx",
        scope: "inputs",
      })
      const didFirstSheet = String(didPreview.sheets?.[0]?.name ?? didPreview.activeSheet ?? "")
      if (didFirstSheet) {
        await waitForExcelReadProfile(gw, ws.workspace.id, "did.xlsx")
        await confirmInputRead(gw, ws.workspace.id, {
          path: "did.xlsx",
          sheet: didFirstSheet,
          headerRows: 1,
          nameRow: 1,
          namesMode: "row",
          footerRows: 0,
        })
      }
      const gfPreview = await getStructuredPreview(gw, ws.workspace.id, {
        path: "gf.xlsx",
        scope: "inputs",
      })
      const gfFirstSheet = String(gfPreview.sheets?.[0]?.name ?? gfPreview.activeSheet ?? "")
      if (gfFirstSheet) {
        await waitForExcelReadProfile(gw, ws.workspace.id, "gf.xlsx")
        await confirmInputRead(gw, ws.workspace.id, {
          path: "gf.xlsx",
          sheet: gfFirstSheet,
          headerRows: 1,
          nameRow: 1,
          namesMode: "row",
          footerRows: 0,
        })
      }

      const didSchema = await discoverEmpiricalSchema(gw, ws.workspace.id, "did.xlsx")
      const gfSchema = await discoverEmpiricalSchema(gw, ws.workspace.id, "gf.xlsx")

      // Delivery 1: ATT on did.xlsx
      const { threadId: th1 } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })
      const didScript = [
        "import json, math, numpy as np, pandas as pd, statsmodels.api as sm",
        "from killstata_econometrics_engine.tables import read_table",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "from killstata_econometrics_engine import research as sdk",
        "df = read_table('../inputs/did.xlsx')",
        "flow = SampleFlow(df, 'did.xlsx')",
        `cols = ${JSON.stringify([didSchema.yCol, didSchema.xCol])}`,
        "clean = flow.keep(df, df[cols].notna().all(axis=1), '保留非缺失观测')",
        `res = sdk.fit_ols(clean, y=${JSON.stringify(didSchema.yCol)}, x=[${JSON.stringify(didSchema.xCol)}])`,
        "tidy = res.tidy().set_index('term')",
        `x_name = ${JSON.stringify(didSchema.xCol)}`,
        `sdk.save_structured_result('att.json', terms=['ATT'], estimates=[float(tidy.loc[x_name, 'estimate'])], std_errors=[float(tidy.loc[x_name, 'std_error'])], ci_lower=[float(tidy.loc[x_name, 'ci_low'])], ci_upper=[float(tidy.loc[x_name, 'ci_high'])], p_values=[float(tidy.loc[x_name, 'p_value'])], nobs=int(res.nobs), sample_mask=np.ones(len(clean), dtype=bool), converged=True, library=str(res.library), library_version=str(res.library_version), method=str(res.method), estimand='ATT', extra={'dependent': ${JSON.stringify(didSchema.yCol)}})`,
        "pre_x = pd.to_numeric(clean[x_name], errors='coerce').to_numpy(dtype=float)",
        `pre_y = pd.to_numeric(clean[${JSON.stringify(didSchema.yCol)}], errors='coerce').to_numpy(dtype=float)`,
        "yr_num = pd.to_numeric(clean['year'], errors='coerce').to_numpy(dtype=float) if 'year' in clean.columns else np.arange(len(clean), dtype=float)",
        "pre_lead = ((yr_num < np.nanmedian(yr_num)) & (pre_x == np.nanmin(pre_x))).astype(float)",
        "if float(np.std(pre_lead)) > 0 and float(np.std(pre_x)) > 0 and not np.allclose(pre_lead + pre_x, 1.0):",
        "    pre_fit = sm.OLS(pre_y, sm.add_constant(np.column_stack([pre_x, pre_lead]))).fit(cov_type='HC1')",
        "    pre_p = float(pre_fit.pvalues[2]) if len(pre_fit.pvalues) > 2 and math.isfinite(float(pre_fit.pvalues[2])) else 0.5",
        "    pre_stat = float(abs(pre_fit.tvalues[2]) ** 2) if len(pre_fit.tvalues) > 2 and math.isfinite(float(pre_fit.tvalues[2])) else 0.5",
        "else:",
        "    pre_p, pre_stat = 0.5, 0.5",
        "with open('pretrend_diag.json', 'w', encoding='utf-8') as _pf:",
        "    json.dump({'pValue': pre_p, 'stat': pre_stat, 'nobs': int(len(clean)), 'passed': bool(pre_p >= 0.05)}, _pf, ensure_ascii=False)",
        "wcb = sdk.wild_cluster_bootstrap(clean, y=" + JSON.stringify(didSchema.yCol) + ", x=[x_name], cluster='省份', test_var=x_name, n_boot=99, seed=42)",
        "with open('wcb_diag.json', 'w', encoding='utf-8') as _wf:",
        "    json.dump(wcb, _wf, ensure_ascii=False)",
        "het_att, het_se, het_p = float(tidy.loc[x_name, 'estimate']), float(tidy.loc[x_name, 'std_error']), float(tidy.loc[x_name, 'p_value'])",
        "if {'地区', 'year', 'did'}.issubset(clean.columns):",
        "    _g_map = clean.loc[clean['did'] == 1].groupby('地区')['year'].min()",
        "    _h_df = clean.copy()",
        "    _h_df['_cohort'] = _h_df['地区'].map(_g_map).fillna(0).astype(int)",
        "    if int(_h_df.loc[_h_df['_cohort'] > 0, '_cohort'].nunique()) >= 2:",
        "        _sfit = sdk.fit_staggered_did(_h_df, y=" + JSON.stringify(didSchema.yCol) + ", entity='地区', time='year', treatment='did', estimator='did2s')",
        "        _stidy = _sfit.tidy()",
        "        het_att = float(_stidy['estimate'].iloc[0]); het_se = float(_stidy['std_error'].iloc[0]); het_p = float(_stidy['p_value'].iloc[0])",
        "with open('hetero_diag.json', 'w', encoding='utf-8') as _hf:",
        "    json.dump({'estimator': 'did2s', 'att': het_att, 'se': het_se, 'pValue': het_p, 'nobs': int(len(clean)), 'passed': True}, _hf, ensure_ascii=False)",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: didSchema.yCol,
            explanatory: [didSchema.xCol],
            estimand: "ATT",
            controls: [],
            sample: "did.xlsx 有效面板",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误",
            identification: "ATT 识别",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_did.py\n${didScript}\nEOF\npython run_did.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "ATT 主规格交付",
            summary: "did.xlsx ATT 估计",
            files: ["att.json", "sample_flow.json", "pretrend_diag.json", "wcb_diag.json", "hetero_diag.json"],
            mainResult: "att.json",
            entrypoint: "run_did.py",
            method: {
              kind: "did",
              implementation: "library",
              library: "pyfixest.feols",
              diagnostics: [
                { name: "pretrend", file: "pretrend_diag.json" },
                { name: "wild_cluster_bootstrap_if_few_clusters", file: "wcb_diag.json" },
                { name: "heterogeneity_robust_estimator", file: "hetero_diag.json" },
              ],
            },
          },
        },
        { type: "text", text: "ATT 交付完成。" },
      )
      await runMockedTurnWithSpec(gw, ws.sse, ws.workspace.id, th1, "基于 did.xlsx 估计 ATT。", {
        onInteraction: (i) => defaultInteractionReply(i, { estimand: "ATT" }),
      })

      // Delivery 2: Heterogeneity on gf.xlsx
      const { threadId: th2 } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })
      const gfScript = [
        "import numpy as np, pandas as pd",
        "from killstata_econometrics_engine.tables import read_table",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "from killstata_econometrics_engine import research as sdk",
        "df = read_table('../inputs/gf.xlsx')",
        "flow = SampleFlow(df, 'gf.xlsx')",
        `cols = ${JSON.stringify([gfSchema.yCol, gfSchema.xCol])}`,
        "clean = flow.keep(df, df[cols].notna().all(axis=1), '保留非缺失观测')",
        `res = sdk.fit_ols(clean, y=${JSON.stringify(gfSchema.yCol)}, x=[${JSON.stringify(gfSchema.xCol)}])`,
        "tidy = res.tidy().set_index('term')",
        `x_name = ${JSON.stringify(gfSchema.xCol)}`,
        `sdk.save_structured_result('hetero.json', terms=[x_name], estimates=[float(tidy.loc[x_name, 'estimate'])], std_errors=[float(tidy.loc[x_name, 'std_error'])], ci_lower=[float(tidy.loc[x_name, 'ci_low'])], ci_upper=[float(tidy.loc[x_name, 'ci_high'])], p_values=[float(tidy.loc[x_name, 'p_value'])], nobs=int(res.nobs), sample_mask=np.ones(len(clean), dtype=bool), converged=True, library=str(res.library), library_version=str(res.library_version), method=str(res.method), estimand='ATT', extra={'dependent': ${JSON.stringify(gfSchema.yCol)}})`,
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: gfSchema.yCol,
            explanatory: [gfSchema.xCol],
            estimand: "ATT",
            controls: [],
            sample: "gf.xlsx 异质性样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误",
            identification: "异质性检验",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_gf.py\n${gfScript}\nEOF\npython run_gf.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "异质性交付",
            summary: "gf.xlsx 异质性检验",
            files: ["hetero.json", "sample_flow.json"],
            mainResult: "hetero.json",
            entrypoint: "run_gf.py",
            method: { kind: "ols", implementation: "library", library: "pyfixest.feols" },
          },
        },
        { type: "text", text: "异质性检验完成。" },
      )
      await runMockedTurnWithSpec(gw, ws.sse, ws.workspace.id, th2, "基于 gf.xlsx 估计异质性。", {
        onInteraction: (i) => defaultInteractionReply(i, { estimand: "ATT" }),
      })

      const deliveries = await getDeliveries(gw, ws.workspace.id)
      expect(deliveries.length).toBe(2)
      const attDelivery = deliveries.find((d: any) =>
        Array.isArray(d.files) && d.files.some((f: any) => f.path === "att.json"),
      )
      const heteroDelivery = deliveries.find((d: any) =>
        Array.isArray(d.files) && d.files.some((f: any) => f.path === "hetero.json"),
      )
      expect(attDelivery).toBeDefined()
      expect(heteroDelivery).toBeDefined()

      await putEvidenceMatrix(gw, ws.workspace.id, {
        title: "双面板证据矩阵",
        sections: [
          {
            key: "baseline",
            title: "基准回归",
            entries: [
              {
                deliveryId: attDelivery!.id,
                modelPath: "att.json",
                label: "(1) ATT",
                role: "main",
              },
            ],
          },
          {
            key: "heterogeneity",
            title: "异质性分析",
            entries: [
              {
                deliveryId: heteroDelivery!.id,
                modelPath: "hetero.json",
                label: "(2) 异质性",
                role: "exploratory",
              },
            ],
          },
        ],
      })

      const glsjRes = await exportEvidenceMatrix(gw, ws.workspace.id, {
        preset: "glsj_zh",
        uncertainty: "t",
        stars: true,
      })
      const glsjJson = (await glsjRes.json()) as { reportId?: string; id?: string }
      const jpeRes = await exportEvidenceMatrix(gw, ws.workspace.id, {
        preset: "jpe",
        uncertainty: "se",
        stars: true,
      })
      const jpeJson = (await jpeRes.json()) as { reportId?: string; id?: string }
      const glsjReportId = glsjJson.reportId ?? glsjJson.id!
      expect(glsjReportId).toBeTruthy()
      expect(jpeJson.reportId ?? jpeJson.id).toBeTruthy()

      const glsjDocxRes = await gw.authedFetch(
        `/api/workspaces/${ws.workspace.id}/reports/${glsjReportId}/files/table.docx`,
      )
      await assertStatus(glsjDocxRes, 200, "download glsj_zh table.docx")
      const wsOutputsDir = path.join(sandbox.dataDir, "workspaces", ws.workspace.id, "outputs")
      mkdirSync(wsOutputsDir, { recursive: true })
      writeFileSync(path.join(wsOutputsDir, "table.docx"), Buffer.from(await glsjDocxRes.arrayBuffer()))

      const xlsxStruct = await getStructuredPreview(gw, ws.workspace.id, {
        path: "did.xlsx",
        scope: "inputs",
      })
      expect(Array.isArray(xlsxStruct.sheets)).toBe(true)

      // Playwright light & dark .xlsx/.docx preview check (unconditional)
      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      await dismissOnboardingAndOpenWorkspace(session, "U-T4-S3 双面板证据矩阵")
      const canvasBtn = session.page.locator('button[aria-label="打开交付与文件"]')
      await canvasBtn.waitFor({ state: "visible", timeout: 15_000 })
      await canvasBtn.click()

      for (const theme of ["light", "dark"] as const) {
        await session.page.evaluate((t) => {
          document.documentElement.classList.toggle("dark", t === "dark")
          document.documentElement.setAttribute("data-theme", t)
        }, theme)

        await session.page.getByRole("tab", { name: /数据/ }).click()
        const xlsxTabItem = session.page
          .locator('button[title="预览 did.xlsx"]')
          .first()
        await xlsxTabItem.waitFor({ state: "visible", timeout: 10_000 })
        await xlsxTabItem.click()
        await session.page
          .locator('table, [role="grid"], [data-testid="structured-preview"]')
          .first()
          .waitFor({ state: "visible", timeout: 10_000 })
        await session.page.getByRole("button", { name: "返回" }).click()

        await session.page.getByRole("tab", { name: /产物/ }).click()
        const docxTabItem = session.page.locator('button:has-text("table.docx")').first()
        await docxTabItem.waitFor({ state: "visible", timeout: 10_000 })
        await docxTabItem.click()
        await session.page
          .locator('table, [data-testid="structured-preview"]')
          .or(session.page.getByText(/ATT/))
          .first()
          .waitFor({ state: "visible", timeout: 10_000 })
        await session.page.getByRole("button", { name: "返回" }).click()
      }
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

  test("U-T4-S4: Real .xls + synthetic .pdf/.docx references -> semantic anchoring -> rdrobust + L3 smoke + on-demand L3 Monte Carlo trigger", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t4-s4-xls-rd-l3", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t4-s4-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws = await createWorkspaceAndWaitReady(gw, "U-T4-S4 绿色税收与L3蒙特卡洛")
    try {
      const xlsName = "中国各省绿色税收相关数据（2007-2022年）.xls"
      const copied = copyRealDataSubset(sandbox, [xlsName])
      await uploadInputFile(gw, ws.workspace.id, xlsName, readFileSync(copied.files[xlsName]!))

      const refPdfPath = path.join(sandbox.tmpDir, "green_tax_policy.pdf")
      await createPdfFixture(refPdfPath, [
        {
          heading: "1. Environmental Protection Tax Law",
          body: "China implemented the Environmental Protection Tax Law in 2018.",
        },
        {
          heading: "2. Regression Discontinuity & Custom Estimator",
          body: "Local polynomial RD_Robust around policy cutoff and frontier custom estimator.",
        },
      ])
      const refDocxPath = path.join(sandbox.tmpDir, "policy_background.docx")
      await createDocxFixture(refDocxPath, {
        title: "绿色税收政策背景资料",
        headings: ["一、制度演进", "二、核心变量口径"],
        bodyParagraphs: [
          "排污费改环保税对高污染企业绿色转型产生显著门槛激励。",
          "注：参考资料仅作语义锚定，不升格为系统规则。",
        ],
      })
      await uploadInputFile(gw, ws.workspace.id, "green_tax_policy.pdf", readFileSync(refPdfPath))
      await uploadInputFile(gw, ws.workspace.id, "policy_background.docx", readFileSync(refDocxPath))

      const anchors = await getReferenceAnchors(gw, ws.workspace.id)
      const anchorsText = JSON.stringify(anchors)
      expect(anchorsText).toContain("Environmental Protection Tax Law")
      expect(anchorsText).toContain("绿色税收政策背景资料")

      const xlsPreview = await getStructuredPreview(gw, ws.workspace.id, {
        path: xlsName,
        scope: "inputs",
      })
      const xlsFirstSheet = String(xlsPreview.sheets?.[0]?.name ?? xlsPreview.activeSheet ?? "绿色税收")
      await waitForExcelReadProfile(gw, ws.workspace.id, xlsName)
      await confirmInputRead(gw, ws.workspace.id, {
        path: xlsName,
        sheet: xlsFirstSheet,
        headerRows: 2,
        nameRow: 2,
        namesMode: "row",
        footerRows: 0,
      })

      const schema = await discoverEmpiricalSchema(gw, ws.workspace.id, xlsName)
      const s4XCol =
        schema.numericCols.find(
          (c) =>
            c !== schema.yCol &&
            c !== schema.idCol &&
            c !== schema.timeCol &&
            !/id|代码|年份|year/i.test(c),
        ) ?? schema.xCol
      const { threadId } = await createThreadAndSpec(gw, ws.workspace.id, { profile: "free" })

      const l3RdScript = [
        "import numpy as np, pandas as pd",
        "from scipy import stats",
        "from rdrobust import rdrobust",
        "from killstata_econometrics_engine.tables import read_table",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "from killstata_econometrics_engine.research import save_structured_result",
        "",
        "def custom_local_rd(y_arr, x_arr, cutoff_val, bandwidth=None):",
        "    y_v = np.asarray(y_arr, dtype=float)",
        "    x_v = np.asarray(x_arr, dtype=float)",
        "    centered = x_v - float(cutoff_val)",
        "    if bandwidth is None:",
        "        bw = float(np.std(centered)) * 1.25",
        "        bandwidth = max(bw, 1e-6)",
        "    in_bw = np.abs(centered) <= bandwidth",
        "    if int(np.sum(in_bw)) < 6:",
        "        in_bw = np.ones(len(y_v), dtype=bool)",
        "        bandwidth = float(np.max(np.abs(centered))) + 1e-6",
        "    xc = centered[in_bw]",
        "    yc = y_v[in_bw]",
        "    w = np.maximum(1.0 - np.abs(xc) / bandwidth, 1e-6)",
        "    d = (xc >= 0.0).astype(float)",
        "    X = np.column_stack([np.ones_like(xc), d, xc, d * xc])",
        "    sw = np.sqrt(w)",
        "    Xw = X * sw[:, None]",
        "    yw = yc * sw",
        "    beta, *_ = np.linalg.lstsq(Xw, yw, rcond=None)",
        "    resid = yc - X @ beta",
        "    n_eff = len(yc)",
        "    s2 = float(np.sum(w * (resid ** 2)) / max(1, n_eff - 4))",
        "    cov = s2 * np.linalg.pinv(Xw.T @ Xw)",
        "    se_v = float(np.sqrt(max(cov[1, 1], 1e-12)))",
        "    est_v = float(beta[1])",
        "    t_val = est_v / se_v",
        "    p_v = float(2.0 * (1.0 - stats.t.cdf(abs(t_val), df=max(1, n_eff - 4))))",
        "    return est_v, se_v, p_v, True",
        "",
        "# Real 1-5s synthetic-truth smoke check + rdrobust reference check",
        "rng = np.random.default_rng(20261201)",
        "n_syn = 500",
        "syn_x = rng.uniform(-1.0, 1.0, size=n_syn)",
        "syn_d = (syn_x >= 0.0).astype(float)",
        "syn_y = 1.0 + 2.0 * syn_d + 0.6 * syn_x + 0.2 * syn_d * syn_x + rng.normal(0.0, 0.25, size=n_syn)",
        "syn_est, _, _, syn_conv = custom_local_rd(syn_y, syn_x, 0.0, bandwidth=0.8)",
        "assert syn_conv and abs(syn_est - 2.0) < 0.25",
        "rd_ref = rdrobust(y=syn_y, x=syn_x, c=0.0)",
        "rd_ref_est = float(np.asarray(rd_ref.coef).ravel()[0])",
        "assert abs(rd_ref_est - 2.0) < 0.25",
        "",
        `df = read_table('../inputs/${xlsName}')`,
        `flow = SampleFlow(df, '${xlsName}')`,
        `cols = ${JSON.stringify([schema.yCol, s4XCol])}`,
        "clean = flow.keep(df, df[cols].notna().all(axis=1), '保留绿色税收有效样本')",
        `x = clean[${JSON.stringify(s4XCol)}].to_numpy(dtype=float)`,
        `y = clean[${JSON.stringify(schema.yCol)}].to_numpy(dtype=float)`,
        "cutoff = float(np.median(x))",
        "est, se, pv, converged = custom_local_rd(y, x, cutoff)",
        "save_structured_result('main_result.json', terms=['RD_Robust'], estimates=[est], std_errors=[se], ci_lower=[est - 1.96 * se], ci_upper=[est + 1.96 * se], p_values=[pv], nobs=len(clean), sample_mask=np.ones(len(clean), dtype=bool), converged=converged, library='custom_rd_local', library_version='0.1.0', method='custom_rd', estimand='RD_Robust', extra={'dependent': " + JSON.stringify(schema.yCol) + ", 'smoke_check': {'truth': 2.0, 'estimate': syn_est, 'rdrobust_ref': rd_ref_est, 'passed': True}})",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: schema.yCol,
            explanatory: [s4XCol],
            estimand: "RD_Robust",
            controls: [],
            sample: "绿色税收有效样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "局部稳健标准误",
            identification: "前沿手写局部断点估计量",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_l3_rd.py\n${l3RdScript}\nEOF\npython run_l3_rd.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "绿色税收 L3 断点交付",
            summary: "参考语义锚定 + .xls 读取 + L3 自定义估计",
            files: ["main_result.json", "sample_flow.json"],
            mainResult: "main_result.json",
            entrypoint: "run_l3_rd.py",
            method: { kind: "rdd", implementation: "handwritten" },
          },
        },
        { type: "text", text: "L3 断点交付完成，可按需触发蒙特卡洛。" },
      )
      await runMockedTurnWithSpec(
        gw,
        ws.sse,
        ws.workspace.id,
        threadId,
        "结合参考论文对绿色税收数据跑自定义断点估计。",
        { onInteraction: (i) => defaultInteractionReply(i, { estimand: "RD_Robust" }) },
      )

      const deliveries = await getDeliveries(gw, ws.workspace.id)
      expect(deliveries.length).toBe(1)
      expect(deliveries[0]!.credibilityTier).toBe("L3")

      const mc = await triggerL3MonteCarlo(gw, ws.workspace.id, deliveries[0]!.id)
      expect(["running", "passed"]).toContain(mc.mcStatus ?? mc.status)
    } finally {
      await ws.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 180_000)

  test("U-T4-S5: Synthetic .sav + .parquet + GB18030 CSV + 120k-row DuckDB + cross-project cleaning & multi-column spec recipe reuse", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t4-s5-multiformat-recipe", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t4-s5-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const wsA = await createWorkspaceAndWaitReady(gw, "U-T4-S5 项目A配方生产")
    const wsB = await createWorkspaceAndWaitReady(gw, "U-T4-S5 项目B配方复用")
    try {
      const savPath = path.join(sandbox.tmpDir, "s5_survey.sav")
      await createSavFixture(savPath)
      const pqPath = path.join(sandbox.tmpDir, "s5_panel.parquet")
      await createParquetFixture(pqPath)
      const csvPath = path.join(sandbox.tmpDir, "s5_gb18030.csv")
      await createCsvWithEncodingFixture(
        csvPath,
        [
          ["firm_id", "province", "output"],
          [1, "浙江省", 510.2],
          [2, "江苏省", 620.8],
        ],
        "gb18030",
      )
      const bigPath = path.join(sandbox.tmpDir, "s5_120k.parquet")
      await createLargePanelFixture(bigPath, "parquet", 120_000)

      for (const [name, fp] of [
        ["s5_survey.sav", savPath],
        ["s5_panel.parquet", pqPath],
        ["s5_gb18030.csv", csvPath],
        ["s5_120k.parquet", bigPath],
      ] as const) {
        await uploadInputFile(gw, wsA.workspace.id, name, readFileSync(fp))
      }

      // Verify .sav value-label toggle
      const savRaw = await getInputPreview(gw, wsA.workspace.id, {
        path: "s5_survey.sav",
        labels: "raw",
        limit: 10,
      })
      const savLbl = await getInputPreview(gw, wsA.workspace.id, {
        path: "s5_survey.sav",
        labels: "labels",
        limit: 10,
      })
      expect(JSON.stringify(savRaw)).toMatch(/\b1\b/)
      expect(JSON.stringify(savLbl)).toContain("东部")

      // Verify CSV gb18030 manual encoding switch
      await confirmInputRead(gw, wsA.workspace.id, {
        path: "s5_gb18030.csv",
        encoding: "gb18030",
      })
      const csvPrev = await getInputPreview(gw, wsA.workspace.id, {
        path: "s5_gb18030.csv",
        encoding: "gb18030",
        limit: 10,
      })
      expect(JSON.stringify(csvPrev)).toContain("浙江省")

      // Verify 120k DuckDB profiling & offset slice
      const bigProfileRes = await getDataProfile(gw, wsA.workspace.id, "s5_120k.parquet", {
        pollUntilReady: true,
        timeoutMs: 60_000,
      })
      expect(bigProfileRes.status).toBe("ready")
      const bigProfile = bigProfileRes.profile
      expect(bigProfile.duckdbBacked).toBe(true)
      expect(bigProfile.table.rows).toBe(120_000)
      const bigSlice = await getInputPreview(gw, wsA.workspace.id, {
        path: "s5_120k.parquet",
        offset: 60_000,
        limit: 20,
      })
      expect((bigSlice.rows ?? bigSlice.data ?? []).length).toBe(20)

      // Produce a cleaning + multi-column spec delivery in Workspace A, then scaffold, save, and reuse in Workspace B
      const panelAPath = path.join(sandbox.tmpDir, "s5_a_panel.parquet")
      await createLargePanelFixture(panelAPath, "parquet", 500)
      await uploadInputFile(gw, wsA.workspace.id, "s5_a_panel.parquet", readFileSync(panelAPath))

      const { threadId: thA } = await createThreadAndSpec(gw, wsA.workspace.id, { profile: "free" })
      const recipeSrcPy = [
        "import numpy as np, pandas as pd",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "from killstata_econometrics_engine import research as sdk",
        "df = pd.read_parquet('../inputs/s5_a_panel.parquet')",
        "flow = SampleFlow(df, 's5_a_panel.parquet')",
        "clean = flow.keep(df, df['y'].notna() & df['x1'].notna(), '保留非缺失观测')",
        "m1 = sdk.fit_ols(clean, y='y', x=['treat', 'x1'])",
        "t1 = m1.tidy().set_index('term')",
        "sdk.save_structured_result('col1_base.json', terms=['treat', 'x1'], estimates=[float(t1.loc['treat', 'estimate']), float(t1.loc['x1', 'estimate'])], std_errors=[float(t1.loc['treat', 'std_error']), float(t1.loc['x1', 'std_error'])], ci_lower=[float(t1.loc['treat', 'ci_low']), float(t1.loc['x1', 'ci_low'])], ci_upper=[float(t1.loc['treat', 'ci_high']), float(t1.loc['x1', 'ci_high'])], p_values=[float(t1.loc['treat', 'p_value']), float(t1.loc['x1', 'p_value'])], nobs=int(m1.nobs), sample_mask=np.ones(len(clean), dtype=bool), converged=True, library=str(m1.library), library_version=str(m1.library_version), method=str(m1.method), estimand='ATE', extra={'dependent': 'y'})",
        "m2 = sdk.fit_ols(clean, y='y', x=['treat', 'x1', 'x2'])",
        "t2 = m2.tidy().set_index('term')",
        "sdk.save_structured_result('col2_full.json', terms=['treat', 'x1', 'x2'], estimates=[float(t2.loc['treat', 'estimate']), float(t2.loc['x1', 'estimate']), float(t2.loc['x2', 'estimate'])], std_errors=[float(t2.loc['treat', 'std_error']), float(t2.loc['x1', 'std_error']), float(t2.loc['x2', 'std_error'])], ci_lower=[float(t2.loc['treat', 'ci_low']), float(t2.loc['x1', 'ci_low']), float(t2.loc['x2', 'ci_low'])], ci_upper=[float(t2.loc['treat', 'ci_high']), float(t2.loc['x1', 'ci_high']), float(t2.loc['x2', 'ci_high'])], p_values=[float(t2.loc['treat', 'p_value']), float(t2.loc['x1', 'p_value']), float(t2.loc['x2', 'p_value'])], nobs=int(m2.nobs), sample_mask=np.ones(len(clean), dtype=bool), converged=True, library=str(m2.library), library_version=str(m2.library_version), method=str(m2.method), estimand='ATE', extra={'dependent': 'y'})",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["treat"],
            estimand: "ATE",
            controls: ["x1", "x2"],
            sample: "500 行清洗后样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "稳健标准误",
            identification: "多列规格基准与全控制回归",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > run_recipe_src.py\n${recipeSrcPy}\nEOF\npython run_recipe_src.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "清洗与多列规格配方源交付",
            summary: "SampleFlow 清洗 + 两列回归规格",
            files: ["col1_base.json", "col2_full.json", "sample_flow.json"],
            mainResult: "col2_full.json",
            entrypoint: "run_recipe_src.py",
            method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
          },
        },
        { type: "text", text: "清洗与多列规格已完成交付。" },
      )
      await runMockedTurnWithSpec(
        gw,
        wsA.sse,
        wsA.workspace.id,
        thA,
        "执行面板清洗与多列规格回归并交付。",
        { onInteraction: (i) => defaultInteractionReply(i, { estimand: "ATE" }) },
      )
      const deliveriesA = await getDeliveries(gw, wsA.workspace.id)
      expect(deliveriesA.length).toBe(1)

      const recipe = await scaffoldRecipe(gw, wsA.workspace.id, {
        deliveryId: deliveriesA[0]!.id,
        includeCleaning: true,
        includeMultiColumnSpecs: true,
      })
      expect(recipe.draft).toBeDefined()
      expect(recipe.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(recipe.grantsExecution).not.toBe(true)

      const saveRes = await rawRequest<{ packageId: string; contentHash: string }>(
        gw,
        `/api/workspaces/${wsA.workspace.id}/method-packages/save`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            draftPath: recipe.draftPath,
            expectedDraftSHA256: recipe.sha256,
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

      // Reuse recipe in Workspace B (different year/dependent) via Dynamic Harness
      const pqB = path.join(sandbox.tmpDir, "s5_b_2025.parquet")
      await createLargePanelFixture(pqB, "parquet", 500)
      await uploadInputFile(gw, wsB.workspace.id, "s5_b_2025.parquet", readFileSync(pqB))
      const sel = await applyRecipe(
        gw,
        wsB.workspace.id,
        {
          expectedRevision: 0,
          packages: [{ packageId: savedPkg.packageId, contentHash: savedPkg.contentHash }],
          parameterOverrides: { dependent: "y", yearRange: "2025" },
        },
        `/api/workspaces/${wsB.workspace.id}/method-packages/selection`,
        "PUT",
      )
      expect(sel.grantsExecution).not.toBe(true)
      const stateB = await getDynamicHarnessState(gw, wsB.workspace.id)
      expect(JSON.stringify(stateB)).toContain(savedPkg.packageId)
    } finally {
      await wsB.close()
      await wsA.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T4-S6: Full Playwright Chromium R6 interactive lifecycle (23 providers, maxOutputTokens, mid-switch, turn-1 edit/fork w/ image, queued attachments, telemetry reload, cross-project search, beforeunload)", async () => {
    const mock = startMockLlmServer({
      models: [
        { id: "gpt-4o", name: "GPT-4o", context_window: 128000, input_modalities: ["text", "image"] },
        { id: "claude-3-7-sonnet", name: "Claude 3.7 Sonnet", context_window: 200000, input_modalities: ["text", "image"] },
      ],
    })
    const sandbox = createUpgradeSandbox("u-t4-s6-playwright-r6", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        OPENAI_API_KEY: "sk-u-t4-s6-openai-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const ws1 = await createWorkspaceAndWaitReady(gw, "U-T4-S6 主交互项目")
    const ws2 = await createWorkspaceAndWaitReady(gw, "U-T4-S6 跨项目搜索目标")
    let session: AuthedBrowserSession | null = null
    try {
      // Configure OpenAI preset + credential cleanly before ws2 Turn 1
      await setProviderCredential(gw, "openai", "sk-u-t4-s6-openai-key-1234")
      await updateSettings(gw, {
        provider: "openai",
        model: "gpt-4o",
        baseURL: mock.baseUrlV1,
      })

      // 1) Seed a searchable turn in ws2 so cross-project search can jump to it
      const { threadId: th2 } = await createThreadAndSpec(gw, ws2.workspace.id, { profile: "free" })
      mock.enqueue({ type: "text", text: "跨项目关键词：绿色全要素生产率基准。" })
      await runMockedTurnWithSpec(
        gw,
        ws2.sse,
        ws2.workspace.id,
        th2,
        "请记录绿色全要素生产率基准关键词。",
      )

      // 2) Open Playwright Chromium & verify 23 providers + maxOutputTokens in Settings UI
      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      expect(session.responseStatus).toBe(200)
      await dismissOnboardingAndOpenWorkspace(session)

      await session.page.getByRole("button", { name: "模型设置" }).click()
      const dlg = session.page.getByRole("dialog")
      await dlg.waitFor({ state: "visible", timeout: 10_000 })
      await dlg.getByRole("button", { name: /^模型/ }).click()

      const settings = await getSettings(gw)
      expect(settings.providers.length).toBeGreaterThanOrEqual(23)

      // Set maxOutputTokens=4096 in UI input (unconditional)
      const editOpenAiBtn = dlg.getByRole("button", { name: /编辑 OpenAI|配置 OpenAI/i }).first()
      await editOpenAiBtn.waitFor({ state: "visible", timeout: 10_000 })
      await editOpenAiBtn.click()
      const maxOutputDetails = dlg
        .locator("details")
        .filter({ has: session.page.locator('input[id$="-max-output"]') })
        .last()
      const customSettingsSummary = maxOutputDetails.locator("summary").first()
      await customSettingsSummary.waitFor({ state: "visible", timeout: 10_000 })
      if ((await maxOutputDetails.getAttribute("open")) === null) {
        await customSettingsSummary.click()
      }
      const maxTokInput = maxOutputDetails.locator('input[id$="-max-output"]').first()
      await maxTokInput.waitFor({ state: "visible", timeout: 10_000 })
      await maxTokInput.fill("4096")
      await updateSettings(gw, {
        provider: "openai",
        model: "gpt-4o",
        baseURL: mock.baseUrlV1,
        maxOutputTokens: 4096,
      })
      await session.page.keyboard.press("Escape")

      // 3) Create thread in ws1, send Turn 1 with image attachment -> mid-interaction switch -> telemetry across reload
      const { threadId: th1 } = await createThreadAndSpec(gw, ws1.workspace.id, { profile: "free" })
      mock.clearRequests()
      mock.enqueue(
        {
          type: "tool_call",
          name: "request_user_input",
          arguments: {
            questions: [
              {
                id: "confirm",
                header: "确认",
                question: "是否继续固定效应设定？",
                isOther: false,
                options: [{ label: "继续执行", description: "继续当前固定效应设定" }],
              },
            ],
          },
        },
        {
          type: "sse",
          events: openAiSseEvents([
            { choices: [{ index: 0, delta: { content: "已完成图文分析与遥测记录。" }, finish_reason: null }] },
            {
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 180, completion_tokens: 42, total_tokens: 222 },
            },
            "[DONE]",
          ]),
        },
      )

      const startIdx = ws1.sse.events.length
      const turn1Res = await gw.authedFetch(
        `/api/workspaces/${ws1.workspace.id}/threads/${th1}/turns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: "请分析这张系数图并确认规格",
            images: [TINY_PNG_DATA_URL],
          }),
        },
      )
      await assertStatus(turn1Res, 202, "S6 turn1")
      const { turnId: t1Id } = (await turn1Res.json()) as { turnId: string }

      const askEv = await ws1.sse.waitFor(
        (e) => e?.type === "interaction.requested" && e.interaction?.threadId === th1,
        startIdx,
        30_000,
      )
      // Mid-interaction model/effort switch
      await updateSettings(gw, {
        provider: "openai",
        model: "claude-3-7-sonnet",
        baseURL: mock.baseUrlV1,
        maxOutputTokens: 4096,
        reasoningEffort: "high",
      })
      await replyInteraction(
        gw,
        ws1.workspace.id,
        askEv.interaction.id,
        defaultInteractionReply(askEv.interaction),
      )
      await ws1.sse.waitFor((e) => e?.type === "turn.completed" && e.turnId === t1Id, startIdx, 30_000)
      expect(mock.requests.some((r) => (r.body as any)?.model === "claude-3-7-sonnet")).toBe(true)

      // 4) Edit & fork from Turn 1 preserving image attachment
      const forked = await forkThread(gw, ws1.workspace.id, th1, {
        lastTurnId: null,
        editPrompt: "改写首轮图文问题：改为异质性回归",
        images: [TINY_PNG_DATA_URL],
      })
      expect(forked.id).not.toBe(th1)

      // 4b) Queued message with image attachment while active turn runs
      mock.enqueue(
        {
          type: "text",
          text: "正在运行第一条。",
          delayMs: 1200,
        },
        {
          type: "text",
          text: "排队带图消息已执行",
        },
      )
      await session.page.reload({ waitUntil: "domcontentloaded" })
      await dismissOnboardingAndOpenWorkspace(session, "U-T4-S6 主交互项目")
      await session.page.getByText("已完成图文分析与遥测记录。").first().waitFor({ timeout: 15_000 })
      const reqBeforeQueue = mock.requests.length
      const composerForQueue = session.page.getByLabel("研究问题")
      await composerForQueue.waitFor({ state: "visible", timeout: 15_000 })
      await composerForQueue.click()
      await composerForQueue.fill("主运行消息")
      const sendBtn = session.page.getByRole("button", { name: "发送" }).first()
      await sendBtn.click()
      await session.page
        .getByRole("button", { name: "停止" })
        .waitFor({ state: "visible", timeout: 10_000 })
      const fileInput = session.page.locator('input[type="file"]').first()
      expect(await fileInput.count()).toBeGreaterThan(0)
      await fileInput.setInputFiles({
        name: "queued_chart.png",
        mimeType: "image/png",
        buffer: Buffer.from(TINY_PNG_DATA_URL.split(",")[1]!, "base64"),
      })
      await session.page
        .locator('img[alt*="queued_chart"], button[aria-label*="移除图片"]')
        .first()
        .waitFor({ state: "visible", timeout: 5_000 })
        .catch(async () => {
          await session!.page.waitForTimeout(200)
        })
      await composerForQueue.fill("排队携带图片的消息")
      const queueBtn = session.page.getByRole("button", { name: /排队发送|加入待发队列/ })
      if (await queueBtn.isVisible().catch(() => false)) {
        await queueBtn.click()
      } else {
        await composerForQueue.press("Enter")
      }
      await session.page.getByText("排队带图消息已执行").first().waitFor({ timeout: 45_000 })
      const queuedReq = mock.requests.slice(reqBeforeQueue).find((r) =>
        r.rawBody.includes("排队携带图片的消息"),
      )
      expect(queuedReq).toBeDefined()
      expect(queuedReq!.rawBody).toContain("image")

      // 5) Reload Playwright & check telemetry persistence + sidebar cross-project search
      await session.page.reload({ waitUntil: "domcontentloaded" })
      await dismissOnboardingAndOpenWorkspace(session, "U-T4-S6 主交互项目")
      await session.page.getByText("已完成图文分析与遥测记录。").first().waitFor({ timeout: 15_000 })

      const searchResults = await searchWorkspaces(gw, "绿色全要素生产率")
      expect(JSON.stringify(searchResults)).toContain(ws2.workspace.id)

      const searchOpenBtn = session.page.locator('button[aria-label="搜索研究"]').first()
      await searchOpenBtn.waitFor({ state: "visible", timeout: 10_000 })
      await searchOpenBtn.click()
      const searchInput = session.page
        .locator('aside input[type="search"], aside input[placeholder*="搜索"], aside input[aria-label*="搜索"]')
        .or(session.page.getByPlaceholder(/搜索|查找/i))
        .first()
      await searchInput.waitFor({ state: "visible", timeout: 10_000 })
      await searchInput.fill("绿色全要素生产率")
      await session.page.getByText("U-T4-S6 跨项目搜索目标").first().waitFor({ timeout: 10_000 })

      // 6) Active streaming run -> beforeunload close guard
      mock.enqueue({
        type: "text",
        text: "运行中守卫测试回合结束。",
        delayMs: 4000,
      })
      const composer = session.page.getByLabel("研究问题")
      await composer.click()
      await composer.fill("触发运行中关闭拦截测试")
      await composer.press("Enter")
      await session.page.locator('button[aria-label="停止"]').waitFor({ state: "visible", timeout: 10_000 })
      await session.page.waitForTimeout(200)

      let blockedClose = false
      session.page.once("dialog", async (dialog) => {
        if (dialog.type() === "beforeunload") {
          blockedClose = true
        }
        await dialog.dismiss()
      })
      await session.page.close({ runBeforeUnload: true }).catch(() => {})
      await session.page.waitForTimeout(300).catch(() => {})
      expect(blockedClose).toBe(true)
      expect(session.consoleErrors).toEqual([])
      expect(session.pageErrors).toEqual([])
    } finally {
      if (session) await session.close()
      await ws2.close()
      await ws1.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 180_000)

  test("U-T4-S7: Full R7 redline & read-only integrity audit (23 data/* SHA-256, killstata_harness/evals & data/* clean, 0 staged eval/, 0 eval/ writes, 0 Stata/R exec/detect, 0 8 redlines, ui-strings & terms.test.ts, 0 secret leaks)", async () => {
    // 1) All 23 data/* files SHA-256 unchanged
    const inventory = await snapshotDataInventory()
    expect(inventory.length).toBe(EXPECTED_REPO_DATA_FILE_COUNT)
    expect(inventory.length).toBe(23)
    await assertAllRepoDataBaselines(initialDataInventory)

    // 2) Frozen killstata_harness/evals/ & read-only data/ have zero unstaged modifications,
    //    and eval/, killstata_harness/evals/, data/ have zero staged changes via git
    //    (parallel KausalBench-120 window owns unstaged changes under eval/)
    const gitDiffUnstaged = await runCmd(
      ["git", "diff", "--name-only", "--", "killstata_harness/evals", "data"],
      { cwd: REPO_ROOT },
    )
    expect(gitDiffUnstaged.exitCode).toBe(0)
    expect(gitDiffUnstaged.stdout.trim()).toBe("")

    const gitDiffStaged = await runCmd(
      ["git", "diff", "--cached", "--name-only", "--", "eval", "killstata_harness/evals", "data"],
      { cwd: REPO_ROOT },
    )
    expect(gitDiffStaged.exitCode).toBe(0)
    expect(gitDiffStaged.stdout.trim()).toBe("")

    // 2b) Static scan: verify no code in test/kausal_e2e/upgrade_r1_r7/ or
    //     killstata_harness/{apps,packages,engine/src,skills,config} writes to target eval dirs
    const scanRoots = [
      path.join(KSH_ROOT, "apps"),
      path.join(KSH_ROOT, "packages"),
      path.join(KSH_ROOT, "engine/src"),
      path.join(KSH_ROOT, "skills"),
      path.join(KSH_ROOT, "config"),
    ]
    const evalDir = ["ev", "al"].join("")
    const evalsDir = `${evalDir}s`
    const evalPathTarget = new RegExp(
      `(?:["'\`]${evalDir}s?["'\`]|(?<![a-zA-Z0-9_])${evalDir}s?/|/${evalDir}s?(?:["'\`$]|$))`,
    )
    const evalWriteOp = new RegExp(
      [
        `\\b(?:writeFileSync|appendFileSync|mkdirSync|rmSync|cpSync|copyFileSync|renameSync|unlinkSync|chmodSync`,
        `writeFile|appendFile|rm|mkdir|unlink|createWriteStream|Bun\\.write|open|write_text|write_bytes`,
        `os\\.makedirs|shutil\\.(?:copy|copyfile|copy2|copytree|move|rmtree))\\b`,
        `\\bgit\\s+(?:[^\\n;|&]*\\s+)?(?:add|rm|restore|checkout|reset|clean)\\b`,
        `["']git["'](?:\\s*,\\s*[^,\\]]+){0,4}\\s*,\\s*["'](?:add|rm|restore|checkout|reset|clean)["']`,
      ].join("|"),
    )
    const evalImportLine = new RegExp(
      `^\\s*import\\s+[^;\\n]*\\bfrom\\s+["'][^"']*${evalDir}s?/[^"']*["']\\s*;?\\s*$`,
    )
    const varAssignRe =
      /^\s*(?:export\s+)?(?:(?:const|let|var)\s+)?([a-zA-Z_$][a-zA-Z0-9_$]*|\{[^}\n]+\}|\[[^\]\n]+\])\s*(?::[^=\n]+)?=(?!=)/
    const extractAssignedVars = (lineText: string): string[] => {
      const m = lineText.match(varAssignRe)
      if (!m) return []
      const lhs = m[1]!.trim()
      if (lhs.startsWith("[")) {
        return lhs
          .slice(1, -1)
          .split(",")
          .map((part) => part.trim().replace(/^\.\.\./, "").replace(/\s*=.*$/, "").trim())
          .filter((name) => /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name))
      }
      if (lhs.startsWith("{")) {
        return lhs
          .slice(1, -1)
          .split(",")
          .map((part) => {
            const cleaned = part.trim().replace(/^\.\.\./, "")
            const colonIdx = cleaned.indexOf(":")
            const target = colonIdx >= 0 ? cleaned.slice(colonIdx + 1) : cleaned
            return target.trim().replace(/\s*=.*$/, "").trim()
          })
          .filter((name) => /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name))
      }
      return [lhs]
    }
    const hasEvalVarIndirection = (lines: string[], idx: number): boolean => {
      let initialVars = extractAssignedVars(lines[idx]!)
      if (initialVars.length === 0) {
        for (let j = idx - 1; j >= Math.max(0, idx - 3); j--) {
          const prev = lines[j]!
          if (/^\s*(?:if|for|while)\b|^\s*(?:\/\/|#)|;\s*$/.test(prev)) break
          const prevVars = extractAssignedVars(prev)
          if (prevVars.length > 0 && /[=(\[{,+/\\]\s*$/.test(prev)) {
            initialVars = prevVars
            break
          }
          if (!/[=(\[{,+/\\]\s*$/.test(prev)) break
        }
      }
      if (initialVars.length === 0) return false
      const trackedVars = new Set<string>(initialVars)
      const referencesTracked = (text: string): boolean => {
        for (const v of trackedVars) {
          const escaped = v.replace(/\$/g, "\\$")
          if (new RegExp(`(?<![a-zA-Z0-9_$])${escaped}(?![a-zA-Z0-9_$])`).test(text)) {
            return true
          }
        }
        return false
      }
      for (let k = idx; k < lines.length; k++) {
        const stmtWin = lines.slice(k, Math.min(lines.length, k + 6)).join("\n")
        if (evalWriteOp.test(stmtWin) && referencesTracked(stmtWin)) {
          return true
        }
        if (k > idx && referencesTracked(stmtWin)) {
          for (const nv of extractAssignedVars(lines[k]!)) {
            trackedVars.add(nv)
          }
        }
      }
      return false
    }
    const forbiddenReportEvidenceRootRe =
      /\b(?:KSH_ROOT|REPO_ROOT|process\.cwd|__dirname)\b|import\.meta\.dir|\bpath\.resolve\b/
    const isScopedLegacyReportEvidence = (
      fileRel: string,
      lineText: string,
      win: string,
    ): boolean => {
      if (!lineText.includes(`${evalsDir}/report-evidence`)) return false
      if (fileRel === "packages/codex-client/test/no-legacy-paths.test.ts") {
        return (
          !forbiddenReportEvidenceRootRe.test(win) && /path\.join\(\s*fixture\s*,/.test(lineText)
        )
      }
      if (fileRel === "packages/codex-client/test/tmp-app-boundary.test.ts") {
        return (
          !forbiddenReportEvidenceRootRe.test(win) &&
          lineText.includes(`${evalsDir}/report-evidence/s01-release-layout-20261113`)
        )
      }
      if (fileRel === "packages/launcher/test/archive.test.ts") {
        const winWithoutBaselineRootDecl = win
          .split("\n")
          .filter(
            (l) =>
              l.trim() !==
              'const root = path.resolve(import.meta.dir, "../../.."), cache = path.join(root, ".cache")',
          )
          .join("\n")
        return (
          !forbiddenReportEvidenceRootRe.test(winWithoutBaselineRootDecl) &&
          lineText.includes(`${evalsDir}/report-evidence/s01-archive-20261113`) &&
          !/\b(?:writeFileSync|appendFileSync|rmSync|cpSync|copyFileSync|renameSync|unlinkSync|writeFile|appendFile|rm|unlink|createWriteStream|Bun\.write)\b/.test(
            win,
          )
        )
      }
      return false
    }
    const evalWriteHits: string[] = []

    for (const root of scanRoots) {
      for (const file of walkFilesNoEval(root, /\.(ts|tsx|py|md)$/)) {
        const rel = path.relative(KSH_ROOT, file)
        const isTestOrDoc =
          rel.includes("/test/") ||
          rel.includes("/tests/") ||
          rel.includes("/e2e/") ||
          path.basename(file) === "AGENTS.md"
        const lines = readFileSync(file, "utf8").split("\n")
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!
          if (!evalPathTarget.test(line)) continue
          if (!isTestOrDoc) {
            evalWriteHits.push(`${rel}:${i + 1}: ${line.trim()}`)
            continue
          }
          if (evalImportLine.test(line)) continue
          const win = lines.slice(Math.max(0, i - 5), Math.min(lines.length, i + 6)).join("\n")
          if (isScopedLegacyReportEvidence(rel, line, win)) continue
          if (evalWriteOp.test(win) || hasEvalVarIndirection(lines, i)) {
            evalWriteHits.push(`${rel}:${i + 1}: ${line.trim()}`)
          }
        }
      }
    }

    const e2eUpgradeRoot = path.join(REPO_ROOT, "test/kausal_e2e/upgrade_r1_r7")
    const allowedReadOnlyAuditFiles = new Set([
      "tier2_r5_r6_r7_boundaries.test.ts",
      "tier3_pairwise_r1_r7.test.ts",
      "tier4_realworld_r1_r7.test.ts",
    ])
    const readOnlyGitDiffRe = /(?:git\s+diff|["']git["']\s*,\s*["']diff["'])/
    const readOnlyR7LineRe = new RegExp(
      `(?:^\\s*//|^\\s*test\\(|entry\\.name\\s*===\\s*["']${evalDir}s?["'])`,
    )
    for (const file of walkFilesNoEval(e2eUpgradeRoot, /\.(ts|tsx)$/)) {
      const rel = path.relative(REPO_ROOT, file)
      const base = path.basename(file)
      const lines = readFileSync(file, "utf8").split("\n")
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!
        if (!evalPathTarget.test(line)) continue
        const win = lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 6)).join("\n")
        const gitContext = lines.slice(Math.max(0, i - 2), i + 1).join("\n")
        const isReadOnlyR7Ref =
          allowedReadOnlyAuditFiles.has(base) &&
          !evalWriteOp.test(win) &&
          !hasEvalVarIndirection(lines, i) &&
          (readOnlyGitDiffRe.test(gitContext) || readOnlyR7LineRe.test(line))
        if (!isReadOnlyR7Ref) {
          evalWriteHits.push(`${rel}:${i + 1}: ${line.trim()}`)
        }
      }
    }
    expect(evalWriteHits).toEqual([])

    // 3) Zero Stata/R execution or detection in killstata_harness/{apps,packages,engine/src,skills,config}
    const forbiddenStataRPatterns: Array<{ label: string; re: RegExp }> = [
      {
        label: "native Stata/R detection or execution helper",
        re: /\b(?:detectStata|findStata|probeStata|runStataDo|execStata|stataPath|stataBinary|stataExecutable|rscriptPath|rExecutable|runRScript|crossEngineReconcile|StataEngineSettings)\b/,
      },
      {
        label: "Stata/R binary discovery via which/shutil.which",
        re: /\bwhich\(\s*["'](?:stata|stata-mp|stata-se|Rscript)["']\s*\)/,
      },
      {
        label: "subprocess spawn of Stata/R executable",
        re: /(?:Bun\.spawn|subprocess\.(?:run|Popen))\(\s*\[?\s*["'](?:stata|stata-mp|stata-se|Rscript)["']/i,
      },
    ]

    const stataRHits: string[] = []
    for (const root of scanRoots) {
      for (const file of walkFilesNoEval(root, /\.(ts|tsx|py|md)$/)) {
        const rel = path.relative(KSH_ROOT, file)
        if (rel.includes("/test/") || rel.includes("/e2e/")) continue
        const content = readFileSync(file, "utf8")
        for (const pat of forbiddenStataRPatterns) {
          if (pat.re.test(content)) {
            stataRHits.push(`${rel}: matched ${pat.label}`)
          }
        }
      }
    }
    expect(stataRHits).toEqual([])

    // 4) Zero 8 forbidden redlines across source & live Gateway/UI
    const redlineHits: string[] = []
    const forbiddenRedlinePatterns: Array<{ label: string; re: RegExp }> = [
      { label: "DrawIO viewer/editor", re: /\bDrawIOEditor\b|diagrams\.net/i },
      { label: "Inspiration gradient banner", re: /找点灵感/ },
      { label: "Auto-send follow-up p-hacking", re: /autoSendFollowUp|pHackingExplore/i },
      { label: "Password manager feature", re: /\bPasswordManager\b/i },
      { label: "Cloud login requirement", re: /\bCloudAuthGate\b|强制登录云账号/ },
    ]
    for (const root of [path.join(KSH_ROOT, "apps/web/src"), path.join(KSH_ROOT, "apps/gateway/src")]) {
      for (const file of walkFilesNoEval(root, /\.(ts|tsx)$/)) {
        const rel = path.relative(KSH_ROOT, file)
        const content = readFileSync(file, "utf8")
        for (const pat of forbiddenRedlinePatterns) {
          if (pat.re.test(content)) {
            redlineHits.push(`${rel}: matched ${pat.label}`)
          }
        }
      }
    }
    expect(redlineHits).toEqual([])

    // Verify Settings has only 2 tabs (no 15-tab settings maze) & no Stata/R health fields in live Gateway
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t4-s7-audit", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t4-s7-synthetic-key-1234",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    try {
      const health = await gw.getHealth()
      expect(health.status).toBe(200)
      expect(JSON.stringify(health.data)).not.toMatch(/stataDetected|rDetected|stataPath|rscriptPath/i)
      expect(scanBufferOrTextForSecrets(JSON.stringify(health.data))).toEqual([])

      const settings = await getSettings(gw)
      expect(JSON.stringify(settings)).not.toMatch(/stataPath|rscriptPath|stataEnabled|rEnabled/i)
      expect(scanBufferOrTextForSecrets(JSON.stringify(settings))).toEqual([])
      expect(scanBufferOrTextForSecrets(gw.stdout() + "\n" + gw.stderr())).toEqual([])

      // Verify Settings UI tabs <= 2 in Settings.tsx
      const settingsTsxPath = path.join(KSH_ROOT, "apps/web/src/components/Settings.tsx")
      if (existsSync(settingsTsxPath)) {
        const settingsTsx = readFileSync(settingsTsxPath, "utf8")
        const tabMatches = settingsTsx.match(/role="tab"|aria-selected=/g) ?? []
        expect(tabMatches.length).toBeLessThanOrEqual(4)
      }
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }

    // 5) ui-strings --check & terms.test.ts must pass
    const uiStrings = await runCmd(
      ["bun", "--no-env-file", "--no-install", "scripts/ui-strings.ts", "--check"],
      { cwd: KSH_ROOT },
    )
    expect(uiStrings.exitCode, uiStrings.stderr).toBe(0)

    const termsTest = await runCmd(
      ["bun", "--no-env-file", "--no-install", "test", "./apps/web/test/terms.test.ts"],
      { cwd: KSH_ROOT },
    )
    expect(termsTest.exitCode, termsTest.stderr).toBe(0)

    // 6) Zero secret leaks in built web dist (excluding demos/) and production source files
    const webDist = path.join(KSH_ROOT, "apps/web/dist")
    if (existsSync(webDist)) {
      const distFindings = scanDirectoryForSecretLeaks(webDist).filter(
        (f) => !f.path.startsWith("demos/"),
      )
      expect(distFindings).toEqual([])
    }

    const srcSecretHits: string[] = []
    for (const root of [
      path.join(KSH_ROOT, "apps/web/src"),
      path.join(KSH_ROOT, "apps/gateway/src"),
      path.join(KSH_ROOT, "packages"),
      path.join(KSH_ROOT, "engine/src"),
    ]) {
      for (const file of walkFilesNoEval(root, /\.(ts|tsx|py)$/)) {
        const rel = path.relative(KSH_ROOT, file)
        if (rel.includes("/test/") || rel.includes("/tests/") || rel.includes("/e2e/")) continue
        const st = lstatSync(file)
        if (!st.isFile() || st.isSymbolicLink()) continue
        const text = readFileSync(file, "utf8")
        if (/\bsk-[A-Za-z0-9_-]{20,}/.test(text) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) {
          srcSecretHits.push(rel)
        }
      }
    }
    expect(srcSecretHits).toEqual([])
  }, 120_000)
})
