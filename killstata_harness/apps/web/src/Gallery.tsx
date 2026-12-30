// 状态画廊（开发工具）：网址带 ?ks-gallery=1 才出现，界面里没有入口。
// 把每个部件在每种状态下的样子同时铺开，浅色/深色跟随系统；e2e/gallery.e2e.ts 对它做对比度审计、窄屏检查和视觉回归。
// 数据是合成的，但形态取自真实录像（e2e/fixtures/sessions）：命令带工作区绝对路径、思考是英文、结果是 save_result 摘要。
// 注：McpBuiltinCards / McpServerForm / McpJsonImport 为 McpSettings 受控子组件，随设置页测试覆盖。
// 高阶工作流组件由 GalleryStudio 静态渲染：PlotStudio / LiveManuscriptPanel / Table1Panel / RefereePanel / DeliveryDiffModal / CausalDagDrawer / StataMigratePanel / PdfReplicationPanel / RecipeCapsuleModal。
import { GalleryStudio } from "./GalleryStudio"
import { CodeAndDiffViewGalleryPreview, VirtualDataGridGalleryPreview, WorkbenchTabBarGalleryPreview } from "./GalleryWorkbench"
import type { ArFResult, DataDictionaryResponse, DataEditorAuditReport, DataProfileColumn, DataProfileResponse, DataQualityGateSummary, Delivery, DiagnosticsView as DiagnosticsData, DynamicHarnessSnapshot, Interaction, PendingValidator, SavedResult, SpecCurveResult, TurnTelemetry } from "../../../packages/contract/src"
import { ArFResultView } from "./components/ArFResultView"
import { DeliveryPanelCard } from "./components/Canvas"
import { CanvasDesktopActionsGalleryPreview } from "./components/CanvasDesktopActions"
import { CanvasDetachedGalleryPreview } from "./components/CanvasDetachedWindow"
import { DataDictionary } from "./components/DataDictionary"
import { DataEditorAuditCard } from "./components/DataEditorAuditCard"
import { DataProfileView } from "./components/DataProfile"
import { DesktopStatusBarGalleryPreview } from "./components/DesktopStatusBar"
import { DesktopTitlebar } from "./components/DesktopTitlebar"
import { EngineRecoveryBannerGalleryPreview } from "./components/EngineRecoveryBanner"
import { NetworkMirrorCardGalleryPreview } from "./components/NetworkMirrorCard"
import { QuickEntryGalleryPreview } from "./components/QuickEntry"
import { SidebarFilesPanelGalleryPreview } from "./components/SidebarFilesPanel"
import { StorageGovernanceCardGalleryPreview } from "./components/StorageGovernanceCard"
import { DiagnosticsView } from "./components/Diagnostics"
import { DynamicHarnessCard } from "./components/DynamicHarnessCard"
import { ErrorBoundary } from "./components/ErrorBoundary"
import { AgnesFreeGuideBanner } from "./components/FreeTrialGuide"
import { InteractionCard } from "./components/Interaction"
import { DecisionCard, DecisionLine, DeliverySummaryCard, ItemView, NoticeBar, StepGroup, StoppedMark, ThinkingLine, UndeliveredNote } from "./components/Items"
import { PythonRuntimeGalleryPreview } from "./components/PythonRuntimePanel"
import { CoefPlot, ResultCard, ResultsCompare } from "./components/Results"
import { SpecCurvePanel } from "./components/SpecCurvePanel"
import { WorkflowAuditCard } from "./components/WorkflowHealth"
import type { Item } from "./store"

const WS = "/Users/user/.killstata-harness/workspaces/9fc2443f-cbd8-4411-b4ae-1cc41b7c882e"
let n = 0
const id = () => `g${++n}`
const user = (text: string, extra: object = {}): Item => ({ id: id(), type: "userMessage", turnId: "t1", content: [{ type: "text", text }], ...extra })
const say = (text: string): Item => ({ id: id(), type: "agentMessage", turnId: "t1", text })
const think = (text: string): Item => ({ id: id(), type: "reasoning", turnId: "t1", content: [text], summary: [] })
const run = (command: string, o: Partial<Item> = {}): Item => ({ id: id(), type: "commandExecution", turnId: "t1", command: `/bin/zsh -lc '${command}'`, cwd: `${WS}/outputs`, status: "completed", exitCode: 0, durationMs: 1300, aggregatedOutput: "", ...o })

const EN = "The user wants a brief analysis plan, no execution. But I need to look at the data first (read-only allowed). Both input and output dirs are empty. So no data provided yet. I should tell the user and ask for data / key questions. Do not fabricate results."
const LONG = Array.from({ length: 60 }, (_, i) => `row ${String(i + 1).padStart(3, "0")}  ${(Math.sin(i) * 100).toFixed(4)}  ${(Math.cos(i) * 100).toFixed(4)}`).join("\n")
const MD = "## 结果概览\n\n基准回归里处理变量的系数为 **0.123**，单期成本约 $100/人，标准误按城市聚类。平均处理效应定义为 $ATT = \\frac{1}{N_1}\\sum (Y_{i1} - Y_{i0})$。\n\n$$Y_{it} = \\alpha_i + \\lambda_t + \\beta D_{it} + \\varepsilon_{it}$$\n\n| 变量 | 系数 | 标准误 |\n|---|---:|---:|\n| treat | 0.123 | 0.050 |\n| size | 0.020 | 0.010 |\n\n- 样本 9545，城市 280 个\n- 固定效应：城市、年份\n\n```python\nm = pf.feols('y ~ treat + size | city + year', data=df, vcov={'CRV1': 'city'})\n```\n\n行内 `save_result(m)` 与一段较长的说明文字，用来检查换行、行距和代码块在窄屏下的表现，不应出现横向滚动条。"
const galleryTelemetry: TurnTelemetry = {
  turnId: "t1",
  phase: "ended",
  elapsedMs: 1420,
  activeMs: 1420,
  waitingMs: 0,
  inputTokens: 320,
  outputTokens: 48,
  totalTokens: 368,
  cachedInputTokens: 0,
  source: "provider_reported",
}

const result = (o: Partial<SavedResult["summary"]> = {}, extra: Partial<SavedResult> = {}): SavedResult => ({ id: id(), threadId: "g", turnId: "t1", path: "res/m1.json", modifiedAt: 1, ...extra,
  summary: { label: "基准", library: "pyfixest", modelClass: "Feols", dependent: "y", vcovType: "CRV1", nobs: 9545, clusters: { variables: ["city"], counts: { city: 280 } }, fixedEffects: ["city", "year"], termCount: 2,
    terms: [{ name: "treat", estimate: 0.123, stdError: 0.05, p: 0.01 }, { name: "size", estimate: 0.02, stdError: 0.01, p: 0.04 }], ...o } as SavedResult["summary"] })
const manyTerms = Array.from({ length: 12 }, (_, i) => ({ name: `control_${i + 1}`, estimate: (i - 6) / 10, stdError: 0.05, p: i % 4 === 0 ? null : 0.1 + i / 40 }))

const compareModels: SavedResult[] = [
  result({ label: "基准 FE", vcovType: "CRV1", nobs: 9545 }, { path: "res/m1.json", modifiedAt: 1 }),
  result({ label: "稳健标准误", vcovType: "HC1", nobs: 9545, terms: [{ name: "treat", estimate: 0.128, stdError: 0.041, p: 0.0018 }, { name: "size", estimate: 0.019, stdError: 0.009, p: 0.035 }] }, { path: "res/m2.json", modifiedAt: 2 }),
]

const coefPlotTerms = [
  { name: "政策处理效应_长中文变量名", est: 0.185, se: 0.045, lo: 0.185 - 1.96 * 0.045, hi: 0.185 + 1.96 * 0.045 },
  { name: "企业规模对数", est: -0.062, se: 0.021, lo: -0.062 - 1.96 * 0.021, hi: -0.062 + 1.96 * 0.021 },
  { name: "极小系数项", est: -1.25e-5, se: 3.1e-6, lo: -1.25e-5 - 1.96 * 3.1e-6, hi: -1.25e-5 + 1.96 * 3.1e-6 },
]

const specCurveExample: SpecCurveResult = {
  schema: "killstata_spec_curve",
  version: 1,
  inputName: "did.xlsx",
  y: "y",
  treatment: "treat",
  specSha256: "e".repeat(64),
  generatedAt: 1700000000000,
  summary: { totalSpecs: 6, convergedSpecs: 6, medianEstimate: 0.124, minEstimate: 0.095, maxEstimate: 0.152, shareSameSign: 1, shareSignificant05: 1, baselineEstimate: 0.123 },
  points: [
    { id: "s1", label: "OLS · 无 FE", estimate: 0.095, stdError: 0.042, ciLow: 0.013, ciHigh: 0.177, pValue: 0.024, nobs: 9545, r2: 0.31, isBaseline: false, dimensions: { fe: [], cluster: null, winsor: 0, subsample: null, estimator: "ols" }, status: "ok" },
    { id: "s2", label: "FE · 缩尾 2.5%", estimate: 0.112, stdError: 0.047, ciLow: 0.02, ciHigh: 0.204, pValue: 0.017, nobs: 9545, r2: 0.62, isBaseline: false, dimensions: { fe: ["city", "year"], cluster: "city", winsor: 0.025, subsample: null, estimator: "feols" }, status: "ok" },
    { id: "s3", label: "基准 · 双向 FE", estimate: 0.123, stdError: 0.048, ciLow: 0.029, ciHigh: 0.217, pValue: 0.011, nobs: 9545, r2: 0.64, isBaseline: true, dimensions: { fe: ["city", "year"], cluster: "city", winsor: 0, subsample: null, estimator: "feols" }, status: "ok" },
    { id: "s4", label: "FE · 缩尾 1%", estimate: 0.125, stdError: 0.046, ciLow: 0.035, ciHigh: 0.215, pValue: 0.007, nobs: 9545, r2: 0.64, isBaseline: false, dimensions: { fe: ["city", "year"], cluster: "city", winsor: 0.01, subsample: null, estimator: "feols" }, status: "ok" },
    { id: "s5", label: "FE · 稳健标准误", estimate: 0.138, stdError: 0.039, ciLow: 0.062, ciHigh: 0.214, pValue: 0.0004, nobs: 9545, r2: 0.64, isBaseline: false, dimensions: { fe: ["city", "year"], cluster: null, winsor: 0, subsample: null, estimator: "feols" }, status: "ok" },
    { id: "s6", label: "FE · 平衡面板", estimate: 0.152, stdError: 0.051, ciLow: 0.052, ciHigh: 0.252, pValue: 0.003, nobs: 8820, r2: 0.66, isBaseline: false, dimensions: { fe: ["city", "year"], cluster: "city", winsor: 0.01, subsample: "平衡面板", estimator: "feols" }, status: "ok" },
  ],
}

const dataEditorAuditExample: DataEditorAuditReport = {
  schema: "killstata_data_editor_audit",
  version: 1,
  deliveryId: "g-deliv-1",
  overallStatus: "warn",
  passedCount: 5,
  warnCount: 1,
  failCount: 0,
  totalCount: 6,
  generatedAt: 1700000000000,
  checks: [
    { id: "numeric_provenance", title: "数值溯源", status: "pass", detail: "主结果表全部估计值均来自结构化结果文件，无手填数值。" },
    { id: "sample_flow_conservation", title: "样本守恒", status: "pass", detail: "原始 9,545 行 → 最终估计样本 9,545 行，各步删样账目完整。" },
    { id: "reproducibility_ast", title: "复现与脚本审计", status: "pass", detail: "无网干净目录重放 100% 逐字节一致，静态审计无外联或硬编码。" },
    { id: "credibility_verification", title: "独立复算核验", status: "pass", detail: "跨库独立复算系数与标准误一致。" },
    { id: "method_diagnostics", title: "方法诊断", status: "warn", detail: "已通过平行趋势检验，建议补充安慰剂检验。" },
    { id: "environment_and_clusters", title: "环境与聚类自由度", status: "pass", detail: "已锁定 19 项核心库版本；城市聚类数 280 满足大样本渐近条件。" },
  ],
}

// 仅供状态画廊的合成数据；纯视图不请求画像接口或模型。
function profileExample(sample = false): Extract<DataProfileResponse, { status: "ready" }> {
  const n = sample ? 10 : 48, empty = { total: 0, included: 0, omitted: 0, truncated: 0 }
  const codeDiag = { scope: "full_read" as const, naMarkers: 0, textNumbers: 0, trimmedWhitespace: 2, numericCellsAsText: 0, precisionPreservedAsText: null, unparsed: null, labels: null }
  const cleanDiag = { scope: "full_read" as const, naMarkers: 0, textNumbers: 0, trimmedWhitespace: 0, numericCellsAsText: 0, precisionPreservedAsText: null, unparsed: null, labels: null }
  const code: DataProfileColumn = { index: 0, name: "观测代码（用于检查窄屏长列名和键盘展开，仅合成展示）", pandasDtype: "string", logicalType: "text", observed: n, missing: 0, nonFinite: 0, uniqueNonMissing: n, constant: false, leadingZeroRetainedCount: 0, readDiagnostics: codeDiag, numeric: null,
    topValues: Array.from({ length: 5 }, (_, i) => ({ type: "text", value: "R" + String((sample ? Math.floor(i * 47 / 9) : i) + 1).padStart(3, "0"), truncated: false, count: 1 })) }
  const amount: DataProfileColumn = { ...code, index: 1, name: "合成数值", pandasDtype: "Float64", logicalType: "numeric", uniqueNonMissing: 1, constant: true, readDiagnostics: cleanDiag,
    numeric: { arithmetic: "float64", n, min: .125, q25: .125, median: .125, q75: .125, max: .125, mean: .125, std: 0 }, topValues: [{ type: "number", value: .125, truncated: false, count: n }] }
  const profile = { schema: "killstata_data_profile" as const, version: 2 as const, inputSHA256: "a".repeat(64), readSpecHash: "b".repeat(64), effectiveReadSpec: { format: "csv", headerRows: 1, footerRows: 0, naMarkers: ["", "NA"] }, calculator: { version: "2.0.0", engineVersion: "画廊示例", pythonVersion: "画廊示例", libraries: {}, policy: {} },
    evidence: { computation: "owned_reader_call" as const, sourceAuthentication: "unverified" as const }, table: { rows: 48, columns: 2, droppedEmptyRows: 0 },
    scope: { kind: sample ? "sample" as const : "full" as const, populationRows: 48, observedRows: n, strategy: sample ? "evenly_spaced_v1" as const : "all" as const, positionsSha256: "d".repeat(64) }, columns: [code, amount],
    keyCandidates: [{ columns: [code.name], origin: "name_candidate" as const, nullKeyRows: 0, duplicateRows: 0, duplicateExcessRows: 0, distinctNonNullKeys: n, observedUnique: true, fullTableUnique: sample ? null : true, examples: [] }], timeCoverage: [], suspicions: [],
    readDiagnostics: { scope: "full_read" as const, confirmedByUser: false, fullReadRows: 48, warnings: [], warningSummary: empty, warningOmissionReason: null } }
  return { schema: "killstata_data_profile_response", version: 1, status: "ready", jobId: "gallery-profile", binding: { workspaceId: "gallery", inputName: "合成面板.csv", inputSHA256: profile.inputSHA256, confirmationSHA256: null, calculatorFingerprint: "c".repeat(64), readSpecHash: profile.readSpecHash }, profile }
}

function dictionaryExample(): Extract<DataDictionaryResponse, { status: "ready" }> {
  const binding = { workspaceId: "gallery", inputName: "合成面板.csv", inputSHA256: "a".repeat(64), readSpecHash: "b".repeat(64), columns: ["const_treat", "unit_id", "year", "y"] }
  return {
    schema: "killstata_data_dictionary_response",
    version: 1,
    workspaceId: "gallery",
    inputName: "合成面板.csv",
    jobId: "gallery-dict",
    status: "ready",
    binding,
    dictionary: {
      schema: "killstata_data_dictionary",
      version: 1,
      binding,
      revision: 2,
      source: "user",
      columns: [
        { name: "const_treat", meaning: "政策处理分组", unit: "虚拟变量", observationUnit: null, timeBasis: null, roles: ["treatment"] },
        { name: "unit_id", meaning: "企业统一编号", unit: null, observationUnit: "企业", timeBasis: null, roles: ["entity_key"] },
        { name: "year", meaning: null, unit: null, observationUnit: null, timeBasis: null, roles: [] },
        { name: "y", meaning: null, unit: null, observationUnit: null, timeBasis: null, roles: [] },
      ],
      relations: [],
      digest: "e".repeat(64),
    },
    consistencyIssues: [
      { code: "role_constant_column", severity: "error", column: "const_treat", message: "列 const_treat 被标为处理变量，但在样本中为常量。", evidence: "uniqueNonMissing=1" },
      { code: "role_key_invalid", severity: "warn", column: "unit_id", message: "列 unit_id 标为实体键，但在当前表内存在重复值（面板表需结合时间列）。", evidence: "duplicateRows=4" },
    ],
    suggestions: [
      {
        source: "suggested",
        column: "year",
        logicalType: "numeric",
        values: { meaning: "统计年份", timeBasis: "年度", roles: ["time"] },
        origin: { workspaceId: "ws-prev", workspaceName: "历年面板主项目", inputName: "panel_2015_2022.csv", revision: 3, digest: "f".repeat(64) },
      },
    ],
  }
}

const blockedGateExample: DataQualityGateSummary = {
  schema: "killstata_data_quality_gate",
  version: 1,
  status: "blocked",
  blocked: true,
  acknowledged: false,
  sourceRows: 120,
  finalRows: 48,
  effectiveRows: 44,
  lossFraction: 0.633,
  threshold: 0.3,
  declaredKeys: ["unit_id", "year"],
  checks: [
    { code: "key_uniqueness", status: "blocked", message: "主键存在重复观测，已阻断固定估计。", details: { duplicateRows: 4 } },
    { code: "excessive_sample_loss", status: "warning", message: "样本流失比例超过阈值，请核对筛选条件。", details: { lossFraction: 0.633 } },
  ],
  warnings: ["样本流失比例超过阈值，请核对筛选条件。"],
  blockers: ["主键存在重复观测，已阻断固定估计。"],
}

const passedGateExample: DataQualityGateSummary = {
  schema: "killstata_data_quality_gate",
  version: 1,
  status: "passed",
  blocked: false,
  acknowledged: false,
  sourceRows: 200,
  finalRows: 196,
  effectiveRows: 196,
  lossFraction: 0.02,
  threshold: 0.3,
  declaredKeys: ["firm", "year"],
  checks: [
    { code: "non_zero_sample", status: "passed", message: "有效样本 196 行，满足最小样本要求。", details: {} },
    { code: "key_uniqueness", status: "passed", message: "主键组合无重复行。", details: {} },
  ],
  warnings: [],
  blockers: [],
}

const validatorsExample: PendingValidator[] = [
  { id: "v-gate", kind: "data_quality_gate", label: "质量门禁未通过", status: "failed", detail: "应被审计卡去重过滤" },
  { id: "v-diag", kind: "method_diagnostic", label: "必做诊断未完成", status: "failed", detail: "双重差分主规格尚未附带平行趋势检验" },
  { id: "v-repro", kind: "reproduction", label: "交付复现待核对", status: "warning", detail: "请检查重跑输出中的随机种子差异" },
]

function deliveryExample(mismatch = false): Delivery {
  return {
    id: mismatch ? "del-mismatch" : "del-repro",
    threadId: "g",
    title: mismatch ? "稳健性回归（复现不一致示例）" : "基准回归交付（合成演示）",
    summary: mismatch ? "入口脚本包含时间随机数，干净目录重跑与原输出字节不一致。" : "双向固定效应基准回归，包含结果表、图表与复现脚本。",
    createdAt: 1700000000000,
    verification: "unverified",
    provenance: mismatch ? "script_reproduced" : "managed",
    credibilityTier: mismatch ? "L3" : "L1",
    credibilityLabel: mismatch ? "前沿手写代码 · 已通过重放与数值健全性自检 · 建议人工复核算法实现" : "跨实现核验级 · NumPy/SciPy 独立复算一致",
    entrypoint: "run.py",
    inputs: [{ path: "panel.csv", size: 4096, sha256: "a".repeat(64) }],
    files: [
      { path: "table.csv", size: 1280, sha256: "b".repeat(64), role: "result" },
      { path: "fig1.png", size: 24576, sha256: "c".repeat(64), role: "result" },
      { path: "fig2.png", size: 18432, sha256: "d".repeat(64), role: "result" },
      { path: "fig3.png", size: 16384, sha256: "e".repeat(64), role: "result" },
      { path: "run.py", size: 960, sha256: "f".repeat(64), role: "code" },
    ],
    reproduction: mismatch
      ? {
          status: "mismatch",
          reason: "重跑产物 table.csv 与交付快照字节不一致。",
          entrypoint: "run.py",
          exitCode: 0,
          durationMs: 920,
          stderrTail: `Warning in ${WS}/outputs/run.py:12: non-deterministic timestamp written`,
          files: [{ path: "table.csv", result: "mismatch" }],
          note: "仅说明入口脚本在干净目录重跑后得到了不同的文件，不说明研究结论成立。",
        }
      : {
          status: "reproduced",
          reason: "入口脚本在干净目录重跑后，所有交付文件字节完全一致。",
          entrypoint: "run.py",
          exitCode: 0,
          durationMs: 1120,
          files: [{ path: "table.csv", result: "match" }, { path: "fig1.png", result: "match" }],
          note: "仅说明入口脚本在干净目录重跑后得到了相同的文件，不说明研究结论成立。",
        },
    ledger: mismatch
      ? undefined
      : {
          estimation: true,
          decisions: [
            { id: "d1", threadId: "g", kind: "missing_handling", content: "删除缺失值", basis: "常见做法", decidedBy: "model_default", at: 1 },
          ],
          method: {
            kind: "did",
            label: "双重差分",
            implementation: "library",
            library: "pyfixest.feols",
            diagnostics: [{ name: "pretrend", required: true, present: false, note: "缺少事前趋势检验" }],
            strictness: "flag",
          },
          dataChecks: {
            merges: [],
            variables: [{ column: "assets", unit: "元", rows: 200, missing: 0, magnitudeSpread: 5 }],
            periods: [],
          },
          checks: [],
        },
    environment: { harnessVersion: "a1b2c3d4e5f6" },
  }
}

function deliveryWithCaveatExample(): Delivery {
  const base = deliveryExample(false)
  return {
    ...base,
    id: "del-caveat",
    title: "事件研究回归（含识别假设警报示例）",
    ledger: {
      ...base.ledger!,
      identificationCaveats: [
        {
          code: "pretrend_rejected",
          severity: "high",
          diagnostic: "pretrend",
          file: "pretrend.json",
          metric: "pretrend_wald.p_value",
          value: 0.004,
          threshold: "p < 0.05",
          message: "平行趋势联合检验未通过（pretrend_wald.p_value = 0.004 < 0.05），政策前已存在显著趋势差异",
        },
      ],
    },
  }
}

const specQuestion: Interaction = {
  id: id(),
  threadId: "g",
  turnId: "t1",
  kind: "question",
  questions: [{
    id: "spec",
    header: "确认主规格",
    question: "请确认这次要估计的主规格。",
    isOther: true,
    options: [
      { label: "确认，按此规格执行", description: "按这张卡估计和交付" },
      { label: "需要修改", description: "在下面写明要改什么" },
    ],
    card: {
      title: "主规格卡",
      rows: [
        { label: "被解释变量", value: "y" },
        { label: "核心解释变量", value: '["treat"]' },
        { label: "控制变量", value: '["size", "age"]' },
        { label: "样本范围", value: "2015-2022 年规模以上工业企业平衡面板" },
        { label: "固定效应", value: '["firm_id", "year"]' },
        { label: "推断方式", value: "企业层面聚类稳健标准误（聚类：[\"firm_id\"]）" },
        { label: "识别假设", value: "多期交错双重差分平行趋势与无预期效应" },
        { label: "目标估计量", value: "ATT" },
        { label: "⚠️ 高样本流失预警", value: "清洗/筛选后样本流失达 36.2%（1000 → 638 行），超过 30% 阈值。" },
      ],
    },
  }],
}

const packageQuestion: Interaction = {
  id: id(),
  threadId: "g",
  turnId: "t1",
  kind: "question",
  questions: [{
    id: "approve_packages",
    header: "安装 Python 扩展包",
    question: "以下扩展包将通过二进制 wheel 安装到当前工作区隔离目录 pydeps/：",
    isOther: false,
    options: [
      { label: "批准安装", description: "仅以 wheel 方式安装到工作区隔离目录" },
      { label: "拒绝安装", description: "不下载、不安装任何外部依赖" },
    ],
    card: {
      title: "Python 扩展包安装申请",
      rows: [
        { label: "目标包", value: "stat_addon==0.9.0, linearmodels==6.0" },
        { label: "软件源", value: "PyPI / 清华 TUNA" },
        { label: "隔离方式", value: "--only-binary=:all: → 工作区扩展目录" },
      ],
    },
  }],
}

const dynamicHarnessExample: DynamicHarnessSnapshot = {
  schema: "killstata_dynamic_harness",
  version: 1,
  workspaceId: "gallery",
  threadId: "g",
  workflowStage: "estimation",
  contextStage: "modeling_diagnostics",
  profile: "free",
  shellAllowed: true,
  grantsExecution: false,
  skills: ["did", "panel-fe", "research-workflow"],
  basis: ["staggered_treatment", "few_clusters"],
  rationale: "检测到多期交错处理与企业面板，已自动挂载交错 DID 与平行趋势校验路由。",
  prunedSections: ["raw_preview_rows", "reference_full_text"],
  injectedSections: ["main_spec", "results_summary"],
  tokenBudget: {
    targetMinTokens: 300000,
    targetMaxTokens: 800000,
    estimatedContextTokens: 4200,
    prunedBytes: 18400,
    totalPromptChars: 16800,
    withinHealthyWindow: true,
  },
  pendingValidators: [
    { id: "v-staggered", kind: "method_diagnostic", label: "交错 DID 负权重与异质性稳健核验", status: "warning", detail: "建议补充 Sun & Abraham 或 Callaway & Sant'Anna 估计对照" },
  ],
  activeRecipes: [
    {
      packageId: "recipe-csmar-did",
      name: "CSMAR 面板清洗与基准 DID 配方",
      contentHash: "a".repeat(64),
      tags: ["did", "cleaning"],
      parameterOverrides: { start_year: 2015 },
      grantsExecution: false,
    },
  ],
  triggeredSignals: ["trait:staggered_treatment", "trait:few_clusters"],
}

const q = (over: Partial<Interaction> = {}): Interaction => ({ id: id(), threadId: "g", turnId: "t1", kind: "question", questions: [{ id: "q1", header: "处理分配", question: "两种学习方法是随机分配的，还是学生/班级自选的？", isOther: true,
  options: [{ label: "随机分配（推荐）", description: "可直接比较组间差异，因果解释最强。" }, { label: "自行选择", description: "存在自选择，需要倾向得分匹配或工具变量。" }, { label: "按班级整群分配", description: "处理发生在班级层面，需整群随机设计。" }] }], ...over } as Interaction)

function Block({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="space-y-2 border-t border-line pt-4">
      <h2 className="text-[13px] font-semibold">{title}{note ? <span className="ml-2 font-normal text-mute">{note}</span> : null}</h2>
      <div className="space-y-3">{children}</div>
    </section>
  )
}

const arFExample = (bounds: [number | null, number | null][]): ArFResult => ({ schema: "killstata_ar_f_result", version: 1, nobs: 1000, alpha: .05, dfn: 1, dfd: 997,
  confidenceSet: { intervals: bounds.map(([lower, upper]) => ({ lower, upper, lowerClosed: lower !== null, upperClosed: upper !== null })) } })

function diagnosticsExample(missing = false, structured = false): DiagnosticsData {
  const versions: DiagnosticsData["versions"] = { productDigest: missing ? null : "a".repeat(64), instructionSource: missing ? "unknown" : "new_thread", modelBinding: missing ? "unknown" : "recorded", historicalRuntime: "unknown" }
  const coverage = Object.fromEntries(["outcomes", "usage", "instructions", "answers", "modelBinding"].map(name => [name, { status: missing ? "missing" : name === "outcomes" ? "partial" : "complete", records: missing ? null : 1, invalidRows: 0, omitted: missing ? null : 0 }])) as DiagnosticsData["coverage"]
  const empty = { input: null, output: null, total: null, cachedInput: null }, observed: DiagnosticsData["observed"] = { outcomeRecords: missing ? null : { turn_completed: 1, turn_halted: 0, delivery_created: 0, delivery_refused: 2 }, outcomeCounting: "record_rows", turn: null,
    usage: { source: missing ? "unknown" : "provider_snapshot", turn: empty, cumulative: missing ? empty : { input: 100, output: 20, total: 120, cachedInput: null }, recordedComplete: missing ? null : false, rawRequestsVerified: false, knownRequests: null, unknownRequests: null, pendingRequests: null },
    answers: null, cpuMs: null, modelMs: null, networkMs: null, repeatedReads: null, apiUsageErrors: null, repairs: null }
  if (structured) observed.observations = { coverage: "partial", counting: "unique_observed_events", uniqueEvents: 8, duplicateRows: 2, conflicts: 0, invalidRows: 0,
    counts: { questions: 1, answersReceived: 1, localApprovals: 1, localRefusals: 0, gatewayTools: 1, gatewayToolFailures: 0, commands: 1, failedCommands: 0, cancelRequested: 1, cancelAcknowledged: 1, cancelCompleted: null, upstreamObserved: 1, upstreamAttempts: 1, upstreamKnown: 0, upstreamUnknown: 1, apiParameterRejects: 1, trustedStateReads: 2, repeatedTrustedStateReads: 1, upstreamOutputLimits: 1 },
    commandDurationMs: null, upstreamElapsedMs: null, reportedTokens: null, versions: { instructions: "recorded", runtime: "server_reported", routing: "recorded" } }
  const candidateCauses: DiagnosticsData["candidateCauses"] = [{ code: "incomplete_records", evidenceLevel: "candidate" }]
  return { schema: "killstata_diagnostics", version: 1, ruleVersion: "s11-a@1", scope: { workspaceId: "11111111-1111-4111-8111-111111111111", threadId: "22222222-2222-4222-8222-222222222222", turnId: null }, snapshotId: "b".repeat(64), versions, coverage, observed, candidateCauses, reproducedEvidence: [],
    exportPreview: { schema: "killstata_diagnostics_export", version: 1, ruleVersion: "s11-a@1", selection: "thread", modelAlias: missing ? null : "model-1", versions, coverage, observed, candidateCauses, reproducedEvidence: [], environment: { context: "current_gateway", platform: "darwin", arch: "arm64", bunVersion: "1.3.14" } } }
}

export default function Gallery() {
  return (
    <main aria-label="状态画廊" className="mx-auto w-full max-w-3xl space-y-6 bg-bg px-4 py-6 text-ink">
      <h1 className="text-lg font-semibold">状态画廊 <span className="text-[13px] font-normal text-mute">开发工具：每个部件的每种状态</span></h1>

      <Block title="用户与回答">
        <ItemView item={user("检查这份数据的面板结构和缺失情况")} />
        <ItemView item={user("补充：主角改成一只狗。", { steer: true })} />
        <ItemView item={say(MD)} telemetry={galleryTelemetry} />
        <ItemView item={say("正在写回答，这一句还没有写完")} live />
        <ItemView item={{ id: id(), type: "contextCompaction", turnId: "t1" }} />
        <ThinkingLine />
      </Block>

      <Block title="过程步骤" note="进行中 / 已完成 / 失败 / 长输出 / 英文思考">
        <StepGroup live items={[run("ls -la"), think("**Looking at the data**\nFirst I check the panel structure.\n\n**Planning the regression**\nThen estimate two-way fixed effects and cluster by cit")]} />
        <StepGroup live={false} items={[think("**Check the inputs first**\nThe inputs folder is empty, so there is no data to analyse yet."), run("ls -la"), run("cat notes.txt"), run("python describe.py"), run("python fit.py"), run("mkdir out"), run("echo done")]} />
        <StepGroup live items={[run("ls -la", { aggregatedOutput: "total 0\ndrwx------  2 user  staff  64 .\n" }), think(EN), run(`python ${WS}/outputs/run.py`, { status: "inProgress", durationMs: undefined })]} />
        <StepGroup live={false} items={[think(EN), run(`ls -la ${WS}/inputs ${WS}/outputs`, { aggregatedOutput: "total 0\ndrwx------  2 user  staff  64 .\ndrwx------ 10 user  staff 320 ..\n" }), run(`cat "/private${WS}/codex-home/skills/research-workflow/SKILL.md"`, { aggregatedOutput: "---\nname: research-workflow\n---\n# 研究流程\n" })]} />
        <StepGroup live={false} items={[run("echo hello-ux", { aggregatedOutput: "hello-ux\n" }), run("cat 不存在的文件.txt", { status: "failed", exitCode: 1, aggregatedOutput: "cat: 不存在的文件.txt: No such file or directory\n" })]} />
        <StepGroup live={false} items={[run("python describe.py", { durationMs: 8200, aggregatedOutput: LONG })]} />
        <StepGroup live={false} items={[run(`python -c "import pyfixest"`, { status: "failed", exitCode: 1, aggregatedOutput: `Traceback (most recent call last):\n  File "${WS}/outputs/run.py", line 3, in <module>\n    import pyfixest\n  File "/Users/user/.killstata-harness/runtime/venv/lib/python3.12/site-packages/pyfixest/__init__.py", line 1\nImportError: boom\n` })]} />
      </Block>

      <Block title="提问与审批" note="模型提问 / 主规格卡 / 扩展包审批 / 命令与权限审批">
        <InteractionCard i={q()} />
        <InteractionCard i={q({ questions: [{ id: "a", header: "确认", question: "要按省份聚类吗？", isOther: false, options: [{ label: "是", description: "" }, { label: "否", description: "" }] }, { id: "b", header: "样本", question: "是否剔除缺失值超过 30% 的城市？", isOther: true, options: [] }] } as any)} />
        <InteractionCard i={specQuestion} />
        <InteractionCard i={packageQuestion} />
        <InteractionCard i={{ id: id(), threadId: "g", turnId: "t1", kind: "command", command: "python run.py", cwd: `${WS}/outputs`, reason: "需要在沙箱外读取数据库", network: false }} />
        <InteractionCard i={{ id: id(), threadId: "g", turnId: "t1", kind: "command", command: "pip download pyfixest", reason: "安装依赖需要联网", network: true }} />
        <InteractionCard i={{ id: id(), threadId: "g", turnId: "t1", kind: "permissions", reason: "申请额外只读目录访问权限", detail: JSON.stringify({ readDirs: [`${WS}/inputs`], network: false }) }} />
        <InteractionCard i={{ id: id(), threadId: "g", turnId: "t1", kind: "fileChange", reason: "需要修改 run.py" }} />
        <DecisionLine question="两种学习方法是随机分配的吗？" answer="随机分配（推荐）" />
        <DecisionCard decisions={[
          { batchId: "g-batch", header: "识别策略", question: "基准回归优先采用哪种设定？", answer: "双向固定效应（TWFE）", options: [{ label: "双向固定效应（TWFE）", description: "控制个体与年份固定效应，按城市聚类" }, { label: "交错 DID 稳健估计", description: "避免多期处理异质性负权重偏差" }], at: 0 },
          { batchId: "g-batch", header: "样本范围", question: "是否剔除缺失率超过 30% 的城市？", answer: "保留全样本并在稳健性中对比", options: [{ label: "直接剔除", description: "构建严格平衡面板" }, { label: "保留全样本并在稳健性中对比", description: "同时报告删样前后差异" }], at: 0 },
        ]} />
      </Block>

      <Block title="方案" note="最新（可执行）/ 已过期（只读）">
        <ItemView latest item={{ id: id(), type: "plan", turnId: "t1", text: "## 分析方案\n\n1. 检查数据结构与缺失\n2. 主规格：OLS，处理变量为是否使用新方法\n3. 稳健性：更换聚类层级" }} />
        <ItemView item={{ id: id(), type: "plan", turnId: "t0", text: "## 旧方案\n\n已经被后面的回合取代。" }} />
      </Block>

      <Block title="模型结果卡" note="系数很多 / 空值">
        <ResultCard r={result()} />
        <ResultCard r={result({ termCount: 12, terms: manyTerms as any, label: "加控制变量" }, { path: "res/m2.json" })} />
        <ResultCard r={result({ vcovType: null, nobs: null, clusters: { variables: [], counts: {} }, fixedEffects: [], dependent: null, label: "", terms: [{ name: "x", estimate: 1e-7, stdError: null, p: null }], termCount: 1 } as any, { path: "res/raw_output.json" })} />
      </Block>

      <Block title="结果对比与系数图" note="三线表 + 95% CI 系数图（中日韩/负值/科学计数）">
        <ResultsCompare results={compareModels} />
        <div className="rounded-xl border border-line bg-card p-3 shadow-card">
          <CoefPlot terms={coefPlotTerms} label="政策异质性估计" totalPlottable={8} />
        </div>
        <SpecCurvePanel initialResult={specCurveExample} staticView />
        <DataEditorAuditCard workspaceId="gallery" deliveryId="g-deliv-1" initialReport={dataEditorAuditExample} staticView defaultOpen />
      </Block>

      <Block title="提示与标记" note="警告 / 重试中 / 余额不足 / 断网恢复 / 失败 / 未交付 / 已停止">
        <NoticeBar level="warning" message="模型服务暂时没有响应，正在自动重试（1/5）" retrying onClose={() => {}} />
        <NoticeBar
          level="error"
          message="DeepSeek 账户余额不足。"
          meta={{ category: "insufficient_balance", title: "DeepSeek 账户余额不足", detail: "当前模型服务额度已用尽，请切换其他可用模型，或前往模型设置更换密钥。", providerId: "deepseek", providerName: "DeepSeek", retryable: false }}
          action={{ label: "切换模型", run: () => {} }}
          secondaryAction={{ label: "模型设置", run: () => {} }}
          onClose={() => {}}
        />
        <NoticeBar
          level="error"
          message="无法连接模型服务。"
          meta={{ category: "network_unreachable", title: "无法连接模型服务（网络或代理异常）", detail: "本机数据与已有结果安全保留。请检查网络连接或代理设置，联网恢复后点“重试”或切换本地模型。", retryable: true }}
          networkRestored
          action={{ label: "重试", run: () => {} }}
          secondaryAction={{ label: "切换模型", run: () => {} }}
          onClose={() => {}}
        />
        <NoticeBar level="error" message="模型服务出错，自动重试后仍然失败。可以稍后点“重试”，或在模型设置里测试连接。" action={{ label: "重试", run: () => {} }} onClose={() => {}} />
        <NoticeBar level="error" message="模型密钥无效或已过期（401），请在模型设置里更新。" action={{ label: "更新密钥", run: () => {} }} onClose={() => {}} />
        <AgnesFreeGuideBanner onGoConfigure={() => {}} onDismiss={() => {}} />
        <UndeliveredNote />
        <StoppedMark />
      </Block>

      <Block title="数据画像" note="全量 / 抽样 / 生成中 / 待确认 / 失败">
        <DataProfileView state={{ kind: "ready", response: profileExample() }} onConfirm={() => {}} />
        <DataProfileView state={{ kind: "ready", response: profileExample(true) }} />
        <DataProfileView state={{ kind: "pending" }} />
        <DataProfileView state={{ kind: "needs_confirmation" }} onConfirm={() => {}} />
        <DataProfileView state={{ kind: "failed", message: "数据或读取方式已经变化，请重新生成画像。" }} onRetry={() => {}} />
        <DataProfileView state={{ kind: "unsupported" }} />
      </Block>

      <Block title="数据字典" note="一致性警告（严重 + 提示）+ 跨研究历史建议">
        <DataDictionary workspaceId="gallery" inputName="合成面板.csv" active={false} initialResponse={dictionaryExample()} defaultOpen />
      </Block>

      <Block title="交付卡片" note="已复现含异常告警 / 识别假设警报 / 复现不一致与路径脱敏；静态零请求">
        <DeliverySummaryCard delivery={deliveryWithCaveatExample()} />
        <DeliveryPanelCard ws="gallery" d={deliveryExample(false)} staticView />
        <DeliveryPanelCard ws="gallery" d={deliveryExample(true)} staticView />
      </Block>

      <Block title="研究体检与门禁" note="门禁阻断 + 待核验去重 / 门禁通过 / 自动方法校验">
        <WorkflowAuditCard gate={blockedGateExample} validators={validatorsExample} />
        <WorkflowAuditCard gate={passedGateExample} validators={[]} />
        <DynamicHarnessCard deliveries={[deliveryExample(false)]} snapshot={dynamicHarnessExample} />
      </Block>

      <Block title="AR-F置信集" note="过程声明 / 未核对来源 / 完整集合形态">
        <ArFResultView result={arFExample([[-3.389335720865065, .7322548454408885]])} />
        <ArFResultView result={arFExample([[null, -1], [2, null]])} />
        <ArFResultView result={arFExample([[null, null]])} />
        <ArFResultView result={arFExample([])} />
        <ArFResultView result={arFExample([[.5, .5]])} />
        <ArFResultView result={arFExample([[null, 1]])} />
        <ArFResultView result={arFExample([[1, null]])} />
      </Block>

      <Block title="排错日志视图" note="未读 / 读取中 / 观察事实与候选 / 缺覆盖 / 错误 / 导出预览 / 可去重观察；纯视图零请求">
        <DiagnosticsView title="运行排错日志" open />
        <DiagnosticsView title="本轮排错日志" open loading />
        <DiagnosticsView title="运行排错日志" open view={diagnosticsExample()} />
        <DiagnosticsView title="运行排错日志" open view={diagnosticsExample(true)} />
        <DiagnosticsView title="运行排错日志" open error="记录已变化，请重新读取后预览。" />
        <DiagnosticsView title="运行排错日志" open view={diagnosticsExample()} preview />
        <DiagnosticsView title="运行排错日志" open view={diagnosticsExample(false, true)} />
      </Block>

      <Block title="错误边界" note="分包加载失败兜底态（常规 / 紧凑）">
        <ErrorBoundary label="画布" initialError={new Error("chunk load failed")} />
        <ErrorBoundary label="图表精修" compact initialError={new Error("chunk load failed")} />
      </Block>

      <Block title="桌面壳与计算环境" note="Win/Mac 标题栏预览 + 画布拆窗/系统打开动作 + Python 双层复用与按需安装进度">
        <div className="overflow-hidden rounded-xl border border-line">
          <DesktopTitlebar previewPlatform="win32" previewUpdate={{ hasUpdate: true, currentVersion: "0.2.19", latestVersion: "0.2.20", releaseUrl: "https://github.com/dean-create/Kausal/releases", mode: "in_app" }} />
        </div>
        <div className="overflow-hidden rounded-xl border border-line">
          <DesktopTitlebar previewPlatform="darwin" />
        </div>
        <CanvasDetachedGalleryPreview />
        <CanvasDesktopActionsGalleryPreview />
        <DesktopStatusBarGalleryPreview />
        <QuickEntryGalleryPreview />
        <PythonRuntimeGalleryPreview />
        <EngineRecoveryBannerGalleryPreview />
        <SidebarFilesPanelGalleryPreview />
        <NetworkMirrorCardGalleryPreview />
        <StorageGovernanceCardGalleryPreview />
        <WorkbenchTabBarGalleryPreview />
        <VirtualDataGridGalleryPreview />
        <CodeAndDiffViewGalleryPreview />
      </Block>

      <GalleryStudio />
    </main>
  )
}
