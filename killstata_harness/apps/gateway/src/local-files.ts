// 选本机目录里的数据文件导入工作区（只读来源）：浏览本机目录、把选中的数据文件复制进工作区的输入目录。
// 边界（有失败测试守着，test/local-files.test.ts）：
//   - 只列目录和数据文件；不跟随符号链接；隐藏文件不列
//   - 密钥目录（~/.ssh 等）、~/.codex、我们自己的数据目录整棵不能列、不能导入（按真实路径判断，符号链接和 .. 绕不过）
//   - 导入是复制，原文件不被改；工作区里同名文件不覆盖；复制出来的文件只读
import { constants, chmodSync, copyFileSync, linkSync, lstatSync, readdirSync, realpathSync, statSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { randomBytes } from "node:crypto"
import type { FileEntry } from "../../../packages/contract/src"
import { dataDir, runtimeDir } from "./env"
import type { WorkspacePaths } from "./workspaces"

export class LocalFileError extends Error { constructor(readonly status: number, message: string) { super(message) } }
export type LocalRoots = { home: string; denied: string[] }
/** 和网页“上传数据/参考资料”能选的类型一致。 */
export const IMPORT_EXTS = new Set([".csv", ".tsv", ".xlsx", ".xlsm", ".xls", ".dta", ".sav", ".zsav", ".parquet", ".pq", ".do", ".pdf", ".docx", ".txt", ".json"])
/** 项目工作目录内受系统只读保护的原始数据文件扩展名集合（local-files 与 codex-home 共用）。 */
export const SOURCE_RAW_DATA_EXTS = new Set([".csv", ".tsv", ".xlsx", ".xlsm", ".xls", ".dta", ".sav", ".zsav", ".parquet", ".pq", ".rds", ".rdata", ".rda", ".duckdb"])
const MAX_ENTRIES = 500

/** Codex 沙箱（Linux bwrap / macOS Seatbelt / Windows Sandbox）禁止访问的用户敏感凭据与 Kausal 运行时目录。
 * 注意：不包含 OS 系统运行目录（POSIX `/etc`、Windows `C:\Windows`），以免 Linux bwrap 以 `000` tmpfs 覆盖 `/etc` 导致动态链接/SSL 瘫痪。 */
export function sandboxDeniedRootsFor(opts: {
  platform?: NodeJS.Platform
  home?: string
  env?: NodeJS.ProcessEnv
  data?: string
  runtime?: string
} = {}): string[] {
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
    const winCredDenied = [
      join(localAppData, "Microsoft", "Credentials"),
      join(localAppData, "Microsoft", "Vault"),
      join(appData, "Microsoft", "Credentials"),
      join(appData, "Microsoft", "Protect"),
      join(appData, "Microsoft", "SystemCertificates"),
    ]
    return [...commonDenied, ...winCredDenied, data, runtime]
  }
  return [...commonDenied, data, runtime]
}
export const sandboxDeniedRoots = () => sandboxDeniedRootsFor()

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
  const credDenied = sandboxDeniedRootsFor(opts)
  if (platform === "win32") {
    const sysRoot = env.SystemRoot || env.SYSTEMROOT || env.WINDIR || "C:\\Windows"
    return { home, denied: [...credDenied, sysRoot] }
  }
  return { home, denied: [...credDenied, "/etc", "/private/etc"] }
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
function resolvedFor(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== process.platform) {
    return platform === "win32" ? path.win32.normalize(p.replaceAll("/", "\\")) : path.posix.normalize(p)
  }
  let cur = path.resolve(p)
  const tail: string[] = []
  while (true) {
    try {
      cur = realpathSync(cur)
      break
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) break
      tail.push(path.basename(cur))
      cur = parent
    }
  }
  return tail.length ? path.join(cur, ...tail.reverse()) : cur
}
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
export function isFilesystemRoot(p: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!p) return false
  const norm = normalizeForInside(p, platform)
  const api = platform === "win32" ? path.win32 : path.posix
  const root = api.parse(norm).root
  if (!root) return false
  const normRoot = normalizeForInside(root, platform)
  return norm === normRoot || api.dirname(norm) === norm
}
export function isPathInside(p: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!p || !root) return false
  const sep = platform === "win32" ? path.win32.sep : path.sep
  const np = normalizeForInside(p, platform)
  const nr = normalizeForInside(root, platform)
  return np === nr || np.startsWith(nr.endsWith(sep) ? nr : nr + sep)
}
const inside = (p: string, root: string) => isPathInside(p, root)
function denied(realPath: string, roots: LocalRoots, platform: NodeJS.Platform = process.platform) {
  return roots.denied.some((d) => isPathInside(realPath, resolvedFor(d, platform), platform))
}

export type LocalFolderCandidate = { path: string; name: string }
const MAX_SOURCE_DEPTH = 3

export function deniedWithExtra(
  realPath: string,
  roots: LocalRoots = defaultRoots(),
  extraDenied?: string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (denied(realPath, roots, platform)) return true
  if (extraDenied?.length) return extraDenied.some((d) => isPathInside(realPath, resolvedFor(d, platform), platform))
  return false
}

/** 双向禁区拦截：同时拒绝落入禁区内、身为任一禁区祖先、$HOME 本身/祖先以及文件系统根目录（含 Windows 盘符根）。 */
export function isDeniedOrAncestor(
  realTarget: string,
  deniedDirs: readonly string[],
  opts: { home?: string; platform?: NodeJS.Platform } = {},
): boolean {
  const platform = opts.platform ?? process.platform
  const target = resolvedFor(realTarget, platform)
  if (isFilesystemRoot(target, platform)) return true
  if (opts.home && isPathInside(resolvedFor(opts.home, platform), target, platform)) return true
  if (platform === process.platform && isPathInside(resolvedFor(homedir(), platform), target, platform)) return true
  return deniedDirs.some((d) => {
    const rd = resolvedFor(d, platform)
    return isPathInside(target, rd, platform) || isPathInside(rd, target, platform)
  })
}

/** 校验用户选中的本机目录（非符号链接、非禁区/禁区祖先、可读），作为只读项目工作目录绑定，绝不预先读取文件。 */
export function inspectLocalFolderForWorkspace(
  dir: string,
  opts: LocalRoots | { roots?: LocalRoots; extraDenied?: string[] } = defaultRoots(),
): LocalFolderCandidate {
  const roots = "home" in opts && "denied" in opts ? opts : (opts.roots ?? defaultRoots())
  const extraDenied = "home" in opts && "denied" in opts ? undefined : opts.extraDenied
  const raw = absolute(dir)
  let lst
  try { lst = lstatSync(raw) } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    throw new LocalFileError(code === "EACCES" ? 403 : 404, code === "EACCES" ? "没有权限读取" : "路径不存在")
  }
  if (lst.isSymbolicLink()) throw new LocalFileError(400, "不能打开符号链接目录")
  if (!lst.isDirectory()) throw new LocalFileError(400, "不是目录")
  const target = real(raw)
  if (isDeniedOrAncestor(target, [...roots.denied, ...(extraDenied ?? [])], { home: roots.home })) {
    throw new LocalFileError(403, "这个目录不能作为工作区打开")
  }
  try { readdirSync(target) } catch { throw new LocalFileError(403, "没有权限读取这个目录") }
  const baseName = path.basename(target).replace(/[\x00-\x1f\x7f]/g, "").trim()
  return { path: target, name: baseName || "本地项目" }
}

/** 运行时复验已绑定的本地工作目录；失效、被替换为符号链接或落入禁区/禁区祖先时 fail-closed 返回 undefined。 */
export function validateBoundSourceDir(
  rawPath: unknown,
  opts: { roots?: LocalRoots; extraDenied?: string[] } = {},
): string | undefined {
  if (typeof rawPath !== "string" || !rawPath || rawPath.includes("\0") || !path.isAbsolute(rawPath)) return undefined
  const roots = opts.roots ?? defaultRoots()
  let lst
  try { lst = lstatSync(rawPath) } catch { return undefined }
  if (lst.isSymbolicLink() || !lst.isDirectory()) return undefined
  let target: string
  try { target = realpathSync(rawPath) } catch { return undefined }
  if (target !== path.normalize(rawPath) && target !== rawPath) return undefined
  if (isDeniedOrAncestor(target, [...roots.denied, ...(opts.extraDenied ?? [])], { home: roots.home })) return undefined
  return target
}

const DEFAULT_RAW_SCAN_MAX_DEPTH = 16
const DEFAULT_RAW_SCAN_MAX_ENTRIES = 2000

/**
 * 完整、fail-closed 扫描已绑定项目工作目录内需只读保护的原始数据路径。
 * - 打破旧深度 3 截断；触达深度/条目上限、读取失败或遇到含内容的隐藏子目录时，一律将未展开父目录本身加入只读列表。
 * - 检查全部真实目录项（含 .py/.R/.md/.do 等），仅当非根子目录内全部普通文件均为原始数据且未发生截断时才折叠为目录级 read。
 */
export function scanSourceRawDataReadonly(
  sourceDir: string,
  rawExts: ReadonlySet<string> = SOURCE_RAW_DATA_EXTS,
  opts: {
    aiGenerated?: ReadonlySet<string>
    roots?: LocalRoots
    extraDenied?: string[]
    maxDepth?: number
    maxEntries?: number
  } = {},
): string[] {
  const valid = validateBoundSourceDir(sourceDir, { roots: opts.roots, extraDenied: opts.extraDenied })
  if (!valid) return []
  const roots = opts.roots ?? defaultRoots()
  const aiGenerated = opts.aiGenerated ?? new Set<string>()
  const maxDepth = Math.max(0, Math.floor(opts.maxDepth ?? DEFAULT_RAW_SCAN_MAX_DEPTH))
  const maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? DEFAULT_RAW_SCAN_MAX_ENTRIES))
  let scanned = 0

  const safeReal = (p: string): string => {
    try { return realpathSync(p) } catch { return p }
  }
  const hasContentOrUnreadable = (dir: string): boolean => {
    try { return readdirSync(dir).length > 0 } catch { return true }
  }

  type WalkResult = { hasProtected: boolean; allProtected: boolean; truncated: boolean; paths: string[] }
  const walk = (dir: string, prefix: string, depth: number): WalkResult => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch {
      return { hasProtected: true, allProtected: false, truncated: true, paths: [safeReal(dir)] }
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    if (scanned + entries.length > maxEntries) {
      scanned = maxEntries
      return { hasProtected: true, allProtected: false, truncated: true, paths: [safeReal(dir)] }
    }
    scanned += entries.length

    let hasProtected = false
    let allProtected = true
    let truncated = false
    const locked: string[] = []
    const subDirs: Array<{ full: string; rel: string }> = []

    for (const e of entries) {
      const full = path.join(dir, e.name)
      const rel = prefix ? `${prefix}/${e.name}` : e.name
      let st
      try { st = lstatSync(full) } catch {
        return { hasProtected: true, allProtected: false, truncated: true, paths: [safeReal(dir)] }
      }
      if (st.isSymbolicLink()) {
        allProtected = false
        continue
      }
      if (st.isDirectory()) {
        if (deniedWithExtra(safeReal(full), roots, opts.extraDenied)) {
          allProtected = false
          continue
        }
        if (e.name.startsWith(".")) {
          allProtected = false
          if (hasContentOrUnreadable(full)) {
            hasProtected = true
            truncated = true
            locked.push(safeReal(full))
          }
          continue
        }
        subDirs.push({ full, rel })
      } else if (st.isFile()) {
        const isProtectedRaw = rawExts.has(path.extname(e.name).toLowerCase()) && !aiGenerated.has(rel)
        if (isProtectedRaw) {
          hasProtected = true
          locked.push(safeReal(full))
        } else {
          allProtected = false
        }
      } else {
        allProtected = false
      }
    }

    for (const sub of subDirs) {
      if (depth >= maxDepth || scanned >= maxEntries) {
        hasProtected = true
        allProtected = false
        truncated = true
        locked.push(safeReal(sub.full))
        continue
      }
      const child = walk(sub.full, sub.rel, depth + 1)
      if (child.hasProtected) hasProtected = true
      if (!child.allProtected || !child.hasProtected || child.truncated) allProtected = false
      if (child.truncated) truncated = true
      locked.push(...child.paths)
    }

    if (depth > 0 && hasProtected && allProtected && !truncated) {
      return { hasProtected: true, allProtected: true, truncated: false, paths: [safeReal(dir)] }
    }
    return { hasProtected, allProtected: hasProtected && allProtected && !truncated, truncated, paths: locked }
  }

  return [...new Set(walk(valid, "", 0).paths)].sort()
}

/** 仅扫描已绑定工作目录内的数据/参考文件元数据（深度 <= 3，上限 500 条），绝不打开或读取文件内容。 */
export function listSourceDirFiles(
  sourceDir: string,
  opts: { roots?: LocalRoots; extraDenied?: string[] } = {},
): FileEntry[] {
  const valid = validateBoundSourceDir(sourceDir, opts)
  if (!valid) return []
  const out: FileEntry[] = []
  const walk = (dir: string, prefix: string, depth: number) => {
    if (out.length >= MAX_ENTRIES || depth > MAX_SOURCE_DEPTH) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (out.length >= MAX_ENTRIES) break
      if (e.name.startsWith(".") || e.isSymbolicLink()) continue
      const full = path.join(dir, e.name)
      const rel = prefix ? `${prefix}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (depth < MAX_SOURCE_DEPTH && !deniedWithExtra(full, opts.roots ?? defaultRoots(), opts.extraDenied)) {
          walk(full, rel, depth + 1)
        }
      } else if (e.isFile() && IMPORT_EXTS.has(path.extname(e.name).toLowerCase())) {
        try {
          const st = lstatSync(full)
          if (!st.isSymbolicLink() && st.isFile()) out.push({ path: rel, size: st.size, modifiedAt: st.mtimeMs })
        } catch { /* 读不到元数据的文件跳过 */ }
      }
    }
  }
  walk(valid, "", 1)
  return out.sort((a, b) => a.path.localeCompare(b.path, "zh"))
}

const MAX_SOURCE_FOLDER_DEPTH = 4

/** 扫描已绑定工作目录内包含至少一个合法数据/参考文件的相对子目录路径（深度 <= 4，不含符号链接与隐藏目录）。 */
export function listSourceDirFolders(
  sourceDir: string,
  opts: { roots?: LocalRoots; extraDenied?: string[] } = {},
): string[] {
  const valid = validateBoundSourceDir(sourceDir, opts)
  if (!valid) return []
  const roots = opts.roots ?? defaultRoots()
  const dirsWithFiles = new Set<string>()
  const walk = (dir: string, prefix: string, depth: number): boolean => {
    if (depth > MAX_SOURCE_FOLDER_DEPTH) return false
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return false }
    let hasValid = false
    for (const e of entries) {
      if (e.name.startsWith(".") || e.isSymbolicLink()) continue
      const full = path.join(dir, e.name)
      const rel = prefix ? `${prefix}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (depth < MAX_SOURCE_FOLDER_DEPTH && !deniedWithExtra(full, roots, opts.extraDenied)) {
          if (walk(full, rel, depth + 1)) {
            dirsWithFiles.add(rel)
            hasValid = true
          }
        }
      } else if (e.isFile() && IMPORT_EXTS.has(path.extname(e.name).toLowerCase())) {
        try {
          const st = lstatSync(full)
          if (!st.isSymbolicLink() && st.isFile()) hasValid = true
        } catch {}
      }
    }
    return hasValid
  }
  walk(valid, "", 0)
  return [...dirsWithFiles].sort((a, b) => a.localeCompare(b, "zh"))
}

/** 按相对路径安全定位绑定工作目录内的单个普通文件（逐段拒符号链接，严禁越界）。 */
export function resolveSafeSourceFile(
  sourceDir: string,
  rawRel: string,
  opts: { roots?: LocalRoots; extraDenied?: string[] } = {},
): { full: string; rel: string; size: number } {
  const valid = validateBoundSourceDir(sourceDir, opts)
  if (!valid) throw new LocalFileError(404, "项目工作目录不可用")
  if (typeof rawRel !== "string" || !rawRel || rawRel.includes("\0") || rawRel.includes("\\") || rawRel.startsWith("/") || /^[A-Za-z]:/.test(rawRel) || /%2e/i.test(rawRel)) {
    throw new LocalFileError(400, "文件路径无效")
  }
  const parts = rawRel.split("/")
  if (parts.length > MAX_SOURCE_DEPTH || parts.some((p) => !p || p === "." || p === ".." || p.startsWith("."))) {
    throw new LocalFileError(400, "文件路径无效")
  }
  const rel = parts.join("/")
  if (!IMPORT_EXTS.has(path.extname(rel).toLowerCase())) {
    throw new LocalFileError(415, "不支持访问该类型的文件")
  }
  let cursor = valid
  for (let i = 0; i < parts.length; i++) {
    cursor = path.join(cursor, parts[i]!)
    let st
    try { st = lstatSync(cursor) } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      throw new LocalFileError(code === "EACCES" ? 403 : 404, code === "EACCES" ? "没有权限读取文件" : "文件不存在")
    }
    if (st.isSymbolicLink()) throw new LocalFileError(403, "不允许访问符号链接")
    if (i < parts.length - 1) {
      if (!st.isDirectory()) throw new LocalFileError(404, "文件不存在")
    } else {
      if (!st.isFile()) throw new LocalFileError(404, "目标不是普通文件")
    }
  }
  const realFile = real(cursor)
  if (!inside(realFile, valid) || realFile === valid) throw new LocalFileError(403, "文件路径超出工作目录范围")
  if (deniedWithExtra(realFile, opts.roots ?? defaultRoots(), opts.extraDenied)) {
    throw new LocalFileError(403, "这个位置的文件不能访问")
  }
  return { full: realFile, rel, size: lstatSync(realFile).size }
}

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
  if (name.startsWith(".") || !IMPORT_EXTS.has(path.extname(name).toLowerCase())) throw new LocalFileError(400, "只能导入数据文件、Stata 脚本或参考资料（csv、tsv、xlsx、xlsm、xls、dta、sav、zsav、parquet、pq、do、pdf、docx、txt、json）")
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

export type RevealTarget = "inputs" | "outputs" | "deliveries" | "source"
const REVEAL_TARGETS = new Set<RevealTarget>(["inputs", "outputs", "deliveries", "source"])
const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 校验工作区目录定位请求，仅允许打开当前工作区内的真实 inputs/outputs/deliveries 或已绑定的只读工作目录。 */
export function resolveRevealDirectory(
  w: WorkspacePaths,
  raw: unknown,
  opts: { sourceDir?: string; roots?: LocalRoots; extraDenied?: string[] } = {},
): string {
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
  if (target === "source") {
    const valid = validateBoundSourceDir(opts.sourceDir, { roots: opts.roots, extraDenied: opts.extraDenied })
    if (!valid) throw new LocalFileError(404, "项目未绑定本地工作目录或目录不可用")
    return valid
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
