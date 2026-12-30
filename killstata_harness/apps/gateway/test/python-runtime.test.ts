import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { PythonClearCacheResponse, RuntimeEnvironmentView } from "../../../packages/contract/src"
import { inGatewayDataDir, pythonBinFor, readSelectedPythonPath, resolvePythonEnvRoot, writeSelectedPythonPath } from "../src/env"
import { startGateway } from "../src/http"
import {
  clearPythonRuntimeCache,
  compareVersions,
  CORE_PACKAGE_MIN_VERSIONS,
  evaluateCorePackages,
  findUvBinary,
  isPythonVersionCompatible,
  measurePythonCacheBytes,
  parseVersionTuple,
  probePythonRuntime,
  probeSinglePython,
  PythonRuntimeError,
  selectPythonInterpreter,
  subscribePythonInstallProgress,
} from "../src/python-runtime"

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

function allCoreVersions(overrides: Record<string, string> = {}): Record<string, string> {
  return { ...CORE_PACKAGE_MIN_VERSIONS, statspai: "1.65.1", ...overrides }
}

function writeFakePython(filePath: string, version: string, packages: Record<string, string>): string {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const payload = JSON.stringify({ version, packages })
  writeFileSync(filePath, `#!/bin/sh\nprintf '%s\\n' '${payload.replaceAll("'", "'\\''")}'\n`, { mode: 0o755 })
  chmodSync(filePath, 0o755)
  return filePath
}

async function withEnv<T>(patch: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const prev = new Map<string, string | undefined>()
  for (const [k, v] of Object.entries(patch)) {
    prev.set(k, process.env[k])
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop()!
    try { rmSync(d, { recursive: true, force: true }) } catch {}
  }
})

describe("python-runtime: version & package compatibility", () => {
  test("parseVersionTuple and compareVersions handle PEP 440 / short versions", () => {
    expect(parseVersionTuple("3.12.13")).toEqual([3, 12, 13])
    expect(parseVersionTuple("7.0")).toEqual([7, 0, 0])
    expect(parseVersionTuple("2.13.2rc1")).toEqual([2, 13, 2])
    expect(parseVersionTuple("invalid")).toBeNull()

    expect(compareVersions("3.12.0", "3.12")).toBe(0)
    expect(compareVersions("3.13.1", "3.12.9")).toBeGreaterThan(0)
    expect(compareVersions("1.49.9", "1.50.0")).toBeLessThan(0)
    expect(isPythonVersionCompatible("3.12.0")).toBe(true)
    expect(isPythonVersionCompatible("3.14.6")).toBe(true)
    expect(isPythonVersionCompatible("3.11.9")).toBe(false)
    expect(isPythonVersionCompatible(null)).toBe(false)
  })

  test("evaluateCorePackages distinguishes ready, missing, and incompatible versions", () => {
    const full: Record<string, string> = {}
    for (const [k, v] of Object.entries(CORE_PACKAGE_MIN_VERSIONS)) full[k] = v
    const allGood = evaluateCorePackages(full)
    expect(allGood.missingPackages).toEqual([])
    expect(allGood.incompatiblePackages).toEqual([])
    expect(allGood.installedCoreCount).toBe(Object.keys(CORE_PACKAGE_MIN_VERSIONS).length)

    const partial = { ...full, pandas: "1.5.3" }
    delete partial.statspai
    const res = evaluateCorePackages(partial)
    expect(res.missingPackages).toEqual(["statspai"])
    expect(res.incompatiblePackages).toEqual([{ name: "pandas", installed: "1.5.3", minRequired: CORE_PACKAGE_MIN_VERSIONS.pandas }])
    expect(res.installedCoreCount).toBe(Object.keys(CORE_PACKAGE_MIN_VERSIONS).length - 2)
  })

  test("writeSelectedPythonPath persists and clears safely inside isolated dataDir", () => {
    const dataRoot = tempDir("ks-pycfg-")
    const fakePy = path.join(dataRoot, "python3")
    writeFileSync(fakePy, "#!/bin/sh\n")
    inGatewayDataDir(dataRoot, () => {
      expect(readSelectedPythonPath()).toBeUndefined()
      writeSelectedPythonPath(fakePy)
      expect(readSelectedPythonPath()).toBe(fakePy)
      writeSelectedPythonPath(null)
      expect(readSelectedPythonPath()).toBeUndefined()
      expect(() => writeSelectedPythonPath("relative/python")).toThrow()
      expect(() => writeSelectedPythonPath("/tmp/bad\0path")).toThrow()
    })
  })

  test("selectPythonInterpreter rejects relative, missing, directory, and non-python paths", async () => {
    const dataRoot = tempDir("ks-pysel-")
    const subDir = path.join(dataRoot, "a-dir")
    mkdirSync(subDir)
    const fakeFile = path.join(dataRoot, "not-python.txt")
    writeFileSync(fakeFile, "hello")
    await inGatewayDataDir(dataRoot, async () => {
      await expect(selectPythonInterpreter("relative/python")).rejects.toThrow("绝对路径")
      await expect(selectPythonInterpreter(path.join(dataRoot, "does-not-exist"))).rejects.toThrow("不存在")
      await expect(selectPythonInterpreter(subDir)).rejects.toThrow("不是可执行文件")
      await expect(selectPythonInterpreter(fakeFile)).rejects.toThrow("有效的 Python 解释器")
    })
  })

  test("resolvePythonEnvRoot never escapes to disk root or home directory across platforms", () => {
    expect(resolvePythonEnvRoot("C:\\Python312\\python.exe", "win32", "C:\\Users\\Alice")).toBe("C:\\Python312")
    expect(resolvePythonEnvRoot("C:\\Users\\Alice\\miniconda3\\python.exe", "win32", "C:\\Users\\Alice")).toBe("C:\\Users\\Alice\\miniconda3")
    expect(resolvePythonEnvRoot("C:\\Users\\Alice\\.kausal\\runtime\\venv\\Scripts\\python.exe", "win32", "C:\\Users\\Alice")).toBe("C:\\Users\\Alice\\.kausal\\runtime\\venv")
    expect(resolvePythonEnvRoot("C:\\Users\\Alice\\python.exe", "win32", "C:\\Users\\Alice")).toBeNull()
    expect(resolvePythonEnvRoot("C:\\python.exe", "win32", "C:\\Users\\Alice")).toBeNull()
    expect(resolvePythonEnvRoot("/usr/bin/python3", "darwin", "/Users/alice")).toBe("/usr")
    expect(resolvePythonEnvRoot("/Users/alice/bin/python3", "darwin", "/Users/alice")).toBeNull()
  })

  test("findUvBinary honors KAUSAL_UV_BIN when pointing to a valid file", () => {
    const dir = tempDir("ks-uvbin-")
    const fakeUv = path.join(dir, process.platform === "win32" ? "uv.exe" : "uv")
    writeFileSync(fakeUv, "#!/bin/sh\n")
    const prev = process.env.KAUSAL_UV_BIN
    process.env.KAUSAL_UV_BIN = fakeUv
    try {
      expect(findUvBinary(process.platform)).toBe(fakeUv)
    } finally {
      if (prev === undefined) delete process.env.KAUSAL_UV_BIN
      else process.env.KAUSAL_UV_BIN = prev
    }
  })

  test("probePythonRuntime returns valid schema without throwing in isolated dataDir", async () => {
    const dataRoot = tempDir("ks-pyprobe-")
    const rtRoot = tempDir("ks-pyrt-")
    const status = await withEnv(
      { KAUSAL_RUNTIME_DIR: rtRoot, KAUSAL_PYTHON: undefined, KILLSTATA_PYTHON: undefined },
      () => inGatewayDataDir(dataRoot, () => probePythonRuntime({ forceRefresh: true, skipSystemScan: true })),
    )
    expect(status.schema).toBe("killstata_python_runtime")
    expect(status.version).toBe(1)
    expect(status.isolationPolicy).toBe("isolated_venv_first")
    expect(status.ready).toBe(false)
    expect(status.mode).toBe("missing")
    expect(status.selectedPython).toBeNull()
    expect(status.basePython).toBeNull()
    expect(status.isolatedVenv).toEqual({
      exists: false,
      path: pythonBinFor(rtRoot, process.platform),
      ready: false,
      version: null,
      installedCoreCount: 0,
      requiredCoreCount: Object.keys(CORE_PACKAGE_MIN_VERSIONS).length,
      missingPackages: Object.keys(CORE_PACKAGE_MIN_VERSIONS),
      incompatiblePackages: [],
      installedVersions: {},
    })
    expect(status.cacheSizeBytes).toBe(0)
    expect(status.requiredCoreCount).toBe(Object.keys(CORE_PACKAGE_MIN_VERSIONS).length)
    expect(Array.isArray(status.candidates)).toBe(true)
    expect(status.install.phase).toBe("idle")
  })
})

describe("python-runtime: 4-layer isolation policy & cache governance", () => {
  test("default isolated_venv_first never pollutes selectedPython even when local Conda has all 20 packages, and separates basePython vs isolatedVenv", async () => {
    if (process.platform === "win32") return
    const dataRoot = tempDir("ks-iso-data-")
    const rtRoot = tempDir("ks-iso-rt-")
    const condaRoot = tempDir("ks-iso-conda-")
    const condaPy = writeFakePython(path.join(condaRoot, "bin", "python"), "3.12.8", allCoreVersions())

    await withEnv(
      { KAUSAL_RUNTIME_DIR: rtRoot, CONDA_PREFIX: condaRoot, KAUSAL_PYTHON: undefined, KILLSTATA_PYTHON: undefined },
      async () => inGatewayDataDir(dataRoot, async () => {
        const probedSingle = await probeSinglePython(condaPy, "conda")
        expect(probedSingle.status).toBe("ready")
        expect(probedSingle.installedVersions?.statspai).toBe("1.65.1")
        expect(Object.keys(probedSingle.installedVersions ?? {}).length).toBe(Object.keys(CORE_PACKAGE_MIN_VERSIONS).length)

        // 1) 未建 kausal_venv 时：默认强隔离绝不静默写入 selectedPython，明确区分第 1 层 basePython 与第 2 层 isolatedVenv
        const status = await probePythonRuntime({ forceRefresh: true })
        expect(status.isolationPolicy).toBe("isolated_venv_first")
        expect(status.selectedPython).toBeNull()
        expect(readSelectedPythonPath()).toBeUndefined()
        expect(status.ready).toBe(false)
        expect(status.mode).toBe("missing")
        expect(status.activePython).toBeNull()
        expect(status.basePython).not.toBeNull()
        expect(isPythonVersionCompatible(status.basePython?.version ?? null)).toBe(true)
        expect(status.isolatedVenv?.exists).toBe(false)
        expect(status.isolatedVenv?.ready).toBe(false)
        expect(status.isolatedVenv?.installedCoreCount).toBe(0)
        expect(status.isolatedVenv?.missingPackages.length).toBe(Object.keys(CORE_PACKAGE_MIN_VERSIONS).length)
        const condaCand = status.candidates.find((c) => c.path === condaPy)
        expect(condaCand?.status).toBe("ready")
        expect(condaCand?.installedVersions?.statspai).toBe("1.65.1")

        // 2) 显式选择自定义解释器 → custom_override / reused_local；isolatedVenv 仍真实报告未创建
        const customView = await selectPythonInterpreter(condaPy)
        expect(customView.isolationPolicy).toBe("custom_override")
        expect(customView.mode).toBe("reused_local")
        expect(customView.ready).toBe(true)
        expect(customView.selectedPython).toBe(condaPy)
        expect(customView.activeSource).toBe("selected")
        expect(customView.isolatedVenv?.exists).toBe(false)
        expect(readSelectedPythonPath()).toBe(condaPy)

        // 3) select(null) 清除自定义覆盖 → 立即恢复 isolated_venv_first 且绝不重新污染 selectedPython
        const restored = await selectPythonInterpreter(null)
        expect(restored.isolationPolicy).toBe("isolated_venv_first")
        expect(restored.selectedPython).toBeNull()
        expect(readSelectedPythonPath()).toBeUndefined()
        expect(restored.mode).toBe("missing")
        expect(restored.ready).toBe(false)
      }),
    )
  }, 15_000)

  test("isolated kausal_venv symlinked to base Python keeps both basePython and isolatedVenv visible", async () => {
    if (process.platform === "win32") return
    const dataRoot = tempDir("ks-venv-data-")
    const rtRoot = tempDir("ks-venv-rt-")
    const condaRoot = tempDir("ks-venv-base-")
    const basePy = path.join(condaRoot, "bin", "python")
    mkdirSync(path.dirname(basePy), { recursive: true })
    const fullJson = JSON.stringify({ version: "3.12.8", packages: allCoreVersions() }).replaceAll("'", "'\\''")
    const bareJson = JSON.stringify({ version: "3.12.8", packages: {} }).replaceAll("'", "'\\''")
    writeFileSync(
      basePy,
      `#!/bin/sh\ncase "$0" in\n  *venv*) printf '%s\\n' '${fullJson}' ;;\n  *) printf '%s\\n' '${bareJson}' ;;\nesac\n`,
      { mode: 0o755 },
    )
    chmodSync(basePy, 0o755)
    const venvPy = pythonBinFor(rtRoot, process.platform)
    mkdirSync(path.dirname(venvPy), { recursive: true })
    writeFileSync(path.join(rtRoot, "venv", "pyvenv.cfg"), `home = ${path.dirname(basePy)}\n`)
    symlinkSync(basePy, venvPy)

    await withEnv(
      { KAUSAL_RUNTIME_DIR: rtRoot, CONDA_PREFIX: condaRoot, KAUSAL_PYTHON: undefined, KILLSTATA_PYTHON: undefined },
      async () => inGatewayDataDir(dataRoot, async () => {
        const status = await probePythonRuntime({ forceRefresh: true })
        expect(status.isolationPolicy).toBe("isolated_venv_first")
        expect(status.ready).toBe(true)
        expect(status.mode).toBe("isolated_venv")
        expect(status.activeSource).toBe("kausal_venv")
        expect(status.activePython).toBe(venvPy)
        expect(status.selectedPython).toBeNull()
        expect(status.isolatedVenv?.exists).toBe(true)
        expect(status.isolatedVenv?.ready).toBe(true)
        expect(status.isolatedVenv?.installedCoreCount).toBe(Object.keys(CORE_PACKAGE_MIN_VERSIONS).length)
        expect(status.isolatedVenv?.installedVersions?.statspai).toBe("1.65.1")
        expect(status.basePython).not.toBeNull()
        expect(status.basePython?.path).not.toBe(venvPy)
        expect(status.candidates.some((c) => c.path === basePy)).toBe(true)
      }),
    )
  })

  test("KAUSAL_PYTHON env_override takes priority over selectedPython and isolated_venv, and broken override does not fall through", async () => {
    if (process.platform === "win32") return
    const dataRoot = tempDir("ks-envov-data-")
    const rtRoot = tempDir("ks-envov-rt-")
    const envPy = writeFakePython(path.join(tempDir("ks-envov-bin-"), "python3"), "3.12.9", allCoreVersions())
    const venvPy = writeFakePython(pythonBinFor(rtRoot, process.platform), "3.12.8", allCoreVersions())
    writeFileSync(path.join(rtRoot, "venv", "pyvenv.cfg"), "home = /usr/bin\n")

    await withEnv(
      { KAUSAL_RUNTIME_DIR: rtRoot, KAUSAL_PYTHON: envPy, KILLSTATA_PYTHON: undefined },
      async () => inGatewayDataDir(dataRoot, async () => {
        const status = await probePythonRuntime({ forceRefresh: true, skipSystemScan: true })
        expect(status.mode).toBe("env_override")
        expect(status.ready).toBe(true)
        expect(status.activeSource).toBe("env_override")
        expect(status.activePython).toBe(envPy)
        expect(status.isolationPolicy).toBe("custom_override")
        expect(status.isolatedVenv?.exists).toBe(true)
        expect(status.isolatedVenv?.ready).toBe(true)
        expect(status.isolatedVenv?.path).toBe(venvPy)
      }),
    )

    // 指向不存在路径的 KAUSAL_PYTHON 绝不静默降级误报 ready
    const missingEnvPy = path.join(rtRoot, "does-not-exist-python")
    await withEnv(
      { KAUSAL_RUNTIME_DIR: rtRoot, KAUSAL_PYTHON: missingEnvPy, KILLSTATA_PYTHON: undefined },
      async () => inGatewayDataDir(dataRoot, async () => {
        const status = await probePythonRuntime({ forceRefresh: true, skipSystemScan: true })
        expect(status.ready).toBe(false)
        expect(status.mode).toBe("missing")
        expect(status.activeSource).toBe("env_override")
        expect(status.activePython).toBe(missingEnvPy)
        expect(status.isolatedVenv?.ready).toBe(true)
      }),
    )
  })

  test("measurePythonCacheBytes and clearPythonRuntimeCache clean only cache files, ignore symlinks, and never touch venv", async () => {
    const dataRoot = tempDir("ks-cache-data-")
    const rtRoot = tempDir("ks-cache-rt-")
    const outsideDir = tempDir("ks-cache-outside-")
    const outsideFile = path.join(outsideDir, "important.bin")
    writeFileSync(outsideFile, Buffer.alloc(8192, 0x41))
    const venvKeep = path.join(rtRoot, "venv", "keep.txt")
    mkdirSync(path.dirname(venvKeep), { recursive: true })
    writeFileSync(venvKeep, "do-not-touch")

    const cacheDir = path.join(rtRoot, "cache")
    mkdirSync(path.join(cacheDir, "wheels", "nested"), { recursive: true })
    writeFileSync(path.join(cacheDir, "wheels", "a.whl"), Buffer.alloc(1024, 0x61))
    writeFileSync(path.join(cacheDir, "wheels", "nested", "b.whl"), Buffer.alloc(512, 0x62))
    if (process.platform !== "win32") {
      symlinkSync(outsideFile, path.join(cacheDir, "outside-link"))
      symlinkSync(path.join(rtRoot, "venv"), path.join(cacheDir, "venv-link"))
    }

    await withEnv(
      { KAUSAL_RUNTIME_DIR: rtRoot, KAUSAL_PYTHON: undefined, KILLSTATA_PYTHON: undefined },
      async () => inGatewayDataDir(dataRoot, async () => {
        expect(measurePythonCacheBytes()).toBe(1536)
        const cleared = clearPythonRuntimeCache()
        expect(cleared).toEqual({ ok: true, freedBytes: 1536, cacheSizeBytes: 0 })
        expect(measurePythonCacheBytes()).toBe(0)
        expect(readFileSync(venvKeep, "utf8")).toBe("do-not-touch")
        expect(readFileSync(outsideFile).byteLength).toBe(8192)
        if (process.platform !== "win32") {
          expect(existsSync(path.join(cacheDir, "outside-link"))).toBe(true)
          expect(existsSync(path.join(cacheDir, "venv-link"))).toBe(true)
        }
      }),
    )

    // 当 cache 目录本体是符号链接时，统计返回 0 且清理直接拒绝（400）且绝不碰目标目录
    if (process.platform !== "win32") {
      const rtLinkRoot = tempDir("ks-cache-linkrt-")
      symlinkSync(outsideDir, path.join(rtLinkRoot, "cache"))
      await withEnv({ KAUSAL_RUNTIME_DIR: rtLinkRoot }, () =>
        inGatewayDataDir(dataRoot, () => {
          expect(measurePythonCacheBytes()).toBe(0)
          expect(() => clearPythonRuntimeCache()).toThrow(PythonRuntimeError)
          try {
            clearPythonRuntimeCache()
          } catch (e) {
            expect((e as PythonRuntimeError).status).toBe(400)
          }
          expect(existsSync(outsideFile)).toBe(true)
        }),
      )
    }
  })
})

describe("HTTP /api/runtime/python/* routes & Windows no-console regression", () => {
  test("GET /api/runtime/python/status and POST /select enforce auth and input validation", async () => {
    const dataRoot = tempDir("ks-pyhttp-")
    const prevDataDir = process.env.KAUSAL_DATA_DIR
    process.env.KAUSAL_DATA_DIR = dataRoot
    const g = startGateway({ port: 0 })
    try {
      const origin = new URL(g.launchUrl).origin
      const unauth = await fetch(`${origin}/api/runtime/python/status`, { headers: { origin } })
      expect(unauth.status).toBe(401)

      const authHeaders = { origin, cookie: `ks_session=${g.session}` }
      const statusRes = await fetch(`${origin}/api/runtime/python/status`, { headers: authHeaders })
      expect(statusRes.status).toBe(200)
      const status = await statusRes.json() as { schema: string; requiredCoreCount: number }
      expect(status.schema).toBe("killstata_python_runtime")
      expect(status.requiredCoreCount).toBeGreaterThanOrEqual(20)

      const badSel = await fetch(`${origin}/api/runtime/python/select`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ pythonPath: "relative/python" }),
      })
      expect(badSel.status).toBe(400)

      const badInstallFlag = await fetch(`${origin}/api/runtime/python/install`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ basePythonPath: "--evil-flag" }),
      })
      expect(badInstallFlag.status).toBe(400)

      const badInstallRel = await fetch(`${origin}/api/runtime/python/install`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ basePythonPath: "relative/python" }),
      })
      expect(badInstallRel.status).toBe(400)

      const cancelRes = await fetch(`${origin}/api/runtime/python/install/cancel`, {
        method: "POST",
        headers: authHeaders,
      })
      expect(cancelRes.status).toBe(200)
      const cancelJson = await cancelRes.json() as { phase?: string; percent?: number; message?: string }
      expect(typeof cancelJson.phase).toBe("string")
      expect(typeof cancelJson.percent).toBe("number")
      expect(typeof cancelJson.message).toBe("string")
    } finally {
      await g.stopAndWait()
      if (prevDataDir === undefined) delete process.env.KAUSAL_DATA_DIR
      else process.env.KAUSAL_DATA_DIR = prevDataDir
    }
  })

  test("POST /api/runtime/python/clear-cache enforces auth, rejects with 409 during active install, frees cache after cancel, and syncs GET /api/runtime/environment", async () => {
    if (process.platform === "win32") return
    const dataRoot = tempDir("ks-pyclear-http-")
    const rtRoot = tempDir("ks-pyclear-rt-")
    const uvDir = tempDir("ks-pyclear-uv-")
    const cacheFile = path.join(rtRoot, "cache", "pkg.whl")
    mkdirSync(path.dirname(cacheFile), { recursive: true })
    writeFileSync(cacheFile, Buffer.alloc(2048, 0x7a))

    const markerFile = path.join(uvDir, "uv-started")
    const slowUv = path.join(uvDir, "uv")
    writeFileSync(
      slowUv,
      `#!/bin/sh\nsleep 10 >/dev/null 2>&1 &\npid=$!\ntrap 'kill $pid 2>/dev/null; sleep 0.25; exit 0' TERM\n: > "${markerFile}"\nwait $pid\n`,
      { mode: 0o755 },
    )
    chmodSync(slowUv, 0o755)

    await withEnv(
      {
        KAUSAL_DATA_DIR: dataRoot,
        KAUSAL_RUNTIME_DIR: rtRoot,
        KAUSAL_UV_BIN: slowUv,
        KAUSAL_PYTHON: undefined,
        KILLSTATA_PYTHON: undefined,
      },
      async () => {
        const g = startGateway({ port: 0 })
        try {
          const origin = new URL(g.launchUrl).origin
          const authHeaders = { origin, cookie: `ks_session=${g.session}` }

          // 未鉴权请求拒绝
          const unauth = await fetch(`${origin}/api/runtime/python/clear-cache`, { method: "POST", headers: { origin } })
          expect(unauth.status).toBe(401)

          // GET /api/runtime/environment 挂入缓存的 pythonRuntime 含 4 层字段与缓存大小
          const envRes1 = await fetch(`${origin}/api/runtime/environment`, { headers: authHeaders })
          expect(envRes1.status).toBe(200)
          const envBody1 = await envRes1.json() as RuntimeEnvironmentView
          expect(envBody1.pythonRuntime?.schema).toBe("killstata_python_runtime")
          expect(envBody1.pythonRuntime?.isolationPolicy).toBe("isolated_venv_first")
          expect(envBody1.pythonRuntime?.isolatedVenv?.exists).toBe(false)
          expect(envBody1.pythonRuntime?.cacheSizeBytes).toBe(2048)

          // 安装进行中拒绝清理缓存（409），且缓存文件保持原样
          const terminalPromise = new Promise<void>((resolve) => {
            const unsub = inGatewayDataDir(dataRoot, () =>
              subscribePythonInstallProgress((p) => {
                if (p.phase === "cancelled" || p.phase === "error" || p.phase === "ready") {
                  unsub()
                  resolve()
                }
              }),
            )
          })
          const startRes = await fetch(`${origin}/api/runtime/python/install`, {
            method: "POST",
            headers: { ...authHeaders, "content-type": "application/json" },
            body: JSON.stringify({ forceReinstall: true }),
          })
          expect(startRes.status).toBe(202)

          const busyClear = await fetch(`${origin}/api/runtime/python/clear-cache`, { method: "POST", headers: authHeaders })
          expect(busyClear.status).toBe(409)
          expect(existsSync(cacheFile)).toBe(true)

          // 等待 uv 子进程就绪并注册 TERM trap，再取消并立刻重试 install，确认返回确定性 409 JSON（不触发 500 RangeError）
          const waitDeadline = Date.now() + 5000
          while (!existsSync(markerFile) && Date.now() < waitDeadline) {
            await new Promise((r) => setTimeout(r, 20))
          }
          expect(existsSync(markerFile)).toBe(true)

          const cancelRes = await fetch(`${origin}/api/runtime/python/install/cancel`, { method: "POST", headers: authHeaders })
          expect(cancelRes.status).toBe(200)

          const reinstallWhileCancelling = await fetch(`${origin}/api/runtime/python/install`, {
            method: "POST",
            headers: { ...authHeaders, "content-type": "application/json" },
            body: JSON.stringify({ forceReinstall: true }),
          })
          expect(reinstallWhileCancelling.status).toBe(409)
          const reinstallErr = await reinstallWhileCancelling.json() as { error?: string }
          expect(reinstallErr.error).toContain("正在取消")

          await Promise.race([terminalPromise, new Promise((_, rej) => setTimeout(() => rej(new Error("install cancel timeout")), 5000))])

          // 取消完成后允许清理缓存并返回精确释放字节数
          const clearRes = await fetch(`${origin}/api/runtime/python/clear-cache`, { method: "POST", headers: authHeaders })
          expect(clearRes.status).toBe(200)
          const clearBody = await clearRes.json() as PythonClearCacheResponse
          expect(clearBody).toEqual({ ok: true, freedBytes: 2048, cacheSizeBytes: 0 })
          expect(existsSync(cacheFile)).toBe(false)

          // 清理后探针缓存已由 clear-cache 自动失效，GET /api/runtime/environment 立即反映 cacheSizeBytes === 0
          const envRes2 = await fetch(`${origin}/api/runtime/environment`, { headers: authHeaders })
          expect(envRes2.status).toBe(200)
          const envBody2 = await envRes2.json() as RuntimeEnvironmentView
          expect(envBody2.pythonRuntime?.cacheSizeBytes).toBe(0)
          expect(envBody2.pythonRuntime?.probedAt).toBeGreaterThanOrEqual(envBody1.pythonRuntime?.probedAt ?? 0)

          // 再次连续调用 GET /api/runtime/environment 命中 30s 缓存（probedAt 一致，无重复扫描）
          const envRes3 = await fetch(`${origin}/api/runtime/environment`, { headers: authHeaders })
          expect(envRes3.status).toBe(200)
          const envBody3 = await envRes3.json() as RuntimeEnvironmentView
          expect(envBody3.pythonRuntime?.probedAt).toBe(envBody2.pythonRuntime?.probedAt)
        } finally {
          await g.stopAndWait()
        }
      },
    )
  })

  test("KAUSAL_DESKTOP=1 uses same-origin 200 meta-refresh handoff, allows Tauri IPC CSP, and keeps 401 dark-mode card high contrast", async () => {
    const dataRoot = tempDir("ks-pydesktop-")
    const prevDataDir = process.env.KAUSAL_DATA_DIR
    const prevDesktop = process.env.KAUSAL_DESKTOP
    process.env.KAUSAL_DATA_DIR = dataRoot
    process.env.KAUSAL_DESKTOP = "1"
    const g = startGateway({ port: 0 })
    try {
      const origin = new URL(g.launchUrl).origin
      // 1) Unauthenticated HTML 401 keeps @media(prefers-color-scheme:dark) AFTER .card{background:#fff}
      const unauthHtmlRes = await fetch(`${origin}/`, { headers: { accept: "text/html" } })
      expect(unauthHtmlRes.status).toBe(401)
      const unauthHtml = await unauthHtmlRes.text()
      expect(unauthHtml.indexOf(".card{")).toBeLessThan(unauthHtml.indexOf("@media(prefers-color-scheme:dark)"))

      // 2) First desktop ?token= redemption returns 200 OK with SameSite=Strict HttpOnly cookie & meta refresh to /
      const redeem = await fetch(g.launchUrl, { redirect: "manual", headers: { accept: "text/html" } })
      expect(redeem.status).toBe(200)
      const setCookie = redeem.headers.get("set-cookie") ?? ""
      expect(setCookie).toContain("ks_session=")
      expect(setCookie).toContain("HttpOnly")
      expect(setCookie).toContain("SameSite=Strict")
      const handoffHtml = await redeem.text()
      expect(handoffHtml).toContain('http-equiv="refresh" content="0;url=/"')

      // 3) Second redemption of same single-use token is rejected with 401
      const replay = await fetch(g.launchUrl, { redirect: "manual", headers: { accept: "text/html" } })
      expect(replay.status).toBe(401)

      // 4) Authenticated index.html includes ipc: and http://ipc.localhost in connect-src for Tauri 2 IPC
      const cookie = setCookie.split(";")[0]!
      const indexRes = await fetch(`${origin}/`, { headers: { cookie, accept: "text/html" } })
      expect(indexRes.status).toBe(200)
      const csp = indexRes.headers.get("content-security-policy") ?? ""
      expect(csp).toContain("connect-src 'self' ipc: http://ipc.localhost")
    } finally {
      await g.stopAndWait()
      if (prevDataDir === undefined) delete process.env.KAUSAL_DATA_DIR
      else process.env.KAUSAL_DATA_DIR = prevDataDir
      if (prevDesktop === undefined) delete process.env.KAUSAL_DESKTOP
      else process.env.KAUSAL_DESKTOP = prevDesktop
    }
  })

  test("launcher and codex spawn calls avoid Windows console popups", () => {
    const root = path.resolve(import.meta.dir, "../../..")
    const launcherRuntime = readFileSync(path.join(root, "packages/launcher/src/runtime.ts"), "utf8")
    const launcherStart = readFileSync(path.join(root, "packages/launcher/src/start.ts"), "utf8")
    const codexRpc = readFileSync(path.join(root, "packages/codex-client/src/rpc.ts"), "utf8")
    expect(launcherRuntime).not.toContain("detached: true")
    expect(launcherStart).not.toContain("detached: true")
    expect(codexRpc).toContain("windowsHide:")
    expect(existsSync(path.join(root, "apps/gateway/src/python-runtime.ts"))).toBe(true)
  })
})
