// Excel 输入的“读取说明”与“读取确认”。
// - 上传后在沙箱（repro 档案：输入只读、无网络）里解析文件，生成读取说明 inputs/.ks-meta/<文件>.profile.json。
// - 用户在界面上确认工作表、表头行等，写入 inputs/.ks-meta/<文件>.read.json（沙箱内只读，模型改不了）。
// - 有未确认的 Excel 时，后端拒绝开始研究（不靠提示词）。
// 引擎的 read_table 读到确认文件就照办；复现时同一份确认文件随输入目录一起可见，并计入输入哈希。
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { InputReadState } from "../../../packages/contract/src"
import { safeUnlinkSync } from "./lib/file-safety"
import type { WorkspacePaths } from "./workspaces"

export const EXCEL_EXT = new Set([".xlsx", ".xlsm", ".xls"])
export const needsConfirmation = (name: string) => EXCEL_EXT.has(path.extname(name).toLowerCase())
const meta = (w: WorkspacePaths) => path.join(w.inputs, ".ks-meta")
export const profilePath = (w: WorkspacePaths, name: string) => path.join(meta(w), `${name}.profile.json`)
export const specPath = (w: WorkspacePaths, name: string) => path.join(meta(w), `${name}.read.json`)

/** 正在解析的文件（进程内）。Gateway 重启后由文件列表接口按需补跑，不会永远停在“解析中”。 */
const running = new Set<string>()

export type Profiler = (file: string) => Promise<any>

function writeLocked(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true })
  if (existsSync(file)) chmodSync(file, 0o644)
  writeFileSync(file, JSON.stringify(value, null, 1))
  chmodSync(file, 0o444)
}

export function readProfile(w: WorkspacePaths, name: string): any | undefined {
  const f = profilePath(w, name)
  if (!existsSync(f)) return undefined
  try { return JSON.parse(readFileSync(f, "utf8")) } catch { return { error: "读取说明已损坏，请重新上传" } }
}
export function readSpec(w: WorkspacePaths, name: string): any | undefined {
  const f = specPath(w, name)
  if (!existsSync(f)) return undefined
  try { return JSON.parse(readFileSync(f, "utf8")) } catch { return undefined }
}

export function readState(w: WorkspacePaths, name: string): InputReadState | undefined {
  if (!needsConfirmation(name)) return undefined
  const prof = readProfile(w, name)
  if (!prof) return { status: "profiling" }
  if (prof.error) return { status: "failed", error: String(prof.error) }
  const warnings = (prof.warnings?.length ?? 0) + (prof.sheets ?? []).reduce((n: number, s: any) => n + (s.warnings?.length ?? 0), 0)
  const spec = readSpec(w, name)
  if (spec && spec.sha256 === prof.sha256) return { status: "confirmed", warnings, sheet: spec.sheet }
  return { status: "needs_confirmation", warnings }
}
const key = (w: WorkspacePaths, name: string) => `${w.inputs}::${name}`

/** 没有读取说明且不在解析中时，后台开始解析；完成后回调（用于通知前端刷新）。 */
export function ensureProfile(w: WorkspacePaths, name: string, profile: Profiler, done: () => void) {
  if (!needsConfirmation(name) || readProfile(w, name) || running.has(key(w, name))) return
  running.add(key(w, name))
  void profile(path.join(w.inputs, name))
    .then((p) => writeLocked(profilePath(w, name), p))
    .catch((e) => writeLocked(profilePath(w, name), { error: `解析失败：${String((e as Error).message ?? e).slice(0, 300)}` }))
    .finally(() => { running.delete(key(w, name)); done() })
}

/** 当前还没有确认读取方式的 Excel（含解析中、解析失败）。 */
export function unconfirmed(w: WorkspacePaths, names: string[]) {
  return names.filter((n) => needsConfirmation(n) && readState(w, n)?.status !== "confirmed")
}

export class SpecError extends Error {}
const int = (v: unknown, lo: number, hi: number, field: string) => {
  if (!Number.isInteger(v) || (v as number) < lo || (v as number) > hi) throw new SpecError(`${field} 必须是 ${lo}–${hi} 的整数`)
  return v as number
}

/** 校验并保存用户确认的读取方式。只接受读取说明里真实存在的工作表与列名。 */
export function saveSpec(w: WorkspacePaths, name: string, body: any) {
  const prof = readProfile(w, name)
  if (!prof) throw new SpecError("读取说明还没生成，请稍候")
  if (prof.error) throw new SpecError(`这个文件无法读取：${prof.error}`)
  const sheet = (prof.sheets ?? []).find((s: any) => s.name === body?.sheet)
  if (!sheet) throw new SpecError("请选择一个存在的工作表")
  const headerRows = int(body.headerRows, 0, 20, "表头行数")
  const footerRows = int(body.footerRows ?? 0, 0, 200, "尾注行数")
  const namesMode = body.namesMode === "combine" ? "combine" : "row"
  const nameRow = headerRows ? int(body.nameRow ?? 1, 1, headerRows, "列名所在行") : null
  if (headerRows + footerRows > sheet.rows) throw new SpecError("表头与尾注行数之和超过了工作表行数")
  const textColumns = Array.isArray(body.textColumns) ? body.textColumns.map(String).slice(0, 200) : []
  const textColumnIndexes = Array.isArray(body.textColumnIndexes) ? body.textColumnIndexes.map((i: unknown) => int(i, 0, Math.max(0, sheet.cols - 1), "按文本读的列")).slice(0, 200) : []
  const spec = { sha256: prof.sha256, sheet: sheet.name, headerRows, nameRow, namesMode: headerRows ? namesMode : null, footerRows, textColumns, textColumnIndexes, confirmedBy: "user" }
  writeLocked(specPath(w, name), spec)
  return spec
}

export function removeReadMeta(w: WorkspacePaths, name: string, platform: NodeJS.Platform = process.platform) {
  for (const f of [profilePath(w, name), specPath(w, name)]) if (existsSync(f)) { try { safeUnlinkSync(f, platform) } catch {} }
}
