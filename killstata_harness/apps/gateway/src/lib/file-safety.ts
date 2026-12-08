// 跨平台文件安全与子进程环境辅助函数；POSIX 维持既有严格权限校验，win32 跳过 POSIX 位掩码并安全清理只读文件。
import { randomBytes } from "node:crypto"
import {
  chmodSync,
  constants,
  copyFileSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
  type RmOptions,
  type Stats,
} from "node:fs"
import path from "node:path"

export const SAFE_READ_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
export const SAFE_WRITE_EXCL_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0)
export const SAFE_WRITE_EXCL_NONBLOCK_FLAGS =
  SAFE_WRITE_EXCL_FLAGS | (constants.O_NONBLOCK ?? 0)

export function isSecureFileStat(
  stat: Stats | BigIntStats,
  expectedMode?: number | null,
  options?: { singleLink?: boolean; platform?: NodeJS.Platform },
): boolean {
  if (!stat.isFile() || stat.isSymbolicLink()) return false
  const singleLink = options?.singleLink ?? true
  const nlink = typeof stat.nlink === "bigint" ? Number(stat.nlink) : stat.nlink
  if (singleLink && nlink !== 1) return false
  const platform = options?.platform ?? process.platform
  if (platform === "win32") return true
  if (expectedMode !== undefined && expectedMode !== null) {
    const mode = typeof stat.mode === "bigint" ? Number(stat.mode & 0o777n) : stat.mode & 0o777
    if (mode !== expectedMode) return false
  }
  return true
}

export function isSecureDirStat(
  stat: Stats | BigIntStats,
  options?: { exactMode?: number; maskMode?: number; platform?: NodeJS.Platform },
): boolean {
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false
  const platform = options?.platform ?? process.platform
  if (platform === "win32") return true
  const mode = typeof stat.mode === "bigint" ? Number(stat.mode & 0o777n) : stat.mode & 0o777
  if (options?.exactMode !== undefined && mode !== options.exactMode) return false
  if (options?.maskMode !== undefined && (mode & options.maskMode) !== 0) return false
  return true
}

export function hasExpectedFileMode(
  actualMode: number,
  expectedMode: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "win32") return true
  return (actualMode & 0o777) === expectedMode
}

export function safeFchmodSync(
  fd: number,
  mode: number,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "win32") fchmodSync(fd, mode)
}

export function finalizeFileMode(
  filePath: string,
  mode: number,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === "win32" && (mode & 0o222) === 0) chmodSync(filePath, mode)
}

/** 优先使用 CoW Reflink（COPYFILE_FICLONE，APFS/Btrfs/XFS 零物理拷贝且保持 st_nlink === 1），不支持时透明回退到普通复制。 */
export function copyFileReflinkSync(src: string, dst: string): void {
  const ficlone = constants.COPYFILE_FICLONE
  if (typeof ficlone === "number" && ficlone > 0) {
    try {
      copyFileSync(src, dst, ficlone)
      return
    } catch {
      // 文件系统不支持 CoW reflink（如 ext4/tmpfs/NTFS）时透明回退。
    }
  }
  copyFileSync(src, dst)
}

export function makeWritableBeforeRemove(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "win32") return
  let st: Stats
  try {
    st = lstatSync(targetPath)
  } catch {
    return
  }
  // 严禁跟随符号链接或目录联接（如 repro/inputs -> w.inputs），避免破坏只读原件权限。
  if (st.isSymbolicLink()) return
  if (st.isDirectory()) {
    if ((st.mode & 0o200) === 0) {
      try {
        chmodSync(targetPath, 0o755)
      } catch {}
    }
    let entries: string[] = []
    try {
      entries = readdirSync(targetPath)
    } catch {
      return
    }
    for (const name of entries) makeWritableBeforeRemove(path.join(targetPath, name), platform)
  } else if (st.isFile() && (st.mode & 0o200) === 0) {
    try {
      chmodSync(targetPath, 0o644)
    } catch {}
  }
}

export function safeRmSync(
  targetPath: string,
  options?: RmOptions,
  platform: NodeJS.Platform = process.platform,
): void {
  makeWritableBeforeRemove(targetPath, platform)
  rmSync(targetPath, options)
}

export function safeUnlinkSync(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  makeWritableBeforeRemove(targetPath, platform)
  unlinkSync(targetPath)
}

export type AtomicWriteOptions = {
  /** 临时文件与目标文件的默认权限（POSIX，默认 0o600）。 */
  mode?: number
  /** 原子改名后对目标文件设置的最终权限（例如只读 0o444）。 */
  finalMode?: number
  /** 写入编码（仅当 data 为字符串时生效，默认 utf8）。 */
  encoding?: BufferEncoding
  platform?: NodeJS.Platform
}

/** 原子写入文件：先以排他临时文件落盘，再同目录 rename 替换，失败自动清理临时文件。 */
export function atomicWriteFileSync(
  filePath: string,
  data: string | Buffer | Uint8Array,
  options?: AtomicWriteOptions,
): void {
  const platform = options?.platform ?? process.platform
  const mode = options?.mode ?? 0o600
  const dir = path.dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  try {
    if (typeof data === "string") {
      writeFileSync(tmp, data, { flag: "wx", mode, encoding: options?.encoding ?? "utf8" })
    } else {
      writeFileSync(tmp, data, { flag: "wx", mode })
    }
    if (platform !== "win32") {
      try { chmodSync(tmp, mode) } catch {}
    }
    // 若目标文件为只读（如 0o444），在 Windows 上替换前需解除只读位。
    makeWritableBeforeRemove(filePath, platform)
    renameSync(tmp, filePath)
    if (options?.finalMode !== undefined) {
      chmodSync(filePath, options.finalMode)
    } else if (platform !== "win32") {
      try { chmodSync(filePath, mode) } catch {}
    }
  } catch (err) {
    try { unlinkSync(tmp) } catch {}
    throw err
  }
}

export const atomicWriteFile = atomicWriteFileSync
export const writeAtomic = atomicWriteFileSync

export function buildPythonSubprocessPath(
  pythonExecutable: string,
  hostEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const pythonDir = (platform === "win32" ? path.win32 : path).dirname(pythonExecutable)
  if (platform !== "win32") return pythonDir + ":/usr/bin:/bin"
  const sysRoot = hostEnv.SystemRoot || hostEnv.WINDIR || "C:\\Windows"
  const system32 = path.win32.join(sysRoot, "System32")
  return [pythonDir, system32, sysRoot].join(";")
}

export function buildPythonSubprocessEnv(
  pythonExecutable: string,
  baseEnv: Record<string, string>,
  hostEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const sysRoot = hostEnv.SystemRoot || hostEnv.WINDIR
  return {
    ...baseEnv,
    PATH: buildPythonSubprocessPath(pythonExecutable, hostEnv, platform),
    ...(platform === "win32" && sysRoot ? { SystemRoot: sysRoot } : {}),
    ...(platform === "win32" && hostEnv.TEMP ? { TEMP: hostEnv.TEMP } : {}),
    ...(platform === "win32" && hostEnv.TMP ? { TMP: hostEnv.TMP } : {}),
  }
}
