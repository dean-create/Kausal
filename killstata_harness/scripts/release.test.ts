// S01a1：发行目录真实重定位；所有模型请求只进入本机假上游。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { pythonBin, runtimeDir } from "../apps/gateway/src/env"
import { UV_VERSION, type UvProvisioner, type UvTarget } from "./release-manifest"
import { resolveBunNoticePath } from "./release-win"

const root = path.resolve(import.meta.dir, "..")
mkdirSync(path.join(root, ".cache"), { recursive: true })
const base = mkdtempSync(path.join(root, ".cache/release-layout-"))
afterAll(() => rmSync(base, { recursive: true, force: true }))
const evidence = path.join(base, "evidence"); mkdirSync(evidence, { recursive: true })
const notice = resolveBunNoticePath(root)
writeFileSync(path.join(base, "credentials.json"), "synthetic-release-private-secret")
writeFileSync(path.join(base, ".env"), "DEEPSEEK_API_KEY=synthetic-release-private-secret\n")
const builder = async () => {
  expect(existsSync(path.join(root, "scripts/release.ts")), "release builder is missing").toBe(true)
  return import("./release")
}

describe("local release directory", () => {
  test("missing assets and unsafe output are refused before publication", async () => {
    const { buildRelease } = await builder()
    const missing = path.join(base, "missing-source"); mkdirSync(missing)
    await expect(buildRelease({ sourceRoot: missing, outDir: path.join(base, "missing-out"), bunNoticePath: notice })).rejects.toThrow(/missing/i)
    expect(existsSync(path.join(base, "missing-out"))).toBe(false)
    await expect(buildRelease({ sourceRoot: root, outDir: root, bunNoticePath: notice })).rejects.toThrow(/output/i)
  })

  test("relocated bundle serves authenticated Web and runs tools plus its real Stop Hook", async () => {
    const { buildRelease, verifyRelease } = await builder()
    const out = path.join(base, "original")
    const built = await buildRelease({ sourceRoot: root, outDir: out, bunNoticePath: notice })
    expect(built.python.status).toBe("bootstrap_required")
    expect(built.codex.version).toBe("0.180.0")
    expect(built.files.some((f: any) => /engine\/src\/.+\.py$/.test(f.path))).toBe(true)
    expect(built.files.some((f: any) => f.path === "runtime/bun")).toBe(true)
    expect(built.files.some((f: any) => f.path.startsWith("licenses/"))).toBe(true)
    expect(built.files.some((f: any) => /(^|\/)(\.env|credentials\.json|auth\.json|tests|evals)(\/|$)/.test(f.path))).toBe(false)
    expect(existsSync(path.join(out, "engine/tests/data"))).toBe(false)
    expect(existsSync(path.join(out, path.relative(root, path.join(base, "credentials.json"))))).toBe(false)
    const moved = path.join(base, "已搬走 release with spaces"); renameSync(out, moved)
    expect((await verifyRelease(moved)).files).toHaveLength(built.files.length)
    const verifier = await Bun.build({ entrypoints: [path.join(root, "scripts/release.ts")], target: "node", format: "esm", packages: "bundle" })
    expect(verifier.success).toBe(true)
    const verifierFile = path.join(base, "node-verifier.mjs"); await Bun.write(verifierFile, verifier.outputs[0]!)
    const node = Bun.which("node"); expect(node).not.toBeNull()
    const verified = Bun.spawnSync([node!, "--input-type=module", "-e", "const m=await import(process.argv[1]); await m.verifyRelease(process.argv[2]); console.log('node-verifier-ok')", pathToFileURL(verifierFile).href, moved], { stdout: "pipe", stderr: "pipe" })
    expect(verified.exitCode, verified.stderr.toString()).toBe(0)
    expect(verified.stdout.toString()).toContain("node-verifier-ok")
    const d = (delta: any, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] })
    const sse = (...xs: any[]) => xs.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
    const say = (content: string) => sse(d({ content }), d({}, "stop"), "[DONE]")
    const table = "| 变量 | 系数 | 标准误 |\n|---|---:|---:|\n| x | 0.123 | 0.045 |"
    const replies = [
      sse(d({ tool_calls: [{ index: 0, id: "release-tool", type: "function", function: { name: "exec_command", arguments: JSON.stringify({ cmd: "python -c \"from pathlib import Path; Path('release-smoke.txt').write_text('release-roundtrip-ok'); print('release-roundtrip-ok')\"", yield_time_ms: 1000 }) } }] }), d({}, "tool_calls"), "[DONE]"),
      say(table), say("已完成本地工具检查。"),
    ]
    const requests: any[] = []
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      requests.push(await req.json()); return new Response(replies.shift() ?? say("结束。"), { headers: { "content-type": "text/event-stream" } })
    } })
    const data = path.join(base, "data")
    const child = Bun.spawn([path.join(moved, "runtime/bun"), "--no-env-file", path.join(moved, built.entrypoint)], {
      cwd: base, env: { PATH: "/usr/bin:/bin", PORT: "0", KILLSTATA_DATA_DIR: data, KILLSTATA_RUNTIME_DIR: runtimeDir(), KILLSTATA_PYTHON: pythonBin(), DEEPSEEK_API_KEY: "release-test-only", UPSTREAM_BASE_URL: `http://127.0.0.1:${upstream.port}/v1` }, stdout: "pipe", stderr: "pipe",
    })
    let stdout = "", stderr = ""
    const collect = async (stream: ReadableStream<Uint8Array>, append: (t: string) => void) => { for await (const c of stream) append(new TextDecoder().decode(c)) }
    void collect(child.stdout, (x) => stdout += x); void collect(child.stderr, (x) => stderr += x)
    const wait = async <T>(fn: () => T | undefined, label: string, ms = 60000): Promise<T> => { const started = Date.now(); for (;;) { const value = fn(); if (value !== undefined) return value; if (Date.now() - started > ms) throw new Error(`${label}: ${stderr.slice(-1200)}`); await Bun.sleep(25) } }
    const ctrl = new AbortController()
    try {
      const launch = await wait(() => stdout.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/)?.[0], "launch")
      const origin = new URL(launch).origin
      expect((await fetch(origin + "/api/health")).status).toBe(401)
      const auth = await fetch(launch, { redirect: "manual" }); expect(auth.status).toBe(302)
      const cookie = auth.headers.get("set-cookie")!.split(";")[0]!
      const headers = { origin, cookie, "content-type": "application/json" }
      const post = (p: string, body: unknown) => fetch(origin + p, { method: "POST", headers, body: JSON.stringify(body) })
      expect((await (await fetch(origin + "/api/health", { headers })).json()).ok).toBe(true)
      expect((await fetch(origin + "/", { headers })).status).toBe(200)
      const ws = (await (await post("/api/workspaces", { name: "release-smoke" })).json()).id
      const events: any[] = []
      const res = await fetch(`${origin}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
      void (async () => { let buf = ""; try { for await (const chunk of res.body!) { buf += new TextDecoder().decode(chunk); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const block = buf.slice(0, i); buf = buf.slice(i + 2); const line = block.split("\n").find((l) => l.startsWith("data: ")); if (line) events.push(JSON.parse(line.slice(6))) } } } catch {} })()
      await wait(() => events.find((e) => e.type === "worker.status" && e.status === "ready"), "worker ready")
      const tid = (await (await post(`/api/workspaces/${ws}/threads`, {})).json()).id
      expect((await post(`/api/workspaces/${ws}/threads/${tid}/turns`, { text: "执行工具然后给出合成结果表。" })).status).toBe(202)
      const done = await wait(() => events.find((e) => e.type === "turn.completed" && e.threadId === tid), "turn complete", 90000)
      expect(done.status).toBe("completed")
      expect(readFileSync(path.join(data, "workspaces", ws, "outputs/release-smoke.txt"), "utf8")).toBe("release-roundtrip-ok")
      expect(requests).toHaveLength(3)
      expect(JSON.stringify(requests[1].messages)).toContain("release-roundtrip-ok")
      expect(JSON.stringify(requests[2].messages)).toContain("没有成功调用 research_deliver")
      expect(existsSync(path.join(data, "workspaces", ws, "codex-home/gate", `${done.turnId}.blocked`))).toBe(true)
      expect(events.some((e) => e.type === "notice" && /闸门.*(没有正常|不可用)/.test(e.message))).toBe(false)
      writeFileSync(path.join(evidence, "smoke.json"), JSON.stringify({ status: "passed", platform: process.platform, arch: process.arch, files: built.files.length, requests: requests.length, health: true, auth: true, workspace: true, toolRoundtrip: true, stopHook: true, providerCalls: 0 }, null, 2) + "\n")
    } finally {
      ctrl.abort(); child.kill("SIGTERM"); const timer = setTimeout(() => child.kill("SIGKILL"), 5000); await child.exited; clearTimeout(timer); upstream.stop(true)
    }
    const manifestPath = path.join(moved, "release-manifest.json")
    const manifest = readFileSync(manifestPath, "utf8")
    const asset = built.files.find((f: any) => f.path.endsWith("base-instructions.md"))!
    const content = readFileSync(path.join(moved, asset.path))
    writeFileSync(path.join(moved, asset.path), "corrupted")
    await expect(verifyRelease(moved)).rejects.toThrow(/hash|size/i)
    writeFileSync(path.join(moved, asset.path), content)
    renameSync(path.join(moved, asset.path), path.join(moved, asset.path) + ".missing")
    await expect(verifyRelease(moved)).rejects.toThrow(/missing/i)
    renameSync(path.join(moved, asset.path) + ".missing", path.join(moved, asset.path))
    const bad = JSON.parse(manifest); bad.files[0].path = "../outside-secret"
    writeFileSync(manifestPath, JSON.stringify(bad))
    await expect(verifyRelease(moved)).rejects.toThrow(/path/i)
    writeFileSync(manifestPath, manifest)
    writeFileSync(path.join(moved, "credentials.json"), "fake-secret-not-allowed")
    await expect(verifyRelease(moved)).rejects.toThrow(/unexpected/i)
    renameSync(path.join(moved, "credentials.json"), path.join(base, "rejected-credentials.json"))
    await verifyRelease(moved)
    writeFileSync(path.join(evidence, "artifact.json"), JSON.stringify({ directory: path.relative(root, moved), manifestSha256: new Bun.CryptoHasher("sha256").update(readFileSync(manifestPath)).digest("hex"), bunNotice: path.relative(root, notice) }, null, 2) + "\n")
  }, 180000)
})

describe("bundled uv provisioner", () => {
  const uvNotice = path.join(root, "licenses", `uv-v${UV_VERSION}-NOTICE.md`)
  const target: UvTarget = process.platform === "darwin" ? `${process.arch === "arm64" ? "aarch64" : "x86_64"}-apple-darwin` : `${process.arch === "arm64" ? "aarch64" : "x86_64"}-unknown-linux-gnu`
  const uvBin = (() => {
    const candidate = Bun.which("uv")
    if (candidate) {
      const probe = Bun.spawnSync([candidate, "--no-config", "--version"], { stdout: "pipe", stderr: "pipe" })
      const outText = probe.stdout.toString().trim()
      if (probe.exitCode === 0 && outText.startsWith(`uv ${UV_VERSION} `) && outText.includes(target)) return candidate
    }
    const shim = path.join(base, "pinned-uv")
    writeFileSync(shim, `#!/bin/sh\necho 'uv ${UV_VERSION} (test 2026-01-01 ${target})'\n`)
    chmodSync(shim, 0o755)
    return shim
  })()
  const provisioner: UvProvisioner = { kind: "uv", path: "runtime/uv", version: UV_VERSION, target, notice: "licenses/uv-NOTICE.md" }
  test("binary and license inputs must be paired", async () => {
    const { buildRelease } = await builder()
    await expect(buildRelease({ sourceRoot: root, outDir: path.join(base, "uv-binary-only"), bunNoticePath: notice, uvBinPath: uvBin })).rejects.toThrow(/uv.*pair|uv.*together/i)
    await expect(buildRelease({ sourceRoot: root, outDir: path.join(base, "uv-notice-only"), bunNoticePath: notice, uvNoticePath: uvNotice })).rejects.toThrow(/uv.*pair|uv.*together/i)
  })
  test("an incompatible trusted uv input is rejected before copying", async () => {
    const { buildRelease } = await builder(); const fake = path.join(base, "fake-uv")
    writeFileSync(fake, `#!/bin/sh\necho 'uv 9.9.9 (test 2026-01-01 ${target})'\n`); chmodSync(fake, 0o755)
    await expect(buildRelease({ sourceRoot: root, outDir: path.join(base, "uv-wrong-version"), bunNoticePath: notice, uvBinPath: fake, uvNoticePath: uvNotice })).rejects.toThrow(/uv.*version/i)
    expect(existsSync(path.join(base, "uv-wrong-version"))).toBe(false)
  })
  const out = path.join(base, "with-uv"); let original: string
  beforeAll(async () => {
    expect(uvBin).toBeTruthy()
    const { buildRelease } = await builder()
    await buildRelease({ sourceRoot: root, outDir: out, bunNoticePath: notice, uvBinPath: uvBin, uvNoticePath: uvNotice })
    original = readFileSync(path.join(out, "release-manifest.json"), "utf8")
  })
  afterAll(async () => {
    if (!existsSync(out)) return
    const { verifyRelease } = await builder(); const m = await verifyRelease(out)
    writeFileSync(path.join(evidence, "uv-artifact.json"), JSON.stringify({ directory: path.relative(root, out), manifestSha256: createHash("sha256").update(readFileSync(path.join(out, "release-manifest.json"))).digest("hex"), provisioner: m.python.provisioner }, null, 2) + "\n")
  })
  test("declares and runs its bundled uv without a global uv on PATH", async () => {
    const { verifyRelease } = await builder(); const m = await verifyRelease(out)
    expect(m.python.provisioner).toEqual(provisioner)
    const r = Bun.spawnSync([path.join(out, "runtime/uv"), "--no-config", "--version"], { cwd: base, env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" })
    expect(r.exitCode, r.stderr.toString()).toBe(0)
    expect(r.stdout.toString()).toMatch(/^uv 0\.11\.26 \(/)
    expect(r.stdout.toString()).toContain(target)
    expect(readFileSync(path.join(out, provisioner.notice), "utf8")).toBe(readFileSync(uvNotice, "utf8"))
  })
  const mutations: [string, (m: any) => void][] = [
    ["kind", (m) => m.python.provisioner.kind = "pip"],
    ["version", (m) => m.python.provisioner.version = "0.11.27"],
    ["binary path", (m) => m.python.provisioner.path = "LICENSE"],
    ["notice path", (m) => m.python.provisioner.notice = "LICENSE"],
    ["target", (m) => m.python.provisioner.target = "mips-unknown-linux-gnu"],
    ["cross-platform target", (m) => m.python.provisioner.target = process.platform === "darwin" ? "aarch64-unknown-linux-gnu" : "aarch64-apple-darwin"],
    ["cross-architecture target", (m) => m.python.provisioner.target = process.platform === "darwin" ? `${process.arch === "arm64" ? "x86_64" : "aarch64"}-apple-darwin` : `${process.arch === "arm64" ? "x86_64" : "aarch64"}-unknown-linux-gnu`],
    ["missing metadata", (m) => delete m.python.provisioner],
  ]
  for (const [label, mutate] of mutations) test(`rejects uv ${label}`, async () => {
    const { verifyRelease } = await builder(); const m = JSON.parse(original)
    m.python.provisioner ??= { ...provisioner }; mutate(m)
    writeFileSync(path.join(out, "release-manifest.json"), JSON.stringify(m))
    try { await expect(verifyRelease(out)).rejects.toThrow(/uv|provisioner/i) }
    finally { writeFileSync(path.join(out, "release-manifest.json"), original) }
  })
  for (const rel of ["runtime/uv", "licenses/uv-NOTICE.md"]) test(`rejects missing ${rel}`, async () => {
    const { verifyRelease } = await builder(); const file = path.join(out, rel)
    renameSync(file, file + ".missing")
    try { await expect(verifyRelease(out)).rejects.toThrow(/missing/i) }
    finally { renameSync(file + ".missing", file) }
  })
  test("rejects corrupted uv bytes", async () => {
    const { verifyRelease } = await builder(); const file = path.join(out, "runtime/uv"), bytes = readFileSync(file)
    writeFileSync(file, "corrupt")
    try { await expect(verifyRelease(out)).rejects.toThrow(/hash|size/i) }
    finally { writeFileSync(file, bytes) }
  })
  for (const [rel, mode] of [["runtime/uv", 0o644], ["licenses/uv-NOTICE.md", 0o755]] as const) test(`rejects coherent wrong permission for ${rel}`, async () => {
    const { verifyRelease } = await builder(); const m = JSON.parse(original), file = path.join(out, rel), asset = m.files.find((f: any) => f.path === rel)
    const previous = asset.mode; asset.mode = mode; chmodSync(file, mode); writeFileSync(path.join(out, "release-manifest.json"), JSON.stringify(m))
    try { await expect(verifyRelease(out)).rejects.toThrow(/uv|provisioner/i) }
    finally { chmodSync(file, previous); writeFileSync(path.join(out, "release-manifest.json"), original) }
  })
})

describe("release metadata contract", () => {
  const out = path.join(base, "metadata")
  let original: string
  beforeAll(async () => {
    const { buildRelease } = await builder()
    await buildRelease({ sourceRoot: root, outDir: out, bunNoticePath: notice })
    original = readFileSync(path.join(out, "release-manifest.json"), "utf8")
  })
  const cases: [string, (m: any) => void][] = [
    ["requirements digest", (m) => m.python.requirementsSha256 = "0".repeat(64)],
    ["Python status", (m) => m.python.status = "ready"],
    ["Python version", (m) => m.python.requestedVersion = "3.13"],
    ["Python entry", (m) => m.python.requirements = "LICENSE"],
    ["unsupported platform", (m) => m.platform = "freebsd"],
    ["unsupported architecture", (m) => m.arch = "mips"],
    ["Codex version", (m) => m.codex.version = "9.9.9"],
    ["Codex package", (m) => m.codex.platformPackage = "@openai/codex-elsewhere"],
    ["Gateway entry", (m) => m.entrypoint = "LICENSE"],
    ["Bun entry", (m) => m.bun.path = "LICENSE"],
    ["Bun version", (m) => m.bun.version = "unverified"],
    ["Codex entry", (m) => m.codex.path = "LICENSE"],
  ]
  for (const [label, mutate] of cases) test(`rejects forged ${label}`, async () => {
    const { verifyRelease } = await builder(); const m = JSON.parse(original); mutate(m)
    writeFileSync(path.join(out, "release-manifest.json"), JSON.stringify(m))
    try { await expect(verifyRelease(out)).rejects.toThrow() }
    finally { writeFileSync(path.join(out, "release-manifest.json"), original) }
  })
  for (const label of ["wrapper version", "native version", "native platform", "lock version"]) test(`rejects self-consistent assets with wrong ${label}`, async () => {
    const { verifyRelease } = await builder(); const m = JSON.parse(original)
    const rel = label === "lock version" ? "codex.lock" : label === "wrapper version" ? ".cache/npm-codex/node_modules/@openai/codex/package.json" : `.cache/npm-codex/node_modules/${m.codex.platformPackage}/package.json`
    const file = path.join(out, rel), bytes = readFileSync(file)
    let changed: string
    if (label === "lock version") changed = bytes.toString().replace("runtime=npm:@openai/codex@0.180.0", "runtime=npm:@openai/codex@9.9.9")
    else { const pkg = JSON.parse(bytes.toString()); label === "native platform" ? pkg.os = ["elsewhere"] : pkg.version = "9.9.9"; changed = JSON.stringify(pkg) }
    const asset = m.files.find((f: any) => f.path === rel); asset.size = Buffer.byteLength(changed); asset.sha256 = createHash("sha256").update(changed).digest("hex")
    writeFileSync(file, changed); writeFileSync(path.join(out, "release-manifest.json"), JSON.stringify(m))
    try { await expect(verifyRelease(out)).rejects.toThrow() }
    finally { writeFileSync(file, bytes); writeFileSync(path.join(out, "release-manifest.json"), original) }
  })
  test("uses trusted digest for the manifest bytes it parses", async () => {
    const { verifyRelease } = await builder(); const expected = createHash("sha256").update(original).digest("hex")
    await expect(verifyRelease(out, { expectedManifestSha256: expected })).resolves.toHaveProperty("schema", "killstata_release")
    await expect(verifyRelease(out, { expectedManifestSha256: "0".repeat(64) })).rejects.toThrow(/manifest.*hash|manifest.*sha/i)
  })
  test("an actual Node consumer can import the verifier without running its CLI", async () => {
    const consumer = path.join(base, "consumer.ts")
    writeFileSync(consumer, `import { verifyRelease } from ${JSON.stringify(path.join(root, "scripts/release-manifest.ts"))}; await verifyRelease(process.argv[2]); console.log('consumer-verifier-ok')`)
    const result = await Bun.build({ entrypoints: [consumer], target: "node", format: "esm", packages: "bundle" })
    expect(result.success).toBe(true)
    const dest = path.join(base, "consumer.mjs"); await Bun.write(dest, result.outputs[0]!)
    const r = Bun.spawnSync([Bun.which("node")!, dest, out], { stdout: "pipe", stderr: "pipe" })
    expect(r.exitCode, r.stderr.toString()).toBe(0); expect(r.stdout.toString()).toContain("consumer-verifier-ok")
  })
})

function makeSyntheticPe(machine = 0x8664, optionalMagic = 0x020b): Buffer {
  const buf = Buffer.alloc(256, 0)
  buf[0] = 0x4d; buf[1] = 0x5a // MZ
  const peOffset = 0x80
  buf.writeUInt32LE(peOffset, 0x3c)
  buf.write("PE\0\0", peOffset, "ascii")
  buf.writeUInt16LE(machine, peOffset + 4)
  buf.writeUInt16LE(optionalMagic, peOffset + 24)
  return buf
}

function makeStoredZip(entries: { name: string; data: Buffer; mode?: number }[]): Buffer {
  const crcTable = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[i] = c >>> 0
  }
  const crc32 = (b: Buffer) => {
    let c = 0xffffffff
    for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]!) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8")
    const crc = crc32(e.data)
    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(e.data.length, 18)
    local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(local, 30)
    locals.push(local, e.data)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(0x031e, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(e.data.length, 20)
    central.writeUInt32LE(e.data.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(((e.mode ?? 0o100644) << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centrals.push(central)
    offset += local.length + e.data.length
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...centrals, eocd])
}

describe("win32 cross-build and release manifest contract", () => {
  const winFixtures = path.join(base, "win-fixtures")
  const bunWinExe = path.join(winFixtures, "bun.exe")
  const uvWinExe = path.join(winFixtures, "uv.exe")
  const launcherWinExe = path.join(winFixtures, "Kausal-stub.exe")
  const uvNotice = path.join(root, "licenses/uv-v0.11.26-NOTICE.md")
  const codexModules = path.join(winFixtures, "npm-codex/node_modules")
  const pyArchive = path.join(winFixtures, "python-3.12-win32-x64.zip")
  const wheelDir = path.join(winFixtures, "wheelhouse")
  const wheelLock = path.join(wheelDir, "win-requirements.lock")
  const winOut = path.join(base, "win-x64-synthetic")
  let originalManifest = ""

  beforeAll(async () => {
    mkdirSync(winFixtures, { recursive: true })
    writeFileSync(bunWinExe, makeSyntheticPe())
    writeFileSync(uvWinExe, makeSyntheticPe())
    writeFileSync(launcherWinExe, makeSyntheticPe())

    const wrapperDir = path.join(codexModules, "@openai/codex")
    const nativeDir = path.join(codexModules, "@openai/codex-win32-x64")
    mkdirSync(path.join(wrapperDir, "bin"), { recursive: true })
    mkdirSync(path.join(nativeDir, "vendor/x86_64-pc-windows-msvc/bin"), { recursive: true })
    writeFileSync(path.join(wrapperDir, "package.json"), JSON.stringify({
      name: "@openai/codex",
      version: "0.180.0",
      optionalDependencies: { "@openai/codex-win32-x64": "npm:@openai/codex@0.180.0-win32-x64" },
    }))
    writeFileSync(path.join(wrapperDir, "bin/codex.js"), "// synthetic codex js\n")
    writeFileSync(path.join(nativeDir, "package.json"), JSON.stringify({
      name: "@openai/codex",
      version: "0.180.0-win32-x64",
      os: ["win32"],
      cpu: ["x64"],
    }))
    writeFileSync(path.join(nativeDir, "vendor/x86_64-pc-windows-msvc/bin/codex.exe"), makeSyntheticPe())
    writeFileSync(path.join(nativeDir, "vendor/x86_64-pc-windows-msvc/bin/codex-command-runner.exe"), makeSyntheticPe())
    writeFileSync(path.join(nativeDir, "vendor/x86_64-pc-windows-msvc/bin/codex-windows-sandbox-setup.exe"), makeSyntheticPe())
    writeFileSync(path.join(nativeDir, "vendor/x86_64-pc-windows-msvc/bin/codex-code-mode-host.exe"), makeSyntheticPe())
    writeFileSync(path.join(nativeDir, "vendor/x86_64-pc-windows-msvc/bin/codex.pdb"), Buffer.from("synthetic-pdb"))
    mkdirSync(path.join(nativeDir, "vendor/x86_64-pc-windows-msvc/codex-resources/voice"), { recursive: true })
    writeFileSync(path.join(nativeDir, "vendor/x86_64-pc-windows-msvc/codex-resources/voice/model.bin"), Buffer.from("synthetic-voice"))
    writeFileSync(path.join(nativeDir, "vendor/x86_64-pc-windows-msvc/codex-resources/notice.json"), JSON.stringify({ ok: true }))

    writeFileSync(pyArchive, makeStoredZip([
      { name: "python/python.exe", data: makeSyntheticPe(), mode: 0o100755 },
    ]))
    mkdirSync(wheelDir, { recursive: true })
    writeFileSync(path.join(wheelDir, "pydantic-2.13.2-py3-none-any.whl"), makeStoredZip([{ name: "METADATA", data: Buffer.from("Name: pydantic\n") }]))
    writeFileSync(path.join(wheelDir, "numpy-2.5.3-cp312-cp312-win_amd64.whl"), makeStoredZip([{ name: "METADATA", data: Buffer.from("Name: numpy\n") }]))
    writeFileSync(wheelLock, "pydantic==2.13.2\nnumpy==2.5.3\n")

    const { buildRelease } = await builder()
    const built = await buildRelease({
      sourceRoot: root,
      outDir: winOut,
      targetPlatform: "win32",
      targetArch: "x64",
      bunBinPath: bunWinExe,
      bunNoticePath: notice,
      uvBinPath: uvWinExe,
      uvNoticePath: uvNotice,
      codexModulesDir: codexModules,
      launcherExePath: launcherWinExe,
      pythonArchivePath: pyArchive,
      pythonVersion: "3.12.13",
      wheelhouseDir: wheelDir,
      wheelhouseLockPath: wheelLock,
    })
    expect(built.platform).toBe("win32")
    expect(built.arch).toBe("x64")
    expect(built.bun.path).toBe("runtime/bun.exe")
    expect(built.python.provisioner?.path).toBe("runtime/uv.exe")
    expect(built.python.provisioner?.target).toBe("x86_64-pc-windows-msvc")
    expect(built.python.bundledPython?.path).toBe("runtime/python-3.12-win32-x64.zip")
    expect(built.python.wheelhouse?.count).toBe(2)
    expect(built.python.wheelhouse?.lockPath).toBe("runtime/wheelhouse/win-requirements.lock")
    expect(built.files.some((f) => f.path === "Kausal.exe")).toBe(true)
    expect(built.files.some((f) => f.path === "apps/launcher/cli.js")).toBe(true)
    expect(built.files.some((f) => f.path === "start.bat")).toBe(true)
    const startBat = readFileSync(path.join(winOut, "start.bat"), "utf8")
    expect(startBat).toContain("apps\\launcher\\cli.js")
    expect(startBat).toContain('if exist "%ROOT%\\Kausal.exe" goto :run_exe')
    expect(startBat).not.toMatch(/if exist[^\r\n]*\(/)
    expect(built.files.some((f) => f.path === "apps/web/dist/demos/low-carbon-did-v1/inputs/低碳城市试点企业面板.csv")).toBe(true)
    expect(built.files.some((f) => f.path === "start.ps1")).toBe(true)
    expect(built.files.some((f) => f.path === "licenses/PSF-Python-LICENSE.txt")).toBe(true)
    expect(built.files.some((f) => f.path === "start.sh")).toBe(false)
    expect(built.files.some((f) => f.path === ".cache/npm-codex/node_modules/.bin/codex")).toBe(false)
    expect(built.files.some((f) => f.path.endsWith("/bin/codex.exe"))).toBe(true)
    expect(built.files.some((f) => f.path.endsWith("/bin/codex-command-runner.exe"))).toBe(true)
    expect(built.files.some((f) => f.path.endsWith("/bin/codex-windows-sandbox-setup.exe"))).toBe(true)
    expect(built.files.some((f) => f.path.endsWith("/codex-resources/notice.json"))).toBe(true)
    expect(built.files.some((f) => f.path.endsWith("/codex-code-mode-host.exe"))).toBe(false)
    expect(built.files.some((f) => f.path.endsWith(".pdb"))).toBe(false)
    expect(built.files.some((f) => f.path.includes("/codex-resources/voice/"))).toBe(false)
    originalManifest = readFileSync(path.join(winOut, "release-manifest.json"), "utf8")
  })

  test("shouldIncludeWindowsCodexVendorFile strips codex-code-mode-host.exe, .pdb, and voice assets while keeping runtime binaries", async () => {
    const { shouldIncludeWindowsCodexVendorFile } = await builder()
    expect(shouldIncludeWindowsCodexVendorFile("x86_64-pc-windows-msvc/bin/codex.exe")).toBe(true)
    expect(shouldIncludeWindowsCodexVendorFile("x86_64-pc-windows-msvc/bin/codex-command-runner.exe")).toBe(true)
    expect(shouldIncludeWindowsCodexVendorFile("x86_64-pc-windows-msvc/bin/codex-windows-sandbox-setup.exe")).toBe(true)
    expect(shouldIncludeWindowsCodexVendorFile("x86_64-pc-windows-msvc/codex-resources/notice.json")).toBe(true)
    expect(shouldIncludeWindowsCodexVendorFile("x86_64-pc-windows-msvc/bin/codex-code-mode-host.exe")).toBe(false)
    expect(shouldIncludeWindowsCodexVendorFile("x86_64-pc-windows-msvc/bin/CODEX-CODE-MODE-HOST.EXE")).toBe(false)
    expect(shouldIncludeWindowsCodexVendorFile("x86_64-pc-windows-msvc/bin/codex.pdb")).toBe(false)
    expect(shouldIncludeWindowsCodexVendorFile("x86_64-pc-windows-msvc/codex-resources/voice/model.bin")).toBe(false)
    expect(shouldIncludeWindowsCodexVendorFile("x86_64-pc-windows-msvc/codex-resources/voice/sub/a.wav")).toBe(false)
  })

  test("verifyRelease validates win32 manifest, bundledPython, and wheelhouse", async () => {
    const { verifyRelease } = await builder()
    await expect(verifyRelease(winOut)).resolves.toHaveProperty("platform", "win32")
    const desktopIni = path.join(winOut, "desktop.ini")
    const thumbsDb = path.join(winOut, "Thumbs.db")
    const rogue = path.join(winOut, "rogue.txt")
    writeFileSync(desktopIni, "[.ShellClassInfo]\r\n")
    writeFileSync(thumbsDb, "thumbs")
    try {
      await expect(verifyRelease(winOut)).resolves.toHaveProperty("platform", "win32")
      writeFileSync(rogue, "unexpected")
      await expect(verifyRelease(winOut)).rejects.toThrow(/Unexpected release asset/i)
    } finally {
      rmSync(desktopIni, { force: true })
      rmSync(thumbsDb, { force: true })
      rmSync(rogue, { force: true })
    }

    const mutations: [string, (m: any) => void][] = [
      ["wrong win32 bun.path", (m) => m.bun.path = "runtime/bun"],
      ["wrong win32 uv.path", (m) => m.python.provisioner.path = "runtime/uv"],
      ["wrong win32 codex.path", (m) => m.codex.path = ".cache/npm-codex/node_modules/.bin/codex"],
      ["wrong bundledPython sha256", (m) => m.python.bundledPython.sha256 = "0".repeat(64)],
      ["missing bundledPython asset", (m) => m.python.bundledPython.path = "runtime/missing-python.zip"],
      ["wrong wheelhouse count", (m) => m.python.wheelhouse.count = 99],
      ["wrong wheelhouse lockSha256", (m) => m.python.wheelhouse.lockSha256 = "0".repeat(64)],
      ["unpaired wheelhouse lockPath", (m) => { delete m.python.wheelhouse.lockSha256 }],
      ["missing Kausal.exe", (m) => { m.files = m.files.filter((f: any) => f.path !== "Kausal.exe") }],
    ]
    for (const [label, mutate] of mutations) {
      const m = JSON.parse(originalManifest)
      mutate(m)
      writeFileSync(path.join(winOut, "release-manifest.json"), JSON.stringify(m))
      try {
        await expect(verifyRelease(winOut), label).rejects.toThrow()
      } finally {
        writeFileSync(path.join(winOut, "release-manifest.json"), originalManifest)
      }
    }
  })

  test("verifyRelease skips POSIX mode equality when process.platform === win32 while preserving hash/size checks", async () => {
    const { verifyRelease } = await builder()
    const ntfsDir = path.join(base, "win-ntfs-mode-sim")
    mkdirSync(ntfsDir, { recursive: true })
    const m = JSON.parse(originalManifest)
    for (const f of m.files) {
      const dest = path.join(ntfsDir, f.path)
      mkdirSync(path.dirname(dest), { recursive: true })
      writeFileSync(dest, readFileSync(path.join(winOut, f.path)))
      chmodSync(dest, 0o666) // Simulate NTFS mode where 0o755/0o644 are never returned
    }
    writeFileSync(path.join(ntfsDir, "release-manifest.json"), originalManifest)
    // On macOS host, 0o666 triggers mode mismatch
    await expect(verifyRelease(ntfsDir)).rejects.toThrow(/mode mismatch/i)

    const desc = Object.getOwnPropertyDescriptor(process, "platform")!
    Object.defineProperty(process, "platform", { value: "win32", configurable: true })
    try {
      const verified = await verifyRelease(ntfsDir)
      expect(verified.platform).toBe("win32")
      // Hash corruption must still fail even when mode check is skipped on win32
      const target = path.join(ntfsDir, "Kausal.exe")
      const saved = readFileSync(target)
      writeFileSync(target, Buffer.from("tampered"))
      try {
        await expect(verifyRelease(ntfsDir)).rejects.toThrow(/hash|size/i)
      } finally {
        writeFileSync(target, saved)
      }
    } finally {
      Object.defineProperty(process, "platform", desc)
    }
  })

  test("rejects non-PE binaries, x86 PE binaries, symlinked python zip, and .env docs", async () => {
    const { buildRelease } = await builder()
    const badUv = path.join(winFixtures, "bad-x86-uv.exe")
    writeFileSync(badUv, makeSyntheticPe(0x014c, 0x010b))
    await expect(buildRelease({
      sourceRoot: root,
      outDir: path.join(base, "win-bad-uv"),
      targetPlatform: "win32",
      targetArch: "x64",
      bunBinPath: bunWinExe,
      bunNoticePath: notice,
      uvBinPath: badUv,
      uvNoticePath: uvNotice,
      codexModulesDir: codexModules,
      launcherExePath: launcherWinExe,
    })).rejects.toThrow(/PE executable/i)

    const symlinkZip = path.join(winFixtures, "symlink-python.zip")
    writeFileSync(symlinkZip, makeStoredZip([
      { name: "python/python", data: Buffer.from("python3.12"), mode: 0o120777 },
    ]))
    await expect(buildRelease({
      sourceRoot: root,
      outDir: path.join(base, "win-symlink-py"),
      targetPlatform: "win32",
      targetArch: "x64",
      bunBinPath: bunWinExe,
      bunNoticePath: notice,
      uvBinPath: uvWinExe,
      uvNoticePath: uvNotice,
      codexModulesDir: codexModules,
      launcherExePath: launcherWinExe,
      pythonArchivePath: symlinkZip,
    })).rejects.toThrow(/Symbolic link/i)

    const badDoc = path.join(winFixtures, "bad-install.md")
    writeFileSync(badDoc, "请不要配置 .env 文件中的密钥。\n")
    await expect(buildRelease({
      sourceRoot: root,
      outDir: path.join(base, "win-bad-doc"),
      targetPlatform: "win32",
      targetArch: "x64",
      bunBinPath: bunWinExe,
      bunNoticePath: notice,
      uvBinPath: uvWinExe,
      uvNoticePath: uvNotice,
      codexModulesDir: codexModules,
      launcherExePath: launcherWinExe,
      extraDocs: [{ src: badDoc, rel: "INSTALL-WINDOWS.md" }],
    })).rejects.toThrow(/\.env/i)
  })
})
