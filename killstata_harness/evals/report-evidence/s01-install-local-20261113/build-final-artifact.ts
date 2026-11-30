// 本地审核用产物，不发布。完整bytes/hash和构建源码pin一并保存。
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { buildRelease } from "../../../scripts/release"
import { packReleaseArchive } from "../../../packages/launcher/src/archive"

const root = path.resolve(import.meta.dir, "../../.."), base = mkdtempSync(path.join(root, ".cache/s01-final-release-"))
const sourceFiles = ["scripts/release.ts", "scripts/release-manifest.ts", "apps/gateway/src/main.ts", "apps/gateway/src/http.ts", "apps/gateway/src/codex-home.ts", "apps/web/src/components/Composer.tsx", "packages/codex-client/src/profile.ts"]
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
const pin = Object.fromEntries(sourceFiles.map((f) => [f, sha(readFileSync(path.join(root, f)))]))
const releaseDirectory = path.join(base, "release"), archive = path.join(base, "release.zip")
await buildRelease({ outDir: releaseDirectory, bunNoticePath: path.join(root, "licenses/Bun-v1.3.14-LICENSE.md"), uvBinPath: Bun.which("uv")!, uvNoticePath: path.join(root, "licenses/uv-v0.11.26-NOTICE.md") })
const packed = await packReleaseArchive(releaseDirectory, archive)
const result = { releaseDirectory, archive, ...packed, pin, drift: sourceFiles.filter((f) => sha(readFileSync(path.join(root, f))) !== pin[f]), providerCalls: 0 }
writeFileSync(path.join(import.meta.dir, "final-artifact.json"), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result))
if (result.drift.length) process.exitCode = 1
