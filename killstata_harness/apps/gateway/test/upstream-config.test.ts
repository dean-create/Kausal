import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import * as settings from "../src/settings"
import { providers } from "../src/providers"

const ROOT = path.resolve(import.meta.dir, "../../.."), ENV = ["KILLSTATA_DATA_DIR", "KILLSTATA_MODEL", "KILLSTATA_MODEL_CONTEXT", "KILLSTATA_MODEL_IMAGES", "UPSTREAM_BASE_URL", ...providers.flatMap(p => p.envKeys)]
let saved: Record<string, string | undefined>, directory: string
beforeEach(() => { saved = Object.fromEntries(ENV.map(k => [k, process.env[k]])); for (const k of ENV) delete process.env[k]; directory = fs.mkdtempSync(path.join(ROOT, ".cache/upstream-config-")); process.env.KILLSTATA_DATA_DIR = directory })
afterEach(() => { mock.restore(); for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] } })

test("无key config复用原路由/校验，字段中绝无apiKey", () => {
  process.env.DEEPSEEK_API_KEY = "synthetic-config-secret"
  settings.saveSettings({ provider: "deepseek", model: "Model/Exact:v1", baseURL: "http://127.0.0.1:9/v1?tenant=A", imageInputEnabled: true })
  const config = settings.resolveUpstreamConfig(), upstream = settings.resolveUpstream(), { apiKey, ...expected } = upstream
  expect(config).toEqual(expected); expect(apiKey).toBe("synthetic-config-secret")
  expect(Object.keys(config)).toEqual(["provider", "settings", "baseURL", "contextWindow", "images"])
  expect(Object.keys(upstream)).toEqual(["provider", "settings", "baseURL", "apiKey", "contextWindow", "images"])
  expect(Object.hasOwn(config, "apiKey")).toBe(false); expect(JSON.stringify(config)).not.toContain("synthetic-config-secret")
})
test("config不读普通凭据；坏credentials也不影响无key路由", () => {
  fs.writeFileSync(path.join(directory, "credentials.json"), "{bad", { mode: 0o600 })
  const original = fs.readFileSync as (...args: any[]) => any; let credentialReads = 0
  spyOn(fs, "readFileSync").mockImplementation((...args: any[]) => { if (String(args[0]).endsWith("credentials.json")) { credentialReads++; throw Error("must not read key") } return original(...args) })
  expect(settings.resolveUpstreamConfig().settings.model).toBe("deepseek-flash"); expect(credentialReads).toBe(0)
})
test("普通resolve的凭据文件优先/env后备与全局endpoint/model/context/image覆盖保持", () => {
  settings.saveSettings({ provider: "moonshot", model: "configured", region: "cn", baseURL: "http://127.0.0.1:1/v1" }); settings.saveApiKey("moonshot", "synthetic-file-secret")
  process.env.MOONSHOT_API_KEY = "synthetic-env-secret"; process.env.KILLSTATA_MODEL = "runtime-model"; process.env.UPSTREAM_BASE_URL = "http://127.0.0.1:2/v1?route=b"; process.env.KILLSTATA_MODEL_CONTEXT = "16384"; process.env.KILLSTATA_MODEL_IMAGES = "true"
  expect(settings.resolveUpstream()).toMatchObject({ apiKey: "synthetic-file-secret", baseURL: "http://127.0.0.1:2/v1?route=b", settings: { model: "runtime-model" }, contextWindow: 16384, images: true })
  settings.deleteApiKey("moonshot")
  expect(settings.resolveUpstream()).toMatchObject({ apiKey: "synthetic-env-secret", baseURL: "http://127.0.0.1:2/v1?route=b", settings: { model: "runtime-model" }, contextWindow: 16384, images: true })
  expect(settings.resolveUpstreamConfig().baseURL).toBe("http://127.0.0.1:2/v1?route=b")
})
test("config与普通resolve对坏env保原错误，不吞掉验证", () => {
  for (const [name, value, message] of [["KILLSTATA_MODEL_CONTEXT", "0", "KILLSTATA_MODEL_CONTEXT 必须是十进制正安全整数"], ["KILLSTATA_MODEL_IMAGES", "yes", "KILLSTATA_MODEL_IMAGES 仅接受0/1/true/false"]]) {
    process.env[name!] = value
    expect(() => settings.resolveUpstreamConfig()).toThrow(message); expect(() => settings.resolveUpstream()).toThrow(message); delete process.env[name!]
  }
})
