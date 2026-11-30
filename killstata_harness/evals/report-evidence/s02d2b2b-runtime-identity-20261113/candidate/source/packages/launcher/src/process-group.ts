// 仅管理调用者创建的POSIX进程组；不能将0、init或任意未校验值用作组ID。
import { spawnSync } from "node:child_process"

const valid = (pid: number) => {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid owned process group PID")
}
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function processGroupRunning(pid: number): boolean {
  valid(pid)
  try { process.kill(-pid, 0) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false
    if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e
  }
  const ps = spawnSync("ps", ["-axo", "pgid=,stat="], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } })
  if (ps.status !== 0 || ps.error) throw new Error("Cannot confirm owned process group exit")
  return ps.stdout.split("\n").some((line) => { const [group, state] = line.trim().split(/\s+/); return Number(group) === pid && !!state && !state.startsWith("Z") })
}

export async function stopProcessGroup(pid: number | undefined, exited: Promise<unknown>): Promise<void> {
  if (pid !== undefined) valid(pid)
  let closed = false
  void exited.then(() => { closed = true }, () => { closed = true })
  const signal = (name: NodeJS.Signals) => {
    if (pid === undefined || !processGroupRunning(pid)) return
    try { process.kill(-pid, name) } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return
      // macOS仅剩僵尸成员时可能返回EPERM；活成员或无法确认时仍拒绝清理。
      if ((e as NodeJS.ErrnoException).code === "EPERM" && !processGroupRunning(pid)) return
      throw e
    }
  }
  signal("SIGTERM")
  const started = Date.now(); let killed = false
  while (!closed || (pid !== undefined && processGroupRunning(pid))) {
    if (!killed && Date.now() - started >= 1500) { signal("SIGKILL"); killed = true }
    if (Date.now() - started > 5000) throw new Error("Owned process group cleanup could not be confirmed")
    await delay(25)
  }
  await exited
}
