// 锁仅管理本机安装进程；显式repair只处理已确认退出的自有进程，不杀任何进程。
import { closeSync, existsSync, ftruncateSync, lstatSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import path from "node:path"
import { safeTarget } from "./install"
import { processGroupRunning } from "./process-group"

export const STARTING_LOCK_STALE_MS = 30_000

export type RecoverOptions = {
  startingLockStaleMs?: number
  nowMs?: number
}

const readWithStat = (file: string) => {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192) throw new Error("Unsafe or symbolic lock file")
  return { bytes: readFileSync(file), mtimeMs: stat.mtimeMs }
}
const read = (file: string) => readWithStat(file).bytes
function ownedRoot(root: string) {
  root = safeTarget(root)
  const marker = JSON.parse(read(path.join(root, ".killstata-install.json")).toString())
  if (marker.schema !== "killstata_install_root" || marker.version !== 1) throw new Error("Unknown install root")
  return root
}
function acquire(file: string, schema: string) {
  let fd: number
  try { fd = openSync(file, "wx", 0o600) }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Kausal is already running or preparation was interrupted; return to the existing window or run repair after it exits"); throw e }
  let contents = Buffer.from(JSON.stringify({ schema, version: 1, pid: process.pid, state: "idle" }) + "\n")
  try { writeFileSync(fd, contents) } catch (error) { closeSync(fd); unlinkSync(file); throw error }
  let released = false
  const release = () => {
    if (released) return
    let shouldUnlink = false
    if (existsSync(file) && read(file).equals(contents)) {
      const owner = JSON.parse(contents.toString())
      if (owner.state === "starting") throw new Error("Cannot confirm a process still starting; lock preserved")
      if (owner.state === "running" && processGroupRunning(owner.processGroup)) throw new Error("Owned process group is still running; lock preserved")
      shouldUnlink = true
    }
    released = true
    closeSync(fd)
    if (shouldUnlink) unlinkSync(file)
  }
  const setProcess = (group: number | null) => {
    if (released || (group !== null && (!Number.isSafeInteger(group) || (group !== 0 && group <= 1)))) throw new Error("Invalid launcher process group")
    if (!read(file).equals(contents)) throw new Error("Launcher lock changed; refusing to overwrite")
    const next = Buffer.from(JSON.stringify({ schema, version: 1, pid: process.pid, state: group === 0 ? "starting" : group === null ? "idle" : "running", ...(group ? { processGroup: group } : {}) }) + "\n")
    ftruncateSync(fd, 0); writeSync(fd, next, 0, next.length, 0); contents = next
  }
  return { release, setProcess }
}
export function acquireLauncherLock(installRoot: string) {
  const root = ownedRoot(installRoot)
  if (existsSync(path.join(root, ".repair.lock"))) throw new Error("Install repair is in progress; retry when it finishes")
  return acquire(path.join(root, ".run.lock"), "killstata_launcher_lock")
}

function deadLock(file: string, schema: string, environmentId?: string, opts?: RecoverOptions) {
  const { bytes, mtimeMs } = readWithStat(file), value = JSON.parse(bytes.toString())
  if (value.schema !== schema || value.version !== 1 || !Number.isSafeInteger(value.pid) || value.pid <= 0 || (environmentId && value.environmentId !== environmentId)) throw new Error("Unknown or invalid preparation lock; preserved for inspection")
  if (schema === "killstata_preparation_lock" || schema === "killstata_launcher_lock") {
    if (value.state === "starting") {
      const staleMs = opts?.startingLockStaleMs ?? STARTING_LOCK_STALE_MS
      const nowMs = opts?.nowMs ?? Date.now()
      const ageMs = nowMs - mtimeMs
      if (!Number.isFinite(staleMs) || staleMs < 0 || ageMs < staleMs) {
        throw new Error("Preparation child state is unknown; inspect before recovery")
      }
      // 超过宽限期后再由下方 PID 存活检查确认原进程已退出；活进程或不确定状态仍拒绝恢复。
    } else if (!["idle", "running"].includes(value.state) || (value.state === "running" && (!Number.isSafeInteger(value.processGroup) || value.processGroup <= 0))) {
      throw new Error("Unknown preparation process group; preserved for inspection")
    } else if (value.state === "running") {
      // 只检查进程组/进程树是否仍存活，不盲杀未知阶段的子进程。
      let groupExists = true
      try { groupExists = processGroupRunning(value.processGroup) }
      catch { throw new Error("Preparation child group may still be running") }
      if (groupExists) throw new Error("Preparation child group is still running; wait for it to exit before repair")
    }
  }
  try { process.kill(value.pid, 0) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return bytes; throw new Error("Lock owner may still be running; refusing recovery") }
  throw new Error("Lock owner is still running; stop its original launcher first")
}

export function recoverInterruptedPreparation(installRoot: string, opts?: RecoverOptions): string[] {
  const root = ownedRoot(installRoot), repair = path.join(root, ".repair.lock")
  // repair本身硬退出也可显式恢复；每次移除前重核同一份字节，不认领未知文件。
  if (existsSync(repair)) {
    const before = deadLock(repair, "killstata_repair_lock", undefined, opts)
    if (!read(repair).equals(before)) throw new Error("Repair lock changed; retry")
    unlinkSync(repair)
  }
  const { release } = acquire(repair, "killstata_repair_lock")
  try {
    const candidates: [string, string, string?][] = [[".run.lock", "killstata_launcher_lock"], [".activation.lock", "killstata_activation_lock"]]
    const environments = path.join(root, "runtime/environments")
    if (existsSync(environments)) {
      safeTarget(environments)
      for (const id of readdirSync(environments).filter((s) => /^[a-f0-9]{64}$/.test(s))) {
        safeTarget(path.join(environments, id))
        candidates.push([`runtime/environments/${id}/.prepare.lock`, "killstata_preparation_lock", id])
      }
    }
    const stale = candidates.filter(([file]) => existsSync(path.join(root, file))).map(([file, schema, id]) => ({ file, bytes: deadLock(path.join(root, file), schema, id, opts) }))
    for (const item of stale) if (!read(path.join(root, item.file)).equals(item.bytes)) throw new Error("Preparation lock changed; nothing removed")
    for (const item of stale) unlinkSync(path.join(root, item.file))
    return stale.map((item) => item.file)
  } finally { release() }
}
