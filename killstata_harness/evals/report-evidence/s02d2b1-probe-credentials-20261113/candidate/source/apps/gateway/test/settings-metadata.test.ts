import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { getSettings, resolveUpstream, saveSettings } from "../src/settings"

const ROOT = path.resolve(import.meta.dir, "../../..")
const ENV = ["KILLSTATA_DATA_DIR", "KILLSTATA_MODEL", "KILLSTATA_MODEL_CONTEXT", "KILLSTATA_MODEL_IMAGES", "UPSTREAM_BASE_URL", "DEEPSEEK_API_KEY", "MOONSHOT_API_KEY"]
const UNKNOWN = { contextWindow: null, images: null }
let saved: Record<string, string | undefined>, directory: string
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]))
  for (const name of ENV) delete process.env[name]
  directory = mkdtempSync(path.join(ROOT, ".cache/settings-metadata-")); process.env.KILLSTATA_DATA_DIR = directory
  process.env.DEEPSEEK_API_KEY = "synthetic-metadata-only"; process.env.MOONSHOT_API_KEY = "synthetic-metadata-only"
})
afterEach(() => { for (const name of ENV) { const value = saved[name]; if (value === undefined) delete process.env[name]; else process.env[name] = value } })
const seed = () => saveSettings({ provider: "moonshot", model: "model-a", region: "cn", baseURL: "http://127.0.0.1:1/v1", modelInfo: { contextWindow: 32768, images: true }, imageInputEnabled: true })

describe("模型声明与手动运行选项", () => {
  test("没有声明时窗口null、图片关闭；读取不创建设置或凭据", () => {
    const settings = getSettings(), resolved = resolveUpstream()
    expect(settings.modelInfo).toEqual(UNKNOWN); expect(settings.imageInputEnabled).toBe(false)
    expect(resolved.contextWindow).toBeNull(); expect(resolved.images).toBe(false)
    expect(existsSync(path.join(directory, "settings.json"))).toBe(false)
    expect(existsSync(path.join(directory, "credentials.json"))).toBe(false)
  })
  test("合法旧声明只读兼容，images声明true不自动启用", () => {
    const file = path.join(directory, "settings.json"), bytes = JSON.stringify({ provider: "deepseek", model: "old-model", modelInfo: { contextWindow: 131072, images: true } })
    writeFileSync(file, bytes)
    expect(getSettings()).toMatchObject({ model: "old-model", modelInfo: { contextWindow: 131072, images: true }, imageInputEnabled: false })
    expect(resolveUpstream().contextWindow).toBe(131072); expect(resolveUpstream().images).toBe(false)
    expect(readFileSync(file, "utf8")).toBe(bytes)
  })
  test("只有明确运行开关才启用图片，未知声明不被升级", () => {
    saveSettings({ modelInfo: UNKNOWN, imageInputEnabled: true })
    expect(resolveUpstream().images).toBe(true)
    expect(getSettings().modelInfo).toEqual(UNKNOWN)
    saveSettings({ modelInfo: { contextWindow: null, images: true }, imageInputEnabled: false })
    expect(resolveUpstream().images).toBe(false)
  })
  test("绑定任一字段变化清旧声明及旧启用，显式新值除外", () => {
    for (const patch of [{ provider: "deepseek" }, { model: "model-b" }, { region: "intl" }, { baseURL: "http://127.0.0.1:2/v1" }, { baseURL: "" }]) {
      seed(); const next = saveSettings(patch)
      expect(next.modelInfo).toEqual(UNKNOWN); expect(next.imageInputEnabled).toBe(false)
    }
    seed()
    expect(saveSettings({ model: "model-b", modelInfo: { contextWindow: 65536, images: false }, imageInputEnabled: true })).toMatchObject({ modelInfo: { contextWindow: 65536, images: false }, imageInputEnabled: true })
  })
  test("不变绑定和undefined补丁不覆盖已有声明/开关", () => {
    const current = seed()
    expect(saveSettings({ provider: current.provider, model: current.model, region: current.region, baseURL: current.baseURL, modelInfo: undefined, imageInputEnabled: undefined })).toEqual(current)
    expect(saveSettings({ imageInputEnabled: false }).imageInputEnabled).toBe(false)
  })
  test("模型ID精确保留合法值，空/首尾空白拒绝且原文件不变", () => {
    saveSettings({ model: "vendor/model:custom" }); expect(getSettings().model).toBe("vendor/model:custom")
    const file = path.join(directory, "settings.json"), before = readFileSync(file, "utf8")
    for (const model of ["", " ", " model", "model ", null, false, 1]) expect(() => saveSettings({ model } as any)).toThrow()
    expect(readFileSync(file, "utf8")).toBe(before)
  })
  test("新声明及运行开关错误类型真拒绝，不写坏设置", () => {
    seed(); const file = path.join(directory, "settings.json"), before = readFileSync(file, "utf8")
    for (const contextWindow of [-1, 0, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "32768", true, {}, []]) expect(() => saveSettings({ modelInfo: { contextWindow, images: null } } as any)).toThrow()
    for (const images of ["true", 0, 1, {}, [], undefined]) expect(() => saveSettings({ modelInfo: { contextWindow: null, images } } as any)).toThrow()
    for (const modelInfo of [null, [], false, "unknown", { contextWindow: 32768 }]) expect(() => saveSettings({ modelInfo } as any)).toThrow()
    for (const imageInputEnabled of [null, 0, 1, "false", {}, []]) expect(() => saveSettings({ imageInputEnabled } as any)).toThrow()
    expect(readFileSync(file, "utf8")).toBe(before)
  })
  test("显式环境图片只接受0/1/true/false，覆盖手动开关不改声明", () => {
    saveSettings({ imageInputEnabled: true })
    for (const [value, enabled] of [["0", false], ["1", true], ["true", true], ["false", false]] as const) { process.env.KILLSTATA_MODEL_IMAGES = value; expect(resolveUpstream().images).toBe(enabled) }
    for (const value of ["", "garbage", "FALSE", "2", " true "]) { process.env.KILLSTATA_MODEL_IMAGES = value; expect(() => resolveUpstream()).toThrow() }
  })
  test("显式环境窗口只接受十进制positive safeint，不补默认容量", () => {
    process.env.KILLSTATA_MODEL_CONTEXT = "16384"; expect(resolveUpstream().contextWindow).toBe(16384)
    for (const value of ["", "0", "-1", "1.5", "true", "Infinity", "9007199254740992", "1e4", "0x1000", " 16384 "]) { process.env.KILLSTATA_MODEL_CONTEXT = value; expect(() => resolveUpstream()).toThrow() }
    delete process.env.KILLSTATA_MODEL_CONTEXT; expect(resolveUpstream().contextWindow).toBeNull()
  })
  test("环境换model/endpoint不继承另一绑定声明，旧文件字节不改", () => {
    seed(); const file = path.join(directory, "settings.json"), before = readFileSync(file, "utf8")
    process.env.KILLSTATA_MODEL = "other-model"
    expect(getSettings().modelInfo).toEqual(UNKNOWN); expect(resolveUpstream().images).toBe(false)
    delete process.env.KILLSTATA_MODEL; process.env.UPSTREAM_BASE_URL = "http://127.0.0.1:3/v1"
    expect(resolveUpstream().contextWindow).toBeNull(); expect(resolveUpstream().images).toBe(false)
    expect(readFileSync(file, "utf8")).toBe(before)
  })
  test("环境来源声明保存后去掉env不能给默认端点使用，私有摘要不公开或保存env URL", () => {
    const endpoint = "http://127.0.0.1:9/v1?route=environment", info = { contextWindow: 32768, images: true }
    process.env.UPSTREAM_BASE_URL = endpoint
    const next = saveSettings({ provider: "deepseek", model: "deepseek-flash", region: "default", baseURL: "", modelInfo: info, imageInputEnabled: true })
    expect(next.modelInfo).toEqual(info); expect(next.imageInputEnabled).toBe(true)
    expect(next).not.toHaveProperty("declarationBinding")
    const bytes = readFileSync(path.join(directory, "settings.json"), "utf8"), stored = JSON.parse(bytes)
    expect(stored.declarationBinding).toMatch(/^[a-f0-9]{64}$/); expect(bytes).not.toContain(endpoint)
    delete process.env.UPSTREAM_BASE_URL
    expect(getSettings().modelInfo).toEqual(UNKNOWN); expect(resolveUpstream().images).toBe(false)
  })
  test("undefined补丁在当前来源变化时先清旧声明及运行启用", () => {
    seed(); process.env.UPSTREAM_BASE_URL = "http://127.0.0.1:9/v1"
    expect(saveSettings({ modelInfo: undefined, imageInputEnabled: undefined })).toMatchObject({ modelInfo: UNKNOWN, imageInputEnabled: false })
    delete process.env.UPSTREAM_BASE_URL
    expect(getSettings()).toMatchObject({ modelInfo: UNKNOWN, imageInputEnabled: false })
  })
  test("来源变化仅切运行开关不能把旧声明搬走，旧启用也不随新声明搬走", () => {
    seed(); process.env.UPSTREAM_BASE_URL = "http://127.0.0.1:9/v1"
    expect(saveSettings({ imageInputEnabled: true })).toMatchObject({ modelInfo: UNKNOWN, imageInputEnabled: true })
    delete process.env.UPSTREAM_BASE_URL
    expect(getSettings()).toMatchObject({ modelInfo: UNKNOWN, imageInputEnabled: false })
    seed(); process.env.UPSTREAM_BASE_URL = "http://127.0.0.1:9/v1"
    expect(saveSettings({ modelInfo: { contextWindow: 65536, images: false } })).toMatchObject({ modelInfo: { contextWindow: 65536, images: false }, imageInputEnabled: false })
  })
  test("显式配置地址不借环境来源，env model不借配置model声明", () => {
    process.env.UPSTREAM_BASE_URL = "http://127.0.0.1:9/v1"
    seed(); expect(getSettings()).toMatchObject({ modelInfo: UNKNOWN, imageInputEnabled: false })
    delete process.env.UPSTREAM_BASE_URL
    expect(getSettings()).toMatchObject({ modelInfo: { contextWindow: 32768, images: true }, imageInputEnabled: true })
    process.env.KILLSTATA_MODEL = "environment-model"
    saveSettings({ modelInfo: { contextWindow: 65536, images: true }, imageInputEnabled: true })
    expect(getSettings()).toMatchObject({ model: "environment-model", modelInfo: UNKNOWN, imageInputEnabled: false })
    delete process.env.KILLSTATA_MODEL
    expect(getSettings().modelInfo.contextWindow).toBe(65536)
  })
  test("完整query路由参与摘要，API key不参与摘要", () => {
    const a = "http://127.0.0.1:9/v1?route=a", b = "http://127.0.0.1:9/v1?route=b"
    saveSettings({ baseURL: a, modelInfo: { contextWindow: 32768, images: true }, imageInputEnabled: true })
    const file = path.join(directory, "settings.json"), first = JSON.parse(readFileSync(file, "utf8")).declarationBinding
    process.env.DEEPSEEK_API_KEY = "synthetic-different-key"; saveSettings({})
    expect(JSON.parse(readFileSync(file, "utf8")).declarationBinding).toBe(first)
    process.env.UPSTREAM_BASE_URL = b
    expect(getSettings()).toMatchObject({ modelInfo: UNKNOWN, imageInputEnabled: false })
  })
  test("坏私有摘要不当legacy补签；legacy无摘要按旧tuple只读兼容", () => {
    const file = path.join(directory, "settings.json")
    for (const declarationBinding of ["bad", "", null, 1, {}]) {
      const bytes = JSON.stringify({ provider: "deepseek", model: "legacy", modelInfo: { contextWindow: 32768, images: true }, imageInputEnabled: true, declarationBinding })
      writeFileSync(file, bytes)
      expect(getSettings()).toMatchObject({ modelInfo: UNKNOWN, imageInputEnabled: false })
      expect(readFileSync(file, "utf8")).toBe(bytes)
    }
    expect(saveSettings({ imageInputEnabled: true }).modelInfo).toEqual(UNKNOWN)
    const bytes = JSON.stringify({ provider: "deepseek", model: "legacy", modelInfo: { contextWindow: 32768, images: true }, imageInputEnabled: true })
    writeFileSync(file, bytes)
    expect(getSettings()).toMatchObject({ modelInfo: { contextWindow: 32768, images: true }, imageInputEnabled: true })
    process.env.UPSTREAM_BASE_URL = "http://127.0.0.1:9/v1"
    expect(getSettings()).toMatchObject({ modelInfo: UNKNOWN, imageInputEnabled: false })
    expect(readFileSync(file, "utf8")).toBe(bytes)
  })
})
