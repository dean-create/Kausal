// S01a1/a2：当前平台本地发行目录，可显式附带uv。网络下载、Python bootstrap、归档及发布由后续切片负责。
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { DEMO_ID } from "../apps/web/src/demo-format"
import { validateDemoManifest, validateDemoRecording } from "../apps/web/src/demo-loader"

import { UV_TARGETS, UV_VERSION, verifyRelease, type BundledPython, type PythonWheelhouse, type ReleaseManifest, type UvProvisioner, type UvTarget } from "./release-manifest"
export { verifyRelease, type BundledPython, type PythonWheelhouse, type ReleaseManifest, type ReleaseAsset, type VerifyOptions, type UvProvisioner, type UvTarget } from "./release-manifest"
export type TargetPlatform = "darwin" | "linux" | "win32"
export type TargetArch = "arm64" | "x64"
export type BuildOptions = {
  outDir: string
  sourceRoot?: string
  bunNoticePath: string
  uvBinPath?: string
  uvNoticePath?: string
  targetPlatform?: TargetPlatform
  targetArch?: TargetArch
  bunBinPath?: string
  codexModulesDir?: string
  launcherExePath?: string
  buildLauncherExe?: boolean
  pythonArchivePath?: string
  pythonVersion?: string
  pythonNoticePath?: string
  wheelhouseDir?: string
  wheelhouseLockPath?: string
  extraDocs?: { src: string; rel: string }[]
  postAssembleHook?: (outDir: string) => void | Promise<void>
}
const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const manifestName = "release-manifest.json"
const FORBIDDEN_BASENAMES = new Set(["token.md", "credentials.json", "did.xlsx", "gf.xlsx", "test_datasets.xlsx"])
const FORBIDDEN_SEGMENTS = new Set([".git", "eval", "evals"])
const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
const safeRelative = (s: unknown): s is string => typeof s === "string" && s.length > 0 && !s.includes("\\") && !s.includes("\0") && !path.isAbsolute(s) && s.split("/").every((x) => x !== "" && x !== "." && x !== "..")

/** 裁剪 Windows Codex vendor 中不使用的重型副产物（codex-code-mode-host.exe / .pdb / voice 资源）。 */
export function shouldIncludeWindowsCodexVendorFile(relPosix: string): boolean {
  const lower = relPosix.toLowerCase().replace(/^\/+/, "")
  const segs = lower.split("/")
  const base = segs[segs.length - 1] ?? ""
  if (base === "codex-code-mode-host.exe" || base.endsWith(".pdb")) return false
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] === "voice") return false
  }
  return true
}

export function assertWindowsPeExecutable(filePath: string, expectedArch: TargetArch, label: string): void {
  const st = regular(filePath)
  if (st.size < 64) throw new Error(`Invalid PE executable (${label}): file too small`)
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const dos = Buffer.alloc(64)
    if (readSync(fd, dos, 0, 64, 0) !== 64 || dos[0] !== 0x4d || dos[1] !== 0x5a) {
      throw new Error(`Invalid PE executable (${label}): missing MZ header`)
    }
    const peOffset = dos.readUInt32LE(0x3c)
    if (peOffset < 0x40 || peOffset + 26 > st.size) {
      throw new Error(`Invalid PE executable (${label}): invalid PE header offset`)
    }
    const pe = Buffer.alloc(26)
    if (readSync(fd, pe, 0, 26, peOffset) !== 26 || pe.subarray(0, 4).toString("ascii") !== "PE\0\0") {
      throw new Error(`Invalid PE executable (${label}): missing PE signature`)
    }
    const machine = pe.readUInt16LE(4)
    const expectedMachine = expectedArch === "arm64" ? 0xaa64 : 0x8664
    if (machine !== expectedMachine) {
      throw new Error(`Invalid PE executable (${label}): expected machine 0x${expectedMachine.toString(16)}, got 0x${machine.toString(16)}`)
    }
    const optionalMagic = pe.readUInt16LE(24)
    if (optionalMagic !== 0x020b) {
      throw new Error(`Invalid PE executable (${label}): expected PE32+ (0x20b), got 0x${optionalMagic.toString(16)}`)
    }
  } finally {
    closeSync(fd)
  }
}

export function assertZipHasNoSymlinks(zipPath: string): void {
  const st = regular(zipPath)
  if (st.size < 22 || st.size > 0xffffffff) throw new Error(`Invalid ZIP archive size: ${zipPath}`)
  const fd = openSync(zipPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  const readAt = (offset: number, len: number) => {
    const buf = Buffer.alloc(len)
    let got = 0
    while (got < len) {
      const n = readSync(fd, buf, got, len - got, offset + got)
      if (!n) throw new Error(`Truncated ZIP archive: ${zipPath}`)
      got += n
    }
    return buf
  }
  try {
    const start = Math.max(0, st.size - 65557)
    const tail = readAt(start, st.size - start)
    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
        eocd = i
        break
      }
    }
    if (eocd < 0) throw new Error(`Missing ZIP end-of-central-directory: ${zipPath}`)
    const count = tail.readUInt16LE(eocd + 10)
    const centralSize = tail.readUInt32LE(eocd + 12)
    const centralOffset = tail.readUInt32LE(eocd + 16)
    if (centralOffset + centralSize !== start + eocd) throw new Error(`Invalid ZIP central directory bounds: ${zipPath}`)
    let pos = centralOffset
    for (let i = 0; i < count; i++) {
      const c = readAt(pos, 46)
      if (c.readUInt32LE(0) !== 0x02014b50) throw new Error(`Invalid ZIP central directory entry: ${zipPath}`)
      const nl = c.readUInt16LE(28), extra = c.readUInt16LE(30), comment = c.readUInt16LE(32)
      const name = readAt(pos + 46, nl).toString("utf8")
      const unixType = (c.readUInt32LE(38) >>> 16) & 0o170000
      if (unixType === 0o120000) throw new Error(`Symbolic link entry refused in ZIP (${zipPath}): ${name}`)
      if (name.includes("\0") || name.includes("\\") || name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.split("/").includes("..")) {
        throw new Error(`Unsafe entry path in ZIP (${zipPath}): ${name}`)
      }
      pos += 46 + nl + extra + comment
    }
  } finally {
    closeSync(fd)
  }
}

function assertDocClean(content: string, rel: string): void {
  if (/(?:^|[\s"'/\\=:])\.env(?:\.[A-Za-z0-9_-]+)?(?:$|[\s"'/:=,;\r\n])/im.test(content)) {
    throw new Error(`Release document must not reference standalone .env: ${rel}`)
  }
  if (/(?:^|[\s"'/\\=:])token\.md(?:$|[\s"'/:,;\r\n])/im.test(content)) {
    throw new Error(`Release document must not reference token.md: ${rel}`)
  }
  if (/\bsk-[A-Za-z0-9_-]{16,}/.test(content)) {
    throw new Error(`Release document contains secret-like token: ${rel}`)
  }
}

function regular(file: string) {
  if (!existsSync(file)) throw new Error(`Missing required asset: ${file}`)
  const st = lstatSync(file)
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(`Asset must be a regular file: ${file}`)
  return st
}
function walk(dir: string): string[] {
  if (!existsSync(dir) || !lstatSync(dir).isDirectory() || lstatSync(dir).isSymbolicLink()) throw new Error(`Missing or unsafe asset directory: ${dir}`)
  return readdirSync(dir).sort().flatMap((n) => {
    const f = path.join(dir, n), st = lstatSync(f)
    if (st.isSymbolicLink()) throw new Error(`Symbolic link asset refused: ${f}`)
    if (st.isDirectory()) return walk(f)
    if (!st.isFile()) throw new Error(`Unsupported asset type: ${f}`)
    return [f]
  })
}

/** 演示只发布显式清单和公开源绑定；返回已核同一字节，避免预检后重新读取的窗口。 */
export function collectDemoAssets(webDist: string, canonicalInputs: string): { rel: string; bytes: Buffer }[] {
  const dir = path.join(webDist, "demos", DEMO_ID), actual = walk(dir).map((f) => path.relative(dir, f).split(path.sep).join("/"))
  const read = (file: string, limit: number, expected?: { bytes: number; sha256: string }) => {
    const st = regular(file)
    if (st.size > limit || (expected && st.size !== expected.bytes)) throw new Error("Demo asset size limit or declaration mismatch")
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const before = fstatSync(fd); if (!before.isFile() || before.size !== st.size) throw new Error("Demo asset changed before read")
      const bytes = Buffer.alloc(st.size); let n = 0
      while (n < bytes.length) { const count = readSync(fd, bytes, n, bytes.length - n, n); if (!count) throw new Error("Demo asset truncated"); n += count }
      if (fstatSync(fd).size !== bytes.length || (expected && hash(bytes) !== expected.sha256)) throw new Error("Demo asset SHA/size mismatch")
      return bytes
    } finally { closeSync(fd) }
  }
  const manifestBytes = read(path.join(dir, "manifest.json"), 64 * 1024), manifest = validateDemoManifest(JSON.parse(manifestBytes.toString("utf8")))
  const recordingBytes = read(path.join(dir, "recording.json"), 8 * 1024 ** 2, manifest.recording), recording = validateDemoRecording(JSON.parse(recordingBytes.toString("utf8")))
  const expected = ["manifest.json", "recording.json", ...manifest.files.map((f) => f.path)].sort()
  if (JSON.stringify([...actual].sort()) !== JSON.stringify(expected)) throw new Error("Demo contains missing or undeclared assets")
  const inputs = new Map([["inputs/synthetic_panel_predictors.csv", 48], ["inputs/synthetic_panel_outcomes.csv", 50]])
  if (manifest.files.filter((f) => f.role === "input").length !== inputs.size) throw new Error("Demo must use exactly the two public CSV inputs")
  const assets = [{ rel: `apps/web/dist/demos/${DEMO_ID}/manifest.json`, bytes: manifestBytes }, { rel: `apps/web/dist/demos/${DEMO_ID}/recording.json`, bytes: recordingBytes }]
  for (const f of manifest.files) {
    const bytes = read(path.join(dir, f.path), 4 * 1024 ** 2, f)
    if (inputs.has(f.path)) {
      const source = read(path.join(canonicalInputs, path.basename(f.path)), 4 * 1024 ** 2)
      if (f.role !== "input" || f.rows !== inputs.get(f.path) || !bytes.equals(source)) throw new Error("Demo input differs from public canonical CSV")
    } else if (f.role === "input") throw new Error("Unexpected demo input")
    assets.push({ rel: `apps/web/dist/demos/${DEMO_ID}/${f.path}`, bytes })
  }
  for (const name of inputs.keys()) if (!manifest.files.some((f) => f.path === name)) throw new Error("Missing public demo input")
  const facts = recording.meta.facts
  if (facts.leftRows !== 48 || facts.rightRows !== 50 || facts.matchedRows !== 48 || facts.entityCount !== 8 || facts.years[0] !== 2015 || facts.years[1] !== 2020 || Math.abs(facts.feCoefficient - 2.5) > 1e-9) throw new Error("Demo facts disagree with the public synthetic baseline")
  const result = recording.events.some(({ ev }) => ev.type === "result.saved" && ev.result.summary.nobs === 48 && ev.result.summary.fixedEffects.includes("unit_id") && ev.result.summary.fixedEffects.includes("year") && ev.result.summary.terms.some((t) => t.name === "x" && typeof t.estimate === "number" && Math.abs(t.estimate - facts.feCoefficient) < 1e-9))
  const reproduced = recording.events.some(({ ev }) => ev.type === "delivery.created" && ev.delivery.reproduction?.status === "reproduced")
  if (!result || !reproduced) throw new Error("Demo lacks its recorded FE result or reproduced delivery")
  return assets
}

/** 构建输入由代码白名单选择；源树的 .env、工作区、测试、评测及其他缓存不参与复制。 */
export async function buildRelease(opts: BuildOptions): Promise<ReleaseManifest> {
  const root = realpathSync(opts.sourceRoot ?? sourceRoot), out = path.resolve(opts.outDir)
  const main = path.join(root, "apps/gateway/src/main.ts"), hook = path.join(root, "apps/gateway/hooks/delivery-gate.ts"), pretoolHook = path.join(root, "apps/gateway/hooks/pretool-guard.ts")
  regular(main); regular(hook); regular(pretoolHook); regular(path.join(root, "apps/web/dist/index.html")); regular(opts.bunNoticePath)
  const platform: TargetPlatform = opts.targetPlatform ?? (process.platform as TargetPlatform)
  const arch: TargetArch = opts.targetArch ?? (process.arch as TargetArch)
  if ((platform !== "darwin" && platform !== "linux" && platform !== "win32") || (arch !== "arm64" && arch !== "x64")) {
    throw new Error("Unsupported release platform or architecture")
  }
  const isWin = platform === "win32"
  const isCross = platform !== process.platform || arch !== process.arch
  if (isCross && !opts.bunBinPath) throw new Error("Cross-platform release build requires bunBinPath")
  const bunBinSrc = opts.bunBinPath ? realpathSync(opts.bunBinPath) : realpathSync(process.execPath)
  regular(bunBinSrc)
  if (isWin) assertWindowsPeExecutable(bunBinSrc, arch, "bun.exe")
  if ((opts.uvBinPath === undefined) !== (opts.uvNoticePath === undefined)) throw new Error("uv binary and notice inputs must be paired")
  let provisioner: UvProvisioner | undefined
  if (opts.uvBinPath !== undefined && opts.uvNoticePath !== undefined) {
    regular(opts.uvBinPath); if (regular(opts.uvNoticePath).size === 0) throw new Error("uv notice must not be empty")
    let target: UvTarget
    if (!isCross) {
      let version: string
      const probeEnv: NodeJS.ProcessEnv = process.platform === "win32"
        ? { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "C:\\Windows", SYSTEMDRIVE: process.env.SYSTEMDRIVE ?? "C:" }
        : { PATH: "/usr/bin:/bin" }
      try { version = execFileSync(opts.uvBinPath, ["--no-config", "--version"], { cwd: root, env: probeEnv, encoding: "utf8", timeout: 10000, maxBuffer: 4096, windowsHide: true }).trim() }
      catch { throw new Error("uv version probe failed") }
      const match = version.match(/^uv (\d+\.\d+\.\d+) \([^\n]* ([A-Za-z0-9_-]+)\)$/)
      if (!match || match[1] !== UV_VERSION) throw new Error(`uv version must be ${UV_VERSION}`)
      target = match[2] as UvTarget
      if (!Object.hasOwn(UV_TARGETS, target) || UV_TARGETS[target][0] !== platform || UV_TARGETS[target][1] !== arch) throw new Error("uv target does not match the build platform and architecture")
    } else if (isWin) {
      assertWindowsPeExecutable(opts.uvBinPath, arch, "uv.exe")
      target = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc"
    } else {
      throw new Error("Cross-platform uv probe is supported only for win32 targets")
    }
    provisioner = { kind: "uv", path: isWin ? "runtime/uv.exe" : "runtime/uv", version: UV_VERSION, target, notice: "licenses/uv-NOTICE.md" }
  }
  const cache = path.join(root, ".cache")
  if (!out.startsWith(cache + path.sep) || existsSync(out)) throw new Error("Output must be a new directory under the source .cache directory")
  let ancestor = path.dirname(out)
  while (ancestor !== root) { if (existsSync(ancestor) && lstatSync(ancestor).isSymbolicLink()) throw new Error("Unsafe output path") ; ancestor = path.dirname(ancestor) }
  const lock = readFileSync(path.join(root, "codex.lock"), "utf8")
  const codexVersion = lock.match(/^runtime=npm:@openai\/codex@([\d.]+)$/m)?.[1]
  if (!codexVersion) throw new Error("Missing pinned Codex version")
  const modules = opts.codexModulesDir ? realpathSync(opts.codexModulesDir) : path.join(root, ".cache/npm-codex/node_modules")
  const packageName = `@openai/codex-${platform}-${arch}`
  const codexPackage = path.join(modules, "@openai/codex"), nativePackage = path.join(modules, packageName)
  const pkg = JSON.parse(readFileSync(path.join(codexPackage, "package.json"), "utf8"))
  const native = JSON.parse(readFileSync(path.join(nativePackage, "package.json"), "utf8"))
  if (pkg.version !== codexVersion || native.version !== `${codexVersion}-${platform}-${arch}`) throw new Error("Installed Codex does not match codex.lock")
  const winTriple = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc"
  const codexRel = isWin
    ? `.cache/npm-codex/node_modules/${packageName}/vendor/${winTriple}/bin/codex.exe`
    : ".cache/npm-codex/node_modules/.bin/codex"
  if (isWin) {
    assertWindowsPeExecutable(path.join(nativePackage, "vendor", winTriple, "bin", "codex.exe"), arch, "codex.exe")
  }
  const shouldBuildLauncherExe = isWin && opts.launcherExePath === undefined && (opts.buildLauncherExe ?? true)
  const launcherEntry = path.join(root, "packages/launcher/src/cli.ts")
  if (isWin) {
    if (opts.launcherExePath !== undefined) {
      assertWindowsPeExecutable(opts.launcherExePath, arch, "Kausal.exe")
    } else if (shouldBuildLauncherExe) {
      regular(launcherEntry)
      if (arch !== "x64") throw new Error("Cross-compiling Kausal.exe supports only x64; provide launcherExePath for arm64")
    } else {
      throw new Error("Windows release requires launcherExePath or buildLauncherExe")
    }
  }
  const inputs: { src: string; rel: string; executable?: boolean }[] = []
  const add = (src: string, rel: string, executable = false) => { regular(src); if (!safeRelative(rel)) throw new Error("Unsafe asset path"); inputs.push({ src, rel, executable }) }
  const tree = (dir: string, rel: string, accept: (f: string) => boolean) => { for (const f of walk(dir)) if (accept(f)) add(f, path.posix.join(rel, path.relative(dir, f).split(path.sep).join("/")), !!(lstatSync(f).mode & 0o111)) }
  const webDist = path.join(root, "apps/web/dist"), demoAssets = collectDemoAssets(webDist, path.join(root, "engine/tests/fixtures"))
  tree(path.join(root, "engine/src"), "engine/src", (f) => f.endsWith(".py"))
  tree(path.join(root, "engine/python"), "engine/python", (f) => f.endsWith(".py") || f.endsWith("README.md"))
  tree(path.join(root, "skills"), "skills", (f) => path.basename(f) === "SKILL.md")
  tree(path.join(root, "config/extra-skills"), "config/extra-skills", (f) => path.basename(f) === "SKILL.md")
  tree(webDist, "apps/web/dist", (f) => !f.startsWith(path.join(webDist, "demos") + path.sep) && /\.(html|js|css|png|svg|ico|woff2?)$/i.test(f))
  const lowCarbonSampleRel = "demos/low-carbon-did-v1/inputs/低碳城市试点企业面板.csv"
  const lowCarbonSampleSrc = path.join(webDist, lowCarbonSampleRel)
  add(lowCarbonSampleSrc, `apps/web/dist/${lowCarbonSampleRel}`)
  for (const f of ["base-instructions.md", "compact-prompt.md", "model-catalog.template.json", "method-requirements.json", "statspai-catalog.json", "statspai-caveats.json", "method-self-check.py", "method-run.py", "portable-main.py", "portable-repro.py"]) add(path.join(root, "config", f), `config/${f}`)
  for (const f of ["requirements.lock", "pyproject.toml", "README.md"]) add(path.join(root, "engine", f), `engine/${f}`)
  add(path.join(root, "codex.lock"), "codex.lock")
  add(bunBinSrc, isWin ? "runtime/bun.exe" : "runtime/bun", true)
  add(path.join(codexPackage, "package.json"), ".cache/npm-codex/node_modules/@openai/codex/package.json")
  add(path.join(codexPackage, "bin/codex.js"), ".cache/npm-codex/node_modules/@openai/codex/bin/codex.js")
  add(path.join(nativePackage, "package.json"), `.cache/npm-codex/node_modules/${packageName}/package.json`)
  const nativeVendorDir = path.join(nativePackage, "vendor")
  tree(
    nativeVendorDir,
    `.cache/npm-codex/node_modules/${packageName}/vendor`,
    isWin ? (f) => shouldIncludeWindowsCodexVendorFile(path.relative(nativeVendorDir, f).split(path.sep).join("/")) : () => true,
  )
  add(path.join(root, "../LICENSE"), "LICENSE")
  const codexLicense = existsSync(path.join(root, "licenses/Codex-LICENSE")) ? path.join(root, "licenses/Codex-LICENSE") : path.join(root, "../codex/LICENSE")
  const codexNotice = existsSync(path.join(root, "licenses/Codex-NOTICE")) ? path.join(root, "licenses/Codex-NOTICE") : path.join(root, "../codex/NOTICE")
  add(codexLicense, "licenses/Codex-LICENSE")
  add(codexNotice, "licenses/Codex-NOTICE")
  add(path.join(root, "packages/model-adapter/NOTICE.md"), "licenses/model-adapter-NOTICE.md")
  add(realpathSync(path.join(root, "apps/gateway/node_modules/fflate/LICENSE")), "licenses/fflate-LICENSE")
  add(opts.bunNoticePath, "licenses/Bun-LICENSE.md")
  if (provisioner) { add(opts.uvBinPath!, provisioner.path, true); add(opts.uvNoticePath!, provisioner.notice) }
  if (isWin && opts.launcherExePath !== undefined) add(opts.launcherExePath, "Kausal.exe", true)
  let bundledPythonRel: string | undefined
  if (opts.pythonArchivePath !== undefined) {
    regular(opts.pythonArchivePath)
    if (opts.pythonArchivePath.toLowerCase().endsWith(".zip")) assertZipHasNoSymlinks(opts.pythonArchivePath)
    bundledPythonRel = isWin ? "runtime/python-3.12-win32-x64.zip" : `runtime/${path.basename(opts.pythonArchivePath)}`
    add(opts.pythonArchivePath, bundledPythonRel)
    const psfNotice = opts.pythonNoticePath ?? path.join(root, "licenses/PSF-Python-3.12-LICENSE.txt")
    if (regular(psfNotice).size === 0) throw new Error("PSF Python license notice must not be empty")
    add(psfNotice, "licenses/PSF-Python-LICENSE.txt")
  }
  let wheelCount = 0
  let wheelLockRel: string | undefined
  if (opts.wheelhouseDir !== undefined) {
    const wheels = walk(opts.wheelhouseDir).filter((f) => f.toLowerCase().endsWith(".whl"))
    if (wheels.length === 0) throw new Error("wheelhouseDir must contain at least one .whl file")
    for (const whl of wheels) {
      if (regular(whl).size === 0) throw new Error(`Wheel file must not be empty: ${whl}`)
      add(whl, `runtime/wheelhouse/${path.basename(whl)}`)
      wheelCount++
    }
    const candidateLock = opts.wheelhouseLockPath ?? (existsSync(path.join(opts.wheelhouseDir, "win-requirements.lock")) ? path.join(opts.wheelhouseDir, "win-requirements.lock") : undefined)
    if (candidateLock !== undefined) {
      if (regular(candidateLock).size === 0) throw new Error("Wheelhouse lock file must not be empty")
      wheelLockRel = "runtime/wheelhouse/win-requirements.lock"
      add(candidateLock, wheelLockRel)
    }
  } else if (opts.wheelhouseLockPath !== undefined) {
    throw new Error("wheelhouseLockPath requires wheelhouseDir")
  }
  for (const doc of opts.extraDocs ?? []) {
    regular(doc.src)
    if (!safeRelative(doc.rel)) throw new Error(`Unsafe doc path: ${doc.rel}`)
    assertDocClean(readFileSync(doc.src, "utf8"), doc.rel)
    add(doc.src, doc.rel)
  }
  // 在任何输出出现之前检查全部输入；不覆盖既有目录，也不读取任意环境配置。
  mkdirSync(out, { recursive: true })
  const executableRel = new Set<string>()
  for (const f of inputs) {
    const dest = path.join(out, f.rel); mkdirSync(path.dirname(dest), { recursive: true }); copyFileSync(f.src, dest); chmodSync(dest, f.executable ? 0o755 : 0o644)
    if (f.executable) executableRel.add(f.rel)
  }
  for (const f of demoAssets) { const dest = path.join(out, f.rel); mkdirSync(path.dirname(dest), { recursive: true }); writeFileSync(dest, f.bytes, { mode: 0o644 }) }
  const bundle = async (entry: string, dest: string) => {
    const result = await Bun.build({ entrypoints: [entry], target: "bun", format: "esm", packages: "bundle", minify: false, sourcemap: "none" })
    if (!result.success || result.outputs.length !== 1) throw new Error(`Bundle failed: ${result.logs.join("\n")}`)
    const full = path.join(out, dest); mkdirSync(path.dirname(full), { recursive: true }); writeFileSync(full, new Uint8Array(await result.outputs[0]!.arrayBuffer())); chmodSync(full, 0o644)
  }
  // rpc.ts 与 main.ts 都位于根目录下三层；实测的 ESM import.meta.dir 必须以搬移后的 bundle 目录为准。
  await bundle(main, "apps/gateway/src/main.js")
  await bundle(hook, "apps/gateway/hooks/delivery-gate.ts")
  await bundle(pretoolHook, "apps/gateway/hooks/pretool-guard.ts")
  await bundle(launcherEntry, "apps/launcher/cli.js")
  const executable = (rel: string, contents: string) => { const f = path.join(out, rel); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, contents); chmodSync(f, 0o755); executableRel.add(rel) }
  if (isWin) {
    if (shouldBuildLauncherExe) {
      const exeDest = path.join(out, "Kausal.exe")
      const launcherPkg = JSON.parse(readFileSync(path.join(root, "packages/launcher/package.json"), "utf8")) as { version?: string }
      const numericVer = (launcherPkg.version ?? "0.2.1").match(/^(\d+\.\d+\.\d+)/)?.[1] ?? "0.2.1"
      const winIcon = path.join(root, "apps/web/public/favicon.ico")
      const compileArgs = [
        "build",
        "--compile",
        "--target=bun-windows-x64-baseline",
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-bunfig",
        ...(process.platform === "win32"
          ? [
              "--windows-title=Kausal",
              "--windows-publisher=Kausal",
              "--windows-description=Kausal Local Empirical Research Workbench",
              `--windows-version=${numericVer}.0`,
              ...(existsSync(winIcon) ? [`--windows-icon=${winIcon}`] : []),
            ]
          : []),
        launcherEntry,
        "--outfile",
        exeDest,
      ]
      execFileSync(process.execPath, compileArgs, { cwd: root, encoding: "utf8", timeout: 120000 })
      chmodSync(exeDest, 0o755)
      executableRel.add("Kausal.exe")
      assertWindowsPeExecutable(exeDest, arch, "Kausal.exe")
    }
    executable(
      "start.bat",
      [
        "@echo off",
        "setlocal",
        "chcp 65001 >nul",
        'set "ROOT=%~dp0"',
        'if "%ROOT:~-1%"=="\\" set "ROOT=%ROOT:~0,-1%"',
        'if exist "%ROOT%\\Kausal.exe" goto :run_exe',
        '"%ROOT%\\runtime\\bun.exe" --no-env-file "%ROOT%\\apps\\launcher\\cli.js" %*',
        "goto :check_exit",
        ":run_exe",
        '"%ROOT%\\Kausal.exe" %*',
        ":check_exit",
        'set "RC=%errorlevel%"',
        'if not "%RC%"=="0" goto :failed',
        "exit /b 0",
        ":failed",
        "echo.",
        "echo [Kausal] 启动异常退出（错误码 %RC%），请查看上方提示。",
        'if not "%KAUSAL_NO_PAUSE%"=="1" pause',
        "exit /b %RC%",
        "",
      ].join("\r\n"),
    )
    executable("start.ps1", '$ErrorActionPreference = "Stop"\r\n$Root = Split-Path -Parent $MyInvocation.MyCommand.Path\r\nif (Test-Path (Join-Path $Root "Kausal.exe")) { & (Join-Path $Root "Kausal.exe") @args } else { & (Join-Path $Root "runtime\\bun.exe") --no-env-file (Join-Path $Root "apps\\launcher\\cli.js") @args }\r\nexit $LASTEXITCODE\r\n')
  } else {
    executable("start.sh", '#!/bin/sh\nset -eu\nroot=$(CDPATH= cd "$(dirname "$0")" && pwd)\nexec "$root/runtime/bun" --no-env-file "$root/apps/gateway/src/main.js" "$@"\n')
    executable(".cache/npm-codex/node_modules/.bin/codex", '#!/bin/sh\nset -eu\nroot=$(CDPATH= cd "$(dirname "$0")/../../../.." && pwd)\nexec "$root/runtime/bun" --no-env-file "$root/.cache/npm-codex/node_modules/@openai/codex/bin/codex.js" "$@"\n')
  }
  const licenseReadme = opts.pythonArchivePath !== undefined
    ? "本目录保存构建输入对应的产品、Codex、Bun、Python（PSF-2.0）、模型适配来源和fflate许可/声明，以及显式提供时的uv许可。Codex平台vendor中保留其附带资源与许可；runtime/wheelhouse/包含随包分发的离线Python依赖轮子包。此本地开发产物不构成完整公开分发许可审计，发布前须核对所分发二进制及全部第三方义务。\n"
    : "本目录保存构建输入对应的产品、Codex、Bun、模型适配来源和fflate许可/声明，以及显式提供时的uv许可。Codex平台vendor中保留其附带资源与许可。Python环境尚未分发。此本地开发产物不构成完整公开分发许可审计，发布前须核对所分发二进制及全部第三方义务。\n"
  writeFileSync(path.join(out, "licenses/README.md"), licenseReadme)
  if (opts.postAssembleHook) await opts.postAssembleHook(out)
  const files = walk(out).map((f) => {
    const rel = path.relative(out, f).split(path.sep).join("/")
    const b = readFileSync(f)
    const mode = process.platform === "win32" ? (executableRel.has(rel) ? 0o755 : 0o644) : (lstatSync(f).mode & 0o777)
    return { path: rel, size: b.length, sha256: hash(b), mode }
  }).sort((a, b) => a.path.localeCompare(b.path))
  if (files.length > 4096) throw new Error(`Release file count (${files.length}) exceeds 4096 limit`)
  for (const f of files) {
    const segs = f.path.split("/")
    const base = segs[segs.length - 1]!.toLowerCase()
    if (base === ".env" || base.startsWith(".env.") || FORBIDDEN_BASENAMES.has(base) || segs.some((s) => FORBIDDEN_SEGMENTS.has(s.toLowerCase()))) {
      throw new Error(`Forbidden file detected in release output: ${f.path}`)
    }
    if (segs[0] === ".cache" && segs[1] !== "npm-codex") {
      throw new Error(`Unexpected .cache directory in release output: ${f.path}`)
    }
  }
  const requirements = "engine/requirements.lock"
  const bundledPython: BundledPython | undefined = bundledPythonRel
    ? { path: bundledPythonRel, sha256: files.find((f) => f.path === bundledPythonRel)!.sha256, ...(opts.pythonVersion ? { version: opts.pythonVersion } : {}) }
    : undefined
  const wheelhouse: PythonWheelhouse | undefined = wheelCount > 0
    ? { dir: "runtime/wheelhouse", count: wheelCount, ...(wheelLockRel ? { lockPath: wheelLockRel, lockSha256: files.find((f) => f.path === wheelLockRel)!.sha256 } : {}) }
    : undefined
  const manifest: ReleaseManifest = {
    schema: "killstata_release",
    version: 1,
    platform,
    arch,
    entrypoint: "apps/gateway/src/main.js",
    bun: { path: isWin ? "runtime/bun.exe" : "runtime/bun", version: Bun.version },
    codex: { path: codexRel, version: codexVersion, platformPackage: packageName },
    python: {
      status: "bootstrap_required",
      requestedVersion: "3.12",
      requirements,
      requirementsSha256: hash(readFileSync(path.join(out, requirements))),
      ...(provisioner ? { provisioner } : {}),
      ...(bundledPython ? { bundledPython } : {}),
      ...(wheelhouse ? { wheelhouse } : {}),
    },
    files,
  }
  writeFileSync(path.join(out, manifestName), JSON.stringify(manifest, null, 2) + "\n")
  await verifyRelease(out)
  return manifest
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2)
  try {
    if (command === "verify" && args.length === 1) console.log(JSON.stringify(await verifyRelease(args[0]!)))
    else if (command === "build" && (args.length === 4 || (args.length === 8 && args[4] === "--uv-bin" && args[6] === "--uv-notice")) && args[0] === "--out" && args[2] === "--bun-notice") console.log(JSON.stringify(await buildRelease({ outDir: args[1]!, bunNoticePath: args[3]!, ...(args.length === 8 ? { uvBinPath: args[5]!, uvNoticePath: args[7]! } : {}) })))
    else throw new Error("Usage: bun scripts/release.ts build --out .cache/releases/<new-directory> --bun-notice <official-Bun-LICENSE.md> [--uv-bin <uv> --uv-notice <uv-NOTICE.md>] | verify <release-directory>")
  } catch (e) { console.error((e as Error).message); process.exit(1) }
}
