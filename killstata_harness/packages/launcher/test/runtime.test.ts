import { afterAll, afterEach, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { pythonBin } from "../../../apps/gateway/src/env"

const root = path.resolve(import.meta.dir, "../../..")
const cache = path.join(root, ".cache"); mkdirSync(cache, { recursive: true })
const base = mkdtempSync(path.join(cache, "python-bootstrap-fixture-"))
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
afterAll(() => rmSync(base, { recursive: true, force: true }))
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
let manifest: any
const target = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-${process.platform === "darwin" ? "apple-darwin" : "unknown-linux-gnu"}`

async function fixture(mode: "success" | "fail" | "wait" | "wrong-version" | "no-uv" | "real-python" = "success") {
  expect(existsSync(path.join(root, "packages/launcher/src/runtime.ts")), "Python bootstrap is missing").toBe(true)
  const api = await import("../src/runtime")
  const dir = path.join(base, "release")
  if (!manifest) {
    const { buildRelease } = await import("../../../scripts/release")
    manifest = await buildRelease({ outDir: dir, bunNoticePath: path.join(root, "licenses", `Bun-v${Bun.version}-LICENSE.md`) })
  }
  // 合成可信发行物：fake uv只写自有runtime，绝不触达模型或全局Python。
  const m = structuredClone(manifest)
  if (mode !== "no-uv") {
    const health = JSON.stringify({ version: [3, 12, 13], packages: { synthetic: "1.0" } })
    const interpreter = pythonBin().replaceAll("'", "'\"'\"'")
    const script = `#!/bin/sh\nset -eu\nif [ "$1" = "--version" ]; then echo 'uv ${mode === "wrong-version" ? "9.9.9" : "0.11.26"} (fixture ${target})'; exit 0; fi\n/bin/mkdir -p "$UV_CACHE_DIR"\necho "$*" >> "$UV_CACHE_DIR/uv-calls.log"\nif [ "$1" = "venv" ]; then\n  for last do :; done\n  /bin/mkdir -p "$last/bin"\n  /bin/cat > "$last/bin/python" <<'PYTHON'\n#!/bin/sh\necho 'KILLSTATA_RUNTIME_HEALTH=${health}'\nPYTHON\n  /bin/chmod 755 "$last/bin/python"\nfi\nif [ "$1" = "pip" ]; then\n  ${mode === "fail" ? "echo synthetic-dependency-failure >&2; exit 4" : mode === "wait" ? "exec /bin/sleep 60" : ":"}\nfi\n`
    const uv = path.join(dir, "runtime/uv"), notice = path.join(dir, "licenses/uv-NOTICE.md")
    const effective = mode === "real-python" ? script.replace(`echo 'KILLSTATA_RUNTIME_HEALTH=${health}'`, `exec '${interpreter}' "$@"`) : script
    writeFileSync(uv, effective); chmodSync(uv, 0o755); writeFileSync(notice, "synthetic test fixture license\n"); chmodSync(notice, 0o644)
    m.files.push(...[["runtime/uv", 0o755], ["licenses/uv-NOTICE.md", 0o644]].map(([p, mode]) => { const bytes = readFileSync(path.join(dir, p as string)); return { path: p, mode, size: bytes.length, sha256: sha(bytes) } }))
    m.python.provisioner = { kind: "uv", path: "runtime/uv", version: "0.11.26", target, notice: "licenses/uv-NOTICE.md" }
  } else {
    rmSync(path.join(dir, "runtime/uv"), { force: true }); rmSync(path.join(dir, "licenses/uv-NOTICE.md"), { force: true })
  }
  writeFileSync(path.join(dir, "release-manifest.json"), JSON.stringify(m))
  const temp = mkdtempSync(path.join(cache, "runtime 中文 space ")); dirs.push(temp)
  const dataRoot = path.join(temp, "data"); mkdirSync(dataRoot); writeFileSync(path.join(dataRoot, "study.txt"), "keep-study")
  const options = { installRoot: path.join(temp, "install"), dataRoot, expectedManifestSha256: sha(readFileSync(path.join(dir, "release-manifest.json"))) }
  return { ...api, source: dir, options, temp }
}

test("随包uv创建最终位置环境，无全局依赖、无提前激活，重复准备只复核", async () => {
  const f = await fixture(); const phases: string[] = []
  const a = await f.prepareLocalRelease(f.source, { ...f.options, onProgress: (p) => phases.push(p) })
  expect(a.status).toBe("runtime_ready")
  expect(a.python).toBe(path.join(a.environmentDir, "venv/bin/python"))
  expect(existsSync(path.join(a.environmentDir, "ready.json"))).toBe(true)
  expect(phases).toEqual(["checking", "python", "dependencies", "verifying", "ready"])
  const calls = readFileSync(path.join(a.runtimeRoot, "cache/uv-calls.log"), "utf8")
  const b = await f.prepareLocalRelease(f.source, f.options)
  expect(b.environmentDir).toBe(a.environmentDir)
  expect(readFileSync(path.join(a.runtimeRoot, "cache/uv-calls.log"), "utf8")).toBe(calls)
  expect(existsSync(path.join(f.options.installRoot, "current.json"))).toBe(false)
  expect(readFileSync(path.join(f.options.dataRoot, "study.txt"), "utf8")).toBe("keep-study")
}, 30_000)

test("依赖失败不给ready或激活，保留旧版本和研究", async () => {
  const f = await fixture("fail"); mkdirSync(f.options.installRoot); writeFileSync(path.join(f.options.installRoot, ".killstata-install.json"), '{"schema":"killstata_install_root","version":1}')
  writeFileSync(path.join(f.options.installRoot, "current.json"), '{"id":"old"}')
  await expect(f.prepareLocalRelease(f.source, f.options)).rejects.toThrow(/synthetic-dependency-failure|dependency|dependencies/i)
  expect(readFileSync(path.join(f.options.installRoot, "current.json"), "utf8")).toBe('{"id":"old"}')
  expect(readFileSync(path.join(f.options.dataRoot, "study.txt"), "utf8")).toBe("keep-study")
}, 30_000)

test("取消实际uv子进程后可重试，取消时不签发就绪", async () => {
  const f = await fixture("wait"); const ctrl = new AbortController(); let owner: any
  const promise = f.prepareLocalRelease(f.source, { ...f.options, signal: ctrl.signal, onProgress: (p) => { if (p === "dependencies") setTimeout(() => {
    const envs = path.join(f.options.installRoot, "runtime/environments"), id = readdirSync(envs)[0]
    owner = JSON.parse(readFileSync(path.join(envs, id, ".prepare.lock"), "utf8")); ctrl.abort()
  }, 100) } })
  await expect(promise).rejects.toThrow(/abort|cancel|取消/i)
  expect(owner.state).toBe("running"); expect(owner.processGroup).toBeGreaterThan(0)
  // 同一资产未变；只请求取消前的准备，锁须释放，重试仍能进入实际依赖步骤。
  const again = new AbortController()
  await expect(f.prepareLocalRelease(f.source, { ...f.options, signal: again.signal, onProgress: (p) => { if (p === "dependencies") again.abort() } })).rejects.toThrow(/abort|cancel|取消/i)
}, 10000)

test("缺随包uv明确拒绝，不回退全局uv", async () => {
  const f = await fixture("no-uv")
  await expect(f.prepareLocalRelease(f.source, f.options)).rejects.toThrow(/provisioner|bundled.*uv|随包/i)
}, 30_000)

test("uv实际版本与清单不符时拒绝创建环境", async () => {
  const f = await fixture("wrong-version")
  await expect(f.prepareLocalRelease(f.source, f.options)).rejects.toThrow(/uv.*version|版本/i)
}, 30_000)

test("已就绪环境的Python输出变化时拒绝复用，不原地升级", async () => {
  const f = await fixture(); const ready = await f.prepareLocalRelease(f.source, f.options)
  writeFileSync(ready.python, "#!/bin/sh\necho corrupted-python\n")
  await expect(f.prepareLocalRelease(f.source, f.options)).rejects.toThrow(/health|integrity|changed|校验/i)
  expect(readFileSync(ready.python, "utf8")).toContain("corrupted-python")
}, 30_000)

test("并发准备同一环境时第二个请求拒绝，不抢占在途安装", async () => {
  const f = await fixture("wait"); const ctrl = new AbortController(); let started!: () => void
  const running = new Promise<void>((resolve) => started = resolve)
  const first = f.prepareLocalRelease(f.source, { ...f.options, signal: ctrl.signal, onProgress: (p) => { if (p === "dependencies") started() } })
  await running
  try { await expect(f.prepareLocalRelease(f.source, f.options)).rejects.toThrow(/busy|progress|running|准备中/i) }
  finally { ctrl.abort(); await expect(first).rejects.toThrow(/abort|cancel|取消/i) }
}, 10000)

test("运行时目录符号链接不能转写研究目录", async () => {
  const f = await fixture(); const { symlinkSync } = await import("node:fs")
  mkdirSync(f.options.installRoot); writeFileSync(path.join(f.options.installRoot, ".killstata-install.json"), '{"schema":"killstata_install_root","version":1}')
  symlinkSync(f.options.dataRoot, path.join(f.options.installRoot, "runtime"))
  await expect(f.prepareLocalRelease(f.source, f.options)).rejects.toThrow(/unsafe|symbolic|目录/i)
  expect(readFileSync(path.join(f.options.dataRoot, "study.txt"), "utf8")).toBe("keep-study")
}, 30_000)

test("真实隔离Python健康检查不向不可变发行目录写字节码", async () => {
  // 仅此探针复用开发Python检验-I/-B语义；完整新Python由CLI整链单独验证。
  const f = await fixture("real-python"), ready = await f.prepareLocalRelease(f.source, f.options)
  const { verifyRelease } = await import("../../../scripts/release-manifest")
  expect(existsSync(path.join(ready.release.directory, "engine/src/killstata_econometrics_engine/__pycache__"))).toBe(false)
  await expect(verifyRelease(ready.release.directory, { expectedManifestSha256: ready.release.id })).resolves.toHaveProperty("schema", "killstata_release")
  await expect(f.prepareLocalRelease(f.source, f.options)).resolves.toHaveProperty("environmentId", ready.environmentId)
}, 120000)

test("Windows venv路径与最小受管引导环境变量保留核心Win32键且不泄露密钥", async () => {
  const { venvPythonPath, buildBootstrapEnv } = await import("../src/runtime")
  expect(venvPythonPath("C:\\Users\\alice\\AppData\\Local\\Kausal\\runtime\\environments\\abc", "win32")).toBe(
    "C:\\Users\\alice\\AppData\\Local\\Kausal\\runtime\\environments\\abc\\venv\\Scripts\\python.exe",
  )
  expect(venvPythonPath("/tmp/env", "darwin")).toBe("/tmp/env/venv/bin/python")

  const posixEnv = buildBootstrapEnv("/opt/kausal/runtime", "darwin", { DEEPSEEK_API_KEY: "secret-1234", HOME: "/Users/alice" })
  expect(posixEnv).toEqual({
    PATH: "/usr/bin:/bin",
    HOME: "/opt/kausal/runtime/home",
    UV_CACHE_DIR: "/opt/kausal/runtime/cache",
    UV_PYTHON_INSTALL_DIR: "/opt/kausal/runtime/python",
    UV_NO_CONFIG: "1",
    UV_PYTHON_PREFERENCE: "only-managed",
    PYTHONDONTWRITEBYTECODE: "1",
  })

  const winEnv = buildBootstrapEnv("C:\\Users\\alice\\AppData\\Local\\Kausal\\runtime", "win32", {
    SystemRoot: "C:\\Windows",
    SYSTEMDRIVE: "C:",
    WINDIR: "C:\\Windows",
    TEMP: "C:\\Temp",
    TMP: "C:\\Temp",
    USERPROFILE: "C:\\Users\\alice",
    PATHEXT: ".COM;.EXE;.BAT",
    comspec: "C:\\Windows\\System32\\cmd.exe",
    LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
    APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
    OS: "Windows_NT",
    DEEPSEEK_API_KEY: "sk-secret-must-not-pass",
    CUSTOM_TOKEN: "tok-must-not-pass",
  })
  expect(winEnv.SystemRoot).toBe("C:\\Windows")
  expect(winEnv.SYSTEMDRIVE).toBe("C:")
  expect(winEnv.ComSpec).toBe("C:\\Windows\\System32\\cmd.exe")
  expect(winEnv.TEMP).toBe("C:\\Temp")
  expect(winEnv.USERPROFILE).toBe("C:\\Users\\alice")
  expect(winEnv.PATH).toBe("C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem;C:\\Windows\\System32\\WindowsPowerShell\\v1.0")
  expect(winEnv.HOME).toBe("C:\\Users\\alice\\AppData\\Local\\Kausal\\runtime\\home")
  expect(winEnv.DEEPSEEK_API_KEY).toBeUndefined()
  expect(winEnv.CUSTOM_TOKEN).toBeUndefined()
})

test.each([false, true])("随包锁离线建环（模拟 uv 失败=%s）", async (dependencyFails) => {
  const { Zip, ZipPassThrough } = await import("fflate")
  const f = await fixture(dependencyFails ? "fail" : "success")
  const dir = mkdtempSync(path.join(cache, "offline-release-"))
  dirs.push(dir)
  const { cpSync } = await import("node:fs")
  cpSync(f.source, dir, { recursive: true })
  const m = JSON.parse(readFileSync(path.join(dir, "release-manifest.json"), "utf8"))

  // 打包包含 bin/python3 的合成 Python ZIP 与 wheelhouse
  const chunks: Uint8Array[] = []
  const z = new Zip((err, data) => { if (err) throw err; chunks.push(data) })
  const pyEntry = new ZipPassThrough("bin/python3")
  z.add(pyEntry)
  const health = JSON.stringify({ version: [3, 12, 13], packages: { synthetic: "1.0" } })
  pyEntry.push(Buffer.from(`#!/bin/sh\necho 'KILLSTATA_RUNTIME_HEALTH=${health}'\n`), true)
  z.end()
  const pyZipBytes = Buffer.concat(chunks)
  const pyZipPath = path.join(dir, "runtime/python-3.12-fixture.zip")
  writeFileSync(pyZipPath, pyZipBytes)
  const pyZipSha = sha(pyZipBytes)

  const whDir = path.join(dir, "runtime/wheelhouse")
  mkdirSync(whDir, { recursive: true })
  const whFile = path.join(whDir, "synthetic-1.0.0-py3-none-any.whl")
  writeFileSync(whFile, "PK\x03\x04synthetic-wheel")
  const lockPath = "runtime/wheelhouse/win-requirements.lock"
  const lock = Buffer.from("synthetic==1.0\n")
  writeFileSync(path.join(dir, lockPath), lock)
  m.files.push(
    { path: "runtime/python-3.12-fixture.zip", mode: 0o644, size: pyZipBytes.length, sha256: pyZipSha },
    { path: "runtime/wheelhouse/synthetic-1.0.0-py3-none-any.whl", mode: 0o644, size: readFileSync(whFile).length, sha256: sha(readFileSync(whFile)) },
    { path: lockPath, mode: 0o644, size: lock.length, sha256: sha(lock) },
  )
  m.python.bundledPython = { path: "runtime/python-3.12-fixture.zip", sha256: pyZipSha, version: "3.12.13" }
  m.python.wheelhouse = { dir: "runtime/wheelhouse", count: 1, lockPath, lockSha256: sha(lock) }
  writeFileSync(path.join(dir, "release-manifest.json"), JSON.stringify(m))
  const expectedSha = sha(readFileSync(path.join(dir, "release-manifest.json")))

  const customRuntime = path.join(f.temp, "portable-runtime")
  const statuses: string[] = []
  const preparation = f.prepareLocalRelease(dir, {
    ...f.options,
    expectedManifestSha256: expectedSha,
    inPlace: true,
    runtimeRoot: customRuntime,
    onStatus: (msg) => statuses.push(msg),
  })
  if (dependencyFails) {
    await expect(preparation).rejects.toThrow(/随包计算环境安装失败.*\n.*synthetic-dependency-failure/s)
    const uvCalls = readFileSync(path.join(customRuntime, "cache/uv-calls.log"), "utf8")
    expect(uvCalls.split("\n").filter((line) => line.startsWith("pip install"))).toHaveLength(1)
    expect(statuses.join("\n")).not.toContain("镜像")
    return
  }
  const ready = await preparation
  expect(ready.runtimeRoot).toBe(customRuntime)
  expect(ready.release.directory).toBe(realpathSyncOrRaw(dir))
  const uvCalls = readFileSync(path.join(customRuntime, "cache/uv-calls.log"), "utf8")
  expect(uvCalls).toContain("--offline --no-python-downloads --python")
  expect(uvCalls).toContain("--offline --no-index --find-links")
  expect(uvCalls).toContain(`-r ${path.join(ready.release.directory, lockPath)}`)
  expect(statuses.some((s) => s.includes("正在解压随包 Python"))).toBe(true)
  expect(statuses.some((s) => s.includes("正在创建隔离计算环境"))).toBe(true)
  expect(statuses.some((s) => s.includes("正在离线安装"))).toBe(true)
  expect(statuses.some((s) => s.includes("正在准备就绪"))).toBe(true)

  // 篡改随包 Python ZIP 时必须拒绝
  writeFileSync(pyZipPath, "corrupted-zip")
  await expect(
    f.prepareLocalRelease(dir, { ...f.options, expectedManifestSha256: expectedSha, inPlace: true, runtimeRoot: path.join(f.temp, "bad-rt") }),
  ).rejects.toThrow(/SHA-256|mismatch|hash/i)
}, 30_000)

test("在线兜底优先使用清华TUNA与npmmirror国内镜像，失败时自动回退官方源", async () => {
  const f = await fixture()
  const uvPath = path.join(f.source, "runtime/uv")
  const health = JSON.stringify({ version: [3, 12, 13], packages: { synthetic: "1.0" } })
  const script = `#!/bin/sh
set -eu
if [ "$1" = "--version" ]; then echo 'uv 0.11.26 (fixture ${target})'; exit 0; fi
/bin/mkdir -p "$UV_CACHE_DIR"
echo "$*|MIRROR=\${UV_PYTHON_INSTALL_MIRROR:-none}" >> "$UV_CACHE_DIR/mirror-calls.log"
if [ "$1" = "venv" ]; then
  if [ -n "\${UV_PYTHON_INSTALL_MIRROR:-}" ]; then echo "mirror down" >&2; exit 1; fi
  for last do :; done
  /bin/mkdir -p "$last/bin"
  /bin/cat > "$last/bin/python" <<'PYTHON'
#!/bin/sh
echo 'KILLSTATA_RUNTIME_HEALTH=${health}'
PYTHON
  /bin/chmod 755 "$last/bin/python"
fi
if [ "$1" = "pip" ]; then
  case "$*" in
    *pypi.tuna.tsinghua.edu.cn*) echo "tuna down" >&2; exit 1 ;;
  esac
fi
`
  writeFileSync(uvPath, script)
  chmodSync(uvPath, 0o755)
  const m = JSON.parse(readFileSync(path.join(f.source, "release-manifest.json"), "utf8"))
  const uvBytes = readFileSync(uvPath)
  const uvEntry = m.files.find((x: any) => x.path === "runtime/uv")
  uvEntry.size = uvBytes.length
  uvEntry.sha256 = sha(uvBytes)
  writeFileSync(path.join(f.source, "release-manifest.json"), JSON.stringify(m))
  const expectedSha = sha(readFileSync(path.join(f.source, "release-manifest.json")))

  const statuses: string[] = []
  const ready = await f.prepareLocalRelease(f.source, {
    ...f.options,
    expectedManifestSha256: expectedSha,
    onStatus: (msg) => statuses.push(msg),
  })
  const calls = readFileSync(path.join(ready.runtimeRoot, "cache/mirror-calls.log"), "utf8")
  expect(calls).toContain("MIRROR=https://registry.npmmirror.com/-/binary/python-build-standalone")
  expect(calls).toContain("MIRROR=none")
  expect(calls).toContain("https://pypi.tuna.tsinghua.edu.cn/simple")
  expect(calls).toContain("https://pypi.org/simple")
  expect(statuses.some((s) => s.includes("回退官方"))).toBe(true)
}, 30_000)

function realpathSyncOrRaw(p: string) {
  const { realpathSync } = require("node:fs")
  return realpathSync(p)
}
