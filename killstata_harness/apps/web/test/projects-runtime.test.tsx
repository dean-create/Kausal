import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type {
  MethodPackageSelection,
  MethodPackageSummary,
  RuntimeEnvironmentView,
  ThreadSummary,
  WorkspaceInfo,
} from "../../../packages/contract/src"
import { api } from "../src/api"
import { ProjectsDataSettings } from "../src/components/ProjectsDataSettings"
import {
  DIAGNOSTIC_LABELS,
  formatDiagnosticLabel,
  formatPlatformBadge,
  RuntimeMethodsSettings,
} from "../src/components/RuntimeMethodsSettings"
import * as storeMod from "../src/store"

const savedApi = { ...api }
const restores: (() => void)[] = []

afterEach(() => {
  Object.assign(api, savedApi)
  for (const r of restores.splice(0)) r()
})

function mockStore(patch: Record<string, unknown> = {}) {
  const state = {
    workspaces: [] as WorkspaceInfo[],
    workspaceId: undefined as string | undefined,
    readOnlyDemo: false,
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
      return (cells[i] ??= `:pr-${++idSeq}:`)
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
    useSyncExternalStore(_sub: any, snap: any) {
      cursor++
      return snap()
    },
  }

  const render = () => {
    cursor = 0
    idSeq = 0
    pendingEffects = []
    const prevH = internal.H
    internal.H = dispatcher
    let out: T
    try {
      out = renderFn()
    } finally {
      internal.H = prevH
    }
    for (const eff of pendingEffects) {
      const prevCleanup = cells[eff.idx]?.cleanup
      if (typeof prevCleanup === "function") prevCleanup()
      const cleanup = eff.fn()
      cells[eff.idx] = { deps: eff.deps, cleanup }
      if (typeof cleanup === "function") cleanups.push(cleanup)
    }
    return out
  }

  return {
    render,
    draw: () => renderToStaticMarkup(render() as any),
    cleanup: () => {
      for (const c of cells) {
        if (typeof c?.cleanup === "function") c.cleanup()
      }
      cells.length = 0
      cleanups.length = 0
    },
  }
}

function collectNodes(node: any): any[] {
  if (Array.isArray(node)) return node.flatMap(collectNodes)
  if (!node || typeof node !== "object") return []
  const kids = node.props && "children" in node.props ? collectNodes(node.props.children) : []
  return [node, ...kids]
}

function textOf(node: any): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(textOf).join("")
  if (node && typeof node === "object" && node.props && "children" in node.props) {
    return textOf(node.props.children)
  }
  return ""
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

const SAMPLE_WORKSPACES: WorkspaceInfo[] = [
  { id: "ws-1", name: "绿色金融 DID", createdAt: 1, sourceDir: "/Users/test/data/gf" },
  { id: "ws-2", name: "基准回归工作区", createdAt: 2 },
]

const SAMPLE_ENV: RuntimeEnvironmentView = {
  schema: "killstata_runtime_environment",
  version: 1,
  platform: "darwin",
  arch: "arm64",
  pythonVersion: "3.11.9",
  pythonReady: true,
  corePackages: [
    { name: "pyfixest", version: "0.28.0", group: "econometrics" },
    { name: "linearmodels", version: "6.1", group: "econometrics" },
    { name: "duckdb", version: "1.2.1", group: "data" },
    { name: "pandas", version: "2.2.3", group: "data" },
    { name: "matplotlib", version: "3.10.0", group: "document" },
    { name: "python-docx", version: "1.1.2", group: "document" },
  ],
  workspaceId: "ws-1",
  workspacePydeps: [],
  methodCatalog: [
    {
      id: "staggered_did",
      label: "交错处理的双重差分",
      required: ["pretrend", "heterogeneity_robust_estimator"],
      recommended: ["bacon_decomposition", "placebo"],
      source: "Goodman-Bacon 2021; Callaway-Sant'Anna 2021",
    },
    {
      id: "iv",
      label: "工具变量",
      required: ["first_stage_f"],
      recommended: ["weak_iv_robust_inference", "overid_test"],
      source: "Andrews-Stock-Sun 2019",
    },
  ],
}

describe("ProjectsDataSettings 项目与数据设置页", () => {
  test("渲染项目卡片、当前胶囊、路径筛选、打开访达、切换项目与危险删除确认文案", async () => {
    mockStore({ workspaces: SAMPLE_WORKSPACES, workspaceId: "ws-1" })
    const revealed: { id: string; target: string }[] = []
    api.revealWorkspaceDir = async (id, body) => {
      revealed.push({ id, target: body.target })
      return { ok: true }
    }
    let storageRevealed = 0
    api.revealStorageRoot = async () => {
      storageRevealed++
      return { ok: true }
    }
    api.archivedThreads = async () => []

    const switched: string[] = []
    let closedSettings = 0
    const openSpy = spyOn(storeMod, "openWorkspace").mockImplementation(async (id) => {
      switched.push(id)
      return true
    })
    const closeSpy = spyOn(storeMod, "closeSettings").mockImplementation(() => {
      closedSettings++
    })
    restores.push(
      () => openSpy.mockRestore(),
      () => closeSpy.mockRestore(),
    )

    const platform = typeof navigator !== "undefined" ? (navigator.platform || navigator.userAgent) : ""
    const revealFolderLabel = /Mac|iPhone|iPad/i.test(platform) ? "在访达中打开" : /Win/i.test(platform) ? "在资源管理器中打开" : "打开文件夹"
    const revealStorageLabel = /Mac|iPhone|iPad/i.test(platform) ? "在访达中打开存储目录" : /Win/i.test(platform) ? "在资源管理器中打开存储目录" : "打开存储目录"

    const h = renderStateful(() => ProjectsDataSettings())
    try {
      const html = h.draw()
      expect(html).toContain("项目与数据")
      expect(html).toContain("绿色金融 DID")
      expect(html).toContain("当前")
      expect(html).toContain("/Users/test/data/gf")
      expect(html).toContain("基准回归工作区")
      expect(html).toContain("工作区内置目录")
      expect(html).toContain(revealStorageLabel)
      expect(html).not.toContain("删除所有数据")
      expect(html).not.toContain("清空全部")

      // 触发文件管理器打开：绑定本地目录走 source，内置目录走 inputs
      const nodes = collectNodes(h.render())
      const revealButtons = nodes.filter(
        (n) => n.type === "button" && textOf(n).trim() === revealFolderLabel,
      )
      expect(revealButtons.length).toBe(2)
      await revealButtons[0].props.onClick()
      await revealButtons[1].props.onClick()
      expect(revealed).toEqual([
        { id: "ws-1", target: "source" },
        { id: "ws-2", target: "inputs" },
      ])

      // 仅非当前项目有切换按钮，点击后切换项目并关闭设置
      const switchButtons = nodes.filter((n) => n.type === "button" && textOf(n).trim() === "切换")
      expect(switchButtons.length).toBe(1)
      switchButtons[0].props.onClick()
      expect(switched).toEqual(["ws-2"])
      expect(closedSettings).toBe(1)

      // 打开本地存储目录
      const storageBtn = nodes.find(
        (n) => n.type === "button" && textOf(n).trim() === revealStorageLabel,
      )
      expect(storageBtn).toBeDefined()
      await storageBtn.props.onClick()
      expect(storageRevealed).toBe(1)

      // 搜索过滤按本地路径生效（只影响项目列表区）
      const searchInput = nodes.find((n) => n.type === "input" && n.props["aria-label"] === "筛选项目")
      expect(searchInput).toBeDefined()
      searchInput.props.onChange({ target: { value: "/data/gf" } })
      const filteredSection = collectNodes(h.render()).find(
        (n) => n.type === "section" && n.props["aria-label"] === "项目列表",
      )
      expect(filteredSection).toBeDefined()
      const filteredText = textOf(filteredSection)
      expect(filteredText).toContain("绿色金融 DID")
      expect(filteredText).not.toContain("基准回归工作区")

      // 清空搜索并检查本地目录项目显示「移除文件夹」、独立项目显示「删除项目」
      searchInput.props.onChange({ target: { value: "" } })
      const allNodes = collectNodes(h.render())
      const removeFolderBtns = allNodes.filter((n) => n.type === "button" && textOf(n).trim() === "移除文件夹")
      const deleteProjectBtns = allNodes.filter((n) => n.type === "button" && textOf(n).trim() === "删除项目")
      expect(removeFolderBtns.length).toBe(1)
      expect(deleteProjectBtns.length).toBe(1)
      removeFolderBtns[0].props.onClick()
      const modalNodes = collectNodes(h.render())
      const dialogNode = modalNodes.find((n) => typeof n.type === "function" && n.type.name === "Dialog")
      expect(dialogNode).toBeDefined()
      expect(dialogNode.props.danger).toBe(true)
      expect(dialogNode.props.title).toContain("移除文件夹")
      expect(dialogNode.props.message).toContain("仅从 Kausal 列表移除")
      expect(dialogNode.props.message).toContain("电脑上的原文件夹不会受任何影响")
    } finally {
      h.cleanup()
    }
  })

  test("已归档研究列表支持恢复并刷新", async () => {
    mockStore({ workspaces: SAMPLE_WORKSPACES, workspaceId: "ws-1" })
    let archived: ThreadSummary[] = [{ id: "t-arch-1", title: "旧版稳健性检验", updatedAt: 10 }]
    api.archivedThreads = async () => archived
    const restored: string[] = []
    const unarchiveSpy = spyOn(storeMod, "unarchiveThread").mockImplementation(async (id) => {
      restored.push(id)
      archived = archived.filter((t) => t.id !== id)
    })
    restores.push(() => unarchiveSpy.mockRestore())

    const h = renderStateful(() => ProjectsDataSettings())
    try {
      h.render()
      await flushMicrotasks()
      const htmlBefore = h.draw()
      expect(htmlBefore).toContain("旧版稳健性检验")

      const nodes = collectNodes(h.render())
      const restoreBtn = nodes.find((n) => n.type === "button" && textOf(n).trim() === "恢复")
      expect(restoreBtn).toBeDefined()
      await restoreBtn.props.onClick()
      await flushMicrotasks()

      expect(restored).toEqual(["t-arch-1"])
      const htmlAfter = h.draw()
      expect(htmlAfter).toContain("暂无已归档研究")
    } finally {
      h.cleanup()
    }
  })
})

describe("RuntimeMethodsSettings 方法与环境设置页", () => {
  test("平台胶囊格式化与全部诊断中文映射完整", () => {
    expect(formatPlatformBadge("darwin", "arm64")).toBe("macOS · arm64")
    expect(formatPlatformBadge("win32", "x64")).toBe("Windows · x64")
    expect(formatPlatformBadge("linux", "x64")).toBe("Linux · x64")

    const expectedKeys = [
      "pretrend",
      "heterogeneity_robust_estimator",
      "bacon_decomposition",
      "first_stage_f",
      "weak_iv_robust_inference",
      "overid_test",
      "density_test",
      "bandwidth_sensitivity",
      "placebo_cutoff",
      "covariate_continuity",
      "common_support",
      "balance",
      "sensitivity_to_unobservables",
      "cluster_level_matches_assignment",
      "wild_cluster_bootstrap_if_few_clusters",
      "placebo",
    ]
    for (const key of expectedKeys) {
      expect(DIAGNOSTIC_LABELS[key]).toBeDefined()
      expect(formatDiagnosticLabel(key)).not.toBe(key)
    }
  })

  test("渲染 Python 状态、三分组锁定库、空扩展包提示、方法规范与可复用配方切换", async () => {
    mockStore({ workspaces: SAMPLE_WORKSPACES, workspaceId: "ws-1" })
    let envCalls = 0
    api.runtimeEnvironment = async () => {
      envCalls++
      return SAMPLE_ENV
    }
    const pkgs: MethodPackageSummary[] = [
      {
        packageId: "pkg-1",
        revision: 2,
        contentHash: "hash-abc",
        name: "交错 DID 事件研究模板",
        description: "含平行趋势图与 Bacon 分解",
        tags: ["did"],
        qualification: { candidate: true, selfCheck: "passed", independent: "unverified" },
      },
    ]
    let currentSel: MethodPackageSelection = {
      schema: "killstata_method_selection",
      version: 1,
      workspaceId: "ws-1",
      revision: 1,
      updatedAt: null,
      packages: [],
    }
    api.methodPackages = async () => pkgs
    api.methodSelection = async () => currentSel
    const selectCalls: { expectedRevision: number; packages: { packageId: string; contentHash: string }[] }[] = []
    api.selectMethodVersions = async (_wsId, body) => {
      selectCalls.push(body)
      currentSel = { ...currentSel, revision: body.expectedRevision + 1, packages: body.packages }
      return currentSel
    }

    const h = renderStateful(() => RuntimeMethodsSettings())
    try {
      h.render()
      await flushMicrotasks()
      const collapsedHtml = h.draw()

      expect(envCalls).toBe(1)
      expect(collapsedHtml).toContain("Python 3.11.9")
      expect(collapsedHtml).toContain("就绪")
      // 默认折叠，展开三个板块及方法族后再检查明细
      const collapsedNodes = collectNodes(h.render())
      for (const label of ["可复现计算环境", "方法库", "分析流程模板"]) {
        const toggle = collapsedNodes.find((n) => n.type === "button" && textOf(n).includes(label))
        expect(toggle).toBeDefined()
        toggle.props.onClick()
      }
      const afterSections = collectNodes(h.render())
      for (const fam of ["内置方法", "面板与因果", "工具变量"]) {
        const famBtn = afterSections.find((n) => n.type === "button" && textOf(n).includes(fam))
        if (famBtn) famBtn.props.onClick()
      }
      const html = h.draw()

      expect(html).toContain("macOS · arm64")
      expect(html).toContain("Python 3.11.9")
      expect(html).toContain("就绪")
      expect(html).toContain("面板与因果推断")
      expect(html).toContain("高性能数据底座")
      expect(html).toContain("文档与表图引擎")
      expect(html).toContain("pyfixest")
      expect(html).toContain("v0.28.0")
      expect(html).toContain("未安装额外扩展包")
      expect(html).toContain("交错处理的双重差分")
      expect(html).toContain("平行趋势检验")
      expect(html).toContain("异质性稳健估计量")
      expect(html).toContain("Bacon 分解")
      expect(html).toContain("第一阶段有效 F")
      expect(html).toContain("交错 DID 事件研究模板")

      // R7 红线与内部词校验
      expect(html.toLowerCase()).not.toContain("pydeps")
      expect(html).not.toContain("Stata")
      expect(html).not.toContain("Shell")

      // 重新检测按钮
      const nodes = collectNodes(h.render())
      const recheckBtn = nodes.find((n) => n.type === "button" && textOf(n).includes("重新检测"))
      expect(recheckBtn).toBeDefined()
      await recheckBtn.props.onClick()
      await flushMicrotasks()
      expect(envCalls).toBe(2)

      // 勾选启用分析模板并支持删除与同步解绑
      const checkbox = nodes.find((n) => n.type === "input" && n.props.type === "checkbox")
      expect(checkbox).toBeDefined()
      expect(checkbox.props.checked).toBe(false)
      await checkbox.props.onChange()
      await flushMicrotasks()

      expect(selectCalls).toEqual([
        { expectedRevision: 1, packages: [{ packageId: "pkg-1", contentHash: "hash-abc" }] },
      ])
      const updatedNodes = collectNodes(h.render())
      const updatedCheckbox = updatedNodes.find(
        (n) => n.type === "input" && n.props.type === "checkbox",
      )
      expect(updatedCheckbox.props.checked).toBe(true)

      const deleted: string[] = []
      const origDelete = api.deleteMethodPackage
      api.deleteMethodPackage = async (id) => {
        deleted.push(id)
        return { ok: true, packageId: id }
      }
      restores.push(() => { api.deleteMethodPackage = origDelete })
      const deleteBtn = updatedNodes.find((n) => n.type === "button" && n.props["aria-label"] === "删除模板 交错 DID 事件研究模板")
      expect(deleteBtn).toBeDefined()
      await deleteBtn.props.onClick()
      await flushMicrotasks()
      expect(deleted).toEqual(["pkg-1"])
      expect(selectCalls.at(-1)).toEqual({ expectedRevision: 2, packages: [] })
      expect(h.draw()).toContain("暂无已保存的分析模板")
    } finally {
      h.cleanup()
    }
  })

  test("展示已安装的受控扩展包与未就绪 Python 状态，且演示只读模式优雅降级不报错", async () => {
    mockStore({ workspaces: SAMPLE_WORKSPACES, workspaceId: "ws-1" })
    api.runtimeEnvironment = async () => ({
      ...SAMPLE_ENV,
      pythonVersion: null,
      pythonReady: false,
      workspacePydeps: [
        { name: "arch", version: "7.0.0", requestedSpec: "arch>=7", installedAt: "2026-01-01T00:00:00Z" },
      ],
    })
    api.methodPackages = async () => []
    api.methodSelection = async () => ({
      schema: "killstata_method_selection",
      version: 1,
      workspaceId: "ws-1",
      revision: 0,
      updatedAt: null,
      packages: [],
    })

    const h1 = renderStateful(() => RuntimeMethodsSettings())
    try {
      h1.render()
      await flushMicrotasks()
      const nodes1 = collectNodes(h1.render())
      for (const label of ["可复现计算环境", "分析流程模板"]) {
        const toggle = nodes1.find((n) => n.type === "button" && textOf(n).includes(label))
        if (toggle) toggle.props.onClick()
      }
      const html = h1.draw()
      expect(html).toContain("未就绪")
      expect(html).toContain("arch")
      expect(html).toContain("v7.0.0")
      expect(html).toContain("暂无已保存的分析模板")
    } finally {
      h1.cleanup()
    }

    // 演示只读模式：不发网络请求也不抛错
    mockStore({ workspaces: [], workspaceId: undefined, readOnlyDemo: true })
    let calledInDemo = false
    api.runtimeEnvironment = async () => {
      calledInDemo = true
      return SAMPLE_ENV
    }
    const h2 = renderStateful(() => RuntimeMethodsSettings())
    try {
      const demoHtml = h2.draw()
      await flushMicrotasks()
      expect(calledInDemo).toBe(false)
      expect(demoHtml).toContain("演示模式仅供查看")
    } finally {
      h2.cleanup()
    }
  })
})
