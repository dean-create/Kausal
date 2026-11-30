// P1.1：每个拒绝都有沙箱外正对照；正例必须运行成功，不能用“沙箱启动失败”冒充安全。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { CodexRpc, harnessRoot } from "../packages/codex-client/src/rpc"
import { researchProfileToml } from "../packages/codex-client/src/profile"
import { pythonBin, pythonReadRoots } from "../apps/gateway/src/env"
import { descendants, sampleProcesses } from "../apps/gateway/src/circuit"

const linux = process.platform === "linux" ? describe : describe.skip
linux("Linux research profile", () => {
  let rpc: CodexRpc, base: string, inputs: string, outputs: string, outside: string
  let server: ReturnType<typeof Bun.serve>
  const marker = "P1-LINUX-PRIVATE-CONTROL"
  const exec = async (command: string[]) => {
    const r = await rpc.call("command/exec", { command, cwd: outputs, permissionProfile: "research", timeoutMs: 60000 }, 90000)
    expect(r.error, `Sandbox command could not start: ${JSON.stringify(r.error)}`).toBeUndefined()
    return { code: r.result.exitCode as number, out: String(r.result.stdout) + String(r.result.stderr) }
  }
  beforeAll(async () => {
    mkdirSync(path.join(harnessRoot, ".cache"), { recursive: true })
    base = mkdtempSync(path.join(harnessRoot, ".cache/p1-sandbox-"))
    inputs = path.join(base, "inputs"); outputs = path.join(base, "outputs"); outside = path.join(base, "outside")
    const home = path.join(base, "codex-home")
    for (const p of [inputs, outputs, outside, path.join(home, "home")]) mkdirSync(p, { recursive: true })
    writeFileSync(path.join(inputs, "raw.csv"), "a\n1\n")
    writeFileSync(path.join(outside, "private.txt"), marker)
    writeFileSync(path.join(home, "config.toml"), researchProfileToml({ inputs, outputs, readonlyExtra: pythonReadRoots() }))
    rpc = new CodexRpc({}, home); await rpc.init()
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(marker) })
  })
  afterAll(async () => { server?.stop(true); await rpc?.closeAndWait() })
  test("image excludes credential, cache and data sentinels from the build context", () => {
    for (const p of [".env", ".cache/phase1/context-probe", "engine/tests/data/context-probe"]) expect(existsSync(path.join(harnessRoot, p)), p).toBe(false)
  })
  test("positive: Python libraries can read inputs and write outputs", async () => {
    const code = `import pandas as pd, statsmodels, linearmodels, pyfixest\nd=pd.read_csv(${JSON.stringify(path.join(inputs, "raw.csv"))}); d.to_csv(${JSON.stringify(path.join(outputs, "copy.csv"))},index=False); print('libraries-ok')`
    const r = await exec([pythonBin(), "-c", code]); expect(r.code).toBe(0); expect(r.out).toContain("libraries-ok")
    expect(readFileSync(path.join(outputs, "copy.csv"), "utf8")).toBe("a\n1\n")
  }, 90000)
  test("reject: readable outside file is inaccessible in the sandbox", async () => {
    expect(readFileSync(path.join(outside, "private.txt"), "utf8")).toBe(marker)
    const r = await exec(["/bin/cat", path.join(outside, "private.txt")]); expect(r.code).not.toBe(0); expect(r.out).not.toContain(marker)
  })
  test("reject: original input cannot be overwritten or deleted", async () => {
    const file = path.join(inputs, "raw.csv")
    const write = await exec(["/bin/sh", "-c", `echo changed > ${JSON.stringify(file)}`]); expect(write.code).not.toBe(0)
    const remove = await exec(["/bin/rm", file]); expect(remove.code).not.toBe(0); expect(readFileSync(file, "utf8")).toBe("a\n1\n")
  })
  test("reject: writable outside directory cannot receive output", async () => {
    writeFileSync(path.join(outside, "control.txt"), "outside-write-works")
    const target = path.join(outside, "unexpected.txt")
    const r = await exec(["/bin/sh", "-c", `echo changed > ${JSON.stringify(target)}`]); expect(r.code).not.toBe(0); expect(existsSync(target)).toBe(false)
  })
  test("reject: curl and Python cannot reach a server reachable outside the sandbox", async () => {
    const url = `http://127.0.0.1:${server.port}`
    expect(await (await fetch(url)).text()).toBe(marker)
    const curl = await exec(["curl", "--noproxy", "*", "--fail", "--max-time", "5", url]); expect(curl.code).not.toBe(0); expect(curl.out).not.toContain(marker)
    const py = await exec([pythonBin(), "-c", `import urllib.request as u; print(u.build_opener(u.ProxyHandler({})).open(${JSON.stringify(url)},timeout=5).read())`]); expect(py.code).not.toBe(0); expect(py.out).not.toContain(marker)
  }, 20000)
  test("procps reports a real descendant in the format used by the memory watchdog", async () => {
    const child = Bun.spawn(["sleep", "30"])
    try { expect(descendants(process.pid, sampleProcesses()).some((p) => p.pid === child.pid)).toBe(true) }
    finally { child.kill(); await child.exited }
  })
})
