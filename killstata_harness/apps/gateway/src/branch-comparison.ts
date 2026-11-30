// Read-only comparison of a branch's fixed parent and one explicitly selected child run.
import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import type { ResearchBranchComparison, ResearchBranchComparisonRequest } from "../../../packages/contract/src"
import { readCompletedManagedRun } from "./managed-run"
import { readResearchBranchOriginDetails, ResearchBranchError } from "./research-branches"
import { compareResearchBranchRuns } from "./branch-comparison-model"
import type { WorkspacePaths } from "./workspaces"

const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
function need(v: unknown, code: "branch_invalid" | "branch_missing" | "branch_changed" = "branch_changed"): asserts v { if (!v) throw new ResearchBranchError(code) }
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
function directories(directory: string) {
  let cursor = path.parse(directory).root
  for (const part of directory.slice(cursor.length).split(path.sep).filter(Boolean)) { cursor = path.join(cursor, part); const stat = lstatSync(cursor); need(stat.isDirectory() && !stat.isSymbolicLink()) }
}
function fixedJSON(file: string, expected: { sha256: string; bytes: number }) {
  directories(path.dirname(file)); const before = lstatSync(file)
  need(before.isFile() && !before.isSymbolicLink() && before.size === expected.bytes && before.size <= 2 * 1024 * 1024)
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    need(stamp(before) === stamp(fstatSync(fd))); const raw = readFileSync(fd)
    directories(path.dirname(file)); need(raw.length === expected.bytes && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && createHash("sha256").update(raw).digest("hex") === expected.sha256)
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))
  } finally { closeSync(fd) }
}
export function readResearchBranchComparison(w: WorkspacePaths, threadId: string, raw: unknown): ResearchBranchComparison {
  try {
    need(uuid(threadId) && raw && typeof raw === "object" && !Array.isArray(raw)
      && Object.keys(raw).sort().join(" ") === "expectedBasisSHA256 expectedResultSHA256 runId", "branch_invalid")
    const request = raw as ResearchBranchComparisonRequest
    need(uuid(request.runId) && digest(request.expectedBasisSHA256) && digest(request.expectedResultSHA256), "branch_invalid")
    const { record, preview } = readResearchBranchOriginDetails(w)
    need(record.child.workspace.id === path.basename(w.root) && record.child.threadId === threadId, "branch_missing")
    need(record.basisSHA256 === request.expectedBasisSHA256)
    const response: ResearchBranchComparison = { schema: "killstata_branch_comparison", version: 1, branchId: record.branchId, basisSHA256: record.basisSHA256, parent: record.source,
      childScope: { workspaceId: record.child.workspace.id, threadId }, selection: { runId: request.runId, expectedResultSHA256: request.expectedResultSHA256 }, status: "incomplete", child: null, comparison: null,
      message: "所选运行尚无成功完成回执；可能尚未执行、仍在运行或已经失败。" }
    const child = readCompletedManagedRun(w, request.runId)
    if (!child) return response
    need(child.threadId === threadId && child.workspaceId === record.child.workspace.id, "branch_missing")
    need(child.result.sha256 === request.expectedResultSHA256)
    const relative = `codex-home/harness-runs/${record.source.runId}/completed.json`, pin = preview.basis.sourceFiles.find(file => file.path === relative)
    need(pin)
    const parent = fixedJSON(path.join(w.codexHome, "harness-branches", record.branchId, "source", relative), pin)
    need(parent.version === 2 && parent.status === "completed" && parent.workspaceId === record.source.workspaceId && parent.threadId === record.source.threadId && parent.turnId === record.source.turnId
      && parent.runId === record.source.runId && parent.specId === record.source.specId && parent.specRevision === record.source.specRevision && parent.result.sha256 === record.source.resultSHA256)
    return { ...response, status: "completed", child: { workspaceId: child.workspaceId, threadId, turnId: child.turnId, runId: child.runId, specId: child.specId, specRevision: child.specRevision, resultSHA256: child.result.sha256 },
      comparison: compareResearchBranchRuns(parent, child), message: null }
  } catch (error) { if (error instanceof ResearchBranchError) throw error; throw new ResearchBranchError("branch_changed") }
}
