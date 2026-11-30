// 真实发行目录的手工浏览器检查；没有模型替身逻辑，任何上游请求都计为失败。
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { verifyRelease } from "../../../scripts/release-manifest"
import { pythonBin, runtimeDir } from "../../../apps/gateway/src/env"

const root = path.resolve(import.meta.dir, "../../.."), evidence = import.meta.dir
const artifact = JSON.parse(readFileSync(path.join(evidence, "artifact.json"), "utf8"))
await verifyRelease(artifact.releaseDirectory, { expectedManifestSha256: artifact.manifestSha256 })
const base = mkdtempSync(path.join(root, ".cache/s02-demo-ui-")), data = path.join(base, "data")
mkdirSync(data); writeFileSync(path.join(data, "existing-study-sentinel.txt"), "original-study-unchanged")
const snapshot = (dir: string): Record<string, string> => Object.fromEntries(readdirSync(dir).flatMap((n): [string, string][] => { const f = path.join(dir, n); if (statSync(f).isDirectory()) return Object.entries(snapshot(f)).map(([p, h]) => [n + "/" + p, h]); return [[n, createHash("sha256").update(readFileSync(f)).digest("hex")]] }))
const before = snapshot(data); let requests = 0
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { requests++; return new Response("Unexpected model request during demo", { status: 503 }) } })
const child = Bun.spawn([path.join(artifact.releaseDirectory, "runtime/bun"), "--no-env-file", path.join(artifact.releaseDirectory, "apps/gateway/src/main.js")], { cwd: base, env: { PATH: "/usr/bin:/bin", PORT: "0", KILLSTATA_DATA_DIR: data, KILLSTATA_RUNTIME_DIR: runtimeDir(), KILLSTATA_PYTHON: pythonBin(), DEEPSEEK_API_KEY: "synthetic-demo-no-model", UPSTREAM_BASE_URL: `http://127.0.0.1:${upstream.port}/v1` }, stdout: "pipe", stderr: "pipe" })
let output = "", error = "", announced = false, ended = false
void child.exited.then(() => ended = true)
void (async () => { for await (const b of child.stdout) { output += new TextDecoder().decode(b); if (!announced) { const launchUrl = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/)?.[0]; if (launchUrl) { announced = true; console.log(JSON.stringify({ base, launchUrl, origin: new URL(launchUrl).origin })) } } } })()
void new Response(child.stderr).text().then((s) => error = s)
const started = Date.now()
try {
  while (!readdirSync(base).includes("browser-result.json")) { if (ended) throw new Error("Published Gateway exited: " + error); if (Date.now() - started > 20 * 60 * 1000) throw new Error("Demo browser acceptance timeout"); await Bun.sleep(250) }
  const after = snapshot(data), ui = JSON.parse(readFileSync(path.join(base, "browser-result.json"), "utf8"))
  const result = { base, artifact: artifact.manifestSha256, ui, upstreamRequests: requests, dataUnchanged: JSON.stringify(before) === JSON.stringify(after), providerCalls: 0 }
  writeFileSync(path.join(evidence, "published-browser.json"), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result))
  if (requests || !result.dataUnchanged || ui.status !== "passed") process.exitCode = 1
} finally {
  child.kill("SIGTERM"); const timer = setTimeout(() => child.kill("SIGKILL"), 5000); await child.exited; clearTimeout(timer); upstream.stop(true)
  writeFileSync(path.join(evidence, "published-browser-stderr.log"), error.replace(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/g, "[ephemeral-launch-link]"))
}
