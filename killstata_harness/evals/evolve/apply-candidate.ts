// 可信开发入口，独立批准后发布产品快照。活动工作区和原源文件均不就地覆盖。
import { spawnSync } from "node:child_process"
import { lstatSync } from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { cloneProductSnapshot, readProductSnapshot, type ProductSnapshotRef } from "../../apps/gateway/src/execution-snapshot"
import { readControlledBytes, uniqueControlJSON, type TrialPin } from "../runner/controlled-trial"
import { createExperimentFactory, createPlanExperimentPolicy, type ExperimentPolicy } from "../runner/experiment"
import { assertPrivateDirectory, EvolutionPublicationError, isDigest, privateChild, publishControlRecord, readPromotionEvidence, requirePublication, sha256, type EvaluationLane } from "../runner/promotion-evidence"

type Options = {
  manifestPath: string; evalApprovalPath: string; applyApprovalPath: string; manifestSha256: string; evidenceSha256: string; lane: EvaluationLane
}
type Target = { path: string; expectedBaseHash: string }
export type AppliedCandidate = {
  schema: "killstata_evolution_applied"; version: 1; lane: EvaluationLane; manifestSha256: string; appliedAt: number
  evidence: TrialPin; applyApprovalSha256: string; governance: TrialPin; trial: TrialPin; candidate: TrialPin
  baseProduct: ProductSnapshotRef; candidateProduct: ProductSnapshotRef
}
const releaseDirectory = "evolution-applied"
const approvalFields = "approvalRef approvedAt candidateDigest candidateSha256 evidenceSha256 expectedBaseDigest expiresAt manifestSha256 schema trialSha256 version"

export function readAppliedCandidate(control: string, lane: EvaluationLane, manifestSha256: string, expectedSHA256: string) {
  requirePublication((lane === "provider" || lane === "fixture") && isDigest(manifestSha256) && isDigest(expectedSHA256), "APPLY_PUBLISH")
  const directory = `${releaseDirectory}/${lane}-${manifestSha256}`, relative = `${directory}/apply.json`
  assertPrivateDirectory(control); assertPrivateDirectory(path.join(control, releaseDirectory)); assertPrivateDirectory(path.join(control, directory))
  const raw = readControlledBytes(control, relative, 64 * 1024), record: AppliedCandidate = uniqueControlJSON(raw)
  requirePublication(sha256(raw) === expectedSHA256 && (lstatSync(path.join(control, relative)).mode & 0o777) === 0o444
    && record?.schema === "killstata_evolution_applied" && record.version === 1 && record.lane === lane && record.manifestSha256 === manifestSha256
    && record.baseProduct?.directory === `${directory}/base` && isDigest(record.baseProduct.expectedDigest)
    && record.candidateProduct?.directory === `${directory}/candidate` && isDigest(record.candidateProduct.expectedDigest), "APPLY_PUBLISH")
  const evidence = readPromotionEvidence(control, lane, manifestSha256, record.evidence?.sha256)
  requirePublication(isDeepStrictEqual(record.governance, evidence.governance) && isDeepStrictEqual(record.trial, evidence.trial)
    && isDeepStrictEqual(record.candidate, evidence.candidate) && record.baseProduct.expectedDigest === evidence.baseProduct.expectedDigest
    && record.candidateProduct.expectedDigest === evidence.candidateProduct.expectedDigest, "APPLY_PUBLISH")
  return { pin: { path: relative, sha256: expectedSHA256 }, record }
}

function assertGitTargets(sourceRoot: string, targets: Target[]) {
  const git = (args: string[], maxBuffer: number) => {
    const result = spawnSync("git", ["--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.filemode=true", ...args], {
      cwd: sourceRoot, env: { PATH: process.env.PATH, GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, timeout: 8000, maxBuffer,
    })
    requirePublication(result.status === 0 && !result.error, "APPLY_BASE")
    return result.stdout
  }
  const prefix = git(["rev-parse", "--show-prefix"], 4096).toString("utf8").replace(/\n$/, "")
  requirePublication(!/[\x00-\x1f\x7f]/.test(prefix) && (!prefix || prefix.endsWith("/")), "APPLY_BASE")
  const names = targets.map(target => target.path === "base-instructions.md" ? "config/base-instructions.md" : target.path)
  requirePublication(git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...names], 64 * 1024).length === 0, "APPLY_BASE")
  // HEAD 内容另核一次，避免 assume-unchanged 等 Git 标记遮住已冻结的脏基线。
  for (const [index, name] of names.entries()) {
    requirePublication(sha256(git(["cat-file", "blob", `HEAD:${prefix}${name}`], 1024 * 1024)) === targets[index]!.expectedBaseHash, "APPLY_BASE")
  }
}

/** 一个批准只出版一个清单的确切新旧版本；挂起的目录保留，只有最后的回执可用于启用。 */
export function applyCandidateEvaluation(policy: ExperimentPolicy, options: Options): TrialPin {
  try {
    const sourceRoot = path.resolve(policy.sourceRoot), control = path.resolve(policy.controlDirectory)
    const { manifestSha256, evidenceSha256, lane } = options
    requirePublication(lane === "provider" || lane === "fixture")
    const evidence = readPromotionEvidence(control, lane, manifestSha256, evidenceSha256)
    const now = policy.now ?? Date.now
    const approvalPath = path.relative(control, path.resolve(options.applyApprovalPath))
    requirePublication(approvalPath.startsWith("approvals/"), "APPLY_APPROVAL")
    const approve = () => {
      try {
        const raw = readControlledBytes(control, approvalPath, 16 * 1024), a = uniqueControlJSON(raw), t = now()
        requirePublication(a && Object.keys(a).sort().join(" ") === approvalFields && a.schema === "killstata_evolution_apply_approval" && a.version === 1
          && a.manifestSha256 === manifestSha256 && a.evidenceSha256 === evidenceSha256 && a.trialSha256 === evidence.trial.sha256
          && a.candidateSha256 === evidence.candidate.sha256 && a.expectedBaseDigest === evidence.baseProduct.expectedDigest && a.candidateDigest === evidence.candidateProduct.expectedDigest
          && typeof a.approvalRef === "string" && !!a.approvalRef.trim() && a.approvalRef.length <= 512 && !/[\x00-\x1f\x7f]/.test(a.approvalRef)
          && Number.isSafeInteger(a.approvedAt) && Number.isSafeInteger(a.expiresAt) && a.approvedAt >= evidence.verifiedAt && a.approvedAt <= t && a.expiresAt > t, "APPLY_APPROVAL")
        return sha256(raw)
      } catch { throw new EvolutionPublicationError("APPLY_APPROVAL") }
    }
    const approvalSha256 = approve()
    // 只读验证原评测的审批区间，当前应用审批仍以真实当前时间检查。
    const historic = createExperimentFactory({ ...policy, now: () => evidence.verifiedAt })
    const current = () => {
      requirePublication(approve() === approvalSha256, "APPLY_APPROVAL")
      readPromotionEvidence(control, lane, manifestSha256, evidenceSha256)
      const checked = historic.verify(options.manifestPath, options.evalApprovalPath), t = checked.trial
      requirePublication(t?.kind === "candidate_comparison" && checked.manifestSha256 === manifestSha256 && checked.approvalSha256 === evidence.evalApprovalSha256
        && checked.manifest.batchId === evidence.batchId && isDeepStrictEqual(checked.manifest.controlledTrial, evidence.trial)
        && isDeepStrictEqual(t.start, evidence.start) && isDeepStrictEqual(t.candidate, evidence.candidate) && isDeepStrictEqual(t.governance, evidence.governance)
        && isDeepStrictEqual(t.offlineCheck, evidence.offlineCheck) && isDeepStrictEqual(t.baseProduct, evidence.baseProduct)
        && t.productBindings.filter(b => b.role === "candidate").every(b => isDeepStrictEqual(b.product, evidence.candidateProduct)))
      const raw = readControlledBytes(sourceRoot, t.candidate.path, 64 * 1024)
      requirePublication(sha256(raw) === t.candidate.sha256, "APPLY_BASE")
      const targets: Target[] = uniqueControlJSON(raw).targets
      requirePublication(Array.isArray(targets) && targets.length > 0 && targets.every(target => (target.path === "base-instructions.md" || /^skills\/[A-Za-z0-9_-]+\/SKILL\.md$/.test(target.path)) && isDigest(target.expectedBaseHash)), "APPLY_BASE")
      return targets
    }
    assertGitTargets(sourceRoot, current())
    const relative = `${releaseDirectory}/${lane}-${manifestSha256}`, directory = privateChild(privateChild(control, releaseDirectory), `${lane}-${manifestSha256}`, true)
    const copy = (name: "base" | "candidate", ref: ProductSnapshotRef) => {
      const selected = cloneProductSnapshot(path.join(directory, name), path.join(sourceRoot, ref.directory), ref.expectedDigest)
      return { directory: `${relative}/${name}`, expectedDigest: selected.digest }
    }
    const baseProduct = copy("base", evidence.baseProduct), candidateProduct = copy("candidate", evidence.candidateProduct)
    const record: AppliedCandidate = { schema: "killstata_evolution_applied", version: 1, lane, manifestSha256, appliedAt: now(),
      evidence: { path: `evolution-results/${lane}-${manifestSha256}.json`, sha256: evidenceSha256 }, applyApprovalSha256: approvalSha256,
      governance: evidence.governance, trial: evidence.trial, candidate: evidence.candidate, baseProduct, candidateProduct }
    const sha = publishControlRecord(directory, "apply.json", Buffer.from(JSON.stringify(record, null, 2) + "\n"), () => {
      const targets = current()
      for (const ref of [baseProduct, candidateProduct]) requirePublication(readProductSnapshot(path.join(control, ref.directory))?.digest === ref.expectedDigest, "APPLY_PUBLISH")
      requirePublication(approve() === approvalSha256, "APPLY_APPROVAL")
      assertGitTargets(sourceRoot, targets)
    })
    return { path: `${relative}/apply.json`, sha256: sha }
  } catch (error) {
    if (error instanceof EvolutionPublicationError) throw error
    throw new EvolutionPublicationError("APPLY_PUBLISH")
  }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2), [manifestPath, evalApprovalPath, applyApprovalPath, manifestSha256, evidenceSha256] = args
    requirePublication(args.length === 5 && manifestPath && evalApprovalPath && applyApprovalPath && isDigest(manifestSha256) && isDigest(evidenceSha256), "APPLY_APPROVAL")
    console.log(JSON.stringify(applyCandidateEvaluation(createPlanExperimentPolicy(), { manifestPath, evalApprovalPath, applyApprovalPath, manifestSha256, evidenceSha256, lane: "provider" })))
  } catch (error) {
    console.error(error instanceof EvolutionPublicationError ? error.code : "APPLY_PUBLISH")
    process.exitCode = 1
  }
}
