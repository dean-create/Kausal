// 仅准备独立文件工作区；不发布索引、不复制Native历史，也不授研究批准。
import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { WorkspaceInfo } from "../../../packages/contract/src"
import { developerInstructionsBase } from "./codex-home"
import { renderConventions } from "./conventions"
import { cloneProductSnapshot, readProductSnapshot } from "./execution-snapshot"
import { captureWorkspaceInstructions, readThreadInstructions, readWorkspaceInstructions } from "./instruction-snapshots"
import { workspaceExists, workspacePaths, type WorkspacePaths } from "./workspaces"

export type BranchWorkspaceDraft = {
  info: WorkspaceInfo
  paths: WorkspacePaths
  source: { workspaceId: string; threadId: string; productDigest: string; contextDigest: string; conventionsSHA256: string; developerInstructionsSHA256: string }
  templateEquivalent: boolean
}
type Code = "branch_invalid" | "branch_not_applicable" | "branch_changed" | "branch_failed"
export class BranchWorkspaceError extends Error {
  constructor(readonly code: Code) {
    super(({ branch_invalid: "研究分支工作区请求无效。", branch_not_applicable: "父研究缺少可验证的产品或线程指令快照。", branch_changed: "父研究快照或分支目录已变化，未发布工作区。", branch_failed: "独立工作区准备失败，未发布工作区。" })[code])
  }
}
function need(value: unknown, code: Code = "branch_changed"): asserts value { if (!value) throw new BranchWorkspaceError(code) }
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
function directories(directory: string) {
  let current = path.parse(directory).root
  const identities: string[] = []
  for (const part of ["", ...directory.slice(current.length).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part)
    const stat = lstatSync(current)
    need(stat.isDirectory() && !stat.isSymbolicLink())
    identities.push(current + "\0" + stat.dev + ":" + stat.ino)
  }
  return JSON.stringify(identities)
}
function source(parent: WorkspacePaths, threadId: string) {
  need(parent !== null && typeof parent === "object" && typeof parent.root === "string" && uuid(path.basename(parent.root)) && uuid(threadId), "branch_invalid")
  const expected = workspacePaths(path.basename(parent.root))
  need(Object.entries(expected).every(([key, value]) => parent[key as keyof WorkspacePaths] === value), "branch_invalid")
  directories(parent.root); need(workspaceExists(path.basename(parent.root)), "branch_invalid")
  const context = readWorkspaceInstructions(parent), thread = readThreadInstructions(parent, threadId)
  const product = readProductSnapshot(path.join(parent.codexHome, "harness-product"))
  need(context && thread && product && thread.productDigest !== null && thread.contextDigest !== null, "branch_not_applicable")
  need(thread.productDigest === product.digest && thread.contextDigest === context.contextDigest && thread.baseInstructions === product.baseInstructions)
  return { context, thread, product }
}

/** 后续领域服务须固定basis、完成新thread和创建动作，再最后发布workspace.json。 */
export function stageBranchWorkspace(name: string, parent: WorkspacePaths, threadId: string): BranchWorkspaceDraft {
  try {
    need(typeof name === "string" && !/[\x00-\x1f\x7f]/.test(name) && Buffer.from(name).toString("utf8") === name, "branch_invalid")
    const original = source(parent, threadId), parentIdentity = directories(parent.root)
    const info: WorkspaceInfo = { id: randomUUID(), name: name.trim().slice(0, 80) || "未命名研究", createdAt: Date.now() }, w = workspacePaths(info.id)
    const workspacesIdentity = directories(path.dirname(w.root))
    mkdirSync(w.root, { mode: 0o700 })
    const childDirectories = [w.inputs, w.outputs, w.deliveries, w.repro, w.codexHome, path.join(w.codexHome, "home")]
    for (const directory of childDirectories) mkdirSync(directory, { mode: 0o700 })
    const childIdentities = childDirectories.map(directory => directories(directory))
    cloneProductSnapshot(path.join(w.codexHome, "harness-product"), original.product.directory, original.product.digest)
    captureWorkspaceInstructions(w, {
      developerBase: developerInstructionsBase(w),
      conventionsBefore: original.context.conventionsBefore,
      conventionsAfter: original.context.conventionsAfter,
    })
    writeFileSync(path.join(w.root, "conventions.md"), original.thread.conventionsText, { flag: "wx", mode: 0o600 })
    need(JSON.stringify(source(parent, threadId)) === JSON.stringify(original)
      && parentIdentity === directories(parent.root) && workspacesIdentity === directories(path.dirname(w.root))
      && childDirectories.every((directory, index) => childIdentities[index] === directories(directory)))
    const { thread, context } = original
    return {
      info, paths: w,
      source: { workspaceId: path.basename(parent.root), threadId, productDigest: original.product.digest, contextDigest: context.contextDigest, conventionsSHA256: thread.conventionsSHA256, developerInstructionsSHA256: thread.developerInstructionsSHA256 },
      templateEquivalent: context.developerBase === developerInstructionsBase(parent)
        && thread.developerInstructions === context.developerBase + renderConventions(thread.conventionsText, context.conventionsBefore, context.conventionsAfter),
    }
  } catch (error) {
    if (error instanceof BranchWorkspaceError) throw error
    throw new BranchWorkspaceError("branch_failed")
  }
}
