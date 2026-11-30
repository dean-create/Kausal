import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { WorkspaceInfo } from "../../../packages/contract/src"
import { paths } from "./config"
import { captureProductSnapshot, cloneProductSnapshot, readProductSnapshot, ExecutionSnapshotError, type ProductSnapshotRef } from "./execution-snapshot"
import { captureWorkspaceInstructions } from "./instruction-snapshots"
import { developerInstructionsBase } from "./codex-home"
import { CONVENTIONS_BEFORE, CONVENTIONS_AFTER } from "./conventions"

export type WorkspacePaths = { root: string; inputs: string; outputs: string; deliveries: string; repro: string; codexHome: string; pydeps?: string }
const root = () => path.join(paths.data, "workspaces")
export const validWorkspaceId = (id: string) => /^[0-9a-f-]{36}$/.test(id)
export function workspacePaths(id: string): WorkspacePaths {
  if (!validWorkspaceId(id)) throw new Error("工作区 ID 无效")
  const r = path.join(root(), id)
  return { root: r, inputs: path.join(r, "inputs"), outputs: path.join(r, "outputs"), deliveries: path.join(r, "deliveries"), repro: path.join(r, "repro"), codexHome: path.join(r, "codex-home"), pydeps: path.join(r, "pydeps") }
}
/** 自检独占私有目录；不登记普通研究，不复用已有run。 */
export function createProbePaths(id: string): WorkspacePaths {
  if (typeof id !== "string" || !validWorkspaceId(id)) throw new Error("自检 ID 无效")
  mkdirSync(paths.data, { recursive: true, mode: 0o700 })
  const data = lstatSync(paths.data)
  if (!data.isDirectory() || data.isSymbolicLink()) throw new Error("自检父目录无效")
  const parent = path.join(paths.data, "probes")
  try { mkdirSync(parent, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
  const directory = lstatSync(parent)
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error("自检父目录无效")
  const r = path.join(parent, id), codexHome = path.join(r, "codex-home")
  mkdirSync(r, { mode: 0o700 })
  const p = { root: r, inputs: path.join(r, "inputs"), outputs: path.join(r, "outputs"), deliveries: path.join(r, "deliveries"), repro: path.join(r, "repro"), codexHome }
  for (const d of [p.inputs, p.outputs, p.repro, codexHome, path.join(codexHome, "home")]) mkdirSync(d, { mode: 0o700 })
  return p
}
export function createWorkspace(name: string, product?: ProductSnapshotRef, beforePublish?: (paths: WorkspacePaths) => void): WorkspaceInfo {
  let fixed: ProductSnapshotRef | undefined
  if (product !== undefined) {
    if (!product || typeof product !== "object" || Array.isArray(product) || Object.keys(product).length !== 2 || !Object.hasOwn(product, "directory") || !Object.hasOwn(product, "expectedDigest")
      || typeof product.directory !== "string" || typeof product.expectedDigest !== "string") throw new ExecutionSnapshotError("snapshot_invalid")
    fixed = { directory: product.directory, expectedDigest: product.expectedDigest }
  }
  const info: WorkspaceInfo = { id: randomUUID(), name: name.trim().slice(0, 80) || "未命名研究", createdAt: Date.now() }
  const p = workspacePaths(info.id)
  for (const d of [p.inputs, p.outputs, p.deliveries, p.repro, p.pydeps!, path.join(p.codexHome, "home")]) mkdirSync(d, { recursive: true, mode: 0o700 })
  // harness-product 保存完整静态产品快照（供逐回合/逐研究动态技能路由筛选物化使用，不得在创建时裁减）。
  const canonical = path.join(p.codexHome, "harness-product")
  if (fixed) cloneProductSnapshot(canonical, fixed.directory, fixed.expectedDigest)
  else captureProductSnapshot(canonical, { baseInstructions: paths.baseInstructions, compactPrompt: paths.compactPrompt, skills: paths.skills })
  captureWorkspaceInstructions(p, { developerBase: developerInstructionsBase(p), conventionsBefore: CONVENTIONS_BEFORE, conventionsAfter: CONVENTIONS_AFTER })
  beforePublish?.(p)
  if (fixed && readProductSnapshot(canonical)?.digest !== fixed.expectedDigest) throw new ExecutionSnapshotError("snapshot_changed")
  writeFileSync(path.join(p.root, "workspace.json"), JSON.stringify(info))
  return info
}
export function listWorkspaces(): WorkspaceInfo[] {
  if (!existsSync(root())) return []
  return readdirSync(root()).filter(validWorkspaceId).flatMap((id) => {
    const f = path.join(root(), id, "workspace.json")
    return existsSync(f) ? [JSON.parse(readFileSync(f, "utf8")) as WorkspaceInfo] : []
  }).sort((a, b) => b.createdAt - a.createdAt)
}
export const workspaceExists = (id: string) => validWorkspaceId(id) && existsSync(path.join(root(), id, "workspace.json"))

export const cleanName = (raw: unknown, max = 80) => {
  const n = String(raw ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, max)
  if (!n) throw new Error("名称不能为空")
  return n
}
export function renameWorkspace(id: string, name: string): WorkspaceInfo {
  if (!workspaceExists(id)) throw new Error("工作区不存在")
  const f = path.join(root(), id, "workspace.json")
  const info = { ...(JSON.parse(readFileSync(f, "utf8")) as WorkspaceInfo), name: cleanName(name) }
  const tmp = f + ".tmp"; writeFileSync(tmp, JSON.stringify(info)); renameSync(tmp, f)
  return info
}
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-")
/** 删除 = 移入数据目录的 trash/ 并带时间戳；不真删，可手动恢复。 */
export function trashWorkspace(id: string) {
  if (!workspaceExists(id)) throw new Error("工作区不存在")
  const dest = path.join(paths.data, "trash", `${stamp()}-workspace-${id}`)
  mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 })
  renameSync(path.join(root(), id), dest)
  return dest
}
/** 工作区内的文件移入该工作区的 trash/，同样不真删。 */
export function trashFile(w: WorkspacePaths, full: string) {
  const dest = path.join(w.root, "trash", `${stamp()}-${path.basename(full)}`)
  mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 })
  renameSync(full, dest)
  return dest
}
