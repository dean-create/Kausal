// 仅绑定Gateway持有的准备事实；用户批准仍由现有ledger记录。
import { randomUUID } from "node:crypto"
import type { ExecutionBinding, ExecutionCodeRef, ExecutionPlan, MainSpec } from "../../../packages/contract/src"
import { readThreadInstructions } from "./instruction-snapshots"
import { assertManagedInputsCurrent, captureManagedInputs } from "./managed-inputs"
import { readDataChangePreview } from "./data-changes"
import { parseMainSpec } from "./ledger"
import type { WorkspacePaths } from "./workspaces"
import { captureCandidateCode, assertCandidateCodeCurrent } from "./candidate-code"

export class ManagedApprovalError extends Error { constructor() { super("执行批准的固定输入、候选代码或线程指令已失效，须重新确认主规格卡。") } }
const fields = ["productDigest", "contextDigest", "baseInstructionsSHA256", "developerInstructionsSHA256", "conventionsSHA256"] as const
function instructions(w: WorkspacePaths, threadId: string): Omit<ExecutionBinding, "preparedRunId"> {
  const receipt = readThreadInstructions(w, threadId)
  if (!receipt?.productDigest || !receipt.contextDigest) throw new ManagedApprovalError()
  return { productDigest: receipt.productDigest, contextDigest: receipt.contextDigest, baseInstructionsSHA256: receipt.baseInstructionsSHA256,
    developerInstructionsSHA256: receipt.developerInstructionsSHA256, conventionsSHA256: receipt.conventionsSHA256 }
}
export function captureManagedApproval(w: WorkspacePaths, threadId: string, reads: ExecutionPlan["reads"], codeRef?: ExecutionCodeRef): ExecutionBinding {
  const summary = instructions(w, threadId), prepared = captureManagedInputs(w, randomUUID(), reads)
  if (codeRef) captureCandidateCode(w, prepared.runId, codeRef)
  const binding = { preparedRunId: prepared.runId, ...summary }
  assertManagedApprovalCurrent(w, threadId, { execution: { reads, ...(codeRef ? { codeRef } : {}) } }, binding)
  return binding
}
export function assertManagedApprovalCurrent(w: WorkspacePaths, threadId: string, spec: { execution?: Pick<ExecutionPlan, "reads" | "codeRef"> }, binding: ExecutionBinding) {
  if (!spec.execution || !binding || typeof binding !== "object" || Array.isArray(binding) || Object.keys(binding).length !== fields.length + 1
    || !Object.hasOwn(binding, "preparedRunId") || fields.some(k => !Object.hasOwn(binding, k) || typeof binding[k] !== "string" || !/^[a-f0-9]{64}$/.test(binding[k]))) throw new ManagedApprovalError()
  const actual = instructions(w, threadId)
  if (fields.some(k => actual[k] !== binding[k])) throw new ManagedApprovalError()
  const prepared = assertManagedInputsCurrent(w, binding.preparedRunId)
  if (JSON.stringify(prepared.reads) !== JSON.stringify(spec.execution.reads)) throw new ManagedApprovalError()
  try { assertCandidateCodeCurrent(w, binding.preparedRunId, spec.execution.codeRef) } catch { throw new ManagedApprovalError() }
  return prepared
}
export function sameManagedApproval(w: WorkspacePaths, threadId: string, spec: MainSpec, a: ExecutionBinding, b: ExecutionBinding): boolean {
  const left = assertManagedApprovalCurrent(w, threadId, spec, a), right = assertManagedApprovalCurrent(w, threadId, spec, b)
  if (JSON.stringify({ reads: left.reads, inputs: left.inputs }) !== JSON.stringify({ reads: right.reads, inputs: right.inputs })) return false
  const first = readDataChangePreview(w, a.preparedRunId), second = readDataChangePreview(w, b.preparedRunId)
  if (!first || !second) return first === null && second === null // 历史事实比较；新run仍强制私有预览。
  const wanted = JSON.stringify(parseMainSpec(spec))
  return JSON.stringify(parseMainSpec(first.spec)) === wanted && JSON.stringify(parseMainSpec(second.spec)) === wanted
    && first.previewDigest === second.previewDigest && first.code.digest === second.code.digest
    && ["executable", "realpath", "sha256"].every(key => first.python[key as keyof typeof first.python] === second.python[key as keyof typeof second.python])
}
