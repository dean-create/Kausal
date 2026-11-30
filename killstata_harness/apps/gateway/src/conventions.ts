// 工作区“研究约定”：用户编辑的一份文本（标准误口径、样本筛选、变量命名等由用户自己写），
// 放在工作区根目录（沙箱的读写范围之外，模型读不到也写不了），新线程启动时通过开发者指令注入。
// 这里只提供机制，不预填任何口径。
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, renameSync, writeFileSync, type Stats } from "node:fs"
import path from "node:path"
import { isSecureFileStat, SAFE_READ_OPEN_FLAGS, safeRmSync } from "./lib/file-safety"
import type { WorkspacePaths } from "./workspaces"

export const MAX_CONVENTIONS_BYTES = 8 * 1024
export class ConventionsTooLarge extends Error { constructor(readonly bytes: number) { super(`研究约定不能超过 8KB（当前 ${(bytes / 1024).toFixed(1)}KB），请精简后再保存`) } }
export const conventionsFile = (w: WorkspacePaths) => path.join(w.root, "conventions.md")

export function readConventions(w: WorkspacePaths): string { try { return existsSync(conventionsFile(w)) ? readFileSync(conventionsFile(w), "utf8") : "" } catch { return "" } }
/** 超出上限直接拒绝（不截断）；全空白等同于清空（文件删除，不再注入）。 */
export function saveConventions(w: WorkspacePaths, text: string) {
  const bytes = Buffer.byteLength(text, "utf8")
  if (bytes > MAX_CONVENTIONS_BYTES) throw new ConventionsTooLarge(bytes)
  if (!text.trim()) { safeRmSync(conventionsFile(w), { force: true }); return }
  const tmp = conventionsFile(w) + ".tmp"; writeFileSync(tmp, text, { mode: 0o600 }); renameSync(tmp, conventionsFile(w))
}
export const CONVENTIONS_BEFORE = "\n\n## 研究约定（用户为本工作区写的，请遵守；用户在对话中当次明确提出不同要求时，以当次要求为准，并说明与约定的差异）\n"
export const CONVENTIONS_AFTER = ""
export function renderConventions(text: string, before = CONVENTIONS_BEFORE, after = CONVENTIONS_AFTER): string {
  const trimmed = text.trim(); return trimmed ? before + trimmed + after : ""
}
/** UI旧读取兼容；实际请求使用下面的严格原文读取。 */
export const conventionsSection = (w: WorkspacePaths) => renderConventions(readConventions(w))
export function readConventionsStrict(w: WorkspacePaths): string {
  const file = conventionsFile(w); let fd: number | undefined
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
