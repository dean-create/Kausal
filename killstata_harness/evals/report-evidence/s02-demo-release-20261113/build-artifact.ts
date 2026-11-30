// S02独立审核产物，不覆盖S01的发布元信息。
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { buildRelease } from "../../../scripts/release"
import { packReleaseArchive } from "../../../packages/launcher/src/archive"

const root = path.resolve(import.meta.dir, "../../.."), base = mkdtempSync(path.join(root, ".cache/s02-demo-release-"))
const paths = ["scripts/release.ts", "apps/web/src/main.tsx", "apps/web/src/Demo.tsx", "apps/web/src/Welcome.tsx", "apps/web/src/demo-loader.ts", "apps/web/src/api.ts", "apps/web/src/store.ts", "apps/web/public/demos/synthetic-panel-v1/manifest.json"]
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
const pin = Object.fromEntries(paths.map((f) => [f, sha(readFileSync(path.join(root, f)))]))
const releaseDirectory = path.join(base, "release"), archive = path.join(base, "release.zip")
await buildRelease({ outDir: releaseDirectory, bunNoticePath: path.join(root, "licenses/Bun-v1.3.14-LICENSE.md"), uvBinPath: Bun.which("uv")!, uvNoticePath: path.join(root, "licenses/uv-v0.11.26-NOTICE.md") })
const packed = await packReleaseArchive(releaseDirectory, archive)
const result = { releaseDirectory, archive, ...packed, pin, drift: paths.filter((f) => sha(readFileSync(path.join(root, f))) !== pin[f]), providerCalls: 0 }
writeFileSync(path.join(import.meta.dir, "artifact.json"), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result))
if (result.drift.length) process.exitCode = 1
