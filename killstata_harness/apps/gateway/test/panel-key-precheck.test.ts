import { afterAll, describe, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import type { DataProfile, MainSpec } from "../../../packages/contract/src"
import { paths } from "../src/config"
import {
  buildPanelKeyPolicyQuestion,
  checkPanelKeyFromProfiles,
  formatPanelKeyAlertRow,
  inferPanelKeyCandidate,
  PANEL_KEY_ALERT_LABEL,
  PANEL_KEY_DEDUP_LABEL,
  PANEL_KEY_KEEP_LABEL,
  PANEL_KEY_PAUSE_LABEL,
  type PanelKeyCheckResult,
  type PanelKeyPrecheckExec,
  resolvePanelKeyDecision,
  runPanelKeyPrecheck,
} from "../src/panel-key-precheck"
import { validateClosedToolCardAnswers } from "../src/worker-notices"

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeSpec(over: Partial<MainSpec> = {}): MainSpec {
  return {
    dependent: "y",
    explanatory: ["treat"],
    controls: ["size"],
    sample: "2018-2022 上市公司样本",
    fixedEffects: ["firm_id", "year"],
    clusterBy: ["firm_id"],
    inference: "企业层面聚类稳健标准误",
    identification: "双向固定效应（TWFE）",
    ...over,
  }
}

function makeProfile(opts: {
  columns: string[]
  rows?: number
  scopeKind?: "full" | "sample"
  timeColumns?: string[]
  keyCandidates?: DataProfile["keyCandidates"]
}): DataProfile {
  const rows = opts.rows ?? 100
  return {
    schema: "killstata_data_profile",
    version: 2,
    inputSHA256: "a".repeat(64),
    readSpecHash: "b".repeat(64),
    effectiveReadSpec: {},
    calculator: { version: "1", engineVersion: "0.2.0", pythonVersion: "3.12", libraries: {}, policy: { maxRows: 100000 } },
    evidence: { computation: "owned_reader_call", sourceAuthentication: "unverified" },
    table: { rows, columns: opts.columns.length, droppedEmptyRows: 0 },
    scope: {
      kind: opts.scopeKind ?? "full",
      populationRows: rows,
      observedRows: opts.scopeKind === "sample" ? Math.min(rows, 50) : rows,
      strategy: opts.scopeKind === "sample" ? "evenly_spaced_v1" : "all",
      positionsSha256: "c".repeat(64),
    },
    columns: opts.columns.map((name, index) => ({
      index,
      name,
      pandasDtype: "object",
      logicalType: "text",
      observed: rows,
      missing: 0,
      nonFinite: 0,
      uniqueNonMissing: 10,
      constant: false,
      leadingZeroRetainedCount: 0,
      readDiagnostics: {
        scope: "full_read",
        precisionPreservedAsText: null,
        naMarkers: 0,
        textNumbers: 0,
        trimmedWhitespace: 0,
        numericCellsAsText: 0,
        unparsed: null,
        labels: null,
      },
      numeric: null,
      topValues: [],
    })),
    keyCandidates: opts.keyCandidates ?? [],
    timeCoverage: (opts.timeColumns ?? []).map((column) => ({
      column,
      encoding: "year_integer",
      parsed: rows,
      missing: 0,
      unparsed: 0,
      min: 2018,
      max: 2022,
      uniquePeriods: 5,
      yearCounts: { "2020": 20 },
      monthDayCounts: {},
      entityCoverage: [],
    })),
    suspicions: [],
    readDiagnostics: {
      scope: "full_read",
      confirmedByUser: true,
      fullReadRows: rows,
      warnings: [],
      warningSummary: { total: 0, included: 0, omitted: 0, truncated: 0 },
      warningOmissionReason: null,
    },
  }
}

describe("inferPanelKeyCandidate 面板主键推断与零误报边界", () => {
  test("标准 TWFE、中文企业-年份、省份-年份、多维 FE 与单 FE+聚类（面板方法）正确识别", () => {
    expect(inferPanelKeyCandidate(makeSpec())).toEqual({ entityCol: "firm_id", timeCol: "year" })
    expect(
      inferPanelKeyCandidate(makeSpec({ fixedEffects: ["企业代码", "年份"], clusterBy: ["企业代码"] })),
    ).toEqual({ entityCol: "企业代码", timeCol: "年份" })
    expect(
      inferPanelKeyCandidate(makeSpec({ fixedEffects: ["province", "year"], clusterBy: ["province"] })),
    ).toEqual({ entityCol: "province", timeCol: "year" })
    // 3 FEs: firm_id + industry + year -> prefers unit-like firm_id over macro industry
    expect(
      inferPanelKeyCandidate(makeSpec({ fixedEffects: ["firm_id", "industry", "year"], clusterBy: ["firm_id"] })),
    ).toEqual({ entityCol: "firm_id", timeCol: "year" })
    // 1 FE (year) + 1 cluster (firm_id) with DID identification
    expect(
      inferPanelKeyCandidate(makeSpec({ fixedEffects: ["year"], clusterBy: ["firm_id"], identification: "双重差分 DID 估计" })),
    ).toEqual({ entityCol: "firm_id", timeCol: "year" })
    // industry + year FE with finer firm_id cluster prefers firm_id
    expect(
      inferPanelKeyCandidate(makeSpec({ fixedEffects: ["industry", "year"], clusterBy: ["firm_id"] })),
    ).toEqual({ entityCol: "firm_id", timeCol: "year" })
  })

  test("通过 DataProfile.timeCoverage 识别自定义时间列并绑定 matchedInput", () => {
    const prof = makeProfile({ columns: ["firm_id", "wave", "y"], timeColumns: ["wave"] })
    expect(
      inferPanelKeyCandidate(makeSpec({ fixedEffects: ["firm_id", "wave"], clusterBy: [] }), [
        { inputName: "survey_panel.csv", profile: prof },
      ]),
    ).toEqual({ entityCol: "firm_id", timeCol: "wave", matchedInput: "survey_panel.csv" })
  })

  test("截面回归、无时间 FE、非面板 1-FE+聚类、歧义多 FE 与交互 FE 均返回 null（零误报）", () => {
    // Cross-section
    expect(inferPanelKeyCandidate(makeSpec({ fixedEffects: [], clusterBy: ["firm_id"] }))).toBeNull()
    // No time column in FE
    expect(inferPanelKeyCandidate(makeSpec({ fixedEffects: ["industry", "province"], clusterBy: [] }))).toBeNull()
    // 1 FE + 1 cluster but pure cross-sectional OLS wording
    expect(
      inferPanelKeyCandidate(
        makeSpec({
          fixedEffects: ["year"],
          clusterBy: ["firm_id"],
          sample: "混合截面样本",
          inference: "企业聚类标准误",
          identification: "横截面 OLS 条件相关，不作因果解释",
        }),
      ),
    ).toBeNull()
    // >1 non-time FE with no unit-like name and no keyCandidates -> conservative null
    expect(inferPanelKeyCandidate(makeSpec({ fixedEffects: ["alpha", "beta", "year"], clusterBy: [] }))).toBeNull()
    // Interaction FE should not be treated as raw column
    expect(inferPanelKeyCandidate(makeSpec({ fixedEffects: ["industry#year", "firm_id"], clusterBy: [] }))).toBeNull()
  })
})

describe("checkPanelKeyFromProfiles 0ms 快速路径", () => {
  test("全表 DataProfile 命中 keyCandidates（含逆序）直接合成结果且不触发 Python", async () => {
    const profile = makeProfile({
      columns: ["firm_id", "year", "y"],
      rows: 200,
      keyCandidates: [
        {
          columns: ["year", "firm_id"],
          origin: "name_candidate",
          nullKeyRows: 0,
          duplicateRows: 5,
          duplicateExcessRows: 3,
          distinctNonNullKeys: 197,
          observedUnique: false,
          fullTableUnique: false,
          examples: [
            { values: [{ type: "number", value: 2020, truncated: false }, { type: "text", value: "F001", truncated: false }], sourcePosition: 2 },
            { values: [{ type: "number", value: 2020, truncated: false }, { type: "text", value: "F001", truncated: false }], sourcePosition: 3 },
            { values: [{ type: "number", value: 2020, truncated: false }, { type: "text", value: "F001", truncated: false }], sourcePosition: 4 },
            { values: [{ type: "number", value: 2021, truncated: false }, { type: "text", value: "F002", truncated: false }], sourcePosition: 8 },
            { values: [{ type: "number", value: 2021, truncated: false }, { type: "text", value: "F002", truncated: false }], sourcePosition: 9 },
          ],
        },
      ],
    })

    const direct = checkPanelKeyFromProfiles({ entityCol: "firm_id", timeCol: "year", matchedInput: "panel.csv" }, [
      { inputName: "panel.csv", profile },
    ])
    expect(direct).toEqual({
      checked: true,
      inputName: "panel.csv",
      keyColumns: ["firm_id", "year"],
      totalRows: 200,
      duplicateRows: 5,
      duplicateGroups: 2,
      nullKeyRows: 0,
      examples: [
        { entity: "F001", time: "2020", count: 3 },
        { entity: "F002", time: "2021", count: 2 },
      ],
    })

    let execCalled = false
    const fastRun = await runPanelKeyPrecheck({
      spec: makeSpec(),
      inputsDir: "/nonexistent",
      reproDir: "/nonexistent",
      profiles: [profile],
      exec: async () => {
        execCalled = true
        return { exitCode: 0, stdout: "", stderr: "" }
      },
    })
    expect(execCalled).toBe(false)
    expect(fastRun?.duplicateRows).toBe(5)
    expect(fastRun?.duplicateGroups).toBe(2)
  })

  test("抽样 DataProfile 或多行空键混合重复时退回 null 以触发精确 CLI 校验", () => {
    const sampled = makeProfile({
      columns: ["firm_id", "year"],
      scopeKind: "sample",
      keyCandidates: [
        {
          columns: ["firm_id", "year"],
          origin: "name_candidate",
          nullKeyRows: 0,
          duplicateRows: 0,
          duplicateExcessRows: 0,
          distinctNonNullKeys: 50,
          observedUnique: true,
          fullTableUnique: null,
          examples: [],
        },
      ],
    })
    expect(checkPanelKeyFromProfiles({ entityCol: "firm_id", timeCol: "year" }, [sampled])).toBeNull()

    const nullMixed = makeProfile({
      columns: ["firm_id", "year"],
      scopeKind: "full",
      keyCandidates: [
        {
          columns: ["firm_id", "year"],
          origin: "name_candidate",
          nullKeyRows: 2,
          duplicateRows: 2,
          duplicateExcessRows: 1,
          distinctNonNullKeys: 98,
          observedUnique: false,
          fullTableUnique: false,
          examples: [],
        },
      ],
    })
    expect(checkPanelKeyFromProfiles({ entityCol: "firm_id", timeCol: "year" }, [nullMixed])).toBeNull()
  })
})

describe("runPanelKeyPrecheck Python CLI 回退与容错", () => {
  const realExec: PanelKeyPrecheckExec = async (cmd, cwd, timeoutMs) => {
    const env = { ...process.env }
    const engineSrc = path.join(paths.engine, "src")
    env.PYTHONPATH = env.PYTHONPATH ? `${engineSrc}${path.delimiter}${env.PYTHONPATH}` : engineSrc
    try {
      const { stdout, stderr } = await execFileAsync(cmd[0]!, cmd.slice(1), { cwd, env, timeout: timeoutMs })
      return { exitCode: 0, stdout, stderr }
    } catch (err: unknown) {
      const e = err as { code?: number; stdout?: string; stderr?: string }
      return { exitCode: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }
    }
  }

  test("对含重复键的真实 CSV 执行 Python CLI 回退并返回精确结果", async () => {
    const root = makeTempDir("ks-panel-precheck-")
    const inputsDir = path.join(root, "inputs")
    const reproDir = path.join(root, "repro")
    mkdirSync(inputsDir, { recursive: true })
    writeFileSync(
      path.join(inputsDir, "dup_panel.csv"),
      [
        "firm_id,year,y,treat,size",
        "F001,2020,1.1,1,10",
        "F001,2020,1.3,1,10",
        "F001,2020,1.5,1,10",
        "F002,2021,2.0,0,12",
        "F002,2021,2.2,0,12",
        "F003,2020,3.0,0,9",
      ].join("\n") + "\n",
      "utf8",
    )

    const result = await runPanelKeyPrecheck({
      spec: makeSpec({ sample: "使用 dup_panel.csv 全部样本" }),
      inputsDir,
      reproDir,
      profiles: [],
      exec: realExec,
    })

    expect(result).toEqual({
      checked: true,
      inputName: "dup_panel.csv",
      keyColumns: ["firm_id", "year"],
      totalRows: 6,
      duplicateRows: 5,
      duplicateGroups: 2,
      nullKeyRows: 0,
      examples: [
        { entity: "F001", time: "2020", count: 3 },
        { entity: "F002", time: "2021", count: 2 },
      ],
    })
  })

  test("受管模式（spec.execution 存在）自动跳过；异常或无效 JSON 时 fail-open 返回 null", async () => {
    let called = false
    const managedSpec = makeSpec({
      execution: {
        version: 1,
        reads: [],
        steps: [],
        data: "main",
        model: {
          family: "feols",
          engine: "pyfixest",
          dependent: "y",
          explanatory: ["treat"],
          controls: [],
          fixedEffects: ["firm_id", "year"],
          clusterBy: ["firm_id"],
        },
      } as unknown as MainSpec["execution"],
    })
    const skipped = await runPanelKeyPrecheck({
      spec: managedSpec,
      inputsDir: "/tmp",
      reproDir: "/tmp",
      profiles: [],
      exec: async () => {
        called = true
        return { exitCode: 0, stdout: "{}", stderr: "" }
      },
    })
    expect(skipped).toBeNull()
    expect(called).toBe(false)

    const root = makeTempDir("ks-panel-failopen-")
    const inputsDir = path.join(root, "inputs")
    mkdirSync(inputsDir, { recursive: true })
    writeFileSync(path.join(inputsDir, "a.csv"), "firm_id,year\nF1,2020\n", "utf8")

    expect(
      await runPanelKeyPrecheck({
        spec: makeSpec(),
        inputsDir,
        reproDir: path.join(root, "repro"),
        profiles: [],
        exec: async () => ({ exitCode: 0, stdout: "{not valid json", stderr: "" }),
      }),
    ).toBeNull()

    expect(
      await runPanelKeyPrecheck({
        spec: makeSpec(),
        inputsDir,
        reproDir: path.join(root, "repro"),
        profiles: [],
        exec: async () => {
          throw new Error("spawn failed")
        },
      }),
    ).toBeNull()
  })
})

describe("预警文案、交互问题与决策解析", () => {
  const sampleCheck: PanelKeyCheckResult = {
    checked: true,
    inputName: "panel.csv",
    keyColumns: ["firm_id", "year"],
    totalRows: 1000,
    duplicateRows: 12,
    duplicateGroups: 5,
    nullKeyRows: 0,
    examples: [{ entity: "F001", time: "2020", count: 3 }],
  }

  test("formatPanelKeyAlertRow 生成精确中文预警行", () => {
    const row = formatPanelKeyAlertRow(sampleCheck)
    expect(row.label).toBe(PANEL_KEY_ALERT_LABEL)
    expect(row.value).toBe("按 firm_id × year 检查共发现 12 行重复键（5 组，如 F001/2020×3）。请确认重复键处理口径，绝不静默删行。")

    const withNulls = formatPanelKeyAlertRow({ ...sampleCheck, nullKeyRows: 4 })
    expect(withNulls.value).toContain("另有 4 行主键缺失")
  })

  test("buildPanelKeyPolicyQuestion 构造封闭 3 选项问题并通过封闭卡校验", () => {
    const q = buildPanelKeyPolicyQuestion(sampleCheck)
    expect(q.id).toBe("panel_key_policy")
    expect(q.header).toBe("重复键处理")
    expect(q.isOther).toBe(false)
    expect(q.options.map((o) => o.label)).toEqual([
      PANEL_KEY_KEEP_LABEL,
      PANEL_KEY_DEDUP_LABEL,
      PANEL_KEY_PAUSE_LABEL,
    ])

    // validateClosedToolCardAnswers accepts exact options and rejects custom/empty text
    expect(validateClosedToolCardAnswers({ questions: [q] }, { panel_key_policy: [PANEL_KEY_KEEP_LABEL] })).toBeNull()
    expect(validateClosedToolCardAnswers({ questions: [q] }, { panel_key_policy: [PANEL_KEY_DEDUP_LABEL] })).toBeNull()
    expect(validateClosedToolCardAnswers({ questions: [q] }, { panel_key_policy: [PANEL_KEY_PAUSE_LABEL] })).toBeNull()
    expect(validateClosedToolCardAnswers({ questions: [q] }, { panel_key_policy: ["随便填"] })).not.toBeNull()
    expect(validateClosedToolCardAnswers({ questions: [q] }, {})).not.toBeNull()
  })

  test("resolvePanelKeyDecision 精确处理 keep / dedup / pause / none 四分支", () => {
    expect(resolvePanelKeyDecision(null, { panel_key_policy: [PANEL_KEY_KEEP_LABEL] })).toEqual({ action: "none" })
    expect(resolvePanelKeyDecision({ ...sampleCheck, duplicateRows: 0, duplicateGroups: 0 }, { panel_key_policy: [PANEL_KEY_PAUSE_LABEL] })).toEqual({ action: "none" })

    const keep = resolvePanelKeyDecision(sampleCheck, { panel_key_policy: [PANEL_KEY_KEEP_LABEL] })
    expect(keep.action).toBe("keep")
    expect(keep.note).toContain("firm_id × year")
    expect(keep.note).toContain("drop_duplicates()")

    const dedup = resolvePanelKeyDecision(sampleCheck, { panel_key_policy: [PANEL_KEY_DEDUP_LABEL] })
    expect(dedup.action).toBe("dedup")
    expect(dedup.note).toContain("SampleFlow")
    expect(dedup.note).toContain("禁止静默删行")

    const pause = resolvePanelKeyDecision(sampleCheck, { panel_key_policy: [PANEL_KEY_PAUSE_LABEL] })
    expect(pause.action).toBe("pause")
    expect(pause.feedback).toBe(
      "发现面板主键重复，用户选择暂不估计、先排查重复数据。请先检查重复观测的分布与原因并向用户汇报，确认处理口径后再提交 research_spec。",
    )

    expect(resolvePanelKeyDecision(sampleCheck, { panel_key_policy: ["未知选项"] })).toEqual({ action: "none" })
    expect(resolvePanelKeyDecision(sampleCheck, {})).toEqual({ action: "none" })
  })

  test("审查回归：纯宏观 industry/region × year FE 不误报，且多组截断样本退回 CLI 避免虚假 ×N", () => {
    const indSpec: MainSpec = {
      dependent: "y",
      explanatory: ["treat"],
      controls: ["size"],
      fixedEffects: ["industry", "year"],
      clusterBy: ["industry"],
      estimand: "ATT",
      identification: "双向固定效应",
      inference: "行业聚类",
      sample: "全样本",
    }
    expect(inferPanelKeyCandidate(indSpec, [])).toBeNull()

    const regSpec: MainSpec = { ...indSpec, fixedEffects: ["region", "year"], clusterBy: [] }
    const crossSecProfile = {
      schema: "killstata_data_profile",
      version: 2,
      table: { rows: 500, columns: 4, droppedEmptyRows: 0 },
      scope: { kind: "full", observedRows: 500, populationRows: 500, strategy: "all", positionsSha256: "a".repeat(64) },
      columns: [
        { index: 0, name: "resp_id" },
        { index: 1, name: "region" },
        { index: 2, name: "year" },
        { index: 3, name: "y" },
      ],
      keyCandidates: [{ columns: ["resp_id"], origin: "name_candidate", nullKeyRows: 0, duplicateRows: 0, duplicateExcessRows: 0, distinctNonNullKeys: 500, observedUnique: true, fullTableUnique: true, examples: [] }],
      timeCoverage: [{ column: "year" }],
    } as unknown as DataProfile
    expect(inferPanelKeyCandidate(regSpec, [{ inputName: "survey.csv", profile: crossSecProfile }])).toBeNull()

    // 截断的 keyCandidates（12 重复行 / 3 组，但仅保留 5 条示例）退回 null 交由 CLI 计算精确计数
    const truncProfile = {
      ...crossSecProfile,
      columns: [{ index: 0, name: "firm_id" }, { index: 1, name: "year" }],
      keyCandidates: [{
        columns: ["firm_id", "year"],
        origin: "name_candidate",
        nullKeyRows: 0,
        duplicateRows: 12,
        duplicateExcessRows: 9,
        distinctNonNullKeys: 491,
        observedUnique: false,
        fullTableUnique: false,
        examples: [
          { sourcePosition: 1, values: [{ type: "text", value: "F001" }, { type: "number", value: 2020 }] },
          { sourcePosition: 2, values: [{ type: "text", value: "F001" }, { type: "number", value: 2020 }] },
          { sourcePosition: 3, values: [{ type: "text", value: "F001" }, { type: "number", value: 2020 }] },
          { sourcePosition: 4, values: [{ type: "text", value: "F002" }, { type: "number", value: 2020 }] },
          { sourcePosition: 5, values: [{ type: "text", value: "F002" }, { type: "number", value: 2020 }] },
        ],
      }],
    } as unknown as DataProfile
    expect(checkPanelKeyFromProfiles({ entityCol: "firm_id", timeCol: "year" }, [{ inputName: "panel.csv", profile: truncProfile }])).toBeNull()
  })
})
