// 熔断：每个回合有预算（token、命令条数、墙钟时间、内存），同一个错误连续出现太多次也要停。
// 这是后端强制，不靠提示词：超限时 Gateway 中断回合、保留已有产物、给出可读说明，不吞错误。
// 墙钟时间不含“等你做决定”的时间；用户发新消息后预算按新一轮重新计算。
// 默认值是安全上限，不是研究口径；用环境变量调整（KAUSAL_* 优先，兼容 KILLSTATA_*）：
//   KAUSAL_TURN_TOKEN_BUDGET（默认 6000000）、KAUSAL_TURN_MAX_COMMANDS（120）、KAUSAL_TURN_WALLCLOCK_S（1800）、
//   KAUSAL_REPEAT_ERROR_LIMIT（4）、KAUSAL_PROCESS_MEMORY_MB（8192）。
import path from "node:path"
import type { UsageTiming } from "../../../packages/contract/src"
export type Limits = { tokens: number; commands: number; wallclockMs: number; repeatErrors: number; memoryMB: number }
const num = (primary: string, fallback: string, d: number) => {
  const v = Number(process.env[primary] ?? process.env[fallback])
  return Number.isFinite(v) && v > 0 ? v : d
}
export const limits = (): Limits => ({
  tokens: num("KAUSAL_TURN_TOKEN_BUDGET", "KILLSTATA_TURN_TOKEN_BUDGET", 6_000_000),
  commands: num("KAUSAL_TURN_MAX_COMMANDS", "KILLSTATA_TURN_MAX_COMMANDS", 120),
  wallclockMs: num("KAUSAL_TURN_WALLCLOCK_S", "KILLSTATA_TURN_WALLCLOCK_S", 1800) * 1000,
  repeatErrors: num("KAUSAL_REPEAT_ERROR_LIMIT", "KILLSTATA_REPEAT_ERROR_LIMIT", 4),
  memoryMB: num("KAUSAL_PROCESS_MEMORY_MB", "KILLSTATA_PROCESS_MEMORY_MB", 8192),
})

export type TripKind = "tokens" | "commands" | "wallclock" | "repeat_error" | "memory"
export type Trip = { kind: TripKind; message: string }
const M = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1e3)}K`)
const CONTINUE = "已有的文件和结果都保留。可以发新消息让它继续（预算按新一轮重新计算），或先告诉它换一种做法。"

/** 把一条错误输出归一成签名：取最后一行有内容的文字，数字、十六进制和路径统一抹掉，这样“同一个错误”能被认出来。 */
export function errorSignature(output: string, exitCode: number | null | undefined): string {
  const lines = String(output ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const last = lines.at(-1) ?? ""
  const s = last
    .replace(/0x[0-9a-f]+/gi, "#")
    .replace(
      /(?<=")(?:[A-Za-z]:\\|\\\\)[^"\r\n]+(?=")|(?<=')(?:[A-Za-z]:\\|\\\\)[^'\r\n]+(?=')|(?:[A-Za-z]:\\|\\\\)(?:[^\s'":;,<>|&/\\]+(?: +[^\s'":;,<>|&/\\]+)*\\)*[^\s'":;,()<>|&/\\]*|(?:\/[\w.@+~-]+){2,}/g,
      "<path>",
    )
    .replace(/\d+/g, "#")
    .toLowerCase()
    .slice(0, 140)
  return s || `exit ${exitCode ?? "?"}`
}

type State = { turnId: string; startedAt: number; activeMs: number; waitingMs: number; waiting: boolean; phaseSince: number; lastTick: number; commands: number; tokens: number; lastTotal?: number; lastSig?: string; repeat: number; tripped: boolean }

export class TurnMonitor {
  private s = new Map<string, State>()
  constructor(private onTrip: (threadId: string, turnId: string, trip: Trip) => void, private now: () => number = Date.now) {}

  begin(threadId: string, turnId: string) {
    const prev = this.s.get(threadId)
    if (prev?.turnId === turnId) return
    const at = this.now()
    this.s.set(threadId, { turnId, startedAt: at, activeMs: 0, waitingMs: 0, waiting: false, phaseSince: at, lastTick: at, commands: 0, tokens: 0, lastTotal: prev?.lastTotal, repeat: 0, tripped: false })
  }
  private advance(st: State) {
    const at = Math.max(st.lastTick, this.now()), delta = at - st.lastTick
    if (st.waiting) st.waitingMs += delta; else st.activeMs += delta
    st.lastTick = at
  }
  /** pending集合是否非空由Worker提供；在每个真实等待边界推进同一时钟。 */
  setWaiting(threadId: string, waiting: boolean) {
    const st = this.s.get(threadId); if (!st) return
    this.advance(st)
    if (st.waiting !== waiting) { st.waiting = waiting; st.phaseSince = st.lastTick }
  }
  timing(threadId: string): UsageTiming | undefined {
    const st = this.s.get(threadId); if (!st) return undefined
    this.advance(st)
    return { turnId: st.turnId, phase: st.waiting ? "waiting" : "running", startedAt: st.startedAt, phaseSince: st.phaseSince, activeMs: st.activeMs, waitingMs: st.waitingMs, observedAt: st.lastTick }
  }
  /** 回合结束：返回本回合的用量（命令条数、token、不含等用户的时长），供结果记录使用。 */
  end(threadId: string): { commands: number; tokens: number; activeMs: number; timing: UsageTiming } | undefined {
    const x = this.s.get(threadId), timing = this.timing(threadId)
    if (!x || !timing) return undefined
    x.tripped = true; this.s.delete(threadId)
    return { commands: x.commands, tokens: x.tokens, activeMs: x.activeMs, timing: { ...timing, phase: "ended", phaseSince: timing.observedAt } }
  }
  has(threadId: string) { return this.s.has(threadId) }
  private trip(threadId: string, st: State, t: Trip) { if (st.tripped) return; st.tripped = true; this.onTrip(threadId, st.turnId, t) }

  /** 一条命令开始。 */
  command(threadId: string) {
    const st = this.s.get(threadId); if (!st || st.tripped) return
    st.commands++; const L = limits()
    if (st.commands > L.commands) this.trip(threadId, st, { kind: "commands", message: `已停止本轮：命令条数超过上限（${L.commands} 条），模型可能陷在循环里。${CONTINUE}` })
  }
  /** 一条命令或工具调用结束；失败时传错误签名。连续出现同一个错误 N 次就停。成功会打断“连续”。 */
  outcome(threadId: string, ok: boolean, signature = "") {
    const st = this.s.get(threadId); if (!st || st.tripped) return
    if (ok) { st.lastSig = undefined; st.repeat = 0; return }
    if (signature && signature === st.lastSig) st.repeat++; else { st.lastSig = signature; st.repeat = 1 }
    const L = limits()
    if (st.repeat >= L.repeatErrors) this.trip(threadId, st, { kind: "repeat_error", message: `已停止本轮：同一个错误连续出现了 ${st.repeat} 次（${signature.slice(0, 100)}）。继续重试没有意义，请看一下这个错误，告诉模型怎么处理（换做法、补充缺少的信息）。${CONTINUE}` })
  }
  /** 累计用量更新：用累计值的增量计入本轮；没有基线时用 last。 */
  tokens(threadId: string, total: number | undefined, last: number | undefined) {
    const st = this.s.get(threadId); if (!st || st.tripped) return
    const delta = total !== undefined && st.lastTotal !== undefined ? Math.max(0, total - st.lastTotal) : (last ?? 0)
    if (total !== undefined) st.lastTotal = total
    st.tokens += delta; const L = limits()
    if (st.tokens > L.tokens) this.trip(threadId, st, { kind: "tokens", message: `已停止本轮：本轮已用 ${M(st.tokens)} tokens，超过预算 ${M(L.tokens)}。${CONTINUE}` })
  }
  /** 定时检查墙钟与内存。waiting(thread)=true 表示在等用户决定，这段时间不计入墙钟。 */
  tick(waiting: (threadId: string) => boolean, memoryMB?: (threadId: string) => number) {
    const L = limits()
    for (const [threadId, st] of this.s) {
      if (st.tripped) continue
      this.setWaiting(threadId, waiting(threadId))
      if (st.activeMs > L.wallclockMs) { this.trip(threadId, st, { kind: "wallclock", message: `已停止本轮：已运行 ${Math.round(st.activeMs / 60000)} 分钟（不含等你做决定的时间），超过上限 ${Math.round(L.wallclockMs / 60000)} 分钟。${CONTINUE}` }); continue }
      const mem = memoryMB?.(threadId) ?? 0
      if (mem > L.memoryMB) this.trip(threadId, st, { kind: "memory", message: `已停止本轮：有进程占用了 ${Math.round(mem)} MB 内存，超过上限 ${L.memoryMB} MB。${CONTINUE}` })
    }
  }
}

/** 某个进程的所有后代进程（按 ps 的父子关系）及其 RSS（MB）。 */
export function descendants(rootPid: number, ps: string): { pid: number; rssMB: number }[] {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return []
  const rows = ps.split(/\r?\n/).map((l) => l.trim().split(/\s+/).map(Number)).filter((r) => r.length >= 3 && r.every(Number.isFinite)) as [number, number, number][]
  const kids = new Map<number, [number, number][]>()
  for (const [pid, ppid, rss] of rows) kids.set(ppid, [...(kids.get(ppid) ?? []), [pid, rss]])
  const out: { pid: number; rssMB: number }[] = []
  const stack = [rootPid]
  const seen = new Set<number>([rootPid])
  while (stack.length) {
    const p = stack.pop()!
    for (const [pid, rss] of kids.get(p) ?? []) {
      if (seen.has(pid)) continue
      seen.add(pid)
      out.push({ pid, rssMB: rss / 1024 })
      stack.push(pid)
    }
  }
  return out
}

export function winProcessCommand(env: NodeJS.ProcessEnv = process.env): string[] {
  const sysRoot = env.SystemRoot || env.SYSTEMROOT || env.WINDIR
  const exe = sysRoot ? path.win32.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe"
  return [
    exe,
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $([math]::Floor($_.WorkingSetSize / 1024))" }',
  ]
}

export type ProcessSamplerDeps = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  spawnSync?: (cmd: string[], opts: { stdout: "pipe"; stderr: "ignore"; timeout?: number }) => { stdout?: Uint8Array | Buffer | null }
}

export function sampleProcesses(deps?: ProcessSamplerDeps): string {
  const platform = deps?.platform ?? process.platform
  const runSync = deps?.spawnSync ?? ((cmd, opts) => Bun.spawnSync(cmd, opts))
  try {
    const cmd = platform === "win32" ? winProcessCommand(deps?.env) : ["ps", "-axo", "pid=,ppid=,rss="]
    const res = runSync(cmd, { stdout: "pipe", stderr: "ignore", ...(platform === "win32" ? { timeout: 5000 } : {}) })
    return res.stdout ? new TextDecoder().decode(res.stdout) : ""
  } catch {
    return ""
  }
}

export type AsyncProcessSamplerDeps = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  spawn?: typeof Bun.spawn
}

export async function sampleProcessesAsync(deps?: AsyncProcessSamplerDeps): Promise<string> {
  const platform = deps?.platform ?? process.platform
  const runAsync = deps?.spawn ?? Bun.spawn
  const cmd = platform === "win32" ? winProcessCommand(deps?.env) : ["ps", "-axo", "pid=,ppid=,rss="]
  let proc: ReturnType<typeof Bun.spawn> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    proc = runAsync(cmd, { stdout: "pipe", stderr: "ignore" })
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try { proc?.kill() } catch {}
        reject(new Error("process sample timeout"))
      }, 5000)
    })
    const stdout = proc.stdout
    if (!stdout || typeof stdout === "number") return ""
    const text = await Promise.race([new Response(stdout).text(), timeoutPromise])
    await Promise.race([proc.exited, timeoutPromise])
    return text
  } catch {
    try { proc?.kill() } catch {}
    return ""
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

let sharedPsCache = ""
let sharedPsAt = 0
let sharedPsInflight: Promise<string> | null = null
const SHARED_PS_TTL_MS = 1800

/** 全工作区共享的异步进程采样缓存（避免每个 worker 每 2s 同步阻塞 Bun.spawnSync(["ps"])）。 */
export function getSharedProcessSample(deps?: AsyncProcessSamplerDeps): string {
  const now = Date.now()
  if (!sharedPsInflight && now - sharedPsAt >= SHARED_PS_TTL_MS) {
    sharedPsInflight = sampleProcessesAsync(deps)
      .then((out) => {
        if (out) {
          sharedPsCache = out
          sharedPsAt = Date.now()
        }
        return sharedPsCache
      })
      .catch(() => sharedPsCache)
      .finally(() => { sharedPsInflight = null })
  }
  return sharedPsCache
}

export type KillProcessDeps = {
  platform?: NodeJS.Platform
  spawnSync?: (cmd: string[], opts: { stdout: "ignore"; stderr: "ignore"; timeout?: number }) => { exitCode?: number | null }
  kill?: (pid: number, sig: NodeJS.Signals) => void
}

export function killDescendantProcess(pid: number, deps?: KillProcessDeps): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  const platform = deps?.platform ?? process.platform
  const kill = deps?.kill ?? ((p: number, sig: NodeJS.Signals) => process.kill(p, sig))
  if (platform === "win32") {
    const runSync = deps?.spawnSync ?? ((cmd, opts) => Bun.spawnSync(cmd, opts))
    try {
      const res = runSync(["taskkill", "/PID", String(pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore", timeout: 5000 })
      if (res.exitCode === 0) return
    } catch {
      // taskkill failed; fallback to SIGKILL
    }
    try { kill(pid, "SIGKILL") } catch { /* 已经退出 */ }
    return
  }
  try { kill(pid, "SIGKILL") } catch { /* 已经退出 */ }
}
