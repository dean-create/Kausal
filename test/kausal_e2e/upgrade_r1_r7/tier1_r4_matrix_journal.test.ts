import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  assertStatus,
  createReport,
  createThreadAndSpec,
  createWorkspaceAndWaitReady,
  exportEvidenceMatrix,
  getDeliveries,
  getEvidenceMatrix,
  putEvidenceMatrix,
  runMockedTurnWithSpec,
  uploadInputFile,
} from "./_gateway_client"
import { inspectDocxXml } from "./_fixtures"
import {
  assertAllRepoDataBaselines,
  createUpgradeSandbox,
  launchAuthedBrowser,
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

function buildEmpiricalPanelCsv(nRows = 4709): string {
  const lines = ["firm_id,year,region,treat,post,did,rd_intensity,size,lev,y"]
  let seed = 47092026
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000 - 0.5
  }
  let nYears = 12
  let startYear = 2012
  if (nRows % 17 === 0 && nRows / 17 >= 2) {
    nYears = 17
    startYear = 2007
  } else if (nRows % 12 === 0 && nRows / 12 >= 2) {
    nYears = 12
    startYear = 2012
  } else {
    for (let d = 20; d >= 6; d--) {
      if (nRows % d === 0 && nRows / d >= 2) {
        nYears = d
        startYear = 2023 - d + 1
        break
      }
    }
  }
  for (let i = 0; i < nRows; i++) {
    const firmId = Math.floor(i / nYears) + 1
    const year = startYear + (i % nYears)
    const region = (firmId % 3) + 1
    const treat = firmId % 2 === 0 ? 1 : 0
    const post = year >= 2017 ? 1 : 0
    const did = treat * post
    const size = 21.0 + 0.15 * (firmId % 10) + nextRand() * 0.5
    const lev = 0.4 + 0.03 * (year - startYear) + nextRand() * 0.1
    const rdIntensity = 0.02 + 0.015 * did + 0.002 * size + nextRand() * 0.004
    const y =
      1.5 +
      0.01 * (firmId % 25) +
      0.08 * (year - startYear) +
      0.42 * did +
      0.65 * rdIntensity +
      0.18 * size -
      0.25 * lev +
      nextRand() * 0.15
    lines.push(
      `${firmId},${year},${region},${treat},${post},${did},${rdIntensity.toFixed(6)},${size.toFixed(6)},${lev.toFixed(6)},${y.toFixed(6)}`,
    )
  }
  return lines.join("\n") + "\n"
}

async function seedEmpiricalDelivery(
  gw: Awaited<ReturnType<typeof startOpaqueGateway>>,
  mock: ReturnType<typeof startMockLlmServer>,
  wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>>,
  opts: {
    threadId: string
    scriptName: string
    title: string
    dependent: string
    explanatory: string[]
    controls: string[]
    fixedEffects: string[]
    clusterBy: string[]
    models: Array<{
      outJson: string
      formula: string
      label: string
      vcov: string
      extraDrop?: string
    }>
    mainResult: string
  },
) {
  const wsId = wsHandle.workspace.id
  const modelBlocks = opts.models
    .map((m, idx) => {
      const dfVar = m.extraDrop ? `clean_${idx}` : "clean"
      const prepLine = m.extraDrop
        ? `${dfVar} = clean[${m.extraDrop}].copy()`
        : ""
      return [
        prepLine,
        `fit_${idx} = pf.feols(${JSON.stringify(m.formula)}, data=${dfVar}, vcov=${m.vcov})`,
        `save_result(fit_${idx}, ${JSON.stringify(m.outJson)}, data=${dfVar}, label=${JSON.stringify(m.label)})`,
      ]
        .filter(Boolean)
        .join("\n")
    })
    .join("\n")

  const scriptPy = [
    "import pandas as pd",
    "import pyfixest as pf",
    "from killstata_econometrics_engine.research import save_result",
    "from killstata_econometrics_engine.ledger import SampleFlow",
    "",
    "df = pd.read_csv('../inputs/empirical_panel.csv')",
    "flow = SampleFlow(df, 'empirical_panel.csv')",
    "clean = flow.keep(df, df['y'].notna() & df['did'].notna(), '保留有效面板观测')",
    modelBlocks,
    "flow.save('sample_flow.json')",
  ].join("\n")

  mock.enqueue(
    {
      type: "tool_call",
      name: "research_spec",
      arguments: {
        dependent: opts.dependent,
        explanatory: opts.explanatory,
        controls: opts.controls,
        sample: "empirical_panel.csv 有效面板样本",
        fixedEffects: opts.fixedEffects,
        clusterBy: opts.clusterBy,
        inference: opts.clusterBy.length ? `按 ${opts.clusterBy.join(",")} 聚类稳健标准误` : "异方差稳健标准误",
        identification: "实证面板估计",
        estimand: "ATT",
      },
    },
    {
      type: "tool_call",
      name: "exec_command",
      arguments: {
        cmd: `cat << 'EOF' > ${opts.scriptName}\n${scriptPy}\nEOF\npython ${opts.scriptName}`,
        yield_time_ms: 45_000,
      },
    },
    {
      type: "tool_call",
      name: "research_deliver",
      arguments: {
        title: opts.title,
        summary: `${opts.title} 正式交付`,
        files: [...opts.models.map((m) => m.outJson), "sample_flow.json"],
        mainResult: opts.mainResult,
        entrypoint: opts.scriptName,
        method: {
          kind: opts.fixedEffects.length > 0 ? "panel_fe" : "ols",
          implementation: "library",
          library: "pyfixest.feols",
        },
      },
    },
    { type: "text", text: `${opts.title} 已交付。` },
  )

  const turn = await runMockedTurnWithSpec(
    gw,
    wsHandle.sse,
    wsId,
    opts.threadId,
    `请运行并交付 ${opts.title}`,
    { onInteraction: buildApproveAllInteractionHandler(), timeoutMs: 120_000 },
  )
  expect(turn.status).toBe("completed")

  const deliveries = (await getDeliveries(gw, wsId)).filter(
    (d) => d.threadId === opts.threadId,
  )
  expect(deliveries.length).toBeGreaterThanOrEqual(1)
  return deliveries[0]!
}

describe("Tier 1 - Area R4: Paper Evidence Matrix & Top-Journal Presets", () => {
  test("U-T1-R4-01: Workspace-wide Paper Evidence Matrix groups models across multiple deliveries and threads", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t1-r4-01-matrix", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r4-01-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R4-01 Evidence Matrix")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "empirical_panel.csv", buildEmpiricalPanelCsv(600))

      const threadA = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const threadB = await createThreadAndSpec(gw, wsId, { profile: "free" })

      // Delivery 1 on Thread A: Baseline
      const d1 = await seedEmpiricalDelivery(gw, mock, wsHandle, {
        threadId: threadA.threadId,
        scriptName: "run_base.py",
        title: "基准回归交付",
        dependent: "y",
        explanatory: ["did"],
        controls: ["size", "lev"],
        fixedEffects: ["firm_id", "year"],
        clusterBy: ["firm_id"],
        models: [
          {
            outJson: "model_base.json",
            formula: "y ~ did + size + lev | firm_id + year",
            label: "(1) 基准双向固定效应",
            vcov: "{'CRV1': 'firm_id'}",
          },
        ],
        mainResult: "model_base.json",
      })

      // Delivery 2 on Thread B: Mechanism + Heterogeneity
      const d2 = await seedEmpiricalDelivery(gw, mock, wsHandle, {
        threadId: threadB.threadId,
        scriptName: "run_mech_het.py",
        title: "机制与异质性交付",
        dependent: "rd_intensity",
        explanatory: ["did"],
        controls: ["size", "lev"],
        fixedEffects: ["firm_id", "year"],
        clusterBy: ["firm_id"],
        models: [
          {
            outJson: "model_mech.json",
            formula: "rd_intensity ~ did + size + lev | firm_id + year",
            label: "(2) 机制：研发投入",
            vcov: "{'CRV1': 'firm_id'}",
          },
          {
            outJson: "model_het.json",
            formula: "rd_intensity ~ did + size + lev | firm_id + year",
            label: "(3) 异质性：东部样本",
            vcov: "{'CRV1': 'firm_id'}",
            extraDrop: "clean['region'] == 1",
          },
        ],
        mainResult: "model_mech.json",
      })

      // Delivery 3 on Thread B: Robustness + Placebo
      const d3 = await seedEmpiricalDelivery(gw, mock, wsHandle, {
        threadId: threadB.threadId,
        scriptName: "run_rob_plac.py",
        title: "稳健性与安慰剂交付",
        dependent: "y",
        explanatory: ["did"],
        controls: ["size", "lev"],
        fixedEffects: ["firm_id", "year"],
        clusterBy: ["firm_id"],
        models: [
          {
            outJson: "model_rob.json",
            formula: "y ~ did + size + lev | firm_id + year",
            label: "(4) 稳健性：缩减样本期",
            vcov: "{'CRV1': 'firm_id'}",
            extraDrop: "clean['year'] >= 2013",
          },
          {
            outJson: "model_plac.json",
            formula: "y ~ did + size + lev | firm_id + year",
            label: "(5) 安慰剂：虚构处理",
            vcov: "{'CRV1': 'firm_id'}",
          },
        ],
        mainResult: "model_rob.json",
      })

      const matrixPayload = {
        title: "实证研究全篇证据矩阵",
        sections: [
          {
            key: "baseline",
            title: "基准回归",
            entries: [{ deliveryId: d1.id, modelPath: "model_base.json", label: "(1) 基准 TWFE", role: "main" }],
          },
          {
            key: "mechanism",
            title: "机制检验",
            entries: [{ deliveryId: d2.id, modelPath: "model_mech.json", label: "(2) 研发投入", role: "exploratory" }],
          },
          {
            key: "heterogeneity",
            title: "异质性分析",
            entries: [{ deliveryId: d2.id, modelPath: "model_het.json", label: "(3) 东部地区", role: "exploratory" }],
          },
          {
            key: "robustness",
            title: "稳健性检验",
            entries: [{ deliveryId: d3.id, modelPath: "model_rob.json", label: "(4) 缩短样本期", role: "robustness" }],
          },
          {
            key: "placebo",
            title: "安慰剂检验",
            entries: [{ deliveryId: d3.id, modelPath: "model_plac.json", label: "(5) 安慰剂检验", role: "robustness" }],
          },
        ],
      }

      const putRes = await putEvidenceMatrix(gw, wsId, matrixPayload)
      expect(putRes.sections.length).toBe(5)

      const got = await getEvidenceMatrix(gw, wsId)
      expect(got.title).toBe("实证研究全篇证据矩阵")
      const sectionKeys = (got.sections as Array<{ key: string }>).map((s) => s.key)
      expect(sectionKeys).toEqual(["baseline", "mechanism", "heterogeneity", "robustness", "placebo"])

      const allEntries = (got.sections as Array<{ entries: any[] }>).flatMap((s) => s.entries)
      expect(allEntries.length).toBe(5)
      const deliveryIds = new Set(allEntries.map((e) => e.deliveryId))
      expect(deliveryIds.has(d1.id)).toBe(true)
      expect(deliveryIds.has(d2.id)).toBe(true)
      expect(deliveryIds.has(d3.id)).toBe(true)
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 180_000)

  test("U-T1-R4-02: Evidence Matrix export produces multi-section report with provenance and renders in Playwright Matrix UI", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t1-r4-02-matrix-export-ui", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r4-02-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    let browserSession: Awaited<ReturnType<typeof launchAuthedBrowser>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R4-02 Matrix Export")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "empirical_panel.csv", buildEmpiricalPanelCsv(600))

      const t1 = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const d1 = await seedEmpiricalDelivery(gw, mock, wsHandle, {
        threadId: t1.threadId,
        scriptName: "run_m1.py",
        title: "基准交付",
        dependent: "y",
        explanatory: ["did"],
        controls: ["size", "lev"],
        fixedEffects: ["firm_id", "year"],
        clusterBy: ["firm_id"],
        models: [
          {
            outJson: "base.json",
            formula: "y ~ did + size + lev | firm_id + year",
            label: "(1) 基准回归",
            vcov: "{'CRV1': 'firm_id'}",
          },
          {
            outJson: "rob.json",
            formula: "y ~ did + size + lev | firm_id + year",
            label: "(2) 稳健性检验",
            vcov: "{'CRV1': 'firm_id'}",
            extraDrop: "clean['year'] >= 2013",
          },
        ],
        mainResult: "base.json",
      })

      await putEvidenceMatrix(gw, wsId, {
        title: "数字化转型实证证据矩阵",
        sections: [
          {
            key: "baseline",
            title: "基准回归",
            entries: [{ deliveryId: d1.id, modelPath: "base.json", label: "(1) 基准回归", role: "main" }],
          },
          {
            key: "robustness",
            title: "稳健性检验",
            entries: [{ deliveryId: d1.id, modelPath: "rob.json", label: "(2) 稳健性检验", role: "robustness" }],
          },
        ],
      })

      const expRes = await exportEvidenceMatrix(gw, wsId, {
        preset: "ej_zh",
        uncertainty: "t",
        precision: 3,
        stars: true,
      })
      const expJson = (await expRes.json()) as Record<string, any>
      expect(expJson.files || expJson.report).toBeDefined()

      // Verify matrix report content includes both models and provenance traceability
      const reportId = expJson.id ?? expJson.report?.id
      expect(reportId).toBeTruthy()
      const mdRes = await gw.authedFetch(`/api/workspaces/${wsId}/reports/${reportId}/files/table.md`)
      await assertStatus(mdRes, 200, "matrix table.md")
      const mdText = await mdRes.text()
      expect(mdText).toContain("基准回归")
      expect(mdText).toContain("稳健性检验")

      const derivRes = await gw.authedFetch(`/api/workspaces/${wsId}/reports/${reportId}/files/derivation.json`)
      await assertStatus(derivRes, 200, "matrix derivation.json")
      const derivText = await derivRes.text()
      expect(derivText).toContain("sha256")

      // Open Playwright UI and verify Evidence Matrix renders cleanly
      browserSession = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      expect(browserSession.responseStatus).toBe(200)
      const { page } = browserSession
      const enterBtn = page.getByRole("button", { name: "使用自己的模型开始", exact: true })
      if (await enterBtn.isVisible().catch(() => false)) {
        await enterBtn.click()
      }

      const wsNav = page.getByText("U-T1-R4-02 Matrix Export").first()
      await wsNav.waitFor({ state: "visible", timeout: 15_000 })
      await wsNav.click()

      const canvasBtn = page.locator('button[aria-label="打开交付与文件"]')
      await canvasBtn.waitFor({ state: "visible", timeout: 15_000 })
      await canvasBtn.click()

      // Switch to Evidence Matrix / Regression Tables tab/view
      const matrixTab = page.getByRole("tab", { name: /论文三线表|证据矩阵/ }).or(page.getByRole("button", { name: /论文三线表|证据矩阵/ })).first()
      await matrixTab.waitFor({ state: "visible", timeout: 15_000 })
      await matrixTab.click()

      await page.getByText("基准回归").first().waitFor({ state: "visible", timeout: 10_000 })
      await page.getByText("稳健性检验").first().waitFor({ state: "visible", timeout: 10_000 })
      expect(browserSession.pageErrors).toEqual([])
      expect(browserSession.consoleErrors).toEqual([])
    } finally {
      await browserSession?.close()
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T1-R4-03: Top-journal presets ej_zh & glsj_zh with uncertainty='t' output t-stats, 控制/是/否 FE rows, comma Observations, and zero English boilerplate", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t1-r4-03-zh-presets", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r4-03-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R4-03 ZH Presets")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "empirical_panel.csv", buildEmpiricalPanelCsv(4709))

      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const delivery = await seedEmpiricalDelivery(gw, mock, wsHandle, {
        threadId,
        scriptName: "run_4709.py",
        title: "4709观测基准与混合OLS",
        dependent: "y",
        explanatory: ["did"],
        controls: ["size", "lev"],
        fixedEffects: ["firm_id", "year"],
        clusterBy: ["firm_id"],
        models: [
          {
            outJson: "m_fe.json",
            formula: "y ~ did + size + lev | firm_id + year",
            label: "(1) 双向固定效应",
            vcov: "{'CRV1': 'firm_id'}",
          },
          {
            outJson: "m_pool.json",
            formula: "y ~ did + size + lev",
            label: "(2) 混合OLS",
            vcov: "'HC1'",
          },
        ],
        mainResult: "m_fe.json",
      })

      // Fetch raw m_fe.json to compute expected t-stat and SE independently
      const feFileRes = await gw.authedFetch(
        `/api/workspaces/${wsId}/deliveries/${delivery.id}/files/m_fe.json`,
      )
      await assertStatus(feFileRes, 200, "m_fe.json")
      const feJson = (await feFileRes.json()) as {
        coefficients: { names: string[]; estimate: number[]; std_error: number[]; t: number[] }
        nobs: number
      }
      expect(feJson.nobs).toBe(4709)
      const didIdx = feJson.coefficients.names.indexOf("did")
      expect(didIdx).toBeGreaterThanOrEqual(0)
      const expectedT = feJson.coefficients.t[didIdx]!.toFixed(3)
      const expectedSe = feJson.coefficients.std_error[didIdx]!.toFixed(3)

      for (const preset of ["ej_zh", "glsj_zh"] as const) {
        const report = await createReport(gw, wsId, delivery.id, {
          title: "表 1 基准回归结果",
          interpretation: "核心政策变量系数显著为正。",
          limitations: "样本覆盖 2012–2022 年。",
          precision: 3,
          uncertainty: "t",
          stars: true,
          preset,
          models: [
            { path: "m_fe.json", label: "(1)", role: "main" },
            { path: "m_pool.json", label: "(2)", role: "robustness" },
          ],
        })

        for (const fileName of ["table.md", "table.csv", "report.md"] as const) {
          const res = await gw.authedFetch(
            `/api/workspaces/${wsId}/reports/${report.id}/files/${fileName}`,
          )
          await assertStatus(res, 200, `${preset} ${fileName}`)
          const content = await res.text()

          // t-stat in parentheses instead of SE
          expect(content).toContain(`(${expectedT})`)
          if (expectedT !== expectedSe) {
            expect(content).not.toContain(`(${expectedSe})`)
          }
          // Significance stars
          expect(content).toMatch(/\*\*\*|\*\*|\*/)
          // Comma-formatted observations
          expect(content).toContain("4,709")
          // Chinese FE indicators
          expect(content).toMatch(/控制|是/)
          expect(content).toContain("否")
          // Zero English boilerplate
          expect(content).not.toContain("Source references do not certify")
          expect(content).not.toContain("Interpretation (caller supplied")
          expect(content).not.toContain("Limitations (caller supplied")
          expect(content).not.toContain("Not provided.")
        }
      }
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T1-R4-04: ej_zh table.docx XML contains three-line borders (sz=12/6/12, no vertical), no Table Grid, and SimSun + Times New Roman fonts", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t1-r4-04-docx-xml", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r4-04-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R4-04 DOCX XML")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "empirical_panel.csv", buildEmpiricalPanelCsv(4709))

      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const delivery = await seedEmpiricalDelivery(gw, mock, wsHandle, {
        threadId,
        scriptName: "run_docx.py",
        title: "经济研究 DOCX 验证",
        dependent: "y",
        explanatory: ["did"],
        controls: ["size"],
        fixedEffects: ["firm_id", "year"],
        clusterBy: ["firm_id"],
        models: [
          {
            outJson: "m_fe.json",
            formula: "y ~ did + size | firm_id + year",
            label: "(1)",
            vcov: "{'CRV1': 'firm_id'}",
          },
        ],
        mainResult: "m_fe.json",
      })

      const report = await createReport(gw, wsId, delivery.id, {
        title: "表 1 经济研究三线表",
        interpretation: "核心估计系数稳健显著。",
        limitations: "",
        precision: 3,
        uncertainty: "t",
        stars: true,
        preset: "ej_zh",
        models: [{ path: "m_fe.json", label: "(1)", role: "main" }],
      })

      const docxRes = await gw.authedFetch(
        `/api/workspaces/${wsId}/reports/${report.id}/files/table.docx`,
      )
      await assertStatus(docxRes, 200, "ej_zh table.docx")
      const docxBuf = Buffer.from(await docxRes.arrayBuffer())
      const inspected = inspectDocxXml(docxBuf)

      expect(inspected.hasTableGrid).toBe(false)
      expect(inspected.hasThreeLineBorders).toBe(true)
      expect(inspected.documentXml).toMatch(/w:sz="12"/)
      expect(inspected.documentXml).toMatch(/w:sz="6"/)
      expect(inspected.fonts).toContain("Times New Roman")
      expect(
        inspected.fonts.some((f) => f === "SimSun" || f === "宋体"),
        `Expected SimSun or 宋体 in fonts: ${JSON.stringify(inspected.fonts)}`,
      ).toBe(true)

      const allText = inspected.paragraphs.join("\n")
      expect(allText).not.toContain("Source references do not certify")
      expect(allText).toContain("4,709")
    } finally {
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("U-T1-R4-05: aer/qje/jpe presets export pure LaTeX booktabs with SE/CI & comma Observations, and ReportExport UI exposes presets & t-stat", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t1-r4-05-en-presets-ui", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r4-05-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    let browserSession: Awaited<ReturnType<typeof launchAuthedBrowser>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R4-05 AER QJE JPE")
      const wsId = wsHandle.workspace.id
      await uploadInputFile(gw, wsId, "empirical_panel.csv", buildEmpiricalPanelCsv(4709))

      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const delivery = await seedEmpiricalDelivery(gw, mock, wsHandle, {
        threadId,
        scriptName: "run_en.py",
        title: "AER/QJE/JPE Presets",
        dependent: "y",
        explanatory: ["did"],
        controls: ["size", "lev"],
        fixedEffects: ["firm_id", "year"],
        clusterBy: ["firm_id"],
        models: [
          {
            outJson: "m_main.json",
            formula: "y ~ did + size + lev | firm_id + year",
            label: "(1)",
            vcov: "{'CRV1': 'firm_id'}",
          },
        ],
        mainResult: "m_main.json",
      })

      for (const preset of ["aer", "qje", "jpe"] as const) {
        const report = await createReport(gw, wsId, delivery.id, {
          title: `Table 1 (${preset.toUpperCase()})`,
          interpretation: "Baseline DID estimate.",
          limitations: "Panel covers 2012-2022.",
          precision: 3,
          uncertainty: "se",
          stars: true,
          preset,
          models: [{ path: "m_main.json", label: "(1)", role: "main" }],
        })
        const texRes = await gw.authedFetch(
          `/api/workspaces/${wsId}/reports/${report.id}/files/table.tex`,
        )
        await assertStatus(texRes, 200, `${preset} table.tex`)
        const tex = await texRes.text()
        expect(tex).toContain("\\toprule")
        expect(tex).toContain("\\midrule")
        expect(tex).toContain("\\bottomrule")
        expect(tex).toContain("4,709")
        // Pure booktabs should not draw vertical rules in tabular column spec
        const tabularLine = /\\begin\{tabular\}\{([^}]+)\}/.exec(tex)?.[1] ?? ""
        expect(tabularLine).not.toContain("|")
      }

      // Playwright UI verification on ReportExport panel
      browserSession = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      expect(browserSession.responseStatus).toBe(200)
      const { page } = browserSession
      const enterBtn = page.getByRole("button", { name: "使用自己的模型开始", exact: true })
      if (await enterBtn.isVisible().catch(() => false)) {
        await enterBtn.click()
      }

      const wsNav = page.getByText("U-T1-R4-05 AER QJE JPE").first()
      await wsNav.waitFor({ state: "visible", timeout: 15_000 })
      await wsNav.click()

      const canvasBtn = page.locator('button[aria-label="打开交付与文件"]')
      await canvasBtn.waitFor({ state: "visible", timeout: 15_000 })
      await canvasBtn.click()

      const expandAllBtn = page.getByText(/展开全部/).first()
      if (await expandAllBtn.isVisible().catch(() => false)) {
        await expandAllBtn.click()
      }

      const customSummary = page.getByText(/自定义表图排版/).first()
      await customSummary.waitFor({ state: "visible", timeout: 15_000 })
      await customSummary.click()

      // Verify journal preset selector and t-stat option are present and interactive
      const presetSelect = page.locator("select").filter({ hasText: /经济研究|AER/ }).first()
      await presetSelect.waitFor({ state: "visible", timeout: 10_000 })
      await presetSelect.selectOption("ej_zh")

      const tOption = page.getByLabel(/t\s*值|不确定性/).or(page.locator("select, input[type='radio'], button").filter({ hasText: /t\s*值/ })).first()
      await tOption.waitFor({ state: "visible", timeout: 10_000 })

      expect(browserSession.pageErrors).toEqual([])
      expect(browserSession.consoleErrors).toEqual([])
    } finally {
      await browserSession?.close()
      await wsHandle?.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)
})
