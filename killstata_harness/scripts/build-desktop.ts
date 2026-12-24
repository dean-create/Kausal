// 轻量原生桌面版（Tauri 2）资源装配与打包脚本。
// 与旧版离线巨包的核心区别：不捆绑 300MB+ Python 压缩包与 79 个离线 wheel，
// 仅装配前端 dist、Gateway/Hook 打包产物、engine 源码、skills、config、bun、uv 与 Codex CLI；
// Python 与计量依赖改由桌面应用按需在后台双层复用/隔离安装。
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export function shouldIncludeDesktopCodexVendorFile(relPosix: string): boolean {
  const lower = relPosix.toLowerCase().replace(/^\/+/, "")
  const segs = lower.split("/")
  const base = segs[segs.length - 1] ?? ""
  if (base === "codex-code-mode-host" || base === "codex-code-mode-host.exe" || base.endsWith(".pdb")) {
    return false
  }
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] === "voice") return false
  }
  return true
}

const HARNESS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const DEFAULT_STAGE_DIR = path.join(HARNESS_ROOT, "apps/desktop/src-tauri/resources")
const TAURI_DIR = path.join(HARNESS_ROOT, "apps/desktop/src-tauri")

const FORBIDDEN_BASENAMES = new Set(["token.md", ".env", "credentials.json", "did.xlsx", "gf.xlsx", "test_datasets.xlsx"])
const FORBIDDEN_DIRS = new Set([".git", "__pycache__", ".pytest_cache", "eval", "evals", "node_modules"])

export type StageDesktopOptions = {
  sourceRoot?: string
  outDir?: string
  targetPlatform?: "darwin" | "win32" | "linux"
  targetArch?: "arm64" | "x64"
  bunBinPath?: string
  uvBinPath?: string
  codexModulesDir?: string
  strictBins?: boolean
}

export type StageDesktopResult = {
  outDir: string
  fileCount: number
  totalBytes: number
  bundledBun: boolean
  bundledUv: boolean
  bundledCodex: boolean
}

function walkFiles(dir: string, accept: (abs: string, relPosix: string) => boolean, base = dir): { abs: string; rel: string; executable: boolean }[] {
  if (!existsSync(dir)) return []
  const out: { abs: string; rel: string; executable: boolean }[] = []
  for (const name of readdirSync(dir).sort()) {
    if (FORBIDDEN_BASENAMES.has(name) || FORBIDDEN_DIRS.has(name)) continue
    const abs = path.join(dir, name)
    const st = lstatSync(abs)
    if (st.isSymbolicLink()) continue
    const rel = path.relative(base, abs).split(path.sep).join("/")
    if (st.isDirectory()) {
      out.push(...walkFiles(abs, accept, base))
    } else if (st.isFile() && accept(abs, rel)) {
      out.push({ abs, rel, executable: Boolean(st.mode & 0o111) })
    }
  }
  return out
}

function findOnPath(cmd: string): string | undefined {
  const pathEnv = process.env.PATH ?? ""
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""]
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const full = path.join(dir, `${cmd}${ext}`)
      if (existsSync(full) && statSync(full).isFile()) return full
    }
  }
  return undefined
}

async function bundleTsFile(entry: string, dest: string): Promise<void> {
  const result = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    format: "esm",
    packages: "bundle",
    minify: false,
    sourcemap: "none",
  })
  if (!result.success || result.outputs.length !== 1) {
    throw new Error(`Bun.build 失败（${entry}）：${result.logs.join("\n")}`)
  }
  mkdirSync(path.dirname(dest), { recursive: true })
  writeFileSync(dest, new Uint8Array(await result.outputs[0]!.arrayBuffer()), { mode: 0o644 })
}

function copyAsset(src: string, dest: string, executable = false): void {
  mkdirSync(path.dirname(dest), { recursive: true })
  copyFileSync(src, dest)
  if (process.platform !== "win32") {
    chmodSync(dest, executable ? 0o755 : 0o644)
  }
}

function cleanStageDir(outDir: string): void {
  mkdirSync(outDir, { recursive: true })
  for (const entry of readdirSync(outDir)) {
    if (entry === ".gitkeep") continue
    rmSync(path.join(outDir, entry), { recursive: true, force: true })
  }
}

function measureDir(dir: string): { fileCount: number; totalBytes: number } {
  let fileCount = 0
  let totalBytes = 0
  for (const name of readdirSync(dir)) {
    if (name === ".gitkeep") continue
    const abs = path.join(dir, name)
    const st = lstatSync(abs)
    if (st.isDirectory()) {
      const sub = measureDir(abs)
      fileCount += sub.fileCount
      totalBytes += sub.totalBytes
    } else if (st.isFile()) {
      fileCount++
      totalBytes += st.size
    }
  }
  return { fileCount, totalBytes }
}

export async function stageDesktopRuntime(opts: StageDesktopOptions = {}): Promise<StageDesktopResult> {
  const root = realpathSync(opts.sourceRoot ?? HARNESS_ROOT)
  const outDir = path.resolve(opts.outDir ?? DEFAULT_STAGE_DIR)
  const platform = opts.targetPlatform ?? (process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux")
  const arch = opts.targetArch ?? (process.arch === "arm64" ? "arm64" : "x64")
  const isWin = platform === "win32"

  const webDist = path.join(root, "apps/web/dist")
  if (!existsSync(path.join(webDist, "index.html"))) {
    throw new Error("缺少前端构建产物 apps/web/dist/index.html，请先运行 bun run build:web。")
  }

  cleanStageDir(outDir)

  // 1. 打包 Gateway 与 Hooks（保持三层目录结构，确保 import.meta.dir 定位根路径一致）
  await bundleTsFile(path.join(root, "apps/gateway/src/main.ts"), path.join(outDir, "apps/gateway/src/main.js"))
  await bundleTsFile(path.join(root, "apps/gateway/hooks/delivery-gate.ts"), path.join(outDir, "apps/gateway/hooks/delivery-gate.ts"))
  await bundleTsFile(path.join(root, "apps/gateway/hooks/pretool-guard.ts"), path.join(outDir, "apps/gateway/hooks/pretool-guard.ts"))

  // 2. 复制前端静态产物
  for (const f of walkFiles(webDist, (_abs, rel) => !rel.endsWith(".map"))) {
    copyAsset(f.abs, path.join(outDir, "apps/web/dist", f.rel), false)
  }

  // 3. 复制计量引擎源码与锁文件（严禁包含离线 wheel 与 300MB Python 压缩包）
  for (const f of walkFiles(path.join(root, "engine/src"), (_abs, rel) => rel.endsWith(".py"))) {
    copyAsset(f.abs, path.join(outDir, "engine/src", f.rel), false)
  }
  for (const f of walkFiles(path.join(root, "engine/python"), (_abs, rel) => rel.endsWith(".py") || rel.endsWith("README.md"))) {
    copyAsset(f.abs, path.join(outDir, "engine/python", f.rel), false)
  }
  for (const file of ["requirements.lock", "pyproject.toml", "README.md"]) {
    const src = path.join(root, "engine", file)
    if (existsSync(src)) copyAsset(src, path.join(outDir, "engine", file), false)
  }

  // 4. 复制产品 Skills 与配置文件
  for (const f of walkFiles(path.join(root, "skills"), (abs) => path.basename(abs) === "SKILL.md")) {
    copyAsset(f.abs, path.join(outDir, "skills", f.rel), false)
  }
  const extraSkills = path.join(root, "config/extra-skills")
  if (existsSync(extraSkills)) {
    for (const f of walkFiles(extraSkills, (abs) => path.basename(abs) === "SKILL.md")) {
      copyAsset(f.abs, path.join(outDir, "config/extra-skills", f.rel), false)
    }
  }
  for (const file of [
    "base-instructions.md",
    "compact-prompt.md",
    "model-catalog.template.json",
    "method-requirements.json",
    "statspai-catalog.json",
    "statspai-caveats.json",
    "method-self-check.py",
    "method-run.py",
    "portable-main.py",
    "portable-repro.py",
  ]) {
    const src = path.join(root, "config", file)
    if (existsSync(src)) copyAsset(src, path.join(outDir, "config", file), false)
  }

  const codexLock = path.join(root, "codex.lock")
  if (existsSync(codexLock)) copyAsset(codexLock, path.join(outDir, "codex.lock"), false)

  // 5. 复制开源许可证
  const rootLicense = path.join(root, "../LICENSE")
  if (existsSync(rootLicense)) copyAsset(rootLicense, path.join(outDir, "LICENSE"), false)
  const licensesDir = path.join(root, "licenses")
  if (existsSync(licensesDir)) {
    for (const f of walkFiles(licensesDir, () => true)) {
      copyAsset(f.abs, path.join(outDir, "licenses", f.rel), false)
    }
  }

  // 6. 装配轻量二进制：bun + uv + Codex CLI
  let bundledBun = false
  const bunSrc = opts.bunBinPath ?? process.execPath
  if (bunSrc && existsSync(bunSrc)) {
    copyAsset(realpathSync(bunSrc), path.join(outDir, "runtime", isWin ? "bun.exe" : "bun"), true)
    bundledBun = true
  } else if (opts.strictBins) {
    throw new Error("缺少 bun 可执行文件，无法装配桌面运行时。")
  }

  let bundledUv = false
  const uvSrc = opts.uvBinPath ?? findOnPath("uv")
  if (uvSrc && existsSync(uvSrc)) {
    copyAsset(realpathSync(uvSrc), path.join(outDir, "runtime", isWin ? "uv.exe" : "uv"), true)
    bundledUv = true
  } else if (opts.strictBins) {
    throw new Error("缺少 uv 可执行文件，请先安装 uv 或传入 --uv-bin。")
  }

  let bundledCodex = false
  const codexModules = opts.codexModulesDir ?? path.join(root, ".cache/npm-codex/node_modules")
  const codexPkgDir = path.join(codexModules, "@openai/codex")
  const nativePkgName = `@openai/codex-${platform}-${arch}`
  const nativePkgDir = path.join(codexModules, nativePkgName)
  if (existsSync(codexPkgDir) && existsSync(nativePkgDir)) {
    for (const file of ["package.json", "bin/codex.js"]) {
      const src = path.join(codexPkgDir, file)
      if (existsSync(src)) copyAsset(src, path.join(outDir, ".cache/npm-codex/node_modules/@openai/codex", file), file.endsWith(".js"))
    }
    const nativePkgJson = path.join(nativePkgDir, "package.json")
    if (existsSync(nativePkgJson)) {
      copyAsset(nativePkgJson, path.join(outDir, ".cache/npm-codex/node_modules", nativePkgName, "package.json"), false)
    }
    const vendorDir = path.join(nativePkgDir, "vendor")
    for (const f of walkFiles(vendorDir, (_abs, rel) => shouldIncludeDesktopCodexVendorFile(rel))) {
      copyAsset(f.abs, path.join(outDir, ".cache/npm-codex/node_modules", nativePkgName, "vendor", f.rel), f.executable)
    }
    if (!isWin) {
      // 写入不依赖宿主 Node.js 的 POSIX 包装脚本，始终调用随包分发的 runtime/bun 运行 codex.js
      const binCodexDest = path.join(outDir, ".cache/npm-codex/node_modules/.bin/codex")
      mkdirSync(path.dirname(binCodexDest), { recursive: true })
      const wrapper = [
        "#!/bin/sh",
        "set -eu",
        'SELF_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
        'RUNTIME_ROOT="$(CDPATH= cd -- "$SELF_DIR/../../../.." && pwd)"',
        'BUN_BIN="$RUNTIME_ROOT/runtime/bun"',
        'if [ ! -x "$BUN_BIN" ]; then BUN_BIN="bun"; fi',
        'exec "$BUN_BIN" --no-env-file "$RUNTIME_ROOT/.cache/npm-codex/node_modules/@openai/codex/bin/codex.js" "$@"',
        "",
      ].join("\n")
      writeFileSync(binCodexDest, wrapper, { mode: 0o755 })
      chmodSync(binCodexDest, 0o755)
    }
    bundledCodex = true
  } else if (opts.strictBins) {
    throw new Error(`缺少锁定版 Codex 运行时（${nativePkgDir}），请先运行 bun scripts/setup.ts codex。`)
  }

  const launcherPkg = JSON.parse(readFileSync(path.join(root, "packages/launcher/package.json"), "utf8")) as { version?: string }
  const stats = measureDir(outDir)
  writeFileSync(
    path.join(outDir, "desktop-runtime-manifest.json"),
    JSON.stringify(
      {
        schema: "kausal_desktop_runtime",
        version: 1,
        appVersion: launcherPkg.version ?? "0.2.19",
        platform,
        arch,
        pythonStrategy: "on_demand_two_layer_reuse",
        bundledBun,
        bundledUv,
        bundledCodex,
        fileCount: stats.fileCount,
        totalBytes: stats.totalBytes,
      },
      null,
      2,
    ),
    { mode: 0o644 },
  )

  return { outDir, ...stats, bundledBun, bundledUv, bundledCodex }
}

function parseCliArgs(argv: string[]) {
  const opts: StageDesktopOptions & { build: boolean; clean: boolean; bundles?: string } = {
    build: false,
    clean: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--build") opts.build = true
    else if (arg === "--clean") opts.clean = true
    else if (arg === "--strict-bins") opts.strictBins = true
    else if (arg === "--out-dir" && argv[i + 1]) opts.outDir = argv[++i]
    else if (arg === "--bun-bin" && argv[i + 1]) opts.bunBinPath = argv[++i]
    else if (arg === "--uv-bin" && argv[i + 1]) opts.uvBinPath = argv[++i]
    else if (arg === "--codex-modules" && argv[i + 1]) opts.codexModulesDir = argv[++i]
    else if (arg === "--bundles" && argv[i + 1]) opts.bundles = argv[++i]
  }
  return opts
}

if (import.meta.main) {
  const args = parseCliArgs(process.argv.slice(2))
  if (args.clean) {
    cleanStageDir(args.outDir ?? DEFAULT_STAGE_DIR)
    console.log("已清理桌面端暂存资源目录。")
    process.exit(0)
  }

  const res = await stageDesktopRuntime(args)
  const mb = (res.totalBytes / (1024 * 1024)).toFixed(1)
  console.log(
    `[desktop] 资源装配完成：${res.fileCount} 个文件，共 ${mb} MB（bun=${res.bundledBun}, uv=${res.bundledUv}, codex=${res.bundledCodex}）→ ${res.outDir}`,
  )

  if (args.build) {
    const tauriArgs = ["tauri", "build"]
    if (args.bundles) tauriArgs.push("--bundles", args.bundles)
    const run = spawnSync("cargo", tauriArgs, {
      cwd: TAURI_DIR,
      stdio: "inherit",
      windowsHide: process.platform === "win32",
    })
    if (run.status !== 0) {
      // 回退检测固定版本 bunx @tauri-apps/cli@2.13.1
      execFileSync(process.execPath, ["x", "@tauri-apps/cli@2.13.1", "build", ...(args.bundles ? ["--bundles", args.bundles] : [])], {
        cwd: path.join(HARNESS_ROOT, "apps/desktop"),
        stdio: "inherit",
      })
    }
  }
}
