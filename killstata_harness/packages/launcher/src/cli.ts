import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, readSync, realpathSync, rmSync } from "node:fs"
import path from "node:path"
import { verifyRelease } from "../../../scripts/release-manifest"
import { activatePreparedRelease, currentRelease } from "./activation"
import { browserOpenerSpec, defaultLauncherDirs, knownLauncherInstallRoots, parseArguments, WINDOWS_SHORTCUT_PS_SCRIPT, windowsShortcutPaths } from "./args"
import { downloadArchive, extractReleaseArchive, makeWritableBeforeRemove } from "./archive"
import { installLocalRelease, prepareInstallRoot } from "./install"
import { acquireLauncherLock, LauncherBusy, readLauncherOwner, recoverInterruptedPreparation } from "./locks"
import { requestReopen, serveReopen } from "./reopen"
import { prepareLocalRelease, type PreparationPhase } from "./runtime"
import { startPreparedRelease, type StartedRelease } from "./start"

const help = `Kausal 本地Web启动器（0.2.18）
  kausal run --from <发行目录> --manifest-sha <可信SHA256>
  kausal run --archive <ZIP路径或HTTPS地址> --archive-sha <可信SHA256> --manifest-sha <可信SHA256>
  kausal run       启动当前已安装版本（Windows 发行目录内直接双击启动便携版）
  kausal --install 安装到本地应用目录并创建快捷方式
  kausal rollback  检查并启动前一版本
  kausal repair    显式清理已退出进程的安装锁
选项：--install-dir <目录> --data-dir <目录> --port <0..65535> --no-open --no-shortcut
用户自带模型与计算机；可信摘要须从认可的发行来源取得。`
const labels: Record<PreparationPhase, string> = { checking: "检查发行物与环境", python: "准备独立Python", dependencies: "安装科学计算依赖", verifying: "验证Python与引擎（首次导入可能较慢）", ready: "环境已就绪" }
const safeMessage = (message: string, hostEnv: NodeJS.ProcessEnv = process.env) => {
  for (const [key, value] of Object.entries(hostEnv)) if (/(?:API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(key) && value && value.length >= 8) message = message.split(value).join("[已脱敏]")
  return message.replace(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/g, "[启动链接已隐藏]").replace(/\b(sk|key|ak)-[A-Za-z0-9_-]{12,}/g, "[已脱敏]")
}
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

export type CliDeps = {
  platform?: NodeJS.Platform
  execPath?: string
  env?: NodeJS.ProcessEnv
  spawn?: typeof spawn
  spawnSync?: typeof spawnSync
  verifyRelease?: typeof verifyRelease
  downloadArchive?: typeof downloadArchive
  extractReleaseArchive?: typeof extractReleaseArchive
  prepareLocalRelease?: typeof prepareLocalRelease
  startPreparedRelease?: typeof startPreparedRelease
  activatePreparedRelease?: typeof activatePreparedRelease
  currentRelease?: typeof currentRelease
  installLocalRelease?: typeof installLocalRelease
  prepareInstallRoot?: typeof prepareInstallRoot
  acquireLauncherLock?: (root: string) => Pick<ReturnType<typeof acquireLauncherLock>, "release" | "setProcess"> & Partial<Pick<ReturnType<typeof acquireLauncherLock>, "setReopen">>
  recoverInterruptedPreparation?: typeof recoverInterruptedPreparation
  log?: (message: string) => void
  errorLog?: (message: string) => void
  signalController?: AbortController
}

export function isArchiveUrl(value: string): boolean {
  return /^(?:https?|file):\/\//i.test(value.trim())
}

export function resolveAdjacentReleaseDir(execPath: string): string | undefined {
  const execDir = path.dirname(execPath)
  if (existsSync(path.join(execDir, "release-manifest.json"))) return execDir
  if (path.basename(execDir).toLowerCase() === "runtime") {
    const parent = path.dirname(execDir)
    if (existsSync(path.join(parent, "release-manifest.json"))) return parent
  }
  return undefined
}

function sameDir(a: string, b: string, platform: NodeJS.Platform): boolean {
  const norm = (p: string) => {
    let resolved = path.resolve(p)
    try { if (existsSync(resolved)) resolved = realpathSync(resolved) } catch {}
    resolved = resolved.replace(/[\\/]+$/, "")
    return platform === "win32" || platform === "darwin" ? resolved.toLowerCase() : resolved
  }
  return norm(a) === norm(b)
}

export function resolvePortableStateInstallRoot(installRoot: string): string {
  const resolved = path.resolve(installRoot)
  const parent = path.dirname(resolved)
  const base = path.basename(resolved)
  return base ? path.join(parent, `${base}-state`) : path.join(resolved, ".kausal-state")
}

export async function runLauncher(argv: string[], deps: CliDeps = {}): Promise<void> {
  const platform = deps.platform ?? process.platform
  const execPath = deps.execPath ?? process.execPath
  const env = deps.env ?? process.env
  const runSpawn = deps.spawn ?? spawn
  const runSpawnSync = deps.spawnSync ?? spawnSync
  const doVerify = deps.verifyRelease ?? verifyRelease
  const doDownloadArchive = deps.downloadArchive ?? downloadArchive
  const doExtractReleaseArchive = deps.extractReleaseArchive ?? extractReleaseArchive
  const doPrepareRuntime = deps.prepareLocalRelease ?? prepareLocalRelease
  const doStart = deps.startPreparedRelease ?? startPreparedRelease
  const doActivate = deps.activatePreparedRelease ?? activatePreparedRelease
  const doCurrent = deps.currentRelease ?? currentRelease
  const doInstall = deps.installLocalRelease ?? installLocalRelease
  const doPrepareRoot = deps.prepareInstallRoot ?? prepareInstallRoot
  const doAcquireLock = deps.acquireLauncherLock ?? acquireLauncherLock
  const doRecover = deps.recoverInterruptedPreparation ?? recoverInterruptedPreparation
  const log = deps.log ?? ((msg: string) => console.log(msg))
  const errorLog = deps.errorLog ?? ((msg: string) => console.error(msg))
  const ctrl = deps.signalController ?? new AbortController()
  let started: StartedRelease | undefined
  const interrupt = () => { ctrl.abort(); void started?.stop().catch(() => {}) }

  const args = parseArguments(argv, { platform, env })
  if (args.command === "help") { log(help); return }
  if (args.command === "version") { log("0.2.18"); return }
  if (!["darwin", "linux", "win32"].includes(platform)) throw new Error("Kausal 启动器当前尚未支持此操作系统")
  const options = { installRoot: path.resolve(args.installRoot), dataRoot: path.resolve(args.dataRoot) }
  const adjacentReleaseDir = resolveAdjacentReleaseDir(execPath)
  const hasAdjacentRelease = adjacentReleaseDir !== undefined
  const adjacentManifest = adjacentReleaseDir ? path.join(adjacentReleaseDir, "release-manifest.json") : ""
  const portableMode = args.command === "run" && !args.from && !args.archive && !args.install && !args.installDirExplicit && hasAdjacentRelease
  const installRootIsReleaseDir = !args.installDirExplicit && (
    (hasAdjacentRelease && sameDir(adjacentReleaseDir!, options.installRoot, platform))
    || (existsSync(path.join(options.installRoot, "release-manifest.json")) && !existsSync(path.join(options.installRoot, ".killstata-install.json")))
  )
  if ((portableMode || args.command === "repair") && installRootIsReleaseDir) {
    options.installRoot = resolvePortableStateInstallRoot(options.installRoot)
  }
  if (args.command === "repair") {
    if (args.installDirExplicit) {
      log(`已清理 ${doRecover(options.installRoot).length} 个已退出进程的锁；研究与环境文件保持原样。`)
      return
    }
    const targets: string[] = []
    const seen = new Set<string>()
    const addIfOwned = (dir: string) => {
      const resolved = path.resolve(dir)
      const key = platform === "win32" || platform === "darwin" ? resolved.toLowerCase() : resolved
      if (seen.has(key)) return
      if (existsSync(path.join(resolved, ".killstata-install.json"))) {
        seen.add(key)
        targets.push(resolved)
      }
    }
    addIfOwned(options.installRoot)
    for (const candidate of knownLauncherInstallRoots({ platform, env })) addIfOwned(candidate)
    if (targets.length === 0) {
      log(`已清理 ${doRecover(options.installRoot).length} 个已退出进程的锁；研究与环境文件保持原样。`)
      return
    }
    const extraRuntimeRoots = platform === "win32"
      ? [path.resolve(defaultLauncherDirs({ platform, env, exists: () => false }).runtimeRoot)]
      : []
    let removed = 0
    for (const target of targets) {
      removed += (extraRuntimeRoots.length ? doRecover(target, { extraRuntimeRoots }) : doRecover(target)).length
    }
    log(`已清理 ${removed} 个已退出进程的锁；研究与环境文件保持原样。`)
    return
  }

  const desktopLaunch = platform === "win32" && (argv.length === 0 || (argv.length === 1 && argv[0] === "run"))
  let source = args.from ? path.resolve(args.from) : undefined, expected = args.manifestSha256
  if (source) {
    if (!args.install) await doInstall(source, { ...options, expectedManifestSha256: expected! })
    else await doVerify(source, { expectedManifestSha256: expected! })
  } else if (portableMode) {
    source = adjacentReleaseDir!
  } else if (args.install && !args.archive) {
    if (!hasAdjacentRelease) throw new Error("未找到可安装的发行目录；请在发行包目录内运行 --install，或指定 --from / --archive。")
    expected = sha256(readFileSync(adjacentManifest))
    await doVerify(adjacentReleaseDir!, { expectedManifestSha256: expected })
    source = adjacentReleaseDir!
  } else if (!args.archive && !existsSync(options.installRoot)) {
    throw new Error(
      platform === "win32"
        ? "尚未安装发行物；请先下载并解压完整 Kausal-win-x64.zip 后在解压目录内运行（勿单独下载或移动 Kausal.exe），或使用 --from / --archive 及可信摘要。"
        : "尚未安装发行物；请先使用 --from 或 --archive 及可信摘要。",
    )
  }

  const root = doPrepareRoot(options)
  let launcherLock: ReturnType<typeof doAcquireLock>
  try { launcherLock = doAcquireLock(root) }
  catch (error) {
    if (!desktopLaunch || !(error instanceof LauncherBusy)) throw error
    let owner: ReturnType<typeof readLauncherOwner>
    try { owner = readLauncherOwner(root) }
    catch { log("Kausal 正在启动或退出，请稍候重试。若持续出现，请在开始菜单运行「修复启动锁」。"); return }
    if (owner.alive) {
      if (!owner.reopen) log("Kausal 正在启动，请稍候。")
      else if (await requestReopen(owner.reopen)) log("已请求打开 Kausal 工作台。")
      else log("Kausal 已在运行。若浏览器未打开，请稍候重试。")
      return
    }
    // 自动恢复只处理可确认退出的阶段。未知子进程交由显式 repair。
    try { doRecover(root, { startingLockStaleMs: Number.POSITIVE_INFINITY }); launcherLock = doAcquireLock(root) }
    catch { throw new Error("暂时无法恢复上次启动。请关闭原 Kausal 窗口，稍候重试或运行「修复启动锁」。") }
  }
  let scratch: string | undefined
  let reopen: Awaited<ReturnType<typeof serveReopen>> | undefined
  process.on("SIGINT", interrupt); process.on("SIGTERM", interrupt)
  if (platform === "win32") process.on("SIGBREAK", interrupt)
  try {
    if (portableMode) {
      log("正在校验本地便携发行包…")
      expected = sha256(readFileSync(adjacentManifest))
      await doVerify(source!, { expectedManifestSha256: expected })
    }
    const before = doCurrent(root)
    if (args.archive) {
      scratch = mkdtempSync(path.join(root, ".download-"))
      const resolveLocalArchive = (raw: string) =>
        platform === "win32" && (/^[A-Za-z]:/.test(raw) || raw.startsWith("\\\\")) ? path.win32.resolve(raw) : path.resolve(raw)
      let archive = resolveLocalArchive(args.archive)
      if (isArchiveUrl(args.archive)) {
        archive = path.join(scratch, "release.zip")
        log("下载并验证发行物…")
        await doDownloadArchive(args.archive, archive, { expectedArchiveSha256: args.archiveSha256!, signal: ctrl.signal })
      }
      source = path.join(scratch, "release")
      log("验证并解压发行物…")
      await doExtractReleaseArchive(archive, source, { expectedArchiveSha256: args.archiveSha256!, expectedManifestSha256: expected!, signal: ctrl.signal })
    }
    if (!source) {
      const selected = args.command === "rollback" ? before?.value.previous : before?.value
      if (!selected) throw new Error(args.command === "rollback" ? "没有可回退的前一版本。" : "尚未安装可启动版本；请先提供发行物与可信摘要。")
      source = path.join(root, "versions", selected.releaseId); expected = selected.releaseId
    }
    let statusSeen = false
    const runtimeOverride = portableMode ? path.join(options.installRoot, "runtime") : undefined
    const ready = await doPrepareRuntime(source, {
      ...options,
      expectedManifestSha256: expected!,
      inPlace: portableMode,
      ...(runtimeOverride ? { runtimeRoot: runtimeOverride } : {}),
      signal: ctrl.signal,
      onStatus: (message) => { statusSeen = true; log(message) },
      onProgress: (phase) => { if (!statusSeen) log(labels[phase] + "…"); statusSeen = false },
    })
    if (ctrl.signal.aborted) throw new Error("启动已取消")

    if (args.install) {
      doActivate(ready, { expectedCurrentSha256: before?.sha256 ?? null })
      if (platform === "win32" && args.shortcut) {
        const exeCandidate = path.join(ready.release.directory, "Kausal.exe")
        const targetPath = existsSync(exeCandidate) ? exeCandidate : execPath
        for (const shortcutPath of windowsShortcutPaths(env)) {
          const res = runSpawnSync(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SHORTCUT_PS_SCRIPT],
            {
              encoding: "utf8",
              windowsHide: true,
              env: {
                ...env,
                KAUSAL_SHORTCUT_PATH: shortcutPath,
                KAUSAL_SHORTCUT_TARGET: targetPath,
                KAUSAL_SHORTCUT_WORKDIR: ready.release.directory,
                KAUSAL_SHORTCUT_DESC: "Kausal 实证研究工作台",
              },
            },
          )
          if (res.error || res.status !== 0) {
            errorLog(`创建快捷方式失败（${shortcutPath}）：${safeMessage(res.stderr || res.error?.message || "未知错误", env)}`)
          } else {
            log(`已创建快捷方式：${shortcutPath}`)
          }
        }
      }
      log(`Kausal 已完成安装：${ready.release.directory}`)
      return
    }

    started = await doStart(ready, {
      dataRoot: options.dataRoot,
      port: args.port,
      signal: ctrl.signal,
      onProcess: launcherLock.setProcess,
      onOutput: (chunk) => { const text = safeMessage(chunk, env).trim(); if (text) errorLog(text) },
    })
    if (ctrl.signal.aborted) throw new Error("启动已取消")
    if (!portableMode) doActivate(ready, { expectedCurrentSha256: before?.sha256 ?? null })
    const openWorkbench = (url: string) => new Promise<boolean>((resolve) => {
      const spec = browserOpenerSpec(url, platform)
      const opener = runSpawn(spec.file, spec.args, { stdio: "ignore", ...(spec.windowsHide ? { windowsHide: true } : {}) })
      const timer = setTimeout(() => resolve(false), 3000)
      const finish = (ok: boolean) => { clearTimeout(timer); resolve(ok) }
      opener.once("error", () => finish(false))
      opener.once("exit", (code) => finish(code === 0))
    })
    if (platform === "win32") {
      const service = started
      const renew = service.renewLaunchUrl
      if (renew && launcherLock.setReopen) {
        reopen = await serveReopen(async () => {
          const url = await renew()
          return !ctrl.signal.aborted && await openWorkbench(url)
        })
        launcherLock.setReopen(reopen.address)
      }
      log(`Kausal 已启动（${started.origin}）。\n按 Ctrl+C 退出 Kausal。`)
    } else {
      log(`Kausal 已启动，请打开：\n${started.launchUrl}\n按 Ctrl+C 停止本次本地服务。`)
    }
    if (args.open) {
      void openWorkbench(started.launchUrl).catch(() => false).then((ok) => {
        if (!ok) errorLog(platform === "win32" ? "无法打开默认浏览器。请确认 Windows 已设置默认浏览器，再点击 Kausal 图标。" : "无法自动打开浏览器，请使用上面的启动链接。")
      })
    }
    const outcome = await started.exited
    if (!ctrl.signal.aborted && (outcome.code !== 0 || outcome.signal)) throw new Error(`本地服务异常退出（${outcome.code ?? outcome.signal}）；研究文件已保留。`)
  } finally {
    reopen?.close()
    let cleanupConfirmed = false
    try { await started?.stop(); cleanupConfirmed = true }
    finally {
      process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", interrupt)
      if (platform === "win32") process.removeListener("SIGBREAK", interrupt)
      if (scratch) { makeWritableBeforeRemove(scratch); rmSync(scratch, { recursive: true, force: true }) }
      if (cleanupConfirmed) launcherLock.release()
    }
  }
}

if (process.env.KAUSAL_CLI_TEST_IMPORT !== "1") {
  const ctrl = new AbortController()
  await runLauncher(process.argv.slice(2), { signalController: ctrl }).catch((error) => {
    console.error(safeMessage((error as Error).message))
    process.exitCode = ctrl.signal.aborted ? 130 : 1
    if (process.platform === "win32" && !ctrl.signal.aborted && process.env.KAUSAL_NO_PAUSE !== "1" && process.stdin.isTTY) {
      console.error("\n启动失败，请查看上方错误信息。按回车键关闭窗口…")
      try { readSync(0, Buffer.alloc(1), 0, 1, null) } catch {}
    }
  })
}
