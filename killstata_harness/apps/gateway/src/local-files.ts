// 选本机目录里的数据文件导入工作区（只读来源）：浏览本机目录、把选中的数据文件复制进工作区的输入目录。
// 边界（有失败测试守着，test/local-files.test.ts）：
//   - 只列目录和数据文件；不跟随符号链接；隐藏文件不列
//   - 密钥目录（~/.ssh 等）、~/.codex、我们自己的数据目录整棵不能列、不能导入（按真实路径判断，符号链接和 .. 绕不过）
//   - 导入是复制，原文件不被改；工作区里同名文件不覆盖；复制出来的文件只读
import { constants, chmodSync, copyFileSync, linkSync, lstatSync, readdirSync, realpathSync, statSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { dataDir, runtimeDir } from "./env"
import type { WorkspacePaths } from "./workspaces"

export class LocalFileError extends Error { constructor(readonly status: number, message: string) { super(message) } }
export type LocalRoots = { home: string; denied: string[] }
/** 和网页“上传数据”能选的类型一致。 */
export const IMPORT_EXTS = new Set([".csv", ".tsv", ".xlsx", ".xls", ".dta", ".parquet", ".txt", ".json"])
const MAX_ENTRIES = 500

export function defaultRootsFor(opts: {
  platform?: NodeJS.Platform
  home?: string
  env?: NodeJS.ProcessEnv
  data?: string
  runtime?: string
} = {}): LocalRoots {
  const platform = opts.platform ?? process.platform
  const home = opts.home ?? homedir()
  const env = opts.env ?? process.env
  const data = opts.data ?? dataDir()
  const runtime = opts.runtime ?? runtimeDir()
  const join = platform === "win32" ? path.win32.join : path.join
  const commonDenied = [[".ssh"], [".gnupg"], [".aws"], [".azure"], [".codex"], [".config"], [".kube"], [".docker"], ["Library", "Keychains"]].map((parts) => join(home, ...parts))
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || env.LocalAppData || join(home, "AppData", "Local")
    const appData = env.APPDATA || env.AppData || join(home, "AppData", "Roaming")
    const sysRoot = env.SystemRoot || env.SYSTEMROOT || env.WINDIR || "C:\\Windows"
    const winDenied = [
      join(localAppData, "Microsoft", "Credentials"),
      join(localAppData, "Microsoft", "Vault"),
      join(appData, "Microsoft", "Credentials"),
      join(appData, "Microsoft", "Protect"),
      join(appData, "Microsoft", "SystemCertificates"),
      sysRoot,
    ]
    return { home, denied: [...commonDenied, ...winDenied, data, runtime] }
  }
  return { home, denied: [...commonDenied, "/etc", "/private/etc", data, runtime] }
}
export const defaultRoots = () => defaultRootsFor()

function real(p: string): string {
  try { return realpathSync(p) } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    throw new LocalFileError(code === "EACCES" ? 403 : 404, code === "EACCES" ? "没有权限读取" : "路径不存在")
  }
}
function absolute(arg: string): string {
  if (typeof arg !== "string" || !arg || arg.includes("\0")) throw new LocalFileError(400, "路径无效")
  if (!path.isAbsolute(arg)) throw new LocalFileError(400, "需要绝对路径")
  return path.normalize(arg)
}
const resolved = (p: string) => { try { return realpathSync(p) } catch { return path.resolve(p) } }
function normalizeForInside(x: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    let n = path.win32.normalize(x.replaceAll("/", "\\"))
    const rootLen = path.win32.parse(n).root.length
    while (n.length > rootLen && n.endsWith("\\")) n = n.slice(0, -1)
    return n.toLowerCase()
  }
  let n = path.posix.normalize(x)
  const rootLen = path.posix.parse(n).root.length
  while (n.length > rootLen && n.endsWith("/")) n = n.slice(0, -1)
  return n
}
export function isPathInside(p: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!p || !root) return false
  const sep = platform === "win32" ? path.win32.sep : path.sep
  const np = normalizeForInside(p, platform)
  const nr = normalizeForInside(root, platform)
  return np === nr || np.startsWith(nr.endsWith(sep) ? nr : nr + sep)
}
const inside = (p: string, root: string) => isPathInside(p, root)
function denied(realPath: string, roots: LocalRoots) { return roots.denied.some((d) => inside(realPath, resolved(d))) }

export type BrowseResult = { path: string; parent: string | null; entries: { name: string; kind: "dir" | "file"; size?: number }[]; truncated: boolean }
export function browseLocal(dir: string | undefined, roots: LocalRoots = defaultRoots()): BrowseResult {
  const target = real(dir === undefined ? roots.home : absolute(dir))
  if (denied(target, roots)) throw new LocalFileError(403, "这个目录不能浏览")
  let st; try { st = statSync(target) } catch { throw new LocalFileError(404, "路径不存在") }
  if (!st.isDirectory()) throw new LocalFileError(400, "不是目录")
  let names; try { names = readdirSync(target, { withFileTypes: true }) } catch { throw new LocalFileError(403, "没有权限读取这个目录") }
  const all: BrowseResult["entries"] = []
  for (const e of names) {
    if (e.name.startsWith(".") || e.isSymbolicLink()) continue
    const full = path.join(target, e.name)
    if (e.isDirectory()) { if (!denied(full, roots)) all.push({ name: e.name, kind: "dir" }) }
    else if (e.isFile() && IMPORT_EXTS.has(path.extname(e.name).toLowerCase())) { try { all.push({ name: e.name, kind: "file", size: statSync(full).size }) } catch { /* 读不到的文件不列 */ } }
  }
  all.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, "zh") : a.kind === "dir" ? -1 : 1))
  const up = path.dirname(target)
  return { path: target, parent: up === target || denied(up, roots) ? null : up, entries: all.slice(0, MAX_ENTRIES), truncated: all.length > MAX_ENTRIES }
}

/** 把一个本机数据文件复制进工作区输入目录，返回文件名。任何失败都不留下半个文件。 */
export async function copyIntoInputs(inputsDir: string, src: string, opts: { limit: number; roots?: LocalRoots }): Promise<string> {
  const roots = opts.roots ?? defaultRoots()
  const file = absolute(src)
  let l; try { l = lstatSync(file) } catch (e) { throw new LocalFileError((e as NodeJS.ErrnoException).code === "EACCES" ? 403 : 404, "文件不存在") }
  if (l.isSymbolicLink()) throw new LocalFileError(400, "不能导入符号链接")
  if (!l.isFile()) throw new LocalFileError(400, "不是文件")
  const name = path.basename(file)
  if (name.startsWith(".") || !IMPORT_EXTS.has(path.extname(name).toLowerCase())) throw new LocalFileError(400, "只能导入数据文件（csv、tsv、xlsx、xls、dta、parquet、txt、json）")
  if (denied(real(file), roots)) throw new LocalFileError(403, "这个位置的文件不能导入")
  if (l.size > opts.limit) throw new LocalFileError(413, `文件超过上限 ${opts.limit} 字节`)
  const target = path.join(inputsDir, name)
  try { lstatSync(target); throw new LocalFileError(409, "同名文件已存在；原始数据不可覆盖") } catch (e) { if (e instanceof LocalFileError) throw e }
  const tmp = path.join(inputsDir, `.import-${randomBytes(6).toString("hex")}.tmp`)
  try {
    copyFileSync(file, tmp, constants.COPYFILE_EXCL)
    if (statSync(tmp).size !== l.size) throw new LocalFileError(400, "复制不完整：文件在复制过程中被修改")
    linkSync(tmp, target) // 目标已存在时失败（不覆盖）；成功后临时名即可删除
    chmodSync(target, 0o444)
  } catch (e) {
    if (e instanceof LocalFileError) throw e
    const code = (e as NodeJS.ErrnoException).code
    throw new LocalFileError(code === "EEXIST" ? 409 : code === "EACCES" || code === "EPERM" ? 403 : 400, code === "EEXIST" ? "同名文件已存在；原始数据不可覆盖" : code === "EACCES" || code === "EPERM" ? "没有权限读取该文件" : "复制失败")
  } finally { try { unlinkSync(tmp) } catch { /* 临时文件已经没了 */ } }
  return name
}

export type RevealTarget = "inputs" | "outputs" | "deliveries"
const REVEAL_TARGETS = new Set<RevealTarget>(["inputs", "outputs", "deliveries"])
const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 校验工作区目录定位请求，仅允许打开当前工作区内的真实 inputs/outputs/deliveries 目录。 */
export function resolveRevealDirectory(w: WorkspacePaths, raw: unknown): string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new LocalFileError(400, "请求参数无效")
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) if (key !== "target" && key !== "deliveryId") throw new LocalFileError(400, "包含不支持的参数")
  if (typeof obj.target !== "string" || !REVEAL_TARGETS.has(obj.target as RevealTarget)) throw new LocalFileError(400, "不支持的目录类型")
  const target = obj.target as RevealTarget
  let deliveryId: string | undefined
  if (Object.hasOwn(obj, "deliveryId") && obj.deliveryId !== undefined) {
    if (target !== "deliveries") throw new LocalFileError(400, "只有交付目录支持按交付 ID 定位")
    if (typeof obj.deliveryId !== "string" || !UUID_ID.test(obj.deliveryId)) throw new LocalFileError(400, "交付 ID 无效")
    deliveryId = obj.deliveryId
  }
  const baseDir = target === "inputs" ? w.inputs : target === "outputs" ? w.outputs : w.deliveries
  const candidate = deliveryId ? path.join(baseDir, deliveryId) : baseDir
  let rootReal: string
  try { rootReal = realpathSync(w.root) } catch { throw new LocalFileError(404, "工作区目录不存在") }
  const checkDir = (dir: string, missingMsg: string) => {
    let st
    try { st = lstatSync(dir) } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      throw new LocalFileError(code === "EACCES" ? 403 : 404, code === "EACCES" ? "没有权限读取目录" : missingMsg)
    }
    if (st.isSymbolicLink()) throw new LocalFileError(403, "不能打开符号链接")
    if (!st.isDirectory()) throw new LocalFileError(400, "目标不是目录")
    const dirReal = real(dir)
    if (!inside(dirReal, rootReal)) throw new LocalFileError(403, "目录超出工作区范围")
    return dirReal
  }
  if (deliveryId) checkDir(baseDir, "交付目录不存在")
  return checkDir(candidate, "目标目录不存在")
}

/** 在宿主文件管理器中打开已校验目录（仅传参数数组，绝不拼接 shell）。 */
export function revealDirectory(dir: string): void {
  if ((process.env.KAUSAL_NO_OPEN ?? process.env.KILLSTATA_NO_OPEN) === "1") return
  const cmd = process.platform === "darwin" ? ["open", dir] : process.platform === "win32" ? ["explorer", dir] : ["xdg-open", dir]
  const child = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" })
  try { (child as { unref?: () => void }).unref?.() } catch { /* 部分运行环境不支持 unref */ }
}
