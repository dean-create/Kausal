// 首次交付常常“重跑结果与交付的不一致”：同一个脚本两次运行得到的末位不同。根因是 Python 哈希随机化（集合/字典顺序影响求和顺序）。
// 这里验证：研究环境（config.toml）与复现环境（reproEnv）都固定了它，并且真的让依赖哈希顺序的输出逐次一致。
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"

const savedData = process.env.KILLSTATA_DATA_DIR, savedKey = process.env.DEEPSEEK_API_KEY
const data = mkdtempSync(path.join(realpathSync(tmpdir()), "ks-det-")); process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake-key"
afterAll(() => {
  if (savedData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = savedData
  if (savedKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = savedKey
  rmSync(data, { recursive: true, force: true })
})
const { DETERMINISM_ENV, reproEnv, renderConfig } = await import("../src/codex-home")
const { paths } = await import("../src/config")
const CODE = "print(sum(hash(x) % 1000 for x in ['a','b','c','d']), list({'k%d' % i for i in range(30)})[:4])"

describe("可复现的数值（固定 Python 哈希种子）", () => {
  test("复现环境与研究环境的配置里都有 PYTHONHASHSEED", () => {
    expect(DETERMINISM_ENV.PYTHONHASHSEED).toBe("0"); expect(reproEnv().PYTHONHASHSEED).toBe("0")
    const w: any = { inputs: path.join(data, "i"), outputs: path.join(data, "o"), repro: path.join(data, "r"), codexHome: path.join(data, "h"), root: data }; mkdirSync(w.inputs, { recursive: true })
    expect(renderConfig(w, "http://127.0.0.1:1/v1")).toContain('PYTHONHASHSEED = "0"')
  })
  test("真实行为：固定种子时两次运行逐字节一致；不固定时（对照）两次运行不同，说明测试能抓到问题", () => {
    // -I 会忽略 PYTHON* 环境变量，所以这里不用 -I；改用 -E 以外的普通启动
    const go = (seed: string | null) => { const env: Record<string, string> = { PATH: process.env.PATH ?? "" }; if (seed !== null) env.PYTHONHASHSEED = seed
      return spawnSync(paths.python, ["-c", CODE], { env, encoding: "utf8" }).stdout.trim() }
    const fixed = [go(reproEnv().PYTHONHASHSEED), go(reproEnv().PYTHONHASHSEED), go(reproEnv().PYTHONHASHSEED)]
    expect(new Set(fixed).size).toBe(1)
    const free = new Set(Array.from({ length: 6 }, () => go(null))); expect(free.size).toBeGreaterThan(1)
  })
})
