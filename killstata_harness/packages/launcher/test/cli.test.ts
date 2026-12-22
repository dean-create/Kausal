import { afterAll, beforeAll, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../..")
mkdirSync(path.join(root, ".cache"), { recursive: true })
const base = mkdtempSync(path.join(root, ".cache/cli-consumer-"))
const bundle = path.join(base, "launcher.mjs")
beforeAll(() => {
  const entry = path.join(root, "packages/launcher/src/cli.ts")
  expect(existsSync(entry), "Node CLI is missing").toBe(true)
  // 与发行构建相同，编译在新Bun进程中进行，避免跨测试文件的链接依赖缓存污染。
  const build = path.join(base, "build.ts")
  writeFileSync(build, `const built=await Bun.build({entrypoints:[process.argv[2]],target:'node',format:'esm',packages:'bundle'});if(!built.success)throw new Error(built.logs.join('\\n'));await Bun.write(process.argv[3],built.outputs[0]);`)
  const result = Bun.spawnSync([process.execPath, "--no-env-file", build, entry, bundle], { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" })
  expect(result.exitCode, result.stderr.toString()).toBe(0); expect(existsSync(bundle)).toBe(true)
})
afterAll(() => rmSync(base, { recursive: true, force: true }))
const run = (args: string[]) => Bun.spawnSync([Bun.which("node")!, bundle, ...args], { cwd: base, env: { PATH: "/usr/bin:/bin", DEEPSEEK_API_KEY: "synthetic-cli-key-no-leak" }, stdout: "pipe", stderr: "pipe" })

test("Node消费端无全局Bun仍可显示帮助与版本", () => {
  const help = run(["--help"]); expect(help.exitCode, help.stderr.toString()).toBe(0)
  const helpText = help.stdout.toString()
  expect(helpText).toContain("--manifest-sha")
  expect(helpText).toContain("--install")
  expect(helpText).toContain("Kausal")
  expect(helpText).not.toContain("KillStata")
  expect(helpText).not.toContain("开发预览")
  expect(helpText).not.toContain("此本地包未发布")
  const version = run(["--version"]); expect(version.exitCode).toBe(0); expect(version.stdout.toString().trim()).toBe("0.2.17")
})
test("坏输入在创建目录前拒绝且错误不泄露环境密钥", () => {
  const install = path.join(base, "not-created")
  const bad = run(["run", "--install-dir", install, "--data-dir", path.join(base, "data"), "--from", "missing", "--manifest-sha", "invalid"])
  expect(bad.exitCode).toBe(1); expect(existsSync(install)).toBe(false)
  expect(bad.stderr.toString()).not.toContain("synthetic-cli-key-no-leak")
})
test("空安装不会回退开发源码或使用任意旧环境", () => {
  const install = path.join(base, "empty-install")
  const result = run(["run", "--install-dir", install, "--data-dir", path.join(base, "data"), "--no-open"])
  expect(result.exitCode).toBe(1); expect(result.stderr.toString()).toMatch(/尚未安装|no.*release|not.*installed/i)
  expect(existsSync(install)).toBe(false)
})

test("win32 便携双击模式就地校验并在 LOCALAPPDATA\\Kausal\\runtime 建环，使用 rundll32 打开浏览器", async () => {
  const prevFlag = process.env.KAUSAL_CLI_TEST_IMPORT
  process.env.KAUSAL_CLI_TEST_IMPORT = "1"
  try {
    const { runLauncher } = await import("../src/cli")
    const caseDir = mkdtempSync(path.join(base, "portable-win-"))
    const portableDir = path.join(caseDir, "unzipped")
    const localAppData = path.join(caseDir, "LocalAppData")
    const userHome = path.join(caseDir, "UserProfile")
    mkdirSync(portableDir, { recursive: true })
    mkdirSync(localAppData, { recursive: true })
    mkdirSync(userHome, { recursive: true })
    writeFileSync(path.join(portableDir, "release-manifest.json"), '{"schema":"killstata_release"}')

    const logs: string[] = []
    const spawnCalls: Array<{ file: string; args: string[]; opts: any }> = []
    let prepareOpts: any
    let activated = false

    await runLauncher([], {
      platform: "win32",
      execPath: path.join(portableDir, "Kausal.exe"),
      env: { LOCALAPPDATA: localAppData, USERPROFILE: userHome, APPDATA: path.join(caseDir, "Roaming") },
      log: (m) => logs.push(m),
      errorLog: (m) => logs.push(`ERR:${m}`),
      verifyRelease: async () => ({} as any),
      prepareInstallRoot: (opts) => { mkdirSync(opts.installRoot, { recursive: true }); return opts.installRoot },
      acquireLauncherLock: () => ({ release: () => {}, setProcess: () => {} }),
      currentRelease: () => null,
      prepareLocalRelease: async (_src, opts) => {
        prepareOpts = opts
        opts.onStatus?.("正在解压随包 Python 3.12 运行时…")
        return {
          status: "runtime_ready",
          release: { id: "a".repeat(64), directory: portableDir, status: "assets_installed", manifest: {} as any },
          environmentId: "b".repeat(64),
          environmentDir: path.join(localAppData, "Kausal", "runtime", "environments", "b".repeat(64)),
          runtimeRoot: opts.runtimeRoot!,
          python: path.join(localAppData, "Kausal", "runtime", "environments", "b".repeat(64), "venv", "Scripts", "python.exe"),
        }
      },
      startPreparedRelease: async () => ({
        origin: "http://127.0.0.1:3090",
        launchUrl: "http://127.0.0.1:3090/?token=portable_tok_1",
        pid: 4242,
        exited: Promise.resolve({ code: 0, signal: null }),
        stop: async () => {},
      }),
      activatePreparedRelease: () => { activated = true; return {} as any },
      spawn: ((file: string, args: string[], opts: any) => {
        spawnCalls.push({ file, args, opts })
        const emitter = new EventEmitter() as any
        queueMicrotask(() => emitter.emit("exit", 0))
        return emitter
      }) as any,
    })

    expect(prepareOpts.inPlace).toBe(true)
    expect(prepareOpts.runtimeRoot).toBe(path.join(localAppData, "Kausal", "runtime"))
    expect(activated).toBe(false)
    expect(spawnCalls).toHaveLength(1)
    expect(spawnCalls[0]!.file).toBe("rundll32.exe")
    expect(spawnCalls[0]!.args).toEqual(["url.dll,FileProtocolHandler", "http://127.0.0.1:3090/?token=portable_tok_1"])
    expect(spawnCalls[0]!.opts.windowsHide).toBe(true)
    expect(logs.some((l) => l.includes("正在校验本地便携发行包"))).toBe(true)
    expect(logs.some((l) => l.includes("正在解压随包 Python"))).toBe(true)
    expect(logs.join("\n")).not.toContain("portable_tok_1")
  } finally {
    if (prevFlag === undefined) delete process.env.KAUSAL_CLI_TEST_IMPORT
    else process.env.KAUSAL_CLI_TEST_IMPORT = prevFlag
  }
})

test("Windows 重复点击在准备中正常返回，就绪后经原实例重新打开", async () => {
  const previous = process.env.KAUSAL_CLI_TEST_IMPORT
  process.env.KAUSAL_CLI_TEST_IMPORT = "1"
  const { runLauncher } = await import("../src/cli")
  const dir = mkdtempSync(path.join(base, "reopen-"))
  writeFileSync(path.join(dir, "release-manifest.json"), "{}")
  const logs: string[] = [], opened: string[] = []
  let verifications = 0
  const preparing = Promise.withResolvers<void>(), prepared = Promise.withResolvers<void>()
  const firstOpen = Promise.withResolvers<void>(), exit = Promise.withResolvers<{ code: number; signal: null }>()
  const origin = "http://127.0.0.1:3090"
  const deps = {
    platform: "win32" as const,
    execPath: path.join(dir, "Kausal.exe"),
    env: { LOCALAPPDATA: path.join(dir, "LocalAppData"), USERPROFILE: dir },
    verifyRelease: async () => { verifications++; return {} as any },
    log: (msg: string) => logs.push(msg), errorLog: (msg: string) => logs.push(msg),
    prepareLocalRelease: async () => { preparing.resolve(); await prepared.promise; return {} as any },
    startPreparedRelease: async () => ({ origin, launchUrl: `${origin}/?token=initial`, pid: 4242,
      renewLaunchUrl: async () => `${origin}/?token=fresh`, exited: exit.promise, stop: async () => {} }),
    spawn: ((_file: string, args: string[]) => {
      opened.push(args.at(-1)!)
      firstOpen.resolve()
      const child = new EventEmitter()
      queueMicrotask(() => child.emit("exit", 0))
      return child
    }) as any,
  }
  const running = runLauncher([], deps)
  try {
    await preparing.promise
    await runLauncher([], deps)
    expect(logs).toContain("Kausal 正在启动，请稍候。")
    expect(opened).toEqual([])
    prepared.resolve()
    await firstOpen.promise
    const { requestReopen } = await import("../src/reopen")
    const lockFile = path.join(dir, "LocalAppData", "Kausal", ".run.lock")
    const lock = JSON.parse(readFileSync(lockFile, "utf8"))
    expect(await requestReopen({ ...lock.reopen, key: "0".repeat(64) })).toBe(false)
    expect(opened).toHaveLength(1)
    await runLauncher([], deps)
    expect(opened).toEqual([`${origin}/?token=initial`, `${origin}/?token=fresh`])
    expect(verifications).toBe(1)

    exit.resolve({ code: 0, signal: null })
    await running
    const ended = Bun.spawn([process.execPath, "--no-env-file", "-e", "process.exit(0)"])
    await ended.exited
    writeFileSync(lockFile, JSON.stringify({ schema: "killstata_launcher_lock", version: 1, pid: ended.pid, state: "idle" }))
    await runLauncher([], deps)
    expect(opened.at(-1)).toBe(`${origin}/?token=initial`)
    expect(verifications).toBe(2)
    expect(existsSync(lockFile)).toBe(false)
  } finally {
    prepared.resolve(); exit.resolve({ code: 0, signal: null }); await running
    if (previous === undefined) delete process.env.KAUSAL_CLI_TEST_IMPORT
    else process.env.KAUSAL_CLI_TEST_IMPORT = previous
  }
})

test("win32 --install 模式激活版本并通过环境变量向 PowerShell 传参创建快捷方式，--no-shortcut 可跳过", async () => {
  const prevFlag = process.env.KAUSAL_CLI_TEST_IMPORT
  process.env.KAUSAL_CLI_TEST_IMPORT = "1"
  try {
    const { runLauncher } = await import("../src/cli")
    const caseDir = mkdtempSync(path.join(base, "install-win-"))
    const portableDir = path.join(caseDir, "unzipped")
    const localAppData = path.join(caseDir, "LocalAppData")
    const userHome = path.join(caseDir, "UserProfile")
    const appData = path.join(caseDir, "Roaming")
    mkdirSync(portableDir, { recursive: true })
    writeFileSync(path.join(portableDir, "release-manifest.json"), '{"schema":"killstata_release"}')

    const psCalls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv; windowsHide?: boolean }> = []
    let activatedCount = 0

    const makeDeps = () => ({
      platform: "win32" as const,
      execPath: path.join(portableDir, "Kausal.exe"),
      env: { LOCALAPPDATA: localAppData, USERPROFILE: userHome, APPDATA: appData },
      log: () => {},
      errorLog: () => {},
      verifyRelease: async () => ({} as any),
      prepareInstallRoot: (opts: any) => { mkdirSync(opts.installRoot, { recursive: true }); return opts.installRoot },
      acquireLauncherLock: () => ({ release: () => {}, setProcess: () => {} }),
      currentRelease: () => null,
      prepareLocalRelease: async (_src: string, opts: any) => ({
        status: "runtime_ready" as const,
        release: { id: "a".repeat(64), directory: path.join(opts.installRoot, "versions", "a".repeat(64)), status: "assets_installed" as const, manifest: {} as any },
        environmentId: "b".repeat(64),
        environmentDir: path.join(opts.installRoot, "runtime", "environments", "b".repeat(64)),
        runtimeRoot: path.join(opts.installRoot, "runtime"),
        python: path.join(opts.installRoot, "runtime", "environments", "b".repeat(64), "venv", "Scripts", "python.exe"),
      }),
      activatePreparedRelease: () => { activatedCount++; return {} as any },
      spawnSync: ((file: string, args: string[], opts: any) => {
        psCalls.push({ file, args, env: opts.env, windowsHide: opts.windowsHide })
        return { status: 0, stdout: "", stderr: "" }
      }) as any,
    })

    await runLauncher(["--install"], makeDeps())
    expect(activatedCount).toBe(1)
    expect(psCalls).toHaveLength(2)
    expect(psCalls[0]!.file).toBe("powershell.exe")
    expect(psCalls[0]!.windowsHide).toBe(true)
    expect(psCalls[0]!.env.KAUSAL_SHORTCUT_PATH).toContain("Start Menu")
    expect(psCalls[1]!.env.KAUSAL_SHORTCUT_PATH).toContain("Desktop")

    psCalls.length = 0
    await runLauncher(["--install", "--no-shortcut"], makeDeps())
    expect(activatedCount).toBe(2)
    expect(psCalls).toHaveLength(0)
  } finally {
    if (prevFlag === undefined) delete process.env.KAUSAL_CLI_TEST_IMPORT
    else process.env.KAUSAL_CLI_TEST_IMPORT = prevFlag
  }
})

test("resolveAdjacentReleaseDir 支持发行目录根与 runtime/bun 两种便携启动路径", async () => {
  const prevFlag = process.env.KAUSAL_CLI_TEST_IMPORT
  process.env.KAUSAL_CLI_TEST_IMPORT = "1"
  try {
    const { resolveAdjacentReleaseDir } = await import("../src/cli")
    const dir = mkdtempSync(path.join(base, "adj-rel-"))
    const rtDir = path.join(dir, "runtime")
    mkdirSync(rtDir, { recursive: true })
    writeFileSync(path.join(dir, "release-manifest.json"), "{}")
    expect(resolveAdjacentReleaseDir(path.join(dir, "Kausal.exe"))).toBe(dir)
    expect(resolveAdjacentReleaseDir(path.join(rtDir, "bun.exe"))).toBe(dir)
    expect(resolveAdjacentReleaseDir(path.join(rtDir, "bun"))).toBe(dir)
    expect(resolveAdjacentReleaseDir(path.join(base, "no-manifest", "Kausal.exe"))).toBeUndefined()
  } finally {
    if (prevFlag === undefined) delete process.env.KAUSAL_CLI_TEST_IMPORT
    else process.env.KAUSAL_CLI_TEST_IMPORT = prevFlag
  }
})

test("win32 便携安装目录与默认 installRoot 重合时自动重定向到兄弟 state 目录，repair 同步清理重定向与旧目录锁", async () => {
  const prevFlag = process.env.KAUSAL_CLI_TEST_IMPORT
  process.env.KAUSAL_CLI_TEST_IMPORT = "1"
  try {
    const { runLauncher, resolvePortableStateInstallRoot } = await import("../src/cli")
    const caseDir = mkdtempSync(path.join(base, "portable-collision-"))
    const localAppData = path.join(caseDir, "LocalAppData")
    const userHome = path.join(caseDir, "UserProfile")
    const releaseDir = path.join(localAppData, "Kausal")
    const legacyRoot = path.join(userHome, ".kausal-app")
    mkdirSync(releaseDir, { recursive: true })
    mkdirSync(legacyRoot, { recursive: true })
    writeFileSync(path.join(releaseDir, "release-manifest.json"), '{"schema":"killstata_release"}')
    writeFileSync(path.join(releaseDir, "Kausal.exe"), "stub")

    const expectedStateRoot = resolvePortableStateInstallRoot(releaseDir)
    expect(expectedStateRoot).toBe(path.join(localAppData, "Kausal-state"))

    let prepareOpts: any
    await runLauncher(["--no-open"], {
      platform: "win32",
      execPath: path.join(releaseDir, "Kausal.exe"),
      env: { LOCALAPPDATA: localAppData, USERPROFILE: userHome, APPDATA: path.join(caseDir, "Roaming") },
      log: () => {},
      errorLog: () => {},
      verifyRelease: async () => ({} as any),
      currentRelease: () => null,
      prepareLocalRelease: async (_src, opts) => {
        prepareOpts = opts
        return {
          status: "runtime_ready",
          release: { id: "a".repeat(64), directory: releaseDir, status: "assets_installed", manifest: {} as any },
          environmentId: "b".repeat(64),
          environmentDir: path.join(opts.runtimeRoot!, "environments", "b".repeat(64)),
          runtimeRoot: opts.runtimeRoot!,
          python: path.join(opts.runtimeRoot!, "environments", "b".repeat(64), "venv", "Scripts", "python.exe"),
        }
      },
      startPreparedRelease: async () => ({
        origin: "http://127.0.0.1:3090",
        launchUrl: "http://127.0.0.1:3090/?token=collision_tok_1",
        pid: 4243,
        exited: Promise.resolve({ code: 0, signal: null }),
        stop: async () => {},
      }),
    })

    // Release dir must remain unpolluted (no .killstata-install.json), while sibling state dir owns lock & runtime
    expect(existsSync(path.join(releaseDir, ".killstata-install.json"))).toBe(false)
    expect(existsSync(path.join(expectedStateRoot, ".killstata-install.json"))).toBe(true)
    expect(prepareOpts.installRoot).toBe(expectedStateRoot)
    expect(prepareOpts.runtimeRoot).toBe(path.join(expectedStateRoot, "runtime"))

    // Repair cleans locks in both redirected Kausal-state and legacy %USERPROFILE%\.kausal-app
    writeFileSync(path.join(legacyRoot, ".killstata-install.json"), '{"schema":"killstata_install_root","version":1}\n')
    const recoveredDirs: string[] = []
    const repairLogs: string[] = []
    await runLauncher(["repair"], {
      platform: "win32",
      execPath: path.join(releaseDir, "Kausal.exe"),
      env: { LOCALAPPDATA: localAppData, USERPROFILE: userHome, APPDATA: path.join(caseDir, "Roaming") },
      log: (m) => repairLogs.push(m),
      errorLog: () => {},
      recoverInterruptedPreparation: (dir) => {
        recoveredDirs.push(dir)
        return [".run.lock"]
      },
    })
    expect(recoveredDirs).toContain(expectedStateRoot)
    expect(recoveredDirs).toContain(legacyRoot)
    expect(repairLogs.some((l) => l.includes("已清理 2 个"))).toBe(true)
  } finally {
    if (prevFlag === undefined) delete process.env.KAUSAL_CLI_TEST_IMPORT
    else process.env.KAUSAL_CLI_TEST_IMPORT = prevFlag
  }
})
