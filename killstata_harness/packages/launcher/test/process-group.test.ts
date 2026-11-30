import { expect, test } from "bun:test"
import { processGroupRunning, stopProcessGroup } from "../src/process-group"

test("win32 processGroupRunning 从不调用 kill(-pid) 且结合 tasklist / Get-CimInstance 判断存活", () => {
  const killCalls: Array<[number, string | number | undefined]> = []
  const spawnCalls: Array<{ file: string; args: string[] }> = []

  const esrchKill = (pid: number, sig?: NodeJS.Signals | number) => {
    killCalls.push([pid, sig])
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" })
  }
  expect(processGroupRunning(4321, { platform: "win32", kill: esrchKill })).toBe(false)
  expect(killCalls).toEqual([[4321, 0]])

  const aliveKill = (pid: number, sig?: NodeJS.Signals | number) => {
    killCalls.push([pid, sig])
    return true
  }
  const tasklistAlive = ((file: string, args: string[]) => {
    spawnCalls.push({ file, args })
    return { status: 0, stdout: '"bun.exe","4321","Console","1","12,000 K"\r\n', stderr: "" }
  }) as any
  expect(processGroupRunning(4321, { platform: "win32", kill: aliveKill, spawnSync: tasklistAlive })).toBe(true)
  expect(spawnCalls[0]).toEqual({ file: "tasklist", args: ["/FI", "PID eq 4321", "/NH", "/FO", "CSV"] })

  const tasklistDead = (() => ({ status: 0, stdout: "INFO: No tasks are running which match the specified criteria.\r\n", stderr: "" })) as any
  expect(processGroupRunning(4321, { platform: "win32", kill: aliveKill, spawnSync: tasklistDead })).toBe(false)

  // tasklist 失败时回退 Get-CimInstance
  const cimAlive = ((file: string) => {
    if (file === "tasklist") return { status: 1, error: new Error("no tasklist"), stdout: "", stderr: "" }
    return { status: 0, stdout: "4321\r\n9999\r\n", stderr: "" }
  }) as any
  expect(processGroupRunning(4321, { platform: "win32", kill: aliveKill, spawnSync: cimAlive })).toBe(true)
})

test("win32 stopProcessGroup 先执行 taskkill /T 再升级 /T /F 并支持 SIGKILL 兜底", async () => {
  const actions: string[] = []
  let alive = true
  let forceFailMode = false

  const killMock = (pid: number, sig?: NodeJS.Signals | number) => {
    if (sig === 0) {
      if (!alive) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" })
      return true
    }
    actions.push(`kill:${pid}:${String(sig)}`)
    alive = false
    return true
  }

  const spawnMock = ((file: string, args: string[], opts: any) => {
    expect(opts.windowsHide).toBe(true)
    if (file === "tasklist") {
      return { status: 0, stdout: alive ? '"bun.exe","5555","Console","1","10 K"\r\n' : "", stderr: "" }
    }
    actions.push(`${file}:${args.join(" ")}`)
    if (args.includes("/F")) {
      if (forceFailMode) return { status: 1, stdout: "", stderr: "access denied" }
      alive = false
      return { status: 0, stdout: "", stderr: "" }
    }
    // 温和 /T 模拟未立即退出，触发升级 /T /F
    return { status: 0, stdout: "", stderr: "" }
  }) as any

  let resolveExit!: () => void
  const exited = new Promise<void>((r) => { resolveExit = r })
  setTimeout(resolveExit, 30)
  await stopProcessGroup(5555, exited, {
    platform: "win32",
    kill: killMock,
    spawnSync: spawnMock,
    delayMs: 5,
    escalateMs: 15,
    timeoutMs: 1000,
  })
  expect(actions).toEqual(["taskkill:/PID 5555 /T", "taskkill:/PID 5555 /T /F"])

  // taskkill /F 失败时兜底 kill(pid, "SIGKILL")
  actions.length = 0
  alive = true
  forceFailMode = true
  let resolveExit2!: () => void
  const exited2 = new Promise<void>((r) => { resolveExit2 = r })
  setTimeout(resolveExit2, 30)
  await stopProcessGroup(5555, exited2, {
    platform: "win32",
    kill: killMock,
    spawnSync: spawnMock,
    delayMs: 5,
    escalateMs: 15,
    timeoutMs: 1000,
  })
  expect(actions).toEqual(["taskkill:/PID 5555 /T", "taskkill:/PID 5555 /T /F", "kill:5555:SIGKILL"])
})
