import { describe, expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { SettingsView } from "../src/api"
import {
  availableEffortsForModel,
  contextOptionsForModel,
  effectiveContextWindow,
  effortOptionsForModel,
  formatContextWindow,
  isPresetOverDeclared,
  ModelsTab,
  pickAllowedPreset,
  resolveDefaultContextForModel,
} from "../src/components/ModelsSettings"
import { GeneralSettings } from "../src/components/GeneralSettings"
import { formatContextUsageSummary } from "../src/components/ModelChip"
import { InlineAddProviderPanel, InlineProviderEditor } from "../src/components/ProvidersSettings"

const sampleView = (overrides?: Partial<SettingsView>): SettingsView => ({
  provider: "deepseek",
  model: "deepseek-flash",
  modelName: "DeepSeek-V4.1-Flash",
  region: "default",
  modelInfo: { contextWindow: 1048576, images: true },
  imageInputEnabled: true,
  providers: [
    { id: "deepseek", name: "DeepSeek", status: "tested", notes: "", regions: [{ id: "default", label: "官方", baseURL: "https://api.deepseek.com/v1" }], defaultModel: "deepseek-flash", configured: true, source: "env", writable: true },
    { id: "moonshot", name: "Kimi（月之暗面）", status: "untested", notes: "", regions: [{ id: "cn", label: "国内", baseURL: "https://api.moonshot.cn/v1" }], defaultModel: "kimi-k2-0905-preview", configured: true, source: "file", writable: true },
    { id: "qwen", name: "通义千问", status: "untested", notes: "", regions: [{ id: "cn", label: "国内", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1" }], defaultModel: "qwen-plus", configured: false, source: null, writable: true },
  ],
  ...overrides,
})

describe("formatContextWindow", () => {
  test("过滤非正整数或非有限数值", () => {
    for (const bad of [null, undefined, 0, -1, 1.5, NaN, Infinity]) expect(formatContextWindow(bad)).toBeNull()
  })
  test("按 2 的幂次或十进制千/百万格式化", () => {
    expect(formatContextWindow(512)).toBe("512")
    expect(formatContextWindow(32768)).toBe("32K")
    expect(formatContextWindow(65536)).toBe("64K")
    expect(formatContextWindow(128000)).toBe("128K")
    expect(formatContextWindow(131072)).toBe("128K")
    expect(formatContextWindow(1048576)).toBe("1M")
    expect(formatContextWindow(2000000)).toBe("2M")
  })
})

describe("InlineAddProviderPanel 内置与自定义分栏", () => {
  test("待配置内置厂商默认展示分类筛选与检索，无待配置时可切入自定义表单", () => {
    const html = renderToStaticMarkup(createElement(InlineAddProviderPanel, {
      view: sampleView({
        providers: sampleView().providers.map((p) => ({ ...p, configured: false, source: null })),
      }),
      onUpdate: () => {},
      onSelectBuiltin: () => {},
      onCreatedCustom: () => {},
      onCancel: () => {},
    }))
    expect(html).toContain("内置厂商")
    expect(html).toContain("自定义模型 API")
    expect(html).toContain("全部")
    expect(html).toContain("官方直连")
    expect(html).toContain("算力与聚合")
    expect(html).toContain('aria-label="搜索厂商"')

    // 无待配置内置厂商时直接展示自定义模型 API 表单：包含“测试连接”按钮与简洁标签
    const customOnlyHtml = renderToStaticMarkup(createElement(InlineAddProviderPanel, {
      view: sampleView({
        providers: sampleView().providers.map((p) => ({ ...p, configured: true, source: "file" })),
      }),
      onUpdate: () => {},
      onSelectBuiltin: () => {},
      onCreatedCustom: () => {},
      onCancel: () => {},
    }))
    expect(customOnlyHtml).toContain("测试连接")
    expect(customOnlyHtml).toContain(">API 密钥<")
    expect(customOnlyHtml).not.toContain("保存后可直接拉取模型")
    expect(customOnlyHtml).toContain("保存接入")
  })
})

describe("GeneralSettings 极简无啰嗦文案", () => {
  test("去掉重复页头副标题与语言/快捷键冗余解释句", () => {
    const html = renderToStaticMarkup(createElement(GeneralSettings))
    expect(html).toContain("语言")
    expect(html).toContain("外观")
    expect(html).toContain("编辑快捷键")
    expect(html).not.toContain("自定义工作台语言")
    expect(html).not.toContain("学术报告与计量诊断保持规范口径")
    expect(html).not.toContain("查看和自定义当前可用的全局导航")
    expect(html).not.toContain("<h3")
  })
})

describe("ModelsTab 极简提供商与模型配置", () => {
  test("未配置任何厂商时默认内联展开 DeepSeek 密钥填写卡，不含副标题、步骤条与图片勾选", () => {
    const html = renderToStaticMarkup(createElement(ModelsTab, {
      view: sampleView({
        providers: sampleView().providers.map((p) => ({ ...p, configured: false, source: null })),
      }),
      onUpdate: () => {},
    }))
    expect(html).toContain("模型提供商")
    expect(html).toContain("DeepSeek")
    expect(html).toContain("API 密钥")
    expect(html).toContain("自定义模型 API")
    expect(html).not.toContain("配置模型厂商密钥与默认模型")
    expect(html).not.toContain("1 密钥")
    expect(html).not.toContain("允许发送图片")
    expect(html).not.toContain("能力自检")
    expect(html).not.toContain("尚未做过真实连通验证")
    expect(html).not.toContain("需要新建研究")
  })

  test("已连接时默认收起厂商表单；设置页不展示上下文/推理选择，仅管理提供商与默认模型", () => {
    const html = renderToStaticMarkup(createElement(ModelsTab, {
      view: sampleView({
        model: "custom-model",
        modelName: undefined,
        reasoningEffort: "high",
        contextWindowLimit: 524288,
        modelInfo: { contextWindow: 1048576, images: true, supportedEfforts: ["low", "high", "max"], defaultEffort: "high" },
      }),
      onUpdate: () => {},
    }))
    expect(html).toContain("当前使用")
    expect(html).not.toContain("环境变量 · 只读")
    expect(html).not.toContain("配置模型厂商密钥与默认模型")
    expect(html).not.toContain('aria-label="推理强度"')
    expect(html).not.toContain('aria-label="上下文窗口"')
    expect(html).not.toContain("窗口 512K")
    expect(html).not.toContain("仅文本")
    expect(html).toContain("断开 Kimi（月之暗面）")
    expect(html).not.toContain("断开 DeepSeek")
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain("custom-model")
    expect(html).toContain("手动")
    expect(html).toContain("手动填写模型 ID")
  })

  test("自定义厂商展示协议与编辑删除按钮", () => {
    const customHtml = renderToStaticMarkup(createElement(ModelsTab, {
      view: sampleView({
        providers: [
          ...sampleView().providers.map((p) => ({ ...p, configured: false, source: null })),
          {
            id: "custom-anth",
            name: "我的 Claude 中继",
            status: "untested",
            builtin: false,
            notes: "",
            regions: [{ id: "default", label: "自定义端点", baseURL: "https://example.com/anthropic" }],
            defaultModel: "claude-sonnet",
            protocols: ["anthropic-messages"],
            defaultProtocol: "anthropic-messages",
            configured: false,
            source: null,
          },
        ],
      }),
      onUpdate: () => {},
    }))
    expect(customHtml).toContain("自定义模型 API")
    expect(customHtml).toContain("我的 Claude 中继")
    expect(customHtml).toContain("Anthropic")
    expect(customHtml).toContain("收起 我的 Claude 中继")
    expect(customHtml).toContain("删除 我的 Claude 中继")
    expect(customHtml).toContain("接入名称")
  })

  test("凭据存储报错时渲染警告横幅；环境变量后备时不显示只读提示且密钥输入框始终可写", () => {
    const alertHtml = renderToStaticMarkup(createElement(ModelsTab, {
      view: sampleView({ credentialsError: "credentials.json 文件权限过宽，请执行 chmod 600 收紧权限后重试" }),
      onUpdate: () => {},
    }))
    expect(alertHtml).toContain('role="alert"')
    expect(alertHtml).toContain("chmod 600")

    const envEditorHtml = renderToStaticMarkup(createElement(InlineProviderEditor, {
      providerId: "deepseek",
      view: sampleView(),
      onUpdate: () => {},
    }))
    expect(envEditorHtml).not.toContain("环境变量 · 只读")
    expect(envEditorHtml).not.toContain("环境变量（只读）")
    expect(envEditorHtml).not.toContain("已由环境变量配置（只读）")
    expect(envEditorHtml).not.toMatch(/<input[^>]*disabled=""/)
    expect(envEditorHtml).not.toContain("启动环境变量优先于本地凭据文件")
    expect(envEditorHtml).not.toContain("1 密钥")
    expect(envEditorHtml).not.toContain("推理强度")
    expect(envEditorHtml).not.toContain("上下文窗口")
    expect(envEditorHtml).not.toContain("允许发送图片")
    expect(envEditorHtml).not.toContain("移除密钥")
    expect(envEditorHtml).toContain("测试连接")
    expect(envEditorHtml).toContain("保存设置")
  })
})

describe("推理档位与上下文预设辅助函数", () => {
  test("strict 声明驱动推理档位与上下文截断计算", () => {
    expect(availableEffortsForModel({ reasoningDialect: "deepseek" }, { supportedEfforts: ["low", "high", "max"] })).toEqual(["off", "low", "high", "max"])
    expect(availableEffortsForModel({ reasoningDialect: "openai-effort" }, { supportedEfforts: ["minimal", "high"] })).toEqual(["minimal", "high"])
    expect(availableEffortsForModel({ reasoningDialect: "deepseek" }, { supportedEfforts: undefined })).toBeNull()
    expect(isPresetOverDeclared(524288, 256000)).toBe(true)
    expect(isPresetOverDeclared(262144, 256000)).toBe(false)
    expect(isPresetOverDeclared(1048576, 1000000)).toBe(false)
    expect(isPresetOverDeclared(262144, 128000)).toBe(true)
    expect(effectiveContextWindow(524288, 256000)).toBe(256000)
    expect(effectiveContextWindow(524288, 1048576)).toBe(524288)
    expect(pickAllowedPreset(524288, 256000)).toBe(262144)
    expect(pickAllowedPreset(524288, 1048576)).toBe(524288)
    expect(pickAllowedPreset(524288, 128000)).toBeUndefined()
  })

  test("contextOptionsForModel 与 resolveDefaultContextForModel 按模型上限动态适配", () => {
    expect(contextOptionsForModel(null).map((o) => o.label)).toEqual(["256K", "512K", "1M"])
    expect(contextOptionsForModel(16384)).toEqual([{ value: 16384, label: "16K" }])
    expect(contextOptionsForModel(32000)).toEqual([{ value: 32000, label: "32K" }])
    expect(contextOptionsForModel(32500)).toEqual([{ value: 32500, label: "33K" }])
    expect(contextOptionsForModel(65536).map((o) => o.label)).toEqual(["32K", "64K"])
    expect(contextOptionsForModel(128000).map((o) => o.label)).toEqual(["64K", "128K"])
    expect(contextOptionsForModel(200000).map((o) => o.label)).toEqual(["64K", "128K", "200K"])
    expect(contextOptionsForModel(300000).map((o) => o.label)).toEqual(["128K", "300K"])
    expect(contextOptionsForModel(600000).map((o) => o.label)).toEqual(["128K", "256K", "600K"])
    // 十进制 1_000_000 / 1_047_576 / 1_500_000：所有档位严格 <= declared，且不丢失 1.5M
    expect(contextOptionsForModel(1_000_000)).toEqual([
      { value: 262144, label: "256K" },
      { value: 524288, label: "512K" },
      { value: 1_000_000, label: "1M" },
    ])
    expect(contextOptionsForModel(1_047_576).every((o) => o.value <= 1_047_576)).toBe(true)
    expect(contextOptionsForModel(1_500_000).map((o) => o.label)).toEqual(["256K", "512K", "1M", "1.5M"])
    expect(contextOptionsForModel(1048576).map((o) => o.label)).toEqual(["256K", "512K", "1M"])
    expect(contextOptionsForModel(2000000).map((o) => o.label)).toEqual(["256K", "512K", "1M", "2M"])

    expect(resolveDefaultContextForModel(1048576)).toBe(524288)
    expect(resolveDefaultContextForModel(1048576, 262144)).toBe(262144)
    expect(resolveDefaultContextForModel(128000, 524288)).toBe(128000)
    expect(resolveDefaultContextForModel(128000, 65536)).toBe(65536)
  })

  test("effortOptionsForModel 按声明、厂商思考方言与语言动态适配", () => {
    const deepseekDeclared = effortOptionsForModel(
      { reasoningDialect: "deepseek" },
      { supportedEfforts: ["low", "high", "max"], defaultEffort: "high" },
    )
    expect(deepseekDeclared.supported).toBe(true)
    expect(deepseekDeclared.choices.map((c) => c.value)).toEqual(["off", "low", "high", "max"])
    expect(deepseekDeclared.defaultValue).toBe("high")

    const deepseekEn = effortOptionsForModel(
      { reasoningDialect: "deepseek" },
      { supportedEfforts: ["low", "high", "max"], defaultEffort: "high" },
      "en",
    )
    expect(deepseekEn.choices.map((c) => c.label)).toEqual(["Off", "Low", "High", "Max"])

    const toggle = effortOptionsForModel({ reasoningDialect: "dashscope" }, undefined)
    expect(toggle.supported).toBe(true)
    expect(toggle.choices).toEqual([
      { value: null, label: "默认" },
      { value: "off", label: "关闭" },
      { value: "high", label: "开启" },
    ])

    // reasoningDialect === "none" 或 supportedEfforts: [] 或无方言的 OpenAI 兼容端点均返回不支持
    expect(effortOptionsForModel({ reasoningDialect: "none" }, { supportedEfforts: ["high"] })).toEqual({ supported: false, choices: [], defaultValue: null })
    expect(effortOptionsForModel({ reasoningDialect: "deepseek" }, { supportedEfforts: [] })).toEqual({ supported: false, choices: [], defaultValue: null })
    expect(effortOptionsForModel({ defaultProtocol: "openai-completions" }, undefined)).toEqual({ supported: false, choices: [], defaultValue: null })
    expect(effortOptionsForModel({ defaultProtocol: "anthropic-messages" }, undefined).choices.map((c) => c.value)).toEqual([null, "off", "low", "medium", "high", "max"])

    const anthropic = effortOptionsForModel({ reasoningDialect: "anthropic-adaptive" }, undefined, "en")
    expect(anthropic.choices.map((c) => c.label)).toEqual(["Default", "Off", "Low", "Medium", "High", "Max"])

    const openai = effortOptionsForModel({ reasoningDialect: "openai-effort" }, undefined)
    expect(openai.choices.map((c) => c.value)).toEqual([null, "off", "low", "medium", "high"])
  })

  test("formatContextUsageSummary 精确格式化圆环胶囊提示文案与边界容错", () => {
    expect(formatContextUsageSummary(0, 524288).tooltipText).toBe("0.0% · 0 / 512K 上下文已使用")
    expect(formatContextUsageSummary(92500, 300000).tooltipText).toBe("30.8% · 92.5K / 300K 上下文已使用")
    expect(formatContextUsageSummary(92500, 300000, "en").tooltipText).toBe("30.8% · 92.5K / 300K context used")
    expect(formatContextUsageSummary(1_500_000, 1_048_576).tooltipText).toBe("100.0% · 1.5M / 1M 上下文已使用")
    expect(formatContextUsageSummary(-10, 0).tooltipText).toBe("0.0% · 0 / 0 上下文已使用")
  })
})
