// macOS 原生 Kausal.app 与签名/公证 .dmg 打包脚本（支持 --sign-identity / --unsigned / --notarize / --dry-run）。
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { buildRelease, verifyRelease, type TargetArch } from "./release"
import { UV_VERSION } from "./release-manifest"
import { resolveBunNoticePath } from "./release-win"

const harnessRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const sha256File = (filePath: string) => createHash("sha256").update(readFileSync(filePath)).digest("hex")

export type BuildMacOptions = {
  sourceRoot?: string
  stagingDir?: string
  outDir?: string
  arch?: TargetArch
  signIdentity?: string
  unsigned?: boolean
  notarize?: boolean
  notaryProfile?: string
  dryRun?: boolean
  keepApp?: boolean
}

function detectDeveloperIdIdentity(): string | undefined {
  try {
    const out = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8", timeout: 10000 })
    const match = out.match(/"(Developer ID Application:[^"]+)"/)
    return match?.[1]
  } catch {
    return undefined
  }
}

function isMachOBinary(filePath: string): boolean {
  let fd: number | undefined
  try {
    const st = lstatSync(filePath)
    if (!st.isFile() || st.isSymbolicLink() || st.size < 4) return false
    fd = openSync(filePath, "r")
    const magic = Buffer.alloc(4)
    if (readSync(fd, magic, 0, 4, 0) !== 4) return false
    const be = magic.readUInt32BE(0)
    return be === 0xfeedface || be === 0xcefaedfe || be === 0xfeedfacf || be === 0xcffaedfe || be === 0xcafebabe || be === 0xbebafeca
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function walkMachO(dir: string): string[] {
  const found: string[] = []
  const visit = (current: string) => {
    for (const entry of readdirSync(current).sort()) {
      const full = path.join(current, entry)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) visit(full)
      else if (st.isFile() && isMachOBinary(full)) found.push(full)
    }
  }
  visit(dir)
  return found
}

async function ensureUvMacBinary(stagingDir: string, arch: TargetArch): Promise<string> {
  const uvTriple = arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin"
  const dest = path.join(stagingDir, `uv-${arch}`, "uv")
  if (existsSync(dest)) {
    const ver = execFileSync(dest, ["--no-config", "--version"], { encoding: "utf8", timeout: 10000 }).trim()
    if (ver.startsWith(`uv ${UV_VERSION} `) && ver.includes(uvTriple)) return dest
  }
  const tmpDir = path.join(stagingDir, `.tmp-uv-${arch}-${process.pid}`)
  rmSync(tmpDir, { recursive: true, force: true })
  mkdirSync(tmpDir, { recursive: true })
  mkdirSync(path.dirname(dest), { recursive: true })
  try {
    const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${uvTriple}.tar.gz`
    const tarPath = path.join(tmpDir, `uv-${uvTriple}.tar.gz`)
    console.log(`[release-mac] 下载 uv ${UV_VERSION} (${uvTriple})…`)
    const res = await fetch(url, { redirect: "follow" })
    if (!res.ok) throw new Error(`下载 uv 失败：HTTP ${res.status}`)
    writeFileSync(tarPath, new Uint8Array(await res.arrayBuffer()))
    execFileSync("tar", ["-xzf", tarPath, "-C", tmpDir], { stdio: "inherit" })
    const extracted = path.join(tmpDir, `uv-${uvTriple}`, "uv")
    if (!existsSync(extracted)) throw new Error(`解压后未找到 uv 二进制：${extracted}`)
    renameSync(extracted, dest)
    const ver = execFileSync(dest, ["--no-config", "--version"], { encoding: "utf8", timeout: 10000 }).trim()
    if (!ver.startsWith(`uv ${UV_VERSION} `) || !ver.includes(uvTriple)) {
      throw new Error(`uv 版本或架构不匹配：${ver}`)
    }
    return dest
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

function generateIcns(pngPath: string, outIcnsPath: string, tmpDir: string): void {
  const iconsetDir = path.join(tmpDir, "Kausal.iconset")
  rmSync(iconsetDir, { recursive: true, force: true })
  mkdirSync(iconsetDir, { recursive: true })
  const sizes: [number, string][] = [
    [16, "icon_16x16.png"],
    [32, "icon_16x16@2x.png"],
    [32, "icon_32x32.png"],
    [64, "icon_32x32@2x.png"],
    [128, "icon_128x128.png"],
    [256, "icon_128x128@2x.png"],
    [256, "icon_256x256.png"],
    [512, "icon_256x256@2x.png"],
    [512, "icon_512x512.png"],
    [1024, "icon_512x512@2x.png"],
  ]
  for (const [size, name] of sizes) {
    execFileSync("sips", ["-z", String(size), String(size), pngPath, "--out", path.join(iconsetDir, name)], { stdio: "ignore" })
  }
  execFileSync("iconutil", ["-c", "icns", iconsetDir, "-o", outIcnsPath], { stdio: "inherit" })
}

function codesignTarget(target: string, identity: string, entitlements?: string): void {
  const isAdHoc = identity === "-"
  const args = [
    "--force",
    "--sign",
    identity,
    ...(isAdHoc ? [] : ["--options", "runtime", "--timestamp"]),
    ...(entitlements ? ["--entitlements", entitlements] : []),
    target,
  ]
  execFileSync("codesign", args, { stdio: "inherit" })
}

function notarizeAndStaple(dmgPath: string, profile?: string): void {
  const args = ["notarytool", "submit", dmgPath, "--wait"]
  if (profile) {
    args.push("--keychain-profile", profile)
  } else {
    const appleId = process.env.APPLE_ID
    const appPassword = process.env.APPLE_APP_PASSWORD
    const teamId = process.env.APPLE_TEAM_ID
    if (!appleId || !appPassword || !teamId) {
      throw new Error("启用 --notarize 需要设置 --notary-profile（或环境变量 APPLE_NOTARY_PROFILE），或者同时提供 APPLE_ID / APPLE_APP_PASSWORD / APPLE_TEAM_ID")
    }
    args.push("--apple-id", appleId, "--password", appPassword, "--team-id", teamId)
  }
  console.log(`[release-mac] 提交 Apple 公证（notarytool）：${path.basename(dmgPath)}…`)
  execFileSync("xcrun", args, { stdio: "inherit", timeout: 20 * 60 * 1000 })
  console.log("[release-mac] 装订公证票据（stapler）…")
  execFileSync("xcrun", ["stapler", "staple", dmgPath], { stdio: "inherit" })
  execFileSync("xcrun", ["stapler", "validate", dmgPath], { stdio: "inherit" })
}

export async function buildMacRelease(opts: BuildMacOptions = {}) {
  if (process.platform !== "darwin") throw new Error("release-mac.ts 仅支持在 macOS 宿主上运行")
  const root = path.resolve(opts.sourceRoot ?? harnessRoot)
  const arch: TargetArch = opts.arch ?? (process.arch === "x64" ? "x64" : "arm64")
  if (arch !== process.arch) throw new Error(`当前宿主为 ${process.arch}，暂仅支持本机同架构打包`)

  const stagingDir = path.resolve(opts.stagingDir ?? path.join(root, ".cache/mac-staging"))
  const outDir = path.resolve(opts.outDir ?? path.join(root, `.cache/releases/Kausal-macOS-${arch}`))
  const workDir = path.join(stagingDir, `build-${Date.now()}-${process.pid}`)
  mkdirSync(stagingDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })

  const detected = opts.unsigned ? undefined : (opts.signIdentity ?? process.env.APPLE_SIGNING_IDENTITY ?? detectDeveloperIdIdentity())
  const signingIdentity = detected || "-"
  const isDeveloperSigned = signingIdentity !== "-"
  const entitlements = path.join(root, "scripts/macos/entitlements.plist")
  const swiftSrc = path.join(root, "scripts/macos/KausalLauncher.swift")
  const iconPng = path.join(root, "apps/web/public/kausal-shark-icon-512.png")
  const launcherPkg = JSON.parse(readFileSync(path.join(root, "packages/launcher/package.json"), "utf8")) as { version?: string }
  const appVersion = launcherPkg.version ?? "0.2.1"

  console.log(`[release-mac] 目标架构=${arch}, 版本=${appVersion}, 签名模式=${isDeveloperSigned ? signingIdentity : "ad-hoc (未签名)"}`)
  if (opts.notarize && !isDeveloperSigned) {
    throw new Error("--notarize 需要有效的 Developer ID Application 签名证书")
  }

  try {
    const uvBinPath = await ensureUvMacBinary(stagingDir, arch)
    const uvNoticePath = path.join(root, "licenses", `uv-v${UV_VERSION}-NOTICE.md`)
    const bunNoticePath = resolveBunNoticePath(root)

    const appDir = path.join(workDir, "Kausal.app")
    const contentsDir = path.join(appDir, "Contents")
    const macOsDir = path.join(contentsDir, "MacOS")
    const resourcesDir = path.join(contentsDir, "Resources")
    const releaseDir = path.join(resourcesDir, "release")
    mkdirSync(macOsDir, { recursive: true })
    mkdirSync(resourcesDir, { recursive: true })

    console.log("[release-mac] 装配 Kausal.app 内置发行目录…")
    const manifest = await buildRelease({
      sourceRoot: root,
      outDir: releaseDir,
      targetPlatform: "darwin",
      targetArch: arch,
      bunNoticePath,
      uvBinPath,
      uvNoticePath,
      postAssembleHook: (assembledDir) => {
        const machOs = walkMachO(assembledDir)
        console.log(`[release-mac] 对内置 ${machOs.length} 个 Mach-O 二进制执行 codesign…`)
        for (const bin of machOs) {
          codesignTarget(bin, signingIdentity, entitlements)
        }
      },
    })
    await verifyRelease(releaseDir)

    console.log("[release-mac] 生成 Kausal.icns 与编译原生菜单栏启动器…")
    generateIcns(iconPng, path.join(resourcesDir, "Kausal.icns"), workDir)
    const launcherBin = path.join(macOsDir, "Kausal")
    execFileSync("swiftc", ["-O", "-framework", "Cocoa", swiftSrc, "-o", launcherBin], { stdio: "inherit" })

    const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>Kausal</string>
  <key>CFBundleExecutable</key>
  <string>Kausal</string>
  <key>CFBundleIconFile</key>
  <string>Kausal</string>
  <key>CFBundleIdentifier</key>
  <string>io.kausal.workbench</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Kausal</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${appVersion}</string>
  <key>CFBundleVersion</key>
  <string>${appVersion}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`
    writeFileSync(path.join(contentsDir, "Info.plist"), infoPlist)

    console.log("[release-mac] 签名 Kausal.app 并执行严格校验…")
    codesignTarget(launcherBin, signingIdentity, entitlements)
    codesignTarget(appDir, signingIdentity, entitlements)
    execFileSync("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appDir], { stdio: "inherit" })

    if (opts.dryRun) {
      console.log(`[release-mac] dry-run 验证通过：files=${manifest.files.length}`)
      return { dryRun: true as const, arch, signed: isDeveloperSigned, files: manifest.files.length }
    }

    const dmgStaging = path.join(workDir, "dmg-root")
    mkdirSync(dmgStaging, { recursive: true })
    execFileSync("ditto", [appDir, path.join(dmgStaging, "Kausal.app")], { stdio: "inherit" })
    symlinkSync("/Applications", path.join(dmgStaging, "Applications"))

    rmSync(outDir, { recursive: true, force: true })
    mkdirSync(outDir, { recursive: true })
    const dmgName = `Kausal-macOS-${arch}.dmg`
    const dmgPath = path.join(outDir, dmgName)
    console.log(`[release-mac] 生成镜像 ${dmgName}…`)
    execFileSync("hdiutil", ["create", "-volname", "Kausal", "-srcfolder", dmgStaging, "-ov", "-format", "UDZO", dmgPath], { stdio: "inherit" })

    if (isDeveloperSigned) {
      codesignTarget(dmgPath, signingIdentity)
    }
    if (opts.notarize) {
      notarizeAndStaple(dmgPath, opts.notaryProfile ?? process.env.APPLE_NOTARY_PROFILE)
    }

    const dmgSha = sha256File(dmgPath)
    const sumPath = path.join(outDir, `SHA256SUMS-macos-${arch}.txt`)
    writeFileSync(sumPath, `${dmgSha}  ${dmgName}\n`)
    if (opts.keepApp) {
      execFileSync("ditto", [appDir, path.join(outDir, "Kausal.app")], { stdio: "inherit" })
    }
    const sizeMiB = (lstatSync(dmgPath).size / (1024 * 1024)).toFixed(1)
    console.log(`[release-mac] 已生成 ${dmgPath}（${sizeMiB} MiB, signed=${isDeveloperSigned}, notarized=${!!opts.notarize}）`)
    return { dryRun: false as const, outDir, dmgPath, dmgSha, signed: isDeveloperSigned, notarized: !!opts.notarize, files: manifest.files.length }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.includes("--help") || args.includes("-h")) {
    console.log("用法: bun --no-env-file scripts/release-mac.ts [--sign-identity <id>] [--unsigned] [--notarize] [--notary-profile <name>] [--dry-run] [--keep-app] [--out-dir <dir>]")
    process.exit(0)
  }
  const flagValue = (name: string) => {
    const idx = args.indexOf(name)
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
  }
  try {
    const res = await buildMacRelease({
      signIdentity: flagValue("--sign-identity"),
      unsigned: args.includes("--unsigned"),
      notarize: args.includes("--notarize"),
      notaryProfile: flagValue("--notary-profile"),
      dryRun: args.includes("--dry-run"),
      keepApp: args.includes("--keep-app"),
      outDir: flagValue("--out-dir"),
    })
    console.log(JSON.stringify({ status: res.dryRun ? "dry_run_ok" : "built", ...res }, null, 2))
  } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
}
