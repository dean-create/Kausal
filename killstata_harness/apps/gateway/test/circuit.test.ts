// D5：熔断的纯逻辑（假时钟，快）：预算、命令条数、重复错误、墙钟（不含等用户）、内存、只触发一次。
import { afterEach, describe, expect, test } from "bun:test"
import { descendants, errorSignature, killDescendantProcess, sampleProcesses, sampleProcessesAsync, TurnMonitor, type Trip, winProcessCommand } from "../src/circuit"

const ENV = ["KILLSTATA_TURN_TOKEN_BUDGET", "KILLSTATA_TURN_MAX_COMMANDS", "KILLSTATA_TURN_WALLCLOCK_S", "KILLSTATA_REPEAT_ERROR_LIMIT", "KILLSTATA_PROCESS_MEMORY_MB"]
afterEach(() => { for (const k of ENV) delete process.env[k] })
function mk() { let t = 0; const trips: Trip[] = []; const m = new TurnMonitor((_th, _tu, tr) => trips.push(tr), () => t); return { m, trips, advance: (ms: number) => (t += ms) } }

describe("命令条数", () => {
  test("超过上限即停，只触发一次，之后不再触发", () => {
    process.env.KILLSTATA_TURN_MAX_COMMANDS = "3"; const { m, trips } = mk(); m.begin("t", "u1")
    for (let i = 0; i < 3; i++) m.command("t"); expect(trips).toHaveLength(0)
    m.command("t"); m.command("t"); expect(trips).toHaveLength(1); expect(trips[0]).toMatchObject({ kind: "commands" }); expect(trips[0]!.message).toContain("3 条")
  })
  test("新一轮重新计数", () => { process.env.KILLSTATA_TURN_MAX_COMMANDS = "2"; const { m, trips } = mk(); m.begin("t", "u1"); m.command("t"); m.command("t"); m.end("t"); m.begin("t", "u2"); m.command("t"); m.command("t"); expect(trips).toHaveLength(0) })
})

describe("重复错误", () => {
  test("同一个错误连续出现 N 次才停；数字、路径不同也算同一个", () => {
    process.env.KILLSTATA_REPEAT_ERROR_LIMIT = "3"; const { m, trips } = mk(); m.begin("t", "u")
    m.outcome("t", false, errorSignature("Traceback\nModuleNotFoundError: No module named 'foo' at /tmp/a1/b2/c.py line 12", 1))
    m.outcome("t", false, errorSignature("Traceback\nModuleNotFoundError: No module named 'foo' at /var/x9/y8/z.py line 99", 1)); expect(trips).toHaveLength(0)
    m.outcome("t", false, errorSignature("ModuleNotFoundError: No module named 'foo' at /home/q/w/e.py line 7", 1)); expect(trips).toHaveLength(1); expect(trips[0]!.kind).toBe("repeat_error")
  })
  test("中间成功一次就不算连续；不同的错误不累加", () => {
    process.env.KILLSTATA_REPEAT_ERROR_LIMIT = "3"; const { m, trips } = mk(); m.begin("t", "u")
    m.outcome("t", false, "a"); m.outcome("t", false, "a"); m.outcome("t", true); m.outcome("t", false, "a"); m.outcome("t", false, "a"); m.outcome("t", false, "b"); m.outcome("t", false, "b")
    expect(trips).toHaveLength(0)
  })
  test("没有输出的失败按退出码归一", () => { expect(errorSignature("", 2)).toBe("exit 2"); expect(errorSignature("\n  \n", null)).toBe("exit ?") })
})

describe("token 预算", () => {
  test("按累计值的增量计入本轮：新一轮的基线是上一轮结束时的累计值", () => {
    const { m, trips } = mk()
    m.begin("t", "u1"); m.tokens("t", 5000, 5000); m.end("t")        // 上一轮：累计 5000（默认预算内）
    process.env.KILLSTATA_TURN_TOKEN_BUDGET = "1000"
    m.begin("t", "u2"); m.tokens("t", 5400, 400); expect(trips).toHaveLength(0)   // 本轮才用了 400
    m.tokens("t", 6100, 700); expect(trips).toHaveLength(1); expect(trips[0]!.kind).toBe("tokens")    // 累计增量 1100 > 1000
  })
  test("同一个累计值的事件重复送达，不重复计数", () => {
    process.env.KILLSTATA_TURN_TOKEN_BUDGET = "1000"; const { m, trips } = mk(); m.begin("t", "u")
    m.tokens("t", 1000, 800); m.tokens("t", 1000, 800); m.tokens("t", 1000, 800)   // 累计值没变：只算第一次的 800
    expect(trips).toHaveLength(0)
    m.tokens("t", 1300, 300); expect(trips).toHaveLength(1)   // 累计增量 800+300=1100 > 1000
  })
  test("没有累计值时用 last", () => { process.env.KILLSTATA_TURN_TOKEN_BUDGET = "500"; const { m, trips } = mk(); m.begin("t", "u"); m.tokens("t", undefined, 300); m.tokens("t", undefined, 300); expect(trips).toHaveLength(1) })
})

describe("墙钟与内存", () => {
  test("墙钟超限即停；等用户决定的时间不计入", () => {
    process.env.KILLSTATA_TURN_WALLCLOCK_S = "10"; const { m, trips, advance } = mk(); m.begin("t", "u")
    let waiting = true; m.setWaiting("t", true)
    for (let i = 0; i < 20; i++) { advance(2000); m.tick(() => waiting) }   // 等了 40 秒，不计
    expect(trips).toHaveLength(0); expect(m.timing("t")!.activeMs).toBe(0)
    waiting = false; m.setWaiting("t", false); for (let i = 0; i < 4; i++) { advance(2000); m.tick(() => waiting) } expect(trips).toHaveLength(0)
    advance(4000); m.tick(() => waiting); expect(trips).toHaveLength(1); expect(trips[0]!.kind).toBe("wallclock")
  })
  test("内存超限即停", () => { process.env.KILLSTATA_PROCESS_MEMORY_MB = "500"; const { m, trips, advance } = mk(); m.begin("t", "u"); advance(2000); m.tick(() => false, () => 400); expect(trips).toHaveLength(0); advance(2000); m.tick(() => false, () => 900); expect(trips[0]).toMatchObject({ kind: "memory" }) })
  test("回合结束后不再检查", () => { process.env.KILLSTATA_TURN_WALLCLOCK_S = "1"; const { m, trips, advance } = mk(); m.begin("t", "u"); m.end("t"); advance(10000); m.tick(() => false); expect(trips).toHaveLength(0) })
})

test("descendants：按 ps 的父子关系找出所有后代及其内存，不含自己和无关进程", () => {
  const ps = "10 1 1000\n11 10 2048\n12 11 4096\n13 10 512\n20 1 99999\n"
  expect(descendants(10, ps).map((d) => d.pid).sort()).toEqual([11, 12, 13]); expect(descendants(10, ps).find((d) => d.pid === 12)!.rssMB).toBe(4)
})

describe("Windows 进程监控与路径签名", () => {
  test("errorSignature 对不同盘符/用户路径的 Windows traceback 与 UNC 路径生成一致签名", () => {
    const a = errorSignature('Traceback\r\n  File "C:\\Users\\alice\\.kausal\\workspaces\\1234\\outputs\\run.py", line 12', 1)
    const b = errorSignature('Traceback\r\n  File "D:\\Work\\bob\\.killstata-harness\\workspaces\\9999\\outputs\\run.py", line 88', 1)
    expect(a).toBe(b)
    expect(a).toBe('file "<path>", line #')
    const unc1 = errorSignature("OSError: [Errno 2] No such file: \\\\fileserver01\\share\\data\\a.csv", 1)
    const unc2 = errorSignature("OSError: [Errno 2] No such file: \\\\otherhost\\dept\\b.csv", 1)
    expect(unc1).toBe(unc2)
    expect(unc1).toContain("<path>")
    expect(errorSignature("FileNotFoundError: C:\\Program Files\\Kausal\\run.py", 1)).toBe("filenotfounderror: <path>")
    expect(errorSignature('File "C:\\Program Files\\Kausal\\run.py", line 12', 1)).toBe('file "<path>", line #')
    expect(errorSignature("OSError: 'C:\\Program Files (x86)\\Kausal\\run.py'", 1)).toBe("oserror: '<path>'")
  })

  test("descendants 兼容 Windows CRLF 输出并保护 rootPid <= 0", () => {
    const winPs = "10 1 1000\r\n11 10 2048\r\n12 11 4096\r\n20 0 9999\r\n"
    expect(descendants(10, winPs).map((d) => d.pid).sort()).toEqual([11, 12])
    expect(descendants(0, winPs)).toEqual([])
    expect(descendants(-1, winPs)).toEqual([])
  })

  test("win32 采样使用 PowerShell Get-CimInstance，killDescendantProcess 仅用 taskkill /T /F 并回退 SIGKILL", async () => {
    const cmd = winProcessCommand({ SystemRoot: "D:\\Windows" })
    expect(cmd[0]).toBe("D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
    expect(cmd.at(-1)).toContain("Get-CimInstance Win32_Process")

    const syncCalls: string[][] = []
    const sampled = sampleProcesses({
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      spawnSync: (c) => {
        syncCalls.push(c)
        return { stdout: Buffer.from("10 1 1024\r\n11 10 2048\r\n") }
      },
    })
    expect(syncCalls[0]![0]).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
    expect(sampled).toContain("11 10 2048")

    const asyncSampled = await sampleProcessesAsync({
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      spawn: (() => ({
        stdout: new Blob(["10 1 1024\r\n12 10 4096\r\n"]).stream(),
        exited: Promise.resolve(0),
        kill() {},
      })) as unknown as typeof Bun.spawn,
    })
    expect(asyncSampled).toContain("12 10 4096")

    const killedCmds: string[][] = []
    const fallbackKills: [number, NodeJS.Signals][] = []
    killDescendantProcess(4242, {
      platform: "win32",
      spawnSync: (c) => {
        killedCmds.push(c)
        return { exitCode: 0 }
      },
      kill: (p, sig) => fallbackKills.push([p, sig]),
    })
    expect(killedCmds).toEqual([["taskkill", "/PID", "4242", "/T", "/F"]])
    expect(fallbackKills).toEqual([])

    killDescendantProcess(5252, {
      platform: "win32",
      spawnSync: () => ({ exitCode: 1 }),
      kill: (p, sig) => fallbackKills.push([p, sig]),
    })
    expect(fallbackKills).toEqual([[5252, "SIGKILL"]])

    killDescendantProcess(0, {
      platform: "win32",
      spawnSync: () => { throw new Error("must not run") },
      kill: () => { throw new Error("must not run") },
    })
  })
})

describe("回合用量（结果记录用）", () => {
  test("end() 返回本回合的命令数、token、不含等待的时长；没有这个回合返回 undefined", () => {
    const { m, advance } = mk(); m.begin("t", "u1"); m.command("t"); m.command("t"); m.tokens("t", 1000, 1000); m.tokens("t", 1800, 800)
    advance(5000); m.tick(() => false); m.setWaiting("t", true); advance(4000); m.tick(() => true) // 后 4 秒在等用户，不计入
    expect(m.end("t")).toEqual({ commands: 2, tokens: 1800, activeMs: 5000, timing: { turnId: "u1", phase: "ended", startedAt: 0, phaseSince: 9000, activeMs: 5000, waitingMs: 4000, observedAt: 9000 } })
    expect(m.end("t")).toBeUndefined(); expect(m.end("nope")).toBeUndefined()
  })
})
