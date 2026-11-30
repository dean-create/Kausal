import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import { providers } from "../src/providers"
import { apiKeyFor, captureProbeCredential, deleteApiKey, probeCredentialInfo, saveApiKey } from "../src/settings"

const ROOT = path.resolve(import.meta.dir, "../../..")
const ENV = ["KILLSTATA_DATA_DIR", ...providers.flatMap(p => p.envKeys)]
const A = "synthetic-probe-key-A", B = "synthetic-probe-key-B"
const missing = { availability: "available", configured: false, source: null, generation: null } as const
const bad = { availability: "unavailable", configured: false, source: "file", generation: null } as const
let root: string, file: string, saved: Record<string, string | undefined>
beforeEach(() => {
  saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]))
  for (const k of ENV) delete process.env[k]
  root = fs.mkdtempSync(path.join(ROOT, ".cache/probe-credential-")); file = path.join(root, "credentials.json")
  process.env.KILLSTATA_DATA_DIR = root
})
afterEach(() => {
  mock.restore()
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
})
const write = (value: unknown) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 })
const info = (boot = "bootA") => probeCredentialInfo("deepseek", boot)
const capture = (boot = "bootA") => captureProbeCredential("deepseek", boot)
const assertBad = () => { expect(info()).toEqual(bad); expect(capture()).toEqual(bad); expect(Object.hasOwn(info(), "key")).toBe(false) }

describe("probe凭据：有限metadata与代次", () => {
  test("缺文件/缺data目录只读未配置，不新建文件或目录", () => {
    expect(info()).toEqual(missing); expect(capture()).toEqual(missing); expect(fs.readdirSync(root)).toEqual([])
    process.env.KILLSTATA_DATA_DIR = path.join(root, "missing")
    expect(info()).toEqual(missing); expect(fs.readdirSync(root)).toEqual([])
  })
  test("同文件同代次、不同provider隔离，文件代次不因boot变化", () => {
    write({ deepseek: A, moonshot: A })
    const metadata = info(), found = capture()
    expect(metadata).toMatchObject({ availability: "available", configured: true, source: "file" })
    expect(metadata.generation).toMatch(/^[a-f0-9]{64}$/)
    expect(found).toEqual({ ...metadata, key: A }); expect(info("bootB")).toEqual(metadata)
    expect(probeCredentialInfo("moonshot", "bootA").generation).not.toBe(metadata.generation)
    expect(info()).toEqual(metadata)
  })
  test("metadata严格无key字段/路径/值，返回副本无secret缓存", () => {
    write({ deepseek: A })
    const metadata = info(), encoded = JSON.stringify(metadata)
    expect(Object.keys(metadata).sort()).toEqual(["availability", "configured", "generation", "source"])
    expect(Object.hasOwn(metadata, "key")).toBe(false); expect(encoded).not.toContain(A); expect(encoded).not.toContain(root)
    metadata.generation = "modified"
    expect(info().generation).not.toBe("modified")
    write({ deepseek: B }); expect(capture().key).toBe(B)
  })
  test("env首个非空原值优先，绕过坏文件且不做文件IO", () => {
    write({ deepseek: null })
    process.env.DEEPSEEK_API_KEY = "  synthetic raw value  "
    const opened = spyOn(fs, "openSync"), read = spyOn(fs, "readSync"), stat = spyOn(fs, "lstatSync")
    expect(capture()).toMatchObject({ availability: "available", configured: true, source: "env", key: "  synthetic raw value  " })
    expect(Object.hasOwn(info(), "key")).toBe(false)
    expect(opened).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled(); expect(stat).not.toHaveBeenCalled()
  })
  test("env generation绑定provider/变量名/boot，不含value；同boot热改不承诺失效", () => {
    process.env.MOONSHOT_API_KEY = ""; process.env.MOONSHOTAI_API_KEY = A
    const first = probeCredentialInfo("moonshot", "bootA")
    expect(captureProbeCredential("moonshot", "bootA")).toEqual({ ...first, key: A })
    expect(probeCredentialInfo("moonshot", "bootB").generation).not.toBe(first.generation)
    process.env.MOONSHOTAI_API_KEY = B
    expect(probeCredentialInfo("moonshot", "bootA").generation).toBe(first.generation)
    process.env.MOONSHOT_API_KEY = B
    expect(probeCredentialInfo("moonshot", "bootA").generation).not.toBe(first.generation)
    expect(captureProbeCredential("moonshot", "bootA").key).toBe(B)
    process.env.DEEPSEEK_API_KEY = B
    expect(info().generation).not.toBe(probeCredentialInfo("moonshot", "bootA").generation)
  })
  test("合法未知provider字段兼容；所选缺失/空值未配置但保stat generation", () => {
    for (const value of [{ other: A }, { deepseek: "", other: A }]) {
      write(value); const metadata = info()
      expect(metadata).toMatchObject({ availability: "available", configured: false, source: "file" })
      expect(metadata.generation).toMatch(/^[a-f0-9]{64}$/); expect(capture()).toEqual(metadata)
      expect(Object.hasOwn(capture(), "key")).toBe(false)
    }
    write({ deepseek: " " }); expect(capture().key).toBe(" ")
  })
  test("原子替换/旋转/删除与其他provider写入都使文件代次失效", () => {
    saveApiKey("deepseek", A); const first = info()
    saveApiKey("deepseek", B); const second = info()
    expect(second.generation).not.toBe(first.generation); expect(capture().key).toBe(B)
    saveApiKey("moonshot", A); const third = info()
    expect(third.generation).not.toBe(second.generation); expect(capture().key).toBe(B)
    deleteApiKey("deepseek"); expect(info().configured).toBe(false); expect(info().generation).not.toBe(third.generation)
    fs.renameSync(file, file + ".preserved"); expect(info()).toEqual(missing)
  })
})

describe("probe凭据：错误输入与真实IO保留", () => {
  test("非法provider/boot在IO前拒绝，不用key值充当generation", () => {
    process.env.DEEPSEEK_API_KEY = A
    const opened = spyOn(fs, "openSync"), stat = spyOn(fs, "lstatSync")
    const rejected = { availability: "unavailable", configured: false, source: null, generation: null } as const
    for (const provider of ["unknown", "", "../x", null, 1, {}]) expect(captureProbeCredential(provider as string, "bootA")).toEqual(rejected)
    for (const boot of ["", "../x", "a b", "x\n", "x".repeat(81), null, 1, {}]) expect(probeCredentialInfo("deepseek", boot as string)).toEqual(rejected)
    expect(opened).not.toHaveBeenCalled(); expect(stat).not.toHaveBeenCalled()
  })
  test("root必须对象，全部值必须字符串，非字符串所选/未知字段都拒绝保字节", () => {
    for (const value of [null, [], "key", 1, true, { deepseek: null }, { deepseek: 1 }, { deepseek: false }, { deepseek: [] }, { deepseek: {} }, { deepseek: A, other: null }]) {
      write(value); const before = fs.readFileSync(file); assertBad(); expect(fs.readFileSync(file)).toEqual(before)
    }
  })
  test("坏JSON/UTF8/超64KiB拒绝；恰好64KiB合法且不回写", () => {
    for (const bytes of [Buffer.from("{bad"), Buffer.from([123, 34, 255, 34, 58, 34, 120, 34, 125]), Buffer.alloc(65537, 32)]) {
      fs.writeFileSync(file, bytes, { mode: 0o600 }); assertBad(); expect(fs.readFileSync(file)).toEqual(bytes)
    }
    const json = JSON.stringify({ deepseek: A }), bytes = json + " ".repeat(65536 - Buffer.byteLength(json))
    fs.writeFileSync(file, bytes); expect(capture().key).toBe(A); expect(fs.readFileSync(file, "utf8")).toBe(bytes)
  })
  test("0600与真实不可读目录严格拒绝；原文件、模式均不修补", () => {
    write({ deepseek: A }); const before = fs.readFileSync(file)
    for (const mode of [0o644, 0o400, 0o000]) {
      fs.chmodSync(file, mode); assertBad(); expect(fs.lstatSync(file).mode & 0o777).toBe(mode)
    }
    fs.chmodSync(file, 0o600); fs.chmodSync(root, 0o000)
    try { assertBad() } finally { fs.chmodSync(root, 0o700) }
    expect(fs.readFileSync(file)).toEqual(before)
  })
  test("file symlink/dangling/hardlink与目录占文件都拒绝，不改目标", () => {
    const outside = fs.mkdtempSync(path.join(ROOT, ".cache/probe-credential-outside-")), target = path.join(outside, "target")
    fs.writeFileSync(target, JSON.stringify({ deepseek: A }), { mode: 0o600 }); const before = fs.readFileSync(target)
    fs.symlinkSync(target, file); assertBad(); fs.renameSync(file, file + ".symlink")
    fs.symlinkSync(path.join(outside, "missing"), file); assertBad(); fs.renameSync(file, file + ".dangling")
    fs.linkSync(target, file); assertBad(); fs.renameSync(file, file + ".hardlink")
    fs.mkdirSync(file); assertBad(); expect(fs.readFileSync(target)).toEqual(before)
    expect(fs.readdirSync(outside)).toEqual(["target"])
  })
  test("data目录symlink/非目录不可当作缺文件，目标保持原字节", () => {
    const base = root, target = fs.mkdtempSync(path.join(ROOT, ".cache/probe-credential-root-"))
    fs.writeFileSync(path.join(target, "credentials.json"), JSON.stringify({ deepseek: A }), { mode: 0o600 })
    fs.symlinkSync(target, path.join(base, "linked")); process.env.KILLSTATA_DATA_DIR = path.join(base, "linked"); assertBad()
    fs.writeFileSync(path.join(base, "occupied"), "preserved"); process.env.KILLSTATA_DATA_DIR = path.join(base, "occupied"); assertBad()
    expect(fs.readFileSync(path.join(base, "occupied"), "utf8")).toBe("preserved")
  })
  test("同FD读取时原inode被真实改写，不能配旧stat返回新key", () => {
    write({ deepseek: A }); const original = fs.readSync as (...args: any[]) => number; let calls = 0
    spyOn(fs, "readSync").mockImplementation((...args: any[]) => {
      if (++calls === 1) fs.writeFileSync(file, JSON.stringify({ deepseek: B }))
      return original(...args)
    })
    expect(capture()).toEqual(bad); expect(calls).toBeGreaterThan(0)
    expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify({ deepseek: B }))
  })
  test("第二次fstat后路径原子替换，最终lstat必须拒绝错配且关闭FD", () => {
    write({ deepseek: A }); const original = fs.fstatSync as (...args: any[]) => any, close = fs.closeSync
    let stats = 0, closes = 0
    spyOn(fs, "fstatSync").mockImplementation((...args: any[]) => {
      const value = original(...args)
      if (++stats === 2) { fs.renameSync(file, file + ".preserved"); fs.writeFileSync(file, JSON.stringify({ deepseek: B }), { mode: 0o600 }) }
      return value
    })
    spyOn(fs, "closeSync").mockImplementation(fd => { closes++; return close(fd) })
    expect(capture()).toEqual(bad); expect(stats).toBeGreaterThanOrEqual(2); expect(closes).toBe(1)
    expect(fs.readFileSync(file + ".preserved", "utf8")).toBe(JSON.stringify({ deepseek: A }))
    expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify({ deepseek: B }))
  })
  test("真实打开FD后read抛错仍关闭、不外泄原始error或写入", () => {
    write({ deepseek: A }); const close = fs.closeSync; let reads = 0, closes = 0
    spyOn(fs, "readSync").mockImplementation(() => { reads++; throw Error("synthetic-private-error") })
    spyOn(fs, "closeSync").mockImplementation(fd => { closes++; return close(fd) })
    expect(capture()).toEqual(bad); expect(reads).toBeGreaterThan(0); expect(closes).toBe(1)
    expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify({ deepseek: A }))
  })
})

describe("普通凭据API保持原行为", () => {
  test("save/delete/apiKeyFor的格式、优先级、文件模式与宽松坏JSON回退不变", () => {
    for (const key of ["short", "has white space"]) expect(() => saveApiKey("deepseek", key)).toThrow()
    expect(() => saveApiKey("unknown", A)).toThrow()
    saveApiKey("deepseek", A); expect(fs.lstatSync(file).mode & 0o777).toBe(0o600)
    expect(apiKeyFor("deepseek")).toEqual({ key: A, source: "file" })
    process.env.DEEPSEEK_API_KEY = B; expect(apiKeyFor("deepseek")).toEqual({ key: A, source: "file" })
    deleteApiKey("deepseek"); expect(apiKeyFor("deepseek")).toEqual({ key: B, source: "env" })
    delete process.env.DEEPSEEK_API_KEY; expect(apiKeyFor("deepseek")).toEqual({})
    fs.writeFileSync(file, "{bad"); expect(apiKeyFor("deepseek")).toEqual({}); expect(info()).toEqual(bad)
  })
})
