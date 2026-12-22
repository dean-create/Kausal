// Windows x64 离线发行包的跨平台准备与打包脚本（支持 --stage-only / --build-only / --dry-run）。
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { packReleaseArchive } from "../packages/launcher/src/archive"
import { assertWindowsPeExecutable, assertZipHasNoSymlinks, buildRelease, verifyRelease } from "./release"
import { UV_VERSION } from "./release-manifest"

const harnessRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
export const PYTHON_VERSION = "3.12.13"
export const PYTHON_BUILD_TAG = "20260623"
const PYTHON_ARCHIVE_NAME = "python-3.12-win32-x64.zip"
// Windows 目标解析漏掉 StatsPAI 的 AMD64 标记，显式选取其 Rust extra。
const WINDOWS_WHEEL_EXTRA = "statspai[rust]"
const UV_ZIP_URL = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-pc-windows-msvc.zip`
const BUN_ZIP_URL = (version: string) => `https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-windows-x64-baseline.zip`

export function resolveMirrorUrls(env: NodeJS.ProcessEnv = process.env): {
  pythonTarballUrls: string[]
  npmRegistries: string[]
  pypiIndices: string[]
} {
  const preferOfficial = env.GITHUB_ACTIONS === "true"
  const pythonOfficial = `https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_BUILD_TAG}/cpython-${PYTHON_VERSION}%2B${PYTHON_BUILD_TAG}-x86_64-pc-windows-msvc-install_only_stripped.tar.gz`
  const pythonMirror = `https://registry.npmmirror.com/-/binary/python-build-standalone/${PYTHON_BUILD_TAG}/cpython-${PYTHON_VERSION}%2B${PYTHON_BUILD_TAG}-x86_64-pc-windows-msvc-install_only_stripped.tar.gz`
  const npmOfficial = "https://registry.npmjs.org"
  const npmMirror = "https://registry.npmmirror.com"
  const pypiOfficial = "https://pypi.org/simple"
  const pypiMirror = "https://pypi.tuna.tsinghua.edu.cn/simple"
  return {
    pythonTarballUrls: preferOfficial ? [pythonOfficial, pythonMirror] : [pythonMirror, pythonOfficial],
    npmRegistries: preferOfficial ? [npmOfficial, npmMirror] : [npmMirror, npmOfficial],
    pypiIndices: preferOfficial ? [pypiOfficial, pypiMirror] : [pypiMirror, pypiOfficial],
  }
}

export function isStagingMetaMatch(metaPath: string, expected: Record<string, string>): boolean {
  if (!existsSync(metaPath)) return false
  try {
    const raw = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
    return Object.entries(expected).every(([k, v]) => raw[k] === v)
  } catch {
    return false
  }
}

function writeStagingMeta(metaPath: string, fields: Record<string, string>): void {
  mkdirSync(path.dirname(metaPath), { recursive: true })
  const tmp = `${metaPath}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify({ ...fields, updatedAt: new Date().toISOString() }, null, 2) + "\n")
  renameSync(tmp, metaPath)
}

export type StageWindowsOptions = {
  sourceRoot?: string
  stagingDir?: string
  offlineOnly?: boolean
}

export type StagedWindowsAssets = {
  stagingDir: string
  bunBinPath: string
  bunNoticePath: string
  uvBinPath: string
  uvNoticePath: string
  codexModulesDir: string
  pythonArchivePath: string
  pythonVersion: string
  pythonNoticePath: string
  wheelhouseDir: string
  wheelhouseLockPath: string
  wheelCount: number
}

export type BuildWindowsOptions = StageWindowsOptions & {
  outDir?: string
  launcherExePath?: string
  keepUnpacked?: boolean
  dryRun?: boolean
  extraDocs?: { src: string; rel: string }[]
}

const sha256File = (filePath: string) => createHash("sha256").update(readFileSync(filePath)).digest("hex")

function findUvBinary(): string {
  for (const candidate of [Bun.which("uv"), Bun.which("uv.exe"), path.join(homedir(), ".local/bin/uv"), path.join(homedir(), ".local/bin/uv.exe"), "/opt/homebrew/bin/uv", "/usr/local/bin/uv"]) {
    if (candidate && existsSync(candidate)) return candidate
  }
  throw new Error("未找到宿主 uv，请先安装 uv 以生成 win-requirements.lock")
}

function findPipPython(): string {
  for (const candidate of [Bun.which("python3"), Bun.which("python"), "/opt/homebrew/bin/python3", "/usr/bin/python3"]) {
    if (!candidate || !existsSync(candidate)) continue
    try {
      execFileSync(candidate, ["-m", "pip", "--version"], { stdio: "ignore", timeout: 10000 })
      return candidate
    } catch { /* 尝试下一个 */ }
  }
  throw new Error("未找到带 pip 模块的 python3/python，无法跨平台下载 win_amd64 wheelhouse")
}

function findZipPython(): string {
  for (const candidate of [Bun.which("python3"), Bun.which("python"), "/opt/homebrew/bin/python3", "/usr/bin/python3"]) {
    if (candidate && existsSync(candidate)) return candidate
  }
  throw new Error("未找到 python3/python，无法安全解包/重打包归档")
}

export function resolveBunNoticePath(root: string): string {
  const exact = path.join(root, "licenses", `Bun-v${Bun.version}-LICENSE.md`)
  if (existsSync(exact)) return exact
  const licensesDir = path.join(root, "licenses")
  if (existsSync(licensesDir)) {
    const fallback = readdirSync(licensesDir).filter((n) => /^Bun-v.*-LICENSE\.md$/.test(n)).sort().at(-1)
    if (fallback) return path.join(licensesDir, fallback)
  }
  throw new Error(`未找到 Bun 许可声明文件：${exact}`)
}

async function downloadFileWithFallback(urls: readonly string[], destFile: string, label: string): Promise<void> {
  mkdirSync(path.dirname(destFile), { recursive: true })
  const errors: string[] = []
  for (const url of urls) {
    try {
      console.log(`[release-win] 下载 ${label}：${url}`)
      const res = await fetch(url, { redirect: "follow" })
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
      const buf = new Uint8Array(await res.arrayBuffer())
      if (buf.byteLength < 1024) throw new Error(`响应过小（${buf.byteLength} 字节）`)
      writeFileSync(destFile, buf)
      return
    } catch (error) {
      errors.push(`${url}: ${(error as Error).message}`)
    }
  }
  throw new Error(`下载 ${label} 失败：\n${errors.join("\n")}`)
}

function assertZipFileMagic(filePath: string): void {
  const st = lstatSync(filePath)
  if (!st.isFile() || st.isSymbolicLink() || st.size < 30) throw new Error(`无效的 ZIP/WHL 文件：${filePath}`)
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const hdr = Buffer.alloc(4)
    if (readSync(fd, hdr, 0, 4, 0) !== 4 || hdr[0] !== 0x50 || hdr[1] !== 0x4b) {
      throw new Error(`文件缺少 PK 归档头：${filePath}`)
    }
  } finally {
    closeSync(fd)
  }
}

async function ensureBunWinExe(stagingDir: string, offlineOnly: boolean): Promise<string> {
  const dest = path.join(stagingDir, "bun/bun.exe")
  const metaPath = path.join(stagingDir, "bun/.meta.json")
  const expectedMeta = { bunVersion: Bun.version }
  if (existsSync(dest)) {
    if (isStagingMetaMatch(metaPath, expectedMeta)) {
      assertWindowsPeExecutable(dest, "x64", "bun.exe")
      return dest
    }
    if (offlineOnly) {
      throw new Error(`离线模式缓存的 bun.exe 版本不匹配或缺少元数据（期望 ${Bun.version}）：${dest}`)
    }
    console.log(`[release-win] bun.exe 缓存版本过期或缺少元数据，自动失效重建（期望 ${Bun.version}）`)
    rmSync(dest, { force: true })
    rmSync(metaPath, { force: true })
  }
  const localCache = path.join(homedir(), ".bun/install/cache", `bun-windows-x64-baseline-v${Bun.version}`)
  mkdirSync(path.dirname(dest), { recursive: true })
  if (existsSync(localCache) && lstatSync(localCache).isFile()) {
    const tmp = `${dest}.tmp-${process.pid}`
    copyFileSync(localCache, tmp)
    assertWindowsPeExecutable(tmp, "x64", "bun.exe")
    renameSync(tmp, dest)
    writeStagingMeta(metaPath, expectedMeta)
    console.log(`[release-win] 复用本机 Bun 缓存：${localCache}`)
    return dest
  }
  if (offlineOnly) throw new Error(`离线模式缺少已缓存的 bun.exe：${dest}`)
  const tmpDir = path.join(stagingDir, ".tmp/bun")
  rmSync(tmpDir, { recursive: true, force: true })
  mkdirSync(tmpDir, { recursive: true })
  try {
    const zipPath = path.join(tmpDir, "bun-windows-x64.zip")
    const tmpBin = `${dest}.tmp-${process.pid}`
    await downloadFileWithFallback([BUN_ZIP_URL(Bun.version)], zipPath, `bun-windows-x64 v${Bun.version}`)
    assertZipHasNoSymlinks(zipPath)
    const py = findZipPython()
    execFileSync(py, [
      "-c",
      `import sys, zipfile, pathlib
with zipfile.ZipFile(sys.argv[1]) as zf:
    hits = [n for n in zf.namelist() if n.endswith("/bun.exe") or n == "bun.exe"]
    assert hits, "bun.exe not found in archive"
    pathlib.Path(sys.argv[2]).write_bytes(zf.read(hits[0]))`,
      zipPath,
      tmpBin,
    ], { stdio: "inherit" })
    assertWindowsPeExecutable(tmpBin, "x64", "bun.exe")
    renameSync(tmpBin, dest)
    writeStagingMeta(metaPath, expectedMeta)
    return dest
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function ensureUvWinExe(stagingDir: string, offlineOnly: boolean): Promise<string> {
  const dest = path.join(stagingDir, "uv/uv.exe")
  const metaPath = path.join(stagingDir, "uv/.meta.json")
  const expectedMeta = { uvVersion: UV_VERSION }
  if (existsSync(dest)) {
    if (isStagingMetaMatch(metaPath, expectedMeta)) {
      assertWindowsPeExecutable(dest, "x64", "uv.exe")
      return dest
    }
    if (offlineOnly) {
      throw new Error(`离线模式缓存的 uv.exe 版本不匹配或缺少元数据（期望 ${UV_VERSION}）：${dest}`)
    }
    console.log(`[release-win] uv.exe 缓存版本过期或缺少元数据，自动失效重建（期望 ${UV_VERSION}）`)
    rmSync(dest, { force: true })
    rmSync(metaPath, { force: true })
  }
  if (offlineOnly) throw new Error(`离线模式缺少已缓存的 uv.exe：${dest}`)
  const tmpDir = path.join(stagingDir, ".tmp/uv")
  rmSync(tmpDir, { recursive: true, force: true })
  mkdirSync(tmpDir, { recursive: true })
  mkdirSync(path.dirname(dest), { recursive: true })
  try {
    const zipPath = path.join(tmpDir, "uv-x86_64-pc-windows-msvc.zip")
    const tmpBin = `${dest}.tmp-${process.pid}`
    await downloadFileWithFallback([UV_ZIP_URL], zipPath, `uv ${UV_VERSION} win-x64`)
    assertZipHasNoSymlinks(zipPath)
    const py = findZipPython()
    execFileSync(py, [
      "-c",
      `import sys, zipfile, pathlib
with zipfile.ZipFile(sys.argv[1]) as zf:
    hits = [n for n in zf.namelist() if n.endswith("/uv.exe") or n == "uv.exe"]
    assert hits, "uv.exe not found in archive"
    pathlib.Path(sys.argv[2]).write_bytes(zf.read(hits[0]))`,
      zipPath,
      tmpBin,
    ], { stdio: "inherit" })
    assertWindowsPeExecutable(tmpBin, "x64", "uv.exe")
    renameSync(tmpBin, dest)
    writeStagingMeta(metaPath, expectedMeta)
    return dest
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

function ensureCodexWinPackages(root: string, stagingDir: string, offlineOnly: boolean): string {
  const lock = readFileSync(path.join(root, "codex.lock"), "utf8")
  const codexVersion = lock.match(/^runtime=npm:@openai\/codex@([\d.]+)$/m)?.[1]
  if (!codexVersion) throw new Error("codex.lock 缺少锁定版本")
  const modulesDir = path.join(stagingDir, "npm-codex/node_modules")
  const wrapperPkgJson = path.join(modulesDir, "@openai/codex/package.json")
  const nativePkgJson = path.join(modulesDir, "@openai/codex-win32-x64/package.json")
  const codexExe = path.join(modulesDir, "@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe")
  if (existsSync(wrapperPkgJson) && existsSync(nativePkgJson) && existsSync(codexExe)) {
    const w = JSON.parse(readFileSync(wrapperPkgJson, "utf8"))
    const n = JSON.parse(readFileSync(nativePkgJson, "utf8"))
    if (w.version === codexVersion && n.version === `${codexVersion}-win32-x64`) {
      assertWindowsPeExecutable(codexExe, "x64", "codex.exe")
      return modulesDir
    }
  }
  if (offlineOnly) throw new Error(`离线模式缺少已缓存的 Codex Windows 包：${modulesDir}`)
  const npm = Bun.which("npm")
  if (!npm) throw new Error("未找到 npm，无法拉取 @openai/codex-win32-x64")
  const py = findZipPython()
  const tmpDir = path.join(stagingDir, ".tmp/codex")
  rmSync(tmpDir, { recursive: true, force: true })
  mkdirSync(tmpDir, { recursive: true })
  try {
    const packPkg = (spec: string) => {
      const registries = resolveMirrorUrls().npmRegistries
      let lastErr: unknown
      for (const reg of registries) {
        try {
          console.log(`[release-win] npm pack ${spec} (${reg})`)
          const tgz = execFileSync(process.platform === "win32" ? "npm" : npm, ["pack", "--silent", `--registry=${reg}`, spec], { cwd: tmpDir, encoding: "utf8", timeout: 180000, shell: process.platform === "win32" }).trim().split(/\r?\n/).at(-1)!
          return path.join(tmpDir, tgz)
        } catch (err) {
          lastErr = err
        }
      }
      throw lastErr
    }
    const wrapperTgz = packPkg(`@openai/codex@${codexVersion}`)
    const nativeTgz = packPkg(`@openai/codex@${codexVersion}-win32-x64`)
    const stageMod = path.join(tmpDir, "node_modules")
    const extractTgz = (tgzPath: string, destDir: string, stripWinVendor = false) => {
      mkdirSync(destDir, { recursive: true })
      execFileSync(py, [
        "-c",
        `import os, pathlib, sys, tarfile
tgz, dest, strip = sys.argv[1], pathlib.Path(sys.argv[2]).resolve(), sys.argv[3] == "1"
with tarfile.open(tgz, "r:gz") as tf:
    for m in tf.getmembers():
        if m.issym() or m.islnk():
            raise RuntimeError(f"Refusing link in npm tarball: {m.name}")
        if not m.isreg():
            continue
        parts = pathlib.PurePosixPath(m.name).parts
        if len(parts) < 2 or parts[0] != "package" or any(p in ("", ".", "..") for p in parts):
            raise RuntimeError(f"Unsafe path in npm tarball: {m.name}")
        rel_parts = parts[1:]
        if strip:
            lower_parts = [p.lower() for p in rel_parts]
            base = lower_parts[-1]
            if base == "codex-code-mode-host.exe" or base.endswith(".pdb") or "voice" in lower_parts[:-1]:
                continue
        target = dest.joinpath(*rel_parts).resolve()
        if not str(target).startswith(str(dest) + os.sep):
            raise RuntimeError(f"Path escape in npm tarball: {m.name}")
        target.parent.mkdir(parents=True, exist_ok=True)
        with tf.extractfile(m) as src:
            target.write_bytes(src.read())
        os.chmod(target, 0o755 if (m.mode & 0o111) else 0o644)`,
        tgzPath,
        destDir,
        stripWinVendor ? "1" : "0",
      ], { stdio: "inherit" })
    }
    extractTgz(wrapperTgz, path.join(stageMod, "@openai/codex"))
    extractTgz(nativeTgz, path.join(stageMod, "@openai/codex-win32-x64"), true)
    assertWindowsPeExecutable(path.join(stageMod, "@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe"), "x64", "codex.exe")
    rmSync(path.join(stagingDir, "npm-codex"), { recursive: true, force: true })
    mkdirSync(path.join(stagingDir, "npm-codex"), { recursive: true })
    renameSync(stageMod, modulesDir)
    return modulesDir
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function ensurePythonWinArchive(stagingDir: string, offlineOnly: boolean): Promise<string> {
  const pyDir = path.join(stagingDir, "python")
  const tarPath = path.join(pyDir, `cpython-${PYTHON_VERSION}+${PYTHON_BUILD_TAG}-win32-x64.tar.gz`)
  const zipPath = path.join(pyDir, PYTHON_ARCHIVE_NAME)
  const metaPath = path.join(pyDir, ".meta.json")
  const expectedMeta = { pythonVersion: PYTHON_VERSION, pythonBuildTag: PYTHON_BUILD_TAG }
  const py = findZipPython()
  const verifyZip = (candidate: string) => {
    assertZipHasNoSymlinks(candidate)
    const out = execFileSync(py, [
      "-c",
      `import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as zf:
    names = zf.namelist()
    assert "python/python.exe" in names, "missing python/python.exe"
    print(len(names))`,
      candidate,
    ], { encoding: "utf8" }).trim()
    if (!Number(out)) throw new Error("Python ZIP 为空")
  }
  if (existsSync(zipPath)) {
    if (isStagingMetaMatch(metaPath, expectedMeta)) {
      verifyZip(zipPath)
      return zipPath
    }
    if (offlineOnly) {
      throw new Error(`离线模式缓存的 Windows Python 压缩包版本不匹配或缺少元数据（期望 ${PYTHON_VERSION}+${PYTHON_BUILD_TAG}）：${zipPath}`)
    }
    console.log(`[release-win] ${PYTHON_ARCHIVE_NAME} 缓存版本过期或缺少元数据，自动失效重建（期望 ${PYTHON_VERSION}+${PYTHON_BUILD_TAG}）`)
    rmSync(zipPath, { force: true })
    rmSync(metaPath, { force: true })
  }
  mkdirSync(pyDir, { recursive: true })
  if (!existsSync(tarPath)) {
    if (offlineOnly) throw new Error(`离线模式缺少已缓存的 Windows Python 压缩包：${zipPath}`)
    const tmpTar = `${tarPath}.tmp-${process.pid}`
    await downloadFileWithFallback(resolveMirrorUrls().pythonTarballUrls, tmpTar, `CPython ${PYTHON_VERSION} win-x64`)
    renameSync(tmpTar, tarPath)
  }
  const tmpZip = `${zipPath}.tmp-${process.pid}`
  console.log(`[release-win] 正在无符号链接重打包 ${PYTHON_ARCHIVE_NAME}…`)
  execFileSync(py, [
    "-c",
    `import pathlib, sys, tarfile, zipfile
tar_path, zip_path = sys.argv[1], sys.argv[2]
seen = set()
with tarfile.open(tar_path, "r:gz") as tf, zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
    for m in tf.getmembers():
        if m.issym() or m.islnk():
            raise RuntimeError(f"Refusing symlink/hardlink in Python tarball: {m.name}")
        if not m.isreg():
            continue
        rel = m.name.lstrip("./")
        parts = pathlib.PurePosixPath(rel).parts
        if not parts or any(p in ("", ".", "..") for p in parts) or "\\\\" in rel or ":" in rel:
            raise RuntimeError(f"Unsafe path in Python tarball: {m.name}")
        key = rel.lower()
        if key in seen:
            raise RuntimeError(f"Duplicate path in Python tarball: {rel}")
        seen.add(key)
        zi = zipfile.ZipInfo(rel, date_time=(1980, 1, 1, 0, 0, 0))
        zi.compress_type = zipfile.ZIP_DEFLATED
        mode = 0o755 if rel.lower().endswith((".exe", ".dll", ".pyd")) else 0o644
        zi.external_attr = (0o100000 | mode) << 16
        with tf.extractfile(m) as src:
            zf.writestr(zi, src.read())`,
    tarPath,
    tmpZip,
  ], { stdio: "inherit" })
  verifyZip(tmpZip)
  renameSync(tmpZip, zipPath)
  writeStagingMeta(metaPath, expectedMeta)
  return zipPath
}

function ensureWheelhouse(root: string, stagingDir: string, offlineOnly: boolean): { wheelhouseDir: string; wheelhouseLockPath: string; wheelCount: number } {
  const wheelhouseDir = path.join(stagingDir, "wheelhouse")
  const lockPath = path.join(wheelhouseDir, "win-requirements.lock")
  const metaPath = path.join(wheelhouseDir, ".cache-meta.json")
  const reqSha = sha256File(path.join(root, "engine/requirements.lock"))
  if (existsSync(metaPath) && existsSync(lockPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { requirementsSha256?: string; lockCount?: number; extra?: string }
      const wheels = readdirSync(wheelhouseDir).filter((n) => n.toLowerCase().endsWith(".whl"))
      if (meta.requirementsSha256 === reqSha && meta.extra === WINDOWS_WHEEL_EXTRA && meta.lockCount && wheels.length === meta.lockCount) {
        for (const w of wheels) assertZipFileMagic(path.join(wheelhouseDir, w))
        return { wheelhouseDir, wheelhouseLockPath: lockPath, wheelCount: wheels.length }
      }
    } catch { /* 重新准备 */ }
  }
  if (offlineOnly) throw new Error(`离线模式缺少已缓存的 win_amd64 wheelhouse：${wheelhouseDir}`)
  const uv = findUvBinary()
  const pipPy = findPipPython()
  const tmpDir = path.join(stagingDir, ".tmp/wheelhouse")
  rmSync(tmpDir, { recursive: true, force: true })
  mkdirSync(tmpDir, { recursive: true })
  try {
    const tmpLock = path.join(tmpDir, "win-requirements.lock")
    console.log("[release-win] 使用 uv pip compile 解析 Windows x64 依赖锁定…")
    execFileSync(uv, [
      "pip",
      "compile",
      "--no-config",
      "--python-platform",
      "x86_64-pc-windows-msvc",
      "--python-version",
      "3.12",
      "--only-binary=:all:",
      "-o",
      tmpLock,
      path.join(root, "engine/requirements.lock"),
      "-",
    ], { input: `${WINDOWS_WHEEL_EXTRA}\n`, stdio: ["pipe", "inherit", "inherit"], timeout: 120000 })
    const lockEntries = readFileSync(tmpLock, "utf8").split(/\r?\n/).filter((l) => /^[A-Za-z0-9._-]+==/.test(l))
    if (lockEntries.length === 0) throw new Error("win-requirements.lock 为空")
    if (!lockEntries.some((entry) => /^statspai-hdfe==/i.test(entry))) throw new Error("Windows 离线依赖锁缺少 statspai-hdfe")
    const tmpWheels = path.join(tmpDir, "wheels")
    mkdirSync(tmpWheels, { recursive: true })
    const indices = resolveMirrorUrls().pypiIndices
    let downloaded = false
    for (const indexUrl of indices) {
      try {
        console.log(`[release-win] 下载 ${lockEntries.length} 个 win_amd64 / none-any wheel (${indexUrl})…`)
        rmSync(tmpWheels, { recursive: true, force: true })
        mkdirSync(tmpWheels, { recursive: true })
        execFileSync(pipPy, [
          "-m",
          "pip",
          "download",
          "--only-binary=:all:",
          "--platform",
          "win_amd64",
          "--python-version",
          "3.12",
          "--implementation",
          "cp",
          "--abi",
          "cp312",
          "--no-deps",
          "--no-cache-dir",
          "-i",
          indexUrl,
          "-r",
          tmpLock,
          "-d",
          tmpWheels,
        ], { stdio: "inherit", timeout: 300000 })
        downloaded = true
        break
      } catch (err) {
        console.warn(`[release-win] 镜像 ${indexUrl} 下载失败，准备回退：${(err as Error).message}`)
      }
    }
    if (!downloaded) throw new Error("无法从清华 TUNA 或官方 PyPI 下载 Windows wheelhouse")
    const wheels = readdirSync(tmpWheels).filter((n) => n.toLowerCase().endsWith(".whl"))
    if (wheels.length !== lockEntries.length) {
      throw new Error(`wheel 数量 (${wheels.length}) 与锁文件 (${lockEntries.length}) 不一致`)
    }
    for (const w of wheels) assertZipFileMagic(path.join(tmpWheels, w))
    rmSync(wheelhouseDir, { recursive: true, force: true })
    mkdirSync(wheelhouseDir, { recursive: true })
    for (const w of wheels) renameSync(path.join(tmpWheels, w), path.join(wheelhouseDir, w))
    renameSync(tmpLock, lockPath)
    writeFileSync(metaPath, JSON.stringify({ requirementsSha256: reqSha, extra: WINDOWS_WHEEL_EXTRA, lockCount: wheels.length, createdAt: new Date().toISOString() }, null, 2) + "\n")
    return { wheelhouseDir, wheelhouseLockPath: lockPath, wheelCount: wheels.length }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function stageWindowsAssets(opts: StageWindowsOptions = {}): Promise<StagedWindowsAssets> {
  const root = path.resolve(opts.sourceRoot ?? harnessRoot)
  const stagingDir = path.resolve(opts.stagingDir ?? path.join(root, ".cache/win-staging"))
  const offlineOnly = opts.offlineOnly ?? false
  mkdirSync(stagingDir, { recursive: true })
  const bunNoticePath = resolveBunNoticePath(root)
  const uvNoticePath = path.join(root, "licenses", `uv-v${UV_VERSION}-NOTICE.md`)
  const pythonNoticePath = path.join(root, "licenses", "PSF-Python-3.12-LICENSE.txt")
  const bunBinPath = await ensureBunWinExe(stagingDir, offlineOnly)
  const uvBinPath = await ensureUvWinExe(stagingDir, offlineOnly)
  const codexModulesDir = ensureCodexWinPackages(root, stagingDir, offlineOnly)
  const pythonArchivePath = await ensurePythonWinArchive(stagingDir, offlineOnly)
  const { wheelhouseDir, wheelhouseLockPath, wheelCount } = ensureWheelhouse(root, stagingDir, offlineOnly)
  return {
    stagingDir,
    bunBinPath,
    bunNoticePath,
    uvBinPath,
    uvNoticePath,
    codexModulesDir,
    pythonArchivePath,
    pythonVersion: PYTHON_VERSION,
    pythonNoticePath,
    wheelhouseDir,
    wheelhouseLockPath,
    wheelCount,
  }
}

function collectDefaultExtraDocs(root: string): { src: string; rel: string }[] {
  const docs: { src: string; rel: string }[] = []
  const docsDir = path.join(root, "docs")
  for (const name of ["INSTALL-WINDOWS.md", "WINDOWS-INSTALL.md", "install.md"]) {
    const p = path.join(docsDir, name)
    if (existsSync(p)) { docs.push({ src: p, rel: name }); break }
  }
  for (const name of ["Windows实机终验清单.md", "windows-acceptance-checklist.md"]) {
    const p = path.join(docsDir, name)
    if (existsSync(p)) { docs.push({ src: p, rel: name }); break }
  }
  return docs
}

export async function buildWindowsRelease(opts: BuildWindowsOptions = {}) {
  const root = path.resolve(opts.sourceRoot ?? harnessRoot)
  const staged = await stageWindowsAssets(opts)
  const outDir = path.resolve(opts.outDir ?? path.join(root, ".cache/releases/Kausal-win-x64"))
  const buildDir = path.join(staged.stagingDir, `build-${Date.now()}-${process.pid}`)
  const extraDocs = opts.extraDocs ?? collectDefaultExtraDocs(root)
  try {
    console.log(`[release-win] 装配 Windows x64 发行目录：${buildDir}`)
    const manifest = await buildRelease({
      sourceRoot: root,
      outDir: buildDir,
      targetPlatform: "win32",
      targetArch: "x64",
      bunBinPath: staged.bunBinPath,
      bunNoticePath: staged.bunNoticePath,
      uvBinPath: staged.uvBinPath,
      uvNoticePath: staged.uvNoticePath,
      codexModulesDir: staged.codexModulesDir,
      launcherExePath: opts.launcherExePath,
      buildLauncherExe: opts.launcherExePath === undefined,
      pythonArchivePath: staged.pythonArchivePath,
      pythonVersion: staged.pythonVersion,
      pythonNoticePath: staged.pythonNoticePath,
      wheelhouseDir: staged.wheelhouseDir,
      wheelhouseLockPath: staged.wheelhouseLockPath,
      extraDocs,
    })
    await verifyRelease(buildDir)
    if (opts.dryRun) {
      console.log(`[release-win] dry-run 验证通过：files=${manifest.files.length}, wheels=${staged.wheelCount}`)
      return { dryRun: true as const, manifest, staged }
    }
    rmSync(outDir, { recursive: true, force: true })
    mkdirSync(outDir, { recursive: true })
    const zipOut = path.join(outDir, "Kausal-win-x64.zip")
    const packed = await packReleaseArchive(buildDir, zipOut)
    const sumEntries: string[] = [
      `${packed.archiveSha256}  Kausal-win-x64.zip`,
    ]
    for (const doc of extraDocs) {
      const destDoc = path.join(outDir, doc.rel)
      copyFileSync(doc.src, destDoc)
      sumEntries.push(`${sha256File(destDoc)}  ${doc.rel}`)
    }
    writeFileSync(path.join(outDir, "SHA256SUMS.txt"), sumEntries.join("\n") + "\n")
    console.log(`[release-win] 已生成 ${outDir}（Kausal-win-x64.zip ${(packed.size / (1024 * 1024)).toFixed(1)} MiB, files=${manifest.files.length}）`)
    return { dryRun: false as const, outDir, zipOut, packed, manifest, staged }
  } finally {
    if (!opts.keepUnpacked) rmSync(buildDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.includes("--help") || args.includes("-h")) {
    console.log("用法: bun --no-env-file scripts/release-win.ts [--stage-only | --build-only | --dry-run] [--staging-dir <dir>] [--out-dir <dir>] [--launcher-exe <path>]")
    process.exit(0)
  }
  const stageOnly = args.includes("--stage-only")
  const buildOnly = args.includes("--build-only")
  const dryRun = args.includes("--dry-run")
  const keepUnpacked = args.includes("--keep-unpacked")
  const flagValue = (name: string) => {
    const idx = args.indexOf(name)
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
  }
  const stagingDir = flagValue("--staging-dir")
  const outDir = flagValue("--out-dir")
  const launcherExePath = flagValue("--launcher-exe")
  try {
    if (stageOnly) {
      const staged = await stageWindowsAssets({ stagingDir })
      console.log(JSON.stringify({ status: "staged", ...staged }, null, 2))
    } else {
      const result = await buildWindowsRelease({ stagingDir, outDir, launcherExePath, offlineOnly: buildOnly, dryRun, keepUnpacked })
      console.log(JSON.stringify({ status: result.dryRun ? "dry_run_ok" : "built", files: result.manifest.files.length, wheels: result.staged.wheelCount, ...(result.dryRun ? {} : { outDir: result.outDir, zipBytes: result.packed.size }) }, null, 2))
    }
  } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
}
