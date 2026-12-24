import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { parseArguments } from "../src/args"
import { commandBasename, processGroupRunning, stopProcessGroup, verifyProcessOwnership } from "../src/process-group"

const harnessRoot = path.resolve(import.meta.dir, "../../..")
const repoRoot = path.resolve(harnessRoot, "..")
mkdirSync(path.join(harnessRoot, ".cache"), { recursive: true })
const tmpBase = mkdtempSync(path.join(harnessRoot, ".cache/wave3-launcher-"))

afterAll(() => {
  rmSync(tmpBase, { recursive: true, force: true })
})

test("S-09: 默认端口与 start.ts 对齐为 3090，显式 --port 0 仍允许随机端口", () => {
  expect(parseArguments([]).port).toBe(3090)
  expect(parseArguments(["run"]).port).toBe(3090)
  expect(parseArguments(["run", "--port", "0"]).port).toBe(0)
  expect(parseArguments(["run", "--port", "4123"]).port).toBe(4123)
  expect(parseArguments(["rollback"]).port).toBe(3090)
})

test("S-10: launcher src 严格纯 Node >= 22，不含任何 Bun 专有 API", () => {
  for (const name of ["args.ts", "cli.ts", "process-group.ts"]) {
    const src = readFileSync(path.join(harnessRoot, "packages/launcher/src", name), "utf8")
    expect(src, `${name} must not call Bun.*`).not.toMatch(/\bBun\./)
    expect(src, `${name} must not import bun:*`).not.toMatch(/["']bun:/)
  }
})

test("S-10: isArchiveUrl 与 --archive 正确区分 Windows 盘符路径与 http/https/file URL", async () => {
  const prevFlag = process.env.KAUSAL_CLI_TEST_IMPORT
  process.env.KAUSAL_CLI_TEST_IMPORT = "1"
  try {
    const { isArchiveUrl, runLauncher } = await import("../src/cli")
    expect(isArchiveUrl("https://example.invalid/Kausal-win-x64.zip")).toBe(true)
    expect(isArchiveUrl("http://example.invalid/Kausal-win-x64.zip")).toBe(true)
    expect(isArchiveUrl("file:///tmp/Kausal.zip")).toBe(true)
    expect(isArchiveUrl("HTTPS://EXAMPLE.INVALID/a.zip")).toBe(true)

    expect(isArchiveUrl("C:\\Kausal.zip")).toBe(false)
    expect(isArchiveUrl("D:/pkg.zip")).toBe(false)
    expect(isArchiveUrl("c:\\Users\\alice\\Downloads\\Kausal-win-x64.zip")).toBe(false)
    expect(isArchiveUrl("\\\\server\\share\\Kausal.zip")).toBe(false)
    expect(isArchiveUrl("./Kausal.zip")).toBe(false)
    expect(isArchiveUrl("ftp://example.invalid/Kausal.zip")).toBe(false)

    const shaA = "a".repeat(64)
    const shaB = "b".repeat(64)
    const installDir = path.join(tmpBase, "win-drive-install")
    const dataDir = path.join(tmpBase, "win-drive-data")
    mkdirSync(installDir, { recursive: true })
    mkdirSync(dataDir, { recursive: true })

    for (const winArchive of ["C:\\Kausal.zip", "D:/pkg.zip"]) {
      let downloadCalls = 0
      const extractedSources: string[] = []
      await runLauncher(
        ["run", "--archive", winArchive, "--archive-sha", shaA, "--manifest-sha", shaB, "--install-dir", installDir, "--data-dir", dataDir, "--no-open"],
        {
          platform: "win32",
          execPath: "C:\\Tools\\node.exe",
          log: () => {},
          errorLog: () => {},
          prepareInstallRoot: (opts) => opts.installRoot,
          acquireLauncherLock: () => ({ release: () => {}, setProcess: () => {} }),
          currentRelease: () => null,
          downloadArchive: async () => {
            downloadCalls++
            throw new Error("Windows drive path must not invoke downloadArchive")
          },
          extractReleaseArchive: async (archivePath) => {
            extractedSources.push(archivePath)
            return {} as any
          },
          prepareLocalRelease: async (src, opts) => ({
            status: "runtime_ready",
            release: { id: shaB, directory: src, status: "assets_installed", manifest: {} as any },
            environmentId: shaA,
            environmentDir: path.join(opts.installRoot, "runtime", "environments", shaA),
            runtimeRoot: path.join(opts.installRoot, "runtime"),
            python: "python.exe",
          }),
          startPreparedRelease: async () => ({
            origin: "http://127.0.0.1:3090",
            launchUrl: "http://127.0.0.1:3090/?token=win_drive_tok",
            pid: 9001,
            exited: Promise.resolve({ code: 0, signal: null }),
            stop: async () => {},
          }),
          activatePreparedRelease: () => ({} as any),
        },
      )
      expect(downloadCalls).toBe(0)
      expect(extractedSources).toHaveLength(1)
      expect(extractedSources[0]).toMatch(/^[CD]:\\/)
    }

    // HTTPS URL 仍走 downloadArchive -> extractReleaseArchive
    let downloadedUrl = ""
    let extractedCount = 0
    await runLauncher(
      ["run", "--archive", "https://example.invalid/Kausal.zip", "--archive-sha", shaA, "--manifest-sha", shaB, "--install-dir", installDir, "--data-dir", dataDir, "--no-open"],
      {
        platform: "win32",
        execPath: "C:\\Tools\\node.exe",
        log: () => {},
        errorLog: () => {},
        prepareInstallRoot: (opts) => opts.installRoot,
        acquireLauncherLock: () => ({ release: () => {}, setProcess: () => {} }),
        currentRelease: () => null,
        downloadArchive: async (url) => {
          downloadedUrl = url
          return { sha256: shaA, size: 123 }
        },
        extractReleaseArchive: async () => {
          extractedCount++
          return {} as any
        },
        prepareLocalRelease: async (src, opts) => ({
          status: "runtime_ready",
          release: { id: shaB, directory: src, status: "assets_installed", manifest: {} as any },
          environmentId: shaA,
          environmentDir: path.join(opts.installRoot, "runtime", "environments", shaA),
          runtimeRoot: path.join(opts.installRoot, "runtime"),
          python: "python.exe",
        }),
        startPreparedRelease: async () => ({
          origin: "http://127.0.0.1:3090",
          launchUrl: "http://127.0.0.1:3090/?token=https_tok",
          pid: 9002,
          exited: Promise.resolve({ code: 0, signal: null }),
          stop: async () => {},
        }),
        activatePreparedRelease: () => ({} as any),
      },
    )
    expect(downloadedUrl).toBe("https://example.invalid/Kausal.zip")
    expect(extractedCount).toBe(1)
  } finally {
    if (prevFlag === undefined) delete process.env.KAUSAL_CLI_TEST_IMPORT
    else process.env.KAUSAL_CLI_TEST_IMPORT = prevFlag
  }
})

test("S-10: process-group 清理前核验目标 PID 归属，防 Windows/POSIX PID 复用误杀无关宿主进程", async () => {
  // 1. 自杀保护：禁止停止当前进程自身 PID
  await expect(stopProcessGroup(process.pid, Promise.resolve())).rejects.toThrow(/current process/i)

  // 2. Windows: 目标 PID 已被无关进程 notepad.exe 复用 -> expectedCommands 拒绝并绝不调用 taskkill
  const foreignActions: string[] = []
  const aliveKill = () => true
  const foreignSpawn = ((file: string, args: string[]) => {
    if (file === "tasklist") {
      return { status: 0, stdout: '"notepad.exe","4321","Console","1","8,000 K"\r\n', stderr: "" }
    }
    foreignActions.push(`${file}:${args.join(" ")}`)
    return { status: 0, stdout: "", stderr: "" }
  }) as any

  expect(verifyProcessOwnership(4321, { platform: "win32", kill: aliveKill, spawnSync: foreignSpawn, expectedCommands: ["bun"] })).toBe(false)
  expect(processGroupRunning(4321, { platform: "win32", kill: aliveKill, spawnSync: foreignSpawn, expectedCommands: ["bun"] })).toBe(false)
  await stopProcessGroup(4321, Promise.resolve(), {
    platform: "win32",
    kill: aliveKill,
    spawnSync: foreignSpawn,
    expectedCommands: ["bun"],
    delayMs: 5,
    escalateMs: 15,
    timeoutMs: 200,
  })
  expect(foreignActions).toEqual([])

  // 3. Windows: 温和 /T 后 PID 在升级 /T /F 前被复用为 explorer.exe -> 检测到镜像名漂移并中止强杀
  let imageNow = "bun.exe"
  const driftActions: string[] = []
  const driftSpawn = ((file: string, args: string[]) => {
    if (file === "tasklist") {
      return { status: 0, stdout: `"${imageNow}","5555","Console","1","12,000 K"\r\n`, stderr: "" }
    }
    driftActions.push(`${file}:${args.join(" ")}`)
    // 温和 SIGTERM 后进程退出，同 PID 立即被宿主机复用为 explorer.exe
    imageNow = "explorer.exe"
    return { status: 0, stdout: "", stderr: "" }
  }) as any

  let resolveExit!: () => void
  const exited = new Promise<void>((r) => { resolveExit = r })
  setTimeout(resolveExit, 20)
  await stopProcessGroup(5555, exited, {
    platform: "win32",
    kill: aliveKill,
    spawnSync: driftSpawn,
    delayMs: 5,
    escalateMs: 10,
    timeoutMs: 500,
  })
  expect(driftActions).toEqual(["taskkill:/PID 5555 /T"])

  // 4. POSIX: PGID 7777 属于不同 UID（如 root=0）时绝不发送 SIGTERM/SIGKILL
  const posixSignals: Array<[number, string | number | undefined]> = []
  const posixKill = (pid: number, sig?: NodeJS.Signals | number) => {
    posixSignals.push([pid, sig])
    if (sig === 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" })
    return true
  }
  const posixPsForeignUid = (() => ({
    status: 0,
    stdout: "    0  7777 Ss   /usr/sbin/unrelated-daemon --serve\n",
    stderr: "",
  })) as any
  expect(processGroupRunning(7777, { platform: "darwin", kill: posixKill, spawnSync: posixPsForeignUid, expectedUid: 501 })).toBe(false)
  posixSignals.length = 0
  await stopProcessGroup(7777, Promise.resolve(), {
    platform: "darwin",
    kill: posixKill,
    spawnSync: posixPsForeignUid,
    expectedUid: 501,
    delayMs: 5,
    escalateMs: 15,
    timeoutMs: 200,
  })
  expect(posixSignals.filter(([, sig]) => sig !== 0)).toEqual([])

  // 5. POSIX: 同 UID 但命令行与预期无关（PID 复用）或 verifyOwner 返回 false -> 拒绝发送信号
  const posixPsWrongCmd = (() => ({
    status: 0,
    stdout: "  501  8888 S+   /usr/bin/vim important.tex\n",
    stderr: "",
  })) as any
  posixSignals.length = 0
  await stopProcessGroup(8888, Promise.resolve(), {
    platform: "linux",
    kill: (pid, sig) => { posixSignals.push([pid, sig]); return true },
    spawnSync: posixPsWrongCmd,
    expectedUid: 501,
    expectedCommands: ["bun", "node"],
    delayMs: 5,
    escalateMs: 15,
    timeoutMs: 200,
  })
  expect(posixSignals.filter(([, sig]) => sig !== 0)).toEqual([])

  // 6. POSIX ps 必须携带 -ww 防 Linux procps-ng 80 列截断，且路径含空格的未加引号 argv[0] 能准确提取可执行名
  let capturedPsArgs: string[] = []
  const spacedPs = ((_file: string, args: string[]) => {
    capturedPsArgs = args
    return {
      status: 0,
      stdout: "  501  9123 S+   /Users/Jane M Doe/Applications/Kausal.app/Contents/Resources/release/runtime/bun --no-env-file /Users/Jane M Doe/cli.js\n",
      stderr: "",
    }
  }) as any
  expect(
    verifyProcessOwnership(9123, {
      platform: "darwin",
      kill: () => true,
      spawnSync: spacedPs,
      expectedUid: 501,
      expectedCommands: ["bun"],
      expectedCommandSubstrings: ["kausal.app"],
    }),
  ).toBe(true)
  expect(capturedPsArgs).toContain("-axww")

  expect(commandBasename("/Users/Jane Doe/Applications/Kausal.app/Contents/Resources/release/runtime/bun --no-env-file /tmp/cli.js")).toBe("bun")
  expect(commandBasename("/Users/Jane M Doe/My App/runtime/bun --version")).toBe("bun")
  expect(commandBasename("C:\\Program Files\\Kausal\\runtime\\bun.exe --no-env-file C:\\tmp\\cli.js")).toBe("bun")
  expect(commandBasename("/usr/bin/vim /Users/alice/bun")).toBe("vim")
  expect(commandBasename("/usr/bin/vim important.tex")).toBe("vim")
})

test("S-10: kausal_stub.c、KausalLauncher.swift 与 release.yml 满足 Job Object、有界锁修复、最小权限与 SHA 锁定", () => {
  const stubC = readFileSync(path.join(harnessRoot, "scripts/windows/kausal_stub.c"), "utf8")
  expect(stubC).toContain("CreateJobObjectW")
  expect(stubC).toContain("JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE")
  expect(stubC).toContain("SetInformationJobObject")
  expect(stubC).toContain("AssignProcessToJobObject")
  expect(stubC).toContain("CREATE_SUSPENDED")
  expect(stubC).toContain("ResumeThread")
  expect(stubC).toContain("CloseHandle(hJob)")

  const swift = readFileSync(path.join(harnessRoot, "scripts/macos/KausalLauncher.swift"), "utf8")
  expect(swift).toContain("maxRepairAttempts")
  expect(swift).toContain("repairTimeoutSeconds")
  expect(swift).toContain("isLockConflictMessage")
  expect(swift).toContain("launchGeneration")
  expect(swift).toContain("DispatchSemaphore")
  expect(swift).toContain("DispatchGroup")

  const yml = readFileSync(path.join(repoRoot, ".github/workflows/release.yml"), "utf8")
  // 顶层最小只读权限；仅 publish-release 拥有 contents: write
  expect(yml).toMatch(/^permissions:\n\s+contents:\s*read\b/m)
  expect(yml).not.toMatch(/^permissions:\n\s+contents:\s*write\b/m)
  const writeMatches = yml.match(/contents:\s*write/g) ?? []
  expect(writeMatches).toHaveLength(1)
  expect(yml).toMatch(/publish-release:[\s\S]*?permissions:\n\s+contents:\s*write/)

  // Tauri 2 原生桌面壳同样通过 Win32 Job Object 与 CREATE_NO_WINDOW 保障零黑框和退出零孤儿进程
  const sidecarRs = readFileSync(path.join(harnessRoot, "apps/desktop/src-tauri/src/sidecar.rs"), "utf8")
  expect(sidecarRs).toContain("CreateJobObjectW")
  expect(sidecarRs).toContain("JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE")
  expect(sidecarRs).toContain("AssignProcessToJobObject")
  expect(sidecarRs).toContain("CREATE_NO_WINDOW")

  // 全部 uses: 均锁定至 40 位十六进制 commit SHA
  const usesLines = [...yml.matchAll(/^\s*uses:\s*(\S+)/gm)].map((m) => m[1]!)
  expect(usesLines.length).toBeGreaterThanOrEqual(10)
  for (const ref of usesLines) {
    expect(ref, `Unpinned action ref: ${ref}`).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/)
  }

  // 产物完整性校验（含纯 LF 防 macOS shasum -c 报 \r 错误）与轻量无 wheel 门禁
  expect(yml).toContain("build-desktop.ts --strict-bins")
  expect(yml).toContain("tr -d '\\r' > SHA256SUMS.txt")
  expect(yml).toContain("SHA256SUMS-win-x64.txt")
  expect(yml).toContain("sha256sum -c SHA256SUMS.txt")
  expect(yml).toContain("shasum -a 256 -c SHA256SUMS-macos-arm64.txt")
})
