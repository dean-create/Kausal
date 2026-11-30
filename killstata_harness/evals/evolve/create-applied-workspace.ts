// 显式选择已经应用的新/旧版本，只发布新工作区。浏览器不能提供任意快照路径。
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { inspectBranchSource } from "../../apps/gateway/src/branch-source"
import { pythonBin } from "../../apps/gateway/src/env"
import { cleanName, createWorkspace, workspacePaths } from "../../apps/gateway/src/workspaces"
import { readControlledBytes } from "../runner/controlled-trial"
import { createPlanExperimentPolicy, type ExperimentPolicy } from "../runner/experiment"
import { EvolutionPublicationError, isDigest, requirePublication, sha256, type EvaluationLane } from "../runner/promotion-evidence"
import { readAppliedCandidate } from "./apply-candidate"

type Selection = {
  lane: EvaluationLane; manifestSha256: string; appliedSha256: string; side: "base" | "candidate"; name: string
  input?: { workspaceId: string; threadId: string; runId: string; expectedResultSHA256: string }
}
const GOVERNANCE = "import sys; sys.path.insert(0,sys.argv[1]); from evolution_governance import assert_governance; from mine_v2 import _json; assert_governance(sys.argv[2],_json(sys.stdin.buffer.read(4194305)))"

export function createAppliedWorkspace(policy: Pick<ExperimentPolicy, "sourceRoot" | "controlDirectory">, options: Selection) {
  const root = path.resolve(policy.sourceRoot), control = path.resolve(policy.controlDirectory), { lane, manifestSha256, appliedSha256, side } = options
  requirePublication(side === "base" || side === "candidate", "APPLY_PUBLISH")
  const current = () => {
    const saved = readAppliedCandidate(control, lane, manifestSha256, appliedSha256), { trial, governance } = saved.record
    requirePublication(sha256(readControlledBytes(root, trial.path, 256 * 1024)) === trial.sha256, "APPLY_BASE")
    const frozen = readControlledBytes(root, `${path.posix.dirname(trial.path)}/objects/${governance.sha256}`, 4 * 1024 * 1024)
    requirePublication(sha256(frozen) === governance.sha256, "APPLY_BASE")
    const verified = spawnSync(pythonBin(), ["-I", "-B", "-c", GOVERNANCE, import.meta.dir, root], { input: frozen, timeout: 20_000, maxBuffer: 16 * 1024, env: { PATH: process.env.PATH } })
    requirePublication(verified.status === 0 && !verified.error && !verified.stderr.length && !verified.stdout.length, "APPLY_BASE")
    return saved
  }
  const { pin, record } = current(), ref = side === "base" ? record.baseProduct : record.candidateProduct
  const input = options.input
  const source = input ? inspectBranchSource(workspacePaths(input.workspaceId), input.threadId, input.runId, input.expectedResultSHA256) : null
  return createWorkspace(cleanName(options.name), { ...ref, directory: path.join(control, ref.directory) }, w => {
    const copied = source?.copyTo(w, randomUUID())
    current()
    writeFileSync(path.join(w.codexHome, "harness-evolution.json"), JSON.stringify({ schema: "killstata_evolution_workspace", version: 1, applied: pin,
      side, productDigest: ref.expectedDigest, inputBasis: copied ? { branchId: copied.branchId, basisSHA256: copied.basisSHA256 } : null }) + "\n", { flag: "wx", mode: 0o444 })
  })
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2), [side, manifestSha256, appliedSha256, name, workspaceId, threadId, runId, expectedResultSHA256] = args
    requirePublication((args.length === 4 || args.length === 8) && (side === "base" || side === "candidate") && isDigest(manifestSha256) && isDigest(appliedSha256) && name, "APPLY_PUBLISH")
    const input = args.length === 8 ? { workspaceId: workspaceId!, threadId: threadId!, runId: runId!, expectedResultSHA256: expectedResultSHA256! } : undefined
    console.log(JSON.stringify(createAppliedWorkspace(createPlanExperimentPolicy(), { lane: "provider", side, manifestSha256, appliedSha256, name, input })))
  } catch (error) {
    console.error(error instanceof EvolutionPublicationError ? error.code : "APPLY_PUBLISH")
    process.exitCode = 1
  }
}
