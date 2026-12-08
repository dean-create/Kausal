// 全局“研究约定”：用户编辑的一份文本（标准误口径、样本筛选、变量命名等由用户自己写），
// 放在数据根目录（沙箱的读写范围之外，模型读不到也写不了），每轮通过开发者指令注入。
// 这里只提供机制，不预填任何口径。
import { createHash } from "node:crypto"
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, type Stats } from "node:fs"
import path from "node:path"
import { paths } from "./config"
import { atomicWriteFileSync, isSecureFileStat, SAFE_READ_OPEN_FLAGS, safeRmSync } from "./lib/file-safety"
import { listWorkspaces, workspacePaths, type WorkspacePaths } from "./workspaces"

export const MAX_CONVENTIONS_BYTES = 8 * 1024
export const EMPTY_CONVENTIONS_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
const SHA256_RE = /^[a-f0-9]{64}$/
export class ConventionsTooLarge extends Error { constructor(readonly bytes: number) { super(`研究约定不能超过 8KB（当前 ${(bytes / 1024).toFixed(1)}KB），请精简后再保存`) } }
export class ConventionsRevisionConflict extends Error {
  readonly status = 409
  readonly code = "revision_conflict"
  constructor(readonly currentRevision: number) {
    super("内容已被其他窗口更新，请刷新后再保存")
  }
}
export const conventionsFile = (w: WorkspacePaths) => path.join(w.root, "conventions.md")
export const globalConventionsFile = () => path.join(paths.data, "conventions.md")
export const globalConventionsMetaFile = () => path.join(paths.data, "conventions.meta.json")
export const conventionSnapshotsDir = () => path.join(paths.data, "conventions-snapshots")

function readConventionsRevisionAt(metaFile: string, contentFile: string): number {
  try {
    if (existsSync(metaFile)) {
      const parsed = JSON.parse(readFileSync(metaFile, "utf8")) as { revision?: unknown }
      if (typeof parsed?.revision === "number" && Number.isSafeInteger(parsed.revision) && parsed.revision >= 0) {
        return parsed.revision
      }
    }
  } catch { /* fall through */ }
  return existsSync(contentFile) ? 1 : 0
}

function writeConventionsRevisionAt(metaFile: string, revision: number): void {
  mkdirSync(path.dirname(metaFile), { recursive: true, mode: 0o700 })
  atomicWriteFileSync(metaFile, JSON.stringify({ version: 1, revision }, null, 2) + "\n", { mode: 0o600 })
}

function readConventionsAt(file: string): string {
  try { return existsSync(file) ? readFileSync(file, "utf8") : "" } catch { return "" }
}
function saveConventionsAt(file: string, text: string) {
  const bytes = Buffer.byteLength(text, "utf8")
  if (bytes > MAX_CONVENTIONS_BYTES) throw new ConventionsTooLarge(bytes)
  if (!text.trim()) { safeRmSync(file, { force: true }); return }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  atomicWriteFileSync(file, text, { mode: 0o600 })
}
function readConventionsStrictAt(file: string): string {
  let fd: number | undefined
  const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode, s.nlink].join(":")
  try {
    let expected
    try { expected = lstatSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error }
    if (!isSecureFileStat(expected)) throw Error()
    if (expected.size > MAX_CONVENTIONS_BYTES) throw new ConventionsTooLarge(expected.size)
    fd = openSync(file, SAFE_READ_OPEN_FLAGS)
    const before = fstatSync(fd); if (stamp(before) !== stamp(expected)) throw Error()
    const buffer = Buffer.alloc(MAX_CONVENTIONS_BYTES + 1); let length = 0, n
    while (length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, length)) > 0) length += n
    if (length > MAX_CONVENTIONS_BYTES) throw new ConventionsTooLarge(length)
    if (length !== before.size || stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(lstatSync(file))) throw Error()
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length))
    if (text.includes("\0")) throw Error()
    return text
  } catch (error) { if (error instanceof ConventionsTooLarge) throw error; throw new Error("研究约定无法读取，请检查文件后重试。") }
  finally { if (fd !== undefined) closeSync(fd) }
}

export const readGlobalConventions = () => readConventionsAt(globalConventionsFile())
export const readGlobalConventionsRevision = () => readConventionsRevisionAt(globalConventionsMetaFile(), globalConventionsFile())
export function saveGlobalConventions(text: string, opts?: { expectedRevision?: number }): { revision: number } {
  const currentRevision = readGlobalConventionsRevision()
  if (opts?.expectedRevision !== undefined && opts.expectedRevision !== currentRevision) {
    throw new ConventionsRevisionConflict(currentRevision)
  }
  saveConventionsAt(globalConventionsFile(), text)
  const nextRevision = currentRevision + 1
  writeConventionsRevisionAt(globalConventionsMetaFile(), nextRevision)
  return { revision: nextRevision }
}
export const readGlobalConventionsStrict = () => readConventionsStrictAt(globalConventionsFile())

/** 按内容寻址（CAS）把约定快照存入数据根目录（沙箱外），空串返回空串 SHA-256 且不写文件。 */
export function recordConventionSnapshot(text: string): string {
  if (!text) return EMPTY_CONVENTIONS_SHA256
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex")
  const dir = conventionSnapshotsDir()
  const target = path.join(dir, `${sha256}.md`)
  if (!existsSync(target)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    atomicWriteFileSync(target, text, { mode: 0o600 })
  }
  return sha256
}

/** 根据 SHA-256 安全读取约定快照原文；校验哈希格式，缺失或非法返空串。 */
export function readConventionSnapshot(sha256?: string): string {
  if (!sha256 || !SHA256_RE.test(sha256) || sha256 === EMPTY_CONVENTIONS_SHA256) return ""
  const target = path.join(conventionSnapshotsDir(), `${sha256}.md`)
  try { return readConventionsStrictAt(target) } catch { return "" }
}

/** 严格读取全局研究约定；若全局不存在且旧工作区 conventions.md 存在，自动迁移至全局并将旧文件移入 trash/。 */
export function resolveEffectiveConventionsStrict(w?: WorkspacePaths): string {
  const globalFile = globalConventionsFile()
  const globalText = readConventionsStrictAt(globalFile)
  if (existsSync(globalFile)) return globalText
  if (!w) return ""
  const legacyFile = conventionsFile(w)
  const legacyText = readConventionsStrictAt(legacyFile)
  if (!existsSync(legacyFile)) return ""
  if (legacyText.trim()) {
    saveGlobalConventions(legacyText)
    const trashDir = path.join(paths.data, "trash")
    mkdirSync(trashDir, { recursive: true, mode: 0o700 })
    const trashTarget = path.join(trashDir, `${Date.now()}-${path.basename(w.root)}-conventions.md`)
    renameSync(legacyFile, trashTarget)
  }
  return legacyText
}

/** 非抛错版读取（供旧调用方兼容）。 */
export function resolveEffectiveConventions(w?: WorkspacePaths): string {
  try { return resolveEffectiveConventionsStrict(w) } catch { return readGlobalConventions() }
}

/** 纯只读全局约定视图（供 GET 接口使用：零写盘，损坏或超限时显式返回 corruptError）。 */
export function readGlobalConventionsView(): { text: string; maxBytes: number; revision: number; corruptError?: string } {
  const revision = readGlobalConventionsRevision()
  try {
    return { text: readGlobalConventionsStrict(), maxBytes: MAX_CONVENTIONS_BYTES, revision }
  } catch (error) {
    return {
      text: "",
      maxBytes: MAX_CONVENTIONS_BYTES,
      revision,
      corruptError: error instanceof Error ? error.message : "研究约定无法读取，请检查文件后重试。",
    }
  }
}

/** Gateway 启动时一次性扫描全部旧工作区 conventions.md 并无损合并至全局；超 8KB 的旧文件原位保留不丢失。 */
export function migrateAllLegacyConventions(): { migrated: number; skipped: number } {
  if (existsSync(globalConventionsFile())) return { migrated: 0, skipped: 0 }
  const workspaces = listWorkspaces().sort((a, b) => (a.createdAt - b.createdAt) || a.id.localeCompare(b.id))
  const candidates: Array<{ id: string; name: string; file: string; text: string }> = []
  let skipped = 0
  for (const ws of workspaces) {
    const wp = workspacePaths(ws.id)
    const file = conventionsFile(wp)
    if (!existsSync(file)) continue
    try {
      const text = readConventionsStrictAt(file)
      if (text.trim()) candidates.push({ id: ws.id, name: ws.name || ws.id, file, text: text.trim() })
    } catch {
      skipped++
    }
  }
  if (candidates.length === 0) return { migrated: 0, skipped }
  const trashDir = path.join(paths.data, "trash")
  const moveToTrash = (item: { id: string; file: string }) => {
    mkdirSync(trashDir, { recursive: true, mode: 0o700 })
    renameSync(item.file, path.join(trashDir, `${Date.now()}-${item.id}-conventions.md`))
  }
  if (candidates.length === 1) {
    const only = candidates[0]!
    saveGlobalConventions(only.text)
    moveToTrash(only)
    return { migrated: 1, skipped }
  }
  const mergedItems: typeof candidates = []
  let merged = ""
  for (const item of candidates) {
    const section = `### 原项目：${item.name}\n\n${item.text}`
    const next = merged ? `${merged}\n\n---\n\n${section}` : section
    if (Buffer.byteLength(next, "utf8") <= MAX_CONVENTIONS_BYTES) {
      merged = next
      mergedItems.push(item)
    } else {
      skipped++
    }
  }
  if (mergedItems.length > 0) {
    saveGlobalConventions(merged)
    for (const item of mergedItems) moveToTrash(item)
  }
  return { migrated: mergedItems.length, skipped }
}

export const readConventions = (w: WorkspacePaths) => readConventionsAt(conventionsFile(w))
/** 超出上限直接拒绝（不截断）；全空白等同于清空（文件删除，不再注入）。 */
export const saveConventions = (w: WorkspacePaths, text: string) => saveConventionsAt(conventionsFile(w), text)
export const CONVENTIONS_BEFORE = "\n\n## 研究约定（用户写的全局研究约定，请遵守；用户在对话中当次明确提出不同要求时，以当次要求为准，并说明与约定的差异）\n"
export const CONVENTIONS_AFTER = ""
export function renderConventions(text: string, before = CONVENTIONS_BEFORE, after = CONVENTIONS_AFTER): string {
  const trimmed = text.trim(); return trimmed ? before + trimmed + after : ""
}
/** UI旧读取兼容；实际请求使用下面的严格原文读取。 */
export const conventionsSection = (w: WorkspacePaths) => renderConventions(readConventions(w))
export const readConventionsStrict = (w: WorkspacePaths) => readConventionsStrictAt(conventionsFile(w))
