// 顶刊数据编辑预审器：针对已冻结交付确定性核验 6 项核心指标（数值溯源、样本守恒、重放审计、可信度、必做诊断、环境与聚类）。
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync } from "node:fs"
import type {
  DataEditorAuditCheck,
  DataEditorAuditReport,
  DataEditorAuditStatus,
  Delivery,
  IdentificationCaveat,
} from "../../../packages/contract/src"
import { listDeliveries, snapshotFile } from "./delivery"
import { caveatShortLabel, evaluateIdentificationCaveats } from "./identification-audit"
import { checkSampleFlow } from "./ledger"
import { reconcileDeliveryProse } from "./worker-notices"
import type { WorkspacePaths } from "./workspaces"

export const AUDIT_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const MAX_INSPECT_BYTES = 4 * 1024 * 1024

export type AuditReviewErrorCode = "audit_invalid" | "delivery_not_found" | "audit_io"

export class AuditReviewError extends Error {
  readonly status: number
  constructor(readonly code: AuditReviewErrorCode, message: string) {
    super(message)
    this.name = "AuditReviewError"
    this.status = code === "audit_invalid" ? 400 : code === "delivery_not_found" ? 404 : 500
  }
}

export function findDeliveryOrThrow(w: WorkspacePaths, deliveryId: string): Delivery {
  if (typeof deliveryId !== "string" || !AUDIT_UUID_RE.test(deliveryId)) {
    throw new AuditReviewError("audit_invalid", "deliveryId 必须为合法 UUID。")
  }
  const found = listDeliveries(w).find((d) => d.id === deliveryId)
  if (!found) {
    throw new AuditReviewError("delivery_not_found", `未找到交付记录：${deliveryId}`)
  }
  return found
}

export type ParsedMainResult = {
  path: string
  sha256: string
  expectedSha256: string
  hashMatched: boolean
  dependent: string | null
  nobs: number | null
  r2: number | null
  r2Within: number | null
  vcovType: string | null
  clusterCounts: Record<string, number>
  terms: Array<{
    name: string
    estimate: number | null
    stdError: number | null
    t: number | null
    p: number | null
    ciLow: number | null
    ciHigh: number | null
  }>
  allFinite: boolean
}

export function loadDeliveryMainResult(w: WorkspacePaths, delivery: Delivery): ParsedMainResult | null {
  const mainRel = delivery.ledger?.mainResult
    ?? delivery.files.find((f) => f.role === "result" && /\.json$/i.test(f.path))?.path
  if (!mainRel) return null
  const fileEntry = delivery.files.find((f) => f.path === mainRel)
  if (!fileEntry) return null
  try {
    const full = snapshotFile(w, delivery, mainRel)
    const st = lstatSync(full)
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_INSPECT_BYTES) return null
    const buf = readFileSync(full)
    const sha256 = createHash("sha256").update(buf).digest("hex")
    const doc = JSON.parse(buf.toString("utf8")) as Record<string, any>
    if (!doc || typeof doc !== "object") return null

    const terms: ParsedMainResult["terms"] = []
    let allFinite = true
    const c = doc.coefficients
    if (c && Array.isArray(c.names) && Array.isArray(c.estimate)) {
      for (let i = 0; i < Math.min(c.names.length, 60); i++) {
        const est = typeof c.estimate[i] === "number" ? c.estimate[i] : null
        const se = Array.isArray(c.std_error) && typeof c.std_error[i] === "number" ? c.std_error[i] : null
        const tVal = Array.isArray(c.t) && typeof c.t[i] === "number" ? c.t[i] : null
        const pVal = Array.isArray(c.p) && typeof c.p[i] === "number" ? c.p[i] : null
        const ciLow = Array.isArray(c.ci_low) && typeof c.ci_low[i] === "number" ? c.ci_low[i] : null
        const ciHigh = Array.isArray(c.ci_high) && typeof c.ci_high[i] === "number" ? c.ci_high[i] : null
        if (est === null || !Number.isFinite(est) || (se !== null && !Number.isFinite(se))) {
          allFinite = false
        }
        terms.push({ name: String(c.names[i]), estimate: est, stdError: se, t: tVal, p: pVal, ciLow, ciHigh })
      }
    }

    const clusterCounts: Record<string, number> = {}
    const rawCounts = doc.clusters?.counts ?? doc.cluster_counts
    if (rawCounts && typeof rawCounts === "object" && !Array.isArray(rawCounts)) {
      for (const [k, v] of Object.entries(rawCounts as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v)) clusterCounts[k] = v
      }
    }

    return {
      path: mainRel,
      sha256,
      expectedSha256: fileEntry.sha256,
      hashMatched: sha256 === fileEntry.sha256,
      dependent: typeof doc.dependent === "string" ? doc.dependent : null,
      nobs: typeof doc.nobs === "number" && Number.isFinite(doc.nobs) ? doc.nobs : null,
      r2: typeof doc.r2 === "number" && Number.isFinite(doc.r2) ? doc.r2 : null,
      r2Within: typeof doc.r2_within === "number" && Number.isFinite(doc.r2_within) ? doc.r2_within : null,
      vcovType: typeof doc.vcov_type === "string"
        ? doc.vcov_type
        : typeof doc.vcov === "string"
          ? doc.vcov
          : (doc.vcov && typeof doc.vcov === "object" && typeof doc.vcov.type === "string" ? doc.vcov.type : null),
      clusterCounts,
      terms,
      allFinite,
    }
  } catch {
    return null
  }
}

function mkCheck(
  id: DataEditorAuditCheck["id"],
  title: string,
  status: DataEditorAuditStatus,
  detail: string,
  evidence?: Record<string, string | number | boolean | null>,
): DataEditorAuditCheck {
  return { id, title, status, detail, ...(evidence ? { evidence } : {}) }
}

function collectDeliveryResultNobs(w: WorkspacePaths, delivery: Delivery): number[] {
  const out = new Set<number>()
  const flowFinal = delivery.ledger?.sampleFlow?.finalRows
  if (typeof flowFinal === "number" && Number.isFinite(flowFinal) && flowFinal > 0) out.add(flowFinal)
  for (const f of delivery.files) {
    if (f.role !== "result" || !/\.json$/i.test(f.path)) continue
    try {
      const full = snapshotFile(w, delivery, f.path)
      const st = lstatSync(full)
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_INSPECT_BYTES) continue
      const buf = readFileSync(full)
      if (createHash("sha256").update(buf).digest("hex") !== f.sha256) continue
      const doc = JSON.parse(buf.toString("utf8")) as Record<string, unknown>
      if (doc && typeof doc === "object" && typeof doc.nobs === "number" && Number.isFinite(doc.nobs) && doc.nobs > 0) {
        out.add(doc.nobs)
      }
    } catch {}
  }
  return [...out]
}

function checkNumericProvenance(
  w: WorkspacePaths,
  delivery: Delivery,
  main: ParsedMainResult | null,
  caveats: IdentificationCaveat[] = [],
): DataEditorAuditCheck {
  const isEstimation = delivery.ledger?.estimation === true
  if (!main) {
    if (isEstimation) {
      return mkCheck("numeric_provenance", "数值溯源与哈希绑定", "fail", "估计交付缺少可验证的主结果 JSON 或快照文件不可读。", { estimation: true, mainResultFound: false })
    }
    const allHashesOk = delivery.files.every((f) => {
      try {
        const full = snapshotFile(w, delivery, f.path)
        return existsSync(full) && createHash("sha256").update(readFileSync(full)).digest("hex") === f.sha256
      } catch {
        return false
      }
    })
    return mkCheck("numeric_provenance", "数值溯源与哈希绑定", allHashesOk ? "pass" : "fail", allHashesOk ? "非估计类交付产物 SHA-256 全部与冻结清单一致。" : "部分交付产物哈希与冻结清单不一致。", { estimation: false, fileCount: delivery.files.length, allHashesOk })
  }
  if (!main.hashMatched) return mkCheck("numeric_provenance", "数值溯源与哈希绑定", "fail", `主结果 ${main.path} 磁盘 SHA-256 与冻结清单不一致。`, { path: main.path, hashMatched: false })
  if (!main.allFinite) return mkCheck("numeric_provenance", "数值溯源与哈希绑定", "fail", `主结果 ${main.path} 包含非有限（NaN/Inf）或缺失系数。`, { path: main.path, allFinite: false })
  const allNobs = collectDeliveryResultNobs(w, delivery)
  const proseNote = reconcileDeliveryProse(delivery.summary, { nobs: main.nobs, terms: main.terms }, allNobs, caveats)
  if (proseNote) return mkCheck("numeric_provenance", "数值溯源与哈希绑定", "warn", `主结果哈希核对通过，但摘要存在口径提醒：${proseNote}`, { path: main.path, hashMatched: true, nobs: main.nobs, terms: main.terms.length })
  return mkCheck("numeric_provenance", "数值溯源与哈希绑定", "pass", `主结果 ${main.path} 冻结哈希一致，共 ${main.terms.length} 项有限系数（N=${main.nobs ?? "—"}）。`, { path: main.path, sha256: main.sha256.slice(0, 12), nobs: main.nobs, terms: main.terms.length })
}

function checkSampleFlowConservation(delivery: Delivery, main: ParsedMainResult | null): DataEditorAuditCheck {
  const isEstimation = delivery.ledger?.estimation === true
  const flow = delivery.ledger?.sampleFlow
  if (!flow) {
    return {
      id: "sample_flow_conservation",
      title: "样本流转守恒",
      status: isEstimation ? "fail" : "warn",
      detail: isEstimation ? "估计交付缺少 sample_flow.json 样本流转记录。" : "非估计类交付未附样本流转表。",
      evidence: { present: false },
    }
  }
  const flowProblems = checkSampleFlow(flow)
  if (flowProblems.length > 0) {
    return {
      id: "sample_flow_conservation",
      title: "样本流转守恒",
      status: "fail",
      detail: `样本流转校验未通过：${flowProblems[0]}`,
      evidence: { startRows: flow.startRows, finalRows: flow.finalRows, problemCount: flowProblems.length },
    }
  }
  let cursor = flow.startRows
  for (let i = 0; i < flow.steps.length; i++) {
    const step = flow.steps[i]!
    const allowsExpansion = step.merge !== undefined && step.merge !== null
    if (step.before !== cursor || step.before - step.dropped !== step.after || (!allowsExpansion && step.dropped < 0) || step.after < 0) {
      return {
        id: "sample_flow_conservation",
        title: "样本流转守恒",
        status: "fail",
        detail: `第 ${i + 1} 步样本流转不守恒（before=${step.before}, dropped=${step.dropped}, after=${step.after}）。`,
        evidence: { startRows: flow.startRows, finalRows: flow.finalRows, brokenStep: i + 1 },
      }
    }
    cursor = step.after
  }
  if (cursor !== flow.finalRows) {
    return {
      id: "sample_flow_conservation",
      title: "样本流转守恒",
      status: "fail",
      detail: `样本流转末步行数（${cursor}）与 finalRows（${flow.finalRows}）不一致。`,
      evidence: { startRows: flow.startRows, finalRows: flow.finalRows, computedFinal: cursor },
    }
  }
  if (main?.nobs != null && main.nobs > flow.finalRows) {
    return {
      id: "sample_flow_conservation",
      title: "样本流转守恒",
      status: "fail",
      detail: `估计样本量 N=${main.nobs} 超过清洗后最终样本行数 ${flow.finalRows}。`,
      evidence: { nobs: main.nobs, finalRows: flow.finalRows },
    }
  }
  const deltaRows = flow.finalRows - flow.startRows
  const dropRatio = flow.startRows > 0 ? (flow.startRows - flow.finalRows) / flow.startRows : 0
  const changeSummary = deltaRows > 0
    ? `净增 ${deltaRows} 行${flow.startRows > 0 ? `（+${((deltaRows / flow.startRows) * 100).toFixed(1)}%）` : ""}`
    : `删样 ${(dropRatio * 100).toFixed(1)}%`
  return {
    id: "sample_flow_conservation",
    title: "样本流转守恒",
    status: "pass",
    detail: `共 ${flow.steps.length} 步流转逐行守恒：${flow.startRows} → ${flow.finalRows} 行（${changeSummary}）。`,
    evidence: { startRows: flow.startRows, finalRows: flow.finalRows, steps: flow.steps.length, dropPct: Number((dropRatio * 100).toFixed(1)) },
  }
}

function checkReproducibilityAst(w: WorkspacePaths, delivery: Delivery): DataEditorAuditCheck {
  const repro = delivery.reproduction
  const isEstimation = delivery.ledger?.estimation === true
  const badFiles = repro.files.filter((f) => f.result === "mismatch" || f.result === "missing")
  if (repro.status === "mismatch" || repro.status === "failed" || badFiles.length > 0) {
    return {
      id: "reproducibility_ast",
      title: "干净重放与静态审计",
      status: "fail",
      detail: `干净目录重放未通过（status=${repro.status}，异常文件 ${badFiles.length} 个）。`,
      evidence: { status: repro.status, badFiles: badFiles.length, provenance: delivery.provenance ?? null },
    }
  }
  if (repro.status !== "reproduced") {
    return {
      id: "reproducibility_ast",
      title: "干净重放与静态审计",
      status: isEstimation ? "fail" : "warn",
      detail: isEstimation ? `估计交付尚未完成逐字节重放（status=${repro.status}）。` : `非估计交付未触发脚本重放（status=${repro.status}）。`,
      evidence: { status: repro.status, provenance: delivery.provenance ?? null },
    }
  }
  if (delivery.entrypoint) {
    try {
      const full = snapshotFile(w, delivery, delivery.entrypoint)
      const code = readFileSync(full, "utf8")
      if (/warnings\.filterwarnings\s*\(\s*["']ignore["']\s*\)/.test(code)) {
        return {
          id: "reproducibility_ast",
          title: "干净重放与静态审计",
          status: "warn",
          detail: `入口脚本 ${delivery.entrypoint} 重放通过，但包含全局 warnings.filterwarnings("ignore")。`,
          evidence: { status: repro.status, entrypoint: delivery.entrypoint, provenance: delivery.provenance ?? null },
        }
      }
    } catch {
      return {
        id: "reproducibility_ast",
        title: "干净重放与静态审计",
        status: "fail",
        detail: `冻结入口脚本 ${delivery.entrypoint} 无法读取。`,
        evidence: { status: repro.status, entrypoint: delivery.entrypoint },
      }
    }
  }
  return {
    id: "reproducibility_ast",
    title: "干净重放与静态审计",
    status: "pass",
    detail: `已在无网干净目录 100% 逐字节重放通过（来源：${delivery.provenance ?? "reproduced"}，${repro.files.length} 个文件核对一致）。`,
    evidence: { status: repro.status, provenance: delivery.provenance ?? null, matchedFiles: repro.files.length },
  }
}

function checkCredibilityVerification(delivery: Delivery): DataEditorAuditCheck {
  const tier = delivery.credibilityTier
  const summary = delivery.verificationSummary
  const details = delivery.credibilityDetails
  if (summary?.status === "mismatched" || details?.converged === false) {
    return {
      id: "credibility_verification",
      title: "可信度定级与跨库核验",
      status: "fail",
      detail: summary?.status === "mismatched"
        ? `独立跨库 Oracle 核验不一致：${summary.note}`
        : "估计量未收敛（converged=false）。",
      evidence: { tier: tier ?? null, oracleStatus: summary?.status ?? null, converged: details?.converged ?? null },
    }
  }
  if (tier === "L1" || tier === "L2") {
    return {
      id: "credibility_verification",
      title: "可信度定级与跨库核验",
      status: "pass",
      detail: `${tier} ${delivery.credibilityLabel ?? ""}`.trim() + (summary?.oracleId ? `（Oracle: ${summary.oracleId} ${summary.status}）` : ""),
      evidence: { tier, oracleId: summary?.oracleId ?? null, oracleStatus: summary?.status ?? null },
    }
  }
  if (tier === "L3") {
    return {
      id: "credibility_verification",
      title: "可信度定级与跨库核验",
      status: "warn",
      detail: `当前为 L3（手写或未对账实现，建议补充蒙特卡洛核验，mcStatus=${details?.mcStatus ?? "not_run"}）。`,
      evidence: { tier, mcStatus: details?.mcStatus ?? "not_run" },
    }
  }
  return {
    id: "credibility_verification",
    title: "可信度定级与跨库核验",
    status: delivery.ledger?.estimation ? "warn" : "pass",
    detail: delivery.ledger?.estimation ? "尚未生成 L1/L2/L3 可信度定级记录。" : "非估计交付不适用估计量可信度定级。",
    evidence: { tier: null, verification: delivery.verification },
  }
}

function checkMethodDiagnostics(
  w: WorkspacePaths,
  delivery: Delivery,
  caveats?: IdentificationCaveat[],
): DataEditorAuditCheck {
  const method = delivery.ledger?.method
  const isEstimation = delivery.ledger?.estimation === true
  if (!method) {
    return {
      id: "method_diagnostics",
      title: "方法学必做诊断",
      status: isEstimation ? "fail" : "pass",
      detail: isEstimation ? "估计交付未声明计量方法与必做诊断映射。" : "非估计交付无必做方法诊断要求。",
      evidence: { declared: false },
    }
  }
  const required = method.diagnostics.filter((d) => d.required)
  const missing = required.filter((d) => !d.present)
  const failedVal = (method.validation ?? []).filter((v) => !v.passed)
  if (missing.length > 0 || failedVal.length > 0) {
    const parts: string[] = []
    if (missing.length > 0) parts.push(`缺少必做诊断：${missing.map((d) => d.name).join("、")}`)
    if (failedVal.length > 0) parts.push(`验证未通过：${failedVal.map((v) => v.kind).join("、")}`)
    return {
      id: "method_diagnostics",
      title: "方法学必做诊断",
      status: "fail",
      detail: parts.join("；"),
      evidence: { method: method.kind, requiredCount: required.length, missingCount: missing.length },
    }
  }
  const notRecomputed = required.filter((d) => d.recomputed === false)
  if (notRecomputed.length > 0) {
    return {
      id: "method_diagnostics",
      title: "方法学必做诊断",
      status: "warn",
      detail: `全部 ${required.length} 项必做诊断已提交，但 ${notRecomputed.length} 项未标为重算一致。`,
      evidence: { method: method.kind, requiredCount: required.length, notRecomputed: notRecomputed.length },
    }
  }
  const resolvedCaveats = caveats ?? (delivery.ledger?.identificationCaveats?.length
    ? delivery.ledger.identificationCaveats
    : evaluateIdentificationCaveats(w, method.diagnostics, { delivery }))
  const highCaveats = resolvedCaveats.filter((c) => c.severity === "high")
  if (highCaveats.length > 0) {
    const labels = [...new Set(highCaveats.map(caveatShortLabel))].join("、")
    return {
      id: "method_diagnostics",
      title: "方法学必做诊断",
      status: "warn",
      detail: `必做诊断齐备，但存在识别警报（${labels}）；可复现不等于因果成立。`,
      evidence: {
        method: method.kind,
        implementation: method.implementation,
        requiredCount: required.length,
        identificationCaveatCount: resolvedCaveats.length,
      },
    }
  }
  return {
    id: "method_diagnostics",
    title: "方法学必做诊断",
    status: "pass",
    detail: `方法 ${method.label || method.kind}（${method.implementation}）：${required.length} 项必做诊断全部齐备。`,
    evidence: { method: method.kind, implementation: method.implementation, requiredCount: required.length },
  }
}

function checkEnvironmentAndClusters(delivery: Delivery, main: ParsedMainResult | null): DataEditorAuditCheck {
  const envKeys = Object.keys(delivery.environment ?? {})
  const inputsHaveSha = delivery.inputs.every((inp) => /^[a-f0-9]{64}$/i.test(inp.sha256))
  const clusterVals = Object.values(main?.clusterCounts ?? {}).filter((n) => Number.isFinite(n))
  const minClusters = clusterVals.length > 0 ? Math.min(...clusterVals) : null

  if (minClusters !== null && minClusters < 5) {
    return {
      id: "environment_and_clusters",
      title: "环境锁定与聚类自由度",
      status: "fail",
      detail: `聚类数过少（最小聚类组数 = ${minClusters} < 5），渐近聚类标准误严重失真。`,
      evidence: { envKeys: envKeys.length, inputCount: delivery.inputs.length, minClusters },
    }
  }
  if (!inputsHaveSha || (delivery.ledger?.estimation && delivery.inputs.length === 0)) {
    return {
      id: "environment_and_clusters",
      title: "环境锁定与聚类自由度",
      status: "warn",
      detail: "输入数据 SHA-256 清单不完整，请核对原始数据只读绑定。",
      evidence: { envKeys: envKeys.length, inputCount: delivery.inputs.length, inputsHaveSha },
    }
  }
  if (minClusters !== null && minClusters < 30) {
    return {
      id: "environment_and_clusters",
      title: "环境锁定与聚类自由度",
      status: "warn",
      detail: `运行环境与输入哈希已锁定，但最小聚类组数为 ${minClusters}（< 30），建议补充 Wild Cluster Bootstrap。`,
      evidence: { envKeys: envKeys.length, inputCount: delivery.inputs.length, minClusters },
    }
  }
  if (envKeys.length === 0) {
    return {
      id: "environment_and_clusters",
      title: "环境锁定与聚类自由度",
      status: "warn",
      detail: "未记录 Python/依赖版本快照，跨机器复现可能存在版本漂移风险。",
      evidence: { envKeys: 0, inputCount: delivery.inputs.length, minClusters },
    }
  }
  return {
    id: "environment_and_clusters",
    title: "环境锁定与聚类自由度",
    status: "pass",
    detail: `已锁定 ${envKeys.length} 项运行环境元数据与 ${delivery.inputs.length} 份输入 SHA-256${minClusters !== null ? `，最小聚类数 ${minClusters}` : ""}。`,
    evidence: { envKeys: envKeys.length, inputCount: delivery.inputs.length, minClusters },
  }
}

/** 针对指定交付确定性运行 6 项顶刊数据编辑预审。 */
export function buildDataEditorAudit(w: WorkspacePaths, deliveryId: string): DataEditorAuditReport {
  const delivery = findDeliveryOrThrow(w, deliveryId)
  const main = loadDeliveryMainResult(w, delivery)
  const caveats = delivery.ledger?.identificationCaveats?.length
    ? delivery.ledger.identificationCaveats
    : evaluateIdentificationCaveats(w, delivery.ledger?.method?.diagnostics ?? [], { delivery })
  const checks: DataEditorAuditCheck[] = [
    checkNumericProvenance(w, delivery, main, caveats),
    checkSampleFlowConservation(delivery, main),
    checkReproducibilityAst(w, delivery),
    checkCredibilityVerification(delivery),
    checkMethodDiagnostics(w, delivery, caveats),
    checkEnvironmentAndClusters(delivery, main),
  ]
  const passedCount = checks.filter((c) => c.status === "pass").length
  const warnCount = checks.filter((c) => c.status === "warn").length
  const failCount = checks.filter((c) => c.status === "fail").length
  const overallStatus: DataEditorAuditStatus = failCount > 0 ? "fail" : warnCount > 0 ? "warn" : "pass"
  return {
    schema: "killstata_data_editor_audit",
    version: 1,
    deliveryId: delivery.id,
    overallStatus,
    passedCount,
    warnCount,
    failCount,
    totalCount: checks.length,
    checks,
    generatedAt: Date.now(),
  }
}
