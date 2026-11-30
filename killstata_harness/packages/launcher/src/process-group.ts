// 管理调用者创建的进程组/进程树；不能将0、init或任意未校验值用作PID。
import { spawnSync } from "node:child_process"

export type ProcessGroupDeps = {
  platform?: NodeJS.Platform
  spawnSync?: typeof spawnSync
  kill?: (pid: number, signal?: NodeJS.Signals | number) => boolean
  delayMs?: number
  escalateMs?: number
  timeoutMs?: number
}

const valid = (pid: number) => {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid owned process group PID")
}
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function winProcessRunning(pid: number, runSpawnSync: typeof spawnSync, runKill: (pid: number, signal?: NodeJS.Signals | number) => boolean): boolean {
  try { runKill(pid, 0) } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ESRCH") return false
    if (code !== "EPERM") throw e
  }
  const tasklist = runSpawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"], { encoding: "utf8", windowsHide: true })
  if (tasklist.status === 0 && !tasklist.error) {
    const target = String(pid)
    return tasklist.stdout.split(/\r?\n/).some((line) => {
      const cols = line.trim().split('","')
      return cols.length >= 2 && cols[1]?.replace(/^"|"$/g, "") === target
    })
  }
  const ps = runSpawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter 'ProcessId=${pid} or ParentProcessId=${pid}' | Select-Object -ExpandProperty ProcessId`],
    { encoding: "utf8", windowsHide: true },
  )
  if (ps.status === 0 && !ps.error) {
    return ps.stdout.split(/\r?\n/).some((line) => /^\d+$/.test(line.trim()))
  }
  throw new Error("Cannot confirm owned process group exit")
}

export function processGroupRunning(pid: number, deps?: ProcessGroupDeps): boolean {
  valid(pid)
  const platform = deps?.platform ?? process.platform
  const runSpawnSync = deps?.spawnSync ?? spawnSync
  const runKill = deps?.kill ?? process.kill
  if (platform === "win32") return winProcessRunning(pid, runSpawnSync, runKill)
  try { runKill(-pid, 0) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false
    if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e
  }
  const ps = runSpawnSync("ps", ["-axo", "pgid=,stat="], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } })
  if (ps.status !== 0 || ps.error) throw new Error("Cannot confirm owned process group exit")
  return ps.stdout.split("\n").some((line) => { const [group, state] = line.trim().split(/\s+/); return Number(group) === pid && !!state && !state.startsWith("Z") })
}

export async function stopProcessGroup(pid: number | undefined, exited: Promise<unknown>, deps?: ProcessGroupDeps): Promise<void> {
  if (pid !== undefined) valid(pid)
  const platform = deps?.platform ?? process.platform
  const runSpawnSync = deps?.spawnSync ?? spawnSync
  const runKill = deps?.kill ?? process.kill
  const delayMs = deps?.delayMs ?? 25
  const escalateMs = deps?.escalateMs ?? 1500
  const timeoutMs = deps?.timeoutMs ?? 5000
  let closed = false
  void exited.then(() => { closed = true }, () => { closed = true })
  const signal = (name: NodeJS.Signals) => {
    if (pid === undefined || !processGroupRunning(pid, deps)) return
    if (platform === "win32") {
      const force = name === "SIGKILL"
      const args = force ? ["/PID", String(pid), "/T", "/F"] : ["/PID", String(pid), "/T"]
      const killed = runSpawnSync("taskkill", args, { encoding: "utf8", windowsHide: true })
      if (!killed.error && killed.status === 0) return
      if (!processGroupRunning(pid, deps)) return
      if (!force) return
      try { runKill(pid, "SIGKILL") } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        if (code === "ESRCH") return
        if (code === "EPERM" && !processGroupRunning(pid, deps)) return
        throw e
      }
      return
    }
    try { runKill(-pid, name) } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return
      // macOS仅剩僵尸成员时可能返回EPERM；活成员或无法确认时仍拒绝清理。
      if ((e as NodeJS.ErrnoException).code === "EPERM" && !processGroupRunning(pid, deps)) return
      throw e
    }
  }
  signal("SIGTERM")
  const started = Date.now(); let killed = false
  while (!closed || (pid !== undefined && processGroupRunning(pid, deps))) {
    if (!killed && Date.now() - started >= escalateMs) { signal("SIGKILL"); killed = true }
    if (Date.now() - started > timeoutMs) throw new Error("Owned process group cleanup could not be confirmed")
    await delay(delayMs)
  }
  await exited
}
