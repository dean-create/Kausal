import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { inGatewayDataDir, readSelectedPythonPath, resolvePythonEnvRoot, writeSelectedPythonPath } from "../src/env"
import { startGateway } from "../src/http"
import {
  compareVersions,
  CORE_PACKAGE_MIN_VERSIONS,
  evaluateCorePackages,
  findUvBinary,
  isPythonVersionCompatible,
  parseVersionTuple,
  probePythonRuntime,
  selectPythonInterpreter,
} from "../src/python-runtime"

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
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
    const status = await inGatewayDataDir(dataRoot, () => probePythonRuntime({ forceRefresh: true, skipSystemScan: true }))
    expect(status.schema).toBe("killstata_python_runtime")
    expect(status.version).toBe(1)
    expect(status.requiredCoreCount).toBe(Object.keys(CORE_PACKAGE_MIN_VERSIONS).length)
    expect(Array.isArray(status.candidates)).toBe(true)
    expect(status.install.phase).toBe("idle")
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
