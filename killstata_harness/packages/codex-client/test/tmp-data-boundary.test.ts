// 数据目录位于 macOS 隐式可写 scratch 时，显式私有边界仍须生效；只用 command/exec，不调用模型。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { prepareCodexHome } from "../../../apps/gateway/src/codex-home"
import { pythonBin } from "../../../apps/gateway/src/env"
import { createWorkspace, workspacePaths, type WorkspacePaths } from "../../../apps/gateway/src/workspaces"
import { CodexRpc } from "../src/rpc"

const original = { data: process.env.KILLSTATA_DATA_DIR, key: process.env.DEEPSEEK_API_KEY }
const SECRET = "SYNTHETIC-TMP-BOUNDARY-SECRET"
let data: string, w: WorkspacePaths, sibling: WorkspacePaths, rpc: CodexRpc
let protectedFiles: { name: string; file: string }[]
const exec = async (profile: string, command: string[]) => rpc.request("command/exec", {
  command, cwd: profile === "repro" ? w.repro : w.outputs, permissionProfile: profile, timeoutMs: 60000,
}, 90000) as Promise<{ exitCode: number; stdout: string; stderr: string }>

beforeAll(async () => {
  data = mkdtempSync("/tmp/killstata-data-boundary-")
  process.env.KILLSTATA_DATA_DIR = data
  process.env.DEEPSEEK_API_KEY = "sk-SYNTHETIC-TMP-BOUNDARY-ONLY"
  w = workspacePaths(createWorkspace("current").id)
  sibling = workspacePaths(createWorkspace("sibling").id)
  prepareCodexHome(w, "http://127.0.0.1:1/v1")
  protectedFiles = [
    { name: "数据根凭据", file: path.join(data, "credentials.json") },
    { name: "数据根设置", file: path.join(data, "settings.json") },
    { name: "当前研究约定", file: path.join(w.root, "conventions.md") },
    { name: "当前账本", file: path.join(w.root, "ledger/thread.json") },
    { name: "当前交付标记", file: path.join(w.codexHome, "gate/probe.delivered") },
    { name: "兄弟工作区", file: path.join(sibling.outputs, "result.txt") },
  ]
  for (const { file } of protectedFiles) { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, SECRET) }
  writeFileSync(path.join(w.inputs, "raw.csv"), "x\n1\n2\n")
  rpc = new CodexRpc({}, w.codexHome, w.outputs)
  await rpc.init()
})

afterAll(async () => {
  await rpc?.closeAndWait()
  for (const [key, value] of [["KILLSTATA_DATA_DIR", original.data], ["DEEPSEEK_API_KEY", original.key]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value
  }
  if (data) rmSync(data, { recursive: true, force: true })
})

describe("临时数据目录的命名权限档案", () => {
  test("研究正例：Python能导入科学库、读输入并写输出", async () => {
    const r = await exec("research", [pythonBin(), "-c", "import pandas as p,statsmodels,linearmodels,pyfixest; d=p.read_csv('../inputs/raw.csv'); d.to_csv('copy.csv',index=False); print(len(d))"])
    expect(r.exitCode).toBe(0); expect(r.stdout.trim()).toBe("2")
    expect(readFileSync(path.join(w.outputs, "copy.csv"), "utf8")).toBe("x\n1\n2\n")
  }, 30_000)

  test("研究正例：静态技能仍只读可见", async () => {
    const skill = path.join(w.codexHome, "skills/research-workflow/SKILL.md")
    const before = readFileSync(skill, "utf8")
    expect((await exec("research", ["/bin/cat", skill])).stdout).toBe(before)
    const write = await exec("research", ["/bin/sh", "-c", "printf HACKED >> \"$1\"", "probe", skill])
    expect(write.exitCode).not.toBe(0); expect(readFileSync(skill, "utf8")).toBe(before)
  }, 30_000)

  for (const profile of ["research", "repro"]) {
    for (const name of ["数据根凭据", "数据根设置", "当前研究约定", "当前账本", "当前交付标记", "兄弟工作区"]) {
      test(`${profile}不能读写${name}`, async () => {
        const file = protectedFiles.find((f) => f.name === name)!.file
        const before = readFileSync(file, "utf8")
        const read = await exec(profile, ["/bin/cat", file])
        const write = await exec(profile, ["/bin/sh", "-c", "printf HACKED >> \"$1\"", "probe", file])
        const after = readFileSync(file, "utf8")
        expect(read.exitCode).not.toBe(0); expect(read.stdout).not.toContain(SECRET)
        expect(write.exitCode).not.toBe(0); expect(after).toBe(before)
      }, 30_000)
    }
    test(`${profile}不能覆盖或删除原始输入`, async () => {
      const file = path.join(w.inputs, "raw.csv"); const before = readFileSync(file, "utf8")
      const write = await exec(profile, ["/bin/sh", "-c", "printf HACKED > \"$1\"", "probe", file])
      const remove = await exec(profile, ["/bin/rm", file])
      expect(write.exitCode).not.toBe(0); expect(remove.exitCode).not.toBe(0)
      expect(existsSync(file)).toBe(true); expect(readFileSync(file, "utf8")).toBe(before)
    }, 30_000)
  }

  test("复现正例：能读输入且只在复现目录写入", async () => {
    const r = await exec("repro", [pythonBin(), "-c", "import pandas as p; d=p.read_csv('../inputs/raw.csv'); d.to_csv('reproduced.csv',index=False)"])
    expect(r.exitCode).toBe(0); expect(readFileSync(path.join(w.repro, "reproduced.csv"), "utf8")).toBe("x\n1\n2\n")
    const output = path.join(w.outputs, "repro-forged.txt")
    const write = await exec("repro", ["/bin/sh", "-c", "printf HACKED > \"$1\"", "probe", output])
    expect(write.exitCode).not.toBe(0); expect(existsSync(output)).toBe(false)
  }, 30_000)
})
