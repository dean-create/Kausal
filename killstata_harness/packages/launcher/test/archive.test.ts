import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Zip, ZipDeflate, ZipPassThrough } from "fflate"

const root = path.resolve(import.meta.dir, "../../.."), cache = path.join(root, ".cache")
mkdirSync(cache, { recursive: true })
const base = mkdtempSync(path.join(cache, "archive-test-")), source = path.join(base, "source")
afterAll(() => {
  try { chmodSync(path.join(base, "ro-outside.txt"), 0o644) } catch {}
  rmSync(base, { recursive: true, force: true })
})
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
let manifestBytes: Buffer, manifestSha: string
const subject = async () => { expect(existsSync(path.join(root, "packages/launcher/src/archive.ts")), "archive module is missing").toBe(true); return import("../src/archive") }
const target = (name: string) => path.join(base, name)
const archiveFixture = (name: string, entries: [string, Uint8Array][], compress = false) => {
  const chunks: Uint8Array[] = []; const z = new Zip((err, data) => { if (err) throw err; chunks.push(data) })
  for (const [name, bytes] of entries) { const f = compress ? new ZipDeflate(name, { level: 1 }) : new ZipPassThrough(name); z.add(f); f.push(bytes, true) }
  z.end(); const file = target(name); writeFileSync(file, Buffer.concat(chunks)); return file
}
const allEntries = (override?: Buffer): [string, Uint8Array][] => {
  const m = JSON.parse(manifestBytes.toString()); return [["release-manifest.json", override ?? manifestBytes], ...m.files.map((f: any) => [f.path, readFileSync(path.join(source, f.path))])]
}
function changeOriginalSize(file: string, name: string, value: number) {
  const bytes = readFileSync(file), end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])); let pos = bytes.readUInt32LE(end + 16)
  for (let i = 0; i < bytes.readUInt16LE(end + 10); i++) {
    const nl = bytes.readUInt16LE(pos + 28), extra = bytes.readUInt16LE(pos + 30), comment = bytes.readUInt16LE(pos + 32)
    if (bytes.subarray(pos + 46, pos + 46 + nl).toString() === name) {
      const local = bytes.readUInt32LE(pos + 42), data = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28), compressed = bytes.readUInt32LE(pos + 20)
      bytes.writeUInt32LE(value, pos + 24); bytes.writeUInt32LE(value, local + 22)
      if (bytes.readUInt16LE(local + 6) & 8) bytes.writeUInt32LE(value, data + compressed + 12)
      writeFileSync(file, bytes); return
    }
    pos += 46 + nl + extra + comment
  }
  throw new Error("fixture entry missing")
}
beforeAll(() => {
  const nativeVersion = `0.166.0-${process.platform}-${process.arch}`, platformPackage = `@openai/codex-${process.platform}-${process.arch}`
  const contents: Record<string, string> = {
    "apps/gateway/src/main.js": "fixture", "runtime/bun": "fixture", ".cache/npm-codex/node_modules/.bin/codex": "fixture",
    "engine/requirements.lock": "numpy==2.5.3\n", "start.sh": "#!/bin/sh\n", "apps/gateway/hooks/delivery-gate.ts": "fixture", "apps/gateway/hooks/pretool-guard.ts": "fixture",
    "apps/web/dist/index.html": "<html>fixture</html>", "engine/src/killstata_econometrics_engine/__init__.py": "# fixture\n",
    "codex.lock": "runtime=npm:@openai/codex@0.166.0\n",
    ".cache/npm-codex/node_modules/@openai/codex/package.json": JSON.stringify({ name: "@openai/codex", version: "0.166.0", optionalDependencies: { [platformPackage]: `npm:@openai/codex@${nativeVersion}` } }),
    [`.cache/npm-codex/node_modules/${platformPackage}/package.json`]: JSON.stringify({ name: "@openai/codex", version: nativeVersion, os: [process.platform], cpu: [process.arch] }),
  }
  const files = Object.entries(contents).map(([rel, text]) => {
    const f = path.join(source, rel), mode = ["runtime/bun", ".cache/npm-codex/node_modules/.bin/codex", "start.sh"].includes(rel) ? 0o755 : 0o644
    mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, text); chmodSync(f, mode)
    return { path: rel, size: Buffer.byteLength(text), sha256: sha(Buffer.from(text)), mode }
  })
  manifestBytes = Buffer.from(JSON.stringify({ schema: "killstata_release", version: 1, platform: process.platform, arch: process.arch, entrypoint: "apps/gateway/src/main.js", bun: { path: "runtime/bun", version: "1.3.14" }, codex: { path: ".cache/npm-codex/node_modules/.bin/codex", version: "0.166.0", platformPackage }, python: { status: "bootstrap_required", requestedVersion: "3.12", requirements: "engine/requirements.lock", requirementsSha256: sha(Buffer.from(contents["engine/requirements.lock"]!)) }, files }))
  manifestSha = sha(manifestBytes); writeFileSync(path.join(source, "release-manifest.json"), manifestBytes)
})

describe("release ZIP archive", () => {
  test("packs and extracts a verified release with executable modes", async () => {
    const { packReleaseArchive, extractReleaseArchive } = await subject()
    const packed = await packReleaseArchive(source, target("valid.zip"), { expectedManifestSha256: manifestSha })
    expect(packed.manifestSha256).toBe(manifestSha); expect(packed.size).toBeGreaterThan(0)
    const m = await extractReleaseArchive(target("valid.zip"), target("unpacked"), { expectedArchiveSha256: packed.archiveSha256, expectedManifestSha256: manifestSha })
    expect(m.entrypoint).toBe("apps/gateway/src/main.js")
    expect(readFileSync(path.join(target("unpacked"), "engine/requirements.lock"), "utf8")).toBe(contentsForRequirements())
    expect(readFileSync(path.join(target("unpacked"), "release-manifest.json"))).toEqual(manifestBytes)
  })
  test("bad archive and manifest digests leave no destination", async () => {
    const { extractReleaseArchive } = await subject(); const file = archiveFixture("bad-digest.zip", allEntries())
    await expect(extractReleaseArchive(file, target("bad-archive"), { expectedArchiveSha256: "0".repeat(64), expectedManifestSha256: manifestSha })).rejects.toThrow(/sha|hash|digest/i)
    await expect(extractReleaseArchive(file, target("bad-manifest"), { expectedArchiveSha256: sha(readFileSync(file)), expectedManifestSha256: "0".repeat(64) })).rejects.toThrow(/manifest/i)
    expect(existsSync(target("bad-archive"))).toBe(false); expect(existsSync(target("bad-manifest"))).toBe(false)
  })
  for (const [label, names] of [["traversal", ["../escape"]], ["absolute", ["/absolute"]], ["drive", ["C:/escape"]], ["backslash", ["dir\\escape"]], ["empty segment", ["dir//escape"]], ["duplicate", ["same", "same"]]] as const) test(`refuses ZIP ${label} before writing`, async () => {
    const { extractReleaseArchive } = await subject(); const file = archiveFixture(`unsafe-${label}.zip`, names.map((n) => [n, Buffer.from("secret")]))
    const dest = target(`unsafe-${label}`)
    await expect(extractReleaseArchive(file, dest, { expectedArchiveSha256: sha(readFileSync(file)), expectedManifestSha256: manifestSha })).rejects.toThrow(/path|duplicate/i)
    expect(existsSync(dest)).toBe(false); expect(existsSync(target("escape"))).toBe(false)
  })
  test("manifest modes and final schema are checked, only an owned failed extraction is cleaned", async () => {
    const { extractReleaseArchive } = await subject()
    for (const kind of ["mode", "schema"]) {
      const m = JSON.parse(manifestBytes.toString()); kind === "mode" ? m.files[0].mode = 0o4777 : m.python.status = "ready"
      const changed = Buffer.from(JSON.stringify(m)), file = archiveFixture(`wrong-${kind}.zip`, allEntries(changed)), dest = target(`wrong-${kind}`)
      await expect(extractReleaseArchive(file, dest, { expectedArchiveSha256: sha(readFileSync(file)), expectedManifestSha256: sha(changed) })).rejects.toThrow(/manifest|mode|metadata/i)
      expect(existsSync(dest)).toBe(false)
    }
    const guard = target("guard"); mkdirSync(guard); writeFileSync(path.join(guard, "keep.txt"), "keep")
    const file = archiveFixture("guard.zip", allEntries()), options = { expectedArchiveSha256: sha(readFileSync(file)), expectedManifestSha256: manifestSha }
    await expect(extractReleaseArchive(file, guard, options)).rejects.toThrow(/exist|new|target/i)
    const alias = target("alias"); symlinkSync(guard, alias)
    await expect(extractReleaseArchive(file, path.join(alias, "nested"), options)).rejects.toThrow(/link|unsafe/i)
    expect(readFileSync(path.join(guard, "keep.txt"), "utf8")).toBe("keep")
  })
  test("lower limits are enforced and a caller cannot raise hard limits", async () => {
    const { extractReleaseArchive } = await subject(); const file = archiveFixture("limited.zip", allEntries()), digest = sha(readFileSync(file))
    for (const n of [8, 2 * 1024 ** 3 + 1]) await expect(extractReleaseArchive(file, target(`limit-${n}`), { expectedArchiveSha256: digest, expectedManifestSha256: manifestSha, maxExtractedBytes: n })).rejects.toThrow(/limit/i)
  })
  test("truncated ZIP and extra undeclared entries are refused", async () => {
    const { extractReleaseArchive } = await subject(); const whole = archiveFixture("whole.zip", allEntries())
    const truncated = target("truncated.zip"); writeFileSync(truncated, readFileSync(whole).subarray(0, -5))
    await expect(extractReleaseArchive(truncated, target("truncated"), { expectedArchiveSha256: sha(readFileSync(truncated)), expectedManifestSha256: manifestSha })).rejects.toThrow(/zip|archive/i)
    const extra = archiveFixture("extra.zip", [...allEntries(), ["unlisted.txt", Buffer.from("unlisted")]])
    await expect(extractReleaseArchive(extra, target("extra"), { expectedArchiveSha256: sha(readFileSync(extra)), expectedManifestSha256: manifestSha })).rejects.toThrow(/manifest|unexpected|entry/i)
  })
  test("a compressed payload cannot evade actual output limits by lying about sizes", async () => {
    const { extractReleaseArchive } = await subject(), m = JSON.parse(manifestBytes.toString()), payload = Buffer.alloc(2 * 1024 ** 2, 65)
    m.files.push({ path: "payload.bin", size: 16, sha256: sha(payload), mode: 0o644 })
    const changed = Buffer.from(JSON.stringify(m)), file = archiveFixture("bomb.zip", [...allEntries(changed), ["payload.bin", payload]], true)
    changeOriginalSize(file, "payload.bin", 16)
    const dest = target("bomb")
    await expect(extractReleaseArchive(file, dest, { expectedArchiveSha256: sha(readFileSync(file)), expectedManifestSha256: sha(changed), maxExtractedBytes: 65536 })).rejects.toThrow(/limit/i)
    expect(existsSync(dest)).toBe(false)
  })
  test("entry count and single-file hard limits are enforced", async () => {
    const { extractReleaseArchive } = await subject()
    const many = archiveFixture("many.zip", Array.from({ length: 4097 }, (_, i) => [`f${i}`, Buffer.alloc(0)]))
    await expect(extractReleaseArchive(many, target("many"), { expectedArchiveSha256: sha(readFileSync(many)), expectedManifestSha256: manifestSha })).rejects.toThrow(/limit/i)
    const huge = archiveFixture("huge.zip", allEntries()); changeOriginalSize(huge, "runtime/bun", 512 * 1024 ** 2 + 1)
    await expect(extractReleaseArchive(huge, target("huge"), { expectedArchiveSha256: sha(readFileSync(huge)), expectedManifestSha256: manifestSha })).rejects.toThrow(/limit/i)
  })
  test("an archive cannot replace a target created during packing", async () => {
    const { packReleaseArchive } = await subject(), dest = target("pack-race.zip")
    const pending = packReleaseArchive(source, dest, { expectedManifestSha256: manifestSha }); writeFileSync(dest, "keep")
    await expect(pending).rejects.toThrow(); expect(readFileSync(dest, "utf8")).toBe("keep")
  })
  test("actual Node consumers can stream a larger release roundtrip", async () => {
    await subject()
    const largeSource = target("large-source"); mkdirSync(largeSource)
    for (const [rel, bytes] of allEntries()) { const f = path.join(largeSource, rel); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, bytes) }
    const m = JSON.parse(manifestBytes.toString()); for (const a of m.files) chmodSync(path.join(largeSource, a.path), a.mode)
    const payload = Buffer.alloc(8 * 1024 ** 2, 91); writeFileSync(path.join(largeSource, "payload.bin"), payload)
    m.files.push({ path: "payload.bin", size: payload.length, sha256: sha(payload), mode: 0o644 }); const mb = Buffer.from(JSON.stringify(m)); writeFileSync(path.join(largeSource, "release-manifest.json"), mb)
    const entry = target("consumer.ts"), bundle = target("consumer.mjs")
    writeFileSync(entry, `import { packReleaseArchive, extractReleaseArchive } from ${JSON.stringify(path.join(root, "packages/launcher/src/archive.ts"))}; const p=await packReleaseArchive(process.argv[2],process.argv[3],{expectedManifestSha256:process.argv[5]});await extractReleaseArchive(process.argv[3],process.argv[4],{expectedArchiveSha256:p.archiveSha256,expectedManifestSha256:p.manifestSha256});console.log(JSON.stringify(p))`)
    const built = await Bun.build({ entrypoints: [entry], target: "node", format: "esm", packages: "bundle" }); expect(built.success).toBe(true); writeFileSync(bundle, new Uint8Array(await built.outputs[0]!.arrayBuffer()))
    const r = Bun.spawnSync([Bun.which("node")!, bundle, largeSource, target("large.zip"), target("large-extracted"), sha(mb)], { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" })
    expect(r.exitCode, r.stderr.toString()).toBe(0); expect(sha(readFileSync(path.join(target("large-extracted"), "payload.bin")))).toBe(sha(payload))
  })
  test("packed ZIP never emits empty-distance-tree dynamic DEFLATE blocks that break Windows Explorer 0x80004005", async () => {
    const { packReleaseArchive } = await subject()
    const winSource = target("win-deflate-source"); mkdirSync(winSource)
    for (const [rel, bytes] of allEntries()) { const f = path.join(winSource, rel); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, bytes) }
    const m = JSON.parse(manifestBytes.toString()); for (const a of m.files) chmodSync(path.join(winSource, a.path), a.mode)
    // 96-byte literal-only payload (48 zeros interleaved with 48 unique bytes): triggers fflate@0.8.2 #296 empty distance tree.
    const literalOnly = Buffer.alloc(96)
    for (let i = 0; i < 48; i++) { literalOnly[i * 2] = 0; literalOnly[i * 2 + 1] = i }
    writeFileSync(path.join(winSource, "literal-only.bin"), literalOnly)
    m.files.push({ path: "literal-only.bin", size: literalOnly.length, sha256: sha(literalOnly), mode: 0o644 })
    const mb = Buffer.from(JSON.stringify(m)); writeFileSync(path.join(winSource, "release-manifest.json"), mb)

    const outZip = target("win-deflate.zip")
    await packReleaseArchive(winSource, outZip, { expectedManifestSha256: sha(mb) })
    const rawZip = readFileSync(outZip)
    const eocd = rawZip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    expect(eocd).toBeGreaterThan(0)
    const entryCount = rawZip.readUInt16LE(eocd + 10)
    let pos = rawZip.readUInt32LE(eocd + 16)
    let checked = 0
    for (let i = 0; i < entryCount; i++) {
      const centralFlags = rawZip.readUInt16LE(pos + 8)
      const method = rawZip.readUInt16LE(pos + 10), compSize = rawZip.readUInt32LE(pos + 20)
      const nl = rawZip.readUInt16LE(pos + 28), el = rawZip.readUInt16LE(pos + 30), cl = rawZip.readUInt16LE(pos + 32)
      const name = rawZip.subarray(pos + 46, pos + 46 + nl).toString("utf8")
      const local = rawZip.readUInt32LE(pos + 42)
      pos += 46 + nl + el + cl
      const localFlags = rawZip.readUInt16LE(local + 6)
      expect(localFlags, `entry ${name} local/central flags mismatch`).toBe(centralFlags)
      expect(localFlags & 8, `entry ${name} must not use Bit-3 Data Descriptor`).toBe(0)
      if (method !== 8) continue
      const dataOff = local + 30 + rawZip.readUInt16LE(local + 26) + rawZip.readUInt16LE(local + 28)
      const stream = rawZip.subarray(dataOff, dataOff + compSize)
      expect(countEmptyDistanceTreeBlocks(stream), `entry ${name} has empty-distance-tree DEFLATE block`).toBe(0)
      checked++
    }
    expect(checked).toBeGreaterThan(0)
  })
})
function countEmptyDistanceTreeBlocks(data: Uint8Array): number {
  let bitpos = 0
  const read = (n: number) => { let v = 0; for (let i = 0; i < n; i++) { v |= ((data[bitpos >> 3]! >> (bitpos & 7)) & 1) << i; bitpos++ } return v }
  const buildHuff = (lens: number[]) => {
    const maxLen = lens.reduce((a, b) => Math.max(a, b), 0)
    if (!maxLen) return { table: new Map<number, number>(), maxLen: 0 }
    const blCount = new Array<number>(maxLen + 1).fill(0)
    for (const l of lens) if (l) blCount[l]!++
    const nextCode = new Array<number>(maxLen + 1).fill(0)
    let code = 0
    for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]!) << 1; nextCode[b] = code }
    const table = new Map<number, number>()
    for (let sym = 0; sym < lens.length; sym++) { const l = lens[sym]!; if (l) { table.set((l << 16) | nextCode[l]!, sym); nextCode[l]!++ } }
    return { table, maxLen }
  }
  const dec = (h: { table: Map<number, number>; maxLen: number }) => {
    let code = 0
    for (let l = 1; l <= h.maxLen; l++) { code = (code << 1) | read(1); const s = h.table.get((l << 16) | code); if (s !== undefined) return s }
    throw new Error("Invalid Huffman code")
  }
  const clOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]
  const lenExtra = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]
  const distExtra = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]
  const fixedLit = buildHuff([...new Array(144).fill(8), ...new Array(112).fill(9), ...new Array(24).fill(7), ...new Array(8).fill(8)])
  const fixedDist = buildHuff(new Array(32).fill(5))
  let emptyDistBlocks = 0
  for (;;) {
    const bfinal = read(1), btype = read(2)
    if (btype === 0) {
      if (bitpos & 7) bitpos += 8 - (bitpos & 7)
      const len = read(16); read(16); bitpos += len * 8
    } else if (btype === 1 || btype === 2) {
      let lt = fixedLit, dt = fixedDist
      if (btype === 2) {
        const hlit = read(5) + 257, hdist = read(5) + 1, hclen = read(4) + 4
        const clLens = new Array<number>(19).fill(0)
        for (let i = 0; i < hclen; i++) clLens[clOrder[i]!] = read(3)
        const clHuff = buildHuff(clLens)
        const lens: number[] = []
        while (lens.length < hlit + hdist) {
          const s = dec(clHuff)
          if (s < 16) lens.push(s)
          else if (s === 16) { const prev = lens[lens.length - 1]!; const rep = read(2) + 3; for (let k = 0; k < rep; k++) lens.push(prev) }
          else if (s === 17) { const rep = read(3) + 3; for (let k = 0; k < rep; k++) lens.push(0) }
          else { const rep = read(7) + 11; for (let k = 0; k < rep; k++) lens.push(0) }
        }
        const dl = lens.slice(hlit)
        if (dl.every((x) => x === 0)) emptyDistBlocks++
        lt = buildHuff(lens.slice(0, hlit)); dt = buildHuff(dl)
      }
      for (;;) {
        const s = dec(lt)
        if (s === 256) break
        if (s > 256) { read(lenExtra[s - 257]!); const ds = dec(dt); read(distExtra[ds]!) }
      }
    } else throw new Error(`Invalid DEFLATE block type ${btype}`)
    if (bfinal) break
  }
  return emptyDistBlocks
}
function contentsForRequirements() { return "numpy==2.5.3\n" }

describe("streaming HTTPS archive download", () => {
  const bytes = Buffer.alloc(100_000, 7), expected = sha(bytes)
  const response = () => { let offset = 0; return new Response(new ReadableStream({ pull(c) { if (offset === bytes.length) return c.close(); const end = Math.min(offset + 997, bytes.length); c.enqueue(bytes.subarray(offset, end)); offset = end } })) }
  test("follows HTTPS redirects manually and publishes only after matching SHA", async () => {
    const { downloadArchive } = await subject(); const calls: string[] = []
    const fetchImpl = async (url: string, init: RequestInit) => { calls.push(url); expect(init.redirect).toBe("manual"); return calls.length === 1 ? new Response(null, { status: 302, headers: { location: "https://assets.test/release.zip" } }) : response() }
    const r = await downloadArchive("https://release.test/archive", target("download.zip"), { expectedArchiveSha256: expected, fetchImpl })
    expect(r).toEqual({ sha256: expected, size: bytes.length }); expect(readFileSync(target("download.zip"))).toEqual(bytes); expect(calls).toHaveLength(2)
  })
  test("rejects plaintext/userinfo URL and redirect without leaking a completed file", async () => {
    const { downloadArchive } = await subject(); let calls = 0
    const fetchImpl = async () => { calls++; return new Response(null, { status: 302, headers: { location: "http://bad.test/archive.zip" } }) }
    for (const url of ["http://bad.test/archive", "https://user:pass@bad.test/archive", "https://good.test/archive"]) {
      await expect(downloadArchive(url, target(`url-${calls}.zip`), { expectedArchiveSha256: expected, fetchImpl })).rejects.toThrow(/https|credentials|userinfo/i)
    }
    expect(calls).toBe(1)
  })
  test("bad SHA, exceeded actual bytes and stream failure clean incomplete files", async () => {
    const { downloadArchive } = await subject()
    await expect(downloadArchive("https://good.test/archive", target("download-bad.zip"), { expectedArchiveSha256: "0".repeat(64), fetchImpl: async () => response() })).rejects.toThrow(/sha|hash|digest/i)
    await expect(downloadArchive("https://good.test/archive", target("download-limit.zip"), { expectedArchiveSha256: expected, maxBytes: 32, fetchImpl: async () => response() })).rejects.toThrow(/limit/i)
    await expect(downloadArchive("https://good.test/archive", target("download-error.zip"), { expectedArchiveSha256: expected, fetchImpl: async () => new Response(new ReadableStream({ start(c) { c.error(new Error("stream-broke")) } })) })).rejects.toThrow(/stream-broke/)
    for (const n of ["download-bad.zip", "download-limit.zip", "download-error.zip"]) expect(existsSync(target(n))).toBe(false)
    expect(readdirSync(base).filter((n) => n.includes(".part-"))).toEqual([])
  })
  test("cannot overwrite a target created while the request is in flight", async () => {
    const { downloadArchive } = await subject(); const dest = target("download-race.zip")
    await expect(downloadArchive("https://good.test/archive", dest, { expectedArchiveSha256: expected, fetchImpl: async () => { writeFileSync(dest, "keep"); return response() } })).rejects.toThrow()
    expect(readFileSync(dest, "utf8")).toBe("keep")
  })
  test("AbortSignal cancels before fetch and during streaming", async () => {
    const { downloadArchive } = await subject(); const initial = new AbortController(); initial.abort(); let calls = 0
    await expect(downloadArchive("https://good.test/archive", target("aborted-before.zip"), { expectedArchiveSha256: expected, signal: initial.signal, fetchImpl: async () => { calls++; return response() } })).rejects.toThrow(/abort/i)
    expect(calls).toBe(0)
    const ctrl = new AbortController(); let sent = false, cancelled = false
    await expect(downloadArchive("https://good.test/archive", target("aborted-during.zip"), { expectedArchiveSha256: expected, signal: ctrl.signal, fetchImpl: async (_url: string, init: RequestInit) => { expect(init.signal).toBe(ctrl.signal); return new Response(new ReadableStream({ pull(c) { if (!sent) { sent = true; c.enqueue(bytes.subarray(0, 10)); return }; return new Promise<void>((resolve) => setTimeout(() => { ctrl.abort(); resolve() }, 10)) }, cancel() { cancelled = true } })) } })).rejects.toThrow(/abort/i)
    expect(cancelled).toBe(true)
    expect(existsSync(target("aborted-during.zip"))).toBe(false)
  })
  test("download limits cannot be raised and HTTPS userinfo redirects are refused", async () => {
    const { downloadArchive } = await subject(); let calls = 0
    const fetchImpl = async () => { calls++; return new Response(null, { status: 302, headers: { location: "https://user:pass@assets.test/release.zip" } }) }
    await expect(downloadArchive("https://good.test/archive", target("raised-download.zip"), { expectedArchiveSha256: expected, maxBytes: 512 * 1024 ** 2 + 1, fetchImpl })).rejects.toThrow(/limit/i); expect(calls).toBe(0)
    await expect(downloadArchive("https://good.test/archive", target("credential-redirect.zip"), { expectedArchiveSha256: expected, fetchImpl })).rejects.toThrow(/userinfo|credentials/i); expect(calls).toBe(1)
  })
})

describe("cross-platform ZIP & readonly cleanup helpers", () => {
  test("makeWritableBeforeRemove 清除只读位但绝不跟随符号链接", async () => {
    const { makeWritableBeforeRemove } = await subject()
    const { lstatSync, rmSync } = await import("node:fs")
    const dir = target("ro-cleanup")
    const outside = target("ro-outside.txt")
    writeFileSync(outside, "keep-readonly")
    chmodSync(outside, 0o444)

    mkdirSync(path.join(dir, "sub"), { recursive: true })
    const roFile = path.join(dir, "sub/file.txt")
    writeFileSync(roFile, "secret")
    chmodSync(roFile, 0o444)
    chmodSync(path.join(dir, "sub"), 0o555)
    symlinkSync(outside, path.join(dir, "link-outside"))

    makeWritableBeforeRemove(dir)
    expect((lstatSync(roFile).mode & 0o200) !== 0).toBe(true)
    expect((lstatSync(outside).mode & 0o777)).toBe(0o444)
    rmSync(dir, { recursive: true, force: true })
    expect(existsSync(dir)).toBe(false)
    expect(readFileSync(outside, "utf8")).toBe("keep-readonly")
  })

  test("extractZipSafe 支持目录条目与 >4096 条目并拒绝穿越和符号链接", async () => {
    const { extractZipSafe } = await subject()
    const entriesList: [string, Uint8Array][] = [["python/", Buffer.alloc(0)], ["python/bin/", Buffer.alloc(0)]]
    for (let i = 0; i < 4100; i++) entriesList.push([`python/lib/f${i}.txt`, Buffer.from(`v${i}`)])
    const bigZip = archiveFixture("safe-4100.zip", entriesList)
    const dest = target("safe-4100-out")
    const res = await extractZipSafe(bigZip, dest, { maxEntries: 8192 })
    expect(res.filesExtracted).toBe(4100)
    expect(readFileSync(path.join(dest, "python/lib/f4099.txt"), "utf8")).toBe("v4099")

    // 默认 8192 下拒绝超出上限
    await expect(extractZipSafe(bigZip, target("safe-too-many"), { maxEntries: 100 })).rejects.toThrow(/limit/i)

    // 拒绝路径穿越
    const traversalZip = archiveFixture("safe-traversal.zip", [["../escape.txt", Buffer.from("bad")]])
    await expect(extractZipSafe(traversalZip, target("safe-traversal-out"))).rejects.toThrow(/path/i)

    // 拒绝符号链接属性 (0o120000 << 16)
    const chunks: Uint8Array[] = []
    const z = new Zip((err, d) => { if (err) throw err; chunks.push(d) })
    const f = new ZipPassThrough("badlink")
    f.os = 3
    f.attrs = ((0o120777) << 16) >>> 0
    z.add(f)
    f.push(Buffer.from("/etc/passwd"), true)
    z.end()
    const symZip = target("safe-symlink.zip")
    writeFileSync(symZip, Buffer.concat(chunks))
    await expect(extractZipSafe(symZip, target("safe-symlink-out"))).rejects.toThrow(/type|unsupported/i)
  })
})
