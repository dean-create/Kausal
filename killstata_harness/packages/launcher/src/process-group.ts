// 管理调用者创建的进程组/进程树；不能将0、init或任意未校验值用作PID，清理前核验目标PID归属防复用误杀。
import { spawnSync } from "node:child_process"
import { statSync } from "node:fs"

export type ProcessGroupDeps = {
  platform?: NodeJS.Platform
  spawnSync?: typeof spawnSync
  kill?: (pid: number, signal?: NodeJS.Signals | number) => boolean
  delayMs?: number
  escalateMs?: number
  timeoutMs?: number
  expectedUid?: number
  expectedCommands?: readonly string[]
  expectedCommandSubstrings?: readonly string[]
  verifyOwner?: (pid: number) => boolean
}

type InspectResult = { running: boolean; owned: boolean; imageName?: string }

const valid = (pid: number) => {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid owned process group PID")
}
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function commandBasename(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ""
  let token: string
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0]!
    token = trimmed.slice(1).split(quote, 1)[0] ?? ""
  } else {
    const parts = trimmed.split(/\s+/)
    token = parts[0] ?? ""
    const isPosixPath = /^(?:\/|~\/|\.\.?\/)/.test(token)
    const isWinPath = /^[A-Za-z]:[\\/]/.test(token) || token.startsWith("\\\\")
    if (parts.length > 1 && (isPosixPath || isWinPath)) {
      const sep = isWinPath ? /[\\/]/ : /\//
      let candidate = token
      let lastPathIdx = 0
      for (let i = 1; i < parts.length; i++) {
        // 若当前前缀已是宿主机真实文件（例如 /usr/bin/vim 后跟相对路径参数 notes/bun），立即停止。
        try { if (statSync(candidate).isFile()) break } catch {}
        const seg = parts[i]!
        if (!seg || seg.startsWith("-") || /^(?:\/|\\|~\/|\.\.?\/|[A-Za-z]:[\\/])/.test(seg)) break
        candidate = `${candidate} ${seg}`
        if (sep.test(seg)) lastPathIdx = i
      }
      if (lastPathIdx > 0) token = parts.slice(0, lastPathIdx + 1).join(" ")
    }
  }
  const base = token.split(/[\\/]/).pop() ?? token
  return base.toLowerCase().replace(/\.exe$/, "")
}

function matchesExpected(
  imageOrArgs: string,
  expectedCommands?: readonly string[],
  expectedSubstrings?: readonly string[],
): boolean {
  const low = imageOrArgs.trim().toLowerCase()
  if (expectedCommands && expectedCommands.length > 0) {
    const base = commandBasename(imageOrArgs)
    const allowed = expectedCommands.map((c) => c.trim().toLowerCase().replace(/\.exe$/, "")).filter(Boolean)
    if (!base || !allowed.includes(base)) return false
  }
  if (expectedSubstrings && expectedSubstrings.length > 0) {
    for (const sub of expectedSubstrings) {
      const needle = sub.trim().toLowerCase()
      if (needle && !low.includes(needle)) return false
    }
  }
  return true
}

function inspectWinProcess(
  pid: number,
  runSpawnSync: typeof spawnSync,
  runKill: (pid: number, signal?: NodeJS.Signals | number) => boolean,
  deps?: ProcessGroupDeps,
): InspectResult {
  try { runKill(pid, 0) } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ESRCH") return { running: false, owned: false }
    if (code !== "EPERM") throw e
  }
  const needCmdLine = (deps?.expectedCommandSubstrings?.length ?? 0) > 0
  const needCmdName = (deps?.expectedCommands?.length ?? 0) > 0
  const tasklist = runSpawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"], { encoding: "utf8", windowsHide: true })
  if (tasklist.status === 0 && !tasklist.error) {
    const target = String(pid)
    const row = tasklist.stdout.split(/\r?\n/).find((line) => {
      const cols = line.trim().split('","')
      return cols.length >= 2 && cols[1]?.replace(/^"|"$/g, "") === target
    })
    if (!row) return { running: false, owned: false }
    const imageName = row.trim().split('","')[0]?.replace(/^"|"$/g, "") ?? ""
    if (needCmdName && !matchesExpected(imageName, deps?.expectedCommands)) {
      return { running: true, owned: false, imageName }
    }
    if (needCmdLine) {
      const cimCmd = runSpawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' | ForEach-Object { ($_.Name + ' ' + $_.CommandLine) }`],
        { encoding: "utf8", windowsHide: true },
      )
      if (cimCmd.status !== 0 || cimCmd.error) return { running: true, owned: false, imageName }
      const cmdLine = cimCmd.stdout.trim()
      if (!cmdLine || !matchesExpected(cmdLine, deps?.expectedCommands, deps?.expectedCommandSubstrings)) {
        return { running: true, owned: false, imageName }
      }
    }
    return { running: true, owned: true, imageName }
  }
  const cimScript = needCmdName || needCmdLine
    ? `Get-CimInstance Win32_Process -Filter 'ProcessId=${pid} or ParentProcessId=${pid}' | ForEach-Object { "$($_.ProcessId)\`t$($_.Name)\`t$($_.CommandLine)" }`
    : `Get-CimInstance Win32_Process -Filter 'ProcessId=${pid} or ParentProcessId=${pid}' | Select-Object -ExpandProperty ProcessId`
  const ps = runSpawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cimScript], { encoding: "utf8", windowsHide: true })
  if (ps.status === 0 && !ps.error) {
    const lines = ps.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    if (lines.length === 0) return { running: false, owned: false }
    if (needCmdName || needCmdLine) {
      let sawPid = false
      for (const line of lines) {
        const [idCol, nameCol, ...rest] = line.split("\t")
        if (!idCol || !/^\d+$/.test(idCol)) continue
        sawPid = true
        const combined = [nameCol ?? "", rest.join("\t")].join(" ").trim()
        if (combined && matchesExpected(combined, deps?.expectedCommands, deps?.expectedCommandSubstrings)) {
          return { running: true, owned: true, imageName: nameCol || undefined }
        }
      }
      return { running: sawPid, owned: false }
    }
    const found = lines.some((line) => /^\d+$/.test(line.split("\t", 1)[0] ?? ""))
    return { running: found, owned: found }
  }
  throw new Error("Cannot confirm owned process group exit")
}

function inspectPosixGroup(
  pid: number,
  runSpawnSync: typeof spawnSync,
  runKill: (pid: number, signal?: NodeJS.Signals | number) => boolean,
  deps?: ProcessGroupDeps,
): InspectResult {
  try { runKill(-pid, 0) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return { running: false, owned: false }
    if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e
  }
  const expectedUid = deps?.expectedUid ?? (typeof process.getuid === "function" ? process.getuid() : undefined)
  const ps = runSpawnSync("ps", ["-axww", "-o", "uid=,pgid=,stat=,args="], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } })
  if (ps.status !== 0 || ps.error) throw new Error("Cannot confirm owned process group exit")
  const liveMembers: Array<{ uid: number; args: string }> = []
  for (const rawLine of ps.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(rawLine)
    if (!m) continue
    const uid = Number(m[1]), group = Number(m[2]), state = m[3]!, args = m[4] ?? ""
    if (group === pid && !state.startsWith("Z")) liveMembers.push({ uid, args })
  }
  if (liveMembers.length === 0) return { running: false, owned: false }
  const uidMatched = expectedUid === undefined ? liveMembers : liveMembers.filter((m) => m.uid === expectedUid)
  if (uidMatched.length === 0) return { running: true, owned: false }
  const needCmdFilter = (deps?.expectedCommands?.length ?? 0) > 0 || (deps?.expectedCommandSubstrings?.length ?? 0) > 0
  if (needCmdFilter) {
    const matched = uidMatched.some((m) => matchesExpected(m.args, deps?.expectedCommands, deps?.expectedCommandSubstrings))
    return { running: true, owned: matched }
  }
  return { running: true, owned: true }
}

function inspectProcess(pid: number, deps?: ProcessGroupDeps): InspectResult {
  valid(pid)
  if (deps?.verifyOwner && !deps.verifyOwner(pid)) return { running: false, owned: false }
  const platform = deps?.platform ?? process.platform
  const runSpawnSync = deps?.spawnSync ?? spawnSync
  const runKill = deps?.kill ?? process.kill
  return platform === "win32"
    ? inspectWinProcess(pid, runSpawnSync, runKill, deps)
    : inspectPosixGroup(pid, runSpawnSync, runKill, deps)
}

export function verifyProcessOwnership(pid: number, deps?: ProcessGroupDeps): boolean {
  const info = inspectProcess(pid, deps)
  return info.running && info.owned
}

export function processGroupRunning(pid: number, deps?: ProcessGroupDeps): boolean {
  return verifyProcessOwnership(pid, deps)
}

export async function stopProcessGroup(pid: number | undefined, exited: Promise<unknown>, deps?: ProcessGroupDeps): Promise<void> {
  if (pid !== undefined) {
    valid(pid)
    if (pid === process.pid) throw new Error("Refusing to stop current process group PID")
  }
  const platform = deps?.platform ?? process.platform
  const runSpawnSync = deps?.spawnSync ?? spawnSync
  const runKill = deps?.kill ?? process.kill
  const delayMs = deps?.delayMs ?? 25
  const escalateMs = deps?.escalateMs ?? 1500
  const timeoutMs = deps?.timeoutMs ?? 5000
  let closed = false
  let ownershipLost = false
  void exited.then(() => { closed = true }, () => { closed = true })

  // 清理前记录目标进程镜像名，若升级信号期间 PID 被宿主机复用为其他可执行文件则立即中止清理。
  let initialWinImage: string | undefined
  if (pid !== undefined && platform === "win32") {
    const initial = inspectProcess(pid, deps)
    if (!initial.running || !initial.owned) ownershipLost = true
    else if (initial.imageName) initialWinImage = initial.imageName.toLowerCase()
  }

  const stillOwnedRunning = (): boolean => {
    if (pid === undefined || ownershipLost) return false
    const info = inspectProcess(pid, deps)
    if (!info.running || !info.owned) {
      if (info.running && !info.owned) ownershipLost = true
      return false
    }
    if (platform === "win32" && initialWinImage && info.imageName && info.imageName.toLowerCase() !== initialWinImage) {
      ownershipLost = true
      return false
    }
    return true
  }

  const signal = (name: NodeJS.Signals) => {
    if (pid === undefined || !stillOwnedRunning()) return
    if (platform === "win32") {
      const force = name === "SIGKILL"
      const args = force ? ["/PID", String(pid), "/T", "/F"] : ["/PID", String(pid), "/T"]
      const killed = runSpawnSync("taskkill", args, { encoding: "utf8", windowsHide: true })
      if (!killed.error && killed.status === 0) return
      if (!stillOwnedRunning()) return
      if (!force) return
      try { runKill(pid, "SIGKILL") } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        if (code === "ESRCH") return
        if (code === "EPERM" && !stillOwnedRunning()) return
        throw e
      }
      return
    }
    try { runKill(-pid, name) } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return
      // macOS仅剩僵尸成员时可能返回EPERM；活成员或无法确认时仍拒绝清理。
      if ((e as NodeJS.ErrnoException).code === "EPERM" && !stillOwnedRunning()) return
      throw e
    }
  }
  signal("SIGTERM")
  const started = Date.now(); let killed = false
  while (!closed || stillOwnedRunning()) {
    if (!killed && Date.now() - started >= escalateMs) { signal("SIGKILL"); killed = true }
    if (Date.now() - started > timeoutMs) throw new Error("Owned process group cleanup could not be confirmed")
    await delay(delayMs)
  }
  await exited
}
