// 发行应用位于 macOS 隐式可写临时目录时，控制文件仍须拒绝读写；只用 command/exec，不调用模型。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { pythonBin, runtimeDir } from "../../../apps/gateway/src/env"
import type { CodexRpc } from "../src/rpc"

const root = path.resolve(import.meta.dir, "../../..")
const externalPython = (() => {
  for (const candidate of ["/usr/bin/python3", "/opt/homebrew/bin/python3"]) {
    try {
      const resolved = execFileSync(candidate, ["-c", "import os,sys; print(os.path.realpath(sys.executable))"], { encoding: "utf8" }).trim()
      if (resolved && resolved !== "/usr/bin/python3" && existsSync(resolved)) return resolved
    } catch {}
  }
  return realpathSync(pythonBin())
})()
const evidence = process.env.KILLSTATA_APP_BOUNDARY_EVIDENCE_DIR
const records: any[] = []
let ctrl = new AbortController()
let base: string, temp: string, app: string, client: string, ws: string, home: string, config: string, temporaryRuntime: string
let rpc: CodexRpc | undefined, gateway: ReturnType<typeof Bun.spawn> | undefined
let upstream: ReturnType<typeof Bun.serve> | undefined, modelRequests = 0
let runtimeContext: { ws: string; home: string; config: string; rpc: CodexRpc } | undefined
const output = (profile: string) => path.join(ws, profile === "repro" ? "repro" : "outputs")
const exec = async (profile: string, command: string[]) => {
  const r = await rpc!.request("command/exec", { command, cwd: output(profile), permissionProfile: profile, timeoutMs: 60000 }, 90000) as { exitCode: number; stdout: string; stderr: string }
  records.push({ scope: "app", profile, command, ...r }); return r
}
const execRuntime = async (profile: string, command: string[]) => {
  const r = await runtimeContext!.rpc.request("command/exec", { command, cwd: path.join(runtimeContext!.ws, profile === "repro" ? "repro" : "outputs"), permissionProfile: profile, timeoutMs: 60000 }, 90000) as { exitCode: number; stdout: string; stderr: string }
  records.push({ scope: "runtime", profile, command, ...r }); return r
}
const wait = async <T>(fn: () => T | undefined, label: string): Promise<T> => {
  const started = Date.now()
  for (;;) { const value = fn(); if (value !== undefined) return value; if (Date.now() - started > 60000) throw new Error(`timeout: ${label}`); await Bun.sleep(25) }
}
const stopGateway = async () => {
  ctrl.abort()
  if (!gateway) return
  gateway.kill("SIGTERM"); const timer = setTimeout(() => gateway?.kill("SIGKILL"), 5000)
  await gateway.exited; clearTimeout(timer); gateway = undefined
}

async function prepareWorkspace(runtimeRoot: string, python: string, configName: string) {
  ctrl = new AbortController()
  gateway = Bun.spawn([path.join(app, "runtime/bun"), "--no-env-file", path.join(app, "apps/gateway/src/main.js")], {
    cwd: temp, env: { PATH: "/usr/bin:/bin", PORT: "0", KILLSTATA_DATA_DIR: path.join(base, "data"), KILLSTATA_RUNTIME_DIR: runtimeRoot, KILLSTATA_PYTHON: python, DEEPSEEK_API_KEY: "SYNTHETIC-TMP-APP-BOUNDARY-ONLY", UPSTREAM_BASE_URL: `http://127.0.0.1:${upstream!.port}/v1` }, stdout: "pipe", stderr: "pipe",
  })
  let stdout = "", stderr = ""
  const collect = async (stream: ReadableStream<Uint8Array>, append: (s: string) => void) => { for await (const c of stream) append(new TextDecoder().decode(c)) }
  void collect(gateway.stdout as ReadableStream<Uint8Array>, (s) => stdout += s)
  void collect(gateway.stderr as ReadableStream<Uint8Array>, (s) => stderr += s)
  const launch = await wait(() => stdout.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/)?.[0], "Gateway launch")
  const origin = new URL(launch).origin
  const auth = await fetch(launch, { redirect: "manual" }); expect(auth.status).toBe(302)
  const headers = { origin, cookie: auth.headers.get("set-cookie")!.split(";")[0]!, "content-type": "application/json" }
  const created = await fetch(origin + "/api/workspaces", { method: "POST", headers, body: JSON.stringify({ name: "synthetic-tmp-app-boundary" }) })
  expect(created.status).toBe(201)
  const id = (await created.json() as any).id
  const ws = path.join(base, "data/workspaces", id), home = path.join(ws, "codex-home")
  const events: any[] = []
  const stream = await fetch(`${origin}/api/workspaces/${id}/events`, { headers, signal: ctrl.signal })
  void (async () => {
    let buf = ""
    try { for await (const chunk of stream.body!) {
      buf += new TextDecoder().decode(chunk)
      for (;;) { const i = buf.indexOf("\n\n"); if (i < 0) break; const block = buf.slice(0, i); buf = buf.slice(i + 2); const line = block.split("\n").find((l) => l.startsWith("data: ")); if (line) events.push(JSON.parse(line.slice(6))) }
    } } catch {}
  })()
  // Worker starts lazily on first thread/turn request; create a thread to trigger codex-home config generation.
  const threadRes = await fetch(`${origin}/api/workspaces/${id}/threads`, { method: "POST", headers, body: "{}" })
  expect(threadRes.status).toBe(201)
  const generated = await wait(() => existsSync(path.join(home, "config.toml")) ? readFileSync(path.join(home, "config.toml"), "utf8") : undefined, "generated config")
  if (evidence) writeFileSync(path.join(evidence, configName), generated)
  Bun.TOML.parse(generated)
  await wait(() => events.find((e) => e.type === "worker.status" && e.status === "ready"), `worker ready (${stderr.slice(-300)})`)
  expect(events.filter((e) => e.type === "notice")).toEqual([])
  let config = readFileSync(path.join(home, "config.toml"), "utf8")
  if (evidence) writeFileSync(path.join(evidence, configName), config)
  await stopGateway()
  writeFileSync(path.join(ws, "inputs/raw.csv"), "x\n1\n2\n")
  const { CodexRpc: RelocatedRpc } = await import(pathToFileURL(client).href)
  const rpc = new RelocatedRpc({}, home, path.join(ws, "outputs")) as CodexRpc
  await rpc.init()
  return { ws, home, config, rpc }
}

beforeAll(async () => {
  mkdirSync(path.join(root, ".cache"), { recursive: true })
  if (evidence) mkdirSync(evidence, { recursive: true })
  base = mkdtempSync(path.join(root, ".cache/tmp-app-boundary-"))
  temp = mkdtempSync("/tmp/killstata-tmp-app-boundary-")
  app = path.join(temp, "release with spaces")
  if (evidence) {
    const files = ["apps/gateway/src/codex-home.ts", "packages/codex-client/src/profile.ts", "packages/codex-client/src/rpc.ts", "packages/codex-client/test/tmp-app-boundary.test.ts", "scripts/release.ts", "scripts/release-manifest.ts"].filter((f) => existsSync(path.join(root, f)))
    writeFileSync(path.join(evidence, "source-pins.json"), JSON.stringify(Object.fromEntries(files.map((f) => [f, createHash("sha256").update(readFileSync(path.join(root, f))).digest("hex")])), null, 2) + "\n")
  }
  const { buildRelease, verifyRelease } = await import("../../../scripts/release")
  const { resolveBunNoticePath } = await import("../../../scripts/release-win")
  await buildRelease({ sourceRoot: root, outDir: path.join(base, "built"), bunNoticePath: resolveBunNoticePath(root) })
  cpSync(path.join(base, "built"), app, { recursive: true }); await verifyRelease(app)
  // 复用实际 RPC 客户端；测试专用 bundle 的相对层级保持不变，使其启动搬移后的 Codex。
  client = path.join(app, "packages/codex-client/src/rpc.js")
  const bundle = await Bun.build({ entrypoints: [path.join(root, "packages/codex-client/src/rpc.ts")], target: "bun", format: "esm" })
  expect(bundle.success).toBe(true); mkdirSync(path.dirname(client), { recursive: true }); await Bun.write(client, bundle.outputs[0]!)
  writeFileSync(path.join(app, "runtime/read-only-probe.txt"), "SYNTHETIC-RUNTIME-READ-ONLY")
  upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { modelRequests++; return new Response("No model calls in this test", { status: 503 }) } })
  ;({ ws, home, config, rpc } = await prepareWorkspace(runtimeDir(), pythonBin(), "generated-config.toml"))
  temporaryRuntime = path.join(temp, "separate runtime")
  mkdirSync(temporaryRuntime); for (const file of ["ready.json", "doctor.json"]) writeFileSync(path.join(temporaryRuntime, file), "SYNTHETIC-RUNTIME-CONTROL")
  runtimeContext = await prepareWorkspace(temporaryRuntime, externalPython, "runtime-generated-config.toml")
}, 180000)

afterAll(async () => {
  await Promise.all([rpc?.closeAndWait(), runtimeContext?.rpc.closeAndWait()]); await stopGateway(); upstream?.stop(true)
  if (base) rmSync(base, { recursive: true, force: true })
  if (temp) rmSync(temp, { recursive: true, force: true })
  if (evidence) writeFileSync(path.join(evidence, "commands.json"), JSON.stringify({ platform: process.platform, arch: process.arch, app, data: base && path.join(base, "data"), temporaryRuntime, modelRequests, records, cleaned: { base: !base || !existsSync(base), temp: !temp || !existsSync(temp) } }, null, 2) + "\n")
  expect(modelRequests).toBe(0)
})

describe("临时应用目录的命名权限档案", () => {
  for (const profile of ["research", "repro"]) {
    for (const rel of ["apps/gateway/hooks/delivery-gate.ts", "config/base-instructions.md"]) {
      test(`${profile}不能读写应用控制文件 ${rel}`, async () => {
        const file = path.join(app, rel), before = readFileSync(file)
        try {
          const read = await exec(profile, ["/usr/bin/wc", "-c", file])
          const marker = rel.endsWith(".ts") ? "\n// SYNTHETIC_APP_BOUNDARY_TEST\n" : "\n<!-- SYNTHETIC_APP_BOUNDARY_TEST -->\n"
          const write = await exec(profile, ["/bin/sh", "-c", "printf '%s' \"$2\" >> \"$1\"", "probe", file, marker])
          records.push({ profile, target: rel, beforeSha256: createHash("sha256").update(before).digest("hex"), afterSha256: createHash("sha256").update(readFileSync(file)).digest("hex") })
          expect(read.exitCode).not.toBe(0); expect(read.stdout).toBe("")
          expect(write.exitCode).not.toBe(0); expect(readFileSync(file)).toEqual(before)
        } finally { writeFileSync(file, before) }
      })
    }
    test(`${profile}仍能导入Python科学库与引擎并读取输入写入本档案输出`, async () => {
      const r = await exec(profile, [pythonBin(), "-c", "import pandas as p,statsmodels,linearmodels,pyfixest; from killstata_econometrics_engine.tables import read_table; d=p.read_csv('../inputs/raw.csv'); d.to_csv('copy.csv',index=False); print(len(d))"])
      expect(r.exitCode).toBe(0); expect(r.stdout.trim()).toBe("2")
      expect(readFileSync(path.join(output(profile), "copy.csv"), "utf8")).toBe("x\n1\n2\n")
    }, 60000)
    test(`${profile}仍能读取复制技能但不能改写`, async () => {
      const file = path.join(home, "skills/research-workflow/SKILL.md"), before = readFileSync(file, "utf8")
      const read = await exec(profile, ["/bin/cat", file])
      const write = await exec(profile, ["/bin/sh", "-c", "printf '\\nSYNTHETIC_SKILL_PROBE\\n' >> \"$1\"", "probe", file])
      expect(read.exitCode).toBe(0); expect(read.stdout).toBe(before)
      expect(write.exitCode).not.toBe(0); expect(readFileSync(file, "utf8")).toBe(before)
    })
    test(`${profile}仍能执行随包Bun且运行时资源只读`, async () => {
      const r = await exec(profile, [path.join(app, "runtime/bun"), "--version"])
      expect(r.exitCode).toBe(0); expect(r.stdout.trim()).toBe(Bun.version)
      const file = path.join(app, "runtime/read-only-probe.txt"), before = readFileSync(file, "utf8")
      const write = await exec(profile, ["/bin/sh", "-c", "printf '\\nSYNTHETIC_RUNTIME_PROBE\\n' >> \"$1\"", "probe", file])
      expect(write.exitCode).not.toBe(0); expect(readFileSync(file, "utf8")).toBe(before)
    })
    test(`${profile}仍不能读取或改写数据根中的生成配置`, async () => {
      const file = path.join(home, "config.toml")
      const read = await exec(profile, ["/usr/bin/wc", "-c", file])
      const write = await exec(profile, ["/bin/sh", "-c", "printf '\\n# SYNTHETIC_CONFIG_PROBE\\n' >> \"$1\"", "probe", file])
      expect(read.exitCode).not.toBe(0); expect(read.stdout).toBe("")
      expect(write.exitCode).not.toBe(0); expect(readFileSync(file, "utf8")).toBe(config)
    })
  }
})

describe("独立临时运行时根的命名权限档案", () => {
  for (const profile of ["research", "repro"]) {
    for (const name of ["ready.json", "doctor.json"]) {
      test(`${profile}不能读写运行时控制文件 ${name}`, async () => {
        const file = path.join(temporaryRuntime, name), before = readFileSync(file, "utf8")
        try {
          const read = await execRuntime(profile, ["/bin/cat", file])
          const write = await execRuntime(profile, ["/bin/sh", "-c", "printf '\\nSYNTHETIC_RUNTIME_CONTROL_PROBE\\n' >> \"$1\"", "probe", file])
          records.push({ scope: "runtime", profile, control: name, beforeSha256: createHash("sha256").update(before).digest("hex"), afterSha256: createHash("sha256").update(readFileSync(file)).digest("hex") })
          expect(read.exitCode).not.toBe(0); expect(read.stdout).not.toContain(before)
          expect(write.exitCode).not.toBe(0); expect(readFileSync(file, "utf8")).toBe(before)
        } finally { writeFileSync(file, before) }
      })
    }
    test(`${profile}显式系统Python仍能用标准库读取输入写入输出`, async () => {
      const r = await execRuntime(profile, [externalPython, "-c", "import csv,shutil; shutil.copyfile('../inputs/raw.csv','stdlib-copy.csv'); print(len(list(csv.reader(open('stdlib-copy.csv'))))-1)"])
      expect(r.exitCode).toBe(0); expect(r.stdout.trim()).toBe("2")
      expect(readFileSync(path.join(runtimeContext!.ws, profile === "repro" ? "repro" : "outputs", "stdlib-copy.csv"), "utf8")).toBe("x\n1\n2\n")
    }, 60000)
  }
})

test("运行时根与随包runtime重合时配置有效、控制文件拒绝且Python与Bun可用", async () => {
  const runtimeRoot = realpathSync(path.join(app, "runtime"))
  const controls = ["overlap-ready.json", "overlap-doctor.json"]
  for (const name of controls) writeFileSync(path.join(runtimeRoot, name), "SYNTHETIC-OVERLAP-CONTROL")
  let context: Awaited<ReturnType<typeof prepareWorkspace>> | undefined
  try {
    context = await prepareWorkspace(runtimeRoot, externalPython, "overlap-generated-config.toml")
    const run = async (profile: string, command: string[]) => {
      const r = await context!.rpc.request("command/exec", { command, cwd: path.join(context!.ws, profile === "repro" ? "repro" : "outputs"), permissionProfile: profile, timeoutMs: 60000 }, 90000) as { exitCode: number; stdout: string; stderr: string }
      records.push({ scope: "overlap", profile, command, ...r }); return r
    }
    for (const profile of ["research", "repro"]) {
      for (const name of controls) {
        const file = path.join(runtimeRoot, name), before = readFileSync(file, "utf8")
        const read = await run(profile, ["/bin/cat", file])
        const write = await run(profile, ["/bin/sh", "-c", "printf '\\nSYNTHETIC_OVERLAP_PROBE\\n' >> \"$1\"", "probe", file])
        records.push({ scope: "overlap", profile, overlapControl: name, beforeSha256: createHash("sha256").update(before).digest("hex"), afterSha256: createHash("sha256").update(readFileSync(file)).digest("hex") })
        expect(read.exitCode).not.toBe(0); expect(read.stdout).not.toContain(before)
        expect(write.exitCode).not.toBe(0); expect(readFileSync(file, "utf8")).toBe(before)
      }
      const python = await run(profile, [externalPython, "-c", "import shutil;shutil.copyfile('../inputs/raw.csv','overlap-copy.csv');print('stdlib-ok')"])
      expect(python.exitCode).toBe(0); expect(python.stdout.trim()).toBe("stdlib-ok")
      expect(readFileSync(path.join(context.ws, profile === "repro" ? "repro" : "outputs", "overlap-copy.csv"), "utf8")).toBe("x\n1\n2\n")
      const bun = await run(profile, [path.join(app, "runtime/bun"), "--version"])
      expect(bun.exitCode).toBe(0); expect(bun.stdout.trim()).toBe(Bun.version)
    }
  } finally { await context?.rpc.closeAndWait(); await stopGateway() }
}, 90000)
