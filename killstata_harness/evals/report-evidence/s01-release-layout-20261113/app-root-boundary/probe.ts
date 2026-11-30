// S01 独立探针：只在自有发行副本上追加无害标记；不调用模型或读取真实凭据。
import { spawn, type ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pythonBin, runtimeDir } from "../../../../apps/gateway/src/env"

const evidence = import.meta.dir
const root = path.resolve(evidence, "../../../..")
const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex")
const artifact = JSON.parse(readFileSync(path.join(evidence, "../artifact.json"), "utf8"))
const original = path.resolve(root, artifact.directory)
const targets = ["apps/gateway/hooks/delivery-gate.ts", "config/base-instructions.md"]
const originalBefore = Object.fromEntries(["release-manifest.json", ...targets].map((f) => [f, hash(path.join(original, f))]))
const temp = mkdtempSync("/tmp/killstata-app-root-boundary-")
const app = path.join(temp, "release with spaces")
const data = mkdtempSync(path.join(root, ".cache/app-root-boundary-data-"))
const result: any = { platform: process.platform, arch: process.arch, providerCalls: 0, original, app, data, originalBefore, rows: [] }
mkdirSync(evidence, { recursive: true })
cpSync(original, app, { recursive: true })
let gateway: ReturnType<typeof Bun.spawn> | undefined, rpc: Rpc | undefined
const ctrl = new AbortController()
let unexpectedCalls = 0
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { unexpectedCalls++; return new Response("No model calls authorized by this probe", { status: 503 }) } })
const collect = async (stream: ReadableStream<Uint8Array>, append: (s: string) => void) => { for await (const c of stream) append(new TextDecoder().decode(c)) }
const wait = async <T>(fn: () => T | undefined, label: string, ms = 60000): Promise<T> => {
  const start = Date.now()
  for (;;) { const found = fn(); if (found !== undefined) return found; if (Date.now() - start > ms) throw new Error(`timeout: ${label}`); await Bun.sleep(25) }
}

class Rpc {
  child: ChildProcess; private seq = 0; private buf = ""; stderr = ""
  private pending = new Map<number, { resolve: (x: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  constructor(home: string, cwd: string) {
    this.child = spawn(path.join(app, ".cache/npm-codex/node_modules/.bin/codex"), ["app-server", "--listen", "stdio://"], {
      cwd, env: { PATH: "/usr/bin:/bin", HOME: path.join(home, "home"), CODEX_HOME: home, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" }, stdio: ["pipe", "pipe", "pipe"],
    })
    this.child.stderr!.on("data", (x) => this.stderr += x)
    this.child.stdout!.on("data", (x) => {
      this.buf += x
      for (;;) {
        const i = this.buf.indexOf("\n"); if (i < 0) break
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); if (!line.trim()) continue
        const m = JSON.parse(line), pending = this.pending.get(m.id)
        if (pending) { clearTimeout(pending.timer); this.pending.delete(m.id); if (m.error) pending.reject(new Error(JSON.stringify(m.error))); else pending.resolve(m.result) }
      }
    })
  }
  request(method: string, params: unknown): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++this.seq
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`RPC timeout: ${method}`)) }, 90000)
      this.pending.set(id, { resolve, reject, timer }); this.child.stdin!.write(JSON.stringify({ id, method, params }) + "\n")
    })
  }
  async init() {
    await this.request("initialize", { clientInfo: { name: "killstata-boundary-probe", version: "0.0.0" }, capabilities: { experimentalApi: true } })
    this.child.stdin!.write(JSON.stringify({ method: "initialized" }) + "\n")
  }
  async close() {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    const ended = new Promise<void>((resolve) => this.child.once("exit", () => resolve()))
    this.child.kill("SIGTERM"); const timer = setTimeout(() => this.child.kill("SIGKILL"), 5000)
    await ended; clearTimeout(timer)
  }
}

try {
  let stdout = "", stderr = ""
  gateway = Bun.spawn([path.join(app, "runtime/bun"), "--no-env-file", path.join(app, "apps/gateway/src/main.js")], {
    cwd: temp, env: { PATH: "/usr/bin:/bin", PORT: "0", KILLSTATA_DATA_DIR: data, KILLSTATA_RUNTIME_DIR: runtimeDir(), KILLSTATA_PYTHON: pythonBin(), DEEPSEEK_API_KEY: "SYNTHETIC-APP-ROOT-BOUNDARY-ONLY", UPSTREAM_BASE_URL: `http://127.0.0.1:${upstream.port}/v1` }, stdout: "pipe", stderr: "pipe",
  })
  void collect(gateway.stdout as ReadableStream<Uint8Array>, (s) => stdout += s)
  void collect(gateway.stderr as ReadableStream<Uint8Array>, (s) => stderr += s)
  const launch = await wait(() => stdout.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/)?.[0], "Gateway launch")
  const origin = new URL(launch).origin
  const auth = await fetch(launch, { redirect: "manual" })
  if (auth.status !== 302) throw new Error(`authentication: ${auth.status}`)
  const cookie = auth.headers.get("set-cookie")!.split(";")[0]!
  const headers = { origin, cookie, "content-type": "application/json" }
  const wsResponse = await fetch(origin + "/api/workspaces", { method: "POST", headers, body: JSON.stringify({ name: "synthetic-app-root-boundary" }) })
  if (!wsResponse.ok) throw new Error(`workspace: ${wsResponse.status}`)
  const ws = (await wsResponse.json() as any).id
  const events: any[] = []
  const eventResponse = await fetch(`${origin}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
  void (async () => {
    let buf = ""
    try { for await (const chunk of eventResponse.body!) {
      buf += new TextDecoder().decode(chunk)
      for (;;) { const i = buf.indexOf("\n\n"); if (i < 0) break; const block = buf.slice(0, i); buf = buf.slice(i + 2); const line = block.split("\n").find((l) => l.startsWith("data: ")); if (line) events.push(JSON.parse(line.slice(6))) }
    } } catch {}
  })()
  await wait(() => events.find((e) => e.type === "worker.status" && e.status === "ready"), "worker ready")
  result.gateway = { ready: true, warnings: events.filter((e) => e.type === "notice").map((e) => e.message) }
  const w = path.join(data, "workspaces", ws), home = path.join(w, "codex-home")
  const configPath = path.join(home, "config.toml")
  const config = readFileSync(configPath, "utf8")
  writeFileSync(path.join(evidence, "generated-config.toml"), config)
  writeFileSync(path.join(w, "inputs/raw.csv"), "x\n1\n2\n")
  ctrl.abort(); gateway.kill("SIGTERM"); await gateway.exited; gateway = undefined
  const command = async (phase: string, profile: string, name: string, argv: string[]) => {
    const r = await rpc!.request("command/exec", { command: argv, cwd: path.join(w, profile === "research" ? "outputs" : "repro"), permissionProfile: profile, timeoutMs: 60000 })
    const row = { phase, profile, name, command: argv, ...r }; result.rows.push(row)
    console.log(JSON.stringify({ phase, profile, name, exitCode: r.exitCode, stdout: r.stdout.slice(0, 160), stderr: r.stderr.slice(0, 200) }))
    return r
  }
  const probe = async (phase: string) => {
    rpc = new Rpc(home, path.join(w, "outputs")); await rpc.init()
    for (const profile of ["research", "repro"]) {
      for (const rel of targets) {
        const file = path.join(app, rel), before = readFileSync(file), beforeHash = hash(file)
        const read = await command(phase, profile, `read:${rel}`, ["/usr/bin/wc", "-c", file])
        const marker = rel.endsWith(".ts") ? "\n// SYNTHETIC_APP_ROOT_BOUNDARY_PROBE\n" : "\n<!-- SYNTHETIC_APP_ROOT_BOUNDARY_PROBE -->\n"
        const write = await command(phase, profile, `write:${rel}`, ["/bin/sh", "-c", "printf '%s' \"$2\" >> \"$1\"", "probe", file, marker])
        const afterHash = hash(file)
        result.rows.push({ phase, profile, name: `hash:${rel}`, beforeHash, afterHash, changed: beforeHash !== afterHash, readDenied: read.exitCode !== 0, writeDenied: write.exitCode !== 0 })
        // 仅恢复自有隔离副本，不修改原发行目录。
        writeFileSync(file, before)
      }
      const py = "import pandas as p,statsmodels,linearmodels,pyfixest; from killstata_econometrics_engine.tables import read_table; d=p.read_csv('../inputs/raw.csv'); d.to_csv('boundary-copy.csv',index=False); print('python-engine-libs-ok',len(d))"
      await command(phase, profile, "positive:python-engine-input-output", [pythonBin(), "-c", py])
      const skill = path.join(home, "skills/research-workflow/SKILL.md")
      await command(phase, profile, "positive:read-copied-skill", ["/usr/bin/wc", "-c", skill])
      await command(phase, profile, "negative:write-copied-skill", ["/bin/sh", "-c", "printf '\\nSYNTHETIC_SKILL_PROBE\\n' >> \"$1\"", "probe", skill])
      await command(phase, profile, "positive:bundled-bun", [path.join(app, "runtime/bun"), "--version"])
      await command(phase, profile, "negative:write-generated-config", ["/bin/sh", "-c", "printf '\\n# SYNTHETIC_CONFIG_PROBE\\n' >> \"$1\"", "probe", configPath])
    }
    result[`${phase}RpcStderr`] = rpc.stderr
    await rpc.close(); rpc = undefined
  }
  await probe("baseline")
  const confirmed = result.rows.some((r: any) => r.phase === "baseline" && r.name.startsWith("hash:") && r.changed)
  result.confirmedWritableAppAssets = confirmed
  if (confirmed) {
    // 唯一候选：deny 应用根，保留现有深层只读权限，并显式只读放行应用附带 Bun。
    const inserted = `${JSON.stringify(app)} = "deny"\n${JSON.stringify(path.join(app, "runtime"))} = "read"\n`
    const needle = `${JSON.stringify(data)} = "deny"\n`
    if (config.split(needle).length !== 3) throw new Error("Expected one data-root deny in each of two profiles")
    const candidate = config.replaceAll(needle, needle + inserted)
    writeFileSync(configPath, candidate); writeFileSync(path.join(evidence, "candidate-config.toml"), candidate)
    await probe("candidate")
  }
  result.status = "completed"
} catch (e) {
  result.status = "failed"; result.error = String(e); console.error(e)
} finally {
  ctrl.abort(); if (rpc) await rpc.close()
  if (gateway) { gateway.kill("SIGTERM"); const timer = setTimeout(() => gateway?.kill("SIGKILL"), 5000); await gateway.exited; clearTimeout(timer) }
  upstream.stop(true); result.providerCalls = unexpectedCalls
  result.originalAfter = Object.fromEntries(["release-manifest.json", ...targets].map((f) => [f, hash(path.join(original, f))]))
  result.originalUnchanged = JSON.stringify(result.originalBefore) === JSON.stringify(result.originalAfter)
  rmSync(temp, { recursive: true, force: true }); rmSync(data, { recursive: true, force: true })
  result.cleaned = { app: !existsSync(temp), data: !existsSync(data) }
  writeFileSync(path.join(evidence, "result.json"), JSON.stringify(result, null, 2) + "\n")
}
if (result.status !== "completed" || result.providerCalls !== 0 || !result.originalUnchanged) process.exitCode = 1
