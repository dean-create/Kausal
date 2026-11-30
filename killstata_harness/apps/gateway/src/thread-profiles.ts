// 受管线程的私有持久化配置；默认缺省视为 free，损坏或符号链接按严格 fail-closed 拒绝。
import { randomUUID } from "node:crypto"
import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import type { ThreadProfile } from "../../../packages/contract/src"
import { isSecureFileStat, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_FLAGS, safeFchmodSync } from "./lib/file-safety"

type Workspace = { root: string; codexHome: string }

export const MANAGED_THREAD_CONFIG = Object.freeze({ "features.shell_tool": false, "features.unified_exec": false })
export const MAX_THREAD_PROFILE_FILE_BYTES = 4096
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")

export class ThreadProfileError extends Error {
  constructor(readonly code: "profile_invalid" | "profile_exists" | "profile_io") {
    super(({ profile_invalid: "受管研究档位记录无效或已损坏。", profile_exists: "研究档位记录已存在，不能覆盖。", profile_io: "无法读取或保存研究档位记录。" })[code])
  }
}

function invalid(): never { throw new ThreadProfileError("profile_invalid") }
function object(v: unknown): v is Record<string, any> { return !!v && typeof v === "object" && !Array.isArray(v) }

function checkDir(directory: string) {
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) invalid()
}

function workspace(w: Workspace): string {
  if (!object(w) || typeof w.root !== "string" || !path.isAbsolute(w.root) || path.resolve(w.root) !== w.root || /[\0\r\n]/.test(w.root) || w.codexHome !== path.join(w.root, "codex-home")) invalid()
  const id = path.basename(w.root)
  if (!UUID.test(id)) invalid()
  checkDir(w.root)
  return id
}

function directories(directory: string, w: Workspace) {
  checkDir(w.root)
  checkDir(w.codexHome)
  if (directory !== w.codexHome) checkDir(directory)
}

function profileFile(w: Workspace, threadId: string) {
  if (!UUID.test(threadId)) invalid()
  return path.join(w.codexHome, "harness-thread-profiles", `${threadId}.json`)
}

function guard<T>(run: () => T): T {
  try { return run() }
  catch (error) {
    if (error instanceof ThreadProfileError) throw error
    throw new ThreadProfileError("profile_io")
  }
}

/** 将新线程绑定为受管档位；free 档位保持不落盘以兼容旧线程布局。 */
export function bindThreadProfile(w: Workspace, threadId: string, profile: ThreadProfile) {
  if (profile !== "free" && profile !== "managed") invalid()
  if (profile === "free") return
  return guard(() => {
    workspace(w)
    const file = profileFile(w, threadId)
    const directory = path.dirname(file)
    directories(w.codexHome, w)
    try { mkdirSync(directory, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
    directories(directory, w)
    try { lstatSync(file); throw new ThreadProfileError("profile_exists") } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
    const record = { schema: "killstata_thread_profile", version: 1, threadId, profile: "managed" as const }
    const document = JSON.stringify(record) + "\n"
    const temp = path.join(directory, `.profile-${randomUUID()}.tmp`)
    let fd: number | undefined, created = false
    try {
      fd = openSync(temp, SAFE_WRITE_EXCL_FLAGS, 0o600); created = true
      writeFileSync(fd, document); safeFchmodSync(fd, 0o600); fsyncSync(fd); closeSync(fd); fd = undefined
      directories(directory, w)
      try { linkSync(temp, file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ThreadProfileError("profile_exists"); throw error }
    } finally {
      if (fd !== undefined) closeSync(fd)
      if (created) try { unlinkSync(temp) } catch {}
    }
  })
}

/** 读取线程档位；缺省返回 free，任何符号链接/坏权限/损坏记录严格报错。 */
export function readThreadProfile(w: Workspace, threadId: string): ThreadProfile {
  return guard(() => {
    workspace(w)
    const file = profileFile(w, threadId), directory = path.dirname(file)
    directories(w.codexHome, w)
    let dirStat
    try { dirStat = lstatSync(directory) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return "free"; throw error }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) invalid()
    let expected
    try { expected = lstatSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return "free"; throw error }
    if (!isSecureFileStat(expected, 0o600, { singleLink: false }) || expected.size > MAX_THREAD_PROFILE_FILE_BYTES) invalid()
    const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
    try {
      const before = fstatSync(fd)
      if (!before.isFile() || stamp(before) !== stamp(expected)) invalid()
      const buffer = Buffer.alloc(before.size + 1); let length = 0, n
      while (length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, length)) > 0) length += n
      if (length !== before.size || stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(lstatSync(file))) invalid()
      let document: string, raw: unknown
      try { document = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)); raw = JSON.parse(document) } catch { invalid() }
      const keys = ["schema", "version", "threadId", "profile"]
      if (!object(raw) || Object.keys(raw).length !== keys.length || keys.some(k => !Object.hasOwn(raw, k))
        || raw.schema !== "killstata_thread_profile" || raw.version !== 1 || raw.threadId !== threadId || raw.profile !== "managed") invalid()
      if (JSON.stringify(raw) + "\n" !== document) invalid()
      return "managed"
    } finally { closeSync(fd) }
  })
}

export const isManagedThread = (w: Workspace, threadId: string) => readThreadProfile(w, threadId) === "managed"
