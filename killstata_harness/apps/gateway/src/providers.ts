import type { ModelProtocol, ProviderCategory, ReasoningDialect } from "../../../packages/contract/src"

// 模型厂商注册表。地址、认证变量与字段差异参考 anomalyco/opencode（MIT）及国内官方兼容文档，
// 国内/国际/套餐端点为厂商公开文档的常用地址，未经本项目实测（仅 status="tested" 的厂商做过真实连通），界面高级选项可覆盖。
export type Region = { id: string; label: string; baseURL: string }
export type Provider = {
  id: string; name: string; status: "tested" | "untested"
  category: ProviderCategory
  builtin?: boolean
  requiresApiKey?: boolean
  aliases?: string[]
  envKeys: string[]; regions: Region[]; defaultModel: string
  /** 请求体里限制输出长度的字段名。 */
  maxTokensField: "max_tokens" | "max_completion_tokens"
  /** 合并进每个请求体的固定字段；若配置 extraBodyProtocols 则仅对指定协议生效。 */
  extraBody?: Record<string, unknown>
  extraBodyProtocols?: ModelProtocol[]
  protocols?: ModelProtocol[]
  defaultProtocol?: ModelProtocol
  protocolBaseURLs?: Partial<Record<ModelProtocol, Record<string, string>>>
  modelsQuery?: string
  reasoningDialect?: ReasoningDialect
  notes: string
}

export const providers: Provider[] = [
  // 官方直连（11 家）
  { id: "deepseek", name: "DeepSeek", category: "official", status: "tested", builtin: true, aliases: ["deepseek", "深度求索"], envKeys: ["DEEPSEEK_API_KEY"], defaultModel: "deepseek-flash", maxTokensField: "max_tokens",
    protocols: ["openai-completions", "anthropic-messages"], defaultProtocol: "openai-completions",
    protocolBaseURLs: { "anthropic-messages": { default: "https://api.deepseek.com/anthropic" } },
    reasoningDialect: "deepseek",
    regions: [{ id: "default", label: "官方", baseURL: "https://api.deepseek.com/v1" }], notes: "已与真实 DeepSeek 完成工具调用往返；图片转发未实测。" },
  { id: "qwen", name: "通义千问（阿里云百炼）", category: "official", status: "untested", builtin: true, aliases: ["通义", "千问", "阿里", "百炼", "dashscope", "alibaba", "qwen"], envKeys: ["DASHSCOPE_API_KEY", "ALIBABA_API_KEY"], defaultModel: "qwen-plus", maxTokensField: "max_tokens",
    protocols: ["openai-completions", "anthropic-messages"], defaultProtocol: "openai-completions",
    protocolBaseURLs: { "anthropic-messages": { cn: "https://dashscope.aliyuncs.com/apps/anthropic", coding: "https://coding.dashscope.aliyuncs.com/apps/anthropic", intl: "https://dashscope-intl.aliyuncs.com/apps/anthropic" } },
    reasoningDialect: "dashscope",
    regions: [{ id: "cn", label: "国内（北京）", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1" }, { id: "coding", label: "Coding Plan", baseURL: "https://coding.dashscope.aliyuncs.com/v1" }, { id: "intl", label: "国际（新加坡）", baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1" }],
    notes: "阿里云百炼官方站点与 Coding Plan，支持 OpenAI 与 Anthropic 兼容接口及 enable_thinking 思考开关。" },
  { id: "volcengine", name: "火山方舟（豆包）", category: "official", status: "untested", builtin: true, aliases: ["豆包", "火山", "字节", "方舟", "doubao", "volcengine", "ark", "bytedance"], envKeys: ["ARK_API_KEY", "VOLCENGINE_API_KEY"], defaultModel: "doubao-seed-1-6-250615", maxTokensField: "max_tokens",
    protocols: ["openai-completions", "anthropic-messages"], defaultProtocol: "openai-completions",
    protocolBaseURLs: { "anthropic-messages": { coding: "https://ark.cn-beijing.volces.com/api/coding" } },
    reasoningDialect: "thinking-toggle",
    regions: [{ id: "cn", label: "国内（按量）", baseURL: "https://ark.cn-beijing.volces.com/api/v3" }, { id: "coding", label: "Coding Plan", baseURL: "https://ark.cn-beijing.volces.com/api/coding/v3" }],
    notes: "字节跳动火山方舟平台；按量与 Coding Plan 端点分开，Anthropic 兼容仅适用于 Coding Plan 站点。" },
  { id: "zhipu", name: "智谱 GLM", category: "official", status: "untested", builtin: true, aliases: ["智谱", "glm", "bigmodel", "z.ai", "zai"], envKeys: ["ZHIPU_API_KEY", "ZAI_API_KEY"], defaultModel: "glm-4.6", maxTokensField: "max_tokens",
    protocols: ["openai-completions", "anthropic-messages"], defaultProtocol: "openai-completions",
    protocolBaseURLs: { "anthropic-messages": { cn: "https://open.bigmodel.cn/api/anthropic", intl: "https://api.z.ai/api/anthropic" } },
    reasoningDialect: "thinking-toggle",
    regions: [{ id: "cn", label: "国内", baseURL: "https://open.bigmodel.cn/api/paas/v4" }, { id: "intl", label: "国际（Z.ai）", baseURL: "https://api.z.ai/api/paas/v4" }],
    notes: "智谱开放平台与国际 Z.ai 站点，支持 OpenAI 与 Anthropic 兼容接口及 thinking 开关。" },
  { id: "moonshot", name: "Kimi（月之暗面）", category: "official", status: "untested", builtin: true, aliases: ["kimi", "月之暗面", "moonshot"], envKeys: ["MOONSHOT_API_KEY", "MOONSHOTAI_API_KEY"], defaultModel: "kimi-k2-0905-preview", maxTokensField: "max_tokens",
    protocols: ["openai-completions", "anthropic-messages"], defaultProtocol: "openai-completions",
    protocolBaseURLs: { "anthropic-messages": { cn: "https://api.moonshot.cn/anthropic", coding: "https://api.kimi.com/coding", intl: "https://api.moonshot.ai/anthropic" } },
    reasoningDialect: "openai-effort",
    regions: [{ id: "cn", label: "国内", baseURL: "https://api.moonshot.cn/v1" }, { id: "coding", label: "Kimi Code", baseURL: "https://api.kimi.com/coding/v1" }, { id: "intl", label: "国际", baseURL: "https://api.moonshot.ai/v1" }],
    notes: "支持月之暗面国内/国际与 Kimi Code 站点及 Anthropic 兼容接口；思考内容经 reasoning_content 返回。" },
  { id: "minimax", name: "MiniMax", category: "official", status: "untested", builtin: true, aliases: ["minimax", "海螺", "稀宇"], envKeys: ["MINIMAX_API_KEY"], defaultModel: "MiniMax-M2", maxTokensField: "max_tokens",
    protocols: ["openai-completions", "anthropic-messages"], defaultProtocol: "openai-completions",
    protocolBaseURLs: { "anthropic-messages": { intl: "https://api.minimax.io/anthropic", cn: "https://api.minimaxi.com/anthropic" } },
    extraBody: { reasoning_split: true }, extraBodyProtocols: ["openai-completions"],
    reasoningDialect: "openai-effort",
    regions: [{ id: "intl", label: "国际", baseURL: "https://api.minimax.io/v1" }, { id: "cn", label: "国内", baseURL: "https://api.minimaxi.com/v1" }],
    notes: "OpenAI 兼容请求携带 reasoning_split；支持国内与国际 Anthropic 兼容端点，不支持 strict 工具模式。" },
  { id: "qianfan", name: "百度千帆（文心）", category: "official", status: "untested", builtin: true, aliases: ["百度", "千帆", "文心", "ernie", "qianfan", "baidu"], envKeys: ["QIANFAN_API_KEY", "BAIDU_API_KEY"], defaultModel: "ernie-4.5-turbo-128k", maxTokensField: "max_tokens",
    protocols: ["openai-completions", "anthropic-messages"], defaultProtocol: "openai-completions",
    protocolBaseURLs: { "anthropic-messages": { cn: "https://qianfan.baidubce.com/anthropic" } },
    reasoningDialect: "openai-effort",
    regions: [{ id: "cn", label: "国内", baseURL: "https://qianfan.baidubce.com/v2" }],
    notes: "百度智能云千帆 v2 与 Anthropic 兼容网关。" },
  { id: "hunyuan", name: "腾讯混元", category: "official", status: "untested", builtin: true, aliases: ["腾讯", "混元", "hunyuan", "tencent"], envKeys: ["HUNYUAN_API_KEY"], defaultModel: "hunyuan-turbos-latest", maxTokensField: "max_tokens",
    protocols: ["openai-completions"], defaultProtocol: "openai-completions",
    reasoningDialect: "openai-effort",
    regions: [{ id: "cn", label: "国内", baseURL: "https://api.hunyuan.cloud.tencent.com/v1" }],
    notes: "腾讯云混元大模型官方 OpenAI 兼容接口。" },
  { id: "stepfun", name: "阶跃星辰（StepFun）", category: "official", status: "untested", builtin: true, aliases: ["阶跃", "阶跃星辰", "stepfun", "step"], envKeys: ["STEPFUN_API_KEY"], defaultModel: "step-2-16k", maxTokensField: "max_tokens",
    protocols: ["openai-completions", "anthropic-messages"], defaultProtocol: "openai-completions",
    protocolBaseURLs: { "anthropic-messages": { coding: "https://api.stepfun.ai/step_plan" } },
    reasoningDialect: "openai-effort",
    regions: [{ id: "cn", label: "国内（按量）", baseURL: "https://api.stepfun.com/v1" }, { id: "coding", label: "Step Plan", baseURL: "https://api.stepfun.ai/step_plan/v1" }],
    notes: "支持阶跃星辰按量与 Step Plan 端点；Anthropic 兼容仅适用于 Step Plan。" },
  { id: "spark", name: "讯飞星火", category: "official", status: "untested", builtin: true, aliases: ["讯飞", "星火", "科大讯飞", "spark", "xfyun", "iflytek"], envKeys: ["SPARK_API_KEY", "XFYUN_API_KEY"], defaultModel: "generalv3.5", maxTokensField: "max_tokens",
    protocols: ["openai-completions"], defaultProtocol: "openai-completions",
    reasoningDialect: "none",
    regions: [{ id: "cn", label: "国内", baseURL: "https://spark-api-open.xf-yun.com/v1" }],
    notes: "科大讯飞星火开放平台 HTTP/OpenAI 兼容接口，使用服务接口认证密码（APIPassword）。" },
  { id: "sensenova", name: "商汤日日新", category: "official", status: "untested", builtin: true, aliases: ["商汤", "日日新", "sensenova", "sensetime"], envKeys: ["SENSENOVA_API_KEY"], defaultModel: "SenseNova-V6-Pro", maxTokensField: "max_tokens",
    protocols: ["openai-completions"], defaultProtocol: "openai-completions",
    reasoningDialect: "none",
    regions: [{ id: "cn", label: "国内", baseURL: "https://token.sensenova.cn/v1" }],
    notes: "商汤日日新开放平台 OpenAI 兼容网关。" },
  { id: "ollama", name: "Ollama", category: "official", status: "untested", builtin: true, requiresApiKey: false, aliases: ["ollama", "local"], envKeys: ["OLLAMA_API_KEY"], defaultModel: "qwen2.5:7b", maxTokensField: "max_tokens",
    protocols: ["openai-completions"], defaultProtocol: "openai-completions",
    reasoningDialect: "none",
    regions: [{ id: "local", label: "本机默认", baseURL: "http://127.0.0.1:11434/v1" }],
    notes: "本机运行，无需 API 密钥" },

  // 算力与模型聚合平台（7 家）
  { id: "siliconflow", name: "硅基流动（SiliconFlow）", category: "aggregator", status: "untested", builtin: true, aliases: ["硅基", "硅基流动", "siliconflow", "sf"], envKeys: ["SILICONFLOW_API_KEY"], defaultModel: "Pro/zai-org/GLM-4.7", maxTokensField: "max_tokens",
    protocols: ["openai-completions", "anthropic-messages"], defaultProtocol: "openai-completions",
    protocolBaseURLs: { "anthropic-messages": { cn: "https://api.siliconflow.cn/v1" } },
    modelsQuery: "?type=text&sub_type=chat",
    reasoningDialect: "openai-effort",
    regions: [{ id: "cn", label: "国内（.cn）", baseURL: "https://api.siliconflow.cn/v1" }], notes: "国内聚合推理平台，支持 OpenAI 与 Anthropic 兼容接口；列表按文本对话模型过滤。" },
  { id: "modelscope", name: "魔搭社区（ModelScope）", category: "aggregator", status: "untested", builtin: true, aliases: ["魔搭", "modelscope", "达摩院"], envKeys: ["MODELSCOPE_API_KEY", "MODELSCOPE_TOKEN"], defaultModel: "Qwen/Qwen3-235B-A22B", maxTokensField: "max_tokens",
    protocols: ["openai-completions"], defaultProtocol: "openai-completions",
    reasoningDialect: "openai-effort",
    regions: [{ id: "cn", label: "国内", baseURL: "https://api-inference.modelscope.cn/v1" }],
    notes: "魔搭开源社区模型推理服务，支持 OpenAI 兼容接口。" },
  { id: "scnet", name: "国家超算互联网（SCNet）", category: "aggregator", status: "untested", builtin: true, aliases: ["超算", "国家超算", "scnet"], envKeys: ["SCNET_API_KEY"], defaultModel: "DeepSeek-R1", maxTokensField: "max_tokens",
    protocols: ["openai-completions", "anthropic-messages"], defaultProtocol: "openai-completions",
    protocolBaseURLs: { "anthropic-messages": { cn: "https://api.scnet.cn/api/llm/anthropic" } },
    reasoningDialect: "openai-effort",
    regions: [{ id: "cn", label: "国内", baseURL: "https://api.scnet.cn/api/llm/v1" }], notes: "国家超算互联网大模型服务，支持 OpenAI 与 Anthropic 兼容端点。" },
  { id: "tencent-tokenhub", name: "腾讯 TokenHub", category: "aggregator", status: "untested", builtin: true, aliases: ["腾讯", "tokenhub", "腾讯云"], envKeys: ["TENCENT_TOKENHUB_API_KEY", "TENCENT_API_KEY"], defaultModel: "deepseek-v3.2", maxTokensField: "max_tokens",
    protocols: ["openai-completions", "anthropic-messages"], defaultProtocol: "openai-completions",
    protocolBaseURLs: { "anthropic-messages": { cn: "https://tokenhub.tencentmaas.com/v1" } },
    reasoningDialect: "openai-effort",
    regions: [{ id: "cn", label: "国内", baseURL: "https://tokenhub.tencentmaas.com/v1" }], notes: "腾讯云 TokenHub 大模型网关，支持 OpenAI 与 Anthropic 兼容协议。" },
  { id: "infiniai", name: "无问芯穹（Infini-AI）", category: "aggregator", status: "untested", builtin: true, aliases: ["无问芯穹", "infini", "genstudio", "无问"], envKeys: ["INFINIAI_API_KEY"], defaultModel: "deepseek-r1", maxTokensField: "max_tokens",
    protocols: ["openai-completions"], defaultProtocol: "openai-completions",
    reasoningDialect: "openai-effort",
    regions: [{ id: "cn", label: "国内", baseURL: "https://cloud.infini-ai.com/maas/v1" }],
    notes: "无问芯穹 GenStudio 大模型服务平台（OpenAI 兼容接口）。" },
  { id: "ppio", name: "派欧云（PPIO）", category: "aggregator", status: "untested", builtin: true, aliases: ["派欧", "派欧云", "ppio", "ppinfra"], envKeys: ["PPIO_API_KEY"], defaultModel: "deepseek/deepseek-r1", maxTokensField: "max_tokens",
    protocols: ["openai-completions"], defaultProtocol: "openai-completions",
    reasoningDialect: "openai-effort",
    regions: [{ id: "cn", label: "国内", baseURL: "https://api.ppio.com/openai/v1" }],
    notes: "PPIO 派欧算力云 OpenAI 兼容接口。" },
  { id: "qiniu", name: "七牛云 AI", category: "aggregator", status: "untested", builtin: true, aliases: ["七牛", "七牛云", "qiniu", "qnaigc"], envKeys: ["QINIU_API_KEY"], defaultModel: "deepseek-v3", maxTokensField: "max_tokens",
    protocols: ["openai-completions", "anthropic-messages"], defaultProtocol: "openai-completions",
    protocolBaseURLs: { "anthropic-messages": { cn: "https://api.qnaigc.com", intl: "https://api.modelink.ai" } },
    reasoningDialect: "openai-effort",
    regions: [{ id: "cn", label: "国内", baseURL: "https://api.qnaigc.com/v1" }, { id: "intl", label: "海外", baseURL: "https://api.modelink.ai/v1" }],
    notes: "七牛云 AI 大模型网关（国内与海外节点），同时支持 OpenAI 与 Anthropic 兼容协议。" },
]

export const providerProtocols = (p: Provider): ModelProtocol[] => p.protocols?.length ? p.protocols : ["openai-completions"]
export const providerDefaultProtocol = (p: Provider): ModelProtocol => p.defaultProtocol ?? providerProtocols(p)[0]!
export function providerBaseURL(p: Provider, protocol: ModelProtocol, regionId?: string): string {
  const target = regionId ?? p.regions[0]!.id
  const mapped = p.protocolBaseURLs?.[protocol]
  if (mapped) {
    if (mapped[target]) return mapped[target]!
    const first = Object.values(mapped)[0]
    if (first) return first
  }
  return (p.regions.find((r) => r.id === target) ?? p.regions[0]!).baseURL
}
export function providerExtraBody(p: Provider, protocol: ModelProtocol): Record<string, unknown> | undefined {
  if (!p.extraBody) return undefined
  if (p.extraBodyProtocols?.length && !p.extraBodyProtocols.includes(protocol)) return undefined
  return p.extraBody
}
export const providerById = (id: string) => providers.find((p) => p.id === id)
