import { randomUUID } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  findForbiddenZipEntries,
  inspectZipEntries,
  KSH_ROOT,
  PYTHON_BIN,
  REAL_HOME,
  runCmd,
  sha256File,
} from "./_sandbox"
import type { IsolatedSandbox } from "./_sandbox"

export type RunIsolatedPythonOptions = {
  cwd?: string
  args?: string[]
  env?: Record<string, string | undefined>
  extraPythonPath?: string[]
  offlineNetGuard?: boolean
  timeoutMs?: number
  isFile?: boolean
}

export type IsolatedPythonResult = {
  exitCode: number
  stdout: string
  stderr: string
  durationMs: number
  scriptPath: string
}

export type ReplayFileComparison = {
  path: string
  expectedSha256: string | null
  actualSha256: string | null
  matched: boolean
}

export type PackageZipReplayResult = {
  exitCode: number
  stdout: string
  stderr: string
  durationMs: number
  workDir: string
  mode: "portable_reproduce" | "delivery_bundle"
  manifest: Record<string, any> | null
  fileComparisons: ReplayFileComparison[]
}

const MAX_FONTLIST_BYTES = 5 * 1024 * 1024
const FONTLIST_NAME_RE = /^fontlist-[a-zA-Z0-9._-]+\.json$/

let fallbackMplCacheDir: string | null = null
let fallbackMplInitPromise: Promise<string | null> | null = null
let fallbackExitHookRegistered = false

function resolvePythonBin(): string {
  return existsSync(PYTHON_BIN) ? PYTHON_BIN : "python3"
}

function copySafeFontLists(srcDir: string, dstDir: string): number {
  if (!existsSync(srcDir)) return 0
  let dirStat
  try {
    dirStat = lstatSync(srcDir)
  } catch {
    return 0
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 0

  let copied = 0
  for (const entry of readdirSync(srcDir)) {
    if (!FONTLIST_NAME_RE.test(entry)) continue
    const srcPath = path.join(srcDir, entry)
    try {
      const st = lstatSync(srcPath)
      if (st.isSymbolicLink() || !st.isFile()) continue
      if (st.size <= 0 || st.size > MAX_FONTLIST_BYTES) continue
      copyFileSync(srcPath, path.join(dstDir, entry))
      copied++
    } catch {
      // Ignore unreadable or transient host cache entries
    }
  }
  return copied
}

function hasFontList(dir: string): boolean {
  if (!existsSync(dir)) return false
  try {
    return readdirSync(dir).some((entry) => FONTLIST_NAME_RE.test(entry))
  } catch {
    return false
  }
}

async function ensureFallbackMplCache(
  sandboxEnv: Record<string, string | undefined>,
): Promise<string | null> {
  if (fallbackMplCacheDir && hasFontList(fallbackMplCacheDir)) {
    return fallbackMplCacheDir
  }
  if (!fallbackMplInitPromise) {
    fallbackMplInitPromise = (async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "kausal-e2e-mpl-"))
      if (!fallbackExitHookRegistered) {
        fallbackExitHookRegistered = true
        process.once("exit", () => {
          if (fallbackMplCacheDir && existsSync(fallbackMplCacheDir)) {
            try {
              rmSync(fallbackMplCacheDir, { recursive: true, force: true })
            } catch {
              // Best-effort process exit cleanup
            }
          }
        })
      }
      fallbackMplCacheDir = dir
      const res = await runCmd(
        [resolvePythonBin(), "-c", "import matplotlib.font_manager"],
        {
          env: {
            ...sandboxEnv,
            MPLCONFIGDIR: dir,
            MPLBACKEND: "Agg",
            PYTHONDONTWRITEBYTECODE: "1",
          },
          timeoutMs: 180_000,
        },
      )
      if (res.exitCode !== 0 || !hasFontList(dir)) {
        return null
      }
      return dir
    })()
  }
  return fallbackMplInitPromise
}

export async function seedWarmMatplotlibFontCache(
  mplDir: string,
  sandboxEnv: Record<string, string | undefined> = {},
): Promise<void> {
  if (hasFontList(mplDir)) return

  const hostCandidates = [
    path.join(REAL_HOME, ".matplotlib"),
    path.join(REAL_HOME, ".cache", "matplotlib"),
  ]
  for (const candidate of hostCandidates) {
    if (copySafeFontLists(candidate, mplDir) > 0) {
      return
    }
  }

  const warmDir = await ensureFallbackMplCache(sandboxEnv)
  if (warmDir) {
    copySafeFontLists(warmDir, mplDir)
  }
}

export async function runIsolatedPython(
  sandbox: IsolatedSandbox,
  scriptBodyOrPath: string,
  opts: RunIsolatedPythonOptions = {},
): Promise<IsolatedPythonResult> {
  const engineSrc = path.join(KSH_ROOT, "engine/src")
  const mplDir = path.join(sandbox.tmpDir, "mplconfig")
  const xdgCacheDir = path.join(sandbox.tmpDir, "xdg_cache")
  const numbaCacheDir = path.join(sandbox.tmpDir, "numba_cache")
  mkdirSync(mplDir, { recursive: true })
  mkdirSync(xdgCacheDir, { recursive: true })
  mkdirSync(numbaCacheDir, { recursive: true })
  await seedWarmMatplotlibFontCache(mplDir, sandbox.env)

  const isExistingFile =
    opts.isFile === true ||
    (!scriptBodyOrPath.includes("\n") &&
      scriptBodyOrPath.endsWith(".py") &&
      existsSync(scriptBodyOrPath))

  let scriptPath: string
  if (isExistingFile) {
    scriptPath = path.resolve(scriptBodyOrPath)
  } else {
    const scriptsDir = path.join(sandbox.tmpDir, "py_scripts")
    mkdirSync(scriptsDir, { recursive: true })
    scriptPath = path.join(scriptsDir, `run_${randomUUID().slice(0, 8)}.py`)
    writeFileSync(scriptPath, scriptBodyOrPath, "utf8")
  }

  const pyPathParts = [engineSrc, ...(opts.extraPythonPath ?? [])]
  const env: Record<string, string | undefined> = {
    ...sandbox.env,
    PYTHONPATH: pyPathParts.join(path.delimiter),
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUNBUFFERED: "1",
    MPLCONFIGDIR: mplDir,
    MPLBACKEND: "Agg",
    XDG_CACHE_HOME: xdgCacheDir,
    NUMBA_CACHE_DIR: numbaCacheDir,
    OMP_NUM_THREADS: "1",
    OPENBLAS_NUM_THREADS: "1",
    MKL_NUM_THREADS: "1",
    NUMEXPR_NUM_THREADS: "1",
  }

  if (opts.offlineNetGuard !== false) {
    env.HTTP_PROXY = "http://127.0.0.1:9"
    env.HTTPS_PROXY = "http://127.0.0.1:9"
    env.ALL_PROXY = "http://127.0.0.1:9"
    env.http_proxy = "http://127.0.0.1:9"
    env.https_proxy = "http://127.0.0.1:9"
    env.all_proxy = "http://127.0.0.1:9"
    env.NO_PROXY = ""
    env.no_proxy = ""
  }

  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete env[k]
      else env[k] = v
    }
  }

  const startedAt = Date.now()
  const res = await runCmd(
    [resolvePythonBin(), scriptPath, ...(opts.args ?? [])],
    {
      cwd: opts.cwd ?? sandbox.tmpDir,
      env,
      timeoutMs: opts.timeoutMs ?? 60_000,
    },
  )
  return {
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    durationMs: Date.now() - startedAt,
    scriptPath,
  }
}

export async function runIsolatedPythonJson<T = any>(
  sandbox: IsolatedSandbox,
  scriptBodyOrPath: string,
  opts: RunIsolatedPythonOptions = {},
): Promise<T> {
  const res = await runIsolatedPython(sandbox, scriptBodyOrPath, opts)
  if (res.exitCode !== 0) {
    throw new Error(
      `Isolated Python failed (exit=${res.exitCode}, script=${res.scriptPath}):\nstderr:\n${res.stderr}\nstdout:\n${res.stdout}`,
    )
  }
  try {
    return JSON.parse(res.stdout) as T
  } catch (err) {
    throw new Error(
      `Failed to parse JSON from isolated Python stdout: ${String(err)}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    )
  }
}

export async function replayPackageZipOffline(
  sandbox: IsolatedSandbox,
  zipPath: string,
  opts: {
    entrypoint?: string
    timeoutMs?: number
  } = {},
): Promise<PackageZipReplayResult> {
  if (!existsSync(zipPath)) {
    throw new Error(`replayPackageZipOffline: ZIP not found: ${zipPath}`)
  }

  const entries = await inspectZipEntries(zipPath)
  const forbidden = findForbiddenZipEntries(entries)
  if (forbidden.length > 0) {
    throw new Error(
      `Unsafe ZIP entries in ${zipPath}: ${forbidden.map((f) => `${f.filename}(${f.reason})`).join(", ")}`,
    )
  }

  const workDir = mkdtempSync(path.join(sandbox.tmpDir, "repro-zip-"))
  const extractScript = `
import os, sys, zipfile
from pathlib import Path

zip_path, dest_dir = sys.argv[1], sys.argv[2]
dest = Path(dest_dir).resolve()
with zipfile.ZipFile(zip_path, "r") as zf:
    for info in zf.infolist():
        if info.is_dir():
            continue
        target = (dest / info.filename).resolve()
        if target != dest and dest not in target.parents:
            raise RuntimeError(f"Unsafe zip member path: {info.filename}")
        target.parent.mkdir(parents=True, exist_ok=True)
        with zf.open(info, "r") as src, open(target, "wb") as dst:
            dst.write(src.read())
`
  const extractRes = await runIsolatedPython(sandbox, extractScript, {
    args: [zipPath, workDir],
    offlineNetGuard: true,
    timeoutMs: 30_000,
  })
  if (extractRes.exitCode !== 0) {
    throw new Error(
      `Failed to extract ${zipPath}: ${extractRes.stderr || extractRes.stdout}`,
    )
  }

  const manifestPath = path.join(workDir, "manifest.json")
  let manifest: Record<string, any> | null = null
  if (existsSync(manifestPath)) {
    manifest = JSON.parse(await Bun.file(manifestPath).text()) as Record<string, any>
  }

  const reproducePy = path.join(workDir, "reproduce.py")
  if (existsSync(reproducePy) && !opts.entrypoint) {
    const outDir = path.join(workDir, "repro_out")
    const absZip = path.resolve(zipPath)
    const hasZipMain = entries.some((e) => e.filename === "__main__.py")
    const startedAt = Date.now()
    const res = hasZipMain
      ? await runCmd([resolvePythonBin(), absZip, "--output", outDir], {
          cwd: workDir,
          env: {
            ...sandbox.env,
            PYTHONDONTWRITEBYTECODE: "1",
            PYTHONUNBUFFERED: "1",
            HTTP_PROXY: "http://127.0.0.1:9",
            HTTPS_PROXY: "http://127.0.0.1:9",
            ALL_PROXY: "http://127.0.0.1:9",
            http_proxy: "http://127.0.0.1:9",
            https_proxy: "http://127.0.0.1:9",
            all_proxy: "http://127.0.0.1:9",
            NO_PROXY: "",
            no_proxy: "",
          },
          timeoutMs: opts.timeoutMs ?? 90_000,
        })
      : await runIsolatedPython(
          sandbox,
          [
            "import sys",
            `sys.path.insert(0, ${JSON.stringify(workDir)})`,
            "from reproduce import main",
            `raise SystemExit(main(["--output", ${JSON.stringify(outDir)}], archive_path=${JSON.stringify(absZip)}))`,
          ].join("\n"),
          {
            cwd: workDir,
            offlineNetGuard: true,
            timeoutMs: opts.timeoutMs ?? 90_000,
          },
        )
    const durationMs =
      "durationMs" in res && typeof res.durationMs === "number"
        ? res.durationMs
        : Date.now() - startedAt

    const wsId = String(manifest?.workspaceId ?? manifest?.run?.workspaceId ?? "")
    const runId = String(manifest?.run?.runId ?? "")
    const v3OutputsDir = wsId ? path.join(outDir, "workspace", wsId, "outputs") : ""
    const v2OutputsDir =
      wsId && runId ? path.join(outDir, "workspace", wsId, "repro", `managed-${runId}`, "outputs") : ""
    const replayedOutputsDir =
      v3OutputsDir && existsSync(v3OutputsDir)
        ? v3OutputsDir
        : v2OutputsDir && existsSync(v2OutputsDir)
          ? v2OutputsDir
          : path.join(outDir, "outputs")

    const fileComparisons: ReplayFileComparison[] = []
    const expectedList = Array.isArray(manifest?.expected)
      ? (manifest!.expected as Array<{ path: string; sha256?: string }>)
      : []
    for (const item of expectedList) {
      const candidatePath = path.join(replayedOutputsDir, item.path)
      const actualPath = existsSync(candidatePath) ? candidatePath : null
      const actualSha256 = actualPath ? await sha256File(actualPath) : null
      const expectedSha256 = item.sha256 ?? null
      fileComparisons.push({
        path: item.path,
        expectedSha256,
        actualSha256,
        matched: Boolean(expectedSha256 && actualSha256 && expectedSha256 === actualSha256),
      })
    }

    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs,
      workDir,
      mode: "portable_reproduce",
      manifest,
      fileComparisons,
    }
  }

  // Fallback: standard delivery bundle layout (files/<entrypoint>, inputs/, manifest.json)
  const entryRel = opts.entrypoint ?? (manifest?.entrypoint as string | undefined)
  if (!entryRel) {
    throw new Error(
      `replayPackageZipOffline: neither reproduce.py nor manifest.entrypoint found in ${zipPath}`,
    )
  }

  const filesDir = path.join(workDir, "files")
  const entryAbs = existsSync(path.join(filesDir, entryRel))
    ? path.join(filesDir, entryRel)
    : path.join(workDir, entryRel)
  if (!existsSync(entryAbs)) {
    throw new Error(`Entrypoint ${entryRel} not found inside extracted bundle ${workDir}`)
  }

  const runOutputsDir = path.join(workDir, "replay_run", "outputs")
  mkdirSync(runOutputsDir, { recursive: true })
  const runScriptAbs = path.join(runOutputsDir, path.basename(entryRel))
  writeFileSync(runScriptAbs, new Uint8Array(await Bun.file(entryAbs).arrayBuffer()))

  const res = await runIsolatedPython(sandbox, runScriptAbs, {
    cwd: runOutputsDir,
    isFile: true,
    offlineNetGuard: true,
    timeoutMs: opts.timeoutMs ?? 90_000,
  })

  const fileComparisons: ReplayFileComparison[] = []
  const manifestFiles = Array.isArray(manifest?.files)
    ? (manifest!.files as Array<{ path: string; sha256?: string; role?: string }>)
    : []
  for (const f of manifestFiles) {
    if (f.role === "code") continue
    const outFile = path.join(runOutputsDir, f.path)
    const actualSha256 = existsSync(outFile) ? await sha256File(outFile) : null
    const expectedSha256 = f.sha256 ?? null
    fileComparisons.push({
      path: f.path,
      expectedSha256,
      actualSha256,
      matched: Boolean(expectedSha256 && actualSha256 && expectedSha256 === actualSha256),
    })
  }

  return {
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    durationMs: res.durationMs,
    workDir,
    mode: "delivery_bundle",
    manifest,
    fileComparisons,
  }
}
