// 真实npm本地包→Node CLI→随包运行时；仅本机假上游。原始启动token只在内存/工具交接中存在，不写证据文件。
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { chromePath } from "../../../apps/gateway/src/env"

const root = path.resolve(import.meta.dir, "../../.."), evidence = import.meta.dir
const base = mkdtempSync(path.join(root, ".cache/s01-cli-web-")), stage = path.join(base, "package")
const packageRoot = path.join(root, "packages/launcher"), hostBin = path.join(base, "host-bin")
mkdirSync(stage); mkdirSync(hostBin)
const node = Bun.which("node")!, npm = Bun.which("npm")!
symlinkSync(node, path.join(hostBin, "node"))
for (const file of ["package.json", "README.md", "LICENSE", "dist/cli.mjs", "dist/fflate-LICENSE"]) { mkdirSync(path.dirname(path.join(stage, file)), { recursive: true }); copyFileSync(path.join(packageRoot, file), path.join(stage, file)) }
const emptyGlobalConfig = path.join(base, "empty-global.npmrc"); writeFileSync(emptyGlobalConfig, "")
const npmEnv = { PATH: hostBin + ":/usr/bin:/bin", HOME: path.join(base, "npm-home"), NPM_CONFIG_USERCONFIG: "/dev/null", NPM_CONFIG_GLOBALCONFIG: emptyGlobalConfig, NPM_CONFIG_AUDIT: "false", NPM_CONFIG_FUND: "false", NPM_CONFIG_UPDATE_NOTIFIER: "false" }
mkdirSync(npmEnv.HOME)
const pack = Bun.spawnSync([npm, "pack", "--ignore-scripts", "--json"], { cwd: stage, env: npmEnv, stdout: "pipe", stderr: "pipe" })
if (pack.exitCode !== 0) { writeFileSync(path.join(evidence, "cli-web-pack-failure.json"), JSON.stringify({ exitCode: pack.exitCode, stdout: pack.stdout.toString(), stderr: pack.stderr.toString() })); throw new Error(pack.stderr.toString()) }
const packed = JSON.parse(pack.stdout.toString())[0]
const expectedFiles = ["LICENSE", "README.md", "dist/cli.mjs", "dist/fflate-LICENSE", "package.json"].sort()
if (JSON.stringify(packed.files.map((f: any) => f.path).sort()) !== JSON.stringify(expectedFiles)) throw new Error("Unexpected npm package file list")
const tgz = path.join(stage, packed.filename)
const reusedInstall = process.env.KILLSTATA_S01_REUSE_INSTALL
if (reusedInstall && !path.resolve(reusedInstall).startsWith(path.join(root, ".cache") + path.sep)) throw new Error("S01 reuse must be an owned project cache install")
const installation = { installRoot: reusedInstall ? path.resolve(reusedInstall) : path.join(base, "独立 install"), dataRoot: path.join(base, "研究 data") }
const artifact = process.env.KILLSTATA_S01_ARTIFACT ? JSON.parse(readFileSync(process.env.KILLSTATA_S01_ARTIFACT, "utf8")) : { archive: path.join(root, ".cache/archive-real-t2n5jj09/release.zip"), archiveSha256: "60ab81184c041f23e330e641f3fb3ca67b338a7d1aff1c6191abd415d9cf3fe2", manifestSha256: "4a29ac0ec516e2d1f11c0f3a3ebb4570b7de377ad93a5805c9abce5e48870131" }
const archive = artifact.archive, archiveSha = artifact.archiveSha256, manifestSha = artifact.manifestSha256
const sourceFiles = [...["cli", "archive", "args", "install", "runtime", "activation", "locks", "start", "process-group"].map((s) => `packages/launcher/src/${s}.ts`), "scripts/release-manifest.ts"]
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const pin = Object.fromEntries(sourceFiles.map((f) => [f, sha(readFileSync(path.join(root, f)))]))
writeFileSync(path.join(evidence, "cli-web-start.json"), JSON.stringify({ base, installation, reusedRuntime: !!reusedInstall, tgz, packed, archive, archiveSha, manifestSha, pin, nodeVersion: Bun.spawnSync([node, "--version"]).stdout.toString().trim(), providerCalls: 0 }, null, 2))
const python = `from pathlib import Path
from killstata_econometrics_engine.tables import read_table
left=read_table('synthetic_panel_predictors.csv')
right=read_table('synthetic_panel_outcomes.csv')
joined=left.merge(right,on=['unit_id','year'],how='inner',validate='one_to_one')
Path('sample-summary.csv').write_text('item,rows\\nleft,'+str(len(left))+'\\nright,'+str(len(right))+'\\nmatched,'+str(len(joined))+'\\n',encoding='utf-8')
Path('install-smoke.md').write_text('# 本地安装检查\\n\\n合成输入匹配行数：'+str(len(joined))+'。这里只验证文件与复现链路。\\n',encoding='utf-8')
`
const command = `cat > run.py <<'KS_PY'\n${python}\nKS_PY\npython run.py`
const delta = (value: any, finish: string | null = null) => ({ choices: [{ index: 0, delta: value, finish_reason: finish }] })
const sse = (...xs: any[]) => xs.map((x) => `data: ${typeof x === "string" ? x : JSON.stringify(x)}\n\n`).join("")
const tool = (name: string, args: any, id: string) => sse(delta({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }), delta({}, "tool_calls"), "[DONE]")
const replies = [tool("exec_command", { cmd: command, yield_time_ms: 30000 }, "install-exec"), tool("research_deliver", { title: "本地安装检查", summary: "合成数据文件摘要，仅验证安装和复现链路。", files: ["sample-summary.csv", "install-smoke.md"], entrypoint: "run.py" }, "install-deliver"), sse(delta({ content: "本地安装检查已完成，请在交付面板查看文件和下载复现包。" }), delta({}, "stop"), "[DONE]")]
const requests: any[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
  if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "deepseek-flash", name: "synthetic install upstream" }] })
  const body = await req.json(); requests.push(body)
  if (requests.length > 8) return new Response("synthetic request cap", { status: 429 })
  const last = body.messages?.filter((m: any) => m.role === "tool").at(-1), output = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "")
  const pending = /Process running with session ID (\d+)/.exec(output)
  const response = pending ? tool("write_stdin", { session_id: Number(pending[1]), chars: "", yield_time_ms: 1000 }, `install-poll-${requests.length}`) : /交付被拒绝/.test(output) ? sse(delta({ content: "本地安装检查未完成，交付被拒绝。" }), delta({}, "stop"), "[DONE]") : replies.shift() ?? sse(delta({ content: "本地检查结束。" }), delta({}, "stop"), "[DONE]")
  return new Response(response, { headers: { "content-type": "text/event-stream" } })
} })
const child = Bun.spawn([npm, "exec", "--offline", "--yes", "--package", tgz, "--", "killstata-harness", "run", "--archive", archive, "--archive-sha", archiveSha, "--manifest-sha", manifestSha, "--install-dir", installation.installRoot, "--data-dir", installation.dataRoot, "--no-open"], { cwd: base, env: { ...npmEnv, DEEPSEEK_API_KEY: "synthetic-install-only-no-provider", UPSTREAM_BASE_URL: `http://127.0.0.1:${upstream.port}/v1` }, stdout: "pipe", stderr: "pipe" })
let stdout = "", stderr = "", announced = false, ended = false, browserChild: ReturnType<typeof Bun.spawn> | undefined
const sanitize = (s: string) => s.replace(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/g, "[ephemeral-launch-link]")
const collect = async (stream: ReadableStream<Uint8Array>, isError: boolean) => {
  for await (const chunk of stream) {
    const text = new TextDecoder().decode(chunk)
    if (isError) stderr += text
    else {
      stdout += text
      if (!announced) {
        const url = stdout.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/)?.[0]
        if (url) {
          announced = true; console.log(JSON.stringify({ stage: "READY_FOR_BROWSER", base, launchUrl: process.env.KILLSTATA_S01_HEADLESS ? "[used by isolated browser]" : url, origin: new URL(url).origin }))
          if (process.env.KILLSTATA_S01_HEADLESS) {
            browserChild = Bun.spawn([process.execPath, "--no-env-file", path.join(root, "apps/web/e2e/installed-local.ts")], { cwd: base, env: { PATH: npmEnv.PATH, CHROME_PATH: chromePath(), KILLSTATA_S01_LAUNCH_URL: url, KILLSTATA_S01_BASE: base }, stdout: "pipe", stderr: "pipe" })
            void new Response(browserChild.stdout as ReadableStream).text().then((text) => writeFileSync(path.join(base, "browser-stdout.log"), text))
            void new Response(browserChild.stderr as ReadableStream).text().then((text) => writeFileSync(path.join(base, "browser-stderr.log"), text))
          }
        }
      }
    }
    writeFileSync(path.join(evidence, "cli-web-stdout.log"), sanitize(stdout)); writeFileSync(path.join(evidence, "cli-web-stderr.log"), sanitize(stderr))
  }
}
void collect(child.stdout, false); void collect(child.stderr, true)
void child.exited.then(() => ended = true)
const started = Date.now()
try {
  while (!existsSync(path.join(base, "ui-completed.json"))) {
    if (ended) throw new Error(`CLI exited before browser acceptance: ${sanitize(stderr).slice(-1000)}`)
    if (Date.now() - started > 20 * 60 * 1000) throw new Error("Browser acceptance timed out")
    await Bun.sleep(250)
  }
  if (browserChild) await browserChild.exited
  const ui = JSON.parse(readFileSync(path.join(base, "ui-completed.json"), "utf8"))
  const result = { stage: "ui_complete", status: ui.status, base, elapsedMs: Date.now() - started, fakeRequests: requests.length, ui, drift: sourceFiles.filter((f) => sha(readFileSync(path.join(root, f))) !== pin[f]), providerCalls: 0 }
  writeFileSync(path.join(evidence, "cli-web-ui-result.json"), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result))
  if (ui.status !== "passed") process.exitCode = 1
} finally {
  const lock = path.join(installation.installRoot, ".run.lock")
  if (existsSync(lock)) { const owner = JSON.parse(readFileSync(lock, "utf8")); try { process.kill(owner.pid, "SIGINT") } catch {} }
  const timer = setTimeout(() => child.kill("SIGTERM"), 10000)
  const code = await child.exited; clearTimeout(timer); upstream.stop(true)
  writeFileSync(path.join(evidence, "cli-web-exit.json"), JSON.stringify({ code, lockRemains: existsSync(lock), providerCalls: 0 }, null, 2))
}
