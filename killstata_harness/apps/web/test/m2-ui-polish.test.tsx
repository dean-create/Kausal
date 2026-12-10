import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Delivery, Interaction, ReportRecord } from "../../../packages/contract/src"
import { api, type SettingsView } from "../src/api"
import { InteractionCard } from "../src/components/Interaction"
import { CrossCheckBadge, StepGroup } from "../src/components/Items"
import { AGNES_CONSOLE_URL, AgnesFreeGuideBanner, AgnesFreeGuideModal } from "../src/components/FreeTrialGuide"
import { ModelsTab } from "../src/components/ModelsSettings"
import { InlineProviderEditor, resolveSafeProviderKeyURL } from "../src/components/ProvidersSettings"
import { ReportExport, ReportLinks } from "../src/components/ReportExport"
import * as prefsMod from "../src/prefs"
import * as storeMod from "../src/store"

const restores: (() => void)[] = []

afterEach(() => {
  for (const r of restores.splice(0)) r()
})

function mockLang(language: prefsMod.Language, steps: prefsMod.Steps = "standard") {
  const spy = spyOn(prefsMod, "usePrefs").mockImplementation((pick: any) =>
    pick({ ...prefsMod.DEFAULTS, language, steps }),
  )
  restores.push(() => spy.mockRestore())
}

function mockStore(patch: Record<string, unknown> = {}) {
  const state = {
    workspaceId: "ws-1",
    threadId: "thread-1",
    deliveries: [] as Delivery[],
    results: [] as any[],
    compare: [] as string[],
    items: [] as any[],
    readOnlyDemo: false,
    focusStep: undefined,
    ...patch,
  }
  const spy = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(state))
  restores.push(() => spy.mockRestore())
  return state
}

function renderStateful<T>(renderFn: () => T): {
  draw: () => string
  tree: () => any
  cleanup: () => void
} {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: any[] = []
  let cursor = 0
  let idSeq = 0
  const dispatcher = {
    useId() {
      const i = cursor++
      return (cells[i] ??= `:m2-${++idSeq}:`)
    },
    useState(init: any) {
      const i = cursor++
      if (!(i in cells)) cells[i] = { value: typeof init === "function" ? init() : init }
      return [cells[i].value, (v: any) => { cells[i].value = typeof v === "function" ? v(cells[i].value) : v }]
    },
    useRef(init: any) {
      const i = cursor++
      return (cells[i] ??= { value: { current: init } }).value
    },
    useEffect() {
      cursor++
    },
    useSyncExternalStore(_sub: any, snap: any) {
      cursor++
      return snap()
    },
  }
  const tree = () => {
    cursor = 0
    idSeq = 0
    const prevH = internal.H
    internal.H = dispatcher
    try {
      return renderFn()
    } finally {
      internal.H = prevH
    }
  }
  return {
    tree,
    draw: () => renderToStaticMarkup(tree() as any),
    cleanup: () => {
      cells.length = 0
    },
  }
}

function collectNodes(node: any): any[] {
  if (Array.isArray(node)) return node.flatMap(collectNodes)
  if (!node || typeof node !== "object") return []
  const kids = node.props && "children" in node.props ? collectNodes(node.props.children) : []
  return [node, ...kids]
}

describe("M2 UI polish", () => {
  test("api.stataDoUrl builds encoded delivery stata.do path", () => {
    expect(api.stataDoUrl("ws-1", "del-1")).toBe("/api/workspaces/ws-1/deliveries/del-1/stata.do")
    expect(api.stataDoUrl("ws/a", "del?b")).toBe("/api/workspaces/ws%2Fa/deliveries/del%3Fb/stata.do")
  })

  test("CrossCheckBadge toggles inspectable tooltip with oracleId, checkedAt, and sanitized note", () => {
    mockLang("zh")
    const checkedAt = 1700000123456
    const delivery: Pick<Delivery, "verification" | "verificationSummary"> = {
      verification: "verified",
      verificationSummary: {
        oracleId: "builtin-did2s-v1",
        status: "matched",
        checkedAt,
        note: '<script>alert(1)</script> /Users/alice/.killstata-harness/workspaces/9fc2443f-cbd8-4411-b4ae-1cc41b7c882e/outputs/res.json',
      },
    }

    const r = renderStateful(() => CrossCheckBadge({ delivery }))
    const initialHtml = r.draw()
    expect(initialHtml).toContain("跨库独立复算一致")
    expect(initialHtml).toContain('aria-expanded="false"')
    expect(initialHtml).toContain('data-oracle-id="builtin-did2s-v1"')
    expect(initialHtml).toContain(`data-checked-at="${checkedAt}"`)
    expect(initialHtml).not.toContain('role="tooltip"')
    expect(initialHtml).not.toContain("data-cross-check-detail")

    const btn = collectNodes(r.tree()).find((n) => n.type === "button")
    expect(btn).toBeDefined()
    btn.props.onClick()

    const openedHtml = r.draw()
    const d = new Date(checkedAt)
    const pad = (n: number) => String(n).padStart(2, "0")
    const expectedDate = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    const expectedTime = `${pad(d.getHours())}:${pad(d.getMinutes())}`
    expect(openedHtml).toContain('aria-expanded="true"')
    expect(openedHtml).toContain('role="tooltip"')
    expect(openedHtml).toContain("data-cross-check-detail")
    expect(openedHtml).toContain("builtin-did2s-v1")
    expect(openedHtml).toContain(expectedDate)
    expect(openedHtml).toContain(expectedTime)
    expect(openedHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")
    expect(openedHtml).toContain("输出目录/res.json")
    expect(openedHtml).not.toContain("<script>")
    expect(openedHtml).not.toContain("/Users/alice/.killstata-harness")

    const btnOpen = collectNodes(r.tree()).find((n) => n.type === "button")
    btnOpen.props.onClick()
    const closedHtml = r.draw()
    expect(closedHtml).toContain('aria-expanded="false"')
    expect(closedHtml).not.toContain('role="tooltip"')
    r.cleanup()
  })

  test("CrossCheckBadge scrubs non-workspace host paths in both note and oracleId while keeping workspace paths tidy", () => {
    mockLang("zh")
    const delivery: Pick<Delivery, "verification" | "verificationSummary"> = {
      verification: "verified",
      verificationSummary: {
        oracleId: "/Users/secret/oracle_bin",
        status: "matched",
        checkedAt: 1700000123456,
        note: [
          "workspace=/Users/alice/.kausal/workspaces/9fc2443f-cbd8-4411-b4ae-1cc41b7c882e/outputs/res.json",
          "posix1=/Users/secret/raw.csv",
          "posix2=/home/alice/data.csv",
          "posix3=/tmp/scratch.json",
          "posix4=/var/folders/ab/out.json",
          "posix5=/private/tmp/check.py",
          "win1=C:\\Users\\alice\\file.csv",
          "win2=D:/work/panel.dta",
        ].join(" "),
      },
    }

    const r = renderStateful(() => CrossCheckBadge({ delivery }))
    const closedHtml = r.draw()
    expect(closedHtml).not.toContain("/Users/secret")
    expect(closedHtml).not.toContain("/home/alice")
    expect(closedHtml).not.toContain("/tmp/scratch")
    expect(closedHtml).not.toContain("/var/folders")
    expect(closedHtml).not.toContain("/private/tmp")
    expect(closedHtml).not.toContain("C:\\Users\\alice")
    expect(closedHtml).not.toContain("D:/work")
    expect(closedHtml).toContain('data-oracle-id="&lt;path&gt;"')
    expect(closedHtml).toContain("输出目录/res.json")

    const btn = collectNodes(r.tree()).find((n) => n.type === "button")
    btn.props.onClick()
    const openedHtml = r.draw()
    expect(openedHtml).toContain('role="tooltip"')
    expect(openedHtml).toContain("输出目录/res.json")
    expect(openedHtml).not.toContain("/Users/secret")
    expect(openedHtml).not.toContain("/home/alice")
    expect(openedHtml).not.toContain("/tmp/scratch")
    expect(openedHtml).not.toContain("/var/folders")
    expect(openedHtml).not.toContain("/private/tmp")
    expect(openedHtml).not.toContain("C:\\Users\\alice")
    expect(openedHtml).not.toContain("D:/work")
    expect(openedHtml).toContain("posix1=&lt;path&gt;")
    expect(openedHtml).toContain("win1=&lt;path&gt;")
    r.cleanup()

    const winOracle: Pick<Delivery, "verification" | "verificationSummary"> = {
      verification: "verified",
      verificationSummary: {
        oracleId: "C:\\Users\\alice\\oracle.exe",
        status: "matched",
        checkedAt: 1700000123456,
        note: "ok",
      },
    }
    const rWin = renderStateful(() => CrossCheckBadge({ delivery: winOracle }))
    const winBtn = collectNodes(rWin.tree()).find((n) => n.type === "button")
    winBtn.props.onClick()
    const winHtml = rWin.draw()
    expect(winHtml).toContain('data-oracle-id="&lt;path&gt;"')
    expect(winHtml).not.toContain("C:\\Users\\alice")
    rWin.cleanup()
  })

  test("Items StepGroup maps research_packages success and failure labels cleanly", () => {
    mockLang("zh", "detailed")
    mockStore()
    const okHtml = renderToStaticMarkup(
      createElement(StepGroup, {
        live: false,
        items: [{ id: "pkg-1", type: "dynamicToolCall", tool: "research_packages", success: true }],
      }),
    )
    expect(okHtml).toContain("Python 扩展包")

    const failHtml = renderToStaticMarkup(
      createElement(StepGroup, {
        live: false,
        items: [{ id: "pkg-2", type: "dynamicToolCall", tool: "research_packages", success: false }],
      }),
    )
    expect(failHtml).toContain("Python 扩展包安装未完成")
  })

  test("ProvidersSettings enables test & save without API key for keyless providers while keeping keyed providers strict", () => {
    const view: SettingsView = {
      provider: "deepseek",
      model: "deepseek-chat",
      region: "cn",
      providers: [
        {
          id: "ollama",
          name: "Ollama (本地模型)",
          category: "official",
          status: "untested",
          builtin: true,
          notes: "本机运行，无需 API 密钥",
          regions: [{ id: "local", label: "本机默认", baseURL: "http://127.0.0.1:11434/v1" }],
          defaultModel: "qwen2.5:7b",
          configured: false,
          requiresApiKey: false,
          source: null,
        },
        {
          id: "deepseek",
          name: "DeepSeek",
          category: "official",
          status: "untested",
          builtin: true,
          notes: "",
          regions: [{ id: "cn", label: "官方", baseURL: "https://api.deepseek.com/v1" }],
          defaultModel: "deepseek-chat",
          configured: false,
          requiresApiKey: true,
          source: null,
        },
      ],
    }

    const ollamaRender = renderStateful(() =>
      InlineProviderEditor({ providerId: "ollama", view, onUpdate: () => {} }),
    )
    const ollamaTree = ollamaRender.tree()
    const ollamaHtml = renderToStaticMarkup(ollamaTree)
    expect(ollamaHtml).toContain("API 密钥（可选）")
    expect(ollamaHtml).toContain("本地运行无需密钥（可留空）")

    const ollamaButtons = collectNodes(ollamaTree).filter((n) => n.type === "button")
    const ollamaTestBtn = ollamaButtons.find((b) => String(b.props.children).includes("测试连接"))
    const ollamaSaveBtn = ollamaButtons.find((b) => String(b.props.children).includes("保存设置"))
    expect(ollamaTestBtn?.props.disabled).toBe(false)
    expect(ollamaSaveBtn?.props.disabled).toBe(false)
    ollamaRender.cleanup()

    const deepseekRender = renderStateful(() =>
      InlineProviderEditor({ providerId: "deepseek", view, onUpdate: () => {} }),
    )
    const deepseekTree = deepseekRender.tree()
    const deepseekHtml = renderToStaticMarkup(deepseekTree)
    expect(deepseekHtml).toContain("粘贴 API 密钥")
    expect(deepseekHtml).not.toContain("本地运行无需密钥（可留空）")

    const deepseekButtons = collectNodes(deepseekTree).filter((n) => n.type === "button")
    const deepseekTestBtn = deepseekButtons.find((b) => String(b.props.children).includes("测试连接"))
    const deepseekSaveBtn = deepseekButtons.find((b) => String(b.props.children).includes("保存设置"))
    expect(deepseekTestBtn?.props.disabled).toBe(true)
    expect(deepseekSaveBtn?.props.disabled).toBe(true)
    deepseekRender.cleanup()
  })

  test("InlineProviderEditor renders official console link per region, Ollama download link, and rejects non-https URLs", () => {
    const view: SettingsView = {
      provider: "qwen",
      model: "qwen-plus",
      region: "intl",
      providers: [
        {
          id: "deepseek",
          name: "深度求索（DeepSeek）",
          category: "official",
          status: "tested",
          builtin: true,
          apiKeyURL: "https://platform.deepseek.com/api_keys",
          notes: "",
          regions: [{ id: "default", label: "官方", baseURL: "https://api.deepseek.com/v1" }],
          defaultModel: "deepseek-chat",
          configured: false,
          requiresApiKey: true,
          source: null,
        },
        {
          id: "qwen",
          name: "阿里云百炼（Qwen）",
          category: "official",
          status: "untested",
          builtin: true,
          apiKeyURL: "https://bailian.console.aliyun.com/?tab=model#/api-key",
          notes: "",
          regions: [
            { id: "cn", label: "国内（北京）", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKeyURL: "https://bailian.console.aliyun.com/?tab=model#/api-key" },
            { id: "intl", label: "国际（新加坡）", baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", apiKeyURL: "https://modelstudio.console.alibabacloud.com/?tab=model#/api-key" },
          ],
          defaultModel: "qwen-plus",
          configured: false,
          requiresApiKey: true,
          source: null,
        },
        {
          id: "ollama",
          name: "Ollama",
          category: "official",
          status: "untested",
          builtin: true,
          apiKeyURL: "https://ollama.com/download",
          notes: "",
          regions: [{ id: "local", label: "本机默认", baseURL: "http://127.0.0.1:11434/v1" }],
          defaultModel: "qwen2.5:7b",
          configured: false,
          requiresApiKey: false,
          source: null,
        },
        {
          id: "custom-proxy",
          name: "自定义代理",
          category: "custom",
          status: "untested",
          builtin: false,
          notes: "",
          regions: [{ id: "default", label: "默认", baseURL: "https://proxy.example.com/v1" }],
          defaultModel: "demo",
          configured: false,
          requiresApiKey: true,
          source: null,
        },
      ],
    }

    const ds = renderStateful(() => InlineProviderEditor({ providerId: "deepseek", view, onUpdate: () => {} }))
    const dsHtml = renderToStaticMarkup(ds.tree())
    expect(dsHtml).toContain("https://platform.deepseek.com/api_keys")
    expect(dsHtml).toContain("获取密钥")
    expect(dsHtml).toContain('target="_blank"')
    expect(dsHtml).toContain('rel="noopener noreferrer"')
    ds.cleanup()

    const qwen = renderStateful(() => InlineProviderEditor({ providerId: "qwen", view, onUpdate: () => {} }))
    const qwenHtml = renderToStaticMarkup(qwen.tree())
    expect(qwenHtml).toContain("https://modelstudio.console.alibabacloud.com/?tab=model#/api-key")
    qwen.cleanup()

    const ol = renderStateful(() => InlineProviderEditor({ providerId: "ollama", view, onUpdate: () => {} }))
    const olHtml = renderToStaticMarkup(ol.tree())
    expect(olHtml).toContain("https://ollama.com/download")
    expect(olHtml).toContain("下载 Ollama")
    ol.cleanup()

    const custom = renderStateful(() => InlineProviderEditor({ providerId: "custom-proxy", view, onUpdate: () => {} }))
    const customHtml = renderToStaticMarkup(custom.tree())
    expect(customHtml).not.toContain("获取密钥")
    expect(customHtml).not.toContain("下载 Ollama")
    custom.cleanup()

    // 安全校验：必须拒绝 javascript: 与非 https 链接
    expect(resolveSafeProviderKeyURL({ apiKeyURL: "javascript:alert(1)", regions: [] }, "default")).toBeUndefined()
    expect(resolveSafeProviderKeyURL({ apiKeyURL: "http://example.com/key", regions: [] }, "default")).toBeUndefined()
    expect(resolveSafeProviderKeyURL({ apiKeyURL: "not-a-url", regions: [] }, "default")).toBeUndefined()
  })

  test("AgnesFreeGuideModal & AgnesFreeGuideBanner render 3-step onboarding and ModelsTab hides banner once configured", () => {
    const modalHtml = renderToStaticMarkup(
      createElement(AgnesFreeGuideModal, { open: true, onClose: () => {}, onGoConfigure: () => {} }),
    )
    expect(modalHtml).toContain("免费试用指南（Agnes AI）")
    expect(modalHtml).toContain(AGNES_CONSOLE_URL)
    expect(modalHtml).toContain('target="_blank"')
    expect(modalHtml).toContain('rel="noopener noreferrer"')
    expect(modalHtml).toContain("去填入密钥")

    const closedModalHtml = renderToStaticMarkup(
      createElement(AgnesFreeGuideModal, { open: false, onClose: () => {}, onGoConfigure: () => {} }),
    )
    expect(closedModalHtml).toBe("")

    const bannerHtml = renderToStaticMarkup(
      createElement(AgnesFreeGuideBanner, { onGoConfigure: () => {}, onDismiss: () => {} }),
    )
    expect(bannerHtml).toContain("免费体验：Agnes AI（无需充值）")
    expect(bannerHtml).toContain(AGNES_CONSOLE_URL)
    expect(bannerHtml).toContain("去填入密钥")

    const baseProviders: SettingsView["providers"] = [
      {
        id: "deepseek",
        name: "深度求索（DeepSeek）",
        category: "official",
        status: "tested",
        builtin: true,
        apiKeyURL: "https://platform.deepseek.com/api_keys",
        notes: "",
        regions: [{ id: "default", label: "官方", baseURL: "https://api.deepseek.com/v1" }],
        defaultModel: "deepseek-flash",
        configured: false,
        requiresApiKey: true,
        source: null,
      },
      {
        id: "agnes",
        name: "Agnes AI",
        category: "official",
        status: "tested",
        builtin: true,
        apiKeyURL: AGNES_CONSOLE_URL,
        notes: "",
        regions: [{ id: "default", label: "官方", baseURL: "https://apihub.agnes-ai.com/v1", apiKeyURL: AGNES_CONSOLE_URL }],
        defaultModel: "agnes-3.0-flash",
        configured: false,
        requiresApiKey: true,
        source: null,
      },
    ]

    const unconfiguredHtml = renderToStaticMarkup(
      createElement(ModelsTab, {
        view: { provider: "deepseek", model: "deepseek-flash", region: "default", providers: baseProviders },
        onUpdate: () => {},
      }),
    )
    expect(unconfiguredHtml).toContain("免费体验：Agnes AI（无需充值）")

    const configuredHtml = renderToStaticMarkup(
      createElement(ModelsTab, {
        view: {
          provider: "deepseek",
          model: "deepseek-flash",
          region: "default",
          providers: baseProviders.map((p) => (p.id === "deepseek" ? { ...p, configured: true, source: "file" as const } : p)),
        },
        onUpdate: () => {},
      }),
    )
    expect(configuredHtml).not.toContain("免费体验：Agnes AI（无需充值）")
  })

  test("ReportLinks & ReportExport render Stata (.do) link with unexecuted disclaimer when delivery exists", async () => {
    const delivery = {
      id: "del-42",
      threadId: "thread-1",
      title: "主回归",
      summary: "双向固定效应",
      createdAt: 1700000000000,
      files: [{ path: "model.json", size: 120, sha256: "a".repeat(64), role: "result" }],
      verification: "unverified",
      provenance: "script_reproduced",
      entrypoint: "run.py",
      reproduction: {
        status: "reproduced",
        reason: "一致",
        files: [{ path: "model.json", result: "match" }],
        note: "note",
      },
      inputs: [{ path: "panel.csv", size: 100, sha256: "b".repeat(64) }],
      environment: {},
    } as Delivery

    const report: ReportRecord = {
      schema: "killstata_report",
      version: 1,
      id: "rep-42",
      workspaceId: "ws-1",
      deliveryId: "del-42",
      threadId: "thread-1",
      createdAt: 1700000001000,
      rendererFingerprint: "c".repeat(64),
      options: { title: "表 1", interpretation: "", limitations: "", precision: 3, uncertainty: "se", stars: true },
      models: [{ id: "m1", path: "model.json", label: "(1)", role: "main", sha256: "a".repeat(64), bytes: 120 }],
      files: [{ path: "table.docx", sha256: "d".repeat(64), bytes: 100 }],
      notice: "notice",
    }

    const withDeliveryHtml = renderToStaticMarkup(
      createElement(ReportLinks, { workspaceId: "ws-1", report, delivery }),
    )
    expect(withDeliveryHtml).toContain('href="/api/workspaces/ws-1/deliveries/del-42/stata.do"')
    expect(withDeliveryHtml).toContain('title="随附参考脚本，未在 Stata 中运行"')
    expect(withDeliveryHtml).toContain("Stata (.do)")

    const withoutDeliveryHtml = renderToStaticMarkup(
      createElement(ReportLinks, { workspaceId: "ws-1", report }),
    )
    expect(withoutDeliveryHtml).not.toContain("stata.do")

    const origCandidates = api.reportModelCandidates
    const origReports = api.reports
    const prevWin = (globalThis as any).window
    ;(globalThis as any).window = { location: { search: "" } }
    restores.push(() => {
      api.reportModelCandidates = origCandidates
      api.reports = origReports
      ;(globalThis as any).window = prevWin
    })
    const s1 = spyOn(storeMod, "isCurrentReportListScope").mockReturnValue(true)
    const s2 = spyOn(storeMod, "isCurrentReportListGeneration").mockReturnValue(true)
    const s3 = spyOn(storeMod, "useReportListGenerations").mockReturnValue({ epoch: 1, byThread: {} })
    restores.push(() => s1.mockRestore(), () => s2.mockRestore(), () => s3.mockRestore())

    api.reportModelCandidates = () => Promise.resolve([{ path: "model.json", label: "(1)", role: "main" }])
    api.reports = () => Promise.resolve([])

    const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const cells: any[] = []
    const effects = new Map<number, any>()
    let cursor = 0
    const dispatcher = {
      useState(init: any) {
        const i = cursor++
        if (!(i in cells)) cells[i] = { value: typeof init === "function" ? init() : init }
        return [cells[i].value, (v: any) => { cells[i].value = typeof v === "function" ? v(cells[i].value) : v }]
      },
      useRef(init: any) {
        const i = cursor++
        return (cells[i] ??= { value: { current: init } }).value
      },
      useEffect(effect: any, deps: any[]) {
        const i = cursor++
        const old = cells[i]
        if (!old || deps.length !== old.deps.length || deps.some((v, n) => !Object.is(v, old.deps[n]))) {
          effects.set(i, { i, effect, deps })
        }
      },
      useSyncExternalStore(_sub: any, snap: any) {
        cursor++
        return snap()
      },
    }
    const drawExport = () => {
      cursor = 0
      const prevH = internal.H
      internal.H = dispatcher
      let tree: any
      try { tree = ReportExport({ workspaceId: "ws-1", delivery }) } finally { internal.H = prevH }
      for (const next of effects.values()) {
        cells[next.i]?.cleanup?.()
        cells[next.i] = { deps: next.deps, cleanup: next.effect() }
      }
      effects.clear()
      return tree
    }
    try {
      drawExport()
      await Bun.sleep(10)
      const exportHtml = renderToStaticMarkup(drawExport())
      expect(exportHtml).toContain("生成论文表图")
      expect(exportHtml).toContain('href="/api/workspaces/ws-1/deliveries/del-42/stata.do"')
      expect(exportHtml).toContain("Stata (.do)")
    } finally {
      for (const cell of cells) cell?.cleanup?.()
    }
  })

  test("InteractionCard omits free-text input when q.isOther === false and preserves it when true", () => {
    mockStore()
    const baseInteraction = (isOther: boolean): Interaction => ({
      id: "int-1",
      threadId: "thread-1",
      turnId: "turn-1",
      kind: "question",
      questions: [
        {
          id: "approve_packages",
          header: "安装 Python 扩展包",
          question: "是否批准安装？",
          isOther,
          options: [
            { label: "批准安装", description: "安装到隔离目录" },
            { label: "拒绝安装", description: "取消安装" },
          ],
        },
      ],
    })

    const binaryHtml = renderToStaticMarkup(
      createElement(InteractionCard, { i: baseInteraction(false), keyboard: false }),
    )
    expect(binaryHtml).toContain("批准安装")
    expect(binaryHtml).toContain("拒绝安装")
    expect(binaryHtml).not.toContain('aria-label="其他回答"')

    const openHtml = renderToStaticMarkup(
      createElement(InteractionCard, { i: baseInteraction(true), keyboard: false }),
    )
    expect(openHtml).toContain('aria-label="其他回答"')
  })
})
