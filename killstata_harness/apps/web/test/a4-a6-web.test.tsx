import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type {
  EvidenceMatrix,
  FileEntry,
  InputPreviewResponse,
  McpServersResponse,
  SkillsCatalogView,
  WorkspaceInfo,
} from "../../../packages/contract/src"
import { api } from "../src/api"
import { ConventionsSettings } from "../src/components/ConventionsSettings"
import { decodeLocalDelimitedBytes, InputTablePreviewSection } from "../src/components/DataProfile"
import { EvidenceMatrixPanel } from "../src/components/EvidenceMatrixPanel"
import { McpSettings } from "../src/components/McpSettings"
import { SkillsSettings } from "../src/components/SkillsSettings"
import { Thread } from "../src/components/Thread"
import { setPrefs } from "../src/prefs"
import * as storeMod from "../src/store"

const savedApi = { ...api }
const restores: (() => void)[] = []

afterEach(() => {
  Object.assign(api, savedApi)
  for (const r of restores.splice(0)) r()
  setPrefs({ settingsTab: "model", language: "zh" })
})

function mockStore(patch: Record<string, unknown> = {}) {
  const state = {
    workspaces: [] as WorkspaceInfo[],
    workspaceId: "ws-1" as string | undefined,
    threadId: "t-1" as string | undefined,
    turnId: undefined as string | undefined,
    items: [] as any[],
    pending: [] as any[],
    loadingThread: false,
    health: { ok: true, version: "0.2.6", model: "deepseek-chat", modelConfigured: true },
    connected: true,
    stopped: [] as string[],
    results: [] as any[],
    deliveries: [] as any[],
    decisions: {} as Record<string, any[]>,
    plans: {} as Record<string, any>,
    queued: {} as Record<string, any>,
    usage: undefined,
    turnTelemetry: {},
    undelivered: [] as string[],
    focusStep: undefined,
    threads: [],
    threadsByWorkspace: {},
    files: { inputs: [], outputs: [], sourceFiles: [] },
    readOnlyDemo: false,
    settingsOpen: false,
    uploading: [],
    notice: undefined,
    draft: "",
    turnMode: "default",
    pendingImages: [],
    pendingSkills: [],
    pendingMentions: [],
    ...patch,
  }
  const spy = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(state))
  restores.push(() => spy.mockRestore())
  return state
}

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
  return prev.some((v, i) => !Object.is(v, next[i]))
}

function renderStateful<T>(renderFn: () => T) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: any[] = []
  const cleanups: (() => void)[] = []
  let pendingEffects: { idx: number; fn: () => void | (() => void); deps?: unknown[] }[] = []
  let cursor = 0
  let idSeq = 0

  const dispatcher = {
    useId() {
      const i = cursor++
      return (cells[i] ??= `:a46-${++idSeq}:`)
    },
    useState(init: any) {
      const i = cursor++
      if (!(i in cells)) cells[i] = { value: typeof init === "function" ? init() : init }
      return [
        cells[i].value,
        (v: any) => {
          cells[i].value = typeof v === "function" ? v(cells[i].value) : v
        },
      ]
    },
    useRef(init: any) {
      const i = cursor++
      return (cells[i] ??= { value: { current: init } }).value
    },
    useMemo(fn: () => any, deps?: unknown[]) {
      const i = cursor++
      if (!(i in cells) || depsChanged(cells[i].deps, deps)) {
        cells[i] = { value: fn(), deps }
      }
      return cells[i].value
    },
    useCallback(fn: any, deps?: unknown[]) {
      const i = cursor++
      if (!(i in cells) || depsChanged(cells[i].deps, deps)) {
        cells[i] = { value: fn, deps }
      }
      return cells[i].value
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++
      if (!(i in cells) || depsChanged(cells[i].deps, deps)) {
        pendingEffects.push({ idx: i, fn, deps })
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++
      if (!(i in cells) || depsChanged(cells[i].deps, deps)) {
        pendingEffects.push({ idx: i, fn, deps })
      }
    },
    useSyncExternalStore(_sub: any, snap: any) {
      cursor++
      return snap()
    },
  }

  let tree!: T
  const rerender = () => {
    cursor = 0
    pendingEffects = []
    const prev = internal.H
    internal.H = dispatcher
    try {
      tree = renderFn()
    } finally {
      internal.H = prev
    }
    for (const eff of pendingEffects) {
      const prevCleanup = cells[eff.idx]?.cleanup
      if (typeof prevCleanup === "function") prevCleanup()
      const cleanup = eff.fn()
      cells[eff.idx] = { deps: eff.deps, cleanup }
      if (typeof cleanup === "function") cleanups.push(cleanup)
    }
    return tree
  }

  const flush = async () => {
    await new Promise((r) => setTimeout(r, 15))
    return rerender()
  }

  rerender()
  return {
    get tree() {
      return tree
    },
    rerender,
    flush,
    unmount() {
      for (const c of cleanups.splice(0)) {
        try { c() } catch { /* ignore */ }
      }
    },
  }
}

function findElements(node: any, pred: (el: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== "object") return out
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  if (node.props?.children !== undefined) findElements(node.props.children, pred, out)
  return out
}

function textContent(node: any): string {
  if (node == null || typeof node === "boolean") return ""
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(textContent).join("")
  if (typeof node === "object" && node.props?.children !== undefined) return textContent(node.props.children)
  return ""
}

function make409Error(): Error & { status: number; code: string; currentRevision: number } {
  return Object.assign(new Error("内容已被其他窗口更新，请刷新后再保存"), {
    status: 409,
    code: "revision_conflict",
    currentRevision: 9,
  })
}

describe("A4-web: 乐观并发 expectedRevision 与极简 409 冲突提示", () => {
  test("ConventionsSettings 发送 expectedRevision 并在 409 时渲染极简冲突提示与「刷新」按钮", async () => {
    let loadCalls = 0
    let sentExpectedRevision: number | undefined
    api.globalConventions = (async () => {
      loadCalls++
      return { text: loadCalls === 1 ? "旧约定" : "最新约定", maxBytes: 8192, revision: loadCalls === 1 ? 3 : 9 }
    }) as typeof api.globalConventions
    api.saveGlobalConventions = (async (_text: string, expectedRevision?: number) => {
      sentExpectedRevision = expectedRevision
      throw make409Error()
    }) as typeof api.saveGlobalConventions

    const harness = renderStateful(() => ConventionsSettings())
    await harness.flush()

    const saveBtn = findElements(harness.tree, (el) => el.type === "button" && textContent(el).trim() === "保存")[0]
    expect(saveBtn).toBeDefined()
    await saveBtn.props.onClick()
    harness.rerender()

    expect(sentExpectedRevision).toBe(3)
    const fullText = textContent(harness.tree)
    expect(fullText).toContain("内容已在其他窗口更新，请刷新后重试")
    const refreshBtn = findElements(harness.tree, (el) => el.type === "button" && textContent(el).trim() === "刷新")[0]
    expect(refreshBtn).toBeDefined()

    refreshBtn.props.onClick()
    await harness.flush()
    expect(loadCalls).toBe(2)
    expect(textContent(harness.tree)).not.toContain("内容已在其他窗口更新，请刷新后重试")
    harness.unmount()
  })

  test("EvidenceMatrixPanel 发送 expectedRevision 并在 409 时渲染极简冲突提示与「刷新」按钮", async () => {
    let sentExpectedRevision: number | undefined
    let loadCalls = 0
    const matrix: EvidenceMatrix = {
      schema: "killstata_evidence_matrix",
      version: 1,
      revision: 5,
      workspaceId: "ws-1",
      title: "基准回归总表",
      sections: [
        {
          key: "baseline",
          title: "基准回归",
          entries: [
            {
              deliveryId: "d-1",
              modelPath: "outputs/m1.json",
              label: "(1) 基准",
              role: "main",
              provenance: "managed",
            },
          ],
        },
      ],
      updatedAt: 1000,
    }
    api.evidenceMatrix = async () => {
      loadCalls++
      return { ...matrix, revision: loadCalls === 1 ? 5 : 6 }
    }
    api.saveEvidenceMatrix = async (_wsId, body) => {
      sentExpectedRevision = body.expectedRevision
      throw make409Error()
    }

    const harness = renderStateful(() => EvidenceMatrixPanel({ workspaceId: "ws-1", deliveries: [] }))
    await harness.flush()

    const saveBtn = findElements(harness.tree, (el) => el.type === "button" && textContent(el).includes("保存编排"))[0]
    expect(saveBtn).toBeDefined()
    await saveBtn.props.onClick()
    harness.rerender()

    expect(sentExpectedRevision).toBe(5)
    expect(textContent(harness.tree)).toContain("内容已在其他窗口更新，请刷新后重试")
    const refreshBtn = findElements(harness.tree, (el) => el.type === "button" && textContent(el).trim() === "刷新")[0]
    expect(refreshBtn).toBeDefined()
    refreshBtn.props.onClick()
    await harness.flush()
    expect(loadCalls).toBe(2)
    expect(textContent(harness.tree)).not.toContain("内容已在其他窗口更新，请刷新后重试")
    harness.unmount()
  })

  test("SkillsSettings 发送 expectedRevision 并在 409 时渲染极简冲突提示与「刷新」按钮", async () => {
    mockStore({ workspaceId: "ws-1" })
    let sentExpectedRevision: number | undefined
    const catalog: SkillsCatalogView & { revision: number } = {
      schema: "killstata_skills_catalog",
      version: 1,
      revision: 7,
      syncExternalDirs: false,
      workspaceId: "ws-1",
      skills: [
        {
          name: "did-check",
          title: "DID 检验",
          description: "平行趋势检验",
          source: "custom",
          scope: "global",
          globalEnabled: true,
          effectiveEnabled: true,
          workspaceOverride: null,
          editable: true,
          deletable: true,
        },
      ],
    }
    api.skills = (async () => catalog) as typeof api.skills
    api.toggleSkill = (async (_name, body) => {
      sentExpectedRevision = body.expectedRevision
      throw make409Error()
    }) as typeof api.toggleSkill

    const harness = renderStateful(() => SkillsSettings())
    await harness.flush()

    const toggleBtn = findElements(harness.tree, (el) => typeof el.type === "function" && String(el.props?.label ?? "").includes("did-check"))[0]
    expect(toggleBtn).toBeDefined()
    await toggleBtn.props.onToggle()
    harness.rerender()

    expect(sentExpectedRevision).toBe(7)
    expect(textContent(harness.tree)).toContain("内容已在其他窗口更新，请刷新后重试")
    expect(findElements(harness.tree, (el) => el.type === "button" && textContent(el).trim() === "刷新").length).toBeGreaterThan(0)
    harness.unmount()
  })

  test("McpSettings 发送 expectedRevision 并在 409 时渲染极简冲突提示与「刷新」按钮", async () => {
    mockStore({ workspaceId: "ws-1" })
    let sentExpectedRevision: number | undefined
    const resp: McpServersResponse = {
      schema: "killstata_mcp_servers",
      version: 1,
      revision: 4,
      servers: [
        {
          id: "srv-1",
          name: "demo-mcp",
          transport: "stdio",
          enabled: true,
          approvalMode: "writes",
          command: "npx",
          args: ["-y", "demo"],
          status: "idle",
          tools: [],
        },
      ],
    }
    api.mcpServers = async () => resp
    api.updateMcpServer = async (_id, body) => {
      sentExpectedRevision = body.expectedRevision
      throw make409Error()
    }

    const harness = renderStateful(() => McpSettings())
    await harness.flush()

    const toggleBtn = findElements(harness.tree, (el) => typeof el.type === "function" && String(el.props?.label ?? "").includes("demo-mcp"))[0]
    expect(toggleBtn).toBeDefined()
    await toggleBtn.props.onToggle()
    harness.rerender()

    expect(sentExpectedRevision).toBe(4)
    expect(textContent(harness.tree)).toContain("内容已在其他窗口更新，请刷新后重试")
    expect(findElements(harness.tree, (el) => el.type === "button" && textContent(el).trim() === "刷新").length).toBeGreaterThan(0)
    harness.unmount()
  })
})

describe("A6-web: 宽表列分页（>40 列）", () => {
  test("远程预览 totalCols > 40 时传递 colOffset/colLimit 并渲染极简列分页条，<=40 列零噪音", async () => {
    const calls: { colOffset?: number; colLimit?: number }[] = []
    api.previewInput = (async (_wsId, opts: any) => {
      calls.push({ colOffset: opts.colOffset, colLimit: opts.colLimit })
      const colOffset = opts.colOffset ?? 0
      const colLimit = opts.colLimit ?? 40
      const totalCols = 65
      const end = Math.min(colOffset + colLimit, totalCols)
      const columns = Array.from({ length: end - colOffset }, (_, i) => `x_${colOffset + i + 1}`)
      const row: Record<string, unknown> = {}
      for (const c of columns) row[c] = 1
      return {
        schema: "killstata_input_preview",
        version: 1,
        path: "wide.parquet",
        format: "parquet",
        encoding: null,
        labels: "raw",
        hasValueLabels: false,
        duckdbBacked: true,
        totalRows: 10,
        offset: 0,
        limit: 20,
        colOffset,
        colLimit,
        totalCols,
        columns,
        rows: [row],
      } satisfies InputPreviewResponse
    }) as typeof api.previewInput

    const file: FileEntry = { path: "wide.parquet", size: 1024, modifiedAt: 1000 }
    const harness = renderStateful(() =>
      InputTablePreviewSection({
        workspaceId: "ws-1",
        file,
        onReloadProfile: () => {},
        defaultOpen: true,
      }),
    )
    await harness.flush()

    expect(calls[0]).toEqual({ colOffset: 0, colLimit: 40 })
    expect(textContent(harness.tree)).toContain("第 1–40 列 / 共 65 列")
    const nextColsBtn = findElements(harness.tree, (el) => el.type === "button" && textContent(el).trim() === "下一批列")[0]
    expect(nextColsBtn).toBeDefined()
    expect(nextColsBtn.props.disabled).toBe(false)

    nextColsBtn.props.onClick()
    harness.rerender()
    await harness.flush()
    expect(calls[1]).toEqual({ colOffset: 40, colLimit: 40 })
    expect(textContent(harness.tree)).toContain("第 41–65 列 / 共 65 列")
    harness.unmount()

    // <= 40 cols: zero column pager clutter
    api.previewInput = (async () => ({
      schema: "killstata_input_preview",
      version: 1,
      path: "narrow.parquet",
      format: "parquet",
      encoding: null,
      labels: "raw",
      hasValueLabels: false,
      duckdbBacked: false,
      totalRows: 5,
      offset: 0,
      limit: 20,
      colOffset: 0,
      colLimit: 40,
      totalCols: 12,
      columns: ["a", "b"],
      rows: [{ a: 1, b: 2 }],
    })) as typeof api.previewInput

    const narrow = renderStateful(() =>
      InputTablePreviewSection({
        workspaceId: "ws-1",
        file: { path: "narrow.parquet", size: 512, modifiedAt: 1000 },
        onReloadProfile: () => {},
        defaultOpen: true,
      }),
    )
    await narrow.flush()
    expect(textContent(narrow.tree)).not.toContain("下一批列")
    expect(textContent(narrow.tree)).not.toContain("上一批列")
    narrow.unmount()
  })

  test("本地 CSV (>40 列) 客户端切片并支持上一批列/下一批列翻页", async () => {
    const header = Array.from({ length: 50 }, (_, i) => `c${i + 1}`).join(",")
    const row1 = Array.from({ length: 50 }, (_, i) => String(i + 1)).join(",")
    const csvBytes = new TextEncoder().encode(`${header}\n${row1}\n`)
    const origFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response(csvBytes, { status: 200 })) as unknown as typeof fetch
    restores.push(() => { globalThis.fetch = origFetch })

    const harness = renderStateful(() =>
      InputTablePreviewSection({
        workspaceId: "ws-1",
        file: { path: "wide.csv", size: csvBytes.byteLength, modifiedAt: 2000 },
        onReloadProfile: () => {},
        defaultOpen: true,
      }),
    )
    await harness.flush()
    harness.rerender()
    expect(textContent(harness.tree)).toContain("第 1–40 列 / 共 50 列")
    const nextBtn = findElements(harness.tree, (el) => el.type === "button" && textContent(el).trim() === "下一批列")[0]
    expect(nextBtn).toBeDefined()
    nextBtn.props.onClick()
    harness.rerender()
    harness.rerender()
    expect(textContent(harness.tree)).toContain("第 41–50 列 / 共 50 列")
    harness.unmount()
  })

  test("decodeLocalDelimitedBytes 自动识别 UTF-16LE/UTF-16BE BOM，并对非法 UTF-8 字节抛错以触发后端回退", () => {
    // UTF-16LE BOM + "城市,值"
    const s = "城市,值"
    const le = new Uint8Array(2 + s.length * 2)
    le[0] = 0xff
    le[1] = 0xfe
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i)
      le[2 + i * 2] = code & 0xff
      le[2 + i * 2 + 1] = code >> 8
    }
    expect(decodeLocalDelimitedBytes(le, "").text).toBe(s)
    expect(decodeLocalDelimitedBytes(le, "utf-16").encoding).toBe("utf-16le")

    // UTF-16BE BOM + "城市,值"
    const be = new Uint8Array(2 + s.length * 2)
    be[0] = 0xfe
    be[1] = 0xff
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i)
      be[2 + i * 2] = code >> 8
      be[2 + i * 2 + 1] = code & 0xff
    }
    expect(decodeLocalDelimitedBytes(be, "").text).toBe(s)
    expect(decodeLocalDelimitedBytes(be, "utf-16").encoding).toBe("utf-16be")

    // Non-UTF-8 (e.g. GB18030 "城市" = 0xB3 0xC7 0xCA 0xD0) must throw with fatal: true when encoding is ""
    const gbBytes = new Uint8Array([0xb3, 0xc7, 0xca, 0xd0])
    expect(() => decodeLocalDelimitedBytes(gbBytes, "")).toThrow()
  })
})

describe("A6-web: 长对话窗口化（>20 块默认仅挂载最新 20 块）", () => {
  test("blocks > 20 时默认仅挂载最新 20 块并显示「展开更早 N 条记录」，点击后展开更多", () => {
    const items = Array.from({ length: 25 }, (_, i) =>
      i % 2 === 0
        ? { id: `msg-${i + 1}`, type: "userMessage", content: [{ type: "text", text: `UNIQUE_BLOCK_${i + 1}_TEXT` }], turnId: `turn-${Math.floor(i / 2) + 1}` }
        : { id: `msg-${i + 1}`, type: "agentMessage", text: `UNIQUE_BLOCK_${i + 1}_TEXT`, turnId: `turn-${Math.floor(i / 2) + 1}` },
    )
    mockStore({ threadId: "t-long", items, readOnlyDemo: true })

    const html = renderToStaticMarkup(React.createElement(Thread))
    expect(html).toContain("展开更早 5 条记录")
    expect(html).not.toContain("UNIQUE_BLOCK_1_TEXT")
    expect(html).not.toContain("UNIQUE_BLOCK_5_TEXT")
    expect(html).toContain("UNIQUE_BLOCK_6_TEXT")
    expect(html).toContain("UNIQUE_BLOCK_25_TEXT")

    // Interactive expand check via renderStateful
    const prevWindow = (globalThis as any).window
    ;(globalThis as any).window = {
      location: { search: "" },
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    restores.push(() => {
      if (prevWindow === undefined) delete (globalThis as any).window
      else (globalThis as any).window = prevWindow
    })
    const harness = renderStateful(() => Thread())
    const expandBtn = findElements(harness.tree, (el) => el.type === "button" && textContent(el).includes("展开更早 5 条记录"))[0]
    expect(expandBtn).toBeDefined()
    expandBtn.props.onClick()
    harness.rerender()
    expect(textContent(harness.tree)).not.toContain("展开更早")
    harness.unmount()
  })

  test("blocks <= 20 时零改动，不渲染「展开更早」按钮", () => {
    const items = Array.from({ length: 12 }, (_, i) =>
      i % 2 === 0
        ? { id: `m-${i + 1}`, type: "userMessage", content: [{ type: "text", text: `SHORT_BLOCK_${i + 1}_TEXT` }], turnId: `turn-${Math.floor(i / 2) + 1}` }
        : { id: `m-${i + 1}`, type: "agentMessage", text: `SHORT_BLOCK_${i + 1}_TEXT`, turnId: `turn-${Math.floor(i / 2) + 1}` },
    )
    mockStore({ threadId: "t-short", items, readOnlyDemo: true })

    const html = renderToStaticMarkup(React.createElement(Thread))
    expect(html).not.toContain("展开更早")
    expect(html).toContain("SHORT_BLOCK_1_TEXT")
    expect(html).toContain("SHORT_BLOCK_12_TEXT")
  })
})
