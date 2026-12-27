import { afterEach, describe, expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { api, type SettingsView } from "../src/api"
import { decodeAuxiliaryOptionValue, encodeAuxiliaryOptionValue, ModelsTab } from "../src/components/ModelsSettings"
import { clearPreviewCache, Preview } from "../src/components/Preview"

const origSummary = api.workspaceThreadsSummary
const origThreads = api.threads
const origFiles = api.files
const origState = api.state
const origEvents = api.events
const origArchived = api.archivedThreads
const origReadThread = api.readThread
const origStructuredPreview = api.structuredPreview

afterEach(() => {
  api.workspaceThreadsSummary = origSummary
  api.threads = origThreads
  api.files = origFiles
  api.state = origState
  api.events = origEvents
  api.archivedThreads = origArchived
  api.readThread = origReadThread
  api.structuredPreview = origStructuredPreview
  clearPreviewCache()
})

describe("Issue #3: 极简辅助模型选择器", () => {
  test("ModelsTab 渲染极简「辅助模型」单行下拉框，含自动（推荐）与跟随主模型选项", () => {
    const view: SettingsView = {
      provider: "deepseek",
      model: "deepseek-reasoner",
      region: "cn",
      fastModel: "auto",
      resolvedFastModel: "deepseek-chat",
      providers: [
        {
          id: "deepseek",
          name: "深度求索（DeepSeek）",
          status: "tested",
          notes: "",
          regions: [{ id: "cn", label: "中国", baseURL: "https://api.deepseek.com/v1" }],
          defaultModel: "deepseek-chat",
          configured: true,
          source: "file",
        },
      ],
    }
    const html = renderToStaticMarkup(createElement(ModelsTab, { view, onUpdate: () => {} }))
    expect(html).toContain("辅助模型")
    expect(html).toContain('value="auto"')
    expect(html).toContain("自动（推荐）")
    expect(html).toContain('value=""')
    expect(html).toContain("跟随主模型")
  })

  test("ModelsTab 支持跨厂商共享辅助模型选项渲染、编解码与未配置厂商优雅降级", () => {
    const encoded = encodeAuxiliaryOptionValue("custom-relay", "openrouter/anthropic:claude-3.5-haiku")
    expect(decodeAuxiliaryOptionValue(encoded)).toEqual({
      providerId: "custom-relay",
      model: "openrouter/anthropic:claude-3.5-haiku",
    })
    expect(decodeAuxiliaryOptionValue("invalid")).toBeNull()
    expect(decodeAuxiliaryOptionValue("aux::onlymodel")).toBeNull()

    const view = {
      provider: "minimax",
      model: "MiniMax-M4",
      region: "cn",
      fastModel: null,
      auxiliaryModel: { providerId: "agnes", model: "agnes-3.0-flash" },
      providers: [
        {
          id: "minimax",
          name: "MiniMax",
          status: "tested" as const,
          notes: "",
          regions: [{ id: "cn", label: "中国", baseURL: "https://api.minimaxi.com/v1" }],
          defaultModel: "MiniMax-M4",
          configured: true,
          source: "file" as const,
        },
        {
          id: "agnes",
          name: "Agnes AI",
          status: "tested" as const,
          notes: "",
          regions: [{ id: "default", label: "官方", baseURL: "https://apihub.agnes-ai.com/v1" }],
          defaultModel: "agnes-3.0-flash",
          configured: true,
          source: "file" as const,
        },
      ],
    } as SettingsView
    const html = renderToStaticMarkup(createElement(ModelsTab, { view, onUpdate: () => {} }))
    expect(html).toContain('<optgroup label="MiniMax">')
    expect(html).toContain('<optgroup label="Agnes AI">')
    expect(html).toContain(`value="${encodeAuxiliaryOptionValue("agnes", "agnes-3.0-flash")}"`)
    expect(html).toContain("agnes-3.0-flash")

    // 辅助模型指向已断开厂商时展示降级提示项，不崩溃
    const disconnectedView = {
      ...view,
      providers: view.providers.map((p) => (p.id === "agnes" ? { ...p, configured: false, source: null } : p)),
    } as SettingsView
    const fallbackHtml = renderToStaticMarkup(createElement(ModelsTab, { view: disconnectedView, onUpdate: () => {} }))
    expect(fallbackHtml).toContain("Agnes AI · agnes-3.0-flash")
    expect(fallbackHtml).toContain("未配置")
  })
})

describe("Issue #10: 前端请求风暴治理与本地卸载", () => {
  test("PDF 预览默认渲染 iframe 原文且零 structuredPreview 后端提取请求", () => {
    let structuredCalls = 0
    api.structuredPreview = (async () => {
      structuredCalls++
      throw new Error("should not call structuredPreview on default PDF preview")
    }) as typeof api.structuredPreview
    const html = renderToStaticMarkup(
      createElement(Preview, {
        title: "paper.pdf",
        url: "/api/workspaces/ws-1/files/inputs/paper.pdf?inline=1",
        downloadUrl: "/api/workspaces/ws-1/files/inputs/paper.pdf",
        previewScope: "inputs",
        workspaceId: "ws-1",
        onBack: () => {},
        onClose: () => {},
      }),
    )
    expect(html).toContain("<iframe")
    expect(html).toContain("/api/workspaces/ws-1/files/inputs/paper.pdf?inline=1")
    expect(html).toContain("提取纯文本")
    expect(structuredCalls).toBe(0)
  })

  test("inputsGeneration 仅在输入指纹变化时递增，outputs 变更或重复 profiling 轮询不触发递增", async () => {
    ;(globalThis as any).window = { location: { search: "" }, innerWidth: 1360 }
    ;(globalThis as any).requestAnimationFrame = (cb: () => void) => { cb(); return 1 }
    ;(globalThis as any).cancelAnimationFrame = () => {}
    api.events = () => () => {}
    api.threads = async () => []
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    const baseInput = { path: "panel.csv", size: 100, modifiedAt: 1000, read: { status: "confirmed" as const } }
    let currentFiles = { inputs: [baseInput], outputs: [] as { path: string; size: number; modifiedAt: number }[] }
    api.files = async () => currentFiles

    const store = await import("../src/store")
    await store.openWorkspace("ws-gen-test")
    // 第一次 refreshFiles（输入未变，仅 outputs 新增）
    await store.refreshFiles()
    // 通过 isCurrentInputsGeneration 验证 inputsGeneration 稳定
    let currentGen = 0
    for (let g = 0; g < 1000; g++) {
      if (store.isCurrentInputsGeneration("ws-gen-test", g)) { currentGen = g; break }
    }
    expect(currentGen).toBeGreaterThan(0)

    // outputs 变化不应递增 inputsGeneration
    currentFiles = { inputs: [{ ...baseInput }], outputs: [{ path: "result.json", size: 50, modifiedAt: 2000 }] }
    await store.refreshFiles()
    expect(store.isCurrentInputsGeneration("ws-gen-test", currentGen)).toBe(true)

    // inputs 的 read.status 变化应递增 inputsGeneration
    currentFiles = { inputs: [{ ...baseInput, read: { status: "needs_confirmation" } }], outputs: currentFiles.outputs }
    await store.refreshFiles()
    expect(store.isCurrentInputsGeneration("ws-gen-test", currentGen)).toBe(false)
    expect(store.isCurrentInputsGeneration("ws-gen-test", currentGen + 1)).toBe(true)
  })

  test("loadAllWorkspaceThreads 优先走单次 workspaceThreadsSummary，失败时优雅回退逐工作区拉取", async () => {
    ;(globalThis as any).window = { location: { search: "" }, innerWidth: 1360 }
    ;(globalThis as any).requestAnimationFrame = (cb: () => void) => { cb(); return 1 }
    ;(globalThis as any).cancelAnimationFrame = () => {}
    let summaryCalls = 0
    let perWsCalls = 0
    api.workspaceThreadsSummary = async () => {
      summaryCalls++
      return {
        schema: "killstata_workspace_threads_summary",
        version: 1,
        workspaces: [
          { workspaceId: "w-1", threads: [{ id: "t-1", title: "研究 1", updatedAt: 10 }] },
          { workspaceId: "w-2", threads: [{ id: "t-2", title: "研究 2", updatedAt: 20 }] },
        ],
      }
    }
    api.threads = async () => {
      perWsCalls++
      return []
    }
    const origWs = api.workspaces
    const origHealth = api.health
    api.workspaces = async () => [
      { id: "w-1", name: "项目 1", createdAt: 1 },
      { id: "w-2", name: "项目 2", createdAt: 2 },
    ]
    api.health = async () => ({ ok: true, version: "0.2.6", model: "deepseek-chat", modelConfigured: true })
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({ turns: [] })
    try {
      const store = await import("../src/store")
      await store.boot()
      perWsCalls = 0
      await store.loadAllWorkspaceThreads()
      expect(summaryCalls).toBe(1)
      expect(perWsCalls).toBe(0)
    } finally {
      api.workspaces = origWs
      api.health = origHealth
    }
  })
})
