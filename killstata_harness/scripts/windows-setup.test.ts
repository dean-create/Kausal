import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

const REPO_ROOT = path.resolve(import.meta.dir, "../..")
const ISS_PATH = path.join(REPO_ROOT, "killstata_harness/scripts/windows/KausalSetup.iss")
const RELEASE_YML_PATH = path.join(REPO_ROOT, ".github/workflows/release.yml")

describe("Windows Inno Setup 安装向导脚本校验", () => {
  test("KausalSetup.iss 带 UTF-8 BOM、支持自由选盘符安装与正规卸载", () => {
    const raw = readFileSync(ISS_PATH)
    expect(raw[0]).toBe(0xef)
    expect(raw[1]).toBe(0xbb)
    expect(raw[2]).toBe(0xbf)

    const text = raw.toString("utf8")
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
  })

  test("release.yml 编译、真机静默安装卸载冒烟并发布 Kausal-Setup-x64.exe", () => {
    const yml = readFileSync(RELEASE_YML_PATH, "utf8")
    expect(yml).toContain("scripts\\windows\\KausalSetup.iss")
    expect(yml).toContain("Kausal-Setup-x64.exe")
    expect(yml).toContain("/VERYSILENT")
    expect(yml).toContain("unins000.exe")
    expect(yml).toContain("release-assets/Kausal-Setup-x64.exe")
  })

  test("release-manifest.ts 仅在 win32 根目录放行 Inno Setup 卸载器 unins000.exe/dat", () => {
    const manifestSrc = readFileSync(path.join(REPO_ROOT, "killstata_harness/scripts/release-manifest.ts"), "utf8")
    expect(manifestSrc).toContain("WIN_INSTALLER_ROOT_RE = /^unins\\d{3}\\.(?:exe|dat)$/i")
    expect(manifestSrc).toContain("!(isWin && WIN_INSTALLER_ROOT_RE.test(rel))")
  })
})
