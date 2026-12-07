// 独立验证器的公开合成夹具：完整性错误不得因分块优化被跳过。
import { afterAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import path from "node:path"
import { verifyRelease } from "./release-manifest"

const root = path.resolve(import.meta.dir, ".."), cache = path.join(root, ".cache")
mkdirSync(cache, { recursive: true })
const base = mkdtempSync(path.join(cache, "verify-stream-fixture-")), payload = Buffer.alloc(16 * 1024 ** 2, 0x61)
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
afterAll(() => rmSync(base, { recursive: true, force: true }))
function fixture() {
  const dir = mkdtempSync(path.join(base, "case-")), platform = process.platform, arch = process.arch, pkg = `@openai/codex-${platform}-${arch}`, nativeVersion = `0.166.0-${platform}-${arch}`
  const sources: Record<string, Uint8Array> = {
    "apps/gateway/src/main.js": Buffer.from("fixture"), "runtime/bun": Buffer.from("fixture"), ".cache/npm-codex/node_modules/.bin/codex": Buffer.from("fixture"),
    "engine/requirements.lock": Buffer.from("numpy==2.5.3\n"), "start.sh": Buffer.from("#!/bin/sh\n"), "apps/gateway/hooks/delivery-gate.ts": Buffer.from("fixture"), "apps/gateway/hooks/pretool-guard.ts": Buffer.from("fixture"),
    "apps/web/dist/index.html": Buffer.from("fixture"), "engine/src/killstata_econometrics_engine/__init__.py": Buffer.from("# fixture"),
    "codex.lock": Buffer.from("runtime=npm:@openai/codex@0.166.0\n"), "payload.bin": payload,
    ".cache/npm-codex/node_modules/@openai/codex/package.json": Buffer.from(JSON.stringify({ name: "@openai/codex", version: "0.166.0", optionalDependencies: { [pkg]: `npm:@openai/codex@${nativeVersion}` } })),
    [`.cache/npm-codex/node_modules/${pkg}/package.json`]: Buffer.from(JSON.stringify({ name: "@openai/codex", version: nativeVersion, os: [platform], cpu: [arch] })),
  }
  const files = Object.entries(sources).map(([rel, bytes]) => { const file = path.join(dir, rel), mode = ["runtime/bun", ".cache/npm-codex/node_modules/.bin/codex", "start.sh"].includes(rel) ? 0o755 : 0o644; mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, bytes); chmodSync(file, mode); return { path: rel, size: bytes.length, sha256: sha(bytes), mode } })
  const manifest = { schema: "killstata_release", version: 1, platform, arch, entrypoint: "apps/gateway/src/main.js", bun: { path: "runtime/bun", version: "1.3.14" }, codex: { path: ".cache/npm-codex/node_modules/.bin/codex", version: "0.166.0", platformPackage: pkg }, python: { status: "bootstrap_required", requestedVersion: "3.12", requirements: "engine/requirements.lock", requirementsSha256: sha(sources["engine/requirements.lock"]!) }, files }
  const save = () => { const bytes = Buffer.from(JSON.stringify(manifest)); writeFileSync(path.join(dir, "release-manifest.json"), bytes); return sha(bytes) }
  return { dir, manifest, save, expected: save() }
}

test("actual Node verifier never reads a large asset through readFileSync", async () => {
  const f = fixture(), entry = path.join(base, "tracked.ts"), bundle = path.join(base, "tracked.mjs")
  writeFileSync(entry, `import fs from 'node:fs';import {syncBuiltinESMExports}from 'node:module';import {verifyRelease}from ${JSON.stringify(path.join(root, "scripts/release-manifest.ts"))};const original=fs.readFileSync,originalChunk=fs.readSync;let calls=0,maxChunk=0;fs.readSync=function(...args){if(typeof args[3]==='number')maxChunk=Math.max(maxChunk,args[3]);return Reflect.apply(originalChunk,this,args)};fs.readFileSync=function(file,...args){if(typeof file==='string'&&fs.statSync(file).size>65536){calls++;throw new Error('whole-file asset read refused')}return Reflect.apply(original,this,[file,...args])};syncBuiltinESMExports();const m=await verifyRelease(process.argv[2],{expectedManifestSha256:process.argv[3]});console.log(JSON.stringify({largeReadFileCalls:calls,maximumReadChunk:maxChunk,files:m.files.length}));`)
  const built = await Bun.build({ entrypoints: [entry], target: "node", format: "esm", packages: "bundle" }); expect(built.success).toBe(true); writeFileSync(bundle, new Uint8Array(await built.outputs[0]!.arrayBuffer()))
  const r = Bun.spawnSync([Bun.which("node")!, bundle, f.dir, f.expected], { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" })
  expect(r.exitCode, r.stderr.toString()).toBe(0); const tracked = JSON.parse(r.stdout.toString()); expect(tracked.largeReadFileCalls).toBe(0); expect(tracked.maximumReadChunk).toBeGreaterThan(0); expect(tracked.maximumReadChunk).toBeLessThanOrEqual(65536)
})
test("valid asset bytes and trusted manifest identity continue to verify", async () => {
  const f = fixture(); expect((await verifyRelease(f.dir, { expectedManifestSha256: f.expected })).files).toHaveLength(f.manifest.files.length)
  writeFileSync(path.join(f.dir, "release-manifest.json"), JSON.stringify(f.manifest, null, 2))
  await expect(verifyRelease(f.dir, { expectedManifestSha256: f.expected })).rejects.toThrow(/manifest.*sha/i)
})
for (const kind of ["hash", "size", "mode", "symlink"]) test(`streaming verification still refuses wrong ${kind}`, async () => {
  const f = fixture(), file = path.join(f.dir, "payload.bin")
  if (kind === "hash") { const fd = openSync(file, "r+"); writeSync(fd, Buffer.from([0x62]), 0, 1, 0); closeSync(fd) }
  if (kind === "size") writeFileSync(file, "short")
  if (kind === "mode") chmodSync(file, 0o600)
  if (kind === "symlink") { const outside = path.join(base, "outside.bin"); writeFileSync(outside, payload); unlinkSync(file); symlinkSync(outside, file) }
  await expect(verifyRelease(f.dir, { expectedManifestSha256: f.expected })).rejects.toThrow(/hash|size|mode|regular|symbolic/i)
})
test("self-consistent but incompatible Codex metadata remains refused", async () => {
  const f = fixture(), rel = ".cache/npm-codex/node_modules/@openai/codex/package.json", file = path.join(f.dir, rel), pkg = JSON.parse(readFileSync(file, "utf8"))
  pkg.version = "9.9.9"; const bytes = Buffer.from(JSON.stringify(pkg)); writeFileSync(file, bytes); const asset = f.manifest.files.find((a) => a.path === rel)!; asset.size = bytes.length; asset.sha256 = sha(bytes)
  await expect(verifyRelease(f.dir, { expectedManifestSha256: f.save() })).rejects.toThrow(/metadata.*disagree/i)
})
test("oversized otherwise valid package metadata is refused before buffering it", async () => {
  const f = fixture(), rel = ".cache/npm-codex/node_modules/@openai/codex/package.json", file = path.join(f.dir, rel), pkg = JSON.parse(readFileSync(file, "utf8"))
  pkg.unused = "x".repeat(1024 ** 2); const bytes = Buffer.from(JSON.stringify(pkg)); writeFileSync(file, bytes); const asset = f.manifest.files.find((a) => a.path === rel)!; asset.size = bytes.length; asset.sha256 = sha(bytes)
  await expect(verifyRelease(f.dir, { expectedManifestSha256: f.save() })).rejects.toThrow(/metadata.*limit/i)
})
test("oversized otherwise valid manifest is refused before parsing it", async () => {
  const f = fixture(), bytes = Buffer.from(JSON.stringify({ ...f.manifest, unused: "x".repeat(4 * 1024 ** 2) }))
  writeFileSync(path.join(f.dir, "release-manifest.json"), bytes)
  await expect(verifyRelease(f.dir, { expectedManifestSha256: sha(bytes) })).rejects.toThrow(/manifest.*limit/i)
})
