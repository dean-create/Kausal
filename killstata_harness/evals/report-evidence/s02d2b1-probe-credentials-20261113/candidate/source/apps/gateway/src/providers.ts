// 模型厂商注册表。地址、认证变量与字段差异参考 anomalyco/opencode（MIT）的 packages/ai/src/providers，
// 国内站地址为厂商公开文档的常用地址，未经本项目验证，界面里可覆盖。只有 status="tested" 的厂商做过真实连通。
export type Region = { id: string; label: string; baseURL: string }
export type Provider = {
  id: string; name: string; status: "tested" | "untested"
  envKeys: string[]; regions: Region[]; defaultModel: string
  /** 请求体里限制输出长度的字段名。 */
  maxTokensField: "max_tokens" | "max_completion_tokens"
  /** 合并进每个 Chat 请求的固定字段（如思考开关）。 */
  extraBody?: Record<string, unknown>
  notes: string
}

export const providers: Provider[] = [
  { id: "deepseek", name: "DeepSeek", status: "tested", envKeys: ["DEEPSEEK_API_KEY"], defaultModel: "deepseek-flash", maxTokensField: "max_tokens",
    regions: [{ id: "default", label: "官方", baseURL: "https://api.deepseek.com/v1" }], notes: "已与真实 DeepSeek 完成工具调用往返；图片转发未实测。" },
  { id: "moonshot", name: "Kimi（月之暗面）", status: "untested", envKeys: ["MOONSHOT_API_KEY", "MOONSHOTAI_API_KEY"], defaultModel: "kimi-k2-0905-preview", maxTokensField: "max_tokens",
    regions: [{ id: "cn", label: "国内", baseURL: "https://api.moonshot.cn/v1" }, { id: "intl", label: "国际", baseURL: "https://api.moonshot.ai/v1" }],
    notes: "思考内容经 reasoning_content 返回（参考 opencode）。" },
  { id: "qwen", name: "通义千问（阿里云百炼）", status: "untested", envKeys: ["DASHSCOPE_API_KEY", "ALIBABA_API_KEY"], defaultModel: "qwen-plus", maxTokensField: "max_tokens",
    regions: [{ id: "cn", label: "国内（北京）", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1" }, { id: "intl", label: "国际（新加坡）", baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1" }],
    notes: "OpenAI 兼容模式；思考模式的开关字段因模型而异，默认不设置。" },
  { id: "zhipu", name: "智谱 GLM", status: "untested", envKeys: ["ZHIPU_API_KEY", "ZAI_API_KEY"], defaultModel: "glm-4.6", maxTokensField: "max_tokens",
    regions: [{ id: "cn", label: "国内", baseURL: "https://open.bigmodel.cn/api/paas/v4" }, { id: "intl", label: "国际（Z.ai）", baseURL: "https://api.z.ai/api/paas/v4" }],
    notes: "国际站地址来自 opencode；国内站地址未经本项目核实。" },
  { id: "minimax", name: "MiniMax", status: "untested", envKeys: ["MINIMAX_API_KEY"], defaultModel: "MiniMax-M2", maxTokensField: "max_tokens",
    regions: [{ id: "intl", label: "国际", baseURL: "https://api.minimax.io/v1" }, { id: "cn", label: "国内", baseURL: "https://api.minimaxi.com/v1" }],
    extraBody: { reasoning_split: true }, notes: "开启 reasoning_split，思考内容在 reasoning_details 中返回（参考 opencode）；不支持 strict 工具模式。" },
]
export const providerById = (id: string) => providers.find((p) => p.id === id)
