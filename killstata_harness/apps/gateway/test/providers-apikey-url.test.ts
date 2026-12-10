import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { providerApiKeyURL, providerById, providers } from "../src/providers"
import { publicSettings, saveCustomProvider } from "../src/settings"

const isStrictHttpsUrl = (raw: string | undefined): boolean => {
  if (!raw || /\s/.test(raw)) return false
  try {
    const u = new URL(raw)
    return u.protocol === "https:" && Boolean(u.hostname)
  } catch {
    return false
  }
}

describe("内置厂商官方 API 密钥控制台网址配置", () => {
  let prevDataDir: string | undefined
  let tempDir = ""

  beforeEach(() => {
    prevDataDir = process.env.KILLSTATA_DATA_DIR
    tempDir = mkdtempSync(path.join(tmpdir(), "ks-provider-url-"))
    process.env.KILLSTATA_DATA_DIR = tempDir
  })

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.KILLSTATA_DATA_DIR
    else process.env.KILLSTATA_DATA_DIR = prevDataDir
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  })

  test("全部 26 家内置厂商均配置了合法的 https:// apiKeyURL（含全部站点覆盖）", () => {
    expect(providers.length).toBe(26)
    for (const p of providers) {
      expect(isStrictHttpsUrl(p.apiKeyURL)).toBe(true)
      for (const r of p.regions) {
        if (r.apiKeyURL !== undefined) {
          expect(isStrictHttpsUrl(r.apiKeyURL)).toBe(true)
        }
      }
    }
  })

  test("providerApiKeyURL 按站点动态匹配多区域控制台并正确回退", () => {
    const qwen = providerById("qwen")!
    expect(providerApiKeyURL(qwen, "cn")).toContain("bailian.console.aliyun.com")
    expect(providerApiKeyURL(qwen, "intl")).toContain("modelstudio.console.alibabacloud.com")

    const zhipu = providerById("zhipu")!
    expect(providerApiKeyURL(zhipu, "cn")).toContain("open.bigmodel.cn")
    expect(providerApiKeyURL(zhipu, "intl")).toContain("z.ai")

    const moonshot = providerById("moonshot")!
    expect(providerApiKeyURL(moonshot, "cn")).toContain("platform.moonshot.cn")
    expect(providerApiKeyURL(moonshot, "coding")).toContain("kimi.com/code")
    expect(providerApiKeyURL(moonshot, "intl")).toContain("platform.moonshot.ai")

    const minimax = providerById("minimax")!
    expect(providerApiKeyURL(minimax, "intl")).toContain("platform.minimax.io")
    expect(providerApiKeyURL(minimax, "cn")).toContain("platform.minimaxi.com")

    const ollama = providerById("ollama")!
    expect(providerApiKeyURL(ollama, "local")).toBe("https://ollama.com/download")

    const agnes = providerById("agnes")!
    expect(agnes).toBeDefined()
    expect(agnes.defaultModel).toBe("agnes-3.0-flash")
    expect(agnes.regions[0]?.baseURL).toBe("https://apihub.agnes-ai.com/v1")
    expect(providerApiKeyURL(agnes, "default")).toBe("https://platform.agnes-ai.com/")
  })

  test("publicSettings 正确透传内置厂商 apiKeyURL 与站点覆盖，且不污染自定义厂商", () => {
    const created = saveCustomProvider({
      name: "校园代理",
      protocol: "openai-completions",
      baseURL: "https://proxy.example.edu/v1",
      defaultModel: "demo-model",
    })
    const view = publicSettings()
    const deepseek = view.providers.find((p) => p.id === "deepseek")
    const qwen = view.providers.find((p) => p.id === "qwen")
    const custom = view.providers.find((p) => p.id === created.id)

    expect(deepseek?.apiKeyURL).toBe("https://platform.deepseek.com/api_keys")
    expect(qwen?.regions.find((r) => r.id === "intl")?.apiKeyURL).toContain("modelstudio.console.alibabacloud.com")
    expect(custom?.apiKeyURL).toBeUndefined()
  })
})
