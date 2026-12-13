import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import path from "node:path"

async function subject() {
  expect(existsSync(path.resolve(import.meta.dir, "../src/args.ts")), "CLI argument parser is missing").toBe(true)
  return import("../src/args")
}
test("默认启动已安装版本，显式本地/归档输入绑定可信摘要", async () => {
  const { parseArguments } = await subject()
  expect(parseArguments([]).command).toBe("run")
  expect(parseArguments(["run", "--from", "中文 space", "--manifest-sha", "a".repeat(64), "--no-open"]).from).toBe("中文 space")
  expect(parseArguments(["run", "--archive", "https://example.invalid/release.zip", "--archive-sha", "b".repeat(64), "--manifest-sha", "a".repeat(64), "--port", "0"]).port).toBe(0)
  expect(parseArguments(["rollback"]).command).toBe("rollback")
  expect(parseArguments(["repair"]).command).toBe("repair")
})
test("坏摘要、缺值、重复参数与模糊输入均拒绝", async () => {
  const { parseArguments } = await subject()
  const bad = [
    ["--unknown"], ["--port", "-1"], ["--port", "65536"], ["--port", "1.2"], ["--port"], ["--port", "1", "--port", "2"], ["--no-open", "--no-open"],
    ["--from", "release"], ["--from", "release", "--manifest-sha", "bad"], ["--manifest-sha", "a".repeat(64)],
    ["--archive", "a.zip", "--manifest-sha", "a".repeat(64)], ["--archive", "a.zip", "--archive-sha", "a".repeat(64)],
    ["--from", "r", "--archive", "a.zip", "--archive-sha", "a".repeat(64), "--manifest-sha", "a".repeat(64)],
    ["rollback", "--from", "r", "--manifest-sha", "a".repeat(64)], ["repair", "--port", "2"], ["unexpected-command"],
  ]
  for (const args of bad) expect(() => parseArguments(args), args.join(" ")).toThrow()
})
test("帮助/版本不要求资产，路径选项不拼接shell", async () => {
  const { parseArguments } = await subject()
  expect(parseArguments(["--help"]).command).toBe("help")
  expect(parseArguments(["--version"]).command).toBe("version")
  const evil = "$(echo unsafe); data with spaces"
  expect(parseArguments(["--data-dir", evil]).dataRoot).toBe(evil)
})
test("默认 ~/.kausal-app 与 ~/.kausal，无新目录时兼容回退旧 ~/.killstata-harness*", () => {
  const cache = path.resolve(import.meta.dir, "../../../.cache")
  mkdirSync(cache, { recursive: true })
  const home = mkdtempSync(path.join(cache, "args-home-"))
  const argsModule = path.resolve(import.meta.dir, "../src/args.ts")
  const runProbe = () => {
    const r = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `import { parseArguments } from ${JSON.stringify(argsModule)}; const p = parseArguments([], { platform: "darwin", home: ${JSON.stringify(home)} }); console.log(JSON.stringify({ installRoot: p.installRoot, dataRoot: p.dataRoot }));`,
      ],
      { env: { PATH: "/usr/bin:/bin", HOME: home }, stdout: "pipe", stderr: "pipe" },
    )
    expect(r.exitCode, r.stderr.toString()).toBe(0)
    return JSON.parse(r.stdout.toString().trim()) as { installRoot: string; dataRoot: string }
  }
  try {
    expect(runProbe()).toEqual({
      installRoot: path.join(home, ".kausal-app"),
      dataRoot: path.join(home, ".kausal"),
    })
    mkdirSync(path.join(home, ".killstata-harness-app"), { recursive: true })
    mkdirSync(path.join(home, ".killstata-harness"), { recursive: true })
    expect(runProbe()).toEqual({
      installRoot: path.join(home, ".killstata-harness-app"),
      dataRoot: path.join(home, ".killstata-harness"),
    })
    mkdirSync(path.join(home, ".kausal-app"), { recursive: true })
    mkdirSync(path.join(home, ".kausal"), { recursive: true })
    expect(runProbe()).toEqual({
      installRoot: path.join(home, ".kausal-app"),
      dataRoot: path.join(home, ".kausal"),
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("--install 与 --no-shortcut 参数解析及 win32 默认路径与快捷方式/浏览器规格", async () => {
  const { parseArguments, defaultLauncherDirs, browserOpenerSpec, windowsShortcutPaths, WINDOWS_SHORTCUT_PS_SCRIPT } = await import("../src/args")

  const installed = parseArguments(["--install", "--no-shortcut"])
  expect(installed.command).toBe("run")
  expect(installed.install).toBe(true)
  expect(installed.shortcut).toBe(false)
  expect(() => parseArguments(["repair", "--install"])).toThrow()
  expect(() => parseArguments(["rollback", "--no-shortcut"])).toThrow()

  const winDirs = defaultLauncherDirs({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local", USERPROFILE: "C:\\Users\\alice" },
    exists: () => false,
  })
  expect(winDirs).toEqual({
    installRoot: "C:\\Users\\alice\\AppData\\Local\\Kausal",
    dataRoot: "C:\\Users\\alice\\.kausal",
    runtimeRoot: "C:\\Users\\alice\\AppData\\Local\\Kausal\\runtime",
  })

  // 旧 .killstata-harness 与 .kausal-app 回退时 runtimeRoot 须与 installRoot 对齐
  const legacyWinDirs = defaultLauncherDirs({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local", USERPROFILE: "C:\\Users\\alice" },
    exists: (p) => p === "C:\\Users\\alice\\.killstata-harness-app" || p === "C:\\Users\\alice\\.killstata-harness",
  })
  expect(legacyWinDirs).toEqual({
    installRoot: "C:\\Users\\alice\\.killstata-harness-app",
    dataRoot: "C:\\Users\\alice\\.killstata-harness",
    runtimeRoot: "C:\\Users\\alice\\.killstata-harness-app\\runtime",
  })

  const legacyKausalWinDirs = defaultLauncherDirs({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local", USERPROFILE: "C:\\Users\\alice" },
    exists: (p) => p === "C:\\Users\\alice\\.kausal-app",
  })
  expect(legacyKausalWinDirs).toEqual({
    installRoot: "C:\\Users\\alice\\.kausal-app",
    dataRoot: "C:\\Users\\alice\\.kausal",
    runtimeRoot: "C:\\Users\\alice\\.kausal-app\\runtime",
  })

  const winOpener = browserOpenerSpec("http://127.0.0.1:3090/?token=abc_123", "win32")
  expect(winOpener).toEqual({ file: "rundll32.exe", args: ["url.dll,FileProtocolHandler", "http://127.0.0.1:3090/?token=abc_123"], windowsHide: true })
  expect(() => browserOpenerSpec("http://127.0.0.1:3090/?token=a&cmd=calc", "win32")).toThrow()

  const shortcuts = windowsShortcutPaths({ APPDATA: "C:\\Users\\alice\\AppData\\Roaming", USERPROFILE: "C:\\Users\\alice" })
  expect(shortcuts).toEqual([
    "C:\\Users\\alice\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Kausal.lnk",
    "C:\\Users\\alice\\Desktop\\Kausal.lnk",
  ])
  expect(WINDOWS_SHORTCUT_PS_SCRIPT).toContain("$env:KAUSAL_SHORTCUT_PATH")
  expect(WINDOWS_SHORTCUT_PS_SCRIPT).toContain("WScript.Shell")
})
