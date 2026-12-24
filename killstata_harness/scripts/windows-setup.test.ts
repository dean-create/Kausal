import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { isStagingMetaMatch, PYTHON_BUILD_TAG, PYTHON_VERSION, resolveMirrorUrls, stageWindowsAssets } from "./release-win"
import { UV_VERSION } from "./release-manifest"

const REPO_ROOT = path.resolve(import.meta.dir, "../..")
const ISS_PATH = path.join(REPO_ROOT, "killstata_harness/scripts/windows/KausalSetup.iss")
const RC_PATH = path.join(REPO_ROOT, "killstata_harness/scripts/windows/kausal_stub.rc")
const STUB_C_PATH = path.join(REPO_ROOT, "killstata_harness/scripts/windows/kausal_stub.c")
const SWIFT_PATH = path.join(REPO_ROOT, "killstata_harness/scripts/macos/KausalLauncher.swift")
const RELEASE_YML_PATH = path.join(REPO_ROOT, ".github/workflows/release.yml")

const tmpDirs: string[] = []
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe("Windows Inno Setup 安装向导脚本校验", () => {
  test("KausalSetup.iss 带 UTF-8 BOM、支持自由选盘符安装、原地升级清理与修复启动锁快捷方式", () => {
    const raw = readFileSync(ISS_PATH)
    expect(raw[0]).toBe(0xef)
    expect(raw[1]).toBe(0xbb)
    expect(raw[2]).toBe(0xbf)

    const text = raw.toString("utf8")
    expect(text).toContain('#define MyAppVersion "0.2.19"')
    expect(text).toContain("OutputBaseFilename=Kausal-Setup-x64")
    expect(text).toContain("DisableDirPage=no")
    expect(text).toContain("UsePreviousAppDir=yes")
    expect(text).toContain("PrivilegesRequired=lowest")
    expect(text).toContain("PrivilegesRequiredOverridesAllowed=dialog")
    expect(text).toContain("Compression=lzma2/fast")
    expect(text).toContain("CloseApplications=yes")
    expect(text).toContain("ArchitecturesAllowed=x64compatible")
    expect(text).toContain("favicon.ico")
    expect(text).toContain("{autodesktop}")
    expect(text).toContain("{uninstallexe}")
    expect(text).toContain("start.bat")
    expect(text).toContain("[InstallDelete]")
    for (const dir of ["apps", "config", "engine", "skills", "licenses", "runtime", ".cache"]) {
      expect(text).toContain(`Type: filesandordirs; Name: "{app}\\${dir}"`)
    }
    expect(text).toContain('Type: files; Name: "{app}\\release-manifest.json"')
    expect(text).not.toContain('Name: "{app}\\unins')
    expect(text).toContain("StartMenuRepair=修复启动锁")
    expect(text).toContain('Parameters: "repair"')
  })

  test("kausal_stub.rc、kausal_stub.c 与 KausalLauncher.swift 包含图标资源、优雅关闭与修复入口", () => {
    const rc = readFileSync(RC_PATH, "utf8")
    expect(rc).toContain("favicon.ico")
    expect(rc).toContain("VERSIONINFO")
    expect(rc).toContain('"Kausal.exe"')

    const stubC = readFileSync(STUB_C_PATH, "utf8")
    expect(stubC).toContain("CREATE_NEW_PROCESS_GROUP")
    expect(stubC).toContain("SetConsoleCtrlHandler(console_ctrl_handler, TRUE)")
    expect(stubC).toContain("CTRL_CLOSE_EVENT")
    expect(stubC).toContain("CTRL_SHUTDOWN_EVENT")
    expect(stubC).toContain("GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, childPid)")
    expect(stubC).toContain("4500")
    expect(stubC).toContain("KAUSAL_NO_PAUSE")

    const swift = readFileSync(SWIFT_PATH, "utf8")
    expect(swift).toContain("DispatchQueue(label:")
    expect(swift).toContain("addingTimeInterval(6.5)")
    expect(swift).toContain("修复启动锁")
    expect(swift).toContain('"repair"')
  })

  test("release.yml 构建轻量 Tauri 2 NSIS 安装包、真机静默安装/Gateway 握手/卸载冒烟并发布 Kausal-Setup-x64.exe", () => {
    const yml = readFileSync(RELEASE_YML_PATH, "utf8")
    expect(yml).toContain("scripts/build-desktop.ts --strict-bins")
    expect(yml).toContain("@tauri-apps/cli@2.13.1 build --bundles nsis")
    expect(yml).toContain("@tauri-apps/cli@2.13.1 build --bundles dmg,app")
    expect(yml).toContain("Kausal-Setup-x64.exe")
    expect(yml).toContain('"/S", "/D=$installDir"')
    expect(yml).toContain("uninstall.exe")
    expect(yml).toContain("KAUSAL_READY_FILE")
    expect(yml).toContain("prerelease:")
    expect(yml).toContain("release-assets/Kausal-Setup-x64.exe")
  })

  test("release-manifest.ts 仅在 win32 根目录放行 Inno Setup 卸载器 unins000.exe/dat", () => {
    const manifestSrc = readFileSync(path.join(REPO_ROOT, "killstata_harness/scripts/release-manifest.ts"), "utf8")
    expect(manifestSrc).toContain("WIN_INSTALLER_ROOT_RE = /^unins\\d{3}\\.(?:exe|dat)$/i")
    expect(manifestSrc).toContain("!(isWin && WIN_INSTALLER_ROOT_RE.test(rel))")
  })

  test("release-win.ts 在 GITHUB_ACTIONS 下优先官方源并校验 staging 版本元数据 sidecar", async () => {
    const gha = resolveMirrorUrls({ GITHUB_ACTIONS: "true" })
    expect(gha.pythonTarballUrls[0]).toContain("github.com")
    expect(gha.pythonTarballUrls[1]).toContain("npmmirror.com")
    expect(gha.npmRegistries).toEqual(["https://registry.npmjs.org", "https://registry.npmmirror.com"])
    expect(gha.pypiIndices).toEqual(["https://pypi.org/simple", "https://pypi.tuna.tsinghua.edu.cn/simple"])

    const local = resolveMirrorUrls({})
    expect(local.pythonTarballUrls[0]).toContain("npmmirror.com")
    expect(local.pythonTarballUrls[1]).toContain("github.com")
    expect(local.npmRegistries).toEqual(["https://registry.npmmirror.com", "https://registry.npmjs.org"])
    expect(local.pypiIndices).toEqual(["https://pypi.tuna.tsinghua.edu.cn/simple", "https://pypi.org/simple"])

    const staging = mkdtempSync(path.join(os.tmpdir(), "kausal-win-staging-meta-"))
    tmpDirs.push(staging)
    const metaFile = path.join(staging, "test.meta.json")
    expect(isStagingMetaMatch(metaFile, { bunVersion: Bun.version })).toBe(false)
    writeFileSync(metaFile, JSON.stringify({ bunVersion: "0.0.1" }))
    expect(isStagingMetaMatch(metaFile, { bunVersion: Bun.version })).toBe(false)
    writeFileSync(metaFile, JSON.stringify({ bunVersion: Bun.version }))
    expect(isStagingMetaMatch(metaFile, { bunVersion: Bun.version })).toBe(true)

    // Stale bun.exe without matching .meta.json must be rejected in offlineOnly mode
    mkdirSync(path.join(staging, "bun"), { recursive: true })
    writeFileSync(path.join(staging, "bun/bun.exe"), "stale-binary")
    writeFileSync(path.join(staging, "bun/.meta.json"), JSON.stringify({ bunVersion: "1.0.0-stale" }))
    await expect(stageWindowsAssets({ stagingDir: staging, offlineOnly: true })).rejects.toThrow(/bun\.exe.*版本不匹配|元数据/)

    // Valid bun meta + stale uv meta -> rejected on uv.exe
    const pe = Buffer.alloc(256, 0)
    pe[0] = 0x4d; pe[1] = 0x5a; pe.writeUInt32LE(0x80, 0x3c); pe.write("PE\0\0", 0x80, "ascii")
    pe.writeUInt16LE(0x8664, 0x84); pe.writeUInt16LE(0x020b, 0x98)
    writeFileSync(path.join(staging, "bun/bun.exe"), pe)
    writeFileSync(path.join(staging, "bun/.meta.json"), JSON.stringify({ bunVersion: Bun.version }))
    mkdirSync(path.join(staging, "uv"), { recursive: true })
    writeFileSync(path.join(staging, "uv/uv.exe"), pe)
    writeFileSync(path.join(staging, "uv/.meta.json"), JSON.stringify({ uvVersion: "0.0.0-stale" }))
    await expect(stageWindowsAssets({ stagingDir: staging, offlineOnly: true })).rejects.toThrow(/uv\.exe.*版本不匹配|元数据/)
    expect(UV_VERSION).toBeTruthy()
    expect(PYTHON_VERSION).toBeTruthy()
    expect(PYTHON_BUILD_TAG).toBeTruthy()
  })
})
