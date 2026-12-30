import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type {
  DesktopDiagnosticsBundle,
  NetworkConfigView,
  StorageBreakdownView,
  StorageCleanResponse,
} from "../../../packages/contract/src"
import { captureEnvSnapshot, restoreEnvSnapshot } from "../../../scripts/test-env-isolation"
import { paths } from "../src/config"
import { inGatewayDataDir } from "../src/env"
import { startGateway } from "../src/http"
import {
  ALIYUN_PYPI_INDEX,
  cleanStorageTargets,
  getNetworkConfigView,
  maskUrlAuth,
  measureStorageBreakdown,
  NetworkStorageError,
  NPMMIRROR_PYTHON_INSTALL,
  OFFICIAL_PYPI_INDEX,
  resolveUvNetworkPlan,
  saveNetworkConfig,
  TUNA_PYPI_INDEX,
} from "../src/network-storage"
import { redact } from "../src/redact"
import { createResearchPackagesHandler } from "../src/research-packages"
import { startPythonInstall, subscribePythonInstallProgress } from "../src/python-runtime"
import { createWorkspace, workspacePaths } from "../src/workspaces"

const envSnapshot = captureEnvSnapshot()
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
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
  restoreEnvSnapshot(envSnapshot)
  while (tempDirs.length) {
    const d = tempDirs.pop()!
    try { rmSync(d, { recursive: true, force: true }) } catch {}
  }
})

afterAll(() => {
  restoreEnvSnapshot(envSnapshot)
})

describe("network-storage: proxy & PyPI mirror validation, auth masking, and resolveUvNetworkPlan", () => {
  test("validates proxy URLs, custom PyPI index URLs, NO_PROXY loopback preservation, and atomic 0600 persistence", () => {
    const dataRoot = makeTempDir("ks-netcfg-")
    inGatewayDataDir(dataRoot, () => {
      const def = getNetworkConfigView()
      expect(def).toEqual({
        schema: "killstata_network_config",
        version: 1,
        proxyMode: "system",
        httpProxy: null,
        hasProxyAuth: false,
        noProxy: "127.0.0.1,localhost,::1",
        pypiMirror: "auto",
        customPypiIndexUrl: null,
        effectivePypiUrls: [TUNA_PYPI_INDEX, OFFICIAL_PYPI_INDEX],
      })

      // 非法代理协议、CRLF、NUL、空白、超长与 custom 空地址全部拒收 400
      const invalidPatches: unknown[] = [
        null,
        [],
        { proxyMode: "bogus" },
        { pypiMirror: "bogus" },
        { proxyMode: "custom", httpProxy: null },
        { proxyMode: "custom", httpProxy: "   " },
        { proxyMode: "custom", httpProxy: "javascript:alert(1)" },
        { proxyMode: "custom", httpProxy: "file:///etc/passwd" },
        { proxyMode: "custom", httpProxy: "ftp://proxy.local:21" },
        { proxyMode: "custom", httpProxy: "socks5:no-slashes:1080" },
        { proxyMode: "custom", httpProxy: "http://proxy.local:8080\r\nX-Inject: 1" },
        { proxyMode: "custom", httpProxy: "http://proxy.local:8080\0evil" },
        { proxyMode: "custom", httpProxy: `http://proxy.local:8080/${"a".repeat(520)}` },
        { pypiMirror: "custom", customPypiIndexUrl: null },
        { pypiMirror: "custom", customPypiIndexUrl: "" },
        { pypiMirror: "custom", customPypiIndexUrl: "http://example.com/simple" },
        { pypiMirror: "custom", customPypiIndexUrl: "http://127.0.0.1.evil.com/simple" },
        { pypiMirror: "custom", customPypiIndexUrl: "javascript:alert(1)" },
        { pypiMirror: "custom", customPypiIndexUrl: "file:///tmp/simple" },
        { pypiMirror: "custom", customPypiIndexUrl: "https://mirror.local/simple\nInject" },
        { noProxy: "corp.local\r\nevil" },
        { noProxy: 123 },
      ]
      for (const bad of invalidPatches) {
        let caught: unknown
        try { saveNetworkConfig(bad) } catch (e) { caught = e }
        expect(caught).toBeInstanceOf(NetworkStorageError)
        expect((caught as NetworkStorageError).status).toBe(400)
      }

      // 合法带认证的代理 + 自定义 NO_PROXY + 本机回环测试 PyPI 镜像
      const saved = saveNetworkConfig({
        proxyMode: "custom",
        httpProxy: "http://alice:TopSecretPwd99@proxy.corp.local:8080",
        noProxy: ".corp.local, 10.0.0.0/8",
        pypiMirror: "custom",
        customPypiIndexUrl: "http://127.0.0.1:18080/simple",
      })
      expect(saved.proxyMode).toBe("custom")
      expect(saved.httpProxy).toBe("http://***@proxy.corp.local:8080")
      expect(saved.hasProxyAuth).toBe(true)
      expect(saved.noProxy).toBe("127.0.0.1,localhost,::1,.corp.local,10.0.0.0/8")
      expect(saved.customPypiIndexUrl).toBe("http://127.0.0.1:18080/simple")
      expect(saved.effectivePypiUrls).toEqual(["http://127.0.0.1:18080/simple"])
      expect(JSON.stringify(saved)).not.toContain("TopSecretPwd99")
      expect(JSON.stringify(saved)).not.toContain("alice")

      // 磁盘落盘权限 0o600
      const cfgFile = path.join(dataRoot, "network-config.json")
      expect(existsSync(cfgFile)).toBe(true)
      if (process.platform !== "win32") {
        expect(lstatSync(cfgFile).mode & 0o777).toBe(0o600)
      }

      // PUT 回传脱敏代理串 → 保留磁盘原始带认证代理
      const afterMaskedEcho = saveNetworkConfig({
        proxyMode: "custom",
        httpProxy: "http://***@proxy.corp.local:8080",
        pypiMirror: "aliyun",
      })
      expect(afterMaskedEcho.httpProxy).toBe("http://***@proxy.corp.local:8080")
      expect(afterMaskedEcho.hasProxyAuth).toBe(true)
      expect(afterMaskedEcho.effectivePypiUrls).toEqual([ALIYUN_PYPI_INDEX])
      const planAfterEcho = resolveUvNetworkPlan({})
      expect(planAfterEcho.env.HTTPS_PROXY).toBe("http://alice:TopSecretPwd99@proxy.corp.local:8080")

      // PUT 省略 httpProxy → 同样保留磁盘原始带认证代理，且空 noProxy 仍强制保留回环
      const afterOmit = saveNetworkConfig({ noProxy: "", pypiMirror: "tuna" })
      expect(afterOmit.hasProxyAuth).toBe(true)
      expect(afterOmit.noProxy).toBe("127.0.0.1,localhost,::1")
      expect(resolveUvNetworkPlan({}).env.HTTP_PROXY).toBe("http://alice:TopSecretPwd99@proxy.corp.local:8080")

      // 更换为不同主机时绝不把旧认证串套到新主机上
      const switchedHost = saveNetworkConfig({
        proxyMode: "custom",
        httpProxy: "socks5h://other.proxy.local:1080",
      })
      expect(switchedHost.hasProxyAuth).toBe(false)
      expect(switchedHost.httpProxy).toBe("socks5h://other.proxy.local:1080")
      expect(resolveUvNetworkPlan({}).env.ALL_PROXY).toBe("socks5h://other.proxy.local:1080")
    })
  })

  test("resolveUvNetworkPlan covers all 5 PyPI presets and 3 proxy modes without mutating baseEnv", () => {
    const dataRoot = makeTempDir("ks-netplan-")
    inGatewayDataDir(dataRoot, () => {
      const baseEnv: NodeJS.ProcessEnv = {
        HTTP_PROXY: "http://sys-proxy:3128",
        HTTPS_PROXY: "http://sys-proxy:3128",
        ALL_PROXY: "socks5://sys-proxy:1080",
        http_proxy: "http://sys-proxy:3128",
        https_proxy: "http://sys-proxy:3128",
        all_proxy: "socks5://sys-proxy:1080",
        NO_PROXY: ".example.org",
      }

      // 1) system + auto
      const pAuto = resolveUvNetworkPlan(baseEnv)
      expect(pAuto.indexUrls).toEqual([TUNA_PYPI_INDEX, OFFICIAL_PYPI_INDEX])
      expect(pAuto.pythonInstallMirror).toBe(NPMMIRROR_PYTHON_INSTALL)
      expect(pAuto.env.HTTP_PROXY).toBe("http://sys-proxy:3128")
      expect(pAuto.env.NO_PROXY).toBe("127.0.0.1,localhost,::1,.example.org")
      expect(pAuto.env.no_proxy).toBe("127.0.0.1,localhost,::1,.example.org")

      // 2) direct + tuna (清除全部大小写代理环境变量)
      saveNetworkConfig({ proxyMode: "direct", pypiMirror: "tuna" })
      const pDirect = resolveUvNetworkPlan(baseEnv)
      expect(pDirect.indexUrls).toEqual([TUNA_PYPI_INDEX])
      expect(pDirect.pythonInstallMirror).toBe(NPMMIRROR_PYTHON_INSTALL)
      for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
        expect(pDirect.env[k]).toBeUndefined()
      }
      expect(baseEnv.HTTP_PROXY).toBe("http://sys-proxy:3128") // baseEnv 未被污染

      // 3) custom + aliyun
      saveNetworkConfig({
        proxyMode: "custom",
        httpProxy: "socks5://user1:pass1@10.0.0.2:1080",
        noProxy: "internal.lan",
        pypiMirror: "aliyun",
      })
      const pAliyun = resolveUvNetworkPlan(baseEnv)
      expect(pAliyun.indexUrls).toEqual([ALIYUN_PYPI_INDEX])
      expect(pAliyun.pythonInstallMirror).toBe(NPMMIRROR_PYTHON_INSTALL)
      expect(pAliyun.env.HTTP_PROXY).toBe("socks5://user1:pass1@10.0.0.2:1080")
      expect(pAliyun.env.https_proxy).toBe("socks5://user1:pass1@10.0.0.2:1080")
      expect(pAliyun.env.NO_PROXY).toBe("127.0.0.1,localhost,::1,internal.lan")

      // 4) pypi
      saveNetworkConfig({ pypiMirror: "pypi" })
      const pPypi = resolveUvNetworkPlan(baseEnv)
      expect(pPypi.indexUrls).toEqual([OFFICIAL_PYPI_INDEX])
      expect(pPypi.pythonInstallMirror).toBeNull()

      // 5) custom PyPI
      saveNetworkConfig({ pypiMirror: "custom", customPypiIndexUrl: "https://pypi.internal.edu/simple" })
      const pCustom = resolveUvNetworkPlan(baseEnv)
      expect(pCustom.indexUrls).toEqual(["https://pypi.internal.edu/simple"])
      expect(pCustom.pythonInstallMirror).toBeNull()
    })
  })

  test("research-packages respects configured PyPI mirror & proxy mode (direct/custom)", async () => {
    if (process.platform === "win32") return
    const dataRoot = makeTempDir("ks-netpkg-")
    const uvDir = makeTempDir("ks-netpkg-uv-")
    const logPath = path.join(uvDir, "uv-calls.jsonl")
    const pyScript = path.join(uvDir, "fake_uv.py")
    const uvBin = path.join(uvDir, "uv")
    writeFileSync(
      pyScript,
      `import json, os, sys
from pathlib import Path
args = sys.argv[1:]
with open(${JSON.stringify(logPath)}, "a", encoding="utf-8") as f:
    f.write(json.dumps({
        "args": args,
        "HTTP_PROXY": os.environ.get("HTTP_PROXY"),
        "HTTPS_PROXY": os.environ.get("HTTPS_PROXY"),
        "NO_PROXY": os.environ.get("NO_PROXY"),
    }) + "\\n")
if args[:2] == ["pip", "freeze"]:
    print("numpy==2.5.3")
    sys.exit(0)
if args[:2] == ["pip", "compile"]:
    print("custom-net-pkg==1.0.0")
    sys.exit(0)
if args[:2] == ["pip", "install"]:
    t = Path(args[args.index("--target") + 1])
    (t / "custom_net_pkg").mkdir(parents=True, exist_ok=True)
    (t / "custom_net_pkg" / "__init__.py").write_text("V = '1.0.0'\\n")
    sys.exit(0)
sys.exit(1)
`,
    )
    writeFileSync(uvBin, `#!/bin/sh\nexec ${JSON.stringify(paths.python)} ${JSON.stringify(pyScript)} "$@"\n`, { mode: 0o755 })
    chmodSync(uvBin, 0o755)

    await withEnv({ KAUSAL_DATA_DIR: dataRoot, KILLSTATA_DATA_DIR: dataRoot, HTTP_PROXY: "http://host-proxy:9999" }, async () => {
      await inGatewayDataDir(dataRoot, async () => {
        saveNetworkConfig({
          proxyMode: "custom",
          httpProxy: "http://u:p@custom-proxy.local:8080",
          pypiMirror: "aliyun",
        })
        const ws = createWorkspace("网络镜像集成")
        const handler = createResearchPackagesHandler({
          pythonBin: paths.python,
          harnessRoot: paths.harnessRoot,
          engineDir: paths.engine,
          workspace: workspacePaths(ws.id),
          uvBin,
        })
        const res = await handler.install(ws.id, ["custom-net-pkg==1.0.0"])
        expect(res.indexUrl).toBe(ALIYUN_PYPI_INDEX)
        const calls = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l))
        const compileCall = calls.find((c) => c.args[0] === "pip" && c.args[1] === "compile")
        expect(compileCall.args).toContain(ALIYUN_PYPI_INDEX)
        expect(compileCall.HTTP_PROXY).toBe("http://u:p@custom-proxy.local:8080")
        expect(compileCall.NO_PROXY).toContain("127.0.0.1")

        // 切至 direct + pypi：清除宿主 HTTP_PROXY 并走官方 PyPI
        saveNetworkConfig({ proxyMode: "direct", pypiMirror: "pypi" })
        const beforeCount = calls.length
        const res2 = await handler.install(ws.id, ["direct-net-pkg==1.0.0"])
        expect(res2.indexUrl).toBe(OFFICIAL_PYPI_INDEX)
        const calls2 = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l)).slice(beforeCount)
        const compileCall2 = calls2.find((c) => c.args[0] === "pip" && c.args[1] === "compile")
        expect(compileCall2.args).toContain(OFFICIAL_PYPI_INDEX)
        expect(compileCall2.HTTP_PROXY).toBeNull()
        expect(compileCall2.NO_PROXY).toContain("127.0.0.1")
      })
    })
  }, 15_000)

  test("python-runtime startPythonInstall invokes uv with resolveUvNetworkPlan proxy & mirror settings", async () => {
    if (process.platform === "win32") return
    const dataRoot = makeTempDir("ks-netpy-data-")
    const rtRoot = makeTempDir("ks-netpy-rt-")
    const uvDir = makeTempDir("ks-netpy-uv-")
    const logPath = path.join(uvDir, "uv-install.jsonl")
    const fakeBasePy = path.join(uvDir, "base-python")
    const fakeUv = path.join(uvDir, "uv")
    writeFileSync(fakeBasePy, `#!/bin/sh\nprintf '%s\\n' '{"version":"3.12.8","packages":{}}'\n`, { mode: 0o755 })
    chmodSync(fakeBasePy, 0o755)
    writeFileSync(
      fakeUv,
      `#!/bin/sh
printf '%s|%s|%s|%s\\n' "$*" "$HTTP_PROXY" "$NO_PROXY" "$UV_PYTHON_INSTALL_MIRROR" >> ${JSON.stringify(logPath)}
exit 1
`,
      { mode: 0o755 },
    )
    chmodSync(fakeUv, 0o755)

    await withEnv(
      { KAUSAL_DATA_DIR: dataRoot, KAUSAL_RUNTIME_DIR: rtRoot, KAUSAL_UV_BIN: fakeUv, KAUSAL_PYTHON: undefined, KILLSTATA_PYTHON: undefined },
      async () => {
        await inGatewayDataDir(dataRoot, async () => {
          saveNetworkConfig({
            proxyMode: "custom",
            httpProxy: "http://proxy.test.local:8080",
            noProxy: ".test.local",
            pypiMirror: "aliyun",
          })
          const done = new Promise<void>((resolve) => {
            const unsub = subscribePythonInstallProgress((p) => {
              if (p.phase === "error" || p.phase === "ready" || p.phase === "cancelled") {
                unsub()
                resolve()
              }
            })
          })
          startPythonInstall({ basePythonPath: fakeBasePy, forceReinstall: true })
          await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("python install timeout")), 10_000))])
          expect(existsSync(logPath)).toBe(true)
          const firstLine = readFileSync(logPath, "utf8").trim().split("\n")[0]!
          const [argsStr, httpProxy, noProxy] = firstLine.split("|")
          expect(argsStr).toContain("venv --clear")
          expect(httpProxy).toBe("http://proxy.test.local:8080")
          expect(noProxy).toContain("127.0.0.1")
          expect(noProxy).toContain(".test.local")
        })
      },
    )
  }, 15_000)
})

describe("network-storage: 5-category disk breakdown & safe targeted cleaning", () => {
  test("measures 5 storage categories accurately, skips symlinks, enforces 400/409 guards, and cleans safely without touching venv or research data", async () => {
    const dataRoot = makeTempDir("ks-stor-data-")
    const rtRoot = makeTempDir("ks-stor-rt-")
    const outsideDir = makeTempDir("ks-stor-outside-")
    const outsideFile = path.join(outsideDir, "important-outside.bin")
    writeFileSync(outsideFile, Buffer.alloc(8192, 0x41))

    // 1) pythonVenvBytes: venv (1000) + python (500) = 1500
    mkdirSync(path.join(rtRoot, "venv", "lib"), { recursive: true })
    mkdirSync(path.join(rtRoot, "python", "3.12"), { recursive: true })
    writeFileSync(path.join(rtRoot, "venv", "lib", "pkg.bin"), Buffer.alloc(1000, 0x11))
    writeFileSync(path.join(rtRoot, "python", "3.12", "py.bin"), Buffer.alloc(500, 0x12))

    // 2) downloadCacheBytes: cache (2000)
    mkdirSync(path.join(rtRoot, "cache", "wheels"), { recursive: true })
    writeFileSync(path.join(rtRoot, "cache", "wheels", "a.whl"), Buffer.alloc(2000, 0x21))

    // 3) workspaceCacheBytes (300 + 700 = 1000) & 4) workspacesDataBytes (400 + 600 + 800 + 200 = 2000)
    const wsDir = path.join(dataRoot, "workspaces", "11111111-1111-4111-8111-111111111111")
    for (const rel of ["cache", "repro/run1", "inputs", "outputs", "deliveries/d1", "ledger"]) {
      mkdirSync(path.join(wsDir, rel), { recursive: true })
    }
    writeFileSync(path.join(wsDir, "cache", "numba.bin"), Buffer.alloc(300, 0x31))
    writeFileSync(path.join(wsDir, "repro", "run1", "tmp.json"), Buffer.alloc(700, 0x32))
    writeFileSync(path.join(wsDir, "inputs", "raw.csv"), Buffer.alloc(400, 0x41))
    writeFileSync(path.join(wsDir, "outputs", "result.json"), Buffer.alloc(600, 0x42))
    writeFileSync(path.join(wsDir, "deliveries", "d1", "table.md"), Buffer.alloc(800, 0x43))
    writeFileSync(path.join(wsDir, "ledger", "decisions.json"), Buffer.alloc(200, 0x44))

    // 5) trashBytes: trash (900)
    mkdirSync(path.join(dataRoot, "trash", "old-item"), { recursive: true })
    writeFileSync(path.join(dataRoot, "trash", "old-item", "deleted.bin"), Buffer.alloc(900, 0x51))

    // 符号链接诱饵：绝不计入统计，绝不跟随清理
    if (process.platform !== "win32") {
      symlinkSync(outsideFile, path.join(rtRoot, "cache", "link-out"))
      symlinkSync(outsideDir, path.join(wsDir, "workdir"))
      symlinkSync(path.join(wsDir, "inputs"), path.join(wsDir, "repro", "run1", "inputs"))
      symlinkSync(outsideFile, path.join(wsDir, "cache", "link-out"))
      symlinkSync(outsideFile, path.join(dataRoot, "trash", "link-out"))
    }

    await withEnv({ KAUSAL_DATA_DIR: dataRoot, KAUSAL_RUNTIME_DIR: rtRoot }, () =>
      inGatewayDataDir(dataRoot, () => {
        const before = measureStorageBreakdown()
        expect(before.schema).toBe("killstata_storage_breakdown")
        expect(before.version).toBe(1)
        expect(before.pythonVenvBytes).toBe(1500)
        expect(before.downloadCacheBytes).toBe(2000)
        expect(before.workspaceCacheBytes).toBe(1000)
        expect(before.workspacesDataBytes).toBe(2000)
        expect(before.trashBytes).toBe(900)
        expect(before.reclaimableBytes).toBe(3900)
        expect(before.totalBytes).toBe(7400)

        // 非法 target 拒收 400
        for (const bad of [null, "trash", [], ["python_venv"], ["workspaces_data"], ["trash", "../escape"]]) {
          let err: unknown
          try { cleanStorageTargets(bad) } catch (e) { err = e }
          expect(err).toBeInstanceOf(NetworkStorageError)
          expect((err as NetworkStorageError).status).toBe(400)
        }

        // 安装中清 download_cache → 409 且文件完好
        let installBusyErr: unknown
        try { cleanStorageTargets(["download_cache"], { isPythonInstalling: () => true }) } catch (e) { installBusyErr = e }
        expect(installBusyErr).toBeInstanceOf(NetworkStorageError)
        expect((installBusyErr as NetworkStorageError).status).toBe(409)
        expect(existsSync(path.join(rtRoot, "cache", "wheels", "a.whl"))).toBe(true)

        // 有活跃回合清 workspace_cache（含混合目标）→ 409 且 download_cache 也不被半清理
        let turnBusyErr: unknown
        try { cleanStorageTargets(["download_cache", "workspace_cache"], { hasActiveTurns: () => true }) } catch (e) { turnBusyErr = e }
        expect(turnBusyErr).toBeInstanceOf(NetworkStorageError)
        expect((turnBusyErr as NetworkStorageError).status).toBe(409)
        expect(existsSync(path.join(rtRoot, "cache", "wheels", "a.whl"))).toBe(true)
        expect(existsSync(path.join(wsDir, "cache", "numba.bin"))).toBe(true)

        // 正常清理全部 3 项可回收目标
        const res = cleanStorageTargets(["download_cache", "workspace_cache", "trash", "trash"], {
          isPythonInstalling: () => false,
          hasActiveTurns: () => false,
        })
        expect(res.ok).toBe(true)
        expect(res.cleanedTargets).toEqual(["download_cache", "workspace_cache", "trash"])
        expect(res.freedBytes).toBe(3900)
        expect(res.storage.downloadCacheBytes).toBe(0)
        expect(res.storage.workspaceCacheBytes).toBe(0)
        expect(res.storage.trashBytes).toBe(0)
        expect(res.storage.reclaimableBytes).toBe(0)
        expect(res.storage.pythonVenvBytes).toBe(1500)
        expect(res.storage.workspacesDataBytes).toBe(2000)
        expect(res.storage.totalBytes).toBe(3500)

        // venv、inputs、outputs、deliveries、ledger 与符号链接目标全部完好
        expect(readFileSync(path.join(rtRoot, "venv", "lib", "pkg.bin")).byteLength).toBe(1000)
        expect(readFileSync(path.join(wsDir, "inputs", "raw.csv")).byteLength).toBe(400)
        expect(readFileSync(path.join(wsDir, "outputs", "result.json")).byteLength).toBe(600)
        expect(readFileSync(path.join(wsDir, "deliveries", "d1", "table.md")).byteLength).toBe(800)
        expect(readFileSync(path.join(wsDir, "ledger", "decisions.json")).byteLength).toBe(200)
        expect(readFileSync(outsideFile).byteLength).toBe(8192)
      }),
    )

    // 当 trash 目录本体是符号链接时拒绝清理（400）且不碰外部文件
    if (process.platform !== "win32") {
      const linkData = makeTempDir("ks-stor-linktrash-")
      symlinkSync(outsideDir, path.join(linkData, "trash"))
      await withEnv({ KAUSAL_DATA_DIR: linkData, KAUSAL_RUNTIME_DIR: rtRoot }, () =>
        inGatewayDataDir(linkData, () => {
          expect(measureStorageBreakdown().trashBytes).toBe(0)
          let symErr: unknown
          try { cleanStorageTargets(["trash"]) } catch (e) { symErr = e }
          expect(symErr).toBeInstanceOf(NetworkStorageError)
          expect((symErr as NetworkStorageError).status).toBe(400)
          expect(existsSync(outsideFile)).toBe(true)
        }),
      )
    }
  })
})

describe("HTTP /api/runtime/{network,storage,storage/clean,diagnostics-bundle}", () => {
  test("enforces 401 auth, validates inputs, enforces active-turn 409, and exports strictly redacted diagnostics bundle", async () => {
    const dataRoot = makeTempDir("ks-nethttp-data-")
    const rtRoot = makeTempDir("ks-nethttp-rt-")
    const secretApiKey = "sk-SecretDeepSeekKey1234567890abcd"
    const secretProxyPwd = "MySuperSecretProxyPass9876"
    const rawUserDataSecret = "CONFIDENTIAL_INCOME_ROW_999888777"

    await withEnv(
      {
        KAUSAL_DATA_DIR: dataRoot,
        KILLSTATA_DATA_DIR: dataRoot,
        KAUSAL_RUNTIME_DIR: rtRoot,
        DEEPSEEK_API_KEY: secretApiKey,
        KAUSAL_PYTHON: undefined,
        KILLSTATA_PYTHON: undefined,
      },
      async () => {
        const g = startGateway({ port: 0 })
        try {
          const origin = new URL(g.launchUrl).origin
          const authHeaders = { origin, cookie: `ks_session=${g.session}`, "content-type": "application/json" }

          // 1) 全部 5 个路由未鉴权一律返回 401
          const unauthCalls = [
            fetch(`${origin}/api/runtime/network`, { headers: { origin } }),
            fetch(`${origin}/api/runtime/network`, { method: "PUT", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ proxyMode: "direct" }) }),
            fetch(`${origin}/api/runtime/storage`, { headers: { origin } }),
            fetch(`${origin}/api/runtime/storage/clean`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ targets: ["trash"] }) }),
            fetch(`${origin}/api/runtime/diagnostics-bundle`, { method: "POST", headers: { origin } }),
          ]
          for (const res of await Promise.all(unauthCalls)) {
            expect(res.status).toBe(401)
          }

          // 2) GET / PUT /api/runtime/network + 脱敏回环
          const getNet1 = await fetch(`${origin}/api/runtime/network`, { headers: authHeaders })
          expect(getNet1.status).toBe(200)
          const net1 = (await getNet1.json()) as NetworkConfigView
          expect(net1.proxyMode).toBe("system")
          expect(net1.noProxy).toContain("127.0.0.1")

          const badPut = await fetch(`${origin}/api/runtime/network`, {
            method: "PUT",
            headers: authHeaders,
            body: JSON.stringify({ proxyMode: "custom", httpProxy: "javascript:alert(1)" }),
          })
          expect(badPut.status).toBe(400)

          const putNet = await fetch(`${origin}/api/runtime/network`, {
            method: "PUT",
            headers: authHeaders,
            body: JSON.stringify({
              proxyMode: "custom",
              httpProxy: `http://researcher:${secretProxyPwd}@proxy.uni.edu:8080`,
              noProxy: ".uni.edu",
              pypiMirror: "aliyun",
            }),
          })
          expect(putNet.status).toBe(200)
          const putBody = (await putNet.json()) as NetworkConfigView
          expect(putBody.httpProxy).toBe("http://***@proxy.uni.edu:8080")
          expect(putBody.hasProxyAuth).toBe(true)
          expect(putBody.noProxy).toBe("127.0.0.1,localhost,::1,.uni.edu")
          expect(putBody.effectivePypiUrls).toEqual([ALIYUN_PYPI_INDEX])

          // 3) 建项目写入真实原始数据 + 缓存 + 回收站
          const createWsRes = await fetch(`${origin}/api/workspaces`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ name: "脱敏诊断测试项目" }),
          })
          expect(createWsRes.status).toBe(201)
          const ws = (await createWsRes.json()) as { id: string }
          const wsRoot = path.join(dataRoot, "workspaces", ws.id)
          mkdirSync(path.join(wsRoot, "cache"), { recursive: true })
          mkdirSync(path.join(dataRoot, "trash"), { recursive: true })
          writeFileSync(path.join(wsRoot, "inputs", "private.csv"), `id,note\n1,${rawUserDataSecret}\n`)
          writeFileSync(path.join(wsRoot, "cache", "tmp.bin"), Buffer.alloc(512, 0x61))
          writeFileSync(path.join(dataRoot, "trash", "old.bin"), Buffer.alloc(256, 0x62))

          const storRes = await fetch(`${origin}/api/runtime/storage`, { headers: authHeaders })
          expect(storRes.status).toBe(200)
          const stor = (await storRes.json()) as StorageBreakdownView
          expect(stor.schema).toBe("killstata_storage_breakdown")
          expect(stor.workspaceCacheBytes).toBe(512)
          expect(stor.trashBytes).toBe(256)
          expect(stor.workspacesDataBytes).toBeGreaterThan(0)

          // 4) 模拟工作区存在活跃回合 -> POST /api/runtime/storage/clean(["workspace_cache"]) 返回 409
          await fetch(`${origin}/api/workspaces/${ws.id}/state`, { headers: authHeaders })
          const wk = g.workers.get(ws.id)
          expect(wk).toBeDefined()
          ;(wk as any).active.set("thread-busy-1", "turn-busy-1")
          const busyClean = await fetch(`${origin}/api/runtime/storage/clean`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ targets: ["workspace_cache"] }),
          })
          expect(busyClean.status).toBe(409)
          expect(existsSync(path.join(wsRoot, "cache", "tmp.bin"))).toBe(true)

          // 清除活跃回合后允许清理
          ;(wk as any).active.delete("thread-busy-1")
          const badClean = await fetch(`${origin}/api/runtime/storage/clean`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ targets: ["unknown_target"] }),
          })
          expect(badClean.status).toBe(400)

          const okClean = await fetch(`${origin}/api/runtime/storage/clean`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ targets: ["workspace_cache", "trash"] }),
          })
          expect(okClean.status).toBe(200)
          const cleanBody = (await okClean.json()) as StorageCleanResponse
          expect(cleanBody.ok).toBe(true)
          expect(cleanBody.freedBytes).toBe(768)
          expect(cleanBody.cleanedTargets).toEqual(["workspace_cache", "trash"])
          expect(cleanBody.storage.workspaceCacheBytes).toBe(0)
          expect(cleanBody.storage.trashBytes).toBe(0)
          expect(readFileSync(path.join(wsRoot, "inputs", "private.csv"), "utf8")).toContain(rawUserDataSecret)

          // 5) POST /api/runtime/diagnostics-bundle：响应头、完整结构与零敏感泄露校验
          const diagRes = await fetch(`${origin}/api/runtime/diagnostics-bundle`, {
            method: "POST",
            headers: authHeaders,
          })
          expect(diagRes.status).toBe(200)
          expect(diagRes.headers.get("content-disposition")).toBe('attachment; filename="kausal-desktop-diagnostics.json"')
          expect(diagRes.headers.get("cache-control")).toBe("no-store")
          const diagRaw = await diagRes.text()
          expect(diagRaw).not.toContain("sk-")
          expect(diagRaw).not.toContain(secretApiKey)
          expect(diagRaw).not.toContain(secretProxyPwd)
          expect(diagRaw).not.toContain("researcher")
          expect(diagRaw).not.toContain(rawUserDataSecret)
          expect(diagRaw).not.toContain("脱敏诊断测试项目")
          const diag = JSON.parse(diagRaw) as DesktopDiagnosticsBundle
          expect(diag.schema).toBe("killstata_desktop_diagnostics")
          expect(diag.version).toBe(1)
          expect(typeof diag.appVersion).toBe("string")
          expect(diag.platform).toBe(process.platform)
          expect(diag.arch).toBe(process.arch)
          expect(typeof diag.bunVersion).toBe("string")
          expect(diag.uptimeSeconds).toBeGreaterThanOrEqual(0)
          expect(diag.network.httpProxy).toBe("http://***@proxy.uni.edu:8080")
          expect(diag.network.hasProxyAuth).toBe(true)
          expect(diag.workspaces.totalCount).toBe(1)
          expect(typeof diag.workspaces.activeWorkerCount).toBe("number")
          expect(typeof diag.storage.totalBytes).toBe("number")
          if (diag.python) {
            expect(diag.python.isolatedVenvPath).not.toContain(rtRoot)
          }
        } finally {
          await g.stopAndWait()
        }
      },
    )
  }, 15_000)

  test("redacts URL userinfo/query secrets in redact() & maskUrlAuth, rejects *** placeholder on host change (400), and prevents partial clean when trash is a symlink", async () => {
    // P0-1: redact() 脱敏代理与私有镜像 URL userinfo 与 query 凭据
    const leaked = "uv failed via http://alice:TopSecret99@proxy.corp:8080 and https://pypi.corp/simple?token=tok_secret_123&api_key=k999"
    const safe = redact(leaked)
    expect(safe).not.toContain("alice")
    expect(safe).not.toContain("TopSecret99")
    expect(safe).not.toContain("tok_secret_123")
    expect(safe).not.toContain("k999")
    expect(safe).toContain("http://***@proxy.corp:8080")
    // Linux /tmp 路径与自定义运行目录路径在全平台均应脱敏
    expect(redact("/tmp/ks-nethttp-rt-xHC0r0/venv/bin/python")).toBe("[路径已脱敏]")
    expect(redact("/opt/custom-lab-secret/venv/bin/python", ["/opt/custom-lab-secret"])).not.toContain("custom-lab-secret")

    const qMasked = maskUrlAuth("https://pypi.corp/simple?token=tok_secret_123&v=1")
    expect(qMasked.hasAuth).toBe(true)
    expect(qMasked.masked).toBe("https://pypi.corp/simple?token=***&v=1")

    const dataRoot = makeTempDir("ks-adv-data-")
    const rtRoot = makeTempDir("ks-adv-rt-")
    const outsideDir = makeTempDir("ks-adv-out-")
    mkdirSync(path.join(rtRoot, "cache"), { recursive: true })
    writeFileSync(path.join(rtRoot, "cache", "keep.whl"), Buffer.alloc(1024, 0x33))
    if (process.platform !== "win32") {
      symlinkSync(outsideDir, path.join(dataRoot, "trash"))
    }

    await withEnv({ KAUSAL_DATA_DIR: dataRoot, KAUSAL_RUNTIME_DIR: rtRoot }, () =>
      inGatewayDataDir(dataRoot, () => {
        // P1-5: 换主机时未移除 ***@ 占位符必须拒绝（400），绝不把字面 *** 落盘为真实凭据
        saveNetworkConfig({ proxyMode: "custom", httpProxy: "http://alice:TopSecret99@proxy1.corp:8080" })
        let hostChangeErr: unknown
        try {
          saveNetworkConfig({ httpProxy: "http://***@proxy2.corp:8080" })
        } catch (e) { hostChangeErr = e }
        expect(hostChangeErr).toBeInstanceOf(NetworkStorageError)
        expect((hostChangeErr as NetworkStorageError).status).toBe(400)

        // P1-4: 混合清理 ["download_cache", "trash"] 时 trash 为符号链接必须先预检拦截，绝不半清理 download_cache
        if (process.platform !== "win32") {
          let partialErr: unknown
          try {
            cleanStorageTargets(["download_cache", "trash"])
          } catch (e) { partialErr = e }
          expect(partialErr).toBeInstanceOf(NetworkStorageError)
          expect((partialErr as NetworkStorageError).status).toBe(400)
          expect(existsSync(path.join(rtRoot, "cache", "keep.whl"))).toBe(true)
        }
      }),
    )
  })
})
