import { existsSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

export type DefaultsOptions = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  exists?: (p: string) => boolean
}

function pickExisting(candidates: string[], fallback: string, exists: (p: string) => boolean): string {
  for (const dir of candidates) if (exists(dir)) return dir
  return fallback
}

function pathFor(sample: string, platform: NodeJS.Platform) {
  if (process.platform === "win32") return path
  if (platform === "win32" && (/^[A-Za-z]:/.test(sample) || sample.startsWith("\\\\") || sample.includes("\\"))) return path.win32
  return path
}

export function defaultLauncherDirs(options: DefaultsOptions = {}): { installRoot: string; dataRoot: string; runtimeRoot: string } {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const exists = options.exists ?? existsSync
  const home = options.home ?? (platform === "win32" ? env.USERPROFILE?.trim() || homedir() : homedir())
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || pathFor(home, platform).join(home, "AppData", "Local")
    const pLocal = pathFor(localAppData, platform)
    const pHome = pathFor(home, platform)
    const kausalApp = pLocal.join(localAppData, "Kausal")
    const installRoot = pickExisting([kausalApp, pHome.join(home, ".kausal-app"), pHome.join(home, ".killstata-harness-app")], kausalApp, exists)
    const kausalData = pHome.join(home, ".kausal")
    const dataRoot = pickExisting([kausalData, pHome.join(home, ".killstata-harness")], kausalData, exists)
    return { installRoot, dataRoot, runtimeRoot: pathFor(installRoot, platform).join(installRoot, "runtime") }
  }
  const kausalApp = path.join(home, ".kausal-app")
  const installRoot = pickExisting([kausalApp, path.join(home, ".killstata-harness-app")], kausalApp, exists)
  const kausalData = path.join(home, ".kausal")
  const dataRoot = pickExisting([kausalData, path.join(home, ".killstata-harness")], kausalData, exists)
  return { installRoot, dataRoot, runtimeRoot: path.join(installRoot, "runtime") }
}

export function knownLauncherInstallRoots(options: DefaultsOptions = {}): string[] {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.home ?? (platform === "win32" ? env.USERPROFILE?.trim() || homedir() : homedir())
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || pathFor(home, platform).join(home, "AppData", "Local")
    const pLocal = pathFor(localAppData, platform)
    const pHome = pathFor(home, platform)
    return [
      pLocal.join(localAppData, "Kausal"),
      pLocal.join(localAppData, "Kausal-state"),
      pHome.join(home, ".kausal-app"),
      pHome.join(home, ".killstata-harness-app"),
    ]
  }
  return [
    path.join(home, ".kausal-app"),
    path.join(home, ".killstata-harness-app"),
  ]
}

export function browserOpenerSpec(launchUrl: string, platform: NodeJS.Platform = process.platform): { file: string; args: string[]; windowsHide?: boolean } {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+$/.test(launchUrl)) throw new Error("Invalid launch URL for browser opener")
  if (platform === "win32") return { file: "rundll32.exe", args: ["url.dll,FileProtocolHandler", launchUrl], windowsHide: true }
  if (platform === "darwin") return { file: "/usr/bin/open", args: [launchUrl] }
  return { file: "xdg-open", args: [launchUrl] }
}

export function windowsShortcutPaths(env: NodeJS.ProcessEnv = process.env, home: string = env.USERPROFILE?.trim() || homedir()): string[] {
  const pHome = pathFor(home, "win32")
  const appData = env.APPDATA?.trim() || pHome.join(home, "AppData", "Roaming")
  const pApp = pathFor(appData, "win32")
  return [
    pApp.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Kausal.lnk"),
    pHome.join(home, "Desktop", "Kausal.lnk"),
  ]
}

export const WINDOWS_SHORTCUT_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$dir = Split-Path -Parent $env:KAUSAL_SHORTCUT_PATH",
  "if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }",
  "$shell = New-Object -ComObject WScript.Shell",
  "$lnk = $shell.CreateShortcut($env:KAUSAL_SHORTCUT_PATH)",
  "$lnk.TargetPath = $env:KAUSAL_SHORTCUT_TARGET",
  "$lnk.WorkingDirectory = $env:KAUSAL_SHORTCUT_WORKDIR",
  "$lnk.Description = $env:KAUSAL_SHORTCUT_DESC",
  "$lnk.Save()",
].join("; ")

export type LauncherArguments = {
  command: "run" | "rollback" | "repair" | "help" | "version"; installRoot: string; dataRoot: string
  from?: string; archive?: string; archiveSha256?: string; manifestSha256?: string; port: number; open: boolean
  install: boolean; shortcut: boolean; installDirExplicit: boolean; dataDirExplicit: boolean
}
export function parseArguments(argv: string[], defaultsOptions: DefaultsOptions = {}): LauncherArguments {
  if (argv.length === 1 && ["--help", "-h", "--version"].includes(argv[0]!)) {
    return { command: argv[0] === "--version" ? "version" : "help", installRoot: "", dataRoot: "", port: 0, open: false, install: false, shortcut: true, installDirExplicit: false, dataDirExplicit: false }
  }
  const args = [...argv], command = args[0] && !args[0].startsWith("--") ? args.shift()! : "run"
  if (!["run", "rollback", "repair"].includes(command)) throw new Error("Unknown command; use --help")
  const fields = new Map<string, string>()
  const values = new Set(["--from", "--archive", "--archive-sha", "--manifest-sha", "--install-dir", "--data-dir", "--port"])
  const flags = new Set(["--no-open", "--install", "--no-shortcut"])
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!
    if ((!values.has(key) && !flags.has(key)) || fields.has(key)) throw new Error(`Unknown or duplicate argument: ${key}`)
    const value = flags.has(key) ? "true" : args[++i]
    if (!value || value.startsWith("--")) throw new Error(`Missing argument value: ${key}`)
    fields.set(key, value)
  }
  const from = fields.get("--from"), archive = fields.get("--archive"), archiveSha256 = fields.get("--archive-sha"), manifestSha256 = fields.get("--manifest-sha")
  for (const value of [archiveSha256, manifestSha256]) if (value !== undefined && !/^[a-f0-9]{64}$/.test(value)) throw new Error("A lowercase trusted SHA-256 digest is required")
  if (from && archive) throw new Error("Select one release source")
  if ((from || archive) && !manifestSha256) throw new Error("Release source requires --manifest-sha")
  if (archive && !archiveSha256) throw new Error("Archive source requires --archive-sha")
  if ((archiveSha256 && !archive) || (manifestSha256 && !from && !archive)) throw new Error("Digest requires its release source")
  if (command !== "run" && (from || archive || fields.has("--install") || fields.has("--no-shortcut"))) throw new Error("Release source or --install is only valid for run")
  if (command === "repair" && (fields.has("--port") || fields.has("--no-open"))) throw new Error("repair only accepts install/data directory options")
  const port = fields.get("--port") ?? "3090"
  if (!/^\d+$/.test(port) || !Number.isSafeInteger(Number(port)) || Number(port) > 65535) throw new Error("Port must be an integer from 0 to 65535")
  const defaults = defaultLauncherDirs(defaultsOptions)
  return {
    command: command as LauncherArguments["command"],
    from,
    archive,
    archiveSha256,
    manifestSha256,
    installRoot: fields.get("--install-dir") ?? defaults.installRoot,
    dataRoot: fields.get("--data-dir") ?? defaults.dataRoot,
    port: Number(port),
    open: !fields.has("--no-open"),
    install: fields.has("--install"),
    shortcut: !fields.has("--no-shortcut"),
    installDirExplicit: fields.has("--install-dir"),
    dataDirExplicit: fields.has("--data-dir"),
  }
}
