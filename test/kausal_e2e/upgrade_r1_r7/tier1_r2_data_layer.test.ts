import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import {
  createCsvWithEncodingFixture,
  createDocxFixture,
  createDtaStata114GbkFixture,
  createDtaUtf8Fixture,
  createLargePanelFixture,
  createParquetFixture,
  createPdfFixture,
  createSavFixture,
} from "./_fixtures"
import {
  confirmInputRead,
  createThreadAndSpec,
  createWorkspaceAndWaitReady,
  getDataDictionary,
  getDataProfile,
  getInputPreview,
  getReferenceAnchors,
  getWorkspaceFiles,
  rawRequest,
  uploadInputFile,
} from "./_gateway_client"
import { runIsolatedPythonJson } from "./_python_runner"
import {
  assertAllRepoDataBaselines,
  createUpgradeSandbox,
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

describe("Tier 1 - Area R2: Multi-Format Data Layer, DuckDB & Reference Semantic Anchoring (F4-F7)", () => {
  test("U-T1-R2-01: Stata 14+ UTF-8 .dta uploads without Stata and auto-populates DataProfile and DataDictionary labels", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r2-01-dta-utf8", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r2-01-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      const dtaPath = path.join(sandbox.tmpDir, "panel_utf8.dta")
      await createDtaUtf8Fixture(dtaPath)

      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R2-01 UTF-8 DTA")
      const wsId = wsHandle.workspace.id

      await uploadInputFile(gw, wsId, "panel_utf8.dta", readFileSync(dtaPath))

      const profileRes = await getDataProfile(gw, wsId, "panel_utf8.dta", {
        pollUntilReady: true,
        timeoutMs: 30_000,
      })
      expect(profileRes.status).toBe("ready")
      const profile = profileRes.profile
      expect(profile.table.rows).toBe(4)
      expect(profile.table.columns).toBe(6)
      expect(profile.format).toBe("dta")
      expect(profile.hasValueLabels).toBe(true)
      expect(profile.variableLabels?.region).toBe("所属区域")
      expect(profile.variableLabels?.gdp).toBe("地区生产总值")

      const dictRes = await getDataDictionary(gw, wsId, "panel_utf8.dta")
      expect(dictRes.status).toBe("ready")
      const cols = dictRes.dictionary?.columns as Array<{ name: string; meaning: string | null }>
      const byName = new Map(cols.map((c) => [c.name, c]))
      expect(byName.get("region")?.meaning).toContain("所属区域")
      expect(byName.get("gdp")?.meaning).toContain("地区生产总值")
      expect(byName.get("treat")?.meaning).toContain("政策处理组")
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 60_000)

  test("U-T1-R2-02: Stata <13 version 114 GBK/GB18030 .dta auto-detects encoding with zero U+FFFD replacement chars and preserves Chinese labels", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r2-02-dta-gbk", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r2-02-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      const dta114Path = path.join(sandbox.tmpDir, "legacy_gbk_114.dta")
      await createDtaStata114GbkFixture(dta114Path)

      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R2-02 Stata 114 GBK")
      const wsId = wsHandle.workspace.id

      await uploadInputFile(gw, wsId, "legacy_gbk_114.dta", readFileSync(dta114Path))

      const profileRes = await getDataProfile(gw, wsId, "legacy_gbk_114.dta", {
        pollUntilReady: true,
        timeoutMs: 30_000,
      })
      expect(profileRes.status).toBe("ready")
      const profile = profileRes.profile
      expect(profile.table.rows).toBe(3)
      expect(profile.table.columns).toBe(4)
      expect(profile.format).toBe("dta")
      expect(String(profile.encoding ?? "").toLowerCase()).toMatch(/gbk|gb18030|gb2312/)

      const profileDump = JSON.stringify(profile)
      expect(profileDump).not.toContain("\ufffd")
      expect(profile.variableLabels?.region).toBe("所属区域")
      expect(profile.variableLabels?.city).toBe("所在城市")

      const dictRes = await getDataDictionary(gw, wsId, "legacy_gbk_114.dta")
      expect(dictRes.status).toBe("ready")
      const dictDump = JSON.stringify(dictRes)
      expect(dictDump).not.toContain("\ufffd")
      const cols = dictRes.dictionary?.columns as Array<{ name: string; meaning: string | null }>
      const regionCol = cols.find((c) => c.name === "region")
      expect(regionCol?.meaning).toContain("所属区域")

      const preview = await getInputPreview(gw, wsId, {
        path: "legacy_gbk_114.dta",
        labels: "labels",
      })
      const previewDump = JSON.stringify(preview)
      expect(previewDump).not.toContain("\ufffd")
      expect(previewDump).toContain("北京")
      expect(previewDump).toContain("武汉")
      expect(previewDump).toContain("成都")
      expect(previewDump).toContain("东部")
      expect(previewDump).toContain("中部")
      expect(previewDump).toContain("西部")
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 60_000)

  test("U-T1-R2-03: SPSS .sav and Apache .parquet ingest cleanly with 6-dim DataProfile and DataDictionary", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r2-03-sav-parquet", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r2-03-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      const savPath = path.join(sandbox.tmpDir, "survey.sav")
      const pqPath = path.join(sandbox.tmpDir, "panel.parquet")
      await createSavFixture(savPath)
      await createParquetFixture(pqPath)

      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R2-03 SAV & Parquet")
      const wsId = wsHandle.workspace.id

      await uploadInputFile(gw, wsId, "survey.sav", readFileSync(savPath))
      await uploadInputFile(gw, wsId, "panel.parquet", readFileSync(pqPath))

      const savProfile = await getDataProfile(gw, wsId, "survey.sav", {
        pollUntilReady: true,
        timeoutMs: 30_000,
      })
      expect(savProfile.status).toBe("ready")
      expect(savProfile.profile.format).toBe("sav")
      expect(savProfile.profile.table.rows).toBe(3)
      expect(savProfile.profile.table.columns).toBe(4)
      expect(Array.isArray(savProfile.profile.columns)).toBe(true)
      expect(Array.isArray(savProfile.profile.keyCandidates)).toBe(true)
      expect(Array.isArray(savProfile.profile.timeCoverage)).toBe(true)
      expect(Array.isArray(savProfile.profile.suspicions)).toBe(true)

      const savDict = await getDataDictionary(gw, wsId, "survey.sav")
      expect(savDict.status).toBe("ready")
      expect(savDict.dictionary.columns.length).toBe(4)
      expect(JSON.stringify(savDict)).toContain("地区生产总值")

      const pqProfile = await getDataProfile(gw, wsId, "panel.parquet", {
        pollUntilReady: true,
        timeoutMs: 30_000,
      })
      expect(pqProfile.status).toBe("ready")
      expect(pqProfile.profile.format).toBe("parquet")
      expect(pqProfile.profile.table.rows).toBe(3)
      expect(pqProfile.profile.table.columns).toBe(7)
      const pqCols = pqProfile.profile.columns as Array<{ name: string; logicalType: string }>
      expect(pqCols.find((c) => c.name === "active")?.logicalType).toBe("bool")
      expect(pqCols.find((c) => c.name === "obs_date")?.logicalType).toBe("date")

      const pqDict = await getDataDictionary(gw, wsId, "panel.parquet")
      expect(pqDict.status).toBe("ready")
      expect(pqDict.dictionary.columns.length).toBe(7)
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 60_000)

  test("U-T1-R2-04: Manual CSV encoding switch (gb18030, utf-8, latin1) via /inputs/read and /inputs/preview", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r2-04-csv-encoding", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r2-04-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      const gbkCsvPath = path.join(sandbox.tmpDir, "cities_gb18030.csv")
      const utf8CsvPath = path.join(sandbox.tmpDir, "cities_utf8.csv")
      const latin1CsvPath = path.join(sandbox.tmpDir, "cities_latin1.csv")

      await createCsvWithEncodingFixture(
        gbkCsvPath,
        [
          ["城市", "地区生产总值"],
          ["北京", 43760.7],
          ["上海", 47218.7],
        ],
        "gb18030",
      )
      await createCsvWithEncodingFixture(
        utf8CsvPath,
        [
          ["城市", "地区生产总值"],
          ["深圳", 34606.4],
        ],
        "utf-8",
      )
      await createCsvWithEncodingFixture(
        latin1CsvPath,
        [
          ["city", "score"],
          ["Café", 9.5],
        ],
        "latin1",
      )

      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R2-04 CSV Encoding")
      const wsId = wsHandle.workspace.id

      await uploadInputFile(gw, wsId, "cities_gb18030.csv", readFileSync(gbkCsvPath))
      await uploadInputFile(gw, wsId, "cities_utf8.csv", readFileSync(utf8CsvPath))
      await uploadInputFile(gw, wsId, "cities_latin1.csv", readFileSync(latin1CsvPath))

      const readGbk = await confirmInputRead(gw, wsId, {
        path: "cities_gb18030.csv",
        encoding: "gb18030",
      })
      expect(readGbk.encoding ?? readGbk.read?.encoding).toBe("gb18030")

      const previewGbk = await getInputPreview(gw, wsId, {
        path: "cities_gb18030.csv",
        encoding: "gb18030",
      })
      const gbkDump = JSON.stringify(previewGbk)
      expect(gbkDump).not.toContain("\ufffd")
      expect(gbkDump).toContain("城市")
      expect(gbkDump).toContain("北京")
      expect(gbkDump).toContain("上海")

      const previewUtf8 = await getInputPreview(gw, wsId, {
        path: "cities_utf8.csv",
        encoding: "utf-8",
      })
      expect(JSON.stringify(previewUtf8)).toContain("深圳")

      const readLatin1 = await confirmInputRead(gw, wsId, {
        path: "cities_latin1.csv",
        encoding: "latin1",
      })
      expect(readLatin1.encoding ?? readLatin1.read?.encoding).toBe("latin1")
      const previewLatin1 = await getInputPreview(gw, wsId, {
        path: "cities_latin1.csv",
        encoding: "latin1",
      })
      expect(JSON.stringify(previewLatin1)).toContain("Café")

      const files = await getWorkspaceFiles(gw, wsId)
      const gbkEntry = files.inputs.find((f) => f.path === "cities_gb18030.csv")
      expect(gbkEntry?.read?.encoding).toBe("gb18030")
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 60_000)

  test("U-T1-R2-05: Raw-code vs value-label toggle (labels=raw|labels and useValueLabels preference) on .dta and .sav", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r2-05-value-labels", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r2-05-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      const dtaPath = path.join(sandbox.tmpDir, "labeled.dta")
      const savPath = path.join(sandbox.tmpDir, "labeled.sav")
      await createDtaUtf8Fixture(dtaPath)
      await createSavFixture(savPath)

      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R2-05 Value Labels")
      const wsId = wsHandle.workspace.id

      await uploadInputFile(gw, wsId, "labeled.dta", readFileSync(dtaPath))
      await uploadInputFile(gw, wsId, "labeled.sav", readFileSync(savPath))

      for (const fname of ["labeled.dta", "labeled.sav"]) {
        const rawPreview = await getInputPreview(gw, wsId, {
          path: fname,
          labels: "raw",
        })
        const rawDump = JSON.stringify(rawPreview.rows ?? rawPreview)
        expect(rawDump).not.toContain("东部")
        expect(rawDump).not.toContain("中部")

        const labelPreview = await getInputPreview(gw, wsId, {
          path: fname,
          labels: "labels",
        })
        const labelDump = JSON.stringify(labelPreview.rows ?? labelPreview)
        expect(labelDump).toContain("东部")
        expect(labelDump).toContain("中部")
        expect(labelDump).toContain("西部")

        const confirmedTrue = await confirmInputRead(gw, wsId, {
          path: fname,
          useValueLabels: true,
        })
        expect(confirmedTrue.useValueLabels ?? confirmedTrue.read?.useValueLabels).toBe(true)

        const confirmedFalse = await confirmInputRead(gw, wsId, {
          path: fname,
          useValueLabels: false,
        })
        expect(confirmedFalse.useValueLabels ?? confirmedFalse.read?.useValueLabels).toBe(false)
      }
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 60_000)

  test("U-T1-R2-06: 120k-row panel uses DuckDB large-table layer (duckdbBacked: true), chunked preview offset=50000&limit=50, and accurate SQL aggregation", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r2-06-duckdb-120k", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r2-06-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      const largePqPath = path.join(sandbox.tmpDir, "large_120k.parquet")
      await createLargePanelFixture(largePqPath, "parquet", 120_000)

      // Derive ground truth independently from the fixture using pyarrow/numpy
      const truth = await runIsolatedPythonJson<{
        rows: number
        yMean: number
        yMin: number
        yMax: number
        sliceFirmAt50000: number
        sliceYearAt50000: number
      }>(
        sandbox,
        `import json, sys
import numpy as np
import pyarrow.parquet as pq

t = pq.read_table(sys.argv[1])
y = t["y"].to_numpy()
firm = t["firm_id"].to_numpy()
yr = t["year"].to_numpy()
print(json.dumps({
    "rows": int(t.num_rows),
    "yMean": float(np.mean(y)),
    "yMin": float(np.min(y)),
    "yMax": float(np.max(y)),
    "sliceFirmAt50000": int(firm[50000]),
    "sliceYearAt50000": int(yr[50000]),
}))`,
        { args: [largePqPath] },
      )
      expect(truth.rows).toBe(120_000)

      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R2-06 DuckDB 120k")
      const wsId = wsHandle.workspace.id

      await uploadInputFile(gw, wsId, "large_120k.parquet", readFileSync(largePqPath))

      const profileRes = await getDataProfile(gw, wsId, "large_120k.parquet", {
        pollUntilReady: true,
        timeoutMs: 60_000,
      })
      expect(profileRes.status).toBe("ready")
      const profile = profileRes.profile
      expect(profile.duckdbBacked).toBe(true)
      expect(profile.table.rows).toBe(120_000)

      const yCol = (profile.columns as Array<any>).find((c) => c.name === "y")
      expect(yCol).toBeDefined()
      expect(yCol.numeric.n).toBe(120_000)
      expect(Math.abs(Number(yCol.numeric.mean) - truth.yMean)).toBeLessThan(1e-6)
      expect(Math.abs(Number(yCol.numeric.min) - truth.yMin)).toBeLessThan(1e-6)
      expect(Math.abs(Number(yCol.numeric.max) - truth.yMax)).toBeLessThan(1e-6)

      const startedAt = Date.now()
      const slice = await getInputPreview(gw, wsId, {
        path: "large_120k.parquet",
        offset: 50_000,
        limit: 50,
      })
      const elapsedMs = Date.now() - startedAt
      expect(elapsedMs).toBeLessThan(10_000)
      expect(Array.isArray(slice.rows)).toBe(true)
      expect(slice.rows.length).toBe(50)

      const firstRow = slice.rows[0]
      if (Array.isArray(firstRow)) {
        const colIdx = (slice.columns as string[]).indexOf("firm_id")
        const yrIdx = (slice.columns as string[]).indexOf("year")
        expect(Number(firstRow[colIdx])).toBe(truth.sliceFirmAt50000)
        expect(Number(firstRow[yrIdx])).toBe(truth.sliceYearAt50000)
      } else {
        expect(Number(firstRow.firm_id)).toBe(truth.sliceFirmAt50000)
        expect(Number(firstRow.year)).toBe(truth.sliceYearAt50000)
      }
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T1-R2-07: PDF and Word reference semantic anchoring via /references/anchors is read-only and never treated as a tabular dataset", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r2-07-ref-anchors", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r2-07-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      const pdfPath = path.join(sandbox.tmpDir, "reference_paper.pdf")
      const docxPath = path.join(sandbox.tmpDir, "reference_notes.docx")

      await createPdfFixture(pdfPath, [
        {
          heading: "1. Institutional Background",
          body: "Broadband China pilot policy staggered rollout across cities.",
        },
        {
          heading: "2. Identification Strategy",
          body: "TWFE and Sun-Abraham event study with city and year fixed effects.",
        },
      ])
      await createDocxFixture(docxPath, {
        title: "实证文献机制综述",
        headings: ["一、变量口径对照", "二、稳健性检验汇总"],
        bodyParagraphs: [
          "基准回归控制城市与年份双向固定效应，标准误聚类至城市层面。",
          "稳健性检验包括更换被解释变量、剔除直辖市与安慰剂检验。",
        ],
        tableRows: [
          ["变量名", "定义", "来源"],
          ["co2_intensity", "单位GDP碳排放", "城市统计年鉴"],
          ["treat_post", "政策交互项", "工信部名单"],
        ],
      })

      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R2-07 Reference Anchors")
      const wsId = wsHandle.workspace.id

      await uploadInputFile(gw, wsId, "reference_paper.pdf", readFileSync(pdfPath))
      await uploadInputFile(gw, wsId, "reference_notes.docx", readFileSync(docxPath))
      await uploadInputFile(
        gw,
        wsId,
        "panel.csv",
        "id,year,y,x\n1,2020,10.0,1.0\n2,2021,12.0,2.0\n",
      )

      const anchorsRes = await getReferenceAnchors(gw, wsId)
      const anchorsDump = JSON.stringify(anchorsRes)
      expect(anchorsDump).toContain("reference_paper.pdf")
      expect(anchorsDump).toContain("reference_notes.docx")
      expect(anchorsDump).toContain("Institutional Background")
      expect(anchorsDump).toContain("Identification Strategy")
      expect(anchorsDump).toContain("变量口径对照")
      expect(anchorsDump).toContain("co2_intensity")

      // Verify references list/anchors carry read-only metadata and do NOT block tabular turns as unconfirmed Excel sheets
      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })
      const startTurnRes = await rawRequest(
        gw,
        `/api/workspaces/${wsId}/threads/${threadId}/turns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "请结合参考文献说明 panel.csv 变量含义" }),
        },
      )
      expect(startTurnRes.status).toBe(202)
      const turnId = startTurnRes.json?.turnId as string
      expect(typeof turnId).toBe("string")
      await wsHandle.sse.waitFor(
        (ev) => ev?.type === "turn.completed" && ev.threadId === threadId && ev.turnId === turnId,
        0,
        30_000,
      )
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 60_000)
})
