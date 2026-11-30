import { existsSync } from "node:fs"
import path from "node:path"

export function resolveHarnessRoot(
  metaDir: string,
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
): string {
  const override = (env.KAUSAL_APP_ROOT ?? env.KILLSTATA_APP_ROOT)?.trim()
  if (override) return path.resolve(override)
  const isBunVirtual = /^\/\$bunfs(?:\/|$)/i.test(metaDir) || /^[A-Za-z]:[\\/]~BUN(?:[\\/]|$)/i.test(metaDir)
  if (isBunVirtual) {
    const execDir = path.dirname(execPath)
    for (const candidate of [execDir, path.resolve(execDir, ".."), path.resolve(execDir, "../..")]) {
      if (
        existsSync(path.join(candidate, "config", "model-catalog.template.json")) ||
        existsSync(path.join(candidate, "apps", "web", "dist", "index.html")) ||
        existsSync(path.join(candidate, "engine"))
      ) {
        return candidate
      }
    }
    return execDir
  }
  return path.resolve(metaDir, "../../..")
}

export function codexLauncherPath(
  root: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === "win32") {
    const triple = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc"
    return path.win32.join(root, ".cache", "npm-codex", "node_modules", `@openai/codex-win32-${arch}`, "vendor", triple, "bin", "codex.exe")
  }
  return path.join(root, ".cache/npm-codex/node_modules/.bin/codex")
}

/** 只读取本客户端的服务端build头；尾部killstata;0.0.0是客户端版本。 */
export function parseCodexServerVersion(userAgent: unknown): string | null {
  if (typeof userAgent !== "string" || userAgent.length > 4096 || /[\x00-\x1f\x7f]/.test(userAgent)) return null
  const head = /^killstata\/((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?) \(/.exec(userAgent)
  if (!head || head[2]?.split(".").some(part => /^0[0-9]+$/.test(part))) return null
  return head[1]!
}

const WINDOWS_CORE_ENV_KEYS = [
  "SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "SystemDrive",
  "TEMP", "TMP", "TMPDIR", "USERPROFILE", "LOCALAPPDATA", "APPDATA",
  "USERNAME", "HOMEDRIVE", "HOMEPATH", "ProgramFiles", "ProgramFiles(x86)",
  "ProgramW6432", "ProgramData", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
]
const WINDOWS_CORE_ALLOW = new Map(WINDOWS_CORE_ENV_KEYS.map((k) => [k.toLowerCase(), k]))

export function codexProcessEnv(
  home: string,
  extra: Record<string, string> = {},
  options?: { platform?: NodeJS.Platform; hostEnv?: NodeJS.ProcessEnv },
): Record<string, string> {
  const platform = options?.platform ?? process.platform
  const hostEnv = options?.hostEnv ?? process.env
  if (platform === "win32") {
    const winSafe: Record<string, string> = {}
    for (const [k, v] of Object.entries(hostEnv)) {
      if (v === undefined) continue
      if (/key|secret|token|password|credential|auth/i.test(k)) continue
      const canonical = WINDOWS_CORE_ALLOW.get(k.toLowerCase())
      if (canonical) winSafe[canonical] = v
    }
    return {
      ...winSafe,
      PATH: hostEnv.PATH ?? hostEnv.Path ?? "",
      HOME: path.win32.join(home, "home"),
      CODEX_HOME: home,
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
      ...extra,
    }
  }
  return { PATH: hostEnv.PATH ?? "", HOME: path.join(home, "home"), CODEX_HOME: home, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", ...extra }
}
