// 新增高阶研究工作流部件的静态画廊预览（零网络请求、默认收起全屏弹窗防遮挡）。
import { useState } from "react"
import { CausalDagDrawer, type DagAnalysisResult } from "./components/CausalDagDrawer"
import { DeliveryDiffModal, type DeliveryDiffData } from "./components/DeliveryDiffModal"
import { LiveManuscriptPanel, type ManuscriptRefreshAudit } from "./components/LiveManuscriptPanel"
import { PdfReplicationPanel, type PdfExtractedTable, type PdfReplicationComparison } from "./components/PdfReplicationPanel"
import { PlotStudio, type PlotPoint } from "./components/PlotStudio"
import { RecipeCapsuleModal, type RecipeCapsuleData } from "./components/RecipeCapsuleModal"
import { RefereePanel, type RefereeReviewRecord } from "./components/RefereePanel"
import { StataMigratePanel, type StataMigrateAnalysis } from "./components/StataMigratePanel"

const PLOT_POINTS: PlotPoint[] = [
  { label: "t-3", period: -3, estimate: 0.004, se: 0.011 },
  { label: "t-2", period: -2, estimate: -0.002, se: 0.01 },
  { label: "t-1", period: -1, estimate: 0, se: 0, isRef: true },
  { label: "t0", period: 0, estimate: 0.028, se: 0.011 },
  { label: "t+1", period: 1, estimate: 0.042, se: 0.012 },
  { label: "t+2", period: 2, estimate: 0.051, se: 0.013 },
]

const MANUSCRIPT_AUDIT: ManuscriptRefreshAudit = {
  totalUpdated: 4,
  unchangedCount: 9,
  missingKeys: [],
  oldPackageSha256: "a1b2c3d4e5f60000",
  newPackageSha256: "f6e5d4c3b2a19999",
  hasSignFlip: false,
  hasSignificanceFlip: true,
  changes: [
    { key: "main.treat.coef_stars", label: "核心处理效应", oldValue: "0.042***", newValue: "0.039**", kind: "significance_flip", occurrences: 3 },
    { key: "main.nobs", label: "样本量", oldValue: "1,200", newValue: "1,184", kind: "numeric", occurrences: 1 },
  ],
}

const REFEREE_REVIEW: RefereeReviewRecord = {
  id: "ref-gallery-1",
  deliveryId: "d-1",
  blindMode: "same_model_isolated",
  providerName: "DeepSeek",
  model: "deepseek-chat",
  journal: "economic_research",
  comments: [
    {
      id: "c1",
      severity: "major",
      title: "建议补充交错处理异质性稳健估计",
      critique: "样本存在多期政策冲击，传统双向固定效应可能受负权重偏误影响。",
      evidenceRef: "基准表第 (1) 列",
      actionPrompt: "请补充交错双重差分群组时期平均处理效应估计，并与基准结果对比。",
    },
  ],
}

const DAG_ANALYSIS: DagAnalysisResult = {
  valid: true,
  roles: { treat: "treatment", y: "outcome", size: "confounder", collider_z: "collider" },
  warnings: [
    { code: "COLLIDER_BIAS", severity: "danger", nodeId: "collider_z", message: "collider_z 为碰撞因子，纳入控制会打开伪相关路径。" },
  ],
  currentControlsValid: false,
  openBiasPaths: [["treat", "collider_z", "y"]],
  minimalAdjustmentSets: [["size"]],
}

const STATA_ANALYSIS: StataMigrateAnalysis = {
  fileCount: 2,
  files: ["master.do", "01_reg.do"],
  macroCount: 3,
  dataReadCount: 1,
  dataWriteCount: 1,
  hasCycle: false,
  edges: [{ from: "master.do", to: "01_reg.do", kind: "do", line: 4 }],
  warnings: [{ severity: "medium", file: "01_reg.do", line: 12, command: "reghdfe", reason: "高维固定效应需显式对齐小样本自由度修正。", suggestion: "使用 pyfixest 并显式设置自由度参数。" }],
  pythonSkeleton: "# master.do -> 01_reg.do:12\nfit = pf.feols('y ~ treat + size | id + year', data=df, vcov={'CRV1': 'id'})",
  agentPrompt: "请将 master.do 迁移为可复现分析脚本。",
}

const PDF_TABLE: PdfExtractedTable = {
  id: "t2",
  title: "Table 2. Baseline Estimates",
  page: 12,
  columns: ["(1)", "(2)"],
  rows: [{ variable: "treat", cells: [{ text: "0.042***", estimate: 0.042, se: 0.011, stars: "***" }, { text: "0.039**", estimate: 0.039, se: 0.016, stars: "**" }] }],
  nobs: [1200, 1184],
}

const PDF_COMP: PdfReplicationComparison = {
  title: PDF_TABLE.title,
  columns: ["(1)", "(2)"],
  rows: [{
    variable: "treat",
    cells: [
      { status: "green", targetText: "0.042***", actualText: "0.042***", targetEstimate: 0.042, actualEstimate: 0.042, delta: 0 },
      { status: "yellow", targetText: "0.039**", actualText: "0.037**", targetEstimate: 0.039, actualEstimate: 0.037, delta: -0.002, note: "请核对聚类自由度" },
    ],
  }],
  nobsDiffs: [
    { columnIndex: 0, target: 1200, actual: 1200, matched: true },
    { columnIndex: 1, target: 1184, actual: 1180, matched: false },
  ],
  summary: { green: 1, yellow: 1, red: 0, missing: 0 },
}

const DIFF_DATA: DeliveryDiffData = {
  leftId: "d-1",
  rightId: "d-2",
  leftLabel: "基准估计",
  rightLabel: "稳健性估计",
  coefficients: [{ name: "treat", leftEstimate: 0.042, rightEstimate: 0.039, delta: -0.003, leftSe: 0.011, rightSe: 0.016, leftStars: "***", rightStars: "**", signFlip: false, significanceFlip: true, status: "changed" }],
  sample: {
    left: { initialRows: 1250, finalRows: 1200, dropRate: 0.04 },
    right: { initialRows: 1250, finalRows: 1184, dropRate: 0.0528 },
    initialDelta: 0,
    finalDelta: -16,
    dropRateDelta: 0.0128,
    rowFingerprintStatus: "unavailable_legacy",
    notice: "历史交付无行级指纹，仅对比样本流统计。",
  },
  script: { lines: [{ kind: "ctx", leftLine: 1, rightLine: 1, text: "df = pd.read_csv('../inputs/panel.csv')" }, { kind: "del", leftLine: 2, rightLine: null, text: "vcov = 'HC1'" }, { kind: "add", leftLine: null, rightLine: 2, text: "vcov = {'CRV1': 'id'}" }] },
}

const RECIPE: RecipeCapsuleData = {
  schema: "kausal_recipe_capsule",
  version: 1,
  title: "交错双重差分标准流程",
  methodKind: "did",
  steps: ["清洗样本并核对面板平衡性", "估计基准双向固定效应", "开展平行趋势与安慰剂检验"],
  diagnostics: ["平行趋势检验"],
  robustnessChecks: ["安慰剂检验"],
}

export function GalleryStudio() {
  const [diffOpen, setDiffOpen] = useState(false)
  const [recipeOpen, setRecipeOpen] = useState(false)
  return (
    <div className="space-y-8">
      <section className="space-y-2.5">
        <h2 className="text-sm font-semibold">图表精修室</h2>
        <PlotStudio points={PLOT_POINTS} initialTitle="事件研究动态效应" initialXLabel="相对期数" initialYLabel="估计系数" />
      </section>
      <section className="space-y-2.5">
        <h2 className="text-sm font-semibold">活论文草稿</h2>
        <LiveManuscriptPanel deliveryId="d-1" packageSha256="f6e5d4c3b2a19999" initialAudit={MANUSCRIPT_AUDIT} onExport={async () => {}} onRefresh={async () => MANUSCRIPT_AUDIT} />
      </section>
      <section className="space-y-2.5">
        <h2 className="text-sm font-semibold">匿名盲审面板</h2>
        <RefereePanel deliveryId="d-1" candidates={[{ providerId: "deepseek", providerName: "DeepSeek", model: "deepseek-chat", isCurrent: true }]} initialReview={REFEREE_REVIEW} onSimulate={async () => REFEREE_REVIEW} onFillPrompt={() => {}} />
      </section>
      <section className="space-y-2.5">
        <h2 className="text-sm font-semibold">因果图检查</h2>
        <CausalDagDrawer treatment="treat" outcome="y" initialVariables={["size", "collider_z"]} initialControls={["size", "collider_z"]} initialEdges={[{ from: "size", to: "treat", kind: "directed" }, { from: "size", to: "y", kind: "directed" }, { from: "treat", to: "collider_z", kind: "directed" }, { from: "y", to: "collider_z", kind: "directed" }]} initialAnalysis={DAG_ANALYSIS} defaultOpen onAnalyze={async () => DAG_ANALYSIS} />
      </section>
      <section className="space-y-2.5">
        <h2 className="text-sm font-semibold">Stata 迁徙与论文表复现</h2>
        <StataMigratePanel sourceLabel="示例目录" initialAnalysis={STATA_ANALYSIS} onAnalyze={async () => STATA_ANALYSIS} onFillPrompt={() => {}} />
        <PdfReplicationPanel pdfFiles={["paper.pdf"]} deliveries={[{ id: "d-1", label: "基准估计" }]} initialPdf="paper.pdf" initialTables={[PDF_TABLE]} initialComparison={PDF_COMP} onExtract={async () => ({ ok: true, tables: [PDF_TABLE] })} onCompare={async () => PDF_COMP} onFillPrompt={() => {}} />
      </section>
      <section className="flex flex-wrap gap-2">
        <button type="button" onClick={() => setDiffOpen(true)} className="rounded-lg border border-line bg-card px-3 py-1.5 text-xs font-medium text-ink hover:bg-hover">预览版本对比弹窗</button>
        <button type="button" onClick={() => setRecipeOpen(true)} className="rounded-lg border border-line bg-card px-3 py-1.5 text-xs font-medium text-ink hover:bg-hover">预览方法配方弹窗</button>
        <DeliveryDiffModal open={diffOpen} options={[{ id: "d-1", label: "基准估计" }, { id: "d-2", label: "稳健性估计" }]} leftId="d-1" rightId="d-2" onSelect={() => {}} data={DIFF_DATA} onClose={() => setDiffOpen(false)} />
        <RecipeCapsuleModal open={recipeOpen} mode="import" initialRecipe={RECIPE} onApply={async () => ""} onFillPrompt={() => {}} onClose={() => setRecipeOpen(false)} />
      </section>
    </div>
  )
}
