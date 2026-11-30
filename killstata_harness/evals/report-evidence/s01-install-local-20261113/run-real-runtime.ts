// 使用开发Bun构建后，以Node + PATH=/usr/bin:/bin验证消费端；所有运行时目录均为自有隔离目录。
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { buildRelease } from "../../../scripts/release"

const root = path.resolve(import.meta.dir, "../../.."), evidence = import.meta.dir
const base = mkdtempSync(path.join(root, ".cache/s01-real-runtime-"))
const release = path.join(base, "release 中文")
const uv = Bun.which("uv"), node = Bun.which("node")
if (!uv || !node) throw new Error("Build-host uv/Node input is unavailable")
await buildRelease({ outDir: release, bunNoticePath: path.join(root, "evals/report-evidence/s01-release-layout-20261113/inputs", `bun-v${Bun.version}-LICENSE.md`), uvBinPath: uv, uvNoticePath: path.join(root, "evals/report-evidence/s01-release-layout-20261113/uv-inputs/uv-v0.11.26-NOTICE.md") })
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
const options = { installRoot: path.join(base, "安装 with spaces"), dataRoot: path.join(base, "研究data"), expectedManifestSha256: sha(readFileSync(path.join(release, "release-manifest.json"))) }
const entry = path.join(base, "consumer.ts"), bundle = path.join(base, "consumer.mjs")
writeFileSync(entry, `import { prepareLocalRelease } from ${JSON.stringify(path.join(root, "packages/launcher/src/runtime.ts"))};\nconst started=Date.now();const ready=await prepareLocalRelease(process.argv[2],{...JSON.parse(process.argv[3]),onProgress:phase=>console.log(JSON.stringify({phase,elapsedMs:Date.now()-started}))});console.log(JSON.stringify({ready,elapsedMs:Date.now()-started}));`)
const built = await Bun.build({ entrypoints: [entry], target: "node", format: "esm" })
if (!built.success) throw new Error("Node consumer build failed")
await Bun.write(bundle, built.outputs[0]!)
const pinFiles = ["packages/launcher/src/runtime.ts", "packages/launcher/src/install.ts", "scripts/release.ts", "scripts/release-manifest.ts"]
const pin = Object.fromEntries(pinFiles.map((f) => [f, sha(readFileSync(path.join(root, f)))]))
writeFileSync(path.join(evidence, "runtime-real-start.json"), JSON.stringify({ base, source: release, options, pin, providerCalls: 0 }, null, 2))
const child = Bun.spawn([node, bundle, release, JSON.stringify(options)], { cwd: base, env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" })
const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
writeFileSync(path.join(evidence, "runtime-real-stdout.log"), stdout); writeFileSync(path.join(evidence, "runtime-real-stderr.log"), stderr)
const result = { base, exitCode, pin, drift: pinFiles.filter((f) => sha(readFileSync(path.join(root, f))) !== pin[f]), providerCalls: 0 }
writeFileSync(path.join(evidence, "runtime-real-result.json"), JSON.stringify(result, null, 2) + "\n")
console.log(JSON.stringify(result)); process.exit(exitCode)
