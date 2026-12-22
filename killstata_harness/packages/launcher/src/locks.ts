// 锁仅管理本机安装进程；显式repair只处理已确认退出的自有进程，不杀任何进程。
import { closeSync, existsSync, ftruncateSync, lstatSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import path from "node:path"
import { safeTarget } from "./install"
import { processGroupRunning } from "./process-group"
import { isReopenAddress, type ReopenAddress } from "./reopen"

export const STARTING_LOCK_STALE_MS = 30_000
export class LauncherBusy extends Error {}

export type RecoverOptions = {
  startingLockStaleMs?: number
  nowMs?: number
  extraRuntimeRoots?: string[]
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
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new LauncherBusy("Kausal is already running or preparation was interrupted; return to the existing window or run repair after it exits"); throw e }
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
  const update = (changes: Record<string, unknown>) => {
    if (released) throw new Error("Launcher lock released")
    if (!read(file).equals(contents)) throw new Error("Launcher lock changed; refusing to overwrite")
    const next = Buffer.from(JSON.stringify({ ...JSON.parse(contents.toString()), ...changes }) + "\n")
    ftruncateSync(fd, 0); writeSync(fd, next, 0, next.length, 0); contents = next
  }
  const setProcess = (group: number | null) => {
    if (group !== null && (!Number.isSafeInteger(group) || (group !== 0 && group <= 1))) throw new Error("Invalid launcher process group")
    update({ state: group === 0 ? "starting" : group === null ? "idle" : "running", processGroup: group || undefined, reopen: undefined })
  }
  return { release, setProcess, setReopen: (reopen: ReopenAddress) => update({ reopen }) }
}

export function readLauncherOwner(root: string): { alive: boolean; reopen?: ReopenAddress } {
  const owner = JSON.parse(read(path.join(ownedRoot(root), ".run.lock")).toString())
  if (owner.schema !== "killstata_launcher_lock" || owner.version !== 1 || !Number.isSafeInteger(owner.pid) || owner.pid <= 1 || !["idle", "starting", "running"].includes(owner.state)) {
    throw new Error("Invalid launcher lock owner")
  }
  try { process.kill(owner.pid, 0) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return { alive: false }; throw error }
  return { alive: true, ...(isReopenAddress(owner.reopen) ? { reopen: owner.reopen } : {}) }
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
    const candidates: { fullPath: string; label: string; schema: string; environmentId?: string }[] = [
      { fullPath: path.join(root, ".run.lock"), label: ".run.lock", schema: "killstata_launcher_lock" },
      { fullPath: path.join(root, ".activation.lock"), label: ".activation.lock", schema: "killstata_activation_lock" },
    ]
    const seenRuntimeRoots = new Set<string>()
    const normKey = (p: string) => (process.platform === "win32" || process.platform === "darwin" ? path.resolve(p).toLowerCase() : path.resolve(p))
    const addRuntimeEnvironments = (rtRoot: string, isPrimary: boolean) => {
      const key = normKey(rtRoot)
      if (seenRuntimeRoots.has(key)) return
      seenRuntimeRoots.add(key)
      if (!existsSync(rtRoot)) return
      if (!isPrimary) {
        const markerPath = path.join(rtRoot, "runtime-root.json")
        if (!existsSync(markerPath)) return
        const marker = JSON.parse(read(markerPath).toString())
        if (marker.schema !== "killstata_runtime_root" || marker.version !== 1) return
      }
      const environments = path.join(rtRoot, "environments")
      if (!existsSync(environments)) return
      safeTarget(environments)
      for (const id of readdirSync(environments).filter((s) => /^[a-f0-9]{64}$/.test(s))) {
        safeTarget(path.join(environments, id))
        candidates.push({
          fullPath: path.join(environments, id, ".prepare.lock"),
          label: isPrimary ? `runtime/environments/${id}/.prepare.lock` : path.join(environments, id, ".prepare.lock"),
          schema: "killstata_preparation_lock",
          environmentId: id,
        })
      }
    }
    addRuntimeEnvironments(path.join(root, "runtime"), true)
    for (const extraRt of opts?.extraRuntimeRoots ?? []) addRuntimeEnvironments(extraRt, false)
    const stale = candidates
      .filter((c) => existsSync(c.fullPath))
      .map((c) => ({ ...c, bytes: deadLock(c.fullPath, c.schema, c.environmentId, opts) }))
    for (const item of stale) if (!read(item.fullPath).equals(item.bytes)) throw new Error("Preparation lock changed; nothing removed")
    for (const item of stale) unlinkSync(item.fullPath)
    return stale.map((item) => item.label)
  } finally { release() }
}
