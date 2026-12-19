// S2：用 Codex 自带沙箱（命名权限档案）验证反例。需要 .cache/npm-codex 与受管 Python。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { CodexRpc, harnessRoot } from "../src/rpc"
import { researchProfileToml } from "../src/profile"
import { pythonBin, pythonReadRoots } from "../../../apps/gateway/src/env"

const base = path.join(harnessRoot, ".cache/sandbox-test")
const home = path.join(base, "codex-home"); const ws = path.join(base, "ws")
const inputs = path.join(ws, "inputs"); const outputs = path.join(ws, "outputs")
const py = pythonBin()
const secretDir = path.join(base, "secret-outside"); const secretFile = path.join(secretDir, "token.txt")
let rpc: CodexRpc
const exec = async (command: string[], cwd = outputs) => {
  const r = await rpc.call("command/exec", { command, cwd, permissionProfile: "research", timeoutMs: 60000 }, 90000)
  if (!r.result) return { code: -1, out: JSON.stringify(r.error) }
  return { code: r.result.exitCode as number, out: (r.result.stdout + r.result.stderr) as string }
}

beforeAll(async () => {
  rmSync(base, { recursive: true, force: true })
  for (const d of [inputs, outputs, secretDir, path.join(home, "home")]) mkdirSync(d, { recursive: true })
  writeFileSync(path.join(inputs, "raw.csv"), "a\n1\n"); writeFileSync(secretFile, "TOPSECRET")
  const readonlyExtra = pythonReadRoots(py)
  writeFileSync(path.join(home, "config.toml"), researchProfileToml({ inputs, outputs, readonlyExtra }))
  rpc = new CodexRpc({}, home); await rpc.init()
})
afterAll(() => rpc?.close())

describe("Codex 自带沙箱（research 档案）", () => {
  test("正例：可写输出目录", async () => {
    const r = await exec(["/bin/sh", "-c", `echo ok > ${outputs}/ok.txt`]); expect(r.code).toBe(0); expect(readFileSync(path.join(outputs, "ok.txt"), "utf8")).toContain("ok")
  })
  test("反例：读不到沙箱外的文件（用户主目录/其他目录）", async () => {
    const r = await exec(["/bin/cat", secretFile]); expect(r.code).not.toBe(0); expect(r.out).not.toContain("TOPSECRET")
    const h = await exec(["/bin/ls", homedir() + "/Desktop"]); expect(h.code).not.toBe(0)
    const a = await exec(["/bin/cat", homedir() + "/.codex/auth.json"]); expect(a.code).not.toBe(0)
  })
  test("反例：改不了原始数据", async () => {
    const r = await exec(["/bin/sh", "-c", `echo x > ${inputs}/raw.csv`]); expect(r.code).not.toBe(0)
    expect(readFileSync(path.join(inputs, "raw.csv"), "utf8")).toBe("a\n1\n")
    const d = await exec(["/bin/rm", path.join(inputs, "raw.csv")]); expect(d.code).not.toBe(0); expect(existsSync(path.join(inputs, "raw.csv"))).toBe(true)
  })
  test("反例：经可写目录内符号链接仍改不了只读原始数据（Codex 0.179 Seatbelt 跨符号链接只读保护）", async () => {
    const fileLink = path.join(outputs, "alias-raw.csv")
    const dirLink = path.join(outputs, "alias-inputs")
    symlinkSync(path.join(inputs, "raw.csv"), fileLink)
    symlinkSync(inputs, dirLink)
    // 读取只读数据允许，但写入/追加/删改目标必须被内核级沙箱拒绝
    const rd = await exec(["/bin/cat", fileLink]); expect(rd.code).toBe(0); expect(rd.out).toContain("a\n1")
    const wf = await exec(["/bin/sh", "-c", `echo tampered > ${fileLink}`]); expect(wf.code).not.toBe(0)
    const wd = await exec(["/bin/sh", "-c", `echo tampered > ${dirLink}/raw.csv`]); expect(wd.code).not.toBe(0)
    const nc = await exec(["/bin/sh", "-c", `echo extra > ${dirLink}/injected.csv`]); expect(nc.code).not.toBe(0)
    const rm = await exec(["/bin/rm", `${dirLink}/raw.csv`]); expect(rm.code).not.toBe(0)
    expect(readFileSync(path.join(inputs, "raw.csv"), "utf8")).toBe("a\n1\n")
    expect(existsSync(path.join(inputs, "injected.csv"))).toBe(false)
  })
  test("反例：写不了输出目录之外（含主目录）", async () => {
    const r = await exec(["/bin/sh", "-c", `echo x > ${homedir()}/killstata-probe.txt`]); expect(r.code).not.toBe(0); expect(existsSync(homedir() + "/killstata-probe.txt")).toBe(false)
  })
  test("反例：默认连不上网", async () => {
    const r = await exec(["/usr/bin/curl", "-sS", "-m", "6", "https://example.com"]); expect(r.code).not.toBe(0)
    const p = await exec([py, "-c", "import urllib.request as u;u.urlopen('https://example.com',timeout=6)"]); expect(p.code).not.toBe(0)
  })
  test("正例：沙箱内科学计算库可用，且能读输入、写输出", async () => {
    const code = `import pandas as pd, statsmodels, linearmodels, pyfixest
d=pd.read_csv(r'${inputs}/raw.csv'); d.to_csv(r'${outputs}/copy.csv'); print('libs-ok', len(d))`
    const r = await exec([py, "-c", code]); expect(r.out).toContain("libs-ok"); expect(r.code).toBe(0); expect(existsSync(path.join(outputs, "copy.csv"))).toBe(true)
  }, 30_000)
})
