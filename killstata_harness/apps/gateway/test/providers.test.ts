// G3：国产厂商配置（Kimi、通义千问、智谱、MiniMax）的离线验证：地址、认证变量、token 字段、思考字段。
// 未持真实密钥的厂商状态必须是“未实测”，已实测厂商（DeepSeek / Agnes / MiniMax）须精确匹配注册表状态。
import { describe, expect, test } from "bun:test"
import { toChatRequest } from "../../../packages/model-adapter/src/translate"
import { providerBaseURL, providerById, providerExtraBody, providers } from "../src/providers"

const EXPECT: Record<string, { env: string[]; cn?: string; intl?: string; model: string; status: "tested" | "untested"; extra?: Record<string, unknown> }> = {
  moonshot: { env: ["MOONSHOT_API_KEY", "MOONSHOTAI_API_KEY"], cn: "https://api.moonshot.cn/v1", intl: "https://api.moonshot.ai/v1", model: "kimi-k2-0905-preview", status: "untested" },
  qwen: { env: ["DASHSCOPE_API_KEY", "ALIBABA_API_KEY"], cn: "https://dashscope.aliyuncs.com/compatible-mode/v1", intl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", status: "untested" },
  zhipu: { env: ["ZHIPU_API_KEY", "ZAI_API_KEY"], cn: "https://open.bigmodel.cn/api/paas/v4", intl: "https://api.z.ai/api/paas/v4", model: "glm-4.6", status: "untested" },
  minimax: { env: ["MINIMAX_API_KEY"], cn: "https://api.minimaxi.com/v1", intl: "https://api.minimax.io/v1", model: "MiniMax-M4", status: "tested", extra: { reasoning_split: true } },
}

describe("国产厂商配置", () => {
  for (const [id, want] of Object.entries(EXPECT)) {
    test(`${id}：地址、认证变量、默认模型与注册表状态一致`, () => {
      const p = providerById(id)!
      expect(p).toBeDefined()
      expect(p.status).toBe(want.status)
      expect(p.envKeys).toEqual(want.env)
      expect(p.defaultModel).toBe(want.model)
      const url = (r: string) => p.regions.find((x) => x.id === r)?.baseURL
      expect(url("cn")).toBe(want.cn); expect(url("intl")).toBe(want.intl)
      for (const r of p.regions) expect(r.baseURL.startsWith("https://")).toBe(true) // 密钥不走明文
      expect(p.extraBody).toEqual(want.extra)
    })
    test(`${id}：转换后的请求用注册表的 token 字段，并带上思考相关的固定字段`, () => {
      const p = providerById(id)!
      const { chat } = toChatRequest({ model: "x", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "你好" }] }], max_output_tokens: 123 } as any,
        { model: p.defaultModel, maxTokensField: p.maxTokensField, extraBody: p.extraBody })
      expect(chat.model).toBe(p.defaultModel)
      expect(chat[p.maxTokensField]).toBe(123)
      const other = p.maxTokensField === "max_tokens" ? "max_completion_tokens" : "max_tokens"
      expect(chat[other]).toBeUndefined() // 不能两个字段同时出现
      for (const [k, v] of Object.entries(want.extra ?? {})) expect(chat[k]).toEqual(v)
    })
  }
  test("DeepSeek、Agnes AI 与 MiniMax 标为已实测；26 家内置厂商均含分类与合法地址（需密钥厂商以 https 开头，免密钥 Ollama 为本机回环 http），并按协议与站点精确解析", () => {
    expect(providers).toHaveLength(26)
    expect(providers.filter((p) => p.status === "tested").map((p) => p.id)).toEqual(["deepseek", "agnes", "minimax"])
    expect(providers.filter((p) => p.category === "official")).toHaveLength(18)
    expect(providers.filter((p) => p.category === "aggregator")).toHaveLength(8)
    for (const p of providers) {
      expect(["official", "aggregator"]).toContain(p.category)
      if (p.requiresApiKey === false) {
        expect(p.regions.some((r) => r.baseURL === "http://127.0.0.1:11434/v1")).toBe(true)
      } else {
        expect(p.regions.some((r) => r.baseURL.startsWith("https://"))).toBe(true)
      }
      for (const r of p.regions) {
        expect(/\/v\d+(?:beta\d*)?(?:\/openai)?$/.test(r.baseURL)).toBe(true)
      }
    }
    const openai = providerById("openai")!
    expect(openai).toBeDefined()
    expect(openai.maxTokensField).toBe("max_completion_tokens")
    expect(openai.protocols).toEqual(["openai-completions"])
    expect(openai.regions[0]?.baseURL).toBe("https://api.openai.com/v1")
    const anthropic = providerById("anthropic")!
    expect(anthropic).toBeDefined()
    expect(anthropic.defaultProtocol).toBe("anthropic-messages")
    expect(anthropic.protocols).toEqual(["anthropic-messages"])
    expect(anthropic.reasoningDialect).toBe("anthropic-adaptive")
    const gemini = providerById("gemini")!
    expect(gemini).toBeDefined()
    expect(gemini.envKeys).toEqual(["GEMINI_API_KEY", "GOOGLE_API_KEY"])
    expect(gemini.regions[0]?.baseURL).toBe("https://generativelanguage.googleapis.com/v1beta/openai")
    const openrouter = providerById("openrouter")!
    expect(openrouter).toBeDefined()
    expect(openrouter.category).toBe("aggregator")
    expect(openrouter.protocols).toEqual(["openai-completions", "anthropic-messages"])
    const ollama = providerById("ollama")!
    expect(ollama).toBeDefined()
    expect(ollama.requiresApiKey).toBe(false)
    expect(ollama.defaultModel).toBe("qwen2.5:7b")
    expect(ollama.aliases).toEqual(["ollama", "local"])
    expect(ollama.protocols).toEqual(["openai-completions"])
    const volc = providerById("volcengine")!
    expect(providerBaseURL(volc, "openai-completions", "cn")).toBe("https://ark.cn-beijing.volces.com/api/v3")
    expect(providerBaseURL(volc, "openai-completions", "coding")).toBe("https://ark.cn-beijing.volces.com/api/coding/v3")
    expect(providerBaseURL(volc, "anthropic-messages", "cn")).toBe("https://ark.cn-beijing.volces.com/api/coding")
    const qwen = providerById("qwen")!
    expect(providerBaseURL(qwen, "anthropic-messages", "coding")).toBe("https://coding.dashscope.aliyuncs.com/apps/anthropic")
    const mm = providerById("minimax")!
    expect(providerExtraBody(mm, "openai-completions")).toEqual({ reasoning_split: true })
    expect(providerExtraBody(mm, "anthropic-messages")).toBeUndefined()
  })
})
