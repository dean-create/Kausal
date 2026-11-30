// 评测父进程写入固定控制目录。工作区和普通结果文件不能签发封存记录。
import { createHash, randomUUID } from "node:crypto"
import { closeSync, fchmodSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { endpointId } from "../../packages/model-adapter/src/accounting"
import type { ProductSnapshotRef } from "../../apps/gateway/src/execution-snapshot"
import { readControlledBytes, summarizeControlledTrial, uniqueControlJSON, type TrialPin } from "./controlled-trial"
import { experimentRunId, type createExperimentFactory } from "./experiment"
import type { parseExperimentCLI } from "./experiment-cli"

type Context = Pick<ReturnType<typeof parseExperimentCLI>, "factory" | "controlDirectory" | "manifestPath" | "approvalPath" | "outputDirectory" | "offline">
type Verified = ReturnType<ReturnType<typeof createExperimentFactory>["verify"]>
export type EvaluationLane = "provider" | "fixture"
export const sha256 = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
export const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
const RECORD_MAX = 256 * 1024
const recordsDirectory = "evolution-results"

export class EvolutionPublicationError extends Error {
  constructor(readonly code: "APPLY_APPROVAL" | "APPLY_BASE" | "APPLY_EVIDENCE" | "APPLY_PUBLISH") {
    super({ APPLY_APPROVAL: "应用批准缺失、过期或范围不符。", APPLY_BASE: "应用基线已变化或目标有未提交改动。", APPLY_EVIDENCE: "候选的受保护评测证据不可用。", APPLY_PUBLISH: "已发布版本无法安全读取或创建。" }[code])
    this.name = "EvolutionPublicationError"
  }
}
export function requirePublication(ok: unknown, code: EvolutionPublicationError["code"] = "APPLY_EVIDENCE"): asserts ok {
  if (!ok) throw new EvolutionPublicationError(code)
}
export function assertPrivateDirectory(directory: string) {
  const s = lstatSync(directory)
  requirePublication(path.isAbsolute(directory) && realpathSync(directory) === directory && s.isDirectory() && (s.mode & 0o777) === 0o700, "APPLY_PUBLISH")
}
export function privateChild(parent: string, name: string, exclusive = false) {
  assertPrivateDirectory(parent)
  const directory = path.join(parent, name)
  try { mkdirSync(directory, { mode: 0o700 }) } catch (error) {
    if (exclusive || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  assertPrivateDirectory(directory)
  return directory
}

/** 同目录原子发布，不覆盖同名历史；生成数据的可信调用者负责末尾重验。 */
export function publishControlRecord(directory: string, name: string, raw: Buffer, current: () => void) {
  requirePublication(raw.length <= RECORD_MAX, "APPLY_PUBLISH")
  assertPrivateDirectory(directory)
  const temp = path.join(directory, `.${randomUUID()}.tmp`), destination = path.join(directory, name)
  const fd = openSync(temp, "wx", 0o600)
  try {
    try { writeFileSync(fd, raw); fchmodSync(fd, 0o444); fsyncSync(fd) } finally { closeSync(fd) }
    current()
    assertPrivateDirectory(directory)
    linkSync(temp, destination)
  } finally { unlinkSync(temp) }
  return sha256(raw)
}
const encode = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n")
const pathFor = (lane: EvaluationLane, manifestSha256: string) => `${recordsDirectory}/${lane}-${manifestSha256}.json`

export type PromotionEvidence = {
  schema: "killstata_evolution_promotion_evidence"; version: 1; lane: EvaluationLane; status: "small_sample_improvement"
  manifestSha256: string; evalApprovalSha256: string; verifiedAt: number; batchId: string; ledgerSeq: number
  trial: TrialPin; start: TrialPin; candidate: TrialPin; governance: TrialPin; offlineCheck: TrialPin
  baseProduct: ProductSnapshotRef; candidateProduct: ProductSnapshotRef
  summaryHashes: { runs: string; strict: string; trial: string }
  reports: { resultSha256: string; strictSha256: string }[]
  observations: ReturnType<typeof summarizeControlledTrial>["observations"]
}

/** 只有无失败的冻结留出对照可以成为应用的审阅材料。 */
export function sealCandidateEvaluation(cli: Context, prepared: Verified, rows: any[], scores: any[]): TrialPin | null {
  const { trial, manifest, manifestSha256 } = prepared
  if (trial?.kind !== "candidate_comparison" || trial.purpose !== "repeated_comparison"
    || trial.split.some(row => row.use === "affected" && row.partition !== "holdout")) return null
  const summary = summarizeControlledTrial(trial, manifestSha256, rows, scores)
  if (summary.status !== "small_sample_improvement") return null
  const candidateProduct = trial.productBindings.find(row => row.role === "candidate")?.product
  if (!candidateProduct || trial.productBindings.some(row => row.role === "candidate" && (row.product.directory !== candidateProduct.directory || row.product.expectedDigest !== candidateProduct.expectedDigest))) return null
  const current = () => {
    const verified = cli.factory.verify(cli.manifestPath, cli.approvalPath)
    requirePublication(verified.manifestSha256 === manifestSha256 && verified.approvalSha256 === prepared.approvalSha256)
    return verified
  }
  const ledger = cli.factory.budgetSnapshot(cli.manifestPath, cli.approvalPath)
  if (ledger.blocked) return null
  const batch = ledger.requests.filter(request => request.batchId === manifest.batchId), accounted = new Set<string>(), reports: PromotionEvidence["reports"] = []
  for (const [index, selected] of trial.schedule.entries()) {
    const row = rows[index], score = scores[index], binding = trial.productBindings.find(x => x.caseId === selected.caseId && x.role === selected.role)!
    const aligned = (v: any) => v && v.case === selected.caseId && v.rep === selected.rep && v.role === selected.role && v.manifestSha256 === manifestSha256 && v.failure === null
    if (!aligned(row) || !aligned(score) || row.trial?.pin?.path !== manifest.controlledTrial!.path || row.trial.pin.sha256 !== manifest.controlledTrial!.sha256
      || row.trial.scheduleIndex !== index || row.trial.condition !== selected.role || row.trial.expectedProductDigest !== binding.product.expectedDigest || row.trial.actualProductDigest !== binding.product.expectedDigest) return null
    const oracle = manifest.scorerV2!.oracles[selected.caseId]!
    const required = oracle.taskKind === "describe" ? ["engineering", "numerical", "delivery"] : ["engineering", "numerical", "necessaryDecisions", "delivery"]
    if (score.scorerVersion !== manifest.scorerV2!.version || score.completeSuccess !== true || required.some(key => score.sections?.[key]?.required !== true || score.sections[key].status !== "matched")
      || !isDigest(row.resultSha256) || !isDigest(score.reportSha256)) return null
    reports.push({ resultSha256: row.resultSha256, strictSha256: score.reportSha256 })
    const id = `${manifest.experimentId}:${experimentRunId(manifestSha256, selected).slice(0, 16)}`
    const requests = batch.filter(request => request.experimentId === id)
    if (!requests.length || requests.some(request => request.role !== selected.role || request.model !== manifest.model || request.endpointId !== endpointId(manifest.baseURL)
      || !(request.status === "completed" || request.status === "incomplete") || !request.settlement?.usage)) return null
    const tokens = requests.reduce((total, request) => total + request.settlement!.usage!.total, 0)
    if (!Number.isSafeInteger(tokens) || row.tokens !== tokens) return null
    for (const request of requests) accounted.add(request.requestId)
  }
  if (accounted.size !== batch.length) return null
  const verified = current(), lane = cli.offline ? "fixture" : "provider"
  const evidence: PromotionEvidence = { schema: "killstata_evolution_promotion_evidence", version: 1, lane, status: "small_sample_improvement", manifestSha256,
    evalApprovalSha256: verified.approvalSha256, verifiedAt: verified.checkedAt, batchId: manifest.batchId, ledgerSeq: ledger.seq,
    trial: manifest.controlledTrial!, start: trial.start, candidate: trial.candidate, governance: trial.governance, offlineCheck: trial.offlineCheck,
    baseProduct: trial.baseProduct, candidateProduct, summaryHashes: { runs: sha256(encode(rows)), strict: sha256(encode(scores)), trial: sha256(encode(summary)) }, reports, observations: summary.observations }
  const relative = pathFor(lane, manifestSha256), directory = privateChild(cli.controlDirectory, recordsDirectory)
  const digest = publishControlRecord(directory, path.basename(relative), encode(evidence), () => {
    for (const [index, selected] of trial.schedule.entries()) {
      const parent = `${selected.caseId}-${selected.role}-${selected.rep}`, report = reports[index]!
      for (const [name, expected] of [["result.json", report.resultSha256], ["score-v2.json", report.strictSha256]] as const) {
        requirePublication(sha256(readControlledBytes(cli.outputDirectory, `${parent}/${name}`, 64 * 1024 * 1024)) === expected)
      }
    }
    current()
  })
  return { path: relative, sha256: digest }
}

export function readPromotionEvidence(control: string, lane: EvaluationLane, manifestSha256: string, expectedSHA256: string): PromotionEvidence {
  requirePublication(isDigest(manifestSha256) && isDigest(expectedSHA256))
  assertPrivateDirectory(control)
  assertPrivateDirectory(path.join(control, recordsDirectory))
  const relative = pathFor(lane, manifestSha256), raw = readControlledBytes(control, relative, RECORD_MAX)
  requirePublication(sha256(raw) === expectedSHA256 && (lstatSync(path.join(control, relative)).mode & 0o777) === 0o444)
  const value: PromotionEvidence = uniqueControlJSON(raw)
  requirePublication(value?.schema === "killstata_evolution_promotion_evidence" && value.version === 1 && value.lane === lane && value.manifestSha256 === manifestSha256
    && value.status === "small_sample_improvement" && isDigest(value.evalApprovalSha256) && Number.isSafeInteger(value.verifiedAt) && value.verifiedAt > 0
    && Array.isArray(value.observations) && value.observations.length > 0 && value.observations.length <= 512 && Array.isArray(value.reports)
    && value.reports.length === value.observations.length && value.reports.every(row => isDigest(row?.resultSha256) && isDigest(row?.strictSha256)))
  return value
}
