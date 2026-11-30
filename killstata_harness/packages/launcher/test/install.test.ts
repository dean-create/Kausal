import { afterAll, afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../..")
const cache = path.join(root, ".cache"); mkdirSync(cache, { recursive: true })
const releaseBase = mkdtempSync(path.join(cache, "launcher-source-"))
let release: { dir: string; sha: string; asset: string } | undefined
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
afterAll(() => rmSync(releaseBase, { recursive: true, force: true }))

async function subject() {
  expect(existsSync(path.join(root, "packages/launcher/src/install.ts")), "local installer is missing").toBe(true)
  const installer = await import("../src/install")
  if (!release) {
    const { buildRelease } = await import("../../../scripts/release")
    const dir = path.join(releaseBase, "release")
    const manifest = await buildRelease({ outDir: dir, bunNoticePath: path.join(root, "licenses", `Bun-v${Bun.version}-LICENSE.md`) })
    release = { dir, sha: createHash("sha256").update(readFileSync(path.join(dir, "release-manifest.json"))).digest("hex"), asset: manifest.python.requirements }
  }
  return { ...installer, release }
}
function destination() {
  const base = mkdtempSync(path.join(cache, "launcher 中文 space ")); dirs.push(base)
  const dataRoot = path.join(base, "research-data"); mkdirSync(dataRoot)
  writeFileSync(path.join(dataRoot, "study.txt"), "keep-research")
  return { base, dataRoot, installRoot: path.join(base, "install") }
}

test("本地安装按可信清单摘要选择版本，研究数据不变且不提前激活", async () => {
  const { installLocalRelease, release } = await subject(); const f = destination()
  const installed = await installLocalRelease(release.dir, { ...f, expectedManifestSha256: release.sha })
  expect(installed.id).toBe(release.sha)
  expect(installed.status).toBe("assets_installed")
  expect(installed.directory).toBe(path.join(f.installRoot, "versions", release.sha))
  expect(readFileSync(path.join(installed.directory, "release-manifest.json"))).toEqual(readFileSync(path.join(release.dir, "release-manifest.json")))
  expect(installed.manifest).toEqual(JSON.parse(readFileSync(path.join(installed.directory, "release-manifest.json"), "utf8")))
  expect(readFileSync(path.join(f.dataRoot, "study.txt"), "utf8")).toBe("keep-research")
  expect(existsSync(path.join(f.installRoot, "current.json"))).toBe(false)
}, 30_000)

test("同一版本重复安装先核完整性并复用，不产生第二个版本", async () => {
  const { installLocalRelease, release } = await subject(); const f = destination()
  const opts = { ...f, expectedManifestSha256: release.sha }
  const a = await installLocalRelease(release.dir, opts), b = await installLocalRelease(release.dir, opts)
  expect(b.directory).toBe(a.directory)
  expect(readdirSync(path.join(f.installRoot, "versions"))).toEqual([release.sha])
  expect(readdirSync(f.installRoot).some((x) => x.startsWith(".pending-"))).toBe(false)
}, 30_000)

test("错误或缺失可信摘要在创建安装目标前拒绝", async () => {
  const { installLocalRelease, release } = await subject(); const f = destination()
  for (const digest of ["0".repeat(64), "", "../unsafe"]) {
    await expect(installLocalRelease(release.dir, { ...f, expectedManifestSha256: digest })).rejects.toThrow(/digest|hash|摘要/i)
    expect(existsSync(f.installRoot)).toBe(false)
  }
}, 30_000)

test("源资产损坏拒绝安装，不生成有效版本", async () => {
  const { installLocalRelease, release } = await subject(); const f = destination()
  const file = path.join(release.dir, release.asset), bytes = readFileSync(file)
  try {
    writeFileSync(file, "corrupt")
    await expect(installLocalRelease(release.dir, { ...f, expectedManifestSha256: release.sha })).rejects.toThrow(/hash|size|mismatch|摘要/i)
    expect(existsSync(f.installRoot)).toBe(false)
  } finally { writeFileSync(file, bytes) }
}, 30_000)

test("非空未知目录不得被认领为安装根", async () => {
  const { installLocalRelease, release } = await subject(); const f = destination()
  mkdirSync(f.installRoot); writeFileSync(path.join(f.installRoot, "user.txt"), "keep-user")
  await expect(installLocalRelease(release.dir, { ...f, expectedManifestSha256: release.sha })).rejects.toThrow(/owned|empty|安装根/i)
  expect(readdirSync(f.installRoot)).toEqual(["user.txt"])
  expect(readFileSync(path.join(f.installRoot, "user.txt"), "utf8")).toBe("keep-user")
}, 30_000)

test("安装根不能占用数据根、其祖先或研究工作区", async () => {
  const { installLocalRelease, release } = await subject(); const f = destination()
  const targets = [f.dataRoot, f.base, path.parse(f.base).root, path.join(f.dataRoot, "workspaces/example/outputs")]
  if (process.platform === "darwin" || process.platform === "win32") targets.push(path.join(f.dataRoot, "WORKSPACES/example/outputs"))
  for (const installRoot of targets) {
    await expect(installLocalRelease(release.dir, { ...f, installRoot, expectedManifestSha256: release.sha })).rejects.toThrow(/research|data|研究|数据/i)
  }
  expect(readFileSync(path.join(f.dataRoot, "study.txt"), "utf8")).toBe("keep-research")
}, 30_000)

test("已有版本损坏时拒绝复用或覆盖", async () => {
  const { installLocalRelease, release } = await subject(); const f = destination(); const opts = { ...f, expectedManifestSha256: release.sha }
  const installed = await installLocalRelease(release.dir, opts)
  const file = path.join(installed.directory, release.asset); writeFileSync(file, "keep-damaged-for-inspection")
  await expect(installLocalRelease(release.dir, opts)).rejects.toThrow(/hash|size|mismatch|corrupt/i)
  expect(readFileSync(file, "utf8")).toBe("keep-damaged-for-inspection")
}, 30_000)

test("已有版本清单字节改变时不能复用旧身份，即使JSON语义未变", async () => {
  const { installLocalRelease, release } = await subject(); const f = destination(); const opts = { ...f, expectedManifestSha256: release.sha }
  const installed = await installLocalRelease(release.dir, opts)
  const file = path.join(installed.directory, "release-manifest.json")
  writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, "utf8"))))
  await expect(installLocalRelease(release.dir, opts)).rejects.toThrow(/SHA|digest|hash/i)
}, 30_000)

test("符号链接安装根和数据目录断链不能绕过研究目录保护", async () => {
  const { installLocalRelease, release } = await subject(); const f = destination()
  const alias = path.join(f.base, "install-alias"); symlinkSync(f.dataRoot, alias)
  await expect(installLocalRelease(release.dir, { ...f, installRoot: alias, expectedManifestSha256: release.sha })).rejects.toThrow()
  const danglingData = path.join(f.base, "dangling-data"); symlinkSync(f.installRoot, danglingData)
  await expect(installLocalRelease(release.dir, { ...f, dataRoot: danglingData, expectedManifestSha256: release.sha })).rejects.toThrow()
  expect(existsSync(f.installRoot)).toBe(false)
  expect(readFileSync(path.join(f.dataRoot, "study.txt"), "utf8")).toBe("keep-research")
}, 30_000)

test("实际Node消费者可安装本地资产，无全局Bun且不触发构建CLI", async () => {
  const { release } = await subject(); const f = destination()
  const entry = path.join(f.base, "entry.ts"), bundle = path.join(f.base, "installer.mjs")
  writeFileSync(entry, `import { installLocalRelease } from ${JSON.stringify(path.join(root, "packages/launcher/src/install.ts"))};\nconsole.log(JSON.stringify(await installLocalRelease(process.argv[2], JSON.parse(process.argv[3]))));\n`)
  const built = await Bun.build({ entrypoints: [entry], target: "node", format: "esm", minify: false })
  expect(built.success).toBe(true); writeFileSync(bundle, new Uint8Array(await built.outputs[0]!.arrayBuffer()))
  const node = Bun.which("node"); expect(node).toBeTruthy()
  const r = Bun.spawnSync([node!, bundle, release.dir, JSON.stringify({ ...f, expectedManifestSha256: release.sha })], { cwd: f.base, env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" })
  expect(r.exitCode, r.stderr.toString()).toBe(0)
  expect(JSON.parse(r.stdout.toString()).status).toBe("assets_installed")
}, 30_000)
