// 工作区产物/输入/源文件的系统打开与访达定位：严格实路径、禁符号链接、禁止用系统默认程序执行脚本或可执行文件。
import { spawn } from "node:child_process"
import { lstatSync, realpathSync } from "node:fs"
import path from "node:path"
import { deliveryById, resolveOutput } from "./delivery"
import {
  defaultRoots,
  deniedWithExtra,
  isPathInside,
  LocalFileError,
  type LocalRoots,
  resolveSafeSourceFile,
} from "./local-files"
import type { WorkspacePaths } from "./workspaces"

export type WorkspaceFileActionScope = "outputs" | "deliveries" | "inputs" | "source"
export type WorkspaceFileActionKind = "open" | "reveal"

const VALID_SCOPES = new Set<WorkspaceFileActionScope>(["outputs", "deliveries", "inputs", "source"])
const VALID_ACTIONS = new Set<WorkspaceFileActionKind>(["open", "reveal"])
const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * 仅允许调用系统默认软件打开非可执行、无宏/主动脚本风险的数据、文档、图表与归档文件；
 * 脚本（.py/.sh/.do）、含宏表格（.xlsm）、主动 HTML/SVG（.html/.htm/.svg）与可执行程序一律拒绝 open（仅允许 reveal）。
 */
export const SAFE_SYSTEM_OPEN_EXTS = new Set([
  ".csv",
  ".tsv",
  ".xlsx",
  ".xls",
  ".dta",
  ".sav",
  ".zsav",
  ".parquet",
  ".pq",
  ".pdf",
  ".docx",
  ".doc",
  ".rtf",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".md",
  ".txt",
  ".json",
  ".tex",
  ".zip",
])

export function isSafeSystemOpenPath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase()
  return Boolean(ext) && SAFE_SYSTEM_OPEN_EXTS.has(ext)
}

function assertCleanRelPath(raw: unknown): string {
  if (typeof raw !== "string") throw new LocalFileError(400, "缺少有效的文件路径")
  const norm = raw.replaceAll("\\", "/").replace(/^\/+/, "").trim()
  if (!norm || norm.includes("\0") || path.isAbsolute(raw)) throw new LocalFileError(400, "文件路径无效")
  const segs = norm.split("/")
  if (segs.some((s) => !s || s === "." || s === "..")) throw new LocalFileError(400, "文件路径不允许包含越界片段")
  return segs.join("/")
}

function assertNonSymlinkDir(dir: string, missingMsg: string): string {
  let st
  try {
    st = lstatSync(dir)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    throw new LocalFileError(code === "EACCES" ? 403 : 404, code === "EACCES" ? "没有权限读取目录" : missingMsg)
  }
  if (st.isSymbolicLink()) throw new LocalFileError(403, "不允许打开符号链接")
  if (!st.isDirectory()) throw new LocalFileError(404, missingMsg)
  return realpathSync(dir)
}

function resolveRegularNonSymlinkUnder(baseDir: string, relPosix: string): string {
  const baseReal = assertNonSymlinkDir(baseDir, "目标目录不存在")
  const parts = relPosix.split("/")
  let cursor = baseReal
  for (let i = 0; i < parts.length; i++) {
    cursor = path.join(cursor, parts[i]!)
    let st
    try {
      st = lstatSync(cursor)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      throw new LocalFileError(code === "EACCES" ? 403 : 404, code === "EACCES" ? "没有权限读取文件" : "文件不存在")
    }
    if (st.isSymbolicLink()) throw new LocalFileError(403, "不允许打开符号链接")
    if (i < parts.length - 1) {
      if (!st.isDirectory()) throw new LocalFileError(404, "文件不存在")
    } else if (!st.isFile()) {
      throw new LocalFileError(400, "目标不是普通文件")
    }
  }
  const realFile = realpathSync(cursor)
  if (!isPathInside(realFile, baseReal) || realFile === baseReal) {
    throw new LocalFileError(403, "文件路径超出工作区范围")
  }
  return realFile
}

export function resolveWorkspaceFileAction(
  w: WorkspacePaths,
  raw: unknown,
  opts: { sourceDir?: string; roots?: LocalRoots; extraDenied?: string[] } = {},
): { full: string; action: WorkspaceFileActionKind } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new LocalFileError(400, "请求参数无效")
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (key !== "scope" && key !== "path" && key !== "action" && key !== "deliveryId") {
      throw new LocalFileError(400, `包含不支持的参数：${key}`)
    }
  }
  if (typeof obj.scope !== "string" || !VALID_SCOPES.has(obj.scope as WorkspaceFileActionScope)) {
    throw new LocalFileError(400, "不支持的文件作用域")
  }
  if (typeof obj.action !== "string" || !VALID_ACTIONS.has(obj.action as WorkspaceFileActionKind)) {
    throw new LocalFileError(400, "action 只能是 open 或 reveal")
  }
  const scope = obj.scope as WorkspaceFileActionScope
  const action = obj.action as WorkspaceFileActionKind
  const rel = assertCleanRelPath(obj.path)

  let full: string
  if (scope === "source") {
    if (!opts.sourceDir) throw new LocalFileError(404, "项目未绑定本地工作目录")
    full = resolveSafeSourceFile(opts.sourceDir, rel, opts).full
  } else if (scope === "outputs") {
    full = resolveRegularNonSymlinkUnder(w.outputs, rel)
    try {
      resolveOutput(w, rel)
    } catch {
      throw new LocalFileError(404, "输出文件不存在")
    }
  } else if (scope === "inputs") {
    full = resolveRegularNonSymlinkUnder(w.inputs, rel)
  } else {
    if (typeof obj.deliveryId !== "string" || !UUID_ID.test(obj.deliveryId)) {
      throw new LocalFileError(400, "交付文件必须提供有效的 deliveryId")
    }
    const delivery = deliveryById(w, obj.deliveryId)
    if (!delivery || !delivery.files.some((f) => f.path === rel)) {
      throw new LocalFileError(404, "交付清单中不存在该文件")
    }
    const deliveriesReal = assertNonSymlinkDir(w.deliveries, "交付目录不存在")
    const deliveryDir = assertNonSymlinkDir(path.join(deliveriesReal, obj.deliveryId), "交付目录不存在")
    if (!isPathInside(deliveryDir, deliveriesReal)) throw new LocalFileError(403, "交付目录超出工作区范围")
    const filesDir = assertNonSymlinkDir(path.join(deliveryDir, "files"), "交付快照目录不存在")
    if (!isPathInside(filesDir, deliveryDir)) throw new LocalFileError(403, "交付快照目录超出工作区范围")
    full = resolveRegularNonSymlinkUnder(filesDir, rel)
  }

  if (scope === "source" && deniedWithExtra(full, opts.roots ?? defaultRoots(), opts.extraDenied)) {
    throw new LocalFileError(403, "这个位置的文件不能访问")
  }

  if (action === "open" && !isSafeSystemOpenPath(full)) {
    throw new LocalFileError(
      403,
      "为保障安全，仅允许用默认软件打开数据、文档、图表或压缩包；脚本与含宏/网页文件请在文件管理器中查看。",
    )
  }

  return { full, action }
}

/** 仅传参数数组执行系统默认打开或在文件管理器中高亮选中文件（零 shell 拼接，Windows 隐藏黑框且兼容含空格路径）。 */
export function executeWorkspaceFileAction(full: string, action: WorkspaceFileActionKind): void {
  if ((process.env.KAUSAL_NO_OPEN ?? process.env.KILLSTATA_NO_OPEN) === "1") return
  if (/[\0\r\n]/.test(full)) throw new LocalFileError(400, "文件路径包含非法控制字符")
  let file: string
  let args: string[]
  let windowsVerbatimArguments = false
  if (process.platform === "darwin") {
    file = "open"
    args = action === "reveal" ? ["-R", full] : [full]
  } else if (process.platform === "win32") {
    file = "explorer.exe"
    if (action === "reveal") {
      if (full.includes('"')) throw new LocalFileError(400, "文件路径包含非法字符")
      args = [`/select,"${full}"`]
      windowsVerbatimArguments = true
    } else {
      args = [full]
    }
  } else {
    file = "xdg-open"
    args = [action === "reveal" ? path.dirname(full) : full]
  }
  const child = spawn(file, args, {
    stdio: "ignore",
    detached: process.platform !== "win32",
    windowsHide: process.platform === "win32",
    ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  })
  child.unref()
}
