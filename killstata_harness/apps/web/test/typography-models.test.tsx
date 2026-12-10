import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Delivery, ReportPreset, ReportRecord, ReportRequest } from "../../../packages/contract/src"
import type { SettingsView } from "../src/api"
import { EvidenceMatrixPanel } from "../src/components/EvidenceMatrixPanel"
import { ModelsTab } from "../src/components/ModelsSettings"
import { CURATED_PROVIDER_IDS, hasProviderLogo, inferProviderFromModel, isCuratedProvider } from "../src/components/ProviderLogos"
import { InlineAddProviderPanel } from "../src/components/ProvidersSettings"
import { reportDraft } from "../src/components/ReportExport"
import { formatCoef, formatUncertainty, TypographySettings } from "../src/components/TypographySettings"
import { DEFAULT_JOURNAL, setPrefs } from "../src/prefs"

const origDocument = (globalThis as Record<string, unknown>).document
const docAttrs = new Map<string, string>()

beforeAll(() => {
  if (!(globalThis as Record<string, unknown>).document) {
    ;(globalThis as Record<string, unknown>).document = {
      documentElement: {
        lang: "zh-CN",
        setAttribute(k: string, v: string) { docAttrs.set(k, v) },
        removeAttribute(k: string) { docAttrs.delete(k) },
        getAttribute(k: string) { return docAttrs.get(k) ?? null },
        style: { setProperty() {} },
      },
    }
  }
})

afterAll(() => {
  if (origDocument === undefined) delete (globalThis as Record<string, unknown>).document
  else (globalThis as Record<string, unknown>).document = origDocument
})

const FORBIDDEN_TERMS_RE =
  /Codex|threadId|turnId|中断|终止|令牌|线程|回合|重新尝试|配置模型厂商密钥与默认模型|1 密钥|推理强度|上下文窗口|允许发送图片|能力自检|未实测|尚未做过真实连通验证|需要新建研究/

function sampleView(overrides: Partial<SettingsView> = {}): SettingsView {
  return {
    provider: "deepseek",
    model: "deepseek-chat",
    modelName: "DeepSeek Chat",
    region: "default",
    protocol: "openai-completions",
    providers: [
      {
        id: "deepseek",
        name: "DeepSeek",
        category: "official",
        status: "tested",
        builtin: true,
        notes: "",
        regions: [{ id: "default", label: "官方", baseURL: "https://api.deepseek.com/v1" }],
        defaultModel: "deepseek-chat",
        protocols: ["openai-completions", "anthropic-messages"],
        defaultProtocol: "openai-completions",
        configured: true,
        source: "file",
      },
      {
        id: "moonshot",
        name: "Kimi（月之暗面）",
        category: "official",
        status: "untested",
        builtin: true,
        notes: "",
        regions: [{ id: "cn", label: "国内", baseURL: "https://api.moonshot.cn/v1" }],
        defaultModel: "kimi-k2-0905-preview",
        protocols: ["openai-completions"],
        defaultProtocol: "openai-completions",
        configured: true,
        source: "file",
      },
      {
        id: "openai",
        name: "OpenAI",
        category: "official",
        status: "untested",
        builtin: true,
        notes: "",
        regions: [{ id: "intl", label: "官方", baseURL: "https://api.openai.com/v1" }],
        defaultModel: "gpt-4o",
        protocols: ["openai-completions"],
        defaultProtocol: "openai-completions",
        configured: false,
        source: null,
      },
      {
        id: "anthropic",
        name: "Anthropic",
        category: "official",
        status: "untested",
        builtin: true,
        notes: "",
        regions: [{ id: "intl", label: "官方", baseURL: "https://api.anthropic.com/v1" }],
        defaultModel: "claude-3-7-sonnet-latest",
        protocols: ["anthropic-messages"],
        defaultProtocol: "anthropic-messages",
        configured: false,
        source: null,
      },
      {
        id: "qwen",
        name: "通义千问（阿里云百炼）",
        category: "official",
        status: "untested",
        builtin: true,
        notes: "",
        regions: [{ id: "cn", label: "国内", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1" }],
        defaultModel: "qwen-plus",
        protocols: ["openai-completions"],
        defaultProtocol: "openai-completions",
        configured: false,
        source: null,
      },
      {
        id: "openrouter",
        name: "OpenRouter",
        category: "aggregator",
        status: "untested",
        builtin: true,
        notes: "",
        regions: [{ id: "intl", label: "国际", baseURL: "https://openrouter.ai/api/v1" }],
        defaultModel: "openai/gpt-4o",
        protocols: ["openai-completions"],
        defaultProtocol: "openai-completions",
        configured: false,
        source: null,
      },
    ],
    ...overrides,
  }
}

afterEach(() => {
  setPrefs({ journal: { ...DEFAULT_JOURNAL }, language: "zh" })
})

describe("TypographySettings 6 顶刊实时三线表与 KaTeX 预览", () => {
  test("6 种期刊体例切换正确渲染中英文学术表头、表注、三线表与离线 KaTeX 方程", () => {
    const cases: { preset: ReportPreset; expectText: string[] }[] = [
      { preset: "default", expectText: ["表 1  数字基础设施与企业全要素生产率", "控制变量", "个体/年份固定效应", "观测值", "12,480"] },
      { preset: "ej_zh", expectText: ["表 1  数字基础设施与企业全要素生产率", "基准回归结果", "控制", "个体/年份固定效应", "12,480", "Songti_SC"] },
      { preset: "glsj_zh", expectText: ["表 1  数字基础设施与企业全要素生产率", "被解释变量：企业全要素生产率（TFP）", "控制", "12,480", "Songti_SC"] },
      { preset: "aer", expectText: ["Table 1 — Digital Infrastructure and Firm Productivity", "Firm &amp; Year FE", "Observations", "12,480", "Times_New_Roman", "Notes: "] },
      { preset: "qje", expectText: ["Table 1 — Digital Infrastructure and Firm Productivity", "Panel A: Baseline Two-Way Fixed Effects Estimates", "Firm &amp; Year FE", "Observations", "12,480"] },
      { preset: "jpe", expectText: ["Table 1 — Digital Infrastructure and Firm Productivity", "Note.—", "Firm &amp; Year FE", "Observations", "12,480"] },
    ]

    for (const c of cases) {
      setPrefs({ journal: { ...DEFAULT_JOURNAL, preset: c.preset } })
      const html = renderToStaticMarkup(createElement(TypographySettings))
      expect(html).toContain('aria-label="排版预览"')
      expect(html).toContain('class="ks-three-line"')
      expect(html).toContain("(1)")
      expect(html).toContain("(2)")
      expect(html).toContain("(3)")
      expect(html).toContain("katex-display")
      expect(html).toContain("Treat")
      for (const text of c.expectText) {
        expect(html).toContain(text)
      }
      expect(FORBIDDEN_TERMS_RE.test(html)).toBe(false)
    }
  })

  test("小数位（2/3/4）、括号统计量（SE/t/CI）与显著性星号开关实时生效", () => {
    const sample = { beta: 0.1424, se: 0.0311, t: 4.5788, ciLow: 0.0814, ciHigh: 0.2034, stars: "***" as const }
    expect(formatCoef(sample.beta, sample.stars, 2, true)).toBe("0.14***")
    expect(formatCoef(sample.beta, sample.stars, 4, false)).toBe("0.1424")
    expect(formatUncertainty(sample, "se", 3)).toBe("(0.031)")
    expect(formatUncertainty(sample, "t", 2)).toBe("(4.58)")
    expect(formatUncertainty(sample, "ci", 4)).toBe("[0.0814, 0.2034]")

    setPrefs({ journal: { preset: "aer", uncertainty: "ci", precision: 4, stars: false } })
    const html = renderToStaticMarkup(createElement(TypographySettings))
    expect(html).toContain("0.1424")
    expect(html).toContain("[0.0814, 0.2034]")
    expect(html).not.toContain("0.1424***")
    expect(html).toContain("95% confidence intervals")

    setPrefs({ journal: { preset: "ej_zh", uncertainty: "t", precision: 2, stars: true } })
    const htmlT = renderToStaticMarkup(createElement(TypographySettings))
    expect(htmlT).toContain("0.14***")
    expect(htmlT).toContain("(4.58)")
    expect(htmlT).toContain("t 统计量")
  })
})

describe("ReportExport 与 EvidenceMatrixPanel 全局期刊偏好联动", () => {
  const candidates: ReportRequest["models"] = [{ path: "m1.json", label: "主模型", role: "main" }]
  const baseDelivery = { id: "d1", threadId: "t1", title: "基准回归", summary: "摘要" } as Delivery

  test("reportDraft 在非 AR-F 交付中自动继承 journal 偏好，且历史保存记录优先", () => {
    setPrefs({ journal: { preset: "aer", uncertainty: "t", precision: 4, stars: false } })
    const draft = reportDraft("ws1", baseDelivery, candidates)
    expect(draft.options).toMatchObject({
      preset: "aer",
      uncertainty: "t",
      precision: 4,
      stars: false,
    })

    // AR-F 交付保持置信集约束
    const arfDelivery = { ...baseDelivery, environment: { ar_f: "killstata.ar_f@1" } } as Delivery
    const arfDraft = reportDraft("ws1", arfDelivery, candidates)
    expect(arfDraft.options).toMatchObject({
      preset: "default",
      uncertainty: "ci",
      precision: 4,
      stars: false,
    })

    // 历史保存记录仍优先展示
    const saved: ReportRecord = {
      schema: "killstata_report",
      version: 1,
      id: "r1",
      workspaceId: "ws1",
      deliveryId: "d1",
      threadId: "t1",
      createdAt: 1,
      rendererFingerprint: "a".repeat(64),
      options: {
        title: "历史标题",
        interpretation: "",
        limitations: "",
        precision: 2,
        uncertainty: "se",
        stars: true,
        preset: "ej_zh",
      },
      models: [{ id: "m1", path: "m1.json", label: "历史模型", role: "main", sha256: "b".repeat(64), bytes: 10 }],
      files: [],
      notice: "",
    }
    const restored = reportDraft("ws1", baseDelivery, candidates, saved)
    expect(restored.options).toMatchObject({
      title: "历史标题",
      preset: "ej_zh",
      uncertainty: "se",
      precision: 2,
      stars: true,
    })
  })

  test("EvidenceMatrixPanel 导出表单初始值继承全局 journal 偏好", () => {
    setPrefs({ journal: { preset: "qje", uncertainty: "ci", precision: 4, stars: false } })
    const html = renderToStaticMarkup(createElement(EvidenceMatrixPanel, { workspaceId: "ws1", deliveries: [] }))
    expect(html).toContain('<option value="qje" selected="">QJE</option>')
    expect(html).toContain('<option value="ci" selected="">置信区间</option>')
    expect(html).toContain('value="4"')
  })
})

describe("ModelsSettings & ProviderLogos 真矢量品牌 Logo 与 18 家精选平铺契约", () => {
  test("18 家精选厂商均具备离线矢量 Logo，Agnes 排在 DeepSeek 后第 2 位，冷门三方不入精选，模型名可兜底推断厂商", () => {
    expect(CURATED_PROVIDER_IDS.length).toBe(18)
    expect(CURATED_PROVIDER_IDS[0]).toBe("deepseek")
    expect(CURATED_PROVIDER_IDS[1]).toBe("agnes")
    for (const id of CURATED_PROVIDER_IDS) {
      expect(isCuratedProvider(id)).toBe(true)
      expect(hasProviderLogo(id)).toBe(true)
    }
    for (const niche of ["infiniai", "ppio", "qiniu", "tencent-tokenhub", "spark", "sensenova"]) {
      expect(isCuratedProvider(niche)).toBe(false)
    }
    expect(inferProviderFromModel("deepseek-flash")).toBe("deepseek")
    expect(inferProviderFromModel("agnes-3.0-flash")).toBe("agnes")
    expect(inferProviderFromModel("claude-sonnet-4-5")).toBe("anthropic")
    expect(inferProviderFromModel("gpt-4o")).toBe("openai")
    expect(inferProviderFromModel("gemini-2.5-flash")).toBe("gemini")
    expect(inferProviderFromModel("grok-3")).toBe("xai")
    expect(inferProviderFromModel("qwen-plus")).toBe("qwen")
    expect(inferProviderFromModel("step-2-16k")).toBe("stepfun")
    expect(inferProviderFromModel("mimo-v2-flash")).toBe("mimo")
    expect(inferProviderFromModel("hunyuan-turbos-latest")).toBe("hunyuan")
  })

  test("ModelsTab 已配置时默认折叠未配置厂商与默认模型列表，未配置时默认展开精选厂商且过滤冷门三方", () => {
    const viewWithNiche = sampleView({
      providers: [
        ...sampleView().providers,
        { id: "infiniai", name: "无问芯穹（Infini-AI）", category: "aggregator", status: "untested", builtin: true, notes: "", regions: [{ id: "cn", label: "国内", baseURL: "https://cloud.infini-ai.com/maas/v1" }], defaultModel: "deepseek-r1", configured: false, source: null },
        { id: "ppio", name: "派欧云（PPIO）", category: "aggregator", status: "untested", builtin: true, notes: "", regions: [{ id: "cn", label: "国内", baseURL: "https://api.ppio.com/openai/v1" }], defaultModel: "deepseek/deepseek-r1", configured: false, source: null },
      ],
    })
    const html = renderToStaticMarkup(createElement(ModelsTab, { view: viewWithNiche, onUpdate: () => {} }))
    expect(html).toContain("2 个可用供应商")
    expect(html).toContain('data-provider-logo="deepseek"')
    expect(html).toContain('data-provider-logo="moonshot"')
    expect(html).toContain("当前使用")
    expect(html).toContain("已配置")
    expect(html).toContain("更多模型提供商")
    expect(html).toContain("4 家未配置")
    expect(html).not.toContain("无问芯穹")
    expect(html).not.toContain("派欧云")
    expect(html).toContain("选择默认模型")
    expect(html).toContain("DeepSeek Chat")
    expect(html).toContain('aria-label="模型提供商"')
    expect(html).toContain('aria-label="可用模型"')
    expect(html).toContain("编辑 DeepSeek")
    expect(html).toContain("断开 Kimi（月之暗面）")
    expect(FORBIDDEN_TERMS_RE.test(html)).toBe(false)

    // 未配置任何厂商时默认展开精选厂商与搜索/分类
    const unconfiguredView = {
      ...viewWithNiche,
      providers: viewWithNiche.providers.map((p) => ({ ...p, configured: false, source: null })),
    }
    const emptyHtml = renderToStaticMarkup(createElement(ModelsTab, { view: unconfiguredView, onUpdate: () => {} }))
    expect(emptyHtml).toContain('data-provider-logo="openai"')
    expect(emptyHtml).toContain('data-provider-logo="openrouter"')
    expect(emptyHtml).toContain('aria-label="搜索厂商"')
    expect(emptyHtml).toContain('aria-label="厂商分类"')
    expect(emptyHtml).toContain("配置 OpenAI")
    expect(emptyHtml).not.toContain("无问芯穹")
    expect(emptyHtml).not.toContain("派欧云")
  })

  test("InlineAddProviderPanel 支持 customOnly 自定义模型 API 模式与无障碍契约", () => {
    const html = renderToStaticMarkup(
      createElement(InlineAddProviderPanel, {
        customOnly: true,
        view: sampleView(),
        onUpdate: () => {},
        onSelectBuiltin: () => {},
        onCreatedCustom: () => {},
        onCancel: () => {},
      }),
    )
    expect(html).toContain('aria-label="添加模型提供商"')
    expect(html).toContain('aria-label="收起添加提供商"')
    expect(html).toContain("自定义模型 API")
    expect(html).toContain("接入名称")
    expect(FORBIDDEN_TERMS_RE.test(html)).toBe(false)
  })
})
