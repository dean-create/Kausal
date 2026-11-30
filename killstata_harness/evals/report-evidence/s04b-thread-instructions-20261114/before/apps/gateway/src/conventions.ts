// 工作区“研究约定”：用户编辑的一份文本（标准误口径、样本筛选、变量命名等由用户自己写），
// 放在工作区根目录（沙箱的读写范围之外，模型读不到也写不了），新线程启动时通过开发者指令注入。
// 这里只提供机制，不预填任何口径。
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { WorkspacePaths } from "./workspaces"

export const MAX_CONVENTIONS_BYTES = 8 * 1024
export class ConventionsTooLarge extends Error { constructor(readonly bytes: number) { super(`研究约定不能超过 8KB（当前 ${(bytes / 1024).toFixed(1)}KB），请精简后再保存`) } }
export const conventionsFile = (w: WorkspacePaths) => path.join(w.root, "conventions.md")

export function readConventions(w: WorkspacePaths): string { try { return existsSync(conventionsFile(w)) ? readFileSync(conventionsFile(w), "utf8") : "" } catch { return "" } }
/** 超出上限直接拒绝（不截断）；全空白等同于清空（文件删除，不再注入）。 */
export function saveConventions(w: WorkspacePaths, text: string) {
  const bytes = Buffer.byteLength(text, "utf8")
  if (bytes > MAX_CONVENTIONS_BYTES) throw new ConventionsTooLarge(bytes)
  if (!text.trim()) { rmSync(conventionsFile(w), { force: true }); return }
  const tmp = conventionsFile(w) + ".tmp"; writeFileSync(tmp, text, { mode: 0o600 }); renameSync(tmp, conventionsFile(w))
}
/** 注入到开发者指令的片段；没有内容时为空串。 */
export function conventionsSection(w: WorkspacePaths): string {
  const text = readConventions(w).trim(); if (!text) return ""
  return `\n\n## 研究约定（用户为本工作区写的，请遵守；用户在对话中当次明确提出不同要求时，以当次要求为准，并说明与约定的差异）\n${text}`
}
