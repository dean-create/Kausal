import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import type { WorkspaceInfo } from "../../../packages/contract/src"
import { paths } from "./config"
import { captureProductSnapshot, cloneProductSnapshot, readProductSnapshot, ExecutionSnapshotError, type ProductSnapshotRef } from "./execution-snapshot"
import { captureWorkspaceInstructions } from "./instruction-snapshots"
import { developerInstructionsBase } from "./codex-home"
import { CONVENTIONS_BEFORE, CONVENTIONS_AFTER } from "./conventions"
import { safeRmSync } from "./lib/file-safety"
import { validateBoundSourceDir } from "./local-files"

export type WorkspacePaths = { root: string; inputs: string; outputs: string; deliveries: string; repro: string; codexHome: string; pydeps?: string }
const SOURCE_DIR_FILE = "source-dir.json"

export function writeWorkspaceSourceDir(w: WorkspacePaths, sourceDir: string): void {
  const file = path.join(w.root, SOURCE_DIR_FILE)
  writeFileSync(file, JSON.stringify({ schema: "killstata_source_dir", version: 1, path: sourceDir }), { mode: 0o600 })
}

export function readWorkspaceSourceDir(w: WorkspacePaths | string): string | undefined {
  const rootDir = typeof w === "string" ? w : w.root
  const file = path.join(rootDir, SOURCE_DIR_FILE)
  if (!existsSync(file)) return undefined
  try {
    const st = lstatSync(file)
    if (!st.isFile() || st.isSymbolicLink() || st.size > 16_384) return undefined
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { schema?: unknown; version?: unknown; path?: unknown }
    if (parsed?.schema !== "killstata_source_dir" || parsed?.version !== 1) return undefined
    return validateBoundSourceDir(parsed.path, { extraDenied: [paths.harnessRoot] })
  } catch {
    return undefined
  }
}

export function ensureWorkdirLink(w: WorkspacePaths, sourceDir?: string): string | undefined {
  const valid = sourceDir ? validateBoundSourceDir(sourceDir, { extraDenied: [paths.harnessRoot] }) : readWorkspaceSourceDir(w)
  if (!valid) return undefined
  const linkPath = path.join(w.root, "workdir")
  try {
    const st = lstatSync(linkPath)
    if (st.isSymbolicLink()) {
      const current = readlinkSync(linkPath)
      if (path.resolve(path.dirname(linkPath), current) === valid) return linkPath
      unlinkSync(linkPath)
    } else {
      return undefined
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return undefined
  }
  try {
    symlinkSync(valid, linkPath, process.platform === "win32" ? "junction" : "dir")
    return linkPath
  } catch {
    return undefined
  }
}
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
export function createWorkspace(
  name: string,
  product?: ProductSnapshotRef,
  beforePublish?: (paths: WorkspacePaths) => void,
  options?: { sourceDir?: string },
): WorkspaceInfo {
  let fixed: ProductSnapshotRef | undefined
  if (product !== undefined) {
    if (!product || typeof product !== "object" || Array.isArray(product) || Object.keys(product).length !== 2 || !Object.hasOwn(product, "directory") || !Object.hasOwn(product, "expectedDigest")
      || typeof product.directory !== "string" || typeof product.expectedDigest !== "string") throw new ExecutionSnapshotError("snapshot_invalid")
    fixed = { directory: product.directory, expectedDigest: product.expectedDigest }
  }
  const boundSourceDir = options?.sourceDir ? validateBoundSourceDir(options.sourceDir, { extraDenied: [paths.harnessRoot] }) : undefined
  const info: WorkspaceInfo = { id: randomUUID(), name: name.trim().slice(0, 80) || "未命名研究", createdAt: Date.now() }
  const p = workspacePaths(info.id)
  for (const d of [p.inputs, p.outputs, p.deliveries, p.repro, p.pydeps!, path.join(p.codexHome, "home")]) mkdirSync(d, { recursive: true, mode: 0o700 })
  if (boundSourceDir) {
    writeWorkspaceSourceDir(p, boundSourceDir)
    ensureWorkdirLink(p, boundSourceDir)
  }
  // harness-product 保存完整静态产品快照（供逐回合/逐研究动态技能路由筛选物化使用，不得在创建时裁减）。
  const canonical = path.join(p.codexHome, "harness-product")
  if (fixed) cloneProductSnapshot(canonical, fixed.directory, fixed.expectedDigest)
  else captureProductSnapshot(canonical, { baseInstructions: paths.baseInstructions, compactPrompt: paths.compactPrompt, skills: paths.skills })
  captureWorkspaceInstructions(p, { developerBase: developerInstructionsBase(p), conventionsBefore: CONVENTIONS_BEFORE, conventionsAfter: CONVENTIONS_AFTER })
  beforePublish?.(p)
  if (fixed && readProductSnapshot(canonical)?.digest !== fixed.expectedDigest) throw new ExecutionSnapshotError("snapshot_changed")
  writeFileSync(path.join(p.root, "workspace.json"), JSON.stringify(info))
  return boundSourceDir ? { ...info, sourceDir: boundSourceDir } : info
}
export function listWorkspaces(): WorkspaceInfo[] {
  if (!existsSync(root())) return []
  return readdirSync(root()).filter(validWorkspaceId).flatMap((id) => {
    const dir = path.join(root(), id)
    const f = path.join(dir, "workspace.json")
    if (!existsSync(f)) return []
    const info = JSON.parse(readFileSync(f, "utf8")) as WorkspaceInfo
    const sourceDir = readWorkspaceSourceDir(dir)
    return [sourceDir ? { ...info, sourceDir } : info]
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
  const dir = path.join(root(), id)
  const f = path.join(dir, "workspace.json")
  const info = { ...(JSON.parse(readFileSync(f, "utf8")) as WorkspaceInfo), name: cleanName(name) }
  const tmp = f + ".tmp"; writeFileSync(tmp, JSON.stringify(info)); renameSync(tmp, f)
  const sourceDir = readWorkspaceSourceDir(dir)
  return sourceDir ? { ...info, sourceDir } : info
}
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-")

function isTempDataDir(dir: string): boolean {
  const resolved = path.resolve(dir)
  const candidates = [tmpdir(), "/tmp", "/private/tmp"]
  try { candidates.push(realpathSync(tmpdir())) } catch {}
  return candidates.some((base) => {
    const norm = path.resolve(base)
    return resolved === norm || resolved.startsWith(norm + path.sep)
  })
}

function moveDirSafely(src: string, dest: string) {
  mkdirSync(path.dirname(dest), { recursive: true })
  try {
    renameSync(src, dest)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err
    cpSync(src, dest, { recursive: true, verbatimSymlinks: true })
    safeRmSync(src, { recursive: true, force: true })
  }
}

function unlinkWorkdirSymlink(wsDir: string) {
  const link = path.join(wsDir, "workdir")
  try {
    if (lstatSync(link).isSymbolicLink()) unlinkSync(link)
  } catch { /* 不存在或已移除 */ }
}

function friendlyTrashFolderName(wsDir: string, id: string): string {
  let rawName = ""
  try {
    const info = JSON.parse(readFileSync(path.join(wsDir, "workspace.json"), "utf8")) as { name?: unknown }
    if (typeof info?.name === "string") rawName = info.name
  } catch {}
  const safeName = rawName.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/^\.+/, "").trim().slice(0, 40)
  return safeName ? `Kausal-${safeName}-${stamp()}-${id.slice(0, 8)}` : `Kausal-workspace-${stamp()}-${id.slice(0, 8)}`
}

function hasVisibleUserFiles(dir: string): boolean {
  try {
    if (!existsSync(dir)) return false
    return readdirSync(dir).some((name) => !name.startsWith("."))
  } catch {
    return false
  }
}

function stripInternalRuntimeCache(wsDir: string) {
  for (const name of ["codex-home", "repro", "pydeps", "answer-receipts", "outcomes", "usage", "thread-bindings.json", "thread-forks.json", "turn-meta.json"]) {
    try {
      const target = path.join(wsDir, name)
      if (existsSync(target)) rmSync(target, { recursive: true, force: true })
    } catch {}
  }
}

/**
 * 删除/移除项目：
 * - 关联本地源文件夹的项目（存在 source-dir.json）或不含任何用户上传/生成产物的空项目：仅归入应用内部 trash/，不污染系统回收站；
 * - 含真实用户文件的独立项目：剥离 codex-home/repro/pydeps 等后台运行缓存后，将干净的用户文件移入本机系统回收站；
 * - 移动前自动剥离 workdir 软链接以防误伤原本地目录；临时测试目录或系统回收站不可用时安全回退至数据目录 trash/。
 */
export function trashWorkspaceWithTarget(id: string): { dest: string; target: "system_trash" | "data_trash" } {
  if (!workspaceExists(id)) throw new Error("工作区不存在")
  const wsDir = path.join(root(), id)
  const hasSourceDir = existsSync(path.join(wsDir, "source-dir.json"))
  const hasUserContent =
    hasVisibleUserFiles(path.join(wsDir, "inputs")) ||
    hasVisibleUserFiles(path.join(wsDir, "outputs")) ||
    hasVisibleUserFiles(path.join(wsDir, "deliveries"))
  unlinkWorkdirSymlink(wsDir)

  const fallbackToDataTrash = (): { dest: string; target: "data_trash" } => {
    const dest = path.join(paths.data, "trash", `${stamp()}-workspace-${id}`)
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 })
    renameSync(wsDir, dest)
    return { dest, target: "data_trash" }
  }

  // 关联本地文件夹的项目（仅从列表移除）或无用户文件的空项目：直接归入应用内部 trash/，不往系统废纸篓倒后台缓存
  if (hasSourceDir || !hasUserContent) {
    return fallbackToDataTrash()
  }

  const overrideTrash = process.env.KAUSAL_SYSTEM_TRASH_DIR?.trim()
  if (!overrideTrash && isTempDataDir(paths.data)) {
    return fallbackToDataTrash()
  }

  stripInternalRuntimeCache(wsDir)
  const folderName = friendlyTrashFolderName(wsDir, id)
  try {
    if (overrideTrash) {
      const dest = path.join(path.resolve(overrideTrash), folderName)
      moveDirSafely(wsDir, dest)
      return { dest, target: "system_trash" }
    }
    if (process.platform === "darwin") {
      const trashRoot = path.join(homedir(), ".Trash")
      if (!existsSync(trashRoot)) return fallbackToDataTrash()
      const dest = path.join(trashRoot, folderName)
      moveDirSafely(wsDir, dest)
      return { dest, target: "system_trash" }
    }
    if (process.platform === "win32") {
      const staged = path.join(root(), folderName)
      renameSync(wsDir, staged)
      const res = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:KS_TRASH_TARGET, 'OnlyErrorDialogs', 'SendToRecycleBin')",
        ],
        { env: { ...process.env, KS_TRASH_TARGET: staged }, windowsHide: true, timeout: 15000 },
      )
      if (res.status === 0 && !existsSync(staged)) {
        return { dest: staged, target: "system_trash" }
      }
      if (existsSync(staged)) {
        const dest = path.join(paths.data, "trash", `${stamp()}-workspace-${id}`)
        mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 })
        renameSync(staged, dest)
        return { dest, target: "data_trash" }
      }
      return { dest: staged, target: "system_trash" }
    }
    const xdgData = process.env.XDG_DATA_HOME?.trim() || path.join(homedir(), ".local", "share")
    const filesDir = path.join(xdgData, "Trash", "files")
    const infoDir = path.join(xdgData, "Trash", "info")
    mkdirSync(filesDir, { recursive: true })
    mkdirSync(infoDir, { recursive: true })
    const dest = path.join(filesDir, folderName)
    moveDirSafely(wsDir, dest)
    const deletionDate = new Date().toISOString().replace(/\.\d+Z$/, "")
    writeFileSync(
      path.join(infoDir, `${folderName}.trashinfo`),
      `[Trash Info]\nPath=${encodeURI(wsDir)}\nDeletionDate=${deletionDate}\n`,
      "utf8",
    )
    return { dest, target: "system_trash" }
  } catch {
    return fallbackToDataTrash()
  }
}

/** 删除 = 移入回收站（或临时测试目录 trash/）；保留兼容签名。 */
export function trashWorkspace(id: string) {
  return trashWorkspaceWithTarget(id).dest
}
/** 工作区内的文件移入该工作区的 trash/，同样不真删。 */
export function trashFile(w: WorkspacePaths, full: string) {
  const dest = path.join(w.root, "trash", `${stamp()}-${path.basename(full)}`)
  mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 })
  renameSync(full, dest)
  return dest
}
